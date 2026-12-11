#!/usr/bin/env node
/**
 * End-to-end check for the lane guard in `bili-pool-host.mjs`.
 *
 * `bili-pool.selfcheck.mjs` covers the router and the single-lane repair path in
 * isolation. This one covers the wiring that actually failed on the machine: the
 * health tick runs forever, `ensureLanes` runs once, and before the guard existed
 * a lane that died after startup was never brought back. Nothing here needs a
 * real bili — the "bili" is a tiny HTTP server that answers the session index,
 * which is exactly what the liveness probe asks for.
 *
 * Usage: node bili-pool-revive.selfcheck.mjs
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startBiliPool } from './bili-pool-host.mjs'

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
  failures.push(name + (detail === '' ? '' : ' — ' + detail))
}

/** @param {number} ms Delay. @returns {Promise<void>} Resolves after the delay. */
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/**
 * Reserve a loopback port that nothing holds right now.
 * @returns {Promise<number>} Free port.
 */
const freePort = async () => {
  const probe = createServer(() => {})
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/**
 * Answer the lane probe on the given port, forever.
 * @returns {Promise<{port: number, close: () => Promise<void>}>} Handle.
 */
const answeringInstance = async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ sessions: [] }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const stateDir = mkdtempSync(join(tmpdir(), 'bili-guard-check-'))
// 假 bili：吃 start --host --port，然后一直在那个端口上应答会话索引。
const fakeBili = join(stateDir, 'fake-bili.mjs')
writeFileSync(fakeBili, [
  "import { createServer } from 'node:http'",
  'const argv = process.argv.slice(2)',
  'const port = Number(argv[argv.indexOf("--port") + 1])',
  'createServer((req, res) => {',
  '  res.writeHead(200, { "content-type": "application/json" })',
  '  res.end(JSON.stringify({ sessions: [] }))',
  '}).listen(port, "127.0.0.1")',
  'setInterval(() => {}, 1 << 30)',
].join('\n'), 'utf8')

// 默认实例先由假服务占住：ensureHome 会判 kept，不会去 spawn 真的 bili。
const home = await answeringInstance()
const basePort = await freePort()
const secondPort = await freePort()

/** 路由替身：只记下被发布的端口，守查看的就是这份集合。 */
const published = []
const router = {
  setLanes: (ports) => { published.length = 0; published.push(...ports) },
  scanNow: async () => ({ at: Date.now(), ports: {} }),
  status: () => ({ lanes: [...published] }),
}

const logger = { info: () => {}, warn: () => {} }
const pool = await startBiliPool({
  logger,
  router,
  options: {
    enabled: true,
    lanes: 2,
    basePort,
    lanePort: home.port,
    stateDir,
    biliScript: fakeBili,
    healthIntervalMs: 1000,
    pageCacheKib: 0,
  },
})

const readLanes = () => JSON.parse(readFileSync(join(stateDir, 'pool.json'), 'utf8')).lanes

const initial = readLanes()
check('两条 lane 都起来了', initial.length === 2 && initial.every((row) => row.action === 'started'),
  JSON.stringify(initial))
check('两条 lane 都发布了给路由', published.length === 2, JSON.stringify(published))

// 把第一条 lane 杀掉：这正是真机上的形状（进程没了、端口没人听）。
const victim = initial[0]
try {
  process.kill(victim.pid)
} catch {}
await sleep(1500)
const afterKill = readLanes().find((row) => row.name === victim.name)
check('进程刚死时还没复活（下一轮巡检才动）', afterKill.pid === victim.pid, JSON.stringify(afterKill))

// 守护定时器周期 = max(healthMs, 5s)；给它两轮的时间。
let revivedRow = null
const deadline = Date.now() + 40_000
while (Date.now() < deadline) {
  await sleep(1000)
  const row = readLanes().find((item) => item.name === victim.name)
  if (row !== null && row !== undefined && row.pid !== victim.pid && row.action === 'started') {
    let alive = false
    try {
      process.kill(row.pid, 0)
      alive = true
    } catch {}
    if (alive) {
      revivedRow = row
      break
    }
  }
}
check('死掉的 lane 被守护重新拉起', revivedRow !== null, JSON.stringify(readLanes()))
check('恢复的 lane 重新进入发布集合',
  revivedRow !== null && published.includes(victim.port), JSON.stringify(published))

const status = await pool.status()
check('状态里能看到守护现场', typeof status.revive === 'object' && Array.isArray(status.revive.lanes),
  JSON.stringify(status.revive))
check('状态里没有把还活着的 lane 误报成不可用',
  status.lanes.every((row) => row.health?.ok !== false), JSON.stringify(status.lanes))

await pool.stop()
await home.close()
rmSync(stateDir, { recursive: true, force: true })

process.stdout.write('\n通过 ' + passed + ' 项，失败 ' + failures.length + ' 项\n')
for (const line of failures) process.stdout.write('  ✗ ' + line + '\n')
process.exitCode = failures.length === 0 ? 0 : 1
