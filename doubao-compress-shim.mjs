/**
 * 豆包（Doubao / jet hub）压缩旁路 shim —— 让 caa-doubao 的对话请求也能吃到
 * billion-context（bili）的上下文压缩。
 *
 * ## 为什么需要它
 *
 * 豆包适配器的推理请求 POST 到 `/chat/completion`（**单数**），而 bili 的端点白名单是
 * `MODEL_API_SUFFIX`：`(?:^|\/)(?:v\d+\/)?(?:messages|chat\/completions|completions|responses|conversations)\/?$`
 * 与 Gemini 的 `models/<name>:<method>`。`/chat/completion` 不在里面 ⇒ bili 记一行
 * `request sent DIRECT (uncompressed) … is not a recognized model endpoint` 后原样直发，
 * 一次也不压缩。
 *
 * 而 bili 一旦生效，它的 dsh.bundle.patch.yml 会把宿主 compaction-basic 的 auto 置 false、
 * command-compact 置 disabled: true ⇒ 这条链路**完全没有压缩器**。历史只涨不降，超长提示
 * 撞上游参数校验，用户在界面上看到：
 *
 *     豆包：上游错误 710020202
 *
 * ## 为什么必须从 messages 层接
 *
 * `buildDoubaoChatBody()` 用 `parts.join('\n')` 把整段历史拍平成**一条** content_block
 * （block_type 10000 的 text_block.text），角色边界被抹掉。bili 的折叠作用于 `messages[]`，
 * 面对「一条超长的 user 消息」既压不动、也判不出边界 ⇒ 必须先把拍平的那段还原成
 * OpenAI messages 再送进 bili，回来后再拍平回豆包的单块正文。
 *
 * ## 做法：把协议差异挪到压缩的两端
 *
 *   1. 给活着的豆包 adapter 包一层实例属性 `fetchImpl`（唯一不需要拿到内部类的接缝：
 *      adapter 的对话腿就是 `(this.options.fetchImpl ?? fetch)(url, init)`）；
 *   2. 接管时把豆包 body 的拍平正文解析回 messages，折成 OpenAI body，请求本机 shim 的
 *      `/doubao/<rid>/chat/completions` —— 路径以 `/chat/completions` 结尾、又是会话内发起的
 *      POST，宿主里的 bili-native fetch 链会把它改写进 bili 代理并压缩（bili 没生效时这条
 *      请求直达本机 shim：功能不降级，只是没有压缩）；
 *   3. 本机 shim 收到**压缩后**的 OpenAI body，以**原始豆包 body 为底**还原（只覆盖
 *      `text_block.text`），再用**原始请求头**直发 `https://www.doubao.com/chat/completion`；
 *   4. 上游豆包 SSE 在 shim 里转成 OpenAI SSE 写回 —— bili 的返回腿只透传 OpenAI `data:` 帧，
 *      豆包的 `event:` 行会被整段丢弃（实测与 trae shim 同一结论）；
 *   5. 包装器拿到响应后再**本地**把 OpenAI SSE 重建为豆包 SSE 交回 adapter，所以 adapter
 *      看到的永远是自己认识的那套帧。
 *
 * ## 不变量
 *
 *  · **任何一步失败都退回原始行为**：解析失败、体不是字符串、shim 没起来、上游非 SSE ——
 *    一律把原始 fetchImpl 的响应原样交给 adapter，绝不让豆包因为本 shim 挂掉。
 *  · **绝不伪造上游错误码**：上游给的非 SSE / 非 2xx 原样穿回；只有压缩腿自己失败时
 *    才产出 `code: -1` 的诊断帧，文案明确写明「由豆包压缩 shim 诊断」。
 *  · adapter 用 `response.text()` 整段读完后才解析帧，所以返回腿**不需要真的流式**：
 *    聚合完一次性写出即可（省掉所有 chunk 超时问题）。
 */

import { randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
// 剥插件前缀（caa-doubao / ofm-doubao → doubao）：前缀表的唯一实现在 provider-prefix.mjs。
import { bareProvider } from './provider-prefix.mjs'

/** 本 shim 接管的渠道（裸 id）。与 host.mjs 的 DOUBAO_SHIM_PROVIDERS 同源，两处要一起改。 */
export const DOUBAO_SHIM_PROVIDERS = new Set(['doubao'])

/** 豆包对话端点路径（单数）。只有命中它的 POST 才接管，拉目录/查余额一律透传。 */
const DOUBAO_CHAT_PATH = '/chat/completion'

/**
 * 判断 fetch 的 URL 是不是豆包对话端点。
 *
 * 必须按 **pathname** 比较，不能用 `url.endsWith(DOUBAO_CHAT_PATH)`：适配器拼的是
 * `DOUBAO_WEB_BASE_URL + DOUBAO_CHAT_PATH + '?' + doubaoQuery(...)`
 * （doubao-adapter.js:687），线上 URL 恒带查询串。用 endsWith 判断时恒为假 ⇒ 接管静默失效
 * ⇒ 请求零压缩直奔上游 ⇒ 超长提示触发 710020202，小会话则走到 120 秒首字超时再重试。
 *
 * @param {string} url fetch 的 URL（可能带查询串与 hash）
 * @returns {boolean} 是否为豆包对话端点
 */
export function isDoubaoChatUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return false
  const cut = url.search(/[?#]/)
  const path = cut === -1 ? url : url.slice(0, cut)
  return path.endsWith(DOUBAO_CHAT_PATH)
}

/** 在途请求表：rid 只在「发出 → bili 压缩 → 回来」这一段里有效。 */
const PENDING_TTL_MS = 120000
const PENDING_MAX = 256

/** 进程级状态槽。热替换只换 impl，不叠加监听端口，也不丢已装的包装。 */
const STATE_KEY = '__mfDoubaoCompressShim'

/** 对账间隔：adapter 可能被它自己的 fiber 重启换掉，包装要跟着注册表走。 */
const REBIND_INTERVAL_MS = 10000

/** 停服宽限：先停止监听，既有连接自然收尾；超时再强拆，避免端口长期被占。 */
const STOP_GRACE_MS = 2000

/**
 * 拍平正文里每条历史的前缀（与 buildDoubaoChatBody 的拼装格式逐字对应）。
 *
 * 解析侧只认这两个前缀，别处（例如工具输出正文）自带同样开头的行会被误判成消息边界 ——
 * 这是「用拍平正文反推 messages」的固有限制，探测不到时整体放弃接管（见 prepare）。
 */
const USER_PREFIX = ' user: '
const ASSISTANT_PREFIX = ' assistant: '


/** bili 自己的失败在诊断帧里用的码：负数，明确不是上游业务码。 */
const SHIM_DIAG_CODE = -1

/**
 * 正文超过这个字节数时，才去探「压缩腿是否在流里报错」。
 *
 * bili 的前置压缩在正文小时不会失败；豆包会话的历史动辄十几 MB，那种体积几乎必然触发。
 */
const COMPRESSION_REFUSAL_PROBE_BYTES = 1n * 1024n * 1024n

/** 单次读流的等待上限。探针只在前几百字节内做判断，超出一律按「不是拒收」放行。 */
const STREAM_REFUSAL_PROBE_MS = 2000

/**
 * 是否是这个 shim 该接管的 provider。
 *
 * @param {string} id 注册表 id（可能带门面前缀）
 * @returns {boolean} 属于本 shim 接管的渠道则为 true
 */
export function isDoubaoShimProvider(id) {
  return DOUBAO_SHIM_PROVIDERS.has(bareProvider(id))
}

/**
 * 判断一个值是不是普通对象（不是数组、不是 null）。
 *
 * @param {unknown} value 任意值
 * @returns {boolean} 是普通对象则为 true
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把一次异常压成一行可读文本（异常原文可能很长，或根本不是 Error）。
 *
 * @param {unknown} error 任意异常
 * @returns {string} 一行描述
 */
function describeError(error) {
  if (error === null || error === undefined) return '未知错误'
  const message = isPlainObject(error) || error instanceof Error ? error.message : undefined
  return typeof message === 'string' && message.length > 0 ? message : String(error)
}

/* ==================== 一层：豆包正文 ⇄ OpenAI messages ==================== */

/**
 * 把 adapter 拍平的那段正文解析回 messages。
 *
 * buildDoubaoChatBody 的拼装格式是固定的：
 *
 *     [system 正文（仅全量轮）]
 *     ' user: '      + 第 1 条 user 正文
 *     ' assistant: ' + 第 1 条 assistant 正文
 *     …
 * 各段用 '\n' 连接、最后整体 trim。所以按行扫描、只在行首认前缀即可还原；第一个前缀
 * 之前的内容就是 system。
 *
 * @param {string} prompt 拍平正文
 * @returns {{system: string, messages: Array<{role: string, content: string}>}}
 *   system 为空串表示没有系统提示；messages 保证非空（否则调用方不应接管）
 */
export function parseDoubaoPrompt(prompt) {
  const text = typeof prompt === 'string' ? prompt : ''
  const lines = text.split('\n')
  const messages = []
  const preamble = []
  let current = null
  for (const [index, line] of lines.entries()) {
    // 首行还要认不带前导空格的形态：adapter 的拍平结果是 parts.join('\n').trim()，
    // 没有 system 时第一条消息正好排在行首，它的前导空格被 trim 掉了。
    const isUser = line.startsWith(USER_PREFIX) || (index === 0 && line.startsWith(USER_PREFIX.trimStart()))
    const isAssistant = !isUser && (line.startsWith(ASSISTANT_PREFIX) || (index === 0 && line.startsWith(ASSISTANT_PREFIX.trimStart())))
    if (isUser || isAssistant) {
      if (current !== null) messages.push({ role: current.role, content: current.parts.join('\n') })
      const prefix = isUser ? USER_PREFIX : ASSISTANT_PREFIX
      const cut = line.startsWith(prefix) ? prefix.length : prefix.trimStart().length
      current = { role: isUser ? 'user' : 'assistant', parts: [line.slice(cut)] }
      continue
    }
    if (current === null) preamble.push(line)
    else current.parts.push(line)
  }
  if (current !== null) messages.push({ role: current.role, content: current.parts.join('\n') })
  const system = messages.length === 0 ? '' : preamble.join('\n')
  return { system, messages }
}

/**
 * messages → adapter 拍平格式（{@link parseDoubaoPrompt} 的逆）。
 *
 * 与 buildDoubaoChatBody 逐字一致：system 不带前缀打头，其余每条带 ' user: ' / ' assistant: '，
 * 用 '\n' 连接后 trim。压缩后的历史必须用**同一格式**回填，否则上游看到的是另一段对话。
 *
 * @param {string} system 系统提示（可为空串）
 * @param {Array<{role: string, content: unknown}>} messages OpenAI messages（已压缩）
 * @returns {string} 拍平正文
 */
export function flattenToDoubaoPrompt(system, messages) {
  const parts = []
  if (typeof system === 'string' && system.length > 0) parts.push(system)
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isPlainObject(message)) continue
    const role = typeof message.role === 'string' ? message.role : ''
    if (role === 'system' || role === 'developer') {
      // 压缩腿可能把系统提示挪进 messages：它属于「打头的无前缀段」，不是一轮对话。
      const text = contentTextOf(message.content)
      if (text.length > 0) parts.push(text)
      continue
    }
    const text = contentTextOf(message.content)
    if (text.length === 0) continue
    parts.push((role === 'assistant' ? ASSISTANT_PREFIX : USER_PREFIX) + text)
  }
  return parts.join('\n').trim()
}

/**
 * 取一条消息的纯文本（字符串 / parts 数组 / 其它一律空串）。
 *
 * @param {unknown} content OpenAI 的 content
 * @returns {string} 拼接后的文本
 */
function contentTextOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out = []
  for (const part of content) {
    if (typeof part === 'string') { out.push(part); continue }
    if (!isPlainObject(part)) continue
    if (typeof part.text === 'string') out.push(part.text)
    else if (typeof part.content === 'string') out.push(part.content)
  }
  return out.join('')
}

/**
 * 豆包对话 body → 交给 bili 的 OpenAI body。
 *
 * 只做协议层折叠：把拍平正文还原成 messages、补上 model/stream。**不改语义**，
 * 也不猜工具（豆包适配器本来就不发 tools）。任何一处形状不认识就整体放弃接管：
 * 半折叠的请求交给 bili 只会让它按 OpenAI 语义误判。
 *
 * @param {object} doubaoBody adapter 发出的豆包 body（已 JSON.parse）
 * @returns {{ok: true, body: object, system: string}|{ok: false, reason: string}}
 */
export function doubaoBodyToOpenAi(doubaoBody) {
  if (!isPlainObject(doubaoBody)) return { ok: false, reason: 'body 不是对象' }
  const blocks = Array.isArray(doubaoBody.messages) ? doubaoBody.messages[0] : undefined
  if (!isPlainObject(blocks)) return { ok: false, reason: 'body.messages[0] 不是对象' }
  const contentBlocks = Array.isArray(blocks.content_block) ? blocks.content_block : []
  const textBlock = contentBlocks.find((block) => isPlainObject(block) && block.block_type === 10000)
  if (!isPlainObject(textBlock) || !isPlainObject(textBlock.content) || !isPlainObject(textBlock.content.text_block)) {
    return { ok: false, reason: '找不到 block_type 10000 的正文块' }
  }
  const prompt = textBlock.content.text_block.text
  if (typeof prompt !== 'string' || prompt.length === 0) return { ok: false, reason: '正文块不是非空字符串' }
  const parsed = parseDoubaoPrompt(prompt)
  if (parsed.messages.length === 0) return { ok: false, reason: '拍平正文反推不出任何消息' }
  const messages = []
  if (parsed.system.length > 0) messages.push({ role: 'system', content: parsed.system })
  for (const message of parsed.messages) messages.push({ role: message.role, content: message.content })
  const model = modelKeyOf(doubaoBody)
  if (model.length === 0) return { ok: false, reason: 'body 里没有 model_item_key' }
  return { ok: true, system: parsed.system, body: { model, stream: true, messages } }
}

/**
 * 从豆包 body 里取模型 id（bili 的返回腿要靠它拼 chat.completion.chunk）。
 *
 * @param {object} doubaoBody 豆包 body
 * @returns {string} model_item_key；取不到时为空串
 */
function modelKeyOf(doubaoBody) {
  const option = isPlainObject(doubaoBody.option) ? doubaoBody.option : {}
  const config = isPlainObject(option.model_config) ? option.model_config : {}
  if (typeof config.model_item_key === 'string' && config.model_item_key.length > 0) return config.model_item_key
  const init = isPlainObject(option.conversation_init_ext) ? option.conversation_init_ext : {}
  if (typeof init.model_item_key === 'string' && init.model_item_key.length > 0) return init.model_item_key
  const aggregate = isPlainObject(option.aggregate_params) ? option.aggregate_params : {}
  return typeof aggregate.model_item_key === 'string' ? aggregate.model_item_key : ''
}

/**
 * 把压缩后的 OpenAI body 回填进**原始豆包 body**。
 *
 * 以原始 body 为底（client_meta / option / ext 全部原样保留 —— 它们决定 session、模型档位、
 * 深度思考开关，bili 作为 OpenAI 客户端无从知道该怎么传），只覆盖正文块的文本。
 *
 * @param {object} baseBody 原始豆包 body
 * @param {object} openAiBody 压缩后回来的 OpenAI body
 * @returns {object} 可直接发往豆包上游的 body
 */
export function openAiToDoubaoBody(baseBody, openAiBody) {
  const base = isPlainObject(baseBody) ? structuredCloneSafe(baseBody) : {}
  const source = isPlainObject(openAiBody) ? openAiBody : {}
  const messages = Array.isArray(source.messages) ? source.messages : []
  // 系统提示交给 flatten 自己认（它把 system/developer 条目当作打头的无前缀段）：
  // 传进去再让它遍历一遍，同一段文字会被写两次。
  const prompt = flattenToDoubaoPrompt('', messages)
  const holder = Array.isArray(base.messages) ? base.messages[0] : undefined
  const blocks = isPlainObject(holder) && Array.isArray(holder.content_block) ? holder.content_block : []
  for (const block of blocks) {
    if (!isPlainObject(block) || block.block_type !== 10000) continue
    if (!isPlainObject(block.content)) block.content = {}
    if (!isPlainObject(block.content.text_block)) block.content.text_block = { text: '', icon_url: '', icon_url_dark: '', summary: '' }
    block.content.text_block.text = prompt
  }
  return base
}

/* ==================== 二层：豆包 SSE 的解析与折叠 ==================== */

/**
 * 逐帧解析豆包 SSE（与 adapter 的 parseDoubaoFrames 同一语义）。
 *
 * `data:` 可能是多行 JSON，按「一个事件块内所有 data: 行拼起来」处理，与浏览器
 * EventSource 一致；`id:` 行不携带正文，忽略。
 *
 * @param {string} raw 上游返回的完整 SSE 文本
 * @returns {Array<{event: string, data: string}>} 帧列表
 */
export function parseDoubaoFrames(raw) {
  const out = []
  let event = ''
  let dataLines = []
  const flush = () => {
    if (event.length === 0 && dataLines.length === 0) return
    out.push({ event, data: dataLines.join('\n') })
    event = ''
    dataLines = []
  }
  for (const rawLine of String(raw ?? '').split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line === '') { flush(); continue }
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  flush()
  return out
}

/**
 * 从一帧里抽业务错误码（流内错误也在 HTTP 200 的响应体里）。
 *
 * 与 adapter 的 doubaoStreamErrorOf 同语义：`code` 与 `error_code` 都要认 —— 只认前者
 * 会把 718013001 这类帧当成正常帧吞掉。
 *
 * @param {string} data 一帧的 data 正文
 * @returns {{code: number, message: string}|undefined} 非 0 业务码；不是错误帧时为 undefined
 */
export function doubaoStreamErrorOf(data) {
  let parsed
  try { parsed = JSON.parse(data) } catch { return undefined }
  if (!isPlainObject(parsed)) return undefined
  const code = typeof parsed.code === 'number' ? parsed.code
    : typeof parsed.error_code === 'number' ? parsed.error_code : 0
  if (code === 0) return undefined
  const message = typeof parsed.message === 'string' ? parsed.message
    : typeof parsed.msg === 'string' ? parsed.msg
      : typeof parsed.error_msg === 'string' ? parsed.error_msg : ''
  return { code, message: message.length > 0 ? message : 'code ' + code }
}

/**
 * 从 `SSE_ACK` 帧里取 `ack_client_meta.conversation_id`。
 *
 * @param {string} data 一帧的 data 正文
 * @returns {string|undefined} 会话 id；形状不符时 undefined
 */
export function doubaoAckConversationIdOf(data) {
  let parsed
  try { parsed = JSON.parse(data) } catch { return undefined }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.ack_client_meta)) return undefined
  const id = parsed.ack_client_meta.conversation_id
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : undefined
}

/**
 * 收集一帧里的 text_block 块（block_type 10000）。
 *
 * @param {unknown} value 任意 JSON 值
 * @param {object[]} [out] 收集目标
 * @returns {object[]} 收集到的块
 */
function doubaoTextBlocks(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) doubaoTextBlocks(item, out)
    return out
  }
  if (!isPlainObject(value)) return out
  if (value.block_type === 10000) { out.push(value); return out }
  for (const child of Object.values(value)) doubaoTextBlocks(child, out)
  return out
}

/**
 * 块 id（`0` / 空串视为「没有 id」）。
 *
 * @param {unknown} value 块上的 block_id
 * @returns {string|undefined} 有效 id
 */
function doubaoBlockId(value) {
  if ((typeof value === 'string' || typeof value === 'number') && String(value) !== '' && String(value) !== '0') return String(value)
  return undefined
}

/**
 * 把整段豆包 SSE 折叠成「助手正文 + 上游错误 + 会话 id」。
 *
 * ## 为什么需要它
 *
 * 交给 bili 的返回腿必须是 OpenAI 形状（bili 只透传 OpenAI `data:` 帧），所以本 shim
 * 至少要知道「这轮说了什么」。**但 adapter 最终看到的不是这份折叠结果** —— portal 会
 * 从 `/doubao-leg/<rid>` 取回上游**原文**交回 adapter，因此 ACK、错误帧、chunk 语义
 * 全部零损耗。这里折叠只服务于 bili 那一腿与诊断。
 *
 * ## 去重规则
 *
 * 与 adapter 的 DoubaoTextTracker 同判据：有 id 的块按「新值是旧值的延续」取增量，
 * 快照帧里的重发不算新正文；匿名块不去重（adapter 侧同样登记为已知限制）。
 *
 * @param {string} raw 上游 SSE 原文
 * @returns {{text: string, error: object|undefined, conversationId: string|undefined}} 折叠结果
 */
export function foldDoubaoStream(raw) {
  const state = createFoldState()
  for (const frame of parseDoubaoFrames(raw)) consumeDoubaoFrame(state, frame)
  return { text: state.text, error: state.error, conversationId: state.conversationId }
}

/**
 * 一份折叠进度：已累计的助手正文、块快照（去重用）与上游错误。
 *
 * 整段折叠与流式折叠必须**逐帧同判据**，否则「回给 bili 的那份」与「取原文给 adapter
 * 的那份」会给出不同正文，诊断里的字符数也就对不上了。
 *
 * @returns {{seen: Map<string, string>, text: string, error: object|undefined, conversationId: string|undefined}}
 *   空状态
 */
function createFoldState() {
  return { seen: new Map(), text: '', error: undefined, conversationId: undefined }
}

/**
 * 吃掉一帧，把它的正文增量追加进 state.text。
 *
 * @param {object} state 折叠状态（原地修改）
 * @param {{event: string, data: string}} frame 一帧
 */
function consumeDoubaoFrame(state, frame) {
  if (frame.event === 'SSE_ACK') {
    const ack = doubaoAckConversationIdOf(frame.data)
    if (ack !== undefined) state.conversationId = ack
    return
  }
  const streamError = doubaoStreamErrorOf(frame.data)
  if (streamError !== undefined) { state.error = streamError; return }
  let payload
  try { payload = JSON.parse(frame.data) } catch { return }
  if (!isPlainObject(payload)) return
  const appendBlocks = (blocks, snapshot) => {
    for (const block of blocks) {
      const id = doubaoBlockId(block.block_id)
      const content = block.content
      const value = isPlainObject(content) && isPlainObject(content.text_block) ? content.text_block.text : undefined
      if (typeof value !== 'string' || value.length === 0) continue
      let delta = value
      if (id !== undefined) {
        const previous = state.seen.get(id) ?? ''
        if (value.startsWith(previous)) delta = value.slice(previous.length)
        else if (snapshot || previous.startsWith(value)) delta = ''
        state.seen.set(id, value)
      }
      if (delta.length > 0) state.text += delta
    }
  }
  if (frame.event === 'STREAM_MSG_NOTIFY' || frame.event === 'FULL_MSG_NOTIFY') {
    const holder = isPlainObject(payload.message) ? payload.message : payload
    appendBlocks(doubaoTextBlocks(holder.content ?? payload.content), true)
    return
  }
  if (frame.event === 'STREAM_CHUNK') {
    const operations = Array.isArray(payload.patch_op) ? payload.patch_op : []
    for (const operation of operations) {
      if (!isPlainObject(operation) || String(operation.patch_object) === '111') continue
      appendBlocks(doubaoTextBlocks(operation.patch_value), false)
    }
    return
  }
  if (frame.event === 'CHUNK_DELTA' && typeof payload.text === 'string') state.text += payload.text
}

/**
 * 找下一个 SSE 帧边界（LF-LF 或 CRLF-CRLF），返回最早的那个。
 *
 * @param {string} buffer 尚未切分的缓冲
 * @returns {{index: number, length: number}|null} 边界；缓冲里还没有完整帧时为 null
 */
function nextFrameBoundary(buffer) {
  const lf = buffer.indexOf('\n\n')
  const crlf = buffer.indexOf('\r\n\r\n')
  if (lf === -1 && crlf === -1) return null
  if (crlf === -1) return { index: lf, length: 2 }
  if (lf === -1) return { index: crlf, length: 4 }
  return crlf <= lf ? { index: crlf, length: 4 } : { index: lf, length: 2 }
}

/**
 * 增量折叠器：上游每来一段就吐一段 OpenAI SSE。
 *
 * ## 为什么必须流式
 *
 * 攒完整段上游再回包，等于让 bili 与 adapter 在**整整一轮生成**里收不到任何字节：bili 的
 * first-byte 看门狗与 adapter 的首字超时都会掐掉这条请求，本 shim 只能记一次「上游读流
 * 失败：aborted」再回退直发。实测（2026-11-29）一次 180 秒零字节、三个请求全部回退。
 * trae / qoder 两个 shim 都是**先 writeHead 再逐帧转发**。
 *
 * @param {string} model 模型 id（OpenAI chunk 里要带）
 * @returns {{state: object, push: (chunk: string) => string, flush: () => string}} 折叠器
 */
export function createDoubaoStreamFolder(model) {
  const state = createFoldState()
  const name = typeof model === 'string' && model.length > 0 ? model : 'doubao'
  const id = 'doubao-shim-' + Date.now().toString(36)
  let buffer = ''
  const frameOf = (delta) => 'data: ' + JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    model: name,
    choices: [{ index: 0, delta: { role: 'assistant', content: delta }, finish_reason: null }],
  }) + '\n\n'
  const tailFrame = { id, object: 'chat.completion.chunk', model: name, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
  return {
    state,
    /**
     * 吃一段上游原文，返回这一段的 OpenAI 帧（可能为空串）。
     *
     * @param {string} chunk 上游原文片段
     * @returns {string} OpenAI SSE 片段
     */
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : ''
      let out = ''
      for (;;) {
        const boundary = nextFrameBoundary(buffer)
        if (boundary === null) break
        const block = buffer.slice(0, boundary.index)
        buffer = buffer.slice(boundary.index + boundary.length)
        const before = state.text.length
        for (const frame of parseDoubaoFrames(block)) consumeDoubaoFrame(state, frame)
        const delta = state.text.slice(before)
        if (delta.length > 0) out += frameOf(delta)
      }
      return out
    },
    /**
     * 收尾：残留半帧过一遍，再补终止帧。
     *
     * bili 缺 `finish_reason` 与 `[DONE]` 会判 `upstream stream truncated` 并替换成它自己
     * 的错误，所以无论上游给没给终止帧，这里都要补齐。
     *
     * @returns {string} 收尾的 OpenAI SSE 片段
     */
    flush() {
      let out = ''
      if (buffer.trim().length > 0) {
        const before = state.text.length
        for (const frame of parseDoubaoFrames(buffer)) consumeDoubaoFrame(state, frame)
        const delta = state.text.slice(before)
        if (delta.length > 0) out += frameOf(delta)
        buffer = ''
      }
      if (state.error !== undefined) {
        out += 'data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', model: name, choices: [], error: { code: state.error.code, message: state.error.message } }) + '\n\n'
      } else {
        out += 'data: ' + JSON.stringify(tailFrame) + '\n\n'
      }
      return out + 'data: [DONE]\n\n'
    },
  }
}

/**
 * 把一整段折叠结果写成一腿 OpenAI SSE。
 *
 * 保留给「手上已经是一整段」的调用方（自检、诊断脚本）；线上转发路径用
 * {@link createDoubaoStreamFolder} 逐帧吐，攒完整段会让 first-byte 看门狗先超时。
 *
 * @param {{text: string, error: object|undefined}} folded 折叠结果
 * @param {string} model 模型 id（chunk 里要带）
 * @returns {string} OpenAI SSE 文本
 */
export function foldedToOpenAiSse(folded, model) {
  const id = 'doubao-shim-' + Date.now().toString(36)
  const name = typeof model === 'string' && model.length > 0 ? model : 'doubao'
  if (folded.error !== undefined) {
    return 'data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', model: name, choices: [], error: { code: folded.error.code, message: folded.error.message } }) + '\n\ndata: [DONE]\n\n'
  }
  const head = { id, object: 'chat.completion.chunk', model: name, choices: [{ index: 0, delta: { role: 'assistant', content: folded.text }, finish_reason: null }] }
  const tail = { id, object: 'chat.completion.chunk', model: name, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
  return 'data: ' + JSON.stringify(head) + '\n\ndata: ' + JSON.stringify(tail) + '\n\ndata: [DONE]\n\n'
}

/* ==================== 三层：请求头与拒收判定 ==================== */

/**
 * 把 Headers / 数组 / 普通对象三种形态摊平成小写键的对象。
 *
 * @param {unknown} source 头源
 * @returns {Record<string, string>} 小写键的头对象
 */
function headersToRecord(source) {
  const out = {}
  if (source === null || source === undefined) return out
  try {
    if (typeof source.forEach === 'function' && !Array.isArray(source)) {
      source.forEach((value, key) => { out[String(key).toLowerCase()] = String(value) })
      return out
    }
    if (Array.isArray(source)) {
      for (const pair of source) {
        if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0]).toLowerCase()] = String(pair[1])
      }
      return out
    }
    for (const key of Object.keys(source)) out[String(key).toLowerCase()] = String(source[key])
  } catch { /* 头取不出来时按空处理，转发时只补 content-type */ }
  return out
}

/**
 * 上游请求头：继承全部原头，去掉「按旧 body 算」的那些，再按新 body 重算长度。
 *
 * 豆包的 Cookie / UA / Referer 与风控字段全在原头里，重算要么漏字段、要么拿到过期值。
 *
 * @param {unknown} source pending 里留存的原始头
 * @param {number} bodyLength 新 body 的字节数
 * @returns {Record<string, string>} 可直接交给 node:http/https 的头对象
 */
function headersForUpstream(source, bodyLength) {
  const record = headersToRecord(source)
  const out = {}
  for (const key of Object.keys(record)) {
    if (key === 'content-length' || key === 'content-encoding' || key === 'transfer-encoding') continue
    if (key === 'host' || key === 'connection' || key === 'accept-encoding' || key === 'expect' || key === 'te') continue
    out[key] = record[key]
  }
  if (out['content-type'] === undefined) out['content-type'] = 'application/json'
  out['content-length'] = String(bodyLength)
  return out
}

/**
 * 客户端响应头：去掉长度/编码/连接类，正文边界由本 shim 自己写。
 *
 * @param {Record<string, unknown>} raw 上游 response.headers
 * @returns {Record<string, string>} 头对象
 */
function headersForClient(raw) {
  const out = {}
  if (raw === null || raw === undefined) return out
  for (const key of Object.keys(raw)) {
    const lower = key.toLowerCase()
    if (lower === 'content-length' || lower === 'content-encoding' || lower === 'transfer-encoding') continue
    if (lower === 'connection' || lower === 'keep-alive') continue
    out[lower] = String(raw[key])
  }
  return out
}

/**
 * 判断回环响应是不是「压缩腿自己拒收」，而不是上游的错误。
 *
 * bili 在正文过大或压缩前置检查不过时不把请求发出去：回 413 / 422，并带
 * `x-bili-gate` 或 `code`（`preflight_compress_failed` / `request_too_large` /
 * `egress_window_fuse` / `bili_gate_*`）。**只有这些**可以安全回退直发 —— 请求没到上游，
 * 重发不会重复计费。上游自己的 4xx/5xx 不带这些标记，必须原样交给 adapter。
 *
 * @param {Response} response 回环请求拿到的 Response
 * @returns {Promise<{refused: boolean, reason: string}>} 判决
 */
async function classifyCompressionRefusal(response) {
  if (!isPlainObject(response)) return { refused: false, reason: '' }
  const status = typeof response.status === 'number' ? response.status : 0
  const gate = String(response.headers?.get?.('x-bili-gate') ?? '')
  if (gate.length > 0 && status >= 400) return { refused: true, reason: 'x-bili-gate=' + gate + ' HTTP ' + status }
  if (status !== 413 && status !== 422) return { refused: false, reason: '' }
  let text = ''
  try { text = await response.clone().text() } catch { text = '' }
  if (/preflight_compress_failed|request_too_large|egress_window_fuse|bili_gate_|ingest_too_large|compress/i.test(text)) {
    return { refused: true, reason: 'HTTP ' + status + ' ' + text.slice(0, 200) }
  }
  return { refused: false, reason: '' }
}

/**
 * 深拷贝（结构化克隆不可用时退回 JSON 往返）。
 *
 * body 一定是 JSON 序列化得来的，所以 JSON 往返语义等价；两种路径都保留只是为了
 * 不依赖运行时的克隆实现细节。
 *
 * @param {object} value 纯 JSON 值
 * @returns {object} 副本
 */
function structuredCloneSafe(value) {
  try {
    if (typeof globalThis.structuredClone === 'function') return globalThis.structuredClone(value)
  } catch { /* 含不可克隆值时退回 JSON */ }
  try { return JSON.parse(JSON.stringify(value)) } catch { return value }
}

/* ==================== 四层：本机服务（压缩腿的两端） ==================== */

/** 上游读取上限：与 adapter 的对话超时同量级，避免本 shim 比 adapter 更早放弃。 */
const UPSTREAM_TIMEOUT_MS = 180000

/** 回程取原文时，等 handle 落盘的最长时间（bili 先回包、handle 后完成的竞态窗口）。 */
const LEG_WAIT_MS = 5000

/**
 * 构造本机 shim 的实现（热替换只换这一份，端口与已装包装不动）。
 *
 * @param {{port: number, stats: object, pending: Map<string, object>|null}} context 运行上下文
 * @returns {{origin: string, prepare: Function, handle: Function, rebuildReturnLeg: Function, pending: Map<string, object>, stats: object}}
 *   实现对象
 */
function createImpl(context) {
  const origin = 'http://127.0.0.1:' + context.port
  const stats = context.stats
  const pending = context.pending instanceof Map ? context.pending : new Map()

  /** 清掉过期与超量的条目；每次登记后跑一次，正常路径下只是空转。 */
  const sweep = () => {
    const now = Date.now()
    for (const rid of pending.keys()) {
      const entry = pending.get(rid)
      if (entry !== undefined && now - entry.at > PENDING_TTL_MS) pending.delete(rid)
    }
    while (pending.size > PENDING_MAX) {
      const oldest = pending.keys().next()
      if (oldest.done === true) break
      pending.delete(oldest.value)
    }
  }

  /**
   * 包装器：把一次豆包调用换成「指向本机 shim 的明文 OpenAI 调用」。
   *
   * 返回 undefined 表示**不接管**，调用方应当原样交给原始 fetchImpl。这里刻意只返回
   * 「没有接管的理由」，把「调用原实现」留给调用方，避免两条路都发一次请求。
   *
   * @param {object} self adapter 实例
   * @param {string} url 原始上游 URL
   * @param {unknown} init 原始 fetch init
   * @param {Function} original 被替换前的 fetchImpl
   * @returns {Promise<{response: Response, rid: string}|undefined>} 有值表示已接管（回程要靠 rid
   *   取上游原文）；undefined 表示透传
   */
  const prepare = async (self, url, init, original) => {
    if (!isPlainObject(init) || typeof init.body !== 'string') return undefined
    let doubaoBody = null
    try { doubaoBody = JSON.parse(init.body) } catch { return undefined }
    const folded = doubaoBodyToOpenAi(doubaoBody)
    if (!folded.ok) {
      stats.fallback += 1
      stats.lastError = '豆包请求不能折成 OpenAI：' + folded.reason
      return undefined
    }
    let rid = null
    let loopUrl = ''
    let loopInit = null
    try {
      rid = randomUUID()
      const messages = folded.body.messages
      pending.set(rid, {
        at: Date.now(),
        url,
        headers: init.headers,
        used: 0,
        doubaoBody,
        model: folded.body.model,
        sentCount: messages.length,
        sentChars: JSON.stringify(messages).length,
        sentContent: contentCharsOf(messages),
        leg: null,
        legWaiters: [],
        // 只留指纹（长度 + 片段）：诊断环要能回答「哪一条被折成了什么」，
        // 又不能把整段上下文再存一份（大请求会把进程内存翻倍）。
        sentList: messages.map((message) => {
          const text = contentTextOf(isPlainObject(message) ? message.content : '')
          return { role: isPlainObject(message) ? String(message.role ?? '') : '', len: text.length, peek: text.slice(0, 60) }
        }),
      })
      sweep()
      stats.intercepted += 1
      stats.lastAt = Date.now()
      loopUrl = origin + '/doubao/' + rid + '/chat/completions'
      loopInit = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(folded.body),
        // 调用方信号原样透传：用户在界面点「停止」时这条回环请求要一起断。
        ...(init.signal === undefined || init.signal === null ? {} : { signal: init.signal }),
      }
    } catch (err) {
      if (rid !== null) pending.delete(rid)
      stats.fallback += 1
      stats.lastError = '接管失败：' + describeError(err)
      return undefined
    }
    try {
      const response = await original.call(self, loopUrl, loopInit)
      // 拿到了响应头，但它是**压缩腿自己**的失败（不是上游的失败）：请求没有到达上游，
      // 所以回退直发是安全的，也是唯一不让豆包变砖的选择。
      const refusal = await classifyCompressionRefusal(response)
      if (refusal.refused) {
        pending.delete(rid)
        stats.fallback += 1
        stats.lastError = '压缩腿拒收（已回退直发）：' + refusal.reason
        return undefined
      }
      return { response, rid }
    } catch (err) {
      // 回环请求失败（还没拿到任何响应头）：这条回环**没有**出去过，清掉 pending 并让
      // 调用方回退到原始直发是安全的。
      pending.delete(rid)
      stats.fallback += 1
      stats.lastError = '回环请求失败（已回退直发）：' + describeError(err)
      return undefined
    }
  }

  /**
   * 返回腿：把 bili 回的那一腿丢掉，改用上游**原文**交回 adapter。
   *
   * ## 为什么不用 bili 回来的帧
   *
   * bili 的返回腿按 OpenAI 协议解析并重写上游响应，豆包的 `event:` 行会被整段丢弃。
   * 而 adapter 需要的恰恰是豆包专有帧（`SSE_ACK` 的 conversation_id、`STREAM_CHUNK` 的
   * patch_op、以及上游自己的业务错误帧）。在这里把 OpenAI 帧**猜**回豆包帧是不可靠的：
   * 上游的业务错误码、块 id、思考块归属都在往返里丢失。
   *
   * ⇒ 本 shim 在 handle 里把上游**逐字节原文**另存一份（`/doubao-leg/<rid>`），包装器直接
   * 取回它交给 adapter。压缩只作用于**上行**，下行零损耗。
   *
   * @param {Response} response 代理返回的 Response
   * @param {string} rid 本次请求的回环 id
   * @returns {Promise<Response>} 上游原文；取不到时是入参本身
   */
  const rebuildReturnLeg = async (response, rid) => {
    if (typeof rid !== 'string' || rid.length === 0) return response
    // 先把 bili 那一腿读完并丢弃：不消费会让这条连接挂到 GC。
    try { await response.arrayBuffer() } catch { /* 丢弃失败不影响回程 */ }
    const leg = await waitForLeg(rid)
    if (leg === null) {
      stats.returnLeg.missing += 1
      stats.lastError = '返回腿：上游原文缺失（rid=' + rid + '）'
      return response
    }
    stats.returnLeg.restored += 1
    const headers = new Headers()
    headers.set('content-type', typeof leg.contentType === 'string' && leg.contentType.length > 0 ? leg.contentType : 'text/event-stream')
    headers.set('cache-control', 'no-cache')
    return new Response(leg.body, { status: leg.status, statusText: leg.statusText, headers })
  }

  /**
   * 等某条 rid 的上游原文落盘。
   *
   * @param {string} rid 回环 id
   * @returns {Promise<{status: number, statusText: string, contentType: string, body: string}|null>}
   *   原文；条目不存在或等待超时则为 null
   */
  const waitForLeg = async (rid) => {
    const entry = pending.get(rid)
    if (entry === undefined) return null
    if (entry.leg !== null) return entry.leg
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, LEG_WAIT_MS)
      if (typeof timer.unref === 'function') timer.unref()
      entry.legWaiters.push(() => { clearTimeout(timer); resolve() })
    })
    const settled = pending.get(rid)
    return settled !== undefined && settled.leg !== null ? settled.leg : null
  }

  /**
   * 直发上游豆包，读完整段响应，存原文并回一腿 OpenAI SSE 给 bili。
   *
   * @param {object} entry pending 条目
   * @param {object} doubaoBody 回填后的豆包 body
   * @param {http.ServerResponse} res 回给 bili 的响应
   */
  const forward = (entry, doubaoBody, res) => {
    let target = null
    try { target = new URL(entry.url) } catch (err) {
      stats.lastError = '上游 URL 不可用：' + describeError(err)
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'doubao_shim_url', message: stats.lastError } }))
      return
    }
    let payload = ''
    try { payload = JSON.stringify(doubaoBody) } catch (err) {
      stats.lastError = '豆包 body 序列化失败：' + describeError(err)
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'doubao_shim_body', message: stats.lastError } }))
      return
    }
    const transport = target.protocol === 'https:' ? https : http
    const request = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : target.port,
      path: target.pathname + target.search,
      method: 'POST',
      headers: headersForUpstream(entry.headers, Buffer.byteLength(payload, 'utf8')),
    }, (upstream) => {
      const status = upstream.statusCode === undefined ? 502 : upstream.statusCode
      const contentType = String(upstream.headers['content-type'] ?? '')
      const statusText = upstream.statusMessage === undefined ? '' : upstream.statusMessage
      const isStream = status >= 200 && status < 300 && contentType.includes('text/event-stream')
      // 原文照旧整段留着：返回腿要把上游**逐字节原文**交给 adapter（ACK、错误帧、
      // patch_op 全在里面），压缩只作用于上行。
      const chunks = []
      if (!isStream) {
        // 非 SSE / 非 2xx 原样回给 bili：那是上游的错误体，伪造事件流会把真实错误码盖掉。
        upstream.on('data', (chunk) => chunks.push(chunk))
        upstream.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          settleLeg(entry, { status, statusText, contentType, body: raw })
          res.writeHead(status, headersForClient(upstream.headers))
          res.end(raw)
        })
        upstream.on('error', (err) => {
          stats.lastError = '上游读流失败：' + describeError(err)
          settleLeg(entry, { status: 502, statusText: 'Bad Gateway', contentType: 'application/json', body: JSON.stringify({ error: { type: 'doubao_shim_upstream', message: stats.lastError } }) })
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { type: 'doubao_shim_upstream', message: stats.lastError } }))
          } else res.destroy()
        })
        return
      }
      // ⚠️ **响应头必须立刻发**：攒完整段再回包会让 bili 的 first-byte 看门狗与 adapter
      // 的首字超时在整整一轮生成里收不到任何字节。实测（2026-11-29）那样三个请求全部
      // 零字节、180 秒后以「上游读流失败：aborted」回退直发。
      const outHeaders = headersForClient(upstream.headers)
      outHeaders['content-type'] = 'text/event-stream'
      res.writeHead(status, outHeaders)
      const folder = createDoubaoStreamFolder(entry.model)
      upstream.setEncoding('utf8')
      upstream.on('data', (chunk) => {
        chunks.push(Buffer.from(chunk, 'utf8'))
        const out = folder.push(chunk)
        if (out.length === 0) return
        if (!res.write(out)) { upstream.pause(); res.once('drain', () => upstream.resume()) }
      })
      upstream.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        settleLeg(entry, { status, statusText, contentType, body: raw })
        const folded = folder.state
        if (folded.error !== undefined) {
          stats.lastUpstreamErrorCode = folded.error.code
          stats.lastUpstreamErrorMessage = folded.error.message.slice(0, 200)
        }
        stats.returnLeg.foldedChars = folded.text.length
        res.end(folder.flush())
      })
      upstream.on('error', (err) => {
        stats.lastError = '上游读流失败：' + describeError(err)
        settleLeg(entry, { status: 502, statusText: 'Bad Gateway', contentType: 'application/json', body: JSON.stringify({ error: { type: 'doubao_shim_upstream', message: stats.lastError } }) })
        // 头已经发出去（SSE 已开始），只能收尾断开：此处补终止帧反而会伪造成功。
        res.destroy()
      })
    })
    request.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
      stats.lastError = '上游 ' + Math.round(UPSTREAM_TIMEOUT_MS / 1000) + ' 秒无完整响应'
      request.destroy(new Error('doubao shim upstream timeout'))
    })
    request.on('error', (err) => {
      stats.lastError = '上游失败：' + describeError(err)
      settleLeg(entry, { status: 502, statusText: 'Bad Gateway', contentType: 'application/json', body: JSON.stringify({ error: { type: 'doubao_shim_upstream', message: stats.lastError } }) })
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'doubao_shim_upstream', message: stats.lastError } }))
      } else res.destroy()
    })
    res.on('close', () => request.destroy())
    request.end(payload)
  }

  /** 落盘上游原文并叫醒所有等待者（幂等：先到先得）。 */
  const settleLeg = (entry, leg) => {
    if (entry.leg !== null) return
    entry.leg = leg
    const waiters = Array.isArray(entry.legWaiters) ? entry.legWaiters.splice(0) : []
    for (const wake of waiters) { try { wake() } catch { /* 唤醒失败不影响结论 */ } }
  }

  /** 接住压缩后的明文请求：回填豆包 body → 直发上游 → 存原文 + 回 OpenAI SSE。 */
  const handle = (req, res) => {
    const requestUrl = new URL(req.url === undefined ? '/' : req.url, origin)
    if (req.method !== 'POST' || !requestUrl.pathname.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"error":{"type":"doubao_shim_not_found"}}')
      return
    }
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const segments = requestUrl.pathname.split('/')
      const rid = segments.length >= 3 ? segments[segments.length - 3] : ''
      const entry = rid.length > 0 ? pending.get(rid) : undefined
      if (entry === undefined) {
        stats.fallback += 1
        stats.lastError = 'rid 不存在或已过期：' + String(rid)
        res.writeHead(410, { 'content-type': 'application/json' })
        res.end('{"error":{"type":"doubao_shim_rid_expired"}}')
        return
      }
      // 不删条目：adapter 遇到 401 刷新/换号会原样重发，rid 必须还能命中。
      entry.used += 1
      let body = null
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = null }
      if (body === null) {
        stats.fallback += 1
        stats.lastError = '压缩后的请求体不是 JSON'
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'doubao_shim_body', message: stats.lastError } }))
        return
      }
      const messages = Array.isArray(body.messages) ? body.messages : null
      const gotCount = messages === null ? 0 : messages.length
      const gotChars = messages === null ? 0 : JSON.stringify(messages).length
      const gotContent = messages === null ? 0 : contentCharsOf(messages)
      // 「压缩过」= bili 真的改写了 messages。留一份可核对的样本，否则看不出
      // 是压缩接上了，还是 bili 只是原样透传。
      const changed = messages !== null && (gotCount !== entry.sentCount || gotChars !== entry.sentChars)
      const shrank = messages !== null && gotContent < entry.sentContent
      if (changed) stats.compacted += 1
      if (shrank) stats.folded += 1
      stats.lastExchange = {
        rid,
        at: Date.now(),
        changed,
        beforeCount: entry.sentCount,
        afterCount: gotCount,
        beforeContentChars: entry.sentContent,
        afterContentChars: gotContent,
        contentShrank: shrank,
        diff: diffMessages(entry.sentList, messages),
      }
      const doubaoBody = openAiToDoubaoBody(entry.doubaoBody, body)
      stats.forwarded += 1
      stats.lastAt = Date.now()
      forward(entry, doubaoBody, res)
    })
  }

  /** 回程取原文：`GET /doubao-leg/<rid>`，路径不匹配任何模型端点，不会被 bili 接管。 */
  const serveLeg = (req, res) => {
    const requestUrl = new URL(req.url === undefined ? '/' : req.url, origin)
    const segments = requestUrl.pathname.split('/')
    const rid = segments.length >= 3 ? segments[segments.length - 2] : ''
    const entry = rid.length > 0 ? pending.get(rid) : undefined
    if (entry === undefined) {
      res.writeHead(410, { 'content-type': 'application/json' })
      res.end('{"error":{"type":"doubao_shim_rid_expired"}}')
      return
    }
    waitForLeg(rid).then((leg) => {
      if (leg === null) {
        res.writeHead(504, { 'content-type': 'application/json' })
        res.end('{"error":{"type":"doubao_shim_leg_pending"}}')
        return
      }
      const headers = { 'content-type': leg.contentType.length > 0 ? leg.contentType : 'text/event-stream', 'cache-control': 'no-cache' }
      res.writeHead(leg.status, leg.statusText.length > 0 ? leg.statusText : undefined, headers)
      res.end(leg.body)
    }).catch((err) => {
      stats.lastError = '回程取原文失败：' + describeError(err)
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"error":{"type":"doubao_shim_leg"}}')
      } else res.destroy()
    })
  }

  /** 总入口：按路径分派回环请求与回程取原文。 */
  const dispatch = (req, res) => {
    const path = req.url === undefined ? '/' : req.url.split('?')[0]
    if (path.startsWith('/doubao-leg/')) { serveLeg(req, res); return }
    handle(req, res)
  }

  return { origin, prepare, handle: dispatch, rebuildReturnLeg, pending, stats, waitForLeg }
}

/* ==================== 五层：诊断辅助与生命周期 ==================== */

/**
 * 一组 messages 的纯文本字符数（用于「压缩后是不是真的变短」）。
 *
 * 只统计正文、不含角色与 JSON 结构：拿 JSON 长度比较会把「bili 换个格式重排」也记成压缩。
 *
 * @param {unknown[]} messages OpenAI messages
 * @returns {number} 字符数
 */
function contentCharsOf(messages) {
  let total = 0
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isPlainObject(message)) continue
    total += contentTextOf(message.content).length
  }
  return total
}

/**
 * 两份 messages 的逐条差异（只留指纹与片段，不留整段正文）。
 *
 * 对账要能回答「哪一条被折成了什么」，所以按「条数不同 / 某条变短」两种形态给出结论，
 * 同类条目最多列 40 条，避免 /status 被超大 diff 撑爆。
 *
 * @param {Array<{role: string, len: number, peek: string}>} before 接管时的指纹
 * @param {unknown[]|null} after 压缩后的 messages
 * @returns {object[]} 差异条目
 */
function diffMessages(before, after) {
  const out = []
  const list = Array.isArray(before) ? before : []
  const next = Array.isArray(after) ? after : []
  const limit = Math.min(Math.max(list.length, next.length), 40)
  for (let index = 0; index < limit; index++) {
    const old = list[index]
    const raw = next[index]
    const text = isPlainObject(raw) ? contentTextOf(raw.content) : ''
    const role = isPlainObject(raw) ? String(raw.role ?? '') : ''
    const oldLen = old === undefined ? -1 : old.len
    if (old === undefined) {
      out.push({ index, kind: 'added', role, afterLen: text.length, peek: text.slice(0, 60) })
      continue
    }
    if (raw === undefined) {
      out.push({ index, kind: 'dropped', role: old.role, beforeLen: oldLen, peek: old.peek })
      continue
    }
    if (oldLen !== text.length || old.role !== role) {
      out.push({ index, kind: 'changed', role, beforeLen: oldLen, afterLen: text.length, beforePeek: old.peek, peek: text.slice(0, 60) })
    }
  }
  if (list.length > limit) out.push({ kind: 'truncated', totalBefore: list.length, totalAfter: next.length })
  return out
}

/**
 * 收集注册表里的活豆包 adapter。
 *
 * 多前缀下同一个裸名可能有多条在线（caa-doubao、未来可能的 ofm-doubao 各注册一条），
 * 必须逐个全收：只包一条会让另一条静默直发，而 /status 仍显示已接管。
 *
 * @param {object} ctx Cordis 上下文
 * @returns {{adapters: Array<{id: string, adapter: object}>, notes: string[], registeredIds: string[]}}
 *   收集结果
 */
function collectAdapters(ctx) {
  const notes = []
  let registry = null
  try { registry = ctx?.get?.('llm')?.adapters ?? null } catch { registry = null }
  if (registry === null || registry === undefined) {
    notes.push('ctx.get("llm").adapters 不可用')
    return { adapters: [], notes, registeredIds: [] }
  }
  const registeredIds = []
  if (typeof registry.forEach === 'function') {
    try { registry.forEach((_value, key) => registeredIds.push(String(key))) } catch { /* 不可枚举 */ }
  }
  const adapters = []
  for (const id of registeredIds) {
    if (!isDoubaoShimProvider(id)) continue
    let registration = null
    try { registration = registry.get?.(id) ?? null } catch { registration = null }
    const adapter = registration === null || registration === undefined ? null : (registration.adapter ?? registration)
    if (adapter === null || !isPlainObject(adapter)) { notes.push(id + ' 取不到 adapter'); continue }
    adapters.push({ id, adapter })
  }
  if (adapters.length === 0) {
    notes.push('注册表里没有豆包 adapter（已判定 ' + registeredIds.length + ' 个键）')
  }
  return { adapters, notes, registeredIds }
}

/**
 * 启动豆包压缩 shim。同端口重复调用是**热替换**：端口、已装的包装与计数保持不动，只把
 * 请求处理换成新实现，所以改完 shim 代码重载插件即可生效，也不会打断既有连接（在途请求
 * 的 rid 属于上一轮实现，pending 表必须沿用）。
 *
 * @param {{ctx: object, logger?: object, port?: number}} options 启动参数
 * @returns {Promise<{status: () => object, stop: () => Promise<void>}>} 句柄；stop 幂等
 */
export async function startDoubaoCompressShim(options) {
  const opts = options === undefined || options === null ? {} : options
  const ctx = opts.ctx
  const logger = opts.logger
  const port = Number.isInteger(opts.port) && opts.port > 0 && opts.port < 65536 ? opts.port : 47031
  const info = (text) => { if (logger !== null && logger !== undefined && typeof logger.info === 'function') logger.info(text) }
  const warn = (text) => { if (logger !== null && logger !== undefined && typeof logger.warn === 'function') logger.warn(text) }

  const previous = globalThis[STATE_KEY]
  // 只有同端口热替换才复用上一轮的状态对象。换端口是一次接替而不是重启：两轮各自持有
  // 自己的统计与定时器，退场时谁也改不动对方。/status 读的是状态槽里那一份，即生效的那份。
  const samePortSlot = previous !== undefined && previous.port === port
  const stats = samePortSlot && previous.stats !== undefined
    ? previous.stats
    : {
        enabled: true, installed: true, effective: false, port,
        intercepted: 0, forwarded: 0, compacted: 0, folded: 0, fallback: 0,
        lastError: null, lastAt: null, lastExchange: null, targets: [], notes: [], pendingCount: 0,
        lastUpstreamErrorCode: null, lastUpstreamErrorMessage: null,
      }
  for (const key of ['intercepted', 'forwarded', 'compacted', 'folded', 'fallback']) {
    if (typeof stats[key] !== 'number') stats[key] = 0
  }
  // 回程诊断：取到几份上游原文、缺了几份。两者一起看才知道失败在「上游没写」还是「写了没取到」。
  if (!isPlainObject(stats.returnLeg)) stats.returnLeg = { restored: 0, missing: 0, foldedChars: 0 }
  for (const key of ['restored', 'missing', 'foldedChars']) {
    if (typeof stats.returnLeg[key] !== 'number') stats.returnLeg[key] = 0
  }
  stats.enabled = true
  stats.installed = true
  stats.port = port

  const impl = createImpl({ port, stats, pending: previous !== undefined && previous.impl !== undefined ? previous.impl.pending : null })

  /**
   * 每个 adapter 实例只包一次 fetchImpl，记下原始实现以便还原。
   *
   * 用 WeakMap 而不是数组：adapter 被 fiber 重启换掉后旧实例会被回收，数组会留一堆
   * 强引用既占内存、又让 stop() 去还原早已不在注册表里的对象。
   */
  // 只有「同端口热替换」才继承上一轮的包装表与实例令牌：换端口是一次真正的接替，旧实例
  // 的包装必须由它自己还原，新实例要重新包一遍原始实现（见下方监听成功后的处置）。
  const samePort = samePortSlot && previous.server !== undefined
  const wrapped = samePort && previous.wrapped instanceof WeakMap ? previous.wrapped : new WeakMap()
  /**
   * 本实例的包装身份。stop() 只还原「还挂着我这份标记」的槽位：adapter 上可能已经站着
   * 另一个（更新的或更旧的）shim 包装，身份不符就不能动。
   */
  const token = samePort && previous.token !== undefined ? previous.token : {}

  /**
   * 包一个 adapter。返回 false 表示这次没有新装（已包过 / 没有 fetchImpl）。
   *
   * 接管条件写得很窄：只有「URL 的 pathname 命中 DOUBAO_CHAT_PATH + method 为 POST」才进 prepare；
   * 其余请求一律原样透传 —— 适配器还会用同一个 fetchImpl 拉模型目录，那些不能被碰到。
   *
   * @param {{id: string, adapter: object}} item 注册表条目
   * @returns {boolean} 本次是否新装了包装
   */
  const wrapAdapter = (item) => {
    const adapter = item.adapter
    if (wrapped.has(adapter)) return false
    let original = null
    try { original = adapter.fetchImpl } catch { original = null }
    // 上一层包装（换端口接替、或上一次热替换留下的）要穿透到它自己的原文实现：不穿透
    // 每换一次端口就在链上多套一层，几百次重载之后每次请求都要穿一遍死代码。
    if (typeof original === 'function' && original.__mfDoubaoShimPortal !== undefined
      && typeof original.__mfDoubaoShimOriginal === 'function') {
      original = original.__mfDoubaoShimOriginal
    }
    // 豆包的对话腿读 `this.options.fetchImpl`（不是实例属性）：把包装装到 options 上，
    // 与适配器自己的取值路径逐字一致。
    let target = null
    if (typeof original === 'function') {
      target = { holder: adapter, key: 'fetchImpl', original, hadOwn: true }
    } else {
      let options = null
      try { options = adapter.options } catch { options = null }
      if (isPlainObject(options)) {
        let base0 = options.fetchImpl
        if (typeof base0 === 'function' && base0.__mfDoubaoShimPortal !== undefined
          && typeof base0.__mfDoubaoShimOriginal === 'function') {
          base0 = base0.__mfDoubaoShimOriginal
        }
        // Providers Hub 注册豆包时给的是一个**没有** fetchImpl 的 options 字面量，适配器
        // 退回全局 fetch（`this.options.fetchImpl ?? fetch`）。那个缺省值正是要接的缝：
        // 要求「本来就有这个键」会让接管永远装不上（实测 /status.effective 恒为 false）。
        if (typeof base0 !== 'function') base0 = globalThis.fetch
        if (typeof base0 === 'function') {
          target = { holder: options, key: 'fetchImpl', original: base0, hadOwn: Object.prototype.hasOwnProperty.call(options, 'fetchImpl') }
        }
      }
    }
    if (target === null) return false
    const base = typeof original === 'function' ? original : target.original
    if (typeof base !== 'function') return false
    const portal = async function mfDoubaoShimPortal(input, init) {
      // fetch 的 input 既可以是 URL 字符串，也可以是 Request：取错会让端点判断永远不命中。
      const url = typeof input === 'string'
        ? input
        : isPlainObject(input) && typeof input.url === 'string' ? input.url : String(input)
      const requestMethod = isPlainObject(input) && typeof input.method === 'string' ? input.method : undefined
      const method = isPlainObject(init) && typeof init.method === 'string' ? init.method : requestMethod
      // 端点判断放在最前面：拉模型目录、刷新凭据都走同一个 fetchImpl，不能被接管。
      // 用 isDoubaoChatUrl 而不是 endsWith：线上 URL 带 ?aid=...&fp=... 查询串。
      if (!isDoubaoChatUrl(url)) return base.call(this, input, init)
      if (method === undefined || method.toUpperCase() !== 'POST') return base.call(this, input, init)
      // 用**状态槽里的实现**而不是闭包里的那个：热替换只换 slot.impl，闭包里仍是上一轮
      // 模块的代码 —— 走闭包会让「改完代码重载插件」实际不生效。
      const slot = globalThis[STATE_KEY]
      const current = slot !== undefined && slot.impl !== undefined ? slot.impl : impl
      let taken = undefined
      try {
        taken = await current.prepare(this, url, init, base)
      } catch (err) {
        // prepare 只在「回环请求本身失败」时抛：那是网络层错误，必须让 adapter 走它的
        // TRANSPORT 分支（里面有重试与换号），不能在这里吞掉。
        current.stats.fallback += 1
        current.stats.lastError = 'portal 透传：' + describeError(err)
        throw err
      }
      if (taken === undefined || taken === null) return base.call(this, input, init)
      const response = taken.response
      current.stats.seenRequests = (typeof current.stats.seenRequests === 'number' ? current.stats.seenRequests : 0) + 1
      // 410 = shim 那边没有这条 rid（pending 被重载换掉、或超过 TTL）。它明确说明请求
      // **没有**被转发给上游，所以这里回退直发是安全的。
      if (response.status === 410) {
        current.stats.fallback += 1
        current.stats.lastError = 'rid 失效，已回退直发'
        return base.call(this, input, init)
      }
      try {
        return await current.rebuildReturnLeg(response, taken.rid)
      } catch (err) {
        // 重建失败：把 bili 的原样响应交回（至少 adapter 还能看到帧），绝不再发一次请求。
        current.stats.returnLeg.missing += 1
        current.stats.lastError = 'portal 回程失败：' + describeError(err)
        return response
      }
    }
    portal.__mfDoubaoShimPortal = token
    portal.__mfDoubaoShimOriginal = base
    try {
      target.holder[target.key] = portal
    } catch {
      warn('[model-failover] 豆包压缩 shim 无法替换 ' + item.id + ' 的 fetchImpl')
      return false
    }
    wrapped.set(adapter, { holder: target.holder, key: target.key, original: base, hadOwn: target.hadOwn !== false })
    stats.targets = [...new Set([...(Array.isArray(stats.targets) ? stats.targets : []), item.id])]
    return true
  }

  /**
   * 对账：重新扫一遍注册表，把新冒出来的活 adapter 补上包装。
   *
   * adapter 被它自己的 fiber 重启替换成新实例后，包装随旧实例一起消失，而 /status 仍报
   * 已接管 —— 只有重扫注册表才能发现。开销是一次 Map 遍历。
   *
   * @returns {object} collectAdapters 的结果（诊断用）
   */
  const rebind = () => {
    const collected = collectAdapters(ctx)
    let added = 0
    for (const item of collected.adapters) if (wrapAdapter(item)) added += 1
    stats.notes = collected.notes
    stats.effective = wrappedCount() > 0
    stats.rebindTicks = (typeof stats.rebindTicks === 'number' ? stats.rebindTicks : 0) + 1
    if (added > 0) info('[model-failover] 豆包压缩 shim 接管 ' + added + ' 个 adapter（累计 ' + stats.targets.length + '）')
    return collected
  }

  /**
   * 当前还挂着包装的 adapter 数（诊断用）。
   *
   * WeakMap 不可枚举，所以以 targets 的长度为准：它只在装成功时增长，stop() 时随注册表
   * 一起清空。之所以不维护另一个计数器：两份计数必然漂移。
   *
   * @returns {number} 已接管的路由条数
   */
  const wrappedCount = () => (Array.isArray(stats.targets) ? stats.targets.length : 0)

  /**
   * 首次接管。必须在新监听成功之后才调用（热替换除外，那条路径不换端口）：
   * 换端口失败时若已经包过 adapter，就得把包装再摘回去，而那一步很容易摘错。
   *
   * @returns {void}
   */
  const activate = () => {
    const collected = rebind()
    if (wrappedCount() === 0) {
      stats.effective = false
      warn('[model-failover] 豆包压缩 shim 未接管任何 adapter：' + collected.notes.join('; ') + '；会继续重试')
    }
  }

  /** 对账定时器：跨热替换共用一份，只换回调，避免层层叠加。 */
  const rebindState = samePort && previous.rebindState !== undefined ? previous.rebindState : { timer: null }
  /**
   * 起对账定时器。只能在「状态槽已经指向自己」之后调用：定时器读的是槽里的 rebind，
   * 抢在接管之前起表就会去驱动上一轮（甚至别的端口）的实例。
   *
   * @returns {void}
   */
  const startRebindTimer = () => {
    if (rebindState.timer !== null || typeof setInterval !== 'function') return
    rebindState.timer = setInterval(() => {
      const slot = globalThis[STATE_KEY]
      if (slot === undefined || typeof slot.rebind !== 'function') {
        clearInterval(rebindState.timer)
        rebindState.timer = null
        return
      }
      try { slot.rebind() } catch (err) {
        slot.stats.lastError = '对账失败：' + describeError(err)
      }
    }, REBIND_INTERVAL_MS)
    if (typeof rebindState.timer.unref === 'function') rebindState.timer.unref()
  }

  if (samePort) {
    activate()
    previous.impl = impl
    previous.rebind = rebind
    previous.wrapped = wrapped
    previous.rebindState = rebindState
    previous.stats = stats
    previous.token = token
    startRebindTimer()
    info('[model-failover] 豆包压缩 shim 已热替换实现（继续复用 127.0.0.1:' + port + '）')
    return { status: () => ({ ...stats, port, pendingCount: impl.pending.size }), stop: previous.stop }
  }
  const server = http.createServer((req, res) => {
    const slot = globalThis[STATE_KEY]
    const current = slot === undefined || slot.impl === undefined ? impl : slot.impl
    current.handle(req, res)
  })

  let stopped = false
  /** 退场：还原 fetchImpl、停定时器、停监听、清状态槽。幂等。 */
  const stop = async () => {
    if (stopped) return
    stopped = true
    if (rebindState.timer !== null) {
      try { clearInterval(rebindState.timer) } catch { /* 已停 */ }
      rebindState.timer = null
    }
    // 还原只认「还挂着我那个 portal」的实例：adapter 若已被替换成新实例，旧实例上的包装
    // 已经不生效，改写它只会把某个第三方的实现覆盖掉。
    for (const item of collectAdapters(ctx).adapters) {
      const saved = wrapped.get(item.adapter)
      if (saved === undefined || saved === null) continue
      try {
        if (saved.holder[saved.key]?.__mfDoubaoShimPortal === token) {
          // 原来没有这个键（Providers Hub 的 options 就是这种）就删掉，让适配器继续走它的
          // `?? fetch` 缺省值；写回 `fetch` 会改变 owner 的选项对象，别处可能据此判断。
          if (saved.hadOwn === false) delete saved.holder[saved.key]
          else saved.holder[saved.key] = saved.original
        }
      } catch { /* 还原失败不影响退出 */ }
      try { wrapped.delete(item.adapter) } catch { /* 同上 */ }
    }
    stats.targets = []
    try {
      const slot = globalThis[STATE_KEY]
      if (slot !== undefined && slot.stop === stop) delete globalThis[STATE_KEY]
    } catch { /* 同上 */ }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { server.closeAllConnections?.() } catch { /* 老 Node 没有这个方法 */ }
        resolve()
      }, STOP_GRACE_MS)
      try {
        server.close(() => { clearTimeout(timer); resolve() })
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  // listen 的失败是异步 'error' 事件：没有监听器时它会成为未捕获异常，结束整个宿主进程。
  // 端口被占是最常见的触发方式，而本 shim 的承诺是「装不上只告警、豆包照常直发」，所以
  // 这里必须折成可捕获的失败，并把已经装上的 fetchImpl 包装还原，不留半接管的状态。
  try {
    await new Promise((done, fail) => {
      const onError = (err) => { server.removeListener('listening', onListening); fail(err) }
      const onListening = () => { server.removeListener('error', onError); done() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    })
  } catch (err) {
    stats.lastError = '监听 127.0.0.1:' + port + ' 失败：' + describeError(err)
    await stop()
    throw err
  }
  // 旧实例只在这里退场：**新监听成功之后**。顺序反过来（先停旧的再 listen）会让一次
  // 失败的换端口尝试把正在工作的链路一起打掉 —— 端口被占是最常见的触发方式。
  // 此时旧实例的 stop() 也无害：它的包装表是另一份、且槽位上的标记不是它的 token，不会
  // 把我们刚装上的包装还原成更早的实现。
  if (previous !== undefined && typeof previous.stop === 'function') {
    try {
      await previous.stop()
    } catch (err) {
      warn('[model-failover] 旧豆包压缩 shim 退场失败：' + describeError(err))
    }
  }
  // 监听之后的运行时错误同样不能让进程崩：记进 /status，让每个请求各自失败。
  server.on('error', (err) => { stats.lastError = '监听期间错误：' + describeError(err) })
  globalThis[STATE_KEY] = { port, stats, impl, rebind, wrapped, rebindState, server, stop, token }
  activate()
  startRebindTimer()
  info('[model-failover] 豆包压缩 shim 已监听 127.0.0.1:' + port + '（豆包请求经 bili 压缩后回填并直发上游；接管 ' + wrappedCount() + ' 条路由）')
  return { status: () => ({ ...stats, port, pendingCount: impl.pending.size }), stop }
}
