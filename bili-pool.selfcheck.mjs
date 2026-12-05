#!/usr/bin/env node
/**
 * Router self-check against fake bili instances.
 *
 * Nothing here needs a real bili: the router's whole job is deciding which
 * loopback port a request goes to, so three fake upstreams (one "home", two
 * lanes) answer with their own port and the assertions read the routing decision
 * straight off the response. That keeps the check runnable on a machine without
 * bili installed — the same machine where the pool must degrade to "not enabled".
 *
 * Usage: node bili-pool.selfcheck.mjs
 */

import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { detectBiliInstall, isControlPath, isModelPath, startBiliRouter } from './bili-router.mjs'
import { createLaneSupervisor } from './bili-lanes.mjs'

let passed = 0
const failures = []

/**
 * @param {string} name Assertion name.
 * @param {boolean} condition Result.
 * @param {string} [detail] Extra context on failure.
 */
function check(name, condition, detail = '') {
  if (condition) {
    passed += 1
    return
  }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
}

/** @param {number} ms Delay. @returns {Promise<void>} Resolves after the delay. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Router diagnostics, only when asked for: `BILI_CHECK_LOG=1 node bili-pool.selfcheck.mjs`. */
const routerLog = process.env.BILI_CHECK_LOG ? (line) => process.stderr.write(`  · ${line}\n`) : () => {}

/**
 * Start a fake bili instance that echoes its own port.
 *
 * `state.sessions` is what its session index reports, `state.indexStatus` lets a
 * test make the index unreadable, and `state.indexDelayMs` makes it slow.
 *
 * @param {string} label Instance label echoed in every answer.
 * @param {Array<{id: string, requests?: number}>} [sessions] Index rows.
 * @returns {Promise<object>} Handle with `port`, `seen`, `state`, `close`.
 */
async function startFake(label, sessions = [{ id: 'indexed-1', requests: 0 }]) {
  /** @type {Array<{method: string, path: string, headers: object, body: string}>} */
  const seen = []
  const state = { sessions, indexStatus: 200, indexDelayMs: 0 }
  const server = createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method, path: req.url, headers: req.headers, body })
      if (req.url.startsWith('/__bili/sessions')) {
        const answer = () => {
          if (state.indexStatus !== 200) {
            res.writeHead(state.indexStatus, { 'content-type': 'application/json' })
            res.end('{}')
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ sessions: state.sessions }))
        }
        if (state.indexDelayMs > 0) setTimeout(answer, state.indexDelayMs)
        else answer()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ label, port: server.address().port, path: req.url, body }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  server.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.end(`upgrade:${label}`)
  })
  return { label, port: server.address().port, seen, state, close: () => new Promise((resolve) => server.close(resolve)) }
}

/**
 * One request through the router.
 * @param {number} port Router port.
 * @param {object} options Request options.
 * @returns {Promise<{status: number, json: any, text: string}>} Response.
 */
function call(port, { method = 'GET', path = '/', headers = {}, body = null, chunked = false } = {}) {
  return new Promise((resolve, reject) => {
    const outHeaders = { ...headers }
    if (body !== null && !chunked) outHeaders['content-length'] = String(Buffer.byteLength(body))
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: outHeaders }, (res) => {
      /** @type {Buffer[]} */
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode ?? 0, json, text })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    if (body !== null && chunked) {
      req.write(body)
      req.end()
    } else if (body !== null) {
      req.end(body)
    } else {
      req.end()
    }
  })
}

const stateDir = mkdtempSync(join(tmpdir(), 'bili-router-check-'))
const home = await startFake('home', [{ id: 'indexed-1', requests: 5 }])
const laneA = await startFake('laneA', [{ id: 'indexed-1', requests: 0 }])
const laneB = await startFake('laneB', [{ id: 'indexed-1', requests: 0 }])

// ── 纯函数 ───────────────────────────────────────────────────────────────────
check('模型路径识别', isModelPath('/v1/chat/completions') && isModelPath('/v1/messages') && !isModelPath('/__bili/status'))
check('控制路径识别', isControlPath('/__bili/plugin/tool') && isControlPath('/status') && !isControlPath('/v1/chat/completions'))

// ── 未安装 bili 时必须只是「不启用」 ─────────────────────────────────────────
// 用显式的空环境探测，而不是读本机环境：这台机器可能真装了 bili，那样"未安装"这一
// 分支就永远测不到，而它恰恰是"没装 bili 也要能正常用"的唯一保证。
const missing = detectBiliInstall(join(stateDir, 'nope', 'index.js'), { dshHome: '', cwd: stateDir, moduleUrl: pathToFileURL(join(stateDir, 'noop.mjs')).href })
check('未安装 bili：installed=false', missing.installed === false && missing.script === null && missing.reason !== '', JSON.stringify(missing))
const fakeScript = join(stateDir, 'index.js')
writeFileSync(fakeScript, '// fake\n', 'utf8')
const present = detectBiliInstall(fakeScript)
check('显式脚本存在：installed=true', present.installed === true && present.script === fakeScript)

// ── 路由 ─────────────────────────────────────────────────────────────────────
// indexTtlMs: 0 让每次判定都重新扫一遍归属，自检才能逐步改索引并立刻看到效果。
const router = startBiliRouter({
  port: 0,
  homePort: home.port,
  stateDir,
  homeMaxBytes: 1024,
  indexTtlMs: 0,
  log: routerLog,
})
await sleep(50)
check('路由已监听', router.listening === true && router.port > 0, `port=${router.port}`)

const modelPath = '/v1/chat/completions'
const smallBody = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })
/** @param {string} id Conversation id. @returns {object} Model request options. */
const modelCall = (id, body = smallBody) => ({
  method: 'POST', path: modelPath, headers: { 'x-bili-plugin-conversation': id }, body,
})

// 1) 没有 lane 时一切回默认实例
const beforeLanes = await call(router.port, modelCall('s-new'))
check('无 lane 时回默认实例', beforeLanes.json?.label === 'home', JSON.stringify(beforeLanes.json))

router.setLanes([laneA.port, laneB.port])

// 2) 首次见到的小会话分到某个 lane，并且粘住
const first = await call(router.port, modelCall('s-new'))
const pinned = first.json?.port
check('新小会话分到 lane', first.json?.label === 'laneA' || first.json?.label === 'laneB', JSON.stringify(first.json))
const second = await call(router.port, modelCall('s-new'))
check('同一会话粘在同一 lane', second.json?.port === pinned, `${second.json?.port} vs ${pinned}`)

// 3) 工具调用只在 body 里带 conversationId、没有任何会话头：必须跟着会话走
const tool = await call(router.port, {
  method: 'POST',
  path: '/__bili/plugin/tool',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ conversationId: 's-new', tool: 'acp_status', args: {} }),
})
check('工具调用跟会话走', tool.json?.port === pinned, JSON.stringify(tool.json))

// 4) 未知会话的工具调用留在默认实例
const unknownTool = await call(router.port, {
  method: 'POST',
  path: '/__bili/plugin/tool',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ conversationId: 'never-seen', tool: 'acp_status', args: {} }),
})
check('未知会话的工具调用留在默认实例', unknownTool.json?.label === 'home', JSON.stringify(unknownTool.json))

// 5) 没有会话身份的控制面一律默认实例
const manifest = await call(router.port, { path: '/__bili/plugin/manifest' })
check('manifest 回默认实例', manifest.json?.label === 'home')
const status = await call(router.port, { path: '/status' })
check('/status 回默认实例', status.json?.label === 'home')

// 6) 插件注册扇出到全部实例，响应取默认实例
home.seen.length = 0
laneA.seen.length = 0
laneB.seen.length = 0
const register = await call(router.port, {
  method: 'POST',
  path: '/__bili/plugin/register',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ plugin: 'dsh' }),
})
check('注册响应来自默认实例', register.json?.label === 'home', JSON.stringify(register.json))
check('注册扇出到全部实例',
  home.seen.some((row) => row.path.startsWith('/__bili/plugin/register'))
  && laneA.seen.some((row) => row.path.startsWith('/__bili/plugin/register'))
  && laneB.seen.some((row) => row.path.startsWith('/__bili/plugin/register')))

// 7) 老会话（默认实例索引里有）不搬
const indexed = await call(router.port, modelCall('indexed-1'))
check('索引里的老会话留在默认实例', indexed.json?.label === 'home', JSON.stringify(indexed.json))

// 8) 体积超过首见上限不搬
const big = await call(router.port, {
  method: 'POST',
  path: modelPath,
  headers: { 'x-bili-plugin-conversation': 's-big', 'content-length': String(4096) },
  body: JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(4000) }] }),
})
check('超首见上限的会话留在默认实例', big.json?.label === 'home', JSON.stringify(big.json))

// 9) 体积未知（chunked）不搬
const chunked = await call(router.port, { ...modelCall('s-chunked'), chunked: true })
check('体积未知的会话留在默认实例', chunked.json?.label === 'home', JSON.stringify(chunked.json))

// 10) 不认识的路径原样交给默认实例
const unknownPath = await call(router.port, { path: '/v1/embeddings' })
check('未知路径回默认实例', unknownPath.json?.label === 'home')

// 11) 归属不变、只是那台此刻没被发布：这一条交给默认实例，**粘性不许被改写**。
// 这是"会话被撕成两份"的根因：以前这里会把会话重新分配到别的 lane。
const otherLane = pinned === laneA.port ? laneB.port : laneA.port
router.setLanes([otherLane])
const degraded = await call(router.port, modelCall('s-new'))
check('归属实例暂时不可用时降级到默认实例', degraded.json?.label === 'home', JSON.stringify(degraded.json))
const stillPinned = router.status().stickyMap.find((row) => row.id === 's-new')?.port
check('降级不改写粘性', stillPinned === pinned, `sticky=${stillPinned} 期望=${pinned}`)
const degradedTool = await call(router.port, {
  method: 'POST',
  path: '/__bili/plugin/tool',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ conversationId: 's-new', tool: 'acp_status', args: {} }),
})
check('工具调用同样降级且不改写粘性',
  degradedTool.json?.label === 'home' && router.status().stickyMap.find((row) => row.id === 's-new')?.port === pinned,
  JSON.stringify(degradedTool.json))
router.setLanes([laneA.port, laneB.port])
const recovered = await call(router.port, modelCall('s-new'))
check('实例恢复后回到原 lane', recovered.json?.port === pinned, `${recovered.json?.port} vs ${pinned}`)

// 12) fork 采纳：请求必须去父会话所在的实例，子会话被钉在同一台
const forkBody = JSON.stringify({
  protocolVersion: 1,
  parentConversationId: 's-new',
  childConversationId: 'child-1',
  parentRevision: 7,
  branchPoint: { messageCount: 2, orderHash: 'h' },
  orderedMessages: [{ id: 'm1' }, { id: 'm2' }],
  idempotencyKey: 'fork:child-1',
})
const fork = await call(router.port, {
  method: 'POST', path: '/__bili/plugin/fork', headers: { 'content-type': 'application/json' }, body: forkBody,
})
check('fork 去父会话所在的实例', fork.json?.port === pinned, JSON.stringify(fork.json))
const childModel = await call(router.port, modelCall('child-1'))
check('子会话的模型请求跟父同实例（不新分配）', childModel.json?.port === pinned, JSON.stringify(childModel.json))

// 13) fork body 很大（带父前缀，超过 peek 上限）：只读前缀拿 id，其余流式转发且不丢字节
const hugeFork = JSON.stringify({
  protocolVersion: 1,
  parentConversationId: 's-new',
  childConversationId: 'child-big',
  orderedMessages: [{ text: 'x'.repeat(200_000) }],
  idempotencyKey: 'fork:child-big',
})
const ownerFake = pinned === laneA.port ? laneA : laneB
ownerFake.seen.length = 0
const bigFork = await call(router.port, {
  method: 'POST', path: '/__bili/plugin/fork', headers: { 'content-type': 'application/json' }, body: hugeFork,
})
check('大 fork body 也去父实例', bigFork.json?.port === pinned, JSON.stringify(bigFork.json))
const forwarded = ownerFake.seen.find((row) => row.path.startsWith('/__bili/plugin/fork'))
check('大 fork body 完整转发（一个字节不丢）', forwarded?.body.length === hugeFork.length,
  `转发 ${forwarded?.body.length} 字节，原 ${hugeFork.length} 字节`)

// 14) 父认不出的 fork：回默认实例，子会话钉在默认实例（绝不新分配 lane）
const orphanFork = await call(router.port, {
  method: 'POST',
  path: '/__bili/plugin/fork',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ protocolVersion: 1, parentConversationId: 'no-such-parent', childConversationId: 'child-orphan', orderedMessages: [] }),
})
check('父认不出的 fork 回默认实例', orphanFork.json?.label === 'home', JSON.stringify(orphanFork.json))
const orphanModel = await call(router.port, modelCall('child-orphan'))
check('父认不出时子会话钉在默认实例', orphanModel.json?.label === 'home', JSON.stringify(orphanModel.json))

// 15) 归属认领：粘性表里没有、但某台实例的索引里有它 → 认领那台，不新分配
laneA.state.sessions = [{ id: 'indexed-1', requests: 0 }, { id: 'split-1', requests: 10 }]
laneB.state.sessions = [
  { id: 'indexed-1', requests: 0 },
  { id: 'only-laneB', requests: 3 },
  { id: 'split-1', requests: 500 },
]
const adoptB = await call(router.port, modelCall('only-laneB'))
check('已在某 lane 上的会话被认领', adoptB.json?.port === laneB.port, JSON.stringify(adoptB.json))
const adoptSplit = await call(router.port, modelCall('split-1'))
check('已分裂的会话认请求数最多的实例', adoptSplit.json?.port === laneB.port, JSON.stringify(adoptSplit.json))

// 16) 索引读不全：新会话不分配 lane（它可能就住在那台没应答的实例上）
laneB.state.sessions = [...laneB.state.sessions, { id: 'only-laneB-2', requests: 4 }]
laneB.state.indexStatus = 500
const noIndex = await call(router.port, modelCall('s-fresh'))
check('索引读不全时新会话留在默认实例', noIndex.json?.label === 'home', JSON.stringify(noIndex.json))
const hiddenOwner = await call(router.port, modelCall('only-laneB-2'))
check('读不到的那台上的会话不会被误分配到别处', hiddenOwner.json?.label === 'home', JSON.stringify(hiddenOwner.json))
const stickyStill = await call(router.port, modelCall('only-laneB'))
check('索引坏了不影响已经粘住的会话', stickyStill.json?.port === laneB.port, JSON.stringify(stickyStill.json))
laneB.state.indexStatus = 200
const backAgain = await call(router.port, modelCall('s-fresh'))
check('索引恢复后新会话又能分配', backAgain.json?.label === 'laneA' || backAgain.json?.label === 'laneB', JSON.stringify(backAgain.json))

// 17) 会话名：设置页列名字而不是 id，完整 id 留在悬停提示里
const titlesBefore = { a: laneA.state.sessions, b: laneB.state.sessions }
laneA.state.sessions = [{ id: 'session-titled', requests: 7, title: '修复 bili 并发' }]
laneB.state.sessions = [{ id: 'bare-titled', requests: 9, title: '索引用无前缀 id' }]
await call(router.port, modelCall('session-titled'))
await call(router.port, modelCall('session-bare-titled'))
const titledRows = router.status().stickyMap
check('粘性表带会话名', titledRows.find((row) => row.id === 'session-titled')?.title === '修复 bili 并发',
  JSON.stringify(titledRows.find((row) => row.id === 'session-titled')))
check('索引用无前缀 id 时也取得到名字', titledRows.find((row) => row.id === 'session-bare-titled')?.title === '索引用无前缀 id',
  JSON.stringify(titledRows.find((row) => row.id === 'session-bare-titled')))
check('索引里没有的会话退回空名字（界面显示 id）', titledRows.find((row) => row.id === 's-new')?.title === '',
  JSON.stringify(titledRows.find((row) => row.id === 's-new')))
laneA.state.sessions = titlesBefore.a
laneB.state.sessions = titlesBefore.b

// 17b) 按库大小均衡：哈希只均衡会话条数，库体积得看权重
router.setLanes([laneA.port, laneB.port], { [laneA.port]: 300 * 1024 * 1024, [laneB.port]: 10 * 1024 * 1024 })
const lighter = await call(router.port, modelCall('s-weight-1'))
check('新会话分到库最小的那台', lighter.json?.port === laneB.port, JSON.stringify(lighter.json))
router.setLanes([laneA.port, laneB.port], { [laneA.port]: 1024, [laneB.port]: 900 * 1024 * 1024 })
const lighterFlipped = await call(router.port, modelCall('s-weight-2'))
check('库大小反过来时分到另一台', lighterFlipped.json?.port === laneA.port, JSON.stringify(lighterFlipped.json))
router.setLanes([laneA.port, laneB.port], {})
const unweighted = await call(router.port, modelCall('s-weight-3'))
check('没有权重时退回哈希分配', unweighted.json?.label === 'laneA' || unweighted.json?.label === 'laneB', JSON.stringify(unweighted.json))
const scan = await router.scanNow()
check('scanNow 给出每台实例的索引读取结果',
  scan.ports[String(laneA.port)]?.ok === true && scan.ports[String(laneB.port)]?.ok === true
    && typeof scan.ports[String(laneA.port)]?.ms === 'number',
  JSON.stringify(scan))

// 18) 升级类请求原样接到默认实例（不能被 HTTP 转发拆开）
const upgraded = await new Promise((resolve, reject) => {
  const req = httpRequest({
    host: '127.0.0.1', port: router.port, path: '/ws',
    headers: { connection: 'Upgrade', upgrade: 'websocket' },
  })
  req.on('upgrade', (res, socket, head) => {
    /** @type {Buffer[]} */
    const chunks = []
    // 101 之后的字节 Node 直接交给 head，不走 socket 的 data 事件。
    if (head !== undefined && head.length > 0) chunks.push(head)
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.on('error', reject)
    setTimeout(() => { socket.destroy(); resolve(Buffer.concat(chunks).toString('utf8')) }, 400)
  })
  req.on('error', reject)
  req.end()
})
check('WebSocket 升级原样接到默认实例', upgraded === 'upgrade:home', upgraded)

// 18) 粘性表落盘
await sleep(2400)
let persisted = null
try { persisted = JSON.parse(readFileSync(join(stateDir, 'sticky.json'), 'utf8')) } catch { /* 没写出来 */ }
check('粘性表落盘且带版本号', persisted?.v === 4 && typeof persisted?.sticky?.['s-new'] === 'number', JSON.stringify(persisted))

// 19) lane 端口没人听时，新会话留在默认实例（这一项必须放最后：路由会记住见过的端口，
//     之后每次归属扫描都会因为这台读不到而判定"读不全"）
const dead = createServer(() => {})
await new Promise((resolve) => dead.listen(0, '127.0.0.1', resolve))
const deadPort = dead.address().port
await new Promise((resolve) => dead.close(resolve))
router.setLanes([deadPort])
const fallback = await call(router.port, modelCall('s-dead'))
check('lane 不可用时新会话留在默认实例', fallback.json?.label === 'home', JSON.stringify(fallback.json))

// 20) 永久读不到、且已经不在发布列表里的 lane：扫够三次后移出扫描目标，新会话恢复分流。
//     不这样做的话，一台永久死掉的 lane 会让"索引读不全"永远成立，池悄悄退回单实例。
router.setLanes([laneA.port])
await laneB.close()
for (let round = 0; round < 3; round += 1) {
  await call(router.port, modelCall(`s-retire-${round}`))
}
const afterRetire = await call(router.port, modelCall('s-after-retire'))
check('永久不可读且已撤下的 lane 被移出扫描目标后，新会话恢复分流',
  afterRetire.json?.label === 'laneA', JSON.stringify(afterRetire.json))
check('退役的 lane 出现在状态里', (router.status().retiredLanes ?? []).length > 0, JSON.stringify(router.status().retiredLanes))

// 21) fork 的目标实例拒连：回退默认实例，并把子会话改钉在默认实例
//     （用第二个路由 + 预置粘性表，才能让 fork 指向一个已经不存在的端口）
const stateDir2 = mkdtempSync(join(tmpdir(), 'bili-router-check2-'))
writeFileSync(join(stateDir2, 'sticky.json'), JSON.stringify({ v: 4, sticky: { 'p-dead': deadPort } }), 'utf8')
const router2 = startBiliRouter({
  port: 0,
  homePort: home.port,
  stateDir: stateDir2,
  homeMaxBytes: 1024,
  indexTtlMs: 0,
  log: routerLog,
})
await sleep(50)
router2.setLanes([laneA.port])
const forkDead = await call(router2.port, {
  method: 'POST',
  path: '/__bili/plugin/fork',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ protocolVersion: 1, parentConversationId: 'p-dead', childConversationId: 'child-dead', orderedMessages: [] }),
})
check('fork 目标拒连时回退默认实例', forkDead.json?.label === 'home', JSON.stringify(forkDead.json))
const childDead = await call(router2.port, modelCall('child-dead'))
check('回退后子会话改钉在默认实例', childDead.json?.label === 'home', JSON.stringify(childDead.json))
router2.stop()
rmSync(stateDir2, { recursive: true, force: true })

// 22) 停掉路由后端口不再应答
router.stop()
await sleep(50)
let refused = false
try {
  await call(router.port, { path: '/status' })
} catch {
  refused = true
}
check('停路由后端口拒连', refused === true)

// 23) 默认实例"活着但很忙"时不许另起一个
//     真机 11:59 撞过：默认实例正折长会话，回 /__bili/sessions 超过 2s 探测超时，
//     ensureHome 判成"没起"→ spawn 第二个 → bili 拒绝派生、端口也被占，子进程绑定失败退出；
//     而探测循环看到端口仍有人答话，就把那个老进程当成自己起的，action 记成 started、
//     页缓存实际上对默认实例完全没生效。这里用一个慢应答的假实例复现这个形状：
//     它 3s 后才回话（超过单次探测超时），预期仍是 kept，且绝不 spawn。
const slowPort = await new Promise((resolve) => {
  const server = createServer((req, res) => {
    // 拖过单次探测超时，模拟默认实例正在压大库
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ sessions: [] }))
    }, 3000)
  })
  server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
})
const stateDir3 = mkdtempSync(join(tmpdir(), 'bili-home-check-'))
// 指向一个立刻退出的脚本：只要它被 spawn，说明"忙"被误判成了"没起"
const dummyScript = join(stateDir3, 'dummy-bili.mjs')
writeFileSync(dummyScript, 'process.exit(1)\n', 'utf8')
const supervisor3 = createLaneSupervisor({
  stateDir: stateDir3,
  biliScript: dummyScript,
  startTimeoutMs: 3000,
  pageCacheKib: 24576,
})
const slowHome = await supervisor3.ensureHome(slowPort.port)
check('默认实例只是慢、没死时判为 kept（不另起一个）',
  slowHome.ok === true && slowHome.action === 'kept' && slowHome.pid === null,
  JSON.stringify(slowHome))
await new Promise((resolve) => slowPort.server.close(resolve))
rmSync(stateDir3, { recursive: true, force: true })

await home.close()
await laneA.close()
rmSync(stateDir, { recursive: true, force: true })

process.stdout.write(`\n通过 ${passed} 项，失败 ${failures.length} 项\n`)
for (const line of failures) process.stdout.write(`  ✗ ${line}\n`)
process.exitCode = failures.length === 0 ? 0 : 1
