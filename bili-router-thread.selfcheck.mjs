#!/usr/bin/env node
/**
 * Threaded-router self-check.
 *
 * `bili-pool.selfcheck.mjs` exercises the routing rules against the in-process
 * router. This one checks the *other* half: the handle the host actually uses,
 * which runs the same router on a worker thread. What has to hold here is the
 * contract that made the move possible in the first place —
 *
 *  - the port is bound **before** `startBiliRouterThread()` returns (the host
 *    announces `BILLION_CONTEXT_ATTACH` synchronously right after), and
 *  - every later call (`setLanes`, `status`, `scanNow`, owner-down, `stop`) still
 *    behaves exactly like the in-process handle, across the thread boundary.
 *
 * Nothing here needs a real bili: fake upstreams echo their own port.
 *
 * Usage: node bili-router-thread.selfcheck.mjs
 */

import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startBiliRouterThread } from './bili-router-thread.mjs'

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

/**
 * Start a fake bili instance that echoes its own port.
 * @param {string} label Instance label echoed in every answer.
 * @param {Array<{id: string, requests?: number}>} [sessions] Index rows.
 * @returns {Promise<object>} Handle with `port`, `seen`, `close`.
 */
async function startFake(label, sessions = []) {
  /** @type {Array<{method: string, path: string, headers: object, body: string}>} */
  const seen = []
  const server = createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method, path: req.url, headers: req.headers, body })
      if (req.url.startsWith('/__bili/sessions')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ sessions }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ label, port: boundPort, path: req.url, body }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const boundPort = server.address().port
  return { label, port: boundPort, seen, close: () => new Promise((resolve) => server.close(resolve)) }
}

/**
 * One request through the router.
 * @param {number} port Router port.
 * @param {object} options Request options.
 * @returns {Promise<{status: number, json: any, text: string}>} Response.
 */
function call(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const outHeaders = { ...headers }
    if (body !== null) outHeaders['content-length'] = String(Buffer.byteLength(body))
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
    if (body !== null) req.end(body)
    else req.end()
  })
}

const stateDir = mkdtempSync(join(tmpdir(), 'bili-router-thread-check-'))
const home = await startFake('home', [{ id: 'indexed-1', requests: 5 }])
const lane = await startFake('lane', [])

const modelPath = '/v1/chat/completions'
const smallBody = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })
/** @param {string} id Conversation id. @returns {object} Model request options. */
const modelCall = (id) => ({
  method: 'POST', path: modelPath, headers: { 'x-bili-plugin-conversation': id }, body: smallBody,
})

// ── 1) 返回即已绑定 ──────────────────────────────────────────────────────────
// 不 sleep：宿主在 startBiliRouterThread() 返回后立刻宣告附着目标，端口必须是活的。
const logs = []
const router = startBiliRouterThread({
  port: 0,
  homePort: home.port,
  stateDir,
  homeMaxBytes: 1024,
  indexTtlMs: 0,
  log: (line) => logs.push(line),
})
check('返回时端口已绑定', router.listening === true && router.port > 0, `port=${router.port}`)
const immediate = await call(router.port, { path: '/__bili/health' })
check('返回后第一个请求立刻被应答', immediate.status === 200 && immediate.json?.label === 'home', immediate.text)

// ── 2) 分流与粘性 ────────────────────────────────────────────────────────────
const beforeLanes = await call(router.port, modelCall('s-before'))
check('无 lane 时回默认实例', beforeLanes.json?.label === 'home', JSON.stringify(beforeLanes.json))

await router.setLanes([lane.port])
const assigned = await call(router.port, modelCall('s-new'))
check('新会话分到 lane', assigned.json?.label === 'lane', JSON.stringify(assigned.json))
const again = await call(router.port, modelCall('s-new'))
check('粘住同一台', again.json?.label === 'lane', JSON.stringify(again.json))

// ── 3) 跨线程的状态读取 ──────────────────────────────────────────────────────
const status = await router.status()
check('status() 带回分流计数', status.modelRouted >= 2 && status.lanes.includes(lane.port), JSON.stringify({ routed: status.modelRouted, lanes: status.lanes }))
check('status() 带回粘性表', status.stickyMap.some((row) => row.id === 's-new' && row.port === lane.port), JSON.stringify(status.stickyMap))
const scan = await router.scanNow()
check('scanNow() 只读默认实例的共享索引',
  scan.ports[String(home.port)]?.ok === true && !(String(lane.port) in scan.ports),
  JSON.stringify(scan.ports))
check('status() 标明共享库', status.sharedStore === true, JSON.stringify(status.sharedStore))

// ── 4) 归属实例拒连的通知 ────────────────────────────────────────────────────
const dead = createServer(() => {})
await new Promise((resolve) => dead.listen(0, '127.0.0.1', resolve))
const deadPort = dead.address().port
await new Promise((resolve) => dead.close(resolve))
const stateDir2 = mkdtempSync(join(tmpdir(), 'bili-router-thread-check2-'))
writeFileSync(join(stateDir2, 'sticky.json'), JSON.stringify({ v: 4, sticky: { 'p-dead': deadPort } }), 'utf8')
const router2 = startBiliRouterThread({ port: 0, homePort: home.port, stateDir: stateDir2, indexTtlMs: 0 })
const notified = []
router2.setOwnerDownHandler((port) => notified.push(port))
const refused = await call(router2.port, modelCall('p-dead'))
check('归属实例拒连时如实 503', refused.status === 503, `${refused.status} ${refused.text}`)
check('拒连通知到达宿主线程', notified.includes(deadPort), JSON.stringify(notified))
check('拒连不改写粘性', (await router2.status()).stickyMap.some((row) => row.id === 'p-dead' && row.port === deadPort))
await router2.stop()

// ── 5) 同步停止后端口立刻可再绑 ──────────────────────────────────────────────
const fixed = createServer(() => {})
await new Promise((resolve) => fixed.listen(0, '127.0.0.1', resolve))
const fixedPort = fixed.address().port
await new Promise((resolve) => fixed.close(resolve))

const router3 = startBiliRouterThread({ port: fixedPort, homePort: home.port, stateDir, indexTtlMs: 0 })
check('指定端口绑定成功', router3.listening === true && router3.port === fixedPort, `port=${router3.port}`)
router3.stopSync()
// 宿主就是这么换路由的：同步停掉旧的，紧接着在同一个端口上起新的。
const router4 = startBiliRouterThread({ port: fixedPort, homePort: home.port, stateDir, indexTtlMs: 0 })
check('stopSync 之后同一端口立刻可再绑', router4.listening === true && router4.port === fixedPort, `port=${router4.port}`)
await router4.stop()

// ── 6) 端口被占：必须报绑定失败，而不是假装在服务 ────────────────────────────
const occupied = createServer(() => {})
await new Promise((resolve) => occupied.listen(0, '127.0.0.1', resolve))
const occupiedPort = occupied.address().port
let bindError = null
const router5 = startBiliRouterThread({
  port: occupiedPort,
  homePort: home.port,
  stateDir,
  onBindError: (error) => { bindError = error },
})
check('端口被占时如实报失败', router5.listening === false && bindError !== null, `listening=${router5.listening} err=${String(bindError)}`)
await new Promise((resolve) => occupied.close(resolve))

await router.stop()
await lane.close()
await home.close()
rmSync(stateDir, { recursive: true, force: true })
rmSync(stateDir2, { recursive: true, force: true })

if (failures.length > 0) {
  process.stderr.write(`bili-router-thread selfcheck: ${failures.length} failed, ${passed} passed\n`)
  for (const line of failures) process.stderr.write(`  ✗ ${line}\n`)
  process.exit(1)
}
process.stdout.write(`bili-router-thread selfcheck: ${passed} passed\n`)
await sleep(10)
process.exit(0)
