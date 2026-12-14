/**
 * group-front-adapter.mjs — 「分组前端」在宿主注册表里的那个 provider。
 *
 * ## 它做什么
 *
 * 注册表里多一条路由 `mfm-group-front`：宿主把会话的模型请求发给它，它把宿主的
 * 消息/工具/采样参数折成 OpenAI `chat/completions` 请求体，POST 给本机的分组前端
 * （`http://127.0.0.1:<port>/v1/chat/completions`），再把前端回传的 OpenAI SSE
 * 折回宿主的 `StreamChunk` 词汇表。
 *
 * 会话侧只选中 `{ provider: 'mfm-group-front', model: <分组路由别名> }`——于是
 * bili 看到的是**恒定 origin + 恒定 model**，分组内部怎么换模型它都看不见。
 *
 * ## 宿主的 chunk 契约（照 types.ts 的 StreamChunk 写）
 *
 *   { type:'block-start', index, blockType }
 *   { type:'text-delta', index, text }
 *   { type:'reasoning-delta', index, text }
 *   { type:'tool-call-delta', index, id, name?, argumentsDelta }
 *   { type:'block-end', index, block }
 *   { type:'usage', usage }
 *   { type:'finish', reason }
 *
 * 块靠 `index` 关联：`block-start` 开一块，增量带同一个 `index`，`block-end` 带上
 * 组装好的块。`tool-call-delta` 的 `id` 与 `argumentsDelta` 都是**必填**。
 *
 * ## 已知取舍
 *
 *  · **图片不转发**：宿主图片块是附件引用，转 data URL 要读附件服务；这里降级成文字占位。
 *  · **tool 消息只取文本块**。
 *
 * @module model-failover-manager/group-front-adapter
 */

/** 注册表里的 provider id。 */
export const GROUP_FRONT_PROVIDER = 'mfm-group-front'

/** 判断一个值是不是普通对象。 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 取整数；不是有限数就返回 undefined。 */
function intOf(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined
}

/**
 * 一条宿主消息的文本块拼成字符串。
 *
 * @param {unknown} content - 宿主消息的 content（块数组或字符串）。
 * @returns {string} 拼接后的文本。
 */
function textOfBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (!isPlainObject(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') out += block.text
  }
  return out
}

/**
 * 宿主消息 → OpenAI messages。
 *
 * system 角色的消息与 `options.system` 合并成一条最前面的 system 消息。
 *
 * @param {unknown[]} messages - `GenerateOptions.messages`。
 * @param {string} [system] - `GenerateOptions.system`。
 * @returns {object[]} OpenAI messages。
 */
export function toOpenAiMessages(messages, system) {
  const out = []
  // tool 结果的 callId（按出现顺序）：assistant 的 tool_call id 以它为准对齐——
  // 两边对不上时上游会看到悬空的 tool_call_id，模型可能改用原生标记把工具调用当文本吐出来。
  const resultIds = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (isPlainObject(message) && message.role === 'tool' && typeof message.toolCallId === 'string' && message.toolCallId) resultIds.push(message.toolCallId)
  }
  const usedIds = new Set()
  const systemTexts = []
  if (typeof system === 'string' && system.length > 0) systemTexts.push(system)
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isPlainObject(message)) continue
    const role = typeof message.role === 'string' ? message.role : ''
    if (role === 'system') {
      const text = textOfBlocks(message.content)
      if (text.length > 0) systemTexts.push(text)
      continue
    }
    if (role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: typeof message.toolCallId === 'string' && message.toolCallId ? message.toolCallId : 'call_0',
        content: textOfBlocks(message.content),
      })
      continue
    }
    if (role === 'assistant') {
      const parts = []
      const toolCalls = []
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (!isPlainObject(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
        else if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.length > 0) parts.push(block.text)
        else if (block.type === 'tool-call') {
          const name = typeof block.name === 'string' ? block.name : ''
          if (name.length === 0) continue
          let id = typeof block.id === 'string' && block.id ? block.id : ''
          if (id.length === 0 || !resultIds.includes(id)) {
            const spare = resultIds.find((rid) => !usedIds.has(rid))
            if (spare !== undefined) id = spare
            else if (id.length === 0) id = 'call_' + toolCalls.length
          }
          usedIds.add(id)
          toolCalls.push({
            id,
            type: 'function',
            function: {
              name,
              arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
            },
          })
        }
      }
      const entry = { role: 'assistant', content: parts.length > 0 ? parts.join('') : null }
      if (toolCalls.length > 0) entry.tool_calls = toolCalls
      out.push(entry)
      continue
    }
    const text = textOfBlocks(message.content)
    const hasImage = Array.isArray(message.content) && message.content.some((block) => isPlainObject(block) && block.type === 'image')
    out.push({ role: 'user', content: hasImage ? text + '\n[图片未转发]' : text })
  }
  if (systemTexts.length > 0) out.unshift({ role: 'system', content: systemTexts.join('\n\n') })
  return out
}

/**
 * 宿主工具声明 → OpenAI tools。
 *
 * @param {unknown} tools - `GenerateOptions.tools`。
 * @returns {object[]|undefined} OpenAI tools；没有工具时为 undefined。
 */
export function toOpenAiTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const out = []
  for (const tool of tools) {
    if (!isPlainObject(tool)) continue
    const name = typeof tool.name === 'string' ? tool.name : ''
    if (name.length === 0) continue
    out.push({
      type: 'function',
      function: {
        name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: isPlainObject(tool.parameters) ? tool.parameters : { type: 'object', properties: {} },
      },
    })
  }
  return out.length > 0 ? out : undefined
}

/**
 * OpenAI usage → 宿主 TokenUsage。缓存命中算输入的一部分。
 *
 * @param {unknown} usage - OpenAI usage。
 * @returns {object|null} 宿主用量。
 */
export function toHostUsage(usage) {
  if (!isPlainObject(usage)) return null
  const prompt = intOf(usage.prompt_tokens) ?? 0
  const cached = intOf(usage.prompt_tokens_details?.cached_tokens) ?? 0
  const output = intOf(usage.completion_tokens) ?? 0
  const total = intOf(usage.total_tokens) ?? (prompt + output)
  return {
    inputTokens: Math.max(0, prompt - cached),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    outputTokens: output,
    totalTokens: total,
    reasoningTokens: intOf(usage.completion_tokens_details?.reasoning_tokens) ?? 0,
  }
}

/**
 * OpenAI finish_reason → 宿主 finish reason。
 *
 * @param {unknown} reason - OpenAI finish_reason。
 * @param {boolean} sawToolCall - 这次是否产出了工具调用。
 * @returns {{kind: string}} 宿主 finish reason。
 */
export function toHostFinish(reason, sawToolCall) {
  if (reason === 'tool_calls') return { kind: 'tool-calls' }
  if (reason === 'length') return { kind: 'max-tokens' }
  if (sawToolCall) return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

/** 新建一份跨帧状态。 */
export function createStreamState() {
  return {
    /** 宿主块 index → 组装中的块 */
    blocks: new Map(),
    /** 块按首次出现的顺序（收尾时按这个顺序发 block-end） */
    order: [],
    nextIndex: 0,
    textIndex: null,
    reasoningIndex: null,
    /** OpenAI 的 tool_calls[].index → 宿主块 index */
    toolIndex: new Map(),
    sawTool: false,
    finishReason: null,
    usage: null,
    /** 流内 error 帧（前端在**已经出字之后**失败时补的那一条）。 */
    error: null,
  }
}

/**
 * 取（或开）一块：第一次出现时发 `block-start`。
 *
 * @param {object} state - 跨帧状态。
 * @param {'text'|'reasoning'|'tool-call'} blockType - 块类型。
 * @param {number|null|undefined} existing - 已有的块 index；没有则新开。
 * @param {object[]} out - 产出的 chunk 收集器。
 * @returns {number} 这一块的 index。
 */
function openBlock(state, blockType, existing, out) {
  if (existing !== null && existing !== undefined) return existing
  const index = state.nextIndex
  state.nextIndex += 1
  state.blocks.set(index, { kind: blockType, text: '', id: '', name: '', arguments: '' })
  state.order.push(index)
  out.push({ type: 'block-start', index, blockType })
  return index
}

/**
 * 把一帧 OpenAI SSE 数据折成宿主 chunk，并累积块、结束原因与用量。
 *
 * @param {unknown} frame - 解析后的 `data:` JSON。
 * @param {object} state - `createStreamState()` 的返回值。
 * @returns {object[]} 这一帧产出的 chunk。
 */
export function chunksFromFrame(frame, state) {
  const out = []
  if (!isPlainObject(frame)) return out
  // 出字之后失败：前端补一条 {"error": {...}} 再 [DONE]。必须认下来，
  // 否则收尾会按「正常结束」发 finish，宿主看到的是一轮被截断的成功回答。
  if (isPlainObject(frame.error)) {
    state.error = frame.error
    return out
  }
  const usage = toHostUsage(frame.usage)
  if (usage !== null) state.usage = usage
  const choice = Array.isArray(frame.choices) ? frame.choices[0] : undefined
  if (!isPlainObject(choice)) return out
  const delta = isPlainObject(choice.delta) ? choice.delta : {}

  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
    state.reasoningIndex = openBlock(state, 'reasoning', state.reasoningIndex, out)
    state.blocks.get(state.reasoningIndex).text += delta.reasoning_content
    out.push({ type: 'reasoning-delta', index: state.reasoningIndex, text: delta.reasoning_content })
  }
  if (typeof delta.content === 'string' && delta.content.length > 0) {
    state.textIndex = openBlock(state, 'text', state.textIndex, out)
    state.blocks.get(state.textIndex).text += delta.content
    out.push({ type: 'text-delta', index: state.textIndex, text: delta.content })
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const call of delta.tool_calls) {
      if (!isPlainObject(call)) continue
      const openAiIndex = intOf(call.index) ?? 0
      const fn = isPlainObject(call.function) ? call.function : {}
      const known = state.toolIndex.get(openAiIndex)
      const index = openBlock(state, 'tool-call', known ?? null, out)
      if (known === undefined) state.toolIndex.set(openAiIndex, index)
      const block = state.blocks.get(index)
      const id = typeof call.id === 'string' && call.id ? call.id : (block.id || 'call_' + openAiIndex)
      const name = typeof fn.name === 'string' && fn.name ? fn.name : ''
      const argumentsDelta = typeof fn.arguments === 'string' ? fn.arguments : ''
      block.id = id
      if (name) block.name = name
      block.arguments += argumentsDelta
      state.sawTool = true
      out.push({ type: 'tool-call-delta', index, id, ...(name ? { name } : {}), argumentsDelta })
    }
  }
  if (typeof choice.finish_reason === 'string' && choice.finish_reason) state.finishReason = choice.finish_reason
  return out
}

/**
 * 收尾：按首次出现顺序给每块发 `block-end`，再发 usage 与 finish。
 *
 * @param {object} state - 跨帧状态。
 * @returns {object[]} 收尾 chunk。
 */
export function closeStream(state) {
  const out = []
  for (const index of state.order) {
    const block = state.blocks.get(index)
    if (block === undefined) continue
    if (block.kind === 'tool-call') {
      out.push({ type: 'block-end', index, block: { type: 'tool-call', id: block.id || 'call_' + index, name: block.name, arguments: block.arguments || '{}' } })
    } else if (block.kind === 'reasoning') {
      out.push({ type: 'block-end', index, block: { type: 'reasoning', text: block.text } })
    } else {
      out.push({ type: 'block-end', index, block: { type: 'text', text: block.text } })
    }
  }
  if (state.error !== null) {
    const failure = state.error
    out.push({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: typeof failure.code === 'string' && failure.code ? failure.code : 'upstream_error',
          message: typeof failure.message === 'string' && failure.message ? failure.message : '上游失败',
        },
      },
    })
    return out
  }
  if (state.usage !== null) out.push({ type: 'usage', usage: state.usage })
  out.push({ type: 'finish', reason: toHostFinish(state.finishReason, state.sawTool) })
  return out
}

/**
 * 把响应体读成一条条 `data:` 文本。
 *
 * @param {ReadableStream} body - fetch 响应体。
 * @returns {AsyncGenerator<string>} 逐条 data 内容（不含前缀）。
 */
async function* readSseData(body) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const step = await reader.read()
      if (step.done === true) break
      buffer += decoder.decode(step.value, { stream: true })
      let cut = buffer.indexOf('\n\n')
      while (cut !== -1) {
        const raw = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        for (const line of raw.split('\n')) {
          const trimmed = line.trim()
          if (trimmed.startsWith('data:')) yield trimmed.slice(5).trim()
        }
        cut = buffer.indexOf('\n\n')
      }
    }
    for (const line of buffer.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith('data:')) yield trimmed.slice(5).trim()
    }
  } finally {
    try { void reader.cancel?.() } catch { /* 已结束 */ }
  }
}

/**
 * 造一个指向前端的适配器。
 *
 * 宿主注册表会调用 `LlmAdapter` 基类上的**全部**方法（少一个就报
 * 「adapter.xxx is not a function」），所以这里把基类那一套补齐；方法体一律不用
 * `this`——注册表可能把方法摘出来单独调用。
 *
 * @param {object} options 选项。
 * @param {string} options.baseUrl - 前端根地址（`http://127.0.0.1:<port>/v1`）。
 * @param {() => string[]} options.listRoutes - 此刻可选的路由名（分组别名）。
 * @param {Function} [options.fetchImpl] - 发请求用（默认全局 fetch——bili 的 dsh-native 补丁就挂在它上面）。
 * @param {{warn?: Function}} [options.logger] 日志器。
 * @returns {object} 适配器。
 */
export function createGroupFrontAdapter({ baseUrl, listRoutes, fetchImpl = fetch, logger }) {
  const providerInfo = (provider) => ({ id: provider, name: '分组前端' })
  const providerRetryPolicy = () => undefined
  const imageRequestPricing = () => undefined
  const imageRequestTarget = (_provider, _model, image) => ({
    width: image?.width,
    height: image?.height,
    maxImageBytes: image?.bytes,
    imageTargetBytes: image?.bytes,
  })
  const listModels = async () => listRoutes().map((name) => ({ id: name, name }))

  /**
   * 发给前端的请求头：把宿主的思考强度带给前端，前端再塞进内层 llm.stream。
   * **不带会话 id**（见下方注释）：内层必须保持无归属，否则会被 bili 二次接管。
   *
   * **HTTP 头值只能是 Latin-1（码点 ≤255）**：带中文或弯引号（U+2019=8217）的值会让
   * fetch 在设置头时直接抛 `Cannot convert argument to a ByteString`，请求根本发不出去。
   * 所以：
   *   · 任何值只要含非 Latin-1 字符就**不带**（宁可不带，也不能让整轮崩）；
   *   · `toolHistory` **不再走请求头**：它是任意 JSON，必然带非 ASCII。宿主本来就支持
   *     省略（不带就按完整声明发送、不带工具更新），省掉它比冒这个险划算。
   */
  const frontHeaders = (options) => {
    const headers = { 'content-type': 'application/json' }
    const safe = (value) => typeof value === 'string' && value.length > 0 && !/[^\u0000-\u00ff]/.test(value)
    // **刻意不带 sessionId**：内层是 agentless 调用，一旦带上会话归属，bili 的接管闸门就会
    // 接管它——于是同一个 bili 会话里出现两条请求（外层 model=组别名、内层真实模型），
    // origin/model 每轮都不同，基线反复降级、折叠状态互相改写。内层必须保持直发。
    if (safe(options.reasoningEffort)) headers['x-mfm-reasoning-effort'] = options.reasoningEffort
    return headers
  }
  const resolveModel = async (provider, model) => ({ provider, id: model, name: model })

  const stream = async function* (options) {
    const body = {
      model: String(options.model),
      stream: true,
      stream_options: { include_usage: true },
      messages: toOpenAiMessages(options.messages, options.system),
    }
    const tools = toOpenAiTools(options.tools)
    if (tools !== undefined) body.tools = tools
    if (typeof options.temperature === 'number') body.temperature = options.temperature
    const maxTokens = intOf(options.maxTokens)
    if (maxTokens !== undefined) body.max_tokens = maxTokens
    if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop

    let response
    try {
      response = await fetchImpl(baseUrl + '/chat/completions', {
        method: 'POST',
        headers: frontHeaders(options),
        body: JSON.stringify(body),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (error) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'FRONT_UNREACHABLE', message: String(error?.message ?? error) } } }
      return
    }
    if (!response.ok || !response.body) {
      let detail = ''
      try { detail = await response.text() } catch { /* 读不到就算了 */ }
      try { logger?.warn?.(`[model-failover] 分组前端返回 ${response.status}：${detail.slice(0, 200)}`) } catch { /* 日志失败不影响 */ }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_' + response.status, message: detail.slice(0, 500) } } }
      return
    }

    const state = createStreamState()
    for await (const data of readSseData(response.body)) {
      if (data === '[DONE]') break
      let frame
      try { frame = JSON.parse(data) } catch { continue }
      for (const chunk of chunksFromFrame(frame, state)) yield chunk
    }
    for (const chunk of closeStream(state)) yield chunk
  }

  const prepareCall = async (provider, model, signal) => ({
    model: await resolveModel(provider, model, signal),
    stream: (options) => stream(options),
  })

  return {
    providerInfo,
    providerRetryPolicy,
    imageRequestPricing,
    imageRequestTarget,
    listModels,
    resolveModel,
    prepareCall,
    stream,
  }
}

/**
 * 把适配器注册进宿主的 llm 注册表。
 *
 * @param {object} options 选项。
 * @param {{get: Function}} options.ctx - 宿主 context。
 * @param {string} options.baseUrl - 前端根地址。
 * @param {() => string[]} options.listRoutes - 路由名清单。
 * @param {{warn?: Function}} [options.logger] 日志器。
 * @returns {{dispose: () => void, adapter: object}|null} 注册句柄；拿不到 llm 服务时为 null。
 */
export function registerGroupFrontAdapter({ ctx, baseUrl, listRoutes, logger }) {
  let llm
  try { llm = ctx?.get?.('llm') } catch { llm = undefined }
  if (llm === null || llm === undefined || typeof llm.registerAdapter !== 'function') return null
  const adapter = createGroupFrontAdapter({ baseUrl, listRoutes, logger })
  const dispose = llm.registerAdapter([GROUP_FRONT_PROVIDER], adapter)
  return { dispose, adapter }
}
