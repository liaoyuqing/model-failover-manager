/**
 * trae-compress-shim.mjs 的离线自检：纯函数往返 + 一条真实的端到端链路。
 *
 * 端到端这一段刻意**不用 bili**：假 adapter 的原始 fetchImpl 把回环 URL 直接
 * 转发给本机 shim（并在途中模拟 bili 的改写：把 messages 折叠、注入系统提示与
 * 压缩工具），这样能在没有代理的环境里验证「压缩后还原 → 直发上游 → SOLO SSE
 * 转 OpenAI SSE → 包装器再重建回 SOLO」整条路径。
 *
 * 运行：node trae-compress-shim.selfcheck.mjs
 */

import http from 'node:http'
import assert from 'node:assert/strict'
import { startTraeCompressShim, soloBodyToOpenAi, openAiBodyToSolo, soloSseFrameToOpenAi, openAiSseFrameToSolo, portCandidates } from './trae-compress-shim.mjs'

/** 判断普通对象（自检脚本自带，不依赖 shim 内部实现）。 */
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

let passed = 0
const check = (name, fn) => {
  try {
    fn()
    passed += 1
    console.log('  ok   ' + name)
  } catch (err) {
    console.log('  FAIL ' + name + ' :: ' + (err && err.message ? err.message : err))
    process.exitCode = 1
  }
}

/** 真实形态的 SOLO body（照着 trae-adapter.js 发出的样子构造）。 */
const baseSolo = () => ({
  model: 'glm-5.2',
  config_name: 'glm-5.2',
  function: 'solo_work_lite',
  stream: true,
  max_tokens: 64000,
  model_selection_strategy: 'max',
  mode_type: 1,
  context_window_size: 1000000,
  prompt_max_tokens: 936000,
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'you are a coding agent' }] },
    // 正文必须足够长：压缩判定看的是「正文净长度是否变短」，短短一句被折叠成
    // 占位符反而会让总长度增长，folded 永远不触发（这一步是刻意构造的边界）。
    { role: 'user', content: [{ type: 'text', text: 'read the file ' + 'x'.repeat(400) }] },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function_call: { name: 'read', arguments: '{"path":"a.txt"}', namespace: 'ns', partial_arguments: '' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'hello world' }] },
  ],
  tools: [{ type: 'function', function: { name: 'read', description: 'read a file', parameters: '{"type":"object","properties":{"path":{"type":"string"}}}' } }],
})

console.log('[unit] 请求体往返')
check('soloBodyToOpenAi 折出 OpenAI 形状', () => {
  const out = soloBodyToOpenAi(baseSolo())
  assert.equal(out.ok, true)
  assert.equal(out.body.model, 'glm-5.2')
  assert.equal(out.body.config_name, undefined)
  assert.equal(out.body.function, undefined)
  assert.equal(out.body.messages[0].content, 'you are a coding agent')
  assert.deepEqual(out.body.messages[2].tool_calls[0].function, { name: 'read', arguments: '{"path":"a.txt"}' })
  assert.equal(out.body.messages[2].tool_calls[0].function_call, undefined)
  assert.equal(typeof out.body.tools[0].function.parameters, 'object')
  assert.equal(out.body.messages[3].content, 'hello world')
})

check('openAiBodyToSolo 以原始 body 为底还原（保住 Max 模式与通道）', () => {
  const folded = soloBodyToOpenAi(baseSolo())
  const solo = openAiBodyToSolo(folded.body, { base: baseSolo(), channel: 'solo_work_lite' })
  assert.equal(solo.function, 'solo_work_lite')
  assert.equal(solo.config_name, 'glm-5.2')
  assert.deepEqual(solo.model_auto_selection, undefined)
  assert.equal(solo.mode_type, 1)
  assert.equal(solo.context_window_size, 1000000)
  assert.equal(solo.prompt_max_tokens, 936000)
  assert.equal(solo.messages[0].content[0].text, 'you are a coding agent')
  assert.equal(solo.messages[2].tool_calls[0].function_call.name, 'read')
  assert.equal(typeof solo.tools[0].function.parameters, 'string')
  // 回到 SOLO 侧时 content 必须重新变成数组：上游 Go 结构体要求
  // messages[].content 是 []*idecop，裸字符串会 4001（pack.js:35304 的
  // transformSOLOMessage 对任何 role 都包数组）。
  assert.deepEqual(solo.messages[3].content, [{ type: 'text', text: 'hello world' }])
})

check('soloBodyToOpenAi 对残缺形态拒绝接管', () => {
  const bad = baseSolo()
  bad.messages = []
  assert.equal(soloBodyToOpenAi(bad).ok, false)
  const bad2 = baseSolo()
  bad2.messages[1].content = [{ type: 'video', url: 'x' }]
  assert.equal(soloBodyToOpenAi(bad2).ok, false)
})

check('SOLO 产物不变量：任何 message 的 content 都不是裸字符串', () => {
  const openAiBody = {
    model: 'glm-5.2',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'file contents' },
      { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'segmented' }] },
      { role: 'assistant', content: 'done' },
    ],
  }
  const solo = openAiBodyToSolo(openAiBody, { base: { model: 'glm-5.2', config_name: 'glm-5.2', function: 'solo_work_lite', stream: true } })
  for (const message of solo.messages) {
    if (message.content === null) continue
    assert.ok(Array.isArray(message.content), message.role + ' 的 content 不能是 ' + typeof message.content)
  }
  assert.deepEqual(solo.messages[3].content, [{ type: 'text', text: 'file contents' }])
  assert.deepEqual(solo.messages[4].content, [{ type: 'text', text: 'segmented' }])
  assert.equal(solo.messages[2].content, null, '纯 tool_calls 的 assistant 仍允许 null')
})

console.log('[unit] SSE 双向')
check('soloSseFrameToOpenAi：output/token_usage/done/其它', () => {
  const out = soloSseFrameToOpenAi('output', { response: 'hi', reasoning_content: 'think', tool_calls: [{ id: 'c1', index: 0, function_call: { name: 'read', arguments: '{}' } }] })
  assert.equal(out.choices[0].delta.content, 'hi')
  assert.equal(out.choices[0].delta.reasoning_content, 'think')
  assert.equal(out.choices[0].delta.tool_calls[0].function.name, 'read')
  assert.equal(soloSseFrameToOpenAi('token_usage', { prompt_tokens: 5 }).usage.prompt_tokens, 5)
  assert.equal(soloSseFrameToOpenAi('done', { finish_reason: 'stop' }).choices[0].finish_reason, 'stop')
  assert.equal(soloSseFrameToOpenAi('metadata', { total_cost: 1 }), null)
})

check('openAiSseFrameToSolo：content/reasoning/tool_calls/usage/finish', () => {
  const evs = openAiSseFrameToSolo({ choices: [{ index: 0, delta: { content: 'hi', reasoning_content: 'think', tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{}' } }] }, finish_reason: 'stop' }], usage: { prompt_tokens: 7 } })
  assert.deepEqual(evs.map((e) => e.event), ['output', 'output', 'output', 'token_usage', 'done'])
  assert.equal(evs[0].data.response, 'hi')
  assert.equal(evs[2].data.tool_calls[0].function_call.name, 'read')
  assert.equal(evs[4].data.finish_reason, 'stop')
  assert.deepEqual(openAiSseFrameToSolo({ choices: [{ index: 0, delta: {} }] }), [])
})

console.log('[e2e] 压缩后还原 → 直发上游 → 双段 SSE')

/** 假上游：按真实 SOLO 形态发事件流（含一条 tool_calls 与一条 usage）。 */
const startUpstream = (options) => new Promise((resolve) => {
  const failAlways = isPlainObject(options) && options.fail === true
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let body = null
      try { body = JSON.parse(raw) } catch { body = null }
      globalThis.__upstreamSeen = { url: req.url, headers: req.headers, body }
      if (failAlways) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"code":5001,"message":"upstream exploded"}')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('event: output\ndata: {"response":"hello, ","reasoning_content":"thinking"}\n\n')
      res.write('event: output\ndata: {"response":"world","tool_calls":[{"id":"call_x","index":0,"function_call":{"name":"read","arguments":"{\\\"path\\\":\\\"a.txt\\\"}"}}]}\n\n')
      res.write('event: token_usage\ndata: {"prompt_tokens":9123,"completion_tokens":12,"cache_read_input_tokens":9000}\n\n')
      res.write('event: done\ndata: {"finish_reason":"stop"}\n\n')
      res.end()
    })
  })
  server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
})

/**
 * 模拟 bili 的压缩：把 user 消息正文折成占位符、注入系统提示与压缩工具。
 *
 * 用占位符而不是「摘要」两个字的理由：占位符必须比原文短，否则
 * stats.folded（正文变短）根本不会触发 —— 那正是本自检要验证的判定。
 */
const compress = (body) => {
  const messages = body.messages.map((m) => (
    m.role === 'user' && typeof m.content === 'string' && m.content.length > 120 ? { ...m, content: '<acp/>' } : m
  ))
  const tools = [...(body.tools ?? []), { type: 'function', function: { name: 'compress', description: 'compress the context', parameters: { type: 'object', properties: {} } } }]
  return { ...body, messages: [{ role: 'system', content: 'Compression Philosophy: fold old turns.' }, ...messages], tools }
}

const runE2e = async () => {
  const up = await startUpstream()
  const port = 47019
  const adapters = new Map()
  // 假 adapter 的 fetchImpl 就是「包装之前的原实现」：它把回环 URL 交给本机
  // shim，并在途中模拟 bili —— 折叠 messages、注入系统提示与压缩工具。
  const originalFetch = async (url, init) => {
    const target = String(url)
    if (!target.includes('/trae/')) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    const rewritten = compress(JSON.parse(init.body))
    return fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rewritten) })
  }
  const adapter = { fetchImpl: originalFetch }
  adapters.set('ofm-trae', { adapter })
  const handle = await startTraeCompressShim({
    port,
    logger: { info: () => {}, warn: () => {} },
    ctx: { get: (name) => (name === 'llm' ? { adapters } : undefined) },
  })
  // 走 adapter 的**当前** fetchImpl（已被 shim 包成 portal），这才是真实调用路径。
  const response = await adapter.fetchImpl('http://127.0.0.1:' + up.port + '/api/agent/v3/llm_utils_chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Cloud-IDE-JWT tok', 'x-ide-token': 'tok' },
    body: JSON.stringify({ ...baseSolo(), config_name: 'glm-5.2' }),
  })
  assert.equal(response.status, 200)
  assert.ok(String(response.headers.get('content-type')).includes('text/event-stream'))
  const text = await response.text()
  assert.ok(text.includes('event: output'), '回程必须是 SOLO 事件（adapter 只认 event:）')
  assert.ok(text.includes('event: token_usage'))
  assert.ok(text.includes('event: done'))
  assert.ok(text.includes('"response":"hello, "'))
  assert.ok(text.includes('function_call'))
  assert.ok(text.includes('9123'), '真实用量必须保留（bili 的 0 值占位不能覆盖它）')
  // eslint 不参与：这里只要求上游收到的是「还原后的 SOLO body」。
  const seen = globalThis.__upstreamSeen
  assert.equal(seen.headers.authorization, 'Cloud-IDE-JWT tok', '上游必须收到原始鉴权头')
  assert.equal(seen.headers['x-ide-token'], 'tok')
  assert.equal(seen.body.function, 'solo_work_lite', '上行的 function 通道必须保住')
  assert.equal(seen.body.mode_type, 1, 'Max 模式字段必须保住')
  assert.equal(seen.body.messages[0].role, 'system', '压缩后的系统提示必须被带上去')
  assert.ok(seen.body.messages.some((m) => Array.isArray(m.content) && m.content[0]?.text === '<acp/>'), '压缩结果必须真的进上游')
  // 压低后的顺序：注入的 system / 原始 system / user / assistant / tool
  assert.equal(seen.body.messages[0].role, 'system')
  assert.equal(seen.body.messages[0].content[0].text, 'Compression Philosophy: fold old turns.')
  assert.equal(seen.body.messages[1].role, 'system')
  assert.equal(seen.body.messages[2].content[0].text, '<acp/>')
  assert.equal(seen.body.messages[3].content, null, '纯 tool_calls 的 assistant content 保持 null')
  assert.equal(seen.body.messages[3].tool_calls[0].function_call.name, 'read')
  assert.deepEqual(seen.body.messages[4].content, [{ type: 'text', text: 'hello world' }], 'tool 角色 content 在 SOLO wire 上也必须是数组')
  const st = handle.status()
  assert.equal(st.intercepted >= 1, true)
  assert.equal(st.forwarded >= 1, true)
  assert.equal(st.compacted, 1, 'bili 的改写必须被识别为 compacted')
  assert.equal(st.folded, 1, '正文变短必须被识别为 folded')
  assert.equal(st.returnLeg.openAiFrames > 0, true)
  assert.equal(st.returnLeg.soloFrames > 0, true)
  await handle.stop()
  await new Promise((resolve) => up.server.close(resolve))
  console.log('  ok   e2e 贯通（压缩 → 还原 → 上游 → 重建 SOLO）')
  passed += 1
}

/** 错误路径：上游 500 必须原样回到 adapter（不能伪造成事件流）。 */
const runErrorPath = async () => {
  const up = await startUpstream({ fail: true })
  const port = 47020
  const adapters = new Map()
  const adapter = {
    fetchImpl: async (url, init) => {
      const target = String(url)
      if (!target.includes('/trae/')) return new Response('{}', { status: 200 })
      return fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: init.body })
    },
  }
  adapters.set('ct-trae', { adapter })
  const handle = await startTraeCompressShim({ port, ctx: { get: (name) => (name === 'llm' ? { adapters } : undefined) }, logger: { info: () => {}, warn: () => {} } })
  const response = await adapter.fetchImpl('http://127.0.0.1:' + up.port + '/api/agent/v3/llm_utils_chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(baseSolo()) })
  assert.equal(response.status, 500)
  assert.equal(String(response.headers.get('content-type')).includes('text/event-stream'), false, '错误体不能被伪造成事件流')
  const body = await response.text()
  assert.ok(body.includes('5001'))
  await handle.stop()
  await new Promise((resolve) => up.server.close(resolve))
  console.log('  ok   e2e 错误路径原样透出')
  passed += 1
}

/** 非 TRAE 端点绝不被接管。 */
const runBypass = async () => {
  const port = 47021
  const adapters = new Map()
  const calls = []
  const fakeAdapter = {
    fetchImpl: async (url, init) => {
      calls.push(String(url))
      return new Response('{"models":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  }
  adapters.set('caa-trae', { adapter: fakeAdapter })
  const handle = await startTraeCompressShim({ port, ctx: { get: (name) => (name === 'llm' ? { adapters } : undefined) }, logger: { info: () => {}, warn: () => {} } })
  const r = await fakeAdapter.fetchImpl('https://trae-api-cn.mchost.guru/api/ide/v1/get_detail_param', { method: 'POST', body: '{}' })
  assert.equal(r.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].includes('/trae/'), false)
  await handle.stop()
  console.log('  ok   e2e 非对话端点透传')
  passed += 1
}

/**
 * 端口被占：**换端口继续**，而不是整个 shim 死掉。
 *
 * listen 的失败在 Node 里是异步 'error' 事件：没有监听器时它会成为未捕获异常，
 * 直接结束进程。本 shim 的承诺是「装不上只告警、TRAE 照常直发」，所以这条路径
 * 绝不能崩进程。
 *
 * 但「照常直发」对 TRAE 恰恰是**最坏**的结局：bili 一旦生效就会关掉宿主的
 * compaction-basic，于是 TRAE 会话完全没有压缩，历史只涨不降——实测输入冲到
 * 1,026,719 token（该模型窗口 200K），上游持续报 `code=4026`（上下文超限）。
 * 所以首选端口被占时必须**换端口继续压缩**。
 */
const runPortConflict = async () => {
  const taken = await new Promise((resolve) => {
    const blocker = http.createServer((_req, res) => res.end())
    blocker.listen(0, '127.0.0.1', () => resolve({ blocker, port: blocker.address().port }))
  })
  const adapters = new Map()
  const original = async () => new Response('{}', { status: 200 })
  const adapter = { fetchImpl: original }
  adapters.set('ct-trae', { adapter })
  let handle = null
  let rejected = null
  try {
    handle = await startTraeCompressShim({ port: taken.port, ctx: { get: (name) => (name === 'llm' ? { adapters } : undefined) }, logger: { info: () => {}, warn: () => {} } })
  } catch (err) {
    rejected = err
  }
  // 首选端口被占时不该整体失败：它换端口继续了。
  assert.equal(rejected, null, '首选端口被占时必须换端口继续，而不是让 shim 整体失败')
  assert.ok(handle !== null, '换端口后必须给出句柄')
  const st = handle.status()
  assert.notEqual(st.port, taken.port, '必须换一个端口（首选那个还占着）')
  assert.equal(st.effective, true, '换端口后仍要接管 adapter——压缩不能因为端口冲突而失效')
  assert.ok(Array.isArray(st.targets) && st.targets.includes('ct-trae'), '接管清单里要有 ct-trae')
  // 半接管检查：换端口后包装**必须还在**（装上了），否则压缩等于没接上。
  assert.notEqual(adapter.fetchImpl, original, '换端口后包装必须仍在（压缩要真正生效）')
  assert.equal(adapter.fetchImpl?.__mfTraeShimPortal, true, '装上的必须是本 shim 的 portal 包装')
  await handle.stop()
  await new Promise((resolve) => taken.blocker.close(resolve))
  console.log('  ok   e2e 端口被占时换端口继续，压缩不失效')
  passed += 1
}

/**
 * 端口候选序列：首选 + 若干连号，且不越界。
 */
const runPortCandidates = async () => {
  const list = portCandidates(47011)
  assert.equal(list[0], 47011, '候选的第一个必须是首选端口')
  assert.equal(list.length, 4, '候选数与 PORT_FALLBACKS 一致')
  assert.equal(new Set(list).size, list.length, '候选不能有重复')
  assert.ok(list.every((p) => p > 0 && p < 65536), '候选必须在合法端口范围内')
  assert.ok(list[1] > list[0], '备用端口必须往后排')
  // 越界保护：首选端口很靠后时不能产出越界端口。
  const edge = portCandidates(65535)
  assert.ok(edge.every((p) => p < 65536), '不能产出越界端口')
  console.log('  ok   端口候选：首选 + 连号，越界被裁掉')
  passed += 1
}

/**
 * 压缩腿拒收（bili 前置压缩失败）必须回退直发，而不是把 413 交给 adapter。
 *
 * 这是线上真实失败：SOLO 正文到 ~2 MB 时 bili 回 413 `preflight_compress_failed`。
 * 老代码把那个响应原样返回，adapter 当成上游 413 直接结束整轮 —— 用户看到的就是
 * 「trae 渠道用不了」。回退直发是安全的：bili 在前置阶段就失败了，请求没到上游。
 */
const runCompressionRefusal = async () => {
  const up = await startUpstream()
  const port = 47022
  const adapters = new Map()
  let sawDirect = false
  const adapter = {
    fetchImpl: async (url, init) => {
      const target = String(url)
      // 回环（shim 发出的那条）：模拟 bili 拒收压缩。
      if (target.includes('/trae/')) {
        sawDirect = true
        return new Response(JSON.stringify({ error: { type: 'server_error', code: 'preflight_compress_failed', message: 'outbound body too large' } }), {
          status: 413,
          headers: { 'content-type': 'application/json' },
        })
      }
      // 原始上游 URL（回退直发走的这条）：真实请求，必须能拿到 SOLO 事件流。
      return fetch('http://127.0.0.1:' + up.port + '/api/agent/v3/llm_utils_chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: init.body })
    },
  }
  adapters.set('caa-trae', { adapter })
  const handle = await startTraeCompressShim({ port, ctx: { get: (name) => (name === 'llm' ? { adapters } : undefined) }, logger: { info: () => {}, warn: () => {} } })
  const response = await adapter.fetchImpl('http://127.0.0.1:' + up.port + '/api/agent/v3/llm_utils_chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(baseSolo()),
  })
  // 关键断言：调用方拿到的是上游的正常事件流，不是那个 413。
  assert.equal(response.status, 200, '压缩腿拒收后必须回退直发，不能把 413 交给 adapter')
  const text = await response.text()
  assert.ok(text.includes('event: output') || text.includes('event: token_usage'), '回退后必须是真正的 SOLO 事件流')
  const st = handle.status()
  assert.equal(st.fallback >= 1, true, '拒收必须计入 fallback')
  assert.ok(String(st.lastError).includes('回退直发'), 'lastError 必须说明已回退')
  await handle.stop()
  await new Promise((resolve) => up.server.close(resolve))
  console.log('  ok   e2e 压缩腿拒收（413 preflight）回退直发，不结束整轮')
  passed += 1
}

/** 上游自己的 413 不能被误判成压缩腿拒收（否则会对着同一个错误重发一遍）。 */
const runUpstreamErrorNotRefused = async () => {
  const port = 47023
  const adapters = new Map()
  let calls = 0
  const adapter = {
    fetchImpl: async (url, init) => {
      const target = String(url)
      if (!target.includes('/trae/')) return new Response('{}', { status: 200 })
      calls += 1
      // 上游真正的错误：没有压缩腿的 code。
      return new Response(JSON.stringify({ error: { message: 'payload too large for this model' } }), {
        status: 413,
        headers: { 'content-type': 'application/json' },
      })
    },
  }
  adapters.set('caa-trae', { adapter })
  const handle = await startTraeCompressShim({ port, ctx: { get: (name) => (name === 'llm' ? { adapters } : undefined) }, logger: { info: () => {}, warn: () => {} } })
  const response = await adapter.fetchImpl('http://127.0.0.1:1/api/agent/v3/llm_utils_chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(baseSolo()),
  })
  assert.equal(response.status, 413, '上游 413 必须原样透出')
  // 只调用了准备那一次；没有因为「看起来像拒收」而重发。
  assert.equal(calls, 1, '上游错误不得触发重发')
  await handle.stop()
  console.log('  ok   e2e 上游自己的 413 不被误判成压缩腿拒收')
  passed += 1
}

/**
 * 大正文的失败形态：bili 已经提交 200 + text/event-stream，然后把错误塞进流里。
 *
 * 这是线上真正的形态 —— 实测 2 MB 就走这条，而真实 trae 会话正文达 18 MB。
 * 若不识别，adapter 会收到一条「看起来像上游故障」的流，整轮失败。
 */
const runStreamRefusal = async () => {
  const up = await startUpstream()
  const port = 47024
  const adapters = new Map()
  let directCalls = 0
  const adapter = {
    fetchImpl: async (url, init) => {
      const target = String(url)
      if (target.includes('/trae/')) {
        // 模拟 bili 的 emitPreflightError：200 + SSE，首帧是注释 + error 事件。
        const stream = new ReadableStream({
          start(controller) {
            const enc = new TextEncoder()
            controller.enqueue(enc.encode(': bili-preflight\n\n'))
            controller.enqueue(enc.encode('event: error\ndata: {"code":-1,"message":"outbound body too large"}\n\n'))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      directCalls += 1
      return fetch('http://127.0.0.1:' + up.port + '/api/agent/v3/llm_utils_chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: init.body })
    },
  }
  adapters.set('caa-trae', { adapter })
  const handle = await startTraeCompressShim({ port, ctx: { get: (name) => (name === 'llm' ? { adapters } : undefined) }, logger: { info: () => {}, warn: () => {} } })
  // 正文必须超过探针阈值（1 MB），否则不会去探流 —— 那正是设计约束。
  const big = baseSolo()
  big.messages.push({ role: 'user', content: [{ type: 'text', text: 'x'.repeat(1200000) }] })
  const response = await adapter.fetchImpl('http://127.0.0.1:' + up.port + '/api/agent/v3/llm_utils_chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(big),
  })
  assert.equal(response.status, 200, '流内拒收也要回退直发，不能把错误流交给 adapter')
  assert.equal(directCalls, 1, '必须真的直发了一次')
  const text = await response.text()
  assert.ok(!text.includes('bili-preflight'), '回退后拿到的必须是上游真响应，不是 bili 的错误帧')
  assert.ok(text.includes('event: output') || text.includes('event: token_usage'), '回退后必须是 SOLO 事件流')
  assert.equal(handle.status().fallback >= 1, true)
  await handle.stop()
  await new Promise((resolve) => up.server.close(resolve))
  console.log('  ok   e2e 大正交流内 preflight 拒收也能回退直发')
  passed += 1
}

await runE2e()
await runErrorPath()
await runBypass()
await runPortConflict()
await runPortCandidates()
await runCompressionRefusal()
await runUpstreamErrorNotRefused()
await runStreamRefusal()
console.log('\n通过 ' + passed + ' 项')
