#!/usr/bin/env node
/**
 * 回归：Providers Hub 风格的 caa- 前缀门面 + token 记账代理 + minimax 压缩 shim。
 *
 * 旧实现把会话播种写成 `adapter.stream = seam`，写入会穿透两层 Proxy 改掉底层
 * adapter.stream；前缀门面下一次动态解析 target.stream 时就得到 seam 自身，
 * seam → 门面 → seam 同步无限递归，抛 `RangeError: Maximum call stack size exceeded`。
 *
 * 这里走宿主真实路径 `prepareCall()` 返回的 `call.stream()`，断言不递归、请求真的
 * 走到回环、带会话身份，并且原始 stream 与 stop 后的注册表都保持完好。
 *
 * 用法：node minimax-prefix-regression.selfcheck.mjs
 */

import { createServer as createTcpServer } from 'node:net'

import { createPrefixedLlmFacade } from './compat/model-failover-provider-prefix/llm-prefix-facade.mjs'
import { startMinimaxCompressShim } from './minimax-compress-shim.mjs'

let passed = 0
const failures = []

/** @param {string} name 断言名 @param {boolean} condition 结果 @param {string} [detail] 补充 */
function check(name, condition, detail = '') {
  if (condition) { passed += 1; return }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = createTcpServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = address !== null && typeof address === 'object' ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('未取到空闲端口'))))
    })
  })
}

const originalFetch = globalThis.fetch
let activeShim = null
let restartedShim = null

try {
  const inferUrl = 'https://agent.minimax.cn/mavis/api/v1/llm/v1/messages'
  const payload = {
    model: 'MiniMax-M3.1-Flash',
    stream: true,
    max_tokens: 128000,
    system: [{ type: 'text', text: '你是助手' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: '你好' }] },
      { role: 'assistant', content: [{ type: 'text', text: '你好' }] },
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
    ],
  }
  const upstreamSse = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":11}}}\n\n'

  /** 仿 Providers Hub MiniMaxAdapter：prepareCall 返回动态 this.stream 的 call，私有字段校验 this。 */
  class MiniMaxAdapter {
    #account = 'acct-regression'

    fetcherFor() {
      const account = this.#account
      return async (input, init) => {
        if (account !== 'acct-regression') throw new Error('fetcherFor 丢了 this')
        // 动态读 globalThis.fetch：自检用它扮演 bili 与上游。
        return globalThis.fetch(input, init)
      }
    }

    async resolveModel(provider, model) {
      return { provider, id: model, name: model, contextWindow: 1_000_000, maxOutput: 128_000 }
    }

    async prepareCall(provider, model, signal) {
      return {
        model: await this.resolveModel(provider, model, signal),
        stream: (options) => this.stream(options),
      }
    }

    async *stream(options) {
      const response = await this.fetcherFor(this.#account)(inferUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer token-regression' },
        body: JSON.stringify(payload),
        signal: options?.signal,
      })
      yield { text: await response.text(), options }
    }
  }

  const rawAdapter = new MiniMaxAdapter()
  const originalRawStream = rawAdapter.stream
  const registrations = new Map()

  // 仿 dsh-providers-hub lib/llm-register-compat.js 的 token 记账 Proxy：
  // get('stream') 每次转发时再次读取 target.stream；没有 set trap（写入落到 target）。
  const ledger = { prepareCalls: 0, streamCalls: 0 }
  const tokenLedgerProxy = new Proxy(rawAdapter, {
    get(target, prop) {
      if (prop === 'stream') {
        return (options) => {
          ledger.streamCalls += 1
          return target.stream.call(target, options)
        }
      }
      if (prop === 'prepareCall') {
        return async (...args) => {
          ledger.prepareCalls += 1
          const call = await target.prepareCall(...args)
          if (call === null || typeof call !== 'object' || typeof call.stream !== 'function') return call
          const innerStream = call.stream
          return {
            ...call,
            stream: (options) => {
              ledger.streamCalls += 1
              return innerStream.call(target, options)
            },
          }
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  // 仿宿主 LlmRuntime：注册表项是普通可变对象，prepareCall 从 registration.adapter 取适配器。
  const realLlm = {
    adapters: registrations,
    registerAdapter(providers, adapter) {
      const ids = Array.from(providers)
      for (const id of ids) registrations.set(id, { adapter, provider: id })
      let released = false
      return () => {
        if (released) return
        released = true
        for (const id of ids) {
          if (registrations.get(id)?.adapter === adapter) registrations.delete(id)
        }
      }
    },
    async prepareCall(config, ...args) {
      const registration = registrations.get(config?.provider)
      if (registration === undefined) throw new Error('no adapter registered for provider ' + String(config?.provider))
      return await registration.adapter.prepareCall(config.provider, config.model, ...args)
    },
  }

  const facade = createPrefixedLlmFacade(realLlm, { prefix: 'caa-' })
  const release = facade.registerAdapter(['minimax'], tokenLedgerProxy)
  const facadeAdapter = registrations.get('caa-minimax')?.adapter
  check('前缀门面注册出 caa-minimax，并包住 token 记账代理',
    facadeAdapter !== undefined && facadeAdapter !== tokenLedgerProxy && facadeAdapter !== rawAdapter)
  check('装 shim 前原始 stream 未变', rawAdapter.stream === originalRawStream)

  const ctx = { get: (name) => (name === 'llm' ? { adapters: registrations } : undefined) }
  const port = await getFreePort()
  activeShim = await startMinimaxCompressShim({ ctx, port, hosts: ['127.0.0.1'] })
  const initialStatus = activeShim.status()
  check('shim 监听并接管 caa-minimax',
    initialStatus.listening === true && initialStatus.effective === true && initialStatus.targets.includes('caa-minimax'),
    JSON.stringify(initialStatus))
  const wrappedAdapter = registrations.get('caa-minimax')?.adapter
  check('会话代理装在注册表最外层，不替换门面 / 记账 / 原始 adapter',
    wrappedAdapter !== facadeAdapter && wrappedAdapter !== tokenLedgerProxy && wrappedAdapter !== rawAdapter)
  check('不改写原始 adapter.stream', rawAdapter.stream === originalRawStream)
  check('注册表项没有被判定为不可替换', !initialStatus.notes.some((note) => note.includes('已被其他包装器占用')),
    JSON.stringify(initialStatus.notes))

  /** bili 侧看到的回环请求（验会话身份是否真带到了）。 */
  const loopback = []
  /** 原始 fetcher 在回退后的直发请求。 */
  const direct = []
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input)
    if (url.includes('/minimax/')) {
      loopback.push({ url, init })
      return new Response('', { status: 410 })
    }
    direct.push({ url, init })
    return new Response(upstreamSse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  /** @type {Array<{text: string, options: any}>} */
  const received = []
  let thrown = null
  try {
    const prepared = await wrappedAdapter.prepareCall('caa-minimax', 'MiniMax-M3.1-Flash')
    check('prepareCall 结果保留模型信息', prepared?.model?.id === 'MiniMax-M3.1-Flash', JSON.stringify(prepared?.model))
    for await (const piece of prepared.stream({
      sessionId: 'sess-regression-1',
      provider: 'caa-minimax',
      model: { contextWindow: 1_000_000, maxOutput: 128_000 },
    })) {
      received.push(piece)
    }
  } catch (error) {
    thrown = error
  }
  check('真实前缀门面下 prepareCall→call.stream 不抛 Maximum call stack size exceeded',
    thrown === null, thrown === null ? '' : String(thrown?.stack ?? thrown))
  check('原调用链的 token 记账层真实经过', ledger.prepareCalls === 1 && ledger.streamCalls >= 1,
    JSON.stringify(ledger))
  check('stream 拿回上游原文', received.length === 1 && received[0].text.includes('message_start'),
    JSON.stringify(received).slice(0, 160))
  check('门面把 stream 选项里的 provider 翻回 minimax',
    received[0]?.options?.provider === 'minimax', JSON.stringify(received[0]?.options?.provider))

  const status = activeShim.status()
  check('请求到达回环而不是在门面里栈溢出', status.intercepted === 1 && loopback.length === 1,
    JSON.stringify({ intercepted: status.intercepted, fallback: status.fallback, loopback: loopback.length }))
  check('回环请求带上了 x-session-id',
    loopback[0]?.init?.headers?.['x-session-id'] === 'sess-regression-1',
    JSON.stringify(loopback[0]?.init?.headers ?? null))
  check('410 fallback 后由原始 fetcher 直发上游',
    direct.length === 1 && direct[0].url === inferUrl
    && direct[0].init?.headers?.authorization === 'Bearer token-regression',
    JSON.stringify(direct.map((row) => row.url)))
  check('原始 stream 在调用后仍是原函数，代理未穿透写回', rawAdapter.stream === originalRawStream)

  await activeShim.stop()
  activeShim = null
  check('stop 后注册表恢复为原前缀门面代理', registrations.get('caa-minimax')?.adapter === facadeAdapter)
  check('stop 后原始 fetcherFor 不再带 shim 包装',
    typeof rawAdapter.fetcherFor === 'function' && rawAdapter.fetcherFor.__mfMinimaxShimPortal === undefined)
  check('stop 后原始 stream 仍是原函数', rawAdapter.stream === originalRawStream)

  // 重新启用：不应把旧会话代理叠在注册表上，原始 stream 依然不能被写。
  restartedShim = await startMinimaxCompressShim({ ctx, port, hosts: ['127.0.0.1'] })
  const wrappedAgain = registrations.get('caa-minimax')?.adapter
  check('重启后重新装会话代理，且不叠层', wrappedAgain !== facadeAdapter && rawAdapter.stream === originalRawStream
    && restartedShim.status().effective === true,
    JSON.stringify({ effective: restartedShim.status().effective, notes: restartedShim.status().notes }))
  const receivedAgain = []
  let thrownAgain = null
  try {
    const preparedAgain = await wrappedAgain.prepareCall('caa-minimax', 'MiniMax-M3.1-Flash')
    for await (const piece of preparedAgain.stream({
      sessionId: 'sess-regression-2',
      provider: 'caa-minimax',
      model: { contextWindow: 1_000_000, maxOutput: 128_000 },
    })) receivedAgain.push(piece)
  } catch (error) {
    thrownAgain = error
  }
  check('重启后 prepareCall→call.stream 仍正常', thrownAgain === null && receivedAgain.length === 1,
    thrownAgain === null ? '' : String(thrownAgain?.stack ?? thrownAgain))
  await restartedShim.stop()
  restartedShim = null
  check('重启后 stop 也恢复注册表', registrations.get('caa-minimax')?.adapter === facadeAdapter)

  release()
  check('释放前缀门面注册后路由清空', !registrations.has('caa-minimax'))
} catch (error) {
  failures.push('未捕获异常：' + String(error?.stack ?? error))
} finally {
  globalThis.fetch = originalFetch
  if (activeShim !== null) { try { await activeShim.stop() } catch { /* 清理 */ } }
  if (restartedShim !== null) { try { await restartedShim.stop() } catch { /* 清理 */ } }
}

process.stdout.write(`\n通过 ${passed} 项，失败 ${failures.length} 项\n`)
for (const line of failures) process.stdout.write(`  ✗ ${line}\n`)
process.exitCode = failures.length === 0 ? 0 : 1
