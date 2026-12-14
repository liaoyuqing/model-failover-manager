/**
 * group-front-adapter.mjs 的离线自检：纯函数转换 + 一条真实的 SSE 往返。
 *
 * 运行：node group-front-adapter.selfcheck.mjs
 */

import http from 'node:http'
import assert from 'node:assert/strict'
import {
  GROUP_FRONT_PROVIDER,
  chunksFromFrame,
  closeStream,
  createGroupFrontAdapter,
  createStreamState,
  toHostFinish,
  toHostUsage,
  toOpenAiMessages,
  toOpenAiTools,
} from './group-front-adapter.mjs'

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

console.log('[unit] 请求侧转换')
await check('system 合并到最前，user/assistant/tool 各就各位', () => {
  const out = toOpenAiMessages([
    { role: 'system', content: [{ type: 'text', text: '你是助手' }] },
    { role: 'user', content: [{ type: 'text', text: '读文件' }] },
    { role: 'assistant', content: [{ type: 'text', text: '好' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"p":"a"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '内容' }] },
  ], '额外系统提示')
  assert.equal(out[0].role, 'system')
  assert.equal(out[0].content, '额外系统提示\n\n你是助手')
  assert.equal(out[1].content, '读文件')
  assert.equal(out[2].content, '好')
  assert.deepEqual(out[2].tool_calls, [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"p":"a"}' } }])
  assert.deepEqual(out[3], { role: 'tool', tool_call_id: 'c1', content: '内容' })
})
await check('纯 tool_calls 的 assistant content 为 null', () => {
  const out = toOpenAiMessages([{ role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] }])
  assert.equal(out[0].content, null)
  assert.equal(out[0].tool_calls.length, 1)
})
await check('带图片的 user 消息降级成文字占位', () => {
  const out = toOpenAiMessages([{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: {} }] }])
  assert.equal(out[0].content, '看图\n[图片未转发]')
})
await check('工具声明转成 OpenAI tools，没工具时 undefined', () => {
  assert.equal(toOpenAiTools(undefined), undefined)
  assert.equal(toOpenAiTools([]), undefined)
  const out = toOpenAiTools([{ name: 'read', description: '读文件', parameters: { type: 'object' } }, { description: '没名字' }])
  assert.equal(out.length, 1)
  assert.deepEqual(out[0], { type: 'function', function: { name: 'read', description: '读文件', parameters: { type: 'object' } } })
})

console.log('[unit] 响应侧转换')
await check('usage / finish 映射', () => {
  assert.deepEqual(toHostUsage({
    prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 5 },
  }), { inputTokens: 60, cacheReadTokens: 40, cacheWriteTokens: 0, outputTokens: 20, totalTokens: 120, reasoningTokens: 5 })
  assert.equal(toHostUsage(null), null)
  assert.deepEqual(toHostFinish('tool_calls', false), { kind: 'tool-calls' })
  assert.deepEqual(toHostFinish('length', false), { kind: 'max-tokens' })
  assert.deepEqual(toHostFinish('stop', true), { kind: 'tool-calls' })
  assert.deepEqual(toHostFinish('stop', false), { kind: 'stop' })
})
await check('每个增量都带 index，且块成对（block-start / block-end）', () => {
  const state = createStreamState()
  const first = chunksFromFrame({ choices: [{ delta: { content: '你', reasoning_content: '想' } }] }, state)
  // 推理块先开（同一帧里先处理 reasoning），文本块后开。
  assert.deepEqual(first.map((c) => c.type), ['block-start', 'reasoning-delta', 'block-start', 'text-delta'])
  for (const chunk of first) {
    if (chunk.type !== 'block-start') assert.ok(Number.isSafeInteger(chunk.index) && chunk.index >= 0, 'index 必须是非负安全整数')
  }
  const tool = chunksFromFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"p"' } }] } }] }, state)
  assert.equal(tool[0].type, 'block-start')
  assert.equal(tool[0].blockType, 'tool-call')
  const delta = tool[1]
  assert.equal(delta.type, 'tool-call-delta')
  assert.equal(typeof delta.id, 'string')
  assert.equal(typeof delta.argumentsDelta, 'string')
  chunksFromFrame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"a"}' } }] }, finish_reason: 'tool_calls' }] }, state)
  const tail = closeStream(state)
  const ends = tail.filter((c) => c.type === 'block-end')
  assert.equal(ends.length, 3, '三块各一个 block-end')
  assert.deepEqual(ends.map((c) => c.block.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(ends[2].block.arguments, '{"p":"a"}')
  assert.equal(tail[tail.length - 1].type, 'finish')
  assert.deepEqual(tail[tail.length - 1].reason, { kind: 'tool-calls' })
})
await check('tool-call-delta 缺 id 时补一个，argumentsDelta 必填', () => {
  const state = createStreamState()
  const out = chunksFromFrame({ choices: [{ delta: { tool_calls: [{ index: 3, function: { name: 'read' } }] } }] }, state)
  const delta = out.find((c) => c.type === 'tool-call-delta')
  assert.equal(typeof delta.id, 'string')
  assert.ok(delta.id.length > 0)
  assert.equal(delta.argumentsDelta, '')
})

console.log('[e2e] 真实 SSE 往返')

/** 假前端：按脚本回 OpenAI SSE，并记下收到的请求体。 */
const startFakeFront = (script) => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      globalThis.__frontSeen = { url: req.url, headers: req.headers, body: JSON.parse(raw) }
      if (script.fail === true) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end('{"error":"boom"}')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const frame of script.frames) res.write('data: ' + JSON.stringify(frame) + '\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
})

await check('完整流：请求体正确，chunk 序列带块模型', async () => {
  const up = await startFakeFront({
    frames: [
      { choices: [{ delta: { content: '你' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"p":"a"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ],
  })
  const adapter = createGroupFrontAdapter({
    baseUrl: `http://127.0.0.1:${up.port}/v1`,
    listRoutes: () => ['免费'],
  })
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: GROUP_FRONT_PROVIDER,
    model: '免费',
    system: '系统提示',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '读文件' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"p":"a"}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '内容' }] },
    ],
    tools: [{ name: 'read', description: '读文件', parameters: { type: 'object' } }],
    temperature: 0.2,
    maxTokens: 128,
  })) chunks.push(chunk)

  const seen = globalThis.__frontSeen
  assert.equal(seen.url, '/v1/chat/completions')
  assert.equal(seen.body.model, '免费', 'model 必须是路由别名（bili 看到的就是它）')
  assert.equal(seen.body.messages[0].role, 'system')
  assert.equal(seen.body.tools[0].function.name, 'read')
  assert.equal(seen.body.temperature, 0.2)
  assert.equal(seen.body.max_tokens, 128)

  // 每个增量都必须带合法 index（宿主会校验）。
  for (const chunk of chunks) {
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta' || chunk.type === 'block-start' || chunk.type === 'block-end') {
      assert.ok(Number.isSafeInteger(chunk.index) && chunk.index >= 0, chunk.type + ' 缺合法 index')
    }
  }
  const types = chunks.map((c) => c.type)
  assert.deepEqual(types, ['block-start', 'text-delta', 'block-start', 'tool-call-delta', 'block-end', 'block-end', 'usage', 'finish'])
  const textEnd = chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')
  assert.equal(textEnd.block.text, '你')
  const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.equal(toolEnd.block.name, 'read')
  assert.equal(toolEnd.block.arguments, '{"p":"a"}')
  assert.deepEqual(chunks[chunks.length - 1].reason, { kind: 'tool-calls' })

  const models = await adapter.listModels(GROUP_FRONT_PROVIDER)
  assert.deepEqual(models, [{ id: '免费', name: '免费' }])
  await new Promise((resolve) => up.server.close(resolve))
})

await check('适配器实现 LlmAdapter 基类的全部方法', () => {
  const adapter = createGroupFrontAdapter({ baseUrl: 'http://127.0.0.1:1/v1', listRoutes: () => [] })
  for (const name of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall', 'stream']) {
    assert.equal(typeof adapter[name], 'function', '缺 ' + name)
  }
})

await check('前端不可用 / 非 2xx：一律以 error finish 收场，不抛', async () => {
  const up = await startFakeFront({ fail: true })
  const adapter = createGroupFrontAdapter({ baseUrl: `http://127.0.0.1:${up.port}/v1`, listRoutes: () => [] })
  const chunks = []
  for await (const chunk of adapter.stream({ provider: GROUP_FRONT_PROVIDER, model: 'x', messages: [{ role: 'user', content: 'hi' }] })) chunks.push(chunk)
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].reason.kind, 'error')
  assert.equal(chunks[0].reason.failure.code, 'HTTP_502')
  await new Promise((resolve) => up.server.close(resolve))

  const dead = createGroupFrontAdapter({ baseUrl: 'http://127.0.0.1:1/v1', listRoutes: () => [] })
  const deadChunks = []
  for await (const chunk of dead.stream({ provider: GROUP_FRONT_PROVIDER, model: 'x', messages: [{ role: 'user', content: 'hi' }] })) deadChunks.push(chunk)
  assert.equal(deadChunks[0].reason.failure.code, 'FRONT_UNREACHABLE')
})

await check('带非 Latin-1 的 toolHistory 不抛 ByteString 错，也不发该头', async () => {
  const up = await startFakeFront({ frames: [{ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] }] })
  const adapter = createGroupFrontAdapter({ baseUrl: `http://127.0.0.1:${up.port}/v1`, listRoutes: () => [] })
  let threw = null
  try {
    for await (const _ of adapter.stream({
      provider: GROUP_FRONT_PROVIDER,
      model: '免费',
      messages: [{ role: 'user', content: 'hi' }],
      sessionId: 's1',
      reasoningEffort: 'high',
      // 弯引号 U+2019（8217）与中文：放进请求头会让 fetch 抛 ByteString 错。
      toolHistory: { tools: [{ name: 'x', description: 'it’s 中文’' }], updates: [] },
    })) { /* 消费掉 */ }
  } catch (err) {
    threw = String(err && err.message ? err.message : err)
  }
  assert.equal(threw, null, '不应抛错：' + threw)
  const seen = globalThis.__frontSeen
  assert.equal(seen.headers['x-mfm-session-id'], undefined, '会话 id 不得带给前端（内层必须保持无归属）')
  assert.equal(seen.headers['x-mfm-reasoning-effort'], 'high')
  assert.equal(seen.headers['x-mfm-tool-history'], undefined, 'toolHistory 不再走请求头')
  await new Promise((resolve) => up.server.close(resolve))
})

await check('流内 error 帧（出字后失败）以 error finish 收场，不当成正常结束', async () => {
  const up = await startFakeFront({
    frames: [
      { choices: [{ delta: { content: '半截' } }] },
      { error: { message: '上游炸了', type: 'upstream_error', code: 'BOOM' } },
    ],
  })
  const adapter = createGroupFrontAdapter({ baseUrl: `http://127.0.0.1:${up.port}/v1`, listRoutes: () => [] })
  const chunks = []
  for await (const chunk of adapter.stream({ provider: GROUP_FRONT_PROVIDER, model: '免费', messages: [{ role: 'user', content: 'hi' }] })) chunks.push(chunk)
  const finish = chunks[chunks.length - 1]
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error', '中途失败必须以 error 收场')
  assert.equal(finish.reason.failure.code, 'BOOM')
  assert.equal(finish.reason.failure.message, '上游炸了')
  assert.ok(chunks.some((c) => c.type === 'block-end'), '已开的块仍要收拢')
  await new Promise((resolve) => up.server.close(resolve))
})

console.log(`\n${passed} 项通过${process.exitCode === 1 ? '（有失败）' : ''}`)
