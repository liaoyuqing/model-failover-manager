#!/usr/bin/env node
/**
 * minimax 压缩 shim 自检：纯函数往返 + 一条端到端链路。
 *
 * 不需要真的 bili，也不需要真的 minimax：自检自己起一个假上游（回 Anthropic SSE）、
 * 临时换掉 `globalThis.fetch` 扮演 bili（把回环请求的 messages 压掉一段），再用一个
 * 只有 `fetcherFor` 的假 adapter 把两条腿接起来。
 *
 * 用法：node minimax-compress-shim.selfcheck.mjs
 */

import { createServer, request as httpRequest } from 'node:http'

import {
  anthropicToOpenAiBody,
  contextStoreOf,
  createAnthropicSseFolder,
  isAnthropicMessagesUrl,
  isOwnOriginUrl,
  isShimProvider,
  openAiToAnthropicPayload,
  pickContextWindow,
  pickMaxOutput,
  startMinimaxCompressShim,
} from './minimax-compress-shim.mjs'

let passed = 0
const failures = []

/**
 * @param {string} name 断言名
 * @param {boolean} condition 结果
 * @param {string} [detail] 失败时的补充
 */
function check(name, condition, detail = '') {
  if (condition) { passed += 1; return }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/* ── 纯函数 ─────────────────────────────────────────────────────────────── */

check('识别 Anthropic 端点', isAnthropicMessagesUrl('https://agent.minimax.cn/mavis/api/v1/llm/v1/messages'))
check('带查询串也认', isAnthropicMessagesUrl('https://agent.minimax.cn/mavis/api/v1/llm/v1/messages?x=1'))
check('裸 /messages 也认（本机网关那种写法）', isAnthropicMessagesUrl('http://127.0.0.1:53992/messages'))
check('count_tokens 不认（不是对话端点）', !isAnthropicMessagesUrl('https://agent.minimax.cn/v1/messages/count_tokens'))
check('别的端点不认', !isAnthropicMessagesUrl('https://agent.minimax.cn/v1/models'))
check('默认接管全部渠道（判据在端点）', isShimProvider('deepseek', null) && isShimProvider('caa-minimax', undefined))
check('给了白名单就只认白名单里的裸名',
  isShimProvider('caa-minimax', new Set(['minimax'])) && !isShimProvider('deepseek', new Set(['minimax'])))
// 窗口口径：spec 的字段名各渠道不一致，取值必须宽松，但绝不能把 0 / NaN 当成窗口。
check('取到 contextWindow', pickContextWindow({ contextWindow: 1_000_000 }) === 1_000_000)
check('取到 limit.context（DSH 模型记录的写法）', pickContextWindow({ limit: { context: 512000 } }) === 512000)
check('取到 contextLength（pi-ai 的写法）', pickContextWindow({ contextLength: 200000 }) === 200000)
check('0 不算窗口', pickContextWindow({ contextWindow: 0 }) === undefined)
check('没有窗口字段就不报', pickContextWindow({ id: 'x' }) === undefined && pickContextWindow(null) === undefined)
check('取到输出上限', pickMaxOutput({ maxTokens: 128000 }) === 128000 && pickMaxOutput({ limit: { output: 8192 } }) === 8192)
check('回环到自己就不接管（防递归）',
  isOwnOriginUrl('http://127.0.0.1:47041/minimax/x/chat/completions', 47041)
  && !isOwnOriginUrl('http://127.0.0.1:47042/minimax/x/chat/completions', 47041)
  && !isOwnOriginUrl('https://agent.minimax.cn/mavis/api/v1/llm/v1/messages', 47041))
check('会话上下文只认带 sessionId 的对象',
  contextStoreOf({ sessionId: 's1', model: {} })?.sessionId === 's1'
  && contextStoreOf({ model: {} }) === null
  && contextStoreOf(null) === null)

const basePayload = {
  model: 'MiniMax-M3.1-Flash',
  stream: true,
  max_tokens: 128000,
  system: [{ type: 'text', text: '你是助手' }],
  thinking: { type: 'adaptive' },
  output_config: { effort: 'high' },
  tools: [{
    name: 'read',
    description: '读文件',
    input_schema: { type: 'object', properties: { path: { type: 'string' } } },
    // OpenAI 形状里没有的字段：还原时按名字复用原始对象，必须保住。
    cache_control: { type: 'ephemeral' },
  }],
  messages: [
    // 第一条故意写长：自检里的「折叠」要把中段换成一句摘要，正文不缩短就测不出 folded。
    { role: 'user', content: [{ type: 'text', text: `第一句${'长'.repeat(2000)}` }] },
    { role: 'assistant', content: [{ type: 'text', text: '好的' }, { type: 'tool_use', id: 'call_1', name: 'read', input: { path: 'a.txt' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: '文件内容' }] }, { type: 'text', text: '继续' }] },
    { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
  ],
}

const folded = anthropicToOpenAiBody(basePayload)
check('折成 OpenAI', folded.ok === true, JSON.stringify(folded))
const openAiMessages = folded.ok ? folded.body.messages : []
check('system 变成首条 system 消息', openAiMessages[0]?.role === 'system' && openAiMessages[0]?.content === '你是助手')
check('assistant 的 tool_use 变成 tool_calls',
  openAiMessages.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls[0]?.function?.name === 'read'))
const toolIndex = openAiMessages.findIndex((m) => m.role === 'tool')
const userAfterTool = openAiMessages.findIndex((m, i) => m.role === 'user' && i > toolIndex)
check('tool 消息排在正文之前（OpenAI 要求紧跟 tool_calls）', toolIndex >= 0 && userAfterTool > toolIndex,
  JSON.stringify(openAiMessages.map((m) => m.role)))
check('图片折成 image_url',
  JSON.stringify(openAiMessages).includes('data:image/png;base64,AAAA'))
check('tools 折成 function 形状', folded.ok && folded.body.tools?.[0]?.function?.name === 'read')
check('采样参数带过去', folded.ok && folded.body.max_tokens === 128000)

const back = openAiToAnthropicPayload(basePayload, folded.ok ? folded.body : {})
check('往返还原成功', back.ok === true, JSON.stringify(back))
if (back.ok) {
  const roles = back.payload.messages.map((m) => m.role)
  check('还原后没有连续同角色', roles.every((role, index) => index === 0 || role !== roles[index - 1]), JSON.stringify(roles))
  check('还原后首条是 user', roles[0] === 'user')
  const flat = JSON.stringify(back.payload.messages)
  check('tool_use 与 tool_result 都还在', flat.includes('tool_use') && flat.includes('tool_result'))
  check('tool_result 紧跟它的 tool_use',
    back.payload.messages[1]?.content?.some((b) => b.type === 'tool_use')
    && back.payload.messages[2]?.content?.some((b) => b.type === 'tool_result'))
  check('minimax 专属字段原样保留',
    back.payload.thinking?.type === 'adaptive' && back.payload.output_config?.effort === 'high'
    && back.payload.max_tokens === 128000)
  check('图片还原成 Anthropic 形状', flat.includes('"type":"image"') && flat.includes('AAAA'))
}

// 压缩把一段历史换成摘要后：还原必须仍然合法，且摘要是新的正文
const compressed = {
  model: 'MiniMax-M3.1-Flash',
  messages: [
    { role: 'system', content: '你是助手\n\n<acp>以下历史已被压缩</acp>' },
    { role: 'user', content: '<acp tokens="1.5K">m00001</acp> 摘要内容' },
    { role: 'assistant', content: '好的', tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'read', arguments: '{"path":"b.txt"}' } }] },
    { role: 'tool', tool_call_id: 'call_9', content: '新文件内容' },
    { role: 'user', content: '继续' },
  ],
}
const fromCompressed = openAiToAnthropicPayload(basePayload, compressed)
check('压缩后的 body 能还原', fromCompressed.ok === true, JSON.stringify(fromCompressed))
if (fromCompressed.ok) {
  check('bili 注入的 system 前言带上去了', String(fromCompressed.payload.system).includes('已被压缩'))
  check('摘要变成正文', JSON.stringify(fromCompressed.payload.messages).includes('摘要内容'))
  check('压缩后的 tool 配对仍然成立',
    JSON.stringify(fromCompressed.payload.messages).includes('call_9'))
}

// bili 对请求的**其它改写**必须带到上游：工具表（它会增删/改写，模型靠它认识压缩工具）、
// max_tokens（它会按窗口夹紧）、tool_choice。丢了就会让模型照着系统提示猜工具契约——
// 真机上它就是这么反复提交被 `no net shrink` 拒收的折叠的。
const rewritten = openAiToAnthropicPayload(basePayload, {
  ...compressed,
  tools: [
    { type: 'function', function: { name: 'read', description: '读文件（bili 改过）', parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'number' } } } } },
    { type: 'function', function: { name: 'acp_compress', description: 'bili 注入的压缩工具', parameters: { type: 'object', properties: { range: { type: 'string' }, summary: { type: 'string' } } } } },
  ],
  max_completion_tokens: 25294,
  tool_choice: 'required',
})
check('bili 注入的工具带到上游', rewritten.ok === true && JSON.stringify(rewritten.payload?.tools).includes('acp_compress'),
  JSON.stringify(rewritten.payload?.tools))
check('bili 改写的 schema 生效', rewritten.ok === true && JSON.stringify(rewritten.payload?.tools).includes('offset'))
check('同名工具保住原始额外字段', rewritten.ok === true && JSON.stringify(rewritten.payload?.tools).includes('cache_control'))
check('bili 夹紧的 max_tokens 生效', rewritten.ok === true && rewritten.payload?.max_tokens === 25294,
  String(rewritten.payload?.max_tokens))
check('tool_choice 还原成 Anthropic 形状', rewritten.ok === true && rewritten.payload?.tool_choice?.type === 'any',
  JSON.stringify(rewritten.payload?.tool_choice))

// 孤儿块必须被丢掉（Anthropic 会 400）
const orphan = openAiToAnthropicPayload(basePayload, {
  messages: [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'user', content: '继续' },
  ],
})
check('没有结果的 tool_use 被丢掉', orphan.ok === true && !JSON.stringify(orphan.payload?.messages ?? []).includes('tool_use'),
  JSON.stringify(orphan))

// 首条不是 user：拒绝还原（调用方会改用原始 body 直发）
const badFirst = openAiToAnthropicPayload(basePayload, { messages: [{ role: 'assistant', content: '嗨' }] })
check('首条不是 user 时拒绝还原', badFirst.ok === false, JSON.stringify(badFirst))

// SSE 折叠
const folder = createAnthropicSseFolder('MiniMax-M3.1-Flash')
const sse = [
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
  'event: ping\ndata: {"type":"ping"}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你"}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好"}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_1","name":"read"}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a\\"}"}}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join('')
let out = ''
for (const chunk of sse.split('\n\n')) out += folder.push(chunk + '\n\n')
out += folder.flush()
check('SSE 折出正文增量', out.includes('"content":"你"') && out.includes('"content":"好"'))
check('SSE 折出 tool_calls', out.includes('"tool_calls"') && out.includes('"name":"read"') && out.includes('{\\"path\\":\\"a\\"}'))
check('SSE 折出 finish_reason', out.includes('"finish_reason":"tool_calls"'))
check('SSE 以 [DONE] 收尾', out.trimEnd().endsWith('data: [DONE]'))
check('ping 不产生帧', !out.includes('ping'))

/* ── 端到端 ─────────────────────────────────────────────────────────────── */

const upstreamSeen = []
const upstream = createServer((req, res) => {
  /** @type {Buffer[]} */
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8')
    upstreamSeen.push({ path: req.url, headers: req.headers, body })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":11}}}\n\n')
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"来自上游"}}\n\n')
    res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n')
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
    res.end()
  })
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamPort = upstream.address().port
const inferUrl = `http://127.0.0.1:${upstreamPort}/mavis/api/v1/llm/v1/messages`

/** 假 adapter：只有 fetcherFor 这一个接缝（外加一个 stream 用来验会话播种）。 */
const passthroughCalls = []
const adapter = {
  fetcherFor(accountId) {
    return async (input, init) => {
      passthroughCalls.push({ input, init })
      return fetch(input, init)
    }
  },
  /**
   * 模拟 minimax 的调用形状：一次调用拿 sessionId + model spec。
   * @param {{sessionId?: string, model?: object}} options 调用参数
   * @returns {AsyncGenerator<{text: string}>} 正文块
   */
  async *stream(options) {
    const response = await this.fetcherFor('acct-1')(inferUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(basePayload),
    })
    yield { text: await response.text(), options }
  },
}
/** 第二个假 adapter：不是 minimax、也没有 fetcherFor，只有 options.fetchImpl 这一个接缝。 */
const optionCalls = []
const optionAdapter = {
  options: {
    fetchImpl: async (input, init) => {
      optionCalls.push({ input, init })
      return fetch(input, init)
    },
  },
}
const originalAdapterStream = adapter.stream
const registry = new Map([
  ['caa-minimax', { adapter }],
  ['some-anthropic-channel', { adapter: optionAdapter }],
])
const ctx = { get: (name) => (name === 'llm' ? { adapters: registry } : undefined) }

const shim = await startMinimaxCompressShim({ ctx, port: 47049, hosts: ['127.0.0.1'] })
check('shim 监听成功', shim.status().listening === true, JSON.stringify(shim.status()))
check('shim 接管到 adapter', shim.status().effective === true && shim.status().targets.includes('caa-minimax'),
  JSON.stringify(shim.status()))
check('默认接管全部渠道（不是只认 minimax）', shim.status().providers === 'all', JSON.stringify(shim.status().providers))
// 会话播种现在装在宿主的注册表项上（最外层代理）。原始 adapter 的 stream/send 由
// Providers Hub 等下层持有，绝不能改写，否则经由动态读取 target.stream 的门面会自递归。
const wrappedAdapter = registry.get('caa-minimax').adapter
check('通过注册表最外层代理播种会话，不改写原始 adapter.stream',
  wrappedAdapter !== adapter && adapter.stream === originalAdapterStream
  && typeof wrappedAdapter.stream === 'function',
  `wrapped=${wrappedAdapter !== adapter}, originalStream=${adapter.stream === originalAdapterStream}`)

// 扮演 bili：回环请求进来时把中段历史折成一条摘要（保留 system 与结尾），其余原样转发。
const realFetch = globalThis.fetch
let biliCalls = 0
/** bili 侧看到的回环请求（验会话身份是否真的带过去）。 */
const biliRequests = []
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : String(input?.url ?? input)
  if (!url.includes('/minimax/')) return realFetch(input, init)
  biliCalls += 1
  biliRequests.push({ url, headers: init?.headers ?? {} })
  const body = JSON.parse(String(init.body))
  // 真实折叠的形状：把 [1..2]（第一条 user + 那条 assistant）换成一条摘要 user。
  body.messages = [body.messages[0], { role: 'user', content: '<acp tokens="1.5K">m00001</acp> 摘要内容' }, ...body.messages.slice(3)]
  // bili 还会改写请求的其它部分：按窗口夹紧输出预算、往工具表里注入自己的工具。
  body.max_completion_tokens = 25294
  body.tools = [
    ...(Array.isArray(body.tools) ? body.tools : []),
    { type: 'function', function: { name: 'acp_compress', description: 'bili 注入的压缩工具', parameters: { type: 'object', properties: { range: { type: 'string' } } } } },
  ]
  return realFetch(input, { ...init, body: JSON.stringify(body) })
}

const fetcher = adapter.fetcherFor('acct-1')
const response = await fetcher(inferUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer token-abc' },
  body: JSON.stringify(basePayload),
})
check('回环腿经过 bili', biliCalls === 1, `biliCalls=${biliCalls}`)
const adapterText = await response.text()
check('adapter 拿到的是上游原文（Anthropic 帧）',
  adapterText.includes('"type":"message_start"') && adapterText.includes('来自上游'),
  adapterText.slice(0, 200))
check('上游只收到一次请求', upstreamSeen.length === 1, JSON.stringify(upstreamSeen.length))
const upstreamBody = upstreamSeen[0] === undefined ? {} : JSON.parse(upstreamSeen[0].body)
check('上游收到的是 Anthropic 形状', Array.isArray(upstreamBody.messages) && upstreamBody.thinking?.type === 'adaptive',
  JSON.stringify(upstreamBody).slice(0, 200))
check('上游收到的是压缩后的历史（折掉了带 tool_use 的那一段）', upstreamBody.messages?.length === 1,
  `${upstreamBody.messages?.length}`)
check('摘要进了上游正文', JSON.stringify(upstreamBody.messages).includes('摘要内容'))
check('被折掉的 tool_use 之后没有留孤儿 tool_result',
  !JSON.stringify(upstreamBody.messages).includes('tool_result'), JSON.stringify(upstreamBody.messages).slice(0, 300))
check('凭据头原样带到上游', upstreamSeen[0]?.headers?.authorization === 'Bearer token-abc')
check('bili 夹紧的 max_tokens 传到上游', upstreamBody.max_tokens === 25294, String(upstreamBody.max_tokens))
check('bili 注入的工具传到上游', JSON.stringify(upstreamBody.tools).includes('acp_compress'),
  JSON.stringify(upstreamBody.tools).slice(0, 200))
check('同名工具的额外字段没被冲掉', JSON.stringify(upstreamBody.tools).includes('cache_control'))
const st = shim.status()
check('记到压缩真的发生', st.folded === 1 && st.compacted === 1, JSON.stringify(st.lastExchange))
check('这一轮没有退回原始 body', st.rebuildFallback === 0, JSON.stringify(st.rebuildFallback))
check('回程原文取回一次', st.returnLeg.restored === 1, JSON.stringify(st.returnLeg))

// 另一个渠道（不是 minimax、也没有 fetcherFor，只有 options.fetchImpl）同样被接管：
// 这一层按**端点**判定，不按渠道名——任何走 Anthropic Messages 的渠道都要折成 OpenAI，
// 否则会话在两种 wire 之间来回切时 bili 会把折叠整体作废。
const biliBefore = biliCalls
const optionRes = await optionAdapter.options.fetchImpl(inferUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(basePayload),
})
await optionRes.text()
check('只有 options.fetchImpl 的渠道同样走压缩腿',
  biliCalls === biliBefore + 1 && optionCalls.length === 1,
  `biliCalls=${biliCalls} optionCalls=${optionCalls.length}`)
// 上行腿**应该**复用渠道自己的 fetcher（渠道代理 / 隔离连接池都在那一层），
// 这样才不是「只接管直连站」——但它必须发的是上游地址，而不是又被折一次。
check('上行腿复用渠道 fetcher 直发上游',
  optionCalls.length === 1 && String(optionCalls[0].input) === inferUrl,
  `${optionCalls.length} / ${String(optionCalls[0]?.input)}`)

// 会话身份：adapter 的调用参数里有 sessionId，回环请求必须把它带给 bili。
// 否则同一个对话在 Anthropic 侧与 openai 侧会是**两条** bili 会话，折叠账本各折各的。
const streamed = []
for await (const piece of wrappedAdapter.stream({ sessionId: 'sess-bili-1', model: { contextWindow: 1_000_000, maxOutput: 128_000 } })) {
  streamed.push(piece)
}
check('stream() 拿回上游原文', streamed.length === 1 && streamed[0].text.includes('来自上游'),
  JSON.stringify(streamed).slice(0, 120))
check('回环请求带上了 x-session-id（bili 认这个头）',
  biliRequests.at(-1)?.headers?.['x-session-id'] === 'sess-bili-1',
  JSON.stringify(biliRequests.at(-1)?.headers ?? null))

// 窗口上报：bili 的目录里没有 MiniMax-M3.1-Flash，靠 runtime-info 旁路把真窗口喂进去。
const runtimeSeen = []
const runtimeServer = createServer((req, res) => {
  /** @type {Buffer[]} */
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    runtimeSeen.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
})
await new Promise((resolve) => { runtimeServer.listen(0, '127.0.0.1', resolve) })
const runtimePort = runtimeServer.address().port
globalThis[Symbol.for('billion-context.native-intercept-state')] = { origin: `http://127.0.0.1:${runtimePort}` }
for await (const piece of wrappedAdapter.stream({ sessionId: 'sess-bili-2', model: { contextWindow: 1_000_000, maxOutput: 128_000 } })) {
  void piece
}
await sleep(300)
const runtimeEntry = runtimeSeen.find((row) => row.url === '/__bili/plugin/runtime-info')
const runtimeBody = runtimeEntry === undefined ? {} : JSON.parse(runtimeEntry.body)
check('窗口上报打到 bili 的 runtime-info', runtimeEntry !== undefined, JSON.stringify(runtimeSeen.map((row) => row.url)))
check('窗口上报带真窗口 / 输出上限 / 会话',
  runtimeBody.contextWindow === 1_000_000 && runtimeBody.maxOutput === 128_000
  && runtimeBody.model === 'MiniMax-M3.1-Flash' && runtimeBody.agent === 'dsh'
  && runtimeBody.conversationId === 'sess-bili-2',
  JSON.stringify(runtimeBody))
check('窗口上报节流（同一型号不重复写 bili 的 32 条表）',
  runtimeSeen.filter((row) => row.url === '/__bili/plugin/runtime-info').length === 1,
  String(runtimeSeen.length))
delete globalThis[Symbol.for('billion-context.native-intercept-state')]
await new Promise((resolve) => { runtimeServer.close(resolve) })

// 压缩把开头也折掉、导致还原后首条不是 user：必须整轮退回**原始 body**（宁可少压一次，
// 也不能把一个会被上游 400 的序列发出去）。
upstreamSeen.length = 0
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : String(input?.url ?? input)
  if (!url.includes('/minimax/')) return realFetch(input, init)
  const body = JSON.parse(String(init.body))
  body.messages = body.messages.slice(2)
  return realFetch(input, { ...init, body: JSON.stringify(body) })
}
await (await fetcher(inferUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(basePayload),
})).text()
const fallbackBody = upstreamSeen[0] === undefined ? {} : JSON.parse(upstreamSeen[0].body)
check('还原不合法时整轮退回原始 body', shim.status().rebuildFallback === 1 && fallbackBody.messages?.length === basePayload.messages.length,
  `${shim.status().rebuildFallback} / ${fallbackBody.messages?.length} / seen=${upstreamSeen.map((row) => { try { return JSON.parse(row.body).messages?.length } catch { return 'x' } }).join(',')}`)

// 折不成 OpenAI 的请求必须整条透传（不能因此把 minimax 弄坏）
const broken = { ...basePayload, messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: '', name: 'x', input: {} }] }] }
passthroughCalls.length = 0
await (await fetcher(inferUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(broken),
})).text()
check('折不成的请求原样透传', passthroughCalls.length === 1, JSON.stringify(passthroughCalls.length))

// 别的端点一律透传
passthroughCalls.length = 0
await (await fetcher(`http://127.0.0.1:${upstreamPort}/v1/models`, { method: 'GET' })).text()
check('非推理端点透传', passthroughCalls.length === 1)

globalThis.fetch = realFetch
await shim.stop()
await new Promise((resolve) => upstream.close(resolve))
check('stop 之后还原包装', typeof adapter.fetcherFor === 'function' && adapter.fetcherFor.__mfMinimaxShimPortal === undefined)
check('stop 之后还原 options.fetchImpl', optionAdapter.options.fetchImpl.__mfMinimaxShimWrapped !== true)
check('stop 后注册表恢复原始 adapter，原始 stream 一直未变',
  registry.get('caa-minimax').adapter === adapter && adapter.stream === originalAdapterStream)

process.stdout.write(`\n通过 ${passed} 项，失败 ${failures.length} 项\n`)
for (const line of failures) process.stdout.write(`  ✗ ${line}\n`)
process.exitCode = failures.length === 0 ? 0 : 1
