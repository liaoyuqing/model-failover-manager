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

import { spawn } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { detectBiliInstall, isControlPath, isModelPath, startBiliRouter } from './bili-router.mjs'
import { createLaneSupervisor, isAlive, isProcessBusy, probeLane, processCpuSeconds } from './bili-lanes.mjs'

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
 * `state.faults` makes the next N model requests answer bili's `egress_identity`
 * 400, `state.resets` collects the session ids its ledger reset endpoint was
 * asked to clear, and `state.closeOnIndex` makes it stop listening right after
 * answering the next session-index read (a lane that dies between the ownership
 * scan and the actual forward).
 *
 * @param {string} label Instance label echoed in every answer.
 * @param {Array<{id: string, requests?: number}>} [sessions] Index rows.
 * @returns {Promise<object>} Handle with `port`, `seen`, `state`, `close`.
 */
async function startFake(label, sessions = [{ id: 'indexed-1', requests: 0 }]) {
  /** @type {Array<{method: string, path: string, headers: object, body: string}>} */
  const seen = []
  const state = { sessions, indexStatus: 200, indexDelayMs: 0, faults: 0, resets: [], resetSessionLoaded: true, closeOnIndex: false }
  const server = createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method, path: req.url, headers: req.headers, body })
      if (req.url.startsWith('/__bili/sessions')) {
        if (state.closeOnIndex) {
          // 模拟「扫描时还在、真正转发时已经不在了」：答完这一次索引读就关掉监听，
          // 之后的新连接一律拒连——路由在这种形状下也不能把会话撕成两份。
          // 回包带 `connection: close`，否则路由会复用这条连接去转发，测不到拒连。
          state.closeOnIndex = false
          res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
          res.end(JSON.stringify({ sessions: state.sessions }))
          server.close()
          return
        }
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
      if (req.url.startsWith('/__bili/egress/reset')) {
        let sessionId = ''
        try { sessionId = String(JSON.parse(body)?.sessionId ?? '') } catch { /* 记空串 */ }
        state.resets.push(sessionId)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, hadLog: true, sessionLoaded: state.resetSessionLoaded }))
        return
      }
      if (state.faults > 0 && !req.url.startsWith('/__bili/')) {
        state.faults -= 1
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          message: 'session-x: egress_identity — content-derived id h_new re-minted over ledger row h_old (identical content, new hash id)',
          type: 'egress_identity',
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ label, port: boundPort, path: req.url, body }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  // 关掉监听之后 `server.address()` 会变成 null，而这条替身仍可能在已有连接上答话
  // （见 `closeOnIndex`），所以端口在绑定时就记下来。
  const boundPort = server.address().port
  server.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.end(`upgrade:${label}`)
  })
  return { label, port: boundPort, seen, state, close: () => new Promise((resolve) => server.close(resolve)) }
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

// 2b) 同一条会话的另一种 id 写法（bili 的插件车道用 `session-<uuid>`、模型车道用裸 uuid）
//     必须认成同一条：认不出就会被当成新会话，重新分配或在体积超限时被丢回默认实例，
//     两种都会让同一条会话在两台实例上各有一份状态。
const aliased = await call(router.port, modelCall('session-s-new'))
check('另一种 id 写法也去同一台（不当作新会话）', aliased.json?.port === pinned, JSON.stringify(aliased.json))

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

// 11) 归属不变、只是那台此刻没被发布：仍然先试归属实例，**粘性不许被改写**。
// 这是"会话被撕成两份"的根因：以前这里会把会话改发默认实例，等于让默认实例也长出一份状态。
// 现在只有连接建不起来才回落默认实例（见第 21 段）。
const otherLane = pinned === laneA.port ? laneB.port : laneA.port
router.setLanes([otherLane])
const degraded = await call(router.port, modelCall('s-new'))
check('归属实例暂时不可用时仍然先试归属实例', degraded.json?.port === pinned, JSON.stringify(degraded.json))
const stillPinned = router.status().stickyMap.find((row) => row.id === 's-new')?.port
check('降级不改写粘性', stillPinned === pinned, `sticky=${stillPinned} 期望=${pinned}`)
const degradedTool = await call(router.port, {
  method: 'POST',
  path: '/__bili/plugin/tool',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ conversationId: 's-new', tool: 'acp_status', args: {} }),
})
check('工具调用同样先试归属实例且不改写粘性',
  degradedTool.json?.port === pinned && router.status().stickyMap.find((row) => row.id === 's-new')?.port === pinned,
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

// 15) 共享索引里的已有会话留在默认实例；索引按裸 id 归一（三种前缀写法）
//     所有实例共享同一个 index.db，索引只用于“是否已存在”，不再推断哪台持有。
home.state.sessions = [
  { id: 'indexed-1', requests: 5 },
  { id: 'only-home', requests: 3 },
  { id: 'session-prefixed-only', requests: 4 },
]
const existingHome = await call(router.port, modelCall('only-home'))
check('共享索引已有的会话留在默认实例', existingHome.json?.label === 'home', JSON.stringify(existingHome.json))
const adoptBare = await call(router.port, modelCall('prefixed-only'))
check('索引用带前缀 id、请求用裸 id 时认作已有会话并留在默认实例', adoptBare.json?.label === 'home', JSON.stringify(adoptBare.json))

// 15b) 共享索引里已有、但请求带前缀 id：仍留在默认实例
home.state.sessions = [
  { id: 'indexed-1', requests: 5 },
  { id: 'bare-indexed-only', requests: 2 },
]
const prefixedExisting = await call(router.port, modelCall('session-bare-indexed-only'))
check('索引用裸 id、请求带前缀时认作已有会话并留在默认实例', prefixedExisting.json?.label === 'home', JSON.stringify(prefixedExisting.json))

// 16) 共享索引读不到：新会话不分配 lane（无法判断是不是已有会话）
home.state.sessions = [
  { id: 'indexed-1', requests: 5 },
  { id: 'only-home-2', requests: 4 },
]
home.state.indexStatus = 500
const noIndex = await call(router.port, modelCall('s-fresh'))
check('共享索引读不到时新会话留在默认实例', noIndex.json?.label === 'home', JSON.stringify(noIndex.json))
const hiddenOwner = await call(router.port, modelCall('only-home-2'))
check('索引读不到时已有会话也留在默认实例', hiddenOwner.json?.label === 'home', JSON.stringify(hiddenOwner.json))
const stickyStill = await call(router.port, modelCall('s-new'))
check('索引坏了不影响已经粘住的会话', stickyStill.json?.port === pinned, JSON.stringify(stickyStill.json))
check('状态如实反映索引读不到', router.status().indexOk === false && router.status().indexComplete === false, JSON.stringify(router.status().scan))
home.state.indexStatus = 200
const backAgain = await call(router.port, modelCall('s-fresh'))
check('索引恢复后新会话又能分配', backAgain.json?.label === 'laneA' || backAgain.json?.label === 'laneB', JSON.stringify(backAgain.json))
home.state.sessions = [{ id: 'indexed-1', requests: 5 }]

// 17) 会话名：设置页列名字而不是 id，完整 id 留在悬停提示里
home.state.sessions = [
  { id: 'session-titled', requests: 7, title: '修复 bili 并发' },
  { id: 'bare-titled', requests: 9, title: '索引用无前缀 id' },
]
await call(router.port, modelCall('session-titled'))
await call(router.port, modelCall('session-bare-titled'))
const titledRows = router.status().stickyMap
check('粘性表带会话名', titledRows.find((row) => row.id === 'session-titled')?.title === '修复 bili 并发',
  JSON.stringify(titledRows.find((row) => row.id === 'session-titled')))
check('索引用无前缀 id 时也取得到名字', titledRows.find((row) => row.id === 'session-bare-titled')?.title === '索引用无前缀 id',
  JSON.stringify(titledRows.find((row) => row.id === 'session-bare-titled')))
check('索引里没有的会话退回空名字（界面显示 id）', titledRows.find((row) => row.id === 's-new')?.title === '',
  JSON.stringify(titledRows.find((row) => row.id === 's-new')))
home.state.sessions = [{ id: 'indexed-1', requests: 5 }]

// 17b) 共享库不再按库体积加权；setLanes 的旧权重参数被忽略，scanNow 只读默认实例
router.setLanes([laneA.port, laneB.port], { [laneA.port]: 300 * 1024 * 1024, [laneB.port]: 10 * 1024 * 1024 })
const unweighted = await call(router.port, modelCall('s-weight-1'))
check('权重参数被忽略、仍按槽位哈希分到某个 lane', unweighted.json?.label === 'laneA' || unweighted.json?.label === 'laneB', JSON.stringify(unweighted.json))
router.setLanes([laneA.port, laneB.port], {})
const unweighted2 = await call(router.port, modelCall('s-weight-2'))
check('无权重时仍能分配 lane', unweighted2.json?.label === 'laneA' || unweighted2.json?.label === 'laneB', JSON.stringify(unweighted2.json))
const scan = await router.scanNow()
check('scanNow 只读默认实例的共享索引',
  scan.ports[String(home.port)]?.ok === true
    && typeof scan.ports[String(home.port)]?.ms === 'number'
    && !(String(laneA.port) in scan.ports)
    && !(String(laneB.port) in scan.ports),
  JSON.stringify(scan))
check('状态标明共享库且不再报告分裂/退役',
  router.status().sharedStore === true
    && (router.status().splitSessions ?? []).length === 0
    && (router.status().retiredLanes ?? []).length === 0,
  JSON.stringify({ sharedStore: router.status().sharedStore, split: router.status().splitSessions, retired: router.status().retiredLanes }))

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

// 18c) egress 身份冲突（bili 的 400）：先清账本，再用原样字节重放一次，客户端只看到成功
const faultLane = pinned === laneA.port ? laneA : laneB
// 共享库多进程下 responder 可能没加载该会话：hadLog=true 但 sessionLoaded=false 也算清账成功。
faultLane.state.resetSessionLoaded = false
faultLane.state.faults = 1
faultLane.state.resets.length = 0
faultLane.seen.length = 0
const replayed = await call(router.port, modelCall('s-new'))
check('egress 400 先清那台实例的账本', faultLane.state.resets.length >= 1, JSON.stringify(faultLane.state.resets))
check('egress 400 用原样字节重放成功', replayed.status === 200 && replayed.json?.port === pinned, `${replayed.status} ${replayed.text}`)
const replayBody = faultLane.seen.filter((row) => row.path === modelPath).at(-1)?.body
check('重放的字节与原请求完全一致', replayBody === smallBody, String(replayBody))
check('状态里记到重放次数', router.status().egressRetries === 1, JSON.stringify(router.status().egressRetries))

// 同一会话紧接着再冲突：账本清一次就够（限速），这一条如实回传 400，由客户端自己重试
faultLane.state.faults = 1
faultLane.state.resets.length = 0
const cooled = await call(router.port, modelCall('s-new'))
check('限速期内不再清账本', faultLane.state.resets.length === 0, JSON.stringify(faultLane.state.resets))
check('限速期内如实回传 400', cooled.status === 400, `${cooled.status} ${cooled.text}`)
check('状态里记到被限速的次数', router.status().egressResetSkipped >= 1, JSON.stringify(router.status().egressResetSkipped))
faultLane.state.faults = 0
faultLane.state.resetSessionLoaded = true

// 换一条没被限速的会话：连续两次冲突也只重放一次，绝不无限重放
// 只发布 laneA，保证这条新会话落在它上面。
router.setLanes([laneA.port])
laneA.state.faults = 2
laneA.state.resets.length = 0
laneA.seen.length = 0
const twice = await call(router.port, modelCall('s-egress-2'))
check('重放后仍冲突就如实回传 400', twice.status === 400, `${twice.status} ${twice.text}`)
check('只重放一次（上游只收到两条请求）',
  laneA.seen.filter((row) => row.path === modelPath).length === 2,
  JSON.stringify(laneA.seen.map((row) => row.path)))
check('这条会话的账本只清一次', laneA.state.resets.length === 1, JSON.stringify(laneA.state.resets))
laneA.state.faults = 0
router.setLanes([laneA.port, laneB.port])

// 18d) 共享库模式下同一个会话的两种 id 写法都留在默认实例（不再有跨实例分裂检测）
home.state.sessions = [
  { id: 'indexed-1', requests: 5 },
  { id: 'split-bare', requests: 9 },
]
const splitPrefixed = await call(router.port, modelCall('session-split-bare'))
const splitBare = await call(router.port, modelCall('split-bare'))
check('共享库已存在的会话两种 id 写法都去默认实例',
  splitPrefixed.json?.label === 'home' && splitBare.json?.label === 'home',
  `${splitPrefixed.json?.label} / ${splitBare.json?.label}`)
check('共享库不再列出分裂会话', (router.status().splitSessions ?? []).length === 0, JSON.stringify(router.status().splitSessions))
home.state.sessions = [{ id: 'indexed-1', requests: 5 }]

// 19) lane 端口没人听时，新会话先被分到它、拒连后由默认实例接手并改钉在默认实例
const dead = createServer(() => {})
await new Promise((resolve) => dead.listen(0, '127.0.0.1', resolve))
const deadPort = dead.address().port
await new Promise((resolve) => dead.close(resolve))
router.setLanes([deadPort])
const fallback = await call(router.port, modelCall('s-dead'))
check('新会话分到的 lane 拒连时由默认实例接手', fallback.json?.label === 'home', JSON.stringify(fallback.json))
check('并把该会话改钉在默认实例',
  router.status().stickyMap.find((row) => row.id === 's-dead')?.port === home.port,
  JSON.stringify(router.status().stickyMap.find((row) => row.id === 's-dead')))

// 20) 共享库模式只读默认实例索引：关闭一条不再使用的 lane 不影响新会话分流
router.setLanes([laneA.port])
await laneB.close()
const afterRetire = await call(router.port, modelCall('s-after-retire'))
check('关闭未发布 lane 后新会话照常分到发布的 lane', afterRetire.json?.label === 'laneA', JSON.stringify(afterRetire.json))
const scanAfterClose = await router.scanNow()
check('关闭 lane 后共享索引仍只报告默认实例', Object.keys(scanAfterClose.ports).length === 1 && scanAfterClose.ports[String(home.port)]?.ok === true, JSON.stringify(scanAfterClose))
check('共享库模式不产生退役 lane', (router.status().retiredLanes ?? []).length === 0, JSON.stringify(router.status().retiredLanes))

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

// 21a) 归属实例拒连的模型请求：**绝不**改发默认实例，如实失败并通知池。
//      这条会话的折叠状态只在那台上面；改发别处等于让另一台也长出一份，bili 会报
//      split-brain，随后那一轮把整段历史原样发给上游——真机 2026-12-10 就是这样把
//      2M token 打进了 1M 的窗口，minimax 回 `context window exceeds limit (2013)`。
const notified = []
router2.setOwnerDownHandler((port) => { notified.push(port) })
home.seen.length = 0
const modelDead = await call(router2.port, modelCall('p-dead'))
check('归属实例拒连时如实失败（503），不回落默认实例',
  modelDead.status === 503 && /no instance answered/.test(modelDead.text), `${modelDead.status} ${modelDead.text}`)
check('默认实例一个字节都没收到这条会话',
  home.seen.filter((row) => row.path === modelPath).length === 0,
  JSON.stringify(home.seen.map((row) => row.path)))
check('拒连不改写粘性', router2.status().stickyMap.find((row) => row.id === 'p-dead')?.port === deadPort,
  JSON.stringify(router2.status().stickyMap.find((row) => row.id === 'p-dead')))
check('路由把拒连通知给池', notified.includes(deadPort), JSON.stringify(notified))
check('状态里记到归属不可用的次数', router2.status().ownerDown >= 1, JSON.stringify(router2.status().ownerDown))
router2.stop()
rmSync(stateDir2, { recursive: true, force: true })

// 21b) 还没有状态的新会话分到的 lane 拒连：默认实例接手，并且**改钉**在默认实例。
//      不改钉的话，下一轮它又会被分回那台（那时它已经在默认实例上有状态了），于是
//      同一条会话在两台之间来回喂，两份状态互相覆盖。
const stateDir4 = mkdtempSync(join(tmpdir(), 'bili-router-check4-'))
const router3 = startBiliRouter({
  port: 0,
  homePort: home.port,
  stateDir: stateDir4,
  homeMaxBytes: 1024,
  indexTtlMs: 0,
  log: routerLog,
})
await sleep(50)
router3.setLanes([deadPort])
const repinned = await call(router3.port, modelCall('s-repin'))
check('新会话的 lane 拒连时由默认实例接手', repinned.json?.label === 'home', JSON.stringify(repinned.json))
check('并把它改钉在默认实例',
  router3.status().stickyMap.find((row) => row.id === 's-repin')?.port === home.port,
  JSON.stringify(router3.status().stickyMap.find((row) => row.id === 's-repin')))
router3.stop()
rmSync(stateDir4, { recursive: true, force: true })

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

// 24) 守护：死掉的 lane 必须能被单独拉回来，端口上已有人应答的必须原样沿用
//     真机 2026-12-09 的形状：pool.json 记着 pid 21772（进程号已被别的进程复用），
//     端口 18800 却 ECONNREFUSED，而池只在启动时跑一次 ensureLanes，于是两条 lane
//     停了十小时没人管。ensureLane 是补上那半边的入口。
const reviveDir = mkdtempSync(join(tmpdir(), 'bili-lane-revive-'))
/** 在给定端口上应答 /__bili/sessions 的最小 bili 替身。 */
const liveLaneScript = join(reviveDir, 'live-lane.mjs')
writeFileSync(
  liveLaneScript,
  [
    "import { createServer } from 'node:http'",
    'const argv = process.argv.slice(2)',
    'const port = Number(argv[argv.indexOf("--port") + 1])',
    'const server = createServer((req, res) => {',
    '  res.writeHead(200, { "content-type": "application/json" })',
    '  res.end(JSON.stringify({ sessions: [] }))',
    '})',
    'server.listen(port, "127.0.0.1")',
    'setInterval(() => {}, 1 << 30)',
  ].join('\n'),
  'utf8',
)
/** 一个被 spawn 就立刻退出的替身：用来证明端口有人答话时不许 spawn。 */
const exitLaneScript = join(reviveDir, 'exit-lane.mjs')
writeFileSync(exitLaneScript, 'process.exit(1)\n', 'utf8')

/** @returns {Promise<number>} A currently free loopback port. */
const freePort = async () => {
  const probe = createServer(() => {})
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

const revivePort = await freePort()
const keptPort = await freePort()
const reviveSupervisor = createLaneSupervisor({
  stateDir: reviveDir,
  biliScript: liveLaneScript,
  startTimeoutMs: 15000,
})
// 记录里是一个早已回收的 pid：isAlive 会说 false 且端口空闲，
// 所以不许拿这个 pid 去 kill 任何东西（那可能是无关进程）。
writeFileSync(join(reviveDir, 'pool.json'), JSON.stringify({
  lanes: [{ name: 'lane-0', port: revivePort, pid: 999999, startedAt: null, action: 'started' }],
}, null, 2), 'utf8')
const revivedRow = await reviveSupervisor.ensureLane({ name: 'lane-0', port: revivePort })
check('死掉的 lane 被单独拉起', revivedRow.action === 'started' && isAlive(revivedRow.pid), JSON.stringify(revivedRow))
const revivedProbe = await probeLane(revivePort)
check('拉起来的 lane 真的在应答', revivedProbe.ok === true, JSON.stringify(revivedProbe))
const revivedState = JSON.parse(readFileSync(join(reviveDir, 'pool.json'), 'utf8'))
check('只改这一条记录、不重写整份清单',
  revivedState.lanes.length === 1 && revivedState.lanes[0].pid === revivedRow.pid,
  JSON.stringify(revivedState))

const keptServer = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ sessions: [] }))
})
await new Promise((resolve) => keptServer.listen(keptPort, '127.0.0.1', resolve))
const keptSupervisor = createLaneSupervisor({
  stateDir: reviveDir,
  biliScript: exitLaneScript,
  startTimeoutMs: 5000,
})
const keptRow = await keptSupervisor.ensureLane({ name: 'lane-1', port: keptPort })
check('端口已有人应答的 lane 原样沿用、不再 spawn', keptRow.action === 'kept', JSON.stringify(keptRow))

// 24b) 进程还活着、端口还没开、且仍在启动宽限期内：按「启动中」处理，**绝不**再 spawn 第二个。
//      真机 lane-3 的 index.db-wal 有 106 MB（其它 lane 只有 26–41 MB），启动期的 WAL 恢复
//      满 CPU 跑十几分钟；90 秒超时后被反复重起，每次都从头恢复，于是永远起不来。
const silentPort = await freePort()
const silent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore', windowsHide: true })
silent.unref()
await sleep(400)
const markerFile = join(reviveDir, 'spawned.txt')
const markerScript = join(reviveDir, 'marker-bili.mjs')
writeFileSync(markerScript, [
  "import { writeFileSync } from 'node:fs'",
  `writeFileSync(${JSON.stringify(markerFile)}, 'spawned')`,
  'setInterval(() => {}, 1 << 30)',
].join('\n'), 'utf8')
const startingSupervisor = createLaneSupervisor({
  stateDir: reviveDir,
  biliScript: markerScript,
  startTimeoutMs: 3000,
})
writeFileSync(join(reviveDir, 'pool.json'), JSON.stringify({
  lanes: [{ name: 'lane-starting', port: silentPort, pid: silent.pid, startedAt: new Date().toISOString(), action: 'started' }],
}, null, 2), 'utf8')
const startingRow = await startingSupervisor.ensureLane({ name: 'lane-starting', port: silentPort })
check('进程活着、端口未开、仍在宽限期：按启动中处理', startingRow.action === 'starting', JSON.stringify(startingRow))
check('启动中时绝不 spawn 第二个进程', !existsSync(markerFile))
try { process.kill(silent.pid) } catch { /* 已经退出 */ }

// 24c) 忙和死是两件事：CPU 持续增长的进程不能被当成楔死杀掉。
const burner = spawn(process.execPath, ['-e', 'const t = Date.now(); while (Date.now() - t < 6000) {}'], { stdio: 'ignore', windowsHide: true })
await sleep(400)
const busy = await isProcessBusy(burner.pid, 1200)
check('满 CPU 的进程判为「忙」（不会被当楔死杀掉）', busy === true, String(busy))
check('读不到 CPU 时返回 null（退回老口径）', processCpuSeconds(999999) === null)
try { process.kill(burner.pid) } catch { /* 已经退出 */ }
await new Promise((resolve) => keptServer.close(resolve))
try { process.kill(revivedRow.pid) } catch {}
rmSync(reviveDir, { recursive: true, force: true })

// 25) 共享库启动：lane 不继承 BILI_SESSIONS_DIR，且多条 lane 串行拉起
//     所有实例必须打开 bili 配置里的同一个 index.db；同时冷启动会争 SQLite 写锁。
const sharedDir = mkdtempSync(join(tmpdir(), 'bili-lane-shared-'))
const sharedLog = join(sharedDir, 'events.ndjson')
const sharedScript = join(sharedDir, 'shared-lane.mjs')
writeFileSync(sharedScript, [
  "import { appendFileSync } from 'node:fs'",
  "import { createServer } from 'node:http'",
  "const argv = process.argv.slice(2)",
  "const port = Number(argv[argv.indexOf('--port') + 1])",
  "appendFileSync(process.env.BILI_TEST_LOG, JSON.stringify({ event: 'start', port, sessionsDir: process.env.BILI_SESSIONS_DIR ?? null }) + '\\n')",
  "const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ sessions: [] })) })",
  "setTimeout(() => { server.listen(port, '127.0.0.1', () => appendFileSync(process.env.BILI_TEST_LOG, JSON.stringify({ event: 'ready', port }) + '\\n')) }, 250)",
  "setInterval(() => {}, 1 << 30)",
].join('\n'), 'utf8')
const sharedPortA = await freePort()
const sharedPortB = await freePort()
const previousSessionsEnv = process.env.BILI_SESSIONS_DIR
process.env.BILI_SESSIONS_DIR = 'should-be-dropped'
process.env.BILI_TEST_LOG = sharedLog
const sharedSupervisor = createLaneSupervisor({ stateDir: sharedDir, biliScript: sharedScript, startTimeoutMs: 10000 })
const sharedRows = await sharedSupervisor.ensureLanes([
  { name: 'lane-shared-0', port: sharedPortA },
  { name: 'lane-shared-1', port: sharedPortB },
])
const events = readFileSync(sharedLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
check('lane 启动时去掉了 BILI_SESSIONS_DIR', events.filter((row) => row.event === 'start').every((row) => row.sessionsDir === null), JSON.stringify(events))
check('两条共享库 lane 都拉起成功', sharedRows.length === 2 && sharedRows.every((row) => row.action === 'started'), JSON.stringify(sharedRows))
const readyA = events.findIndex((row) => row.event === 'ready' && row.port === sharedPortA)
const startB = events.findIndex((row) => row.event === 'start' && row.port === sharedPortB)
check('第二条 lane 等第一条就绪后才启动（串行）', readyA >= 0 && startB > readyA, JSON.stringify(events))
sharedSupervisor.stopAll()
if (previousSessionsEnv === undefined) delete process.env.BILI_SESSIONS_DIR
else process.env.BILI_SESSIONS_DIR = previousSessionsEnv
delete process.env.BILI_TEST_LOG
await sleep(100)

// 25b) 独立多库启动：每条 lane 获得自己的 BILI_SESSIONS_DIR
const isoLaneDir = mkdtempSync(join(tmpdir(), 'bili-lane-iso-'))
const isoLaneLog = join(isoLaneDir, 'events.ndjson')
const isoPortA = await freePort()
const isoPortB = await freePort()
process.env.BILI_TEST_LOG = isoLaneLog
const isoSupervisor = createLaneSupervisor({ stateDir: isoLaneDir, biliScript: sharedScript, startTimeoutMs: 10000, sharedStore: false })
const isoRows = await isoSupervisor.ensureLanes([
  { name: 'lane-iso-0', port: isoPortA },
  { name: 'lane-iso-1', port: isoPortB },
])
const isoEvents = readFileSync(isoLaneLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
const isoStarts = isoEvents.filter((row) => row.event === 'start')
check('独立多库 lane 各自带 BILI_SESSIONS_DIR', isoStarts.length === 2 && isoStarts.every((row) => typeof row.sessionsDir === 'string' && /lane-iso-[01][\\/]sessions$/.test(row.sessionsDir)), JSON.stringify(isoStarts))
check('独立多库两条 lane 都拉起成功', isoRows.length === 2 && isoRows.every((row) => row.action === 'started'), JSON.stringify(isoRows))
isoSupervisor.stopAll()
delete process.env.BILI_TEST_LOG
await sleep(100)
rmSync(isoLaneDir, { recursive: true, force: true })
rmSync(sharedDir, { recursive: true, force: true })

// 26) 多 DB 多实例：逐实例索引、归属认领、体积加权、分裂固定归属与不可读 lane 退役
const isoDir = mkdtempSync(join(tmpdir(), 'bili-router-iso-'))
const isoHome = await startFake('isoHome', [{ id: 'iso-home', requests: 2 }])
const isoA = await startFake('isoA', [{ id: 'iso-a', requests: 4 }])
const isoB = await startFake('isoB', [{ id: 'iso-b', requests: 6 }])
const isoRouter = startBiliRouter({
  port: 0,
  homePort: isoHome.port,
  stateDir: isoDir,
  sharedStore: false,
  indexTtlMs: 0,
  log: routerLog,
})
await sleep(50)
isoRouter.setLanes([isoA.port, isoB.port], { [isoA.port]: 100, [isoB.port]: 100 })
const isoHomeCall = await call(isoRouter.port, modelCall('iso-home'))
check('多 DB 模式从默认实例认领已有会话', isoHomeCall.json?.label === 'isoHome', JSON.stringify(isoHomeCall.json))
const isoACall = await call(isoRouter.port, modelCall('iso-a'))
const isoBCall = await call(isoRouter.port, modelCall('iso-b'))
check('多 DB 模式从各自 lane 认领已有会话', isoACall.json?.label === 'isoA' && isoBCall.json?.label === 'isoB', `${isoACall.json?.label}/${isoBCall.json?.label}`)
const isoStatus0 = isoRouter.status()
check('多 DB 模式标记 sharedStore=false 并扫描所有实例', isoStatus0.sharedStore === false && Object.keys(isoStatus0.scan.ports).length === 3, JSON.stringify(isoStatus0.scan.ports))
const isoBeforeWeights = isoStatus0.stickyMap.length
isoRouter.setLanes([isoA.port, isoB.port], { [isoA.port]: 300 * 1024 * 1024, [isoB.port]: 10 * 1024 * 1024 })
const isoWeighted = await call(isoRouter.port, modelCall('iso-weight'))
check('多 DB 模式新会话落到库更小的 lane', isoWeighted.json?.label === 'isoB', `${isoWeighted.json?.label} sticky=${isoBeforeWeights}`)
isoA.state.sessions.push({ id: 'iso-split', requests: 5 })
isoB.state.sessions.push({ id: 'iso-split', requests: 50 })
const isoSplit = await call(isoRouter.port, modelCall('iso-split'))
const isoSplitStatus = isoRouter.status()
check('多 DB 模式分裂会话固定到副本更完整的一边', isoSplit.json?.label === 'isoB' && isoSplitStatus.splitSessions.some((row) => row.copies.length === 2), JSON.stringify(isoSplitStatus.splitSessions))
isoB.state.indexStatus = 500
const isoBlocked = await call(isoRouter.port, modelCall('iso-blocked'))
check('多 DB 模式任一 lane 索引不可读时新会话留在默认实例', isoBlocked.json?.label === 'isoHome', JSON.stringify(isoBlocked.json))
isoB.state.indexStatus = 200
isoRouter.setLanes([isoA.port])
isoB.state.indexStatus = 500
for (let round = 0; round < 3; round += 1) await call(isoRouter.port, modelCall(`iso-retire-${round}`))
const isoAfterRetire = await call(isoRouter.port, modelCall('iso-after-retire'))
const isoRetiredStatus = isoRouter.status()
check('多 DB 模式连续不可读且已下线的 lane 退出扫描后新会话恢复分流', isoRetiredStatus.retiredLanes.includes(isoB.port) && isoAfterRetire.json?.label === 'isoA', `${JSON.stringify(isoRetiredStatus.retiredLanes)} -> ${isoAfterRetire.json?.label}`)
isoRouter.stop()
await isoHome.close()
await isoA.close()
await isoB.close()
rmSync(isoDir, { recursive: true, force: true })
await home.close()
await laneA.close()
rmSync(stateDir, { recursive: true, force: true })

process.stdout.write(`\n通过 ${passed} 项，失败 ${failures.length} 项\n`)
for (const line of failures) process.stdout.write(`  ✗ ${line}\n`)
process.exitCode = failures.length === 0 ? 0 : 1
