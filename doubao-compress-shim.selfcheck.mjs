/**
 * doubao-compress-shim.mjs 的离线自检：纯函数往返 + 一条端到端链路 + 错误路径。
 *
 * 端到端刻意**不用 bili**：假 adapter 的原始 fetchImpl 把回环 URL 直接交给本机 shim，
 * 并在途中模拟 bili 的改写（把 messages 折叠、注入系统提示与压缩工具）。这样在没有
 * 代理的环境里也能验证「压缩后回填 → 直发上游 → 上游原文交回 adapter」整条路径。
 *
 * 运行：node doubao-compress-shim.selfcheck.mjs
 */

import http from 'node:http'
import assert from 'node:assert/strict'
import {
  startDoubaoCompressShim, parseDoubaoPrompt, flattenToDoubaoPrompt,
  doubaoBodyToOpenAi, openAiToDoubaoBody, parseDoubaoFrames, foldDoubaoStream,
  foldedToOpenAiSse, doubaoStreamErrorOf, isDoubaoShimProvider, isDoubaoChatUrl,
  createDoubaoStreamFolder,
} from './doubao-compress-shim.mjs'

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

const checkAsync = async (name, fn) => {
  try {
    await fn()
    passed += 1
    console.log('  ok   ' + name)
  } catch (err) {
    console.log('  FAIL ' + name + ' :: ' + (err && err.message ? err.message : err))
    process.exitCode = 1
  }
}

/** 真实形态的豆包 body（照着 buildDoubaoChatBody 的产出的样子构造）。 */
const baseDoubao = (prompt) => ({
  messages: [{
    content_block: [{
      block_id: 'blk_0',
      block_type: 10000,
      parent_id: '',
      meta_info: [],
      extra_info: {},
      append_fields: [],
      message_status: 0,
      content: { text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' } },
    }],
  }],
  client_meta: { local_conversation_id: 'lc-1', conversation_id: null, bot_id: '7338286299411103781', last_section_id: '', last_message_index: 0 },
  option: {
    agent_mode: 5, need_deep_think: 1, scene_type: 2, need_create_conversation: true,
    conversation_init_option: { need_ack_conversation: true },
    conversation_init_ext: { model_item_key: 'mk-self', reasoning_effort: 3, mode_id: 'm1' },
    sse_recv_event_options: { support_chunk_delta: true },
    support_lazy_fetch_stream: true,
    is_old_user: true,
    recovery_option: { is_recovery: false, req_create_time_sec: 0, append_sse_event_scene: 0 },
    model_config: { model_item_key: 'mk-self', model_extra_params: {}, reasoning_effort: 3 },
    aggregate_params: { model_item_key: 'mk-self', conversation_mode: '1', agent_mode: '5' },
    conversation_mode: 1,
    unique_key: 'uk_self',
  },
  user_context: [],
  ext: { agent_mode: '5', use_deep_think: '1', is_finish: '1' },
})

/** 假上游：按真实契约挑刺（正文块必须存在，否则回 710020202）。 */
const startUpstream = ({ fail = false } = {}) => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      let body = null
      try { body = JSON.parse(raw) } catch { body = null }
      globalThis.__doubaoSeen = { url: req.url, headers: req.headers, body, raw }
      if (fail) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"code":5001,"message":"upstream exploded"}')
        return
      }
      const block = body?.messages?.[0]?.content_block?.find((b) => b && b.block_type === 10000)
      const prompt = block?.content?.text_block?.text
      if (typeof prompt !== 'string' || prompt.length === 0) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('event: STREAM_ERROR\ndata: ' + JSON.stringify({ code: 710020202, message: 'common invalid param' }) + '\n\n')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"cv-self"}}\n\n')
      res.write('event: STREAM_MSG_NOTIFY\ndata: ' + JSON.stringify({ content: { blocks: [{ block_id: 'b0', block_type: 10000, content: { text_block: { text: 'hello, ' } } }] } }) + '\n\n')
      // 首帧与末帧之间**故意停住**：攒完整段再回包的实现会在这段时间里一个字节都不发，
      // 而线上 bili 的 first-byte 看门狗正是在这个窗口里掐断请求（实测 180 秒零字节）。
      // 自检用 400ms，足以让「必须流式」这条不变量在本地被证伪。
      setTimeout(() => {
        res.write('event: STREAM_MSG_NOTIFY\ndata: ' + JSON.stringify({ content: { blocks: [{ block_id: 'b0', block_type: 10000, content: { text_block: { text: 'hello, world' } } }] } }) + '\n\n')
        res.end()
      }, 400)
    })
  })
  server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
})

/**
 * 模拟 bili：折叠长 user 正文、注入系统提示与压缩工具。
 *
 * 折叠必须是**变短**：stats.folded 的判据是「正文净长度下降」，占位符比原文长就测不出来。
 */
const compress = (body) => {
  const messages = body.messages.map((message) => (
    message.role === 'user' && typeof message.content === 'string' && message.content.length > 120
      ? { ...message, content: '<acp/>' }
      : message
  ))
  const tools = [...(body.tools ?? []), { type: 'function', function: { name: 'compress', description: 'compress the context', parameters: { type: 'object', properties: {} } } }]
  return { ...body, messages: [{ role: 'system', content: 'Compression Philosophy: fold old turns.' }, ...messages], tools }
}

console.log('[unit] 拍平正文 ⇄ messages')

check('parseDoubaoPrompt 认 system 打头与 user/assistant 前缀', () => {
  const parsed = parseDoubaoPrompt('SYS\n more\n user: a\n assistant: b\n user: c')
  assert.equal(parsed.system, 'SYS\n more')
  assert.deepEqual(parsed.messages.map((m) => m.role), ['user', 'assistant', 'user'])
  assert.deepEqual(parsed.messages.map((m) => m.content), ['a', 'b', 'c'])
})

check('parseDoubaoPrompt 认 trim 掉前导空格的裸首行', () => {
  const parsed = parseDoubaoPrompt('user: a\n assistant: b')
  assert.equal(parsed.system, '')
  assert.deepEqual(parsed.messages.map((m) => m.content), ['a', 'b'])
})

check('flattenToDoubaoPrompt 与 buildDoubaoChatBody 同形', () => {
  assert.equal(flattenToDoubaoPrompt('SYS', [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }]), 'SYS\n user: a\n assistant: b')
  assert.equal(flattenToDoubaoPrompt('', [{ role: 'user', content: 'a' }]), 'user: a')
})

check('往返不丢角色边界', () => {
  const flat = flattenToDoubaoPrompt('SYS', [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }, { role: 'user', content: 'q2' }])
  const back = parseDoubaoPrompt(flat)
  assert.equal(back.system, 'SYS')
  assert.deepEqual(back.messages.map((m) => m.content), ['q', 'a', 'q2'])
})

console.log('[unit] body 转换')

check('doubaoBodyToOpenAi 取正文与模型档位', () => {
  const out = doubaoBodyToOpenAi(baseDoubao('SYS\n user: hi'))
  assert.equal(out.ok, true)
  assert.equal(out.body.model, 'mk-self')
  assert.deepEqual(out.body.messages, [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }])
})

check('doubaoBodyToOpenAi 对残缺形态拒绝接管', () => {
  assert.equal(doubaoBodyToOpenAi({ messages: [] }).ok, false)
  assert.equal(doubaoBodyToOpenAi({ messages: [{ content_block: [] }] }).ok, false)
  assert.equal(doubaoBodyToOpenAi(baseDoubao('   ')).ok, false)
})

check('openAiToDoubaoBody 以原始 body 为底，只换正文', () => {
  const base = baseDoubao('SYS\n user: hi')
  const back = openAiToDoubaoBody(base, { messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'FOLDED' }] })
  assert.equal(back.messages[0].content_block[0].content.text_block.text, 'SYS\n user: FOLDED')
  assert.equal(back.client_meta.bot_id, '7338286299411103781')
  assert.equal(back.option.model_config.model_item_key, 'mk-self')
  assert.equal(back.option.need_deep_think, 1)
  assert.equal(back.ext.is_finish, '1')
  assert.notEqual(back.messages, base.messages, '必须深拷贝，不能改到调用方对象')
  assert.equal('model' in back, false, '豆包 body 里不该出现 OpenAI 的 model 键')
})

check('openAiToDoubaoBody 不重复写系统提示', () => {
  const back = openAiToDoubaoBody(baseDoubao('old'), { messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'q' }] })
  assert.equal(back.messages[0].content_block[0].content.text_block.text, 'SYS\n user: q')
})

console.log('[unit] 流解析与折叠')

const frameOf = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'
const blockOf = (id, text) => ({ block_id: id, block_type: 10000, content: { text_block: { text } } })

check('parseDoubaoFrames 逐帧切分（含多行 data）', () => {
  const frames = parseDoubaoFrames('event: A\ndata: {"x":\ndata: 1}\n\nevent: B\ndata: {}\n\n')
  assert.equal(frames.length, 2)
  assert.equal(frames[0].event, 'A')
  assert.equal(frames[0].data, '{"x":\n1}')
})

check('foldDoubaoStream 按 block_id 取增量，快照不翻倍', () => {
  const raw = [
    frameOf('SSE_ACK', { ack_client_meta: { conversation_id: 'cv1' } }),
    frameOf('STREAM_MSG_NOTIFY', { content: { blocks: [blockOf('b0', 'Hel')] } }),
    frameOf('STREAM_MSG_NOTIFY', { content: { blocks: [blockOf('b0', 'Hello')] } }),
    frameOf('FULL_MSG_NOTIFY', { content: { blocks: [blockOf('b0', 'Hello')] } }),
  ].join('')
  const folded = foldDoubaoStream(raw)
  assert.equal(folded.text, 'Hello')
  assert.equal(folded.conversationId, 'cv1')
})

check('foldDoubaoStream 认 CHUNK_DELTA 与 patch_object=111 跳过', () => {
  assert.equal(foldDoubaoStream(frameOf('CHUNK_DELTA', { text: 'xyz' })).text, 'xyz')
  const skipped = foldDoubaoStream(frameOf('STREAM_CHUNK', { patch_op: [{ patch_object: '111', patch_value: { blocks: [blockOf('b1', 'noise')] } }] }))
  assert.equal(skipped.text, '')
})

check('doubaoStreamErrorOf 认 code 与 error_code', () => {
  assert.equal(doubaoStreamErrorOf('{"code":710020202,"message":"common invalid param"}').code, 710020202)
  assert.equal(doubaoStreamErrorOf('{"error_code":718013001}').code, 718013001)
  assert.equal(doubaoStreamErrorOf('{}'), undefined)
})

check('foldedToOpenAiSse 出正文帧 + finish 帧 + [DONE]', () => {
  const frames = parseDoubaoFrames(foldedToOpenAiSse({ text: 'hi', error: undefined }, 'mdl'))
  assert.equal(frames.length, 3)
  assert.equal(frames[2].data, '[DONE]')
  const head = JSON.parse(frames[0].data)
  assert.equal(head.choices[0].delta.content, 'hi')
  assert.equal(head.model, 'mdl')
})

check('createDoubaoStreamFolder 逐帧吐增量（不攒整段）', () => {
  const folder = createDoubaoStreamFolder('mdl')
  const f1 = frameOf('STREAM_MSG_NOTIFY', { content: { blocks: [blockOf('b0', 'Hel')] } })
  const f2 = frameOf('STREAM_MSG_NOTIFY', { content: { blocks: [blockOf('b0', 'Hello')] } })
  // 第一帧单独喂进去就必须已经出帧：攒到 flush 才出帧就是线上卡死的形态。
  const out1 = folder.push(f1)
  assert.ok(out1.includes('Hel'), '首帧必须立刻产出，不能等收尾')
  assert.equal(folder.state.text, 'Hel')
  const out2 = folder.push(f2)
  assert.ok(out2.includes('lo'), '第二帧只补增量')
  assert.equal(folder.state.text, 'Hello')
  const tail = folder.flush()
  assert.ok(tail.includes('finish_reason') && tail.includes('[DONE]'), '收尾必须补 finish 与 [DONE]')
  assert.equal(folder.state.text, 'Hello', '收尾不能把正文重复一遍')
})

check('createDoubaoStreamFolder 按 SSE 帧边界切半包', () => {
  const folder = createDoubaoStreamFolder('mdl')
  const frame = frameOf('CHUNK_DELTA', { text: 'abc' })
  // 一个完整帧切成两半喂：切点落在 data 行中间，只有拼起来才能解析。
  const out1 = folder.push(frame.slice(0, frame.length - 3))
  assert.equal(out1, '', '半帧不能急着出帧')
  const out2 = folder.push(frame.slice(frame.length - 3))
  assert.ok(out2.includes('abc'), '补齐后必须出帧')
})

check('createDoubaoStreamFolder 上游错误帧进收尾', () => {
  const folder = createDoubaoStreamFolder('mdl')
  folder.push(frameOf('STREAM_ERROR', { code: 710020202, message: 'common invalid param' }))
  const tail = folder.flush()
  assert.ok(tail.includes('710020202'), '错误码必须进返回腿，不能被当成正常收尾')
})

check('isDoubaoShimProvider 剥前缀', () => {
  assert.equal(isDoubaoShimProvider('doubao'), true)
  assert.equal(isDoubaoShimProvider('caa-doubao'), true)
  assert.equal(isDoubaoShimProvider('deepseek'), false)
})

check('isDoubaoChatUrl 按 pathname 判断（带查询串也必须命中）', () => {
  // 生产 URL 恒带查询串：doubaoQuery 拼出 aid/device_id/fp/version_code。
  assert.equal(isDoubaoChatUrl('https://www.doubao.com/chat/completion?aid=582478&fp=verify_x'), true)
  assert.equal(isDoubaoChatUrl('https://www.doubao.com/chat/completion'), true)
  assert.equal(isDoubaoChatUrl('https://www.doubao.com/chat/completion#frag'), true)
  // endsWith 在这些形态下会漏判，正是线上 intercepted 恒为 0 的原因。
  assert.equal('https://www.doubao.com/chat/completion?aid=1'.endsWith('/chat/completion'), false)
  assert.equal(isDoubaoChatUrl('https://www.doubao.com/alice/slot/action_bar_v3/brief_list?aid=1'), false)
  assert.equal(isDoubaoChatUrl('https://www.doubao.com/chat/completions?aid=1'), false)
  assert.equal(isDoubaoChatUrl(''), false)
})

const runE2e = async () => {
  const up = await startUpstream()
  const port = 47035
  const adapters = new Map()
  // 假 adapter 的 options.fetchImpl 就是「包装之前的原实现」：把回环 URL 交给本机 shim，
  // 并在途中模拟 bili —— 折叠 messages、注入系统提示与压缩工具。
  const base = baseDoubao('SYS\n user: ' + 'x'.repeat(400) + '\n assistant: ok')
  // 这条 fetchImpl 扮演 bili：它的**响应头何时到达**就是线上 first-byte 看门狗看的东西。
  // 攒完整段上游再 writeHead 的实现会让这里一直挂到上游结束 —— 线上实测那样 180 秒零字节。
  let loopHeadersMs = -1
  const originalFetch = async (url, init) => {
    const target = String(url)
    if (!target.includes('/doubao/')) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    const rewritten = compress(JSON.parse(init.body))
    const startedAt = Date.now()
    const response = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rewritten) })
    loopHeadersMs = Date.now() - startedAt
    return response
  }
  const adapter = { options: { fetchImpl: originalFetch } }
  adapters.set('caa-doubao', { adapter })
  const handle = await startDoubaoCompressShim({
    port,
    logger: { info: () => {}, warn: () => {} },
    ctx: { get: (name) => (name === 'llm' ? { adapters } : undefined) },
  })
  // 走 adapter 的**当前** options.fetchImpl（已被 shim 包成 portal），这才是真实调用路径。
  // URL 必须与生产同形：doubao-adapter.js:687 拼的是 BASE + PATH + '?' + doubaoQuery(...)，
  // 恒带查询串。历史上这里写的是无查询串的裸路径，于是 endsWith 判断的缺陷测不出来。
  const response = await adapter.options.fetchImpl('http://127.0.0.1:' + up.port + '/chat/completion?aid=582478&device_id=dev-self&fp=verify_dev-self&version_code=20800', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'sessionid=abc', 'user-agent': 'Mozilla/5.0 SamanthaDoubao/2.31.4', referer: 'chrome://doubao-chat/' },
    body: JSON.stringify(base),
  })
  assert.equal(response.status, 200)
  // ⚠️ 线上卡死的直接原因就在这里：上游首帧之后故意停 400ms，攒完整段再 writeHead 的实现
  // 会在这 400ms 内**一个字节都不给 bili**，bili 的 first-byte 看门狗（以及 adapter 的
  // 首字超时）就会掐断请求。响应头必须在远早于上游结束时就到（取 250ms 留抖动余量）。
  assert.ok(loopHeadersMs >= 0 && loopHeadersMs < 250, '回环响应头必须立刻到达，实测 ' + loopHeadersMs + 'ms（上游停 400ms）')
  // adapter 自己 `await response.text()`，所以最终 Response 是攒完整段才有的 —— 这里只要
  // 求正文完整、帧正确。
  const text = await response.text()
  assert.ok(String(response.headers.get('content-type')).includes('text/event-stream'))
  assert.ok(text.includes('event: SSE_ACK'), '回程必须是豆包事件（adapter 只认 event:）')
  assert.ok(text.includes('hello, world'), '正文必须完整')
  const seen = globalThis.__doubaoSeen
  assert.equal(seen.headers.cookie, 'sessionid=abc', '上游必须收到原始 Cookie')
  assert.equal(seen.headers.referer, 'chrome://doubao-chat/', '上游必须收到原始 Referer')
  assert.equal(seen.body.client_meta.bot_id, '7338286299411103781', 'bot_id 必须保住')
  assert.equal(seen.body.option.need_deep_think, 1, '深度思考开关必须保住')
  assert.equal(seen.body.option.model_config.model_item_key, 'mk-self', '模型档位必须保住')
  const prompt = seen.body.messages[0].content_block[0].content.text_block.text
  assert.ok(prompt.includes('Compression Philosophy'), '压缩后的系统提示必须被带上去')
  assert.ok(prompt.includes('<acp/>'), '压缩结果必须真的进上游')
  const st = handle.status()
  assert.equal(st.intercepted >= 1, true)
  assert.equal(st.forwarded >= 1, true)
  assert.equal(st.compacted, 1, 'bili 的改写必须被识别为 compacted')
  assert.equal(st.folded, 1, '正文变短必须被识别为 folded')
  assert.equal(st.returnLeg.restored, 1, '回程必须取到上游原文')
  await handle.stop()
  await new Promise((resolve) => up.server.close(resolve))
}

const runErrorPath = async () => {
  const up = await startUpstream({ fail: true })
  const port = 47036
  const adapters = new Map()
  const adapter = {
    options: {
      fetchImpl: async (url, init) => {
        const target = String(url)
        if (!target.includes('/doubao/')) return new Response('{}', { status: 200 })
        return fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: init.body })
      },
    },
  }
  adapters.set('doubao', { adapter })
  const handle = await startDoubaoCompressShim({ port, ctx: { get: (name) => (name === 'llm' ? { adapters } : undefined) }, logger: { info: () => {}, warn: () => {} } })
  const response = await adapter.options.fetchImpl('http://127.0.0.1:' + up.port + '/chat/completion?aid=582478&fp=verify_x', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(baseDoubao('SYS\n user: hi')),
  })
  assert.equal(response.status, 500)
  assert.equal(String(response.headers.get('content-type')).includes('text/event-stream'), false, '错误体不能被伪造成事件流')
  const body = await response.text()
  assert.ok(body.includes('5001'))
  await handle.stop()
  await new Promise((resolve) => up.server.close(resolve))
}

const runDirectFallback = async () => {
  const up = await startUpstream()
  const port = 47037
  const adapters = new Map()
  let direct = 0
  const adapter = {
    options: {
      fetchImpl: async (url, init) => {
        const target = String(url)
        if (!target.includes('/doubao/')) { direct += 1; return fetch(target, init) }
        return fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: init.body })
      },
    },
  }
  adapters.set('doubao', { adapter })
  const handle = await startDoubaoCompressShim({ port, ctx: { get: (name) => (name === 'llm' ? { adapters } : undefined) }, logger: { info: () => {}, warn: () => {} } })
  // 折不出 messages 的 body：必须回退直发，而不是把半折叠的请求交给上游。
  const response = await adapter.options.fetchImpl('http://127.0.0.1:' + up.port + '/chat/completion?aid=582478&fp=verify_x', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"messages":[]}',
  })
  const text = await response.text()
  assert.equal(direct, 1, '必须回退直发一次')
  assert.ok(text.includes('710020202'), '直发的响应必须原样返回')
  // 非对话端点同样不能被接管。
  await adapter.options.fetchImpl('http://127.0.0.1:' + up.port + '/alice/bot/get_bot_info', { method: 'POST', body: '{}' })
  assert.equal(direct, 2, '非对话端点必须直发')
  await handle.stop()
  await new Promise((resolve) => up.server.close(resolve))
}

const main = async () => {
  console.log('[e2e] 压缩 → 回填 → 上游 → 原文回程')
  await checkAsync('e2e 贯通', runE2e)
  await checkAsync('e2e 错误路径原样透出', runErrorPath)
  await checkAsync('e2e 无法折叠时回退直发', runDirectFallback)
  console.log('')
  console.log(passed + ' 项通过' + (process.exitCode === 1 ? '，存在失败' : ''))
}

main().then(() => {}, (error) => {
  console.error('自检崩溃：' + (error?.stack ?? error))
  process.exitCode = 2
})
