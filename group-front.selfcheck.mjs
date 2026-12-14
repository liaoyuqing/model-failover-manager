/**
 * group-front.mjs 的离线自检：只验「前端模式」与「局域网网关」的三处运行差异，
 * 不跑完整的生成链路（那一段与局域网网关共用、且本次未改）。
 *
 * 运行：node group-front.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { startGroupFront } from './group-front.mjs'
import { startLanGateway } from './lan-gateway.mjs'

let passed = 0
const check = async (name, fn) => {
  try {
    await fn()
    passed += 1
    console.log('  ok   ' + name)
  } catch (err) {
    console.log('  FAIL ' + name + ' :: ' + (err && err.message ? err.message : err))
    process.exitCode = 1
  }
}

/** 最小 runtime：生成链路不会被走到（resolveRoute 返回 null），只够验证运行参数。 */
const fakeRuntime = () => ({
  describeRoutes: () => [],
  resolveRoute: () => null,
  firstCandidate: () => null,
  nextCandidate: () => null,
  llm: () => null,
  attachments: () => null,
  systemAsUserTurn: () => false,
  liveProviderIdOf: (provider) => provider,
  onFailure: () => {},
})

const logger = { info: () => {}, warn: () => {} }

console.log('[front] 运行参数')
await check('前端只绑回环、不要求令牌、状态槽独立', async () => {
  const handle = await startGroupFront({ port: 0, logger, runtime: fakeRuntime() })
  try {
    const st = handle.status()
    assert.equal(st.listening, true, '前端必须在监听')
    assert.equal(st.bindHost, '127.0.0.1', '前端只绑回环')
    assert.ok(Number.isInteger(st.port) && st.port > 0, 'port 传 0 时要回真实端口')
    // 不带任何 Authorization：不能是 401。
    const res = await fetch(`http://127.0.0.1:${st.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'unknown-group', messages: [] }),
    })
    assert.notEqual(res.status, 401, '前端不要求令牌：未知路由也该是 4xx 业务错误，不是 401')
  } finally {
    await handle.stop()
  }
})

await check('局域网网关的默认行为不变：绑 0.0.0.0 且无令牌一律 401', async () => {
  const handle = await startLanGateway({ port: 0, logger, runtime: fakeRuntime(), token: 'secret-token' })
  try {
    const st = handle.status()
    assert.equal(st.bindHost, '0.0.0.0', '局域网网关仍绑 0.0.0.0')
    const res = await fetch(`http://127.0.0.1:${st.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'anything', messages: [] }),
    })
    assert.equal(res.status, 401, '局域网网关无令牌必须 401')
    const authed = await fetch(`http://127.0.0.1:${st.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token' },
      body: JSON.stringify({ model: 'anything', messages: [] }),
    })
    assert.notEqual(authed.status, 401, '带对令牌不应再是 401')
  } finally {
    await handle.stop()
  }
})

await check('两个实例互不接管：同时在监听，各用各的端口', async () => {
  const front = await startGroupFront({ port: 0, logger, runtime: fakeRuntime() })
  const lan = await startLanGateway({ port: 0, logger, runtime: fakeRuntime(), token: 't' })
  try {
    assert.notEqual(front.status().port, lan.status().port, '两个实例不能抢同一个端口')
    assert.equal(front.status().listening, true)
    assert.equal(lan.status().listening, true)
  } finally {
    await front.stop()
    await lan.stop()
  }
})

console.log(`\n${passed} 项通过${process.exitCode === 1 ? '（有失败）' : ''}`)
