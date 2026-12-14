#!/usr/bin/env node
/**
 * egress 身份故障看护：把 bili 的硬 400 变成一轮 reanchor。
 *
 * 背景：egress 的身份守卫要求每轮请求携带同一套消息 id。dsh 客户端只有在
 * 出站报文与 bili 账本对齐成功时才会盖 `biliMsgIds`；对齐失败的那一轮不带 id，
 * bili 就会用内容哈希现造 id，撞上账本里同内容的行，直接 400
 * `egress_identity`（bytes were not recorded）。客户端会按同一份 body 重试，
 * 于是变成 5–6 秒一次的 400 循环。
 *
 * 这个看护进程订阅 bili 日志，见到该 400 就对该会话调用
 * `POST /__bili/egress/reset { sessionId }`，清掉账本；下一轮请求账本为空，
 * `resolveEgressAuthority` 会走 bootstrap，重新按当轮 id 记账。代价是该会话
 * 下一轮要整份记一次账，所以按会话限速，避免抖动时反复重写。
 *
 * 路由器（bili-router.mjs）现在会在链路内先清账再重放，落到日志里的同一条 400
 * 往往已经被它修好了；看护这时再清一次只会拿到 `hadLog: false`（账本已是空的）。
 * 那种「清了个空」的 reset 不计入全局限额——否则一次重启后的集中故障就能把
 * 20 次/小时的额度用光，真正卡住的会话反而轮不到。
 *
 * 用法：
 *   node bili-egress-guard.mjs            # 跟随日志（默认）
 *   node bili-egress-guard.mjs --once     # 只扫最近 200 行，处理一次就退出
 *
 * 环境变量：BILI_LOG、BILI_GUARD_PORTS、BILI_GUARD_STATE、BILI_GUARD_LOG
 */

import { openSync, readSync, fstatSync, closeSync, appendFileSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'

const LOG = process.env.BILI_LOG || 'C:\\Users\\Administrator\\.local\\state\\billion-context\\bili.log'
const GUARD_LOG = process.env.BILI_GUARD_LOG || 'D:\\ai\\dsh\\bili-state\\egress-guard.log'
const PIDFILE = process.env.BILI_GUARD_PID || 'D:\\ai\\dsh\\bili-state\\egress-guard.pid'
// 18794 是宿主自己给 dsh 车道起的实例（bili 的 port-zone.json 里 `lanes.dsh`）。
// 它不在池的 lane 名单里，但会话确实落在它上面：漏掉它就会每次都判「六台都不认识这条会话」。
const PORTS = (process.env.BILI_GUARD_PORTS || '18793,18794,18800,18801,18802,18803,18804')
  .split(',').map((n) => Number(n.trim())).filter((n) => Number.isInteger(n) && n > 0)
const ONCE = process.argv.includes('--once')

/** 同一会话两次 reset 的最小间隔：重写账本不便宜，抖动时不能连着来。 */
const PER_SESSION_COOLDOWN_MS = 5 * 60_000
/** 全局限流：一小时最多 reset 这么多次，超了就只告警。 */
const GLOBAL_MAX_PER_HOUR = 20
const SESSION_RE = /(?:session-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/

const lastResetAt = new Map()
const recentResets = []

function note(line) {
  const stamp = new Date().toISOString()
  const text = `${stamp} ${line}\n`
  try {
    mkdirSync(dirname(GUARD_LOG), { recursive: true })
    appendFileSync(GUARD_LOG, text, 'utf8')
  } catch {
    /* 日志写不进去不该让看护退出 */
  }
  process.stdout.write(text)
}

/**
 * 找到持有该会话的实例，并返回它自己认的那个 id。
 *
 * bili 的会话 id 有两种写法：`session-<uuid>`（插件车道）和裸 `<uuid>`（模型车道），
 * reset 只认实例里存的那一个，所以这里连 id 一起带回去。
 *
 * @param {string} sessionId 日志里看到的会话 id（可能带也可能不带 `session-` 前缀）。
 * @returns {Promise<{port: number, id: string}|null>} 归属实例与规范 id，或 null。
 */
async function ownerPort(sessionId) {
  const bare = sessionId.replace(/^session-/, '')
  for (const port of PORTS) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/__bili/sessions`, { signal: AbortSignal.timeout(4000) })
      const body = await res.json()
      const rows = Array.isArray(body?.sessions) ? body.sessions : []
      for (const row of rows) {
        const candidate = typeof row?.id === 'string' ? row.id : ''
        if (candidate === sessionId || candidate === bare || candidate === `session-${bare}`) {
          return { port, id: candidate }
        }
      }
    } catch {
      /* 这台没应答，继续下一台 */
    }
  }
  return null
}

/**
 * 从 reset 响应里读 `hadLog`：true = 真删掉了账本行，false = 账本本来就是空的。
 *
 * @param {string} body 响应体（读的时候会截断到 200 字符）。
 * @returns {boolean|null} hadLog 的值；响应不是可解析的 JSON 时返回 null。
 */
function readHadLog(body) {
  try {
    const parsed = JSON.parse(body)
    return typeof parsed?.hadLog === 'boolean' ? parsed.hadLog : null
  } catch {
    return null
  }
}

/**
 * 对一条命中会话执行 reset。
 *
 * @param {string} sessionId 会话 id。
 * @returns {Promise<string>} 结果描述，写进 guard 日志。
 */
async function resetSession(sessionId) {
  const now = Date.now()
  const last = lastResetAt.get(sessionId) ?? 0
  if (now - last < PER_SESSION_COOLDOWN_MS) {
    return `skip ${sessionId}（${Math.round((PER_SESSION_COOLDOWN_MS - (now - last)) / 1000)}s 冷却中）`
  }
  const hourAgo = now - 3_600_000
  while (recentResets.length > 0 && recentResets[0] < hourAgo) recentResets.shift()
  if (recentResets.length >= GLOBAL_MAX_PER_HOUR) {
    return `skip ${sessionId}（全局 ${GLOBAL_MAX_PER_HOUR}/h 已用完；考虑关掉 egressPlane）`
  }
  const owner = await ownerPort(sessionId)
  if (owner === null) return `skip ${sessionId}（六台都不认识这条会话）`
  const { port, id } = owner
  try {
    const res = await fetch(`http://127.0.0.1:${port}/__bili/egress/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: id }),
      signal: AbortSignal.timeout(6000),
    })
    const body = (await res.text()).slice(0, 200)
    lastResetAt.set(sessionId, now)
    if (readHadLog(body) === false) {
      // 账本本来就是空的：多半是路由器在链路里刚清过并重放过，这次 reset 没做事。
      // 不占全局限额，否则一次重启后的集中故障会把额度用光，真正卡死的会话排不上。
      return `noop ${sessionId} on ${port} -> ${res.status} ${body}（账本已空，不占额度）`
    }
    recentResets.push(now)
    return `reset ${sessionId} on ${port} -> ${res.status} ${body}`
  } catch (error) {
    return `reset ${sessionId} on ${port} FAILED ${String(error?.message ?? error)}`
  }
}

/**
 * 处理一行日志；命中身份故障就 reset。
 *
 * @param {string} line 原始日志行。
 * @returns {Promise<void>} 完成。
 */
async function handleLine(line) {
  if (!line.includes('egress_identity')) return
  const hit = SESSION_RE.exec(line)
  if (hit === null) return
  const sessionId = hit[1].startsWith("session-") ? hit[1] : `session-${hit[1]}`
  note(`fault ${sessionId}`)
  note(await resetSession(sessionId))
}

/** @type {number} 已读到的字节偏移 */
let position = 0

function initPosition() {
  try {
    const fd = openSync(LOG, 'r')
    position = fstatSync(fd).size
    closeSync(fd)
  } catch {
    position = 0
  }
}

/**
 * 读一段新日志并按行处理。
 *
 * @returns {Promise<void>} 完成。
 */
async function poll() {
  let fd
  try {
    fd = openSync(LOG, 'r')
  } catch {
    return
  }
  let size
  try {
    size = fstatSync(fd).size
    if (size < position) position = 0
    const length = Math.min(size - position, 4 * 1024 * 1024)
    if (length <= 0) return
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, position)
    position += length
    const chunk = buffer.toString('utf8')
    for (const line of chunk.split('\n')) await handleLine(line)
  } finally {
    closeSync(fd)
  }
}

/**
 * 单实例：池重启时会再 spawn 一次，旧的看护还活着就让它退出，避免同一故障被处理两遍。
 *
 * @returns {void}
 */
function lockOrExit() {
  let existing = 0
  try {
    existing = Number(readFileSync(PIDFILE, 'utf8').trim())
  } catch {
    /* 没有 pid 文件就是没在跑 */
  }
  if (Number.isInteger(existing) && existing > 0 && existing !== process.pid) {
    try {
      process.kill(existing, 0)
      note(`已有看护 pid=${existing} 在跑，本次退出`)
      process.exit(0)
    } catch {
      /* 那个 pid 已经没了，继续接管 */
    }
  }
  try {
    mkdirSync(dirname(PIDFILE), { recursive: true })
    writeFileSync(PIDFILE, String(process.pid))
  } catch {
    /* 写不了 pid 文件也要继续看护 */
  }
  process.on('exit', () => {
    try {
      if (readFileSync(PIDFILE, 'utf8').trim() === String(process.pid)) unlinkSync(PIDFILE)
    } catch {
      /* 已被替换或已删，退出时不必计较 */
    }
  })
}

if (ONCE) {
  const fd = openSync(LOG, 'r')
  const size = fstatSync(fd).size
  const length = Math.min(size, 2 * 1024 * 1024)
  const buffer = Buffer.alloc(length)
  readSync(fd, buffer, 0, length, size - length)
  closeSync(fd)
  for (const line of buffer.toString('utf8').split('\n')) await handleLine(line)
} else {
  lockOrExit()
  initPosition()
  note(`看护启动 pid=${process.pid} 起点=${position} 端口=${PORTS.join(',')}`)
  setInterval(() => { void poll() }, 2000)
}
