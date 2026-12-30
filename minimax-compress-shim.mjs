/**
 * Anthropic 协议兼容层 —— 把**所有** Anthropic Messages 请求折成 OpenAI 送进 bili，
 * 让会话在 bili 侧始终走 **openai wire**，从而拿得到 billion-context（bili）的上下文压缩。
 *
 * ## 为什么需要它
 *
 * bili 按端点把 wire 分成两族：`/v1/messages` ⇒ **anthropic wire**，`/chat/completions`
 * ⇒ **openai wire**；而**折叠状态是按 wire 记账的**。只要一条会话在两种 wire 之间来回切
 * （路由分组换模型、失败自动切换、手动换模型都会），已提交的折叠就会被整体作废。
 * minimax 是这套环境里最典型的 Anthropic 协议用户（`POST {apiHost}/mavis/api/v1/llm/v1/messages`），
 * 但**任何**走 Anthropic Messages 的渠道都有同一个问题，所以这一层按**端点**接管，不按渠道名。
 *
 * bili 的折叠状态是按 wire 记账的：会话中途从 openai 模型切到 minimax 时，bili 记
 * `[lane-switch] wire changed openai -> anthropic`，客户端在 anthropic wire 上给整段
 * 历史重盖 id（`msgid envelope stamped on full-resend … anthropic wire`），于是
 * `[msgid] aligned kept=0 appends=N` + `[acp-gen-boundary] ref ledger belongs to a
 * previous generation — ACP compression state rebased`：**已提交的折叠被整体作废**，
 * 这一轮把整段历史原样发给上游。真机 2026-12-10：10.1 MiB 进、9.1 MiB 出，
 * `outbound ~2,087,660 tokens vs window 1,000,000`，minimax 回
 * `invalid params, context window exceeds limit (2013)`；切回 openai 模型压缩立刻恢复。
 *
 * 换句话说：**不是 minimax 不能压，是「会话中途跨 wire 换模型」把折叠状态作废了**。
 *
 * ## 做法：把协议差异挪到压缩的两端
 *
 *   1. 包住 adapter 的取 fetcher 的接缝（按优先级试 `fetcherFor(accountId)` →
 *      `options.fetchImpl` → `options.fetchFor(accountId)`，三种都没有的不碰）；
 *      只有 URL 的 pathname 以 `/v1/messages` / `/messages` 结尾且 method 为 POST 才接管，
 *      拉目录、刷新凭据、签到、`count_tokens` 一律透传；
 *   2. 把 Anthropic body 折成 OpenAI body，用**全局 `fetch`**（bili 的 dsh-native 补丁
 *      就挂在这上面）请求本机 shim 的 `/minimax/<rid>/chat/completions` —— 路径以
 *      `/chat/completions` 结尾、又是会话内发起的 POST，bili 会把它改写进代理并压缩，
 *      **会话在 bili 侧永远是 openai wire，折叠状态不再被作废**；
 *   3. 本机 shim 收到**压缩后**的 OpenAI body，以**原始 Anthropic body 为底**还原
 *      （只覆盖 `messages` 与 `system`；`thinking` / `output_config` / `tools` /
 *      采样参数原样保留 —— bili 作为 OpenAI 客户端无从知道该怎么传），再用
 *      **原始请求头**经 `node:https` 直发上游，**刻意绕开 bili**（否则它会按 anthropic
 *      wire 再改写一次，等于把刚修好的 wire 又切回去）；
 *   4. 上游 Anthropic SSE 在 shim 里**逐帧**折成 OpenAI SSE 写回 bili（bili 的返回腿只
 *      透传 OpenAI `data:` 帧），同时把上游**逐字节原文**留在进程内的 `pending` 条目上；
 *   5. 包装器拿到 bili 的响应后，把那份原文**流式**交回 adapter —— adapter 消费的是
 *      `response.body` 上的 Anthropic 帧，压缩只作用于上行，下行零损耗。
 *
 * ## 不变量
 *
 *  · **任何一步失败都退回原始行为**：折不成 OpenAI、shim 没起来、回环请求失败、还原
 *    不出合法的 Anthropic 消息序列 —— 一律按原始请求直发（或用原始 body 发上游），
 *    绝不让 minimax 因为本 shim 挂掉。
 *  · **不改写上游错误**：非 2xx / 非 SSE 原样穿回；上游的 401/403/429 与流内 `error`
 *    帧都交给 adapter 自己的换号与重试逻辑。
 *  · **绕开 bili 的那一腿不经过任何账号代理**：所以只接管白名单里的站点（默认
 *    agent.minimax.cn 这类直连站），国际站（要走账号代理 + 307 跨域保凭据）默认不接管。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
// 剥插件前缀（caa-minimax / ofm-minimax → minimax）：前缀表的唯一实现在 provider-prefix.mjs。
import { bareProvider } from './provider-prefix.mjs'

/**
 * 旧配置里的「只接管 minimax」名单。
 *
 * 新版默认接管**全部**渠道——判据是**端点**（`isAnthropicMessagesUrl`）而不是渠道名：
 * 只要这条请求是 Anthropic Messages 协议，就折成 OpenAI 进 bili，让会话在 bili 侧永远
 * 是 openai wire。需要收窄时用 `providers` 选项或 `config.anthropicShimProviders`。
 */
export const MINIMAX_SHIM_PROVIDERS = new Set(['minimax'])

/**
 * 允许绕开 bili 直发的上游站点（hostname）。
 *
 * shim 的上行腿用 `node:https` 直连，**不经过** adapter 那个按 `(channel, accountId)`
 * 选代理的隔离传输。国际站（`agent.minimax.io`）既要走账号代理、又会对所有路径回
 * `307 → agent.minimaxi.com`（跨 origin 跟随会剥掉 Authorization），所以默认不接管，
 * 免得把一条本来能用的链路换成一个不认识的直连。`config.minimaxShimHosts` 可以加。
 */
export const DEFAULT_UPSTREAM_HOSTS = new Set(['agent.minimax.cn', 'api.minimaxi.com'])

/** 在途请求表：rid 只在「发出 → bili 压缩 → 回来」这一段里有效。 */
const PENDING_TTL_MS = 300000
const PENDING_MAX = 128

/** 进程级状态槽。热替换只换 impl，不叠加监听端口，也不丢已装的包装。 */
const STATE_KEY = '__mfMinimaxCompressShim'

/** 对账间隔：adapter 可能被它自己的 fiber 重启换掉，包装要跟着注册表走。 */
const REBIND_INTERVAL_MS = 10000

/** 停服宽限：先停止监听，既有连接自然收尾；超时再强拆，避免端口长期被占。 */
const STOP_GRACE_MS = 2000

/** 上游读取上限：与 adapter 的对话超时同量级，避免本 shim 比 adapter 更早放弃。 */
const UPSTREAM_TIMEOUT_MS = 720000

/** 等上游响应头（leg 建立）的最长时间：bili 先回包、shim 还没拿到上游头的竞态窗口。 */
const LEG_WAIT_MS = 8000

/** 上游重定向上限（跨 origin 时**保留**原请求头，避免 307 丢凭据）。 */
const MAX_REDIRECTS = 5

/**
 * 一次模型调用的**会话上下文**（sessionId + 模型 spec）。
 *
 * 为什么需要它：bili 的会话身份靠请求头（`x-bili-plugin-conversation`），而 shim 的
 * 上行腿是**自己发的**请求——adapter 的出站头里没有任何会话标识。没有会话标识时 bili
 * 只能把这条回环请求挂到一条匿名会话上，于是同一个 DSH 会话在 openai 原生通道与
 * Anthropic 通道上会被 bili 记成**两条**会话，折叠账本各算各的（折了又折）。
 *
 * ⚠️ AsyncLocalStorage **不能在 generator 创建时播种**（实测：`als.run(() => gen())`
 * 之后 `next()` 里 `getStore()` 是 undefined）。所以这里按 `next()` 播种，见
 * `scopeAsyncIterable`：异步生成器体是在**调用 next() 的那一刻**建立异步上下文的。
 */
const REQUEST_SCOPE = new AsyncLocalStorage()

/**
 * 上行腿正在执行（绕开 bili 的那一腿）。
 *
 * 只为防递归：若某个 adapter 的 base fetcher 内部又调到**本包装**（替身/代理装配），
 * 这条标记让它原样透传，绝不会把「直发上游」的那一腿再折进 bili。
 */
const LEG_SCOPE = new AsyncLocalStorage()

/** bili 原生补丁暴露的活状态槽：`state.origin` 就是压缩代理的控制面 origin。 */
const NATIVE_STATE_SYMBOL = Symbol.for('billion-context.native-intercept-state')

/** 上报给 bili 的 agent 名：必须与 bili 侧 `x-bili-plugin` 看到的值一致（dsh）。 */
const RUNTIME_INFO_AGENT = 'dsh'

/** bili 的窗口上报端点（`handlePluginRuntimeInfo`，见 bili-KKNVCWT4.js）。 */
const RUNTIME_INFO_PATH = '/__bili/plugin/runtime-info'

/** 同一 (agent, model) 的窗口上报节流：bili 侧表只有 32 条，不要每轮都写。 */
const RUNTIME_INFO_TTL_MS = 10 * 60 * 1000

/** 窗口上报的超时：它是**旁路增强**，慢了就放弃，绝不能拖住对话。 */
const RUNTIME_INFO_TIMEOUT_MS = 1500

/**
 * 是否是这个 shim 该接管的 provider（兼容旧名字：只认 minimax 家族）。
 * @param {string} id 注册表 id（可能带门面前缀）
 * @returns {boolean} 属于 minimax 家族则为 true
 */
export function isMinimaxShimProvider(id) {
  return MINIMAX_SHIM_PROVIDERS.has(bareProvider(id))
}

/**
 * 这个渠道是否在接管范围内。
 *
 * 默认（`providers` 为空）接管**全部**渠道：判据在端点上，不在渠道名上——只要请求是
 * Anthropic Messages 协议就必须折成 OpenAI，否则会话在 openai / anthropic 两种 wire
 * 之间来回切时，bili 会把已提交的折叠整体作废。
 *
 * @param {string} id 注册表 id（可能带门面前缀）
 * @param {Set<string>|null|undefined} [providers] 裸 id 白名单；空 = 全部
 * @returns {boolean} 在接管范围内则为 true
 */
export function isShimProvider(id, providers) {
  if (providers === null || providers === undefined || providers.size === 0) return true
  return providers.has(bareProvider(id))
}

/**
 * 判断 fetch 的 URL 是不是 Anthropic Messages 端点。
 *
 * 必须按 **pathname** 比较：线上 URL 可能带查询串，用 `endsWith` 会恒为假。
 * `/v1/messages/count_tokens` 不会命中（它不是 Messages 端点，压缩也用不上它）。
 *
 * @param {string} url fetch 的 URL（可能带查询串与 hash）
 * @returns {boolean} 是否为 Anthropic Messages 端点
 */
export function isAnthropicMessagesUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return false
  const cut = url.search(/[?#]/)
  const path = cut === -1 ? url : url.slice(0, cut)
  return path.endsWith('/v1/messages') || path.endsWith('/messages')
}

/** 旧名字：minimax 时代的导出，语义与 {@link isAnthropicMessagesUrl} 相同。 */
export const isMinimaxInferUrl = isAnthropicMessagesUrl

/**
 * 从 adapter 的模型 spec 里取**上下文窗口**。
 *
 * 字段名各渠道不一致（providers-hub 的目录项、DSH 的 llm 模型记录、pi-ai 的 spec 三套
 * 命名），这里按**宽松白名单**取值：只认单个正数，取不到就返回 undefined（宁可不报，
 * 也不要把 0 / NaN 报给 bili 把窗口算成 0）。
 *
 * @param {unknown} spec 模型 spec（`options.model`）
 * @returns {number|undefined} 窗口 token 数
 */
export function pickContextWindow(spec) {
  return pickPositiveNumber(spec, [
    'contextWindow', 'context_window', 'contextLength', 'context_length',
    'maxContextTokens', 'maxInputTokens', 'max_input_tokens',
    ['limit', 'context'], ['limits', 'context'], ['limit', 'contextWindow'],
  ])
}

/**
 * 从 adapter 的模型 spec 里取**输出上限**。
 * @param {unknown} spec 模型 spec（`options.model`）
 * @returns {number|undefined} 输出 token 上限
 */
export function pickMaxOutput(spec) {
  return pickPositiveNumber(spec, [
    'maxOutput', 'max_output', 'maxOutputTokens', 'max_tokens',
    'maxTokens', 'outputTokens',
    ['limit', 'output'], ['limits', 'output'], ['limit', 'maxOutput'],
  ])
}

/**
 * 按字段路径取第一个正数。
 * @param {unknown} spec 对象
 * @param {Array<string|string[]>} paths 字段名或字段路径
 * @returns {number|undefined} 正数或 undefined
 */
function pickPositiveNumber(spec, paths) {
  if (!isPlainObject(spec)) return undefined
  for (const path of paths) {
    const keys = Array.isArray(path) ? path : [path]
    let value = spec
    for (const key of keys) {
      if (!isPlainObject(value)) { value = undefined; break }
      value = value[key]
    }
    const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
    if (Number.isFinite(number) && number > 0) return Math.floor(number)
  }
  return undefined
}

/**
 * 这个 URL 是不是**本 shim 自己**（回环到自己就绝不能再折一次，否则这条腿会打回自己）。
 * @param {string} url 待判 URL
 * @param {number} port 本 shim 端口
 * @returns {boolean} 是本机同端口则为 true
 */
export function isOwnOriginUrl(url, port) {
  let parsed = null
  try { parsed = new URL(url) } catch { return false }
  const host = parsed.hostname.toLowerCase()
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  if (!loopback) return false
  const rawPort = parsed.port === '' ? (parsed.protocol === 'https:' ? '443' : '80') : parsed.port
  return rawPort === String(port)
}

/**
 * 从 adapter 的调用参数里取会话上下文（sessionId + 模型 spec）。
 * @param {unknown} options 调用参数（`stream(options)` / `send(..., options)` 的末参）
 * @returns {{sessionId: string, model: unknown}|null} 有会话 id 时返回上下文
 */
export function contextStoreOf(options) {
  if (!isPlainObject(options)) return null
  const raw = options.sessionId
  if (typeof raw !== 'string' || raw.trim() === '') return null
  return { sessionId: raw.trim(), model: options.model }
}

/**
 * 把异步可迭代对象包成「每次 next() 都在指定上下文里跑」。
 *
 * ⚠️ 这是 sessionId 能穿过 async generator 的**唯一**办法（实测见 REQUEST_SCOPE 注释）：
 * 生成器体是在 next() 被调用的那一刻建立异步上下文的，创建时播种没有用。
 *
 * @template T
 * @param {AsyncIterable<T>} iterable 原始异步可迭代对象
 * @param {object} store 要播种的上下文
 * @returns {AsyncIterable<T>} 包装后的对象
 */
export function scopeAsyncIterable(iterable, store) {
  return {
    [Symbol.asyncIterator]() {
      const inner = REQUEST_SCOPE.run(store, () => iterable[Symbol.asyncIterator]())
      return {
        next: (...args) => REQUEST_SCOPE.run(store, () => inner.next(...args)),
        return: (...args) => REQUEST_SCOPE.run(store, () => (typeof inner.return === 'function'
          ? inner.return(...args)
          : Promise.resolve({ done: true, value: undefined }))),
        throw: (...args) => REQUEST_SCOPE.run(store, () => (typeof inner.throw === 'function'
          ? inner.throw(...args)
          : Promise.reject(args[0]))),
      }
    },
  }
}

/**
 * @param {unknown} value 任意值
 * @returns {boolean} 是普通对象则为 true
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} error 任意异常
 * @returns {string} 一行描述
 */
function describeError(error) {
  if (error === null || error === undefined) return '未知错误'
  const message = isPlainObject(error) || error instanceof Error ? error.message : undefined
  return typeof message === 'string' && message.length > 0 ? message : String(error)
}

/**
 * @param {object} value 纯 JSON 值
 * @returns {object} 副本
 */
function structuredCloneSafe(value) {
  try {
    if (typeof globalThis.structuredClone === 'function') return globalThis.structuredClone(value)
  } catch { /* 含不可克隆值时退回 JSON */ }
  try { return JSON.parse(JSON.stringify(value)) } catch { return value }
}

/**
 * 取 OpenAI 消息的纯文本（字符串 / parts 数组）。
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
 * Anthropic 的 `system`（字符串或块数组）→ 纯文本。
 * @param {unknown} system payload.system
 * @returns {string} 文本
 */
function systemTextOf(system) {
  if (typeof system === 'string') return system
  if (!Array.isArray(system)) return ''
  const out = []
  for (const block of system) {
    if (typeof block === 'string') { out.push(block); continue }
    if (isPlainObject(block) && typeof block.text === 'string') out.push(block.text)
  }
  return out.join('\n\n')
}

/**
 * 解析 `data:<media>;base64,<data>` 形式的图片地址。
 * @param {unknown} url OpenAI image_url.url
 * @returns {{mediaType: string, data: string}|null} 解析结果
 */
function parseDataUrl(url) {
  if (typeof url !== 'string') return null
  const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(url)
  if (match === null) return null
  return { mediaType: match[1], data: match[2] }
}

/**
 * 解析工具参数 JSON；失败或非对象时退化为 `{}`（与 adapter 同口径：不编造参数，也不丢块）。
 * @param {unknown} raw arguments
 * @returns {object} 参数对象
 */
function parseJsonObject(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return isPlainObject(parsed) ? parsed : {}
  } catch { return {} }
}

/* ==================== 一层：Anthropic ⇄ OpenAI ==================== */

/**
 * Anthropic Messages body → 交给 bili 的 OpenAI body。
 *
 * 只做协议层折叠，**不改语义**。任何一处形状不认识就整体放弃接管：半折叠的请求交给
 * bili 只会让它按 OpenAI 语义误判上下文。
 *
 * ⚠️ 顺序：同一条 Anthropic user 消息里既有 `tool_result` 又有正文时，**先发 tool 消息
 * 再发正文** —— OpenAI 要求带 `tool_calls` 的 assistant 后面紧跟对应的 tool 消息，
 * 中间插一条 user 会被判非法。
 *
 * @param {object} payload adapter 发出的 Anthropic body（已 JSON.parse）
 * @returns {{ok: true, body: object}|{ok: false, reason: string}}
 */
export function anthropicToOpenAiBody(payload) {
  if (!isPlainObject(payload)) return { ok: false, reason: 'body 不是对象' }
  const source = Array.isArray(payload.messages) ? payload.messages : null
  if (source === null || source.length === 0) return { ok: false, reason: 'body.messages 不是非空数组' }
  const messages = []
  const system = systemTextOf(payload.system)
  if (system.length > 0) messages.push({ role: 'system', content: system })
  for (const message of source) {
    if (!isPlainObject(message)) return { ok: false, reason: 'messages 里有非对象条目' }
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    /** @type {string[]} */
    const texts = []
    /** @type {object[]} */
    const parts = []
    /** @type {object[]} */
    const toolCalls = []
    /** @type {object[]} */
    const toolResults = []
    const blocks = Array.isArray(message.content)
      ? message.content
      : typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : []
    for (const block of blocks) {
      if (!isPlainObject(block)) continue
      if (block.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text)
        parts.push({ type: 'text', text: block.text })
        continue
      }
      if (block.type === 'image' && isPlainObject(block.source) && typeof block.source.data === 'string') {
        const media = typeof block.source.media_type === 'string' ? block.source.media_type : 'image/png'
        parts.push({ type: 'image_url', image_url: { url: `data:${media};base64,${block.source.data}` } })
        continue
      }
      if (block.type === 'tool_use') {
        if (typeof block.id !== 'string' || block.id === '' || typeof block.name !== 'string' || block.name === '') {
          return { ok: false, reason: 'tool_use 缺 id 或 name' }
        }
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(isPlainObject(block.input) ? block.input : {}) },
        })
        continue
      }
      if (block.type === 'tool_result') {
        if (typeof block.tool_use_id !== 'string' || block.tool_use_id === '') {
          return { ok: false, reason: 'tool_result 缺 tool_use_id' }
        }
        toolResults.push({
          tool_call_id: block.tool_use_id,
          content: contentTextOf(block.content),
        })
        continue
      }
      // thinking / signature 之类：历史里的思考不回传（Anthropic 要求带签名，adapter 也不回传），忽略。
    }
    if (role === 'assistant') {
      const text = texts.join('')
      if (text.length === 0 && toolCalls.length === 0) continue
      /** @type {object} */
      const out = { role: 'assistant', content: text.length > 0 ? text : null }
      if (toolCalls.length > 0) out.tool_calls = toolCalls
      messages.push(out)
      continue
    }
    for (const result of toolResults) {
      messages.push({ role: 'tool', tool_call_id: result.tool_call_id, content: result.content })
    }
    if (parts.length > 0) {
      const hasImage = parts.some((part) => part.type === 'image_url')
      messages.push({ role: 'user', content: hasImage ? parts : texts.join('') })
    }
  }
  if (messages.length === 0) return { ok: false, reason: '折不出任何消息' }
  /** @type {object} */
  const body = { model: typeof payload.model === 'string' ? payload.model : '', stream: true, messages }
  if (typeof payload.max_tokens === 'number') body.max_tokens = payload.max_tokens
  if (typeof payload.temperature === 'number') body.temperature = payload.temperature
  if (Array.isArray(payload.stop_sequences) && payload.stop_sequences.length > 0) body.stop = [...payload.stop_sequences]
  if (Array.isArray(payload.tools) && payload.tools.length > 0) {
    body.tools = payload.tools
      .filter((tool) => isPlainObject(tool) && typeof tool.name === 'string' && tool.name !== '')
      .map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
          parameters: isPlainObject(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} },
        },
      }))
  }
  // tool_choice 也要带过去：bili 会按它决定工具是否可用，丢了等于改了语义。
  if (isPlainObject(payload.tool_choice)) {
    const choice = payload.tool_choice
    if (choice.type === 'any') body.tool_choice = 'required'
    else if (choice.type === 'none') body.tool_choice = 'none'
    else if (choice.type === 'tool' && typeof choice.name === 'string' && choice.name !== '') {
      body.tool_choice = { type: 'function', function: { name: choice.name } }
    } else body.tool_choice = 'auto'
  }
  return { ok: true, body }
}

/**
 * 把压缩后的 OpenAI body 回填进**原始 Anthropic body**。
 *
 * 以原始 body 为底（`model` / `thinking` / `output_config` / `tools` / 采样参数全部原样
 * 保留），只覆盖 `messages` 与 `system`（bili 可能往 system 里注入压缩前言，那段要带上，
 * 否则模型看到的是没有说明的摘要块）。
 *
 * ⚠️ Anthropic 的硬约束（违反就是 2013），这里逐条守住：
 *  · `tool_result` 必须紧跟产生它的那条 assistant(`tool_use`)，且同批合并进**一条** user；
 *  · 没有结果的 `tool_use`、指向不存在 `tool_use` 的 `tool_result` 一律不下发；
 *  · 不出现连续同角色消息（合并成一条）；
 *  · 第一条必须是 user。
 * 任何一条守不住就整体放弃还原 —— 调用方会改用**原始 body** 发上游（那一轮不压缩，但绝不发错）。
 *
 * @param {object} basePayload 原始 Anthropic body
 * @param {object} openAiBody 压缩后回来的 OpenAI body
 * @returns {{ok: true, payload: object}|{ok: false, reason: string}}
 */
export function openAiToAnthropicPayload(basePayload, openAiBody) {
  if (!isPlainObject(basePayload)) return { ok: false, reason: '原始 body 不是对象' }
  const source = isPlainObject(openAiBody) && Array.isArray(openAiBody.messages) ? openAiBody.messages : null
  if (source === null) return { ok: false, reason: '压缩腿没有 messages' }
  const base = structuredCloneSafe(basePayload)
  /** @type {string[]} */
  const systemParts = []
  /** @type {object[]} */
  const out = []
  /** 上一条 assistant 刚发出的 tool_use id（只有它们的结果才允许接在后面）。 */
  let pendingCallIds = new Set()
  /** @type {object[]} */
  let pendingResults = []
  const flushResults = () => {
    if (pendingResults.length === 0) return
    out.push({ role: 'user', content: pendingResults })
    pendingResults = []
    pendingCallIds = new Set()
  }
  for (const message of source) {
    if (!isPlainObject(message)) continue
    const role = String(message.role ?? '')
    if (role === 'system' || role === 'developer') {
      const text = contentTextOf(message.content)
      if (text.length > 0) systemParts.push(text)
      continue
    }
    if (role === 'tool') {
      const id = typeof message.tool_call_id === 'string' ? message.tool_call_id : ''
      if (id === '' || !pendingCallIds.has(id)) continue
      pendingCallIds.delete(id)
      pendingResults.push({
        type: 'tool_result',
        tool_use_id: id,
        content: contentTextOf(message.content),
      })
      continue
    }
    flushResults()
    if (role === 'assistant') {
      /** @type {object[]} */
      const content = []
      const text = contentTextOf(message.content)
      if (text.length > 0) content.push({ type: 'text', text })
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      /** @type {Set<string>} */
      const ids = new Set()
      for (const call of calls) {
        if (!isPlainObject(call) || typeof call.id !== 'string' || call.id === '') continue
        const fn = isPlainObject(call.function) ? call.function : {}
        if (typeof fn.name !== 'string' || fn.name === '') continue
        content.push({ type: 'tool_use', id: call.id, name: fn.name, input: parseJsonObject(fn.arguments) })
        ids.add(call.id)
      }
      if (content.length === 0) continue
      out.push({ role: 'assistant', content })
      pendingCallIds = ids
      continue
    }
    /** @type {object[]} */
    const content = []
    const raw = message.content
    if (typeof raw === 'string') {
      if (raw.length > 0) content.push({ type: 'text', text: raw })
    } else if (Array.isArray(raw)) {
      for (const part of raw) {
        if (typeof part === 'string') { if (part.length > 0) content.push({ type: 'text', text: part }); continue }
        if (!isPlainObject(part)) continue
        if (part.type === 'image_url' && isPlainObject(part.image_url)) {
          const parsed = parseDataUrl(part.image_url.url)
          if (parsed !== null) {
            content.push({ type: 'image', source: { type: 'base64', media_type: parsed.mediaType, data: parsed.data } })
          }
          continue
        }
        const text = typeof part.text === 'string' ? part.text : ''
        if (text.length > 0) content.push({ type: 'text', text })
      }
    }
    if (content.length === 0) continue
    out.push({ role: 'user', content })
    pendingCallIds = new Set()
  }
  flushResults()

  // 全局配对：只保留「有调用也有结果」的 id，两边各删掉孤儿块。
  /** @type {Set<string>} */
  const callIds = new Set()
  /** @type {Set<string>} */
  const resultIds = new Set()
  for (const message of out) {
    for (const block of message.content) {
      if (block.type === 'tool_use') callIds.add(block.id)
      else if (block.type === 'tool_result') resultIds.add(block.tool_use_id)
    }
  }
  /** @type {object[]} */
  const paired = []
  for (const message of out) {
    const content = message.content.filter((block) => {
      if (block.type === 'tool_use') return resultIds.has(block.id)
      if (block.type === 'tool_result') return callIds.has(block.tool_use_id)
      return true
    })
    if (content.length === 0) continue
    const previous = paired[paired.length - 1]
    if (previous !== undefined && previous.role === message.role) {
      // 连续同角色合并成一条（Anthropic 不接受连续 user / 连续 assistant）。
      previous.content = [...previous.content, ...content]
      continue
    }
    paired.push({ role: message.role, content })
  }
  // 合并可能把「assistant(tool_use) + user(tool_result)」挤成同角色，再跑一遍配对收尾。
  if (paired.length === 0) return { ok: false, reason: '还原不出任何消息' }
  if (paired[0].role !== 'user') return { ok: false, reason: '还原后第一条不是 user（Anthropic 要求首条为 user）' }
  // 合并后仍要保证 tool_result 紧跟它的 tool_use：合并只发生在同角色之间，而 tool_result
  // 只会被放进紧跟 assistant 的那条 user，因此这里只需确认没有跨 assistant 边界的孤儿。
  /** @type {Set<string>} */
  const seenCalls = new Set()
  for (const message of paired) {
    for (const block of message.content) {
      if (block.type === 'tool_use') seenCalls.add(block.id)
      else if (block.type === 'tool_result' && !seenCalls.has(block.tool_use_id)) {
        return { ok: false, reason: '还原后出现没有前置 tool_use 的 tool_result' }
      }
    }
  }
  base.messages = paired
  if (systemParts.length > 0) base.system = systemParts.join('\n\n')

  // ⚠️ 除 messages / system 之外，**bili 还会改写请求的其它部分**，还原时必须听它的：
  //  · `tools`：bili 的 ACP 通道会往工具表里增删/改写（模型要靠它才知道压缩工具的契约），
  //    丢掉等于让模型「照着系统提示猜工具」，实测它会反复提交被 `no net shrink` 拒收的折叠；
  //  · `max_tokens`：bili 会按窗口夹紧（`output budget clamped 384000 -> 25294`），不听它的
  //    就会把一个上游吃不下的输出预算发出去；
  //  · 采样参数与 `tool_choice`：同理。
  // 原始 body 只作为「bili 没碰的字段」的底（model / thinking / output_config 等）。
  if (Array.isArray(openAiBody.tools)) {
    /** @type {Map<string, object>} */
    const originalByName = new Map()
    for (const tool of Array.isArray(base.tools) ? base.tools : []) {
      if (isPlainObject(tool) && typeof tool.name === 'string' && tool.name !== '') originalByName.set(tool.name, tool)
    }
    /** @type {object[]} */
    const nextTools = []
    for (const tool of openAiBody.tools) {
      if (!isPlainObject(tool)) continue
      const fn = isPlainObject(tool.function) ? tool.function : {}
      const name = typeof fn.name === 'string' ? fn.name : ''
      if (name === '') continue
      // 同名工具以原始对象为底，保住 OpenAI 形状里没有的字段（如 cache_control）。
      const carried = originalByName.get(name)
      const out = carried !== undefined ? structuredCloneSafe(carried) : { name }
      out.name = name
      if (typeof fn.description === 'string') out.description = fn.description
      if (isPlainObject(fn.parameters)) out.input_schema = fn.parameters
      nextTools.push(out)
    }
    base.tools = nextTools
  }
  // 两者都在时以 `max_completion_tokens` 为准：它只在 bili 主动夹紧/改写时出现，
  // 而 `max_tokens` 可能只是我们上行时带过去的原值。
  const maxTokens = typeof openAiBody.max_completion_tokens === 'number'
    ? openAiBody.max_completion_tokens
    : typeof openAiBody.max_tokens === 'number' ? openAiBody.max_tokens : undefined
  if (maxTokens !== undefined) base.max_tokens = maxTokens
  if (typeof openAiBody.temperature === 'number') base.temperature = openAiBody.temperature
  if (Array.isArray(openAiBody.stop)) base.stop_sequences = [...openAiBody.stop]
  if (openAiBody.tool_choice !== undefined) {
    const choice = openAiBody.tool_choice
    if (choice === 'auto') base.tool_choice = { type: 'auto' }
    else if (choice === 'required') base.tool_choice = { type: 'any' }
    else if (choice === 'none') base.tool_choice = { type: 'none' }
    else if (isPlainObject(choice) && isPlainObject(choice.function) && typeof choice.function.name === 'string') {
      base.tool_choice = { type: 'tool', name: choice.function.name }
    }
  }
  return { ok: true, payload: base }
}

/* ==================== 二层：Anthropic SSE → OpenAI SSE（给 bili 的返回腿） ==================== */

/**
 * 建一个把 Anthropic SSE 逐帧折成 OpenAI `chat.completion.chunk` 的折叠器。
 *
 * bili 的返回腿只透传 OpenAI `data:` 帧（`event:` 行会被整段丢弃），所以这一腿只是
 * 「让 bili 看得懂」；adapter 最终拿到的仍是上游**逐字节原文**（见 `rebuildReturnLeg`）。
 *
 * @param {string} model 模型 id（写进 chunk 里）
 * @returns {{push: (chunk: string) => string, flush: () => string, state: object}} 折叠器
 */
export function createAnthropicSseFolder(model) {
  const id = 'chatcmpl-' + randomUUID().replace(/-/g, '').slice(0, 24)
  const created = Math.floor(Date.now() / 1000)
  /** @type {Map<number, number>} Anthropic 块序号 → OpenAI tool_calls 序号 */
  const toolIndexByBlock = new Map()
  const state = {
    buffer: '',
    done: false,
    finishReason: null,
    usage: null,
    error: null,
    toolCalls: 0,
    text: '',
  }
  /**
   * @param {object} delta choices[0].delta
   * @param {string|null} [finishReason] 结束原因
   * @returns {string} 一帧 SSE
   */
  const frame = (delta, finishReason = null) => {
    const payload = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }
    if (state.usage !== null) payload.usage = state.usage
    return `data: ${JSON.stringify(payload)}\n\n`
  }
  /**
   * 处理一个完整事件块。
   * @param {string} raw 事件块原文
   * @returns {string} 要写给 bili 的帧
   */
  const consume = (raw) => {
    let event = ''
    /** @type {string[]} */
    const dataLines = []
    for (const rawLine of raw.split('\n')) {
      const line = rawLine.replace(/\r$/, '')
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length === 0) return ''
    let data = null
    try { data = JSON.parse(dataLines.join('\n')) } catch { return '' }
    if (!isPlainObject(data)) return ''
    const type = typeof data.type === 'string' ? data.type : event
    if (type === 'ping') return ''
    if (type === 'message_start') {
      const usage = isPlainObject(data.message) && isPlainObject(data.message.usage) ? data.message.usage : null
      if (usage !== null) state.usage = { ...usage }
      return frame({ role: 'assistant', content: '' })
    }
    if (type === 'content_block_start') {
      const block = isPlainObject(data.content_block) ? data.content_block : {}
      if (block.type !== 'tool_use') return ''
      const index = typeof data.index === 'number' ? data.index : state.toolCalls
      const toolIndex = state.toolCalls
      state.toolCalls += 1
      toolIndexByBlock.set(index, toolIndex)
      return frame({
        tool_calls: [{
          index: toolIndex,
          id: typeof block.id === 'string' ? block.id : `call_${toolIndex}`,
          type: 'function',
          function: { name: typeof block.name === 'string' ? block.name : '', arguments: '' },
        }],
      })
    }
    if (type === 'content_block_delta') {
      const delta = isPlainObject(data.delta) ? data.delta : {}
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        state.text += delta.text
        return frame({ content: delta.text })
      }
      if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        return frame({ reasoning_content: delta.thinking })
      }
      if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const index = typeof data.index === 'number' ? data.index : -1
        const toolIndex = toolIndexByBlock.get(index)
        if (toolIndex === undefined) return ''
        return frame({ tool_calls: [{ index: toolIndex, function: { arguments: delta.partial_json } }] })
      }
      // signature_delta / 其它：不是正文，忽略（把签名当文本会往回答里注入十六进制）。
      return ''
    }
    if (type === 'message_delta') {
      const delta = isPlainObject(data.delta) ? data.delta : {}
      const reason = typeof delta.stop_reason === 'string' ? delta.stop_reason : null
      state.finishReason = reason === 'tool_use' ? 'tool_calls'
        : reason === 'max_tokens' ? 'length'
          : reason === 'stop_sequence' ? 'stop' : 'stop'
      if (isPlainObject(data.usage)) state.usage = { ...(state.usage ?? {}), ...data.usage }
      return frame({}, state.finishReason)
    }
    if (type === 'message_stop') {
      state.done = true
      return ''
    }
    if (type === 'error') {
      state.error = isPlainObject(data.error) ? data.error : { message: 'upstream error' }
      state.done = true
      return `data: ${JSON.stringify({ error: state.error })}\n\n`
    }
    return ''
  }
  return {
    state,
    /**
     * @param {string} chunk 上游新到的字节（utf8）
     * @returns {string} 立刻要写给 bili 的帧
     */
    push(chunk) {
      state.buffer += chunk
      let out = ''
      for (;;) {
        const cut = state.buffer.indexOf('\n\n')
        if (cut === -1) break
        const raw = state.buffer.slice(0, cut)
        state.buffer = state.buffer.slice(cut + 2)
        out += consume(raw)
      }
      return out
    },
    /**
     * @returns {string} 收尾帧（含 `[DONE]`；缺了 bili 会判 upstream stream truncated）
     */
    flush() {
      let out = ''
      if (state.buffer.length > 0) {
        out += consume(state.buffer)
        state.buffer = ''
      }
      if (!state.done) {
        out += frame({}, state.finishReason ?? 'stop')
      }
      return out + 'data: [DONE]\n\n'
    },
  }
}

/* ==================== 三层：本机服务（压缩腿的两端） ==================== */

/**
 * 一组 messages 的纯文本字符数（用于「压缩后是不是真的变短」）。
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
 * 构造本机 shim 的实现（热替换只换这一份，端口与已装包装不动）。
 *
 * @param {{port: number, stats: object, pending: Map<string, object>|null, hosts: Set<string>}} context 运行上下文
 * @returns {object} 实现对象
 */
function createImpl(context) {
  const origin = 'http://127.0.0.1:' + context.port
  const stats = context.stats
  const pending = context.pending instanceof Map ? context.pending : new Map()
  const hosts = context.hosts

  /** 清掉过期与超量的条目。 */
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
  /** 窗口上报的节流表：`agent\u0000model` → 上次上报时间。 */
  const runtimeReportedAt = new Map()

  /**
   * 把**真实窗口 / 输出上限**报给 bili 的运行时表（`POST /__bili/plugin/runtime-info`）。
   *
   * 为什么走这条旁路而不是盖 `x-bili-plugin` 头：盖头会打开 bili 的 pluginMode，
   * 牵动「压缩面是否可达」的判定（dsh profile 是 toolsHostScopedByDefault=true）；
   * runtime-info 只喂窗口，不动身份，风险最小。
   *
   * 目录里没有的型号（`MiniMax-M3.1-Flash` 就不在 providers-hub 的兜底目录里）正是靠它
   * 拿到真窗口——否则 bili 只能按 1e6 的匿名默认估。
   *
   * @param {{model: string, contextWindow?: number, maxOutput?: number, sessionId: string|null}} info 待上报信息
   */
  const reportRuntimeInfo = (info) => {
    if (typeof info.model !== 'string' || info.model === '') return
    if (info.contextWindow === undefined && info.maxOutput === undefined) return
    const key = RUNTIME_INFO_AGENT + '\u0000' + info.model
    const last = runtimeReportedAt.get(key)
    if (last !== undefined && Date.now() - last < RUNTIME_INFO_TTL_MS) return
    const state = globalThis[NATIVE_STATE_SYMBOL]
    const base = isPlainObject(state) && typeof state.origin === 'string' ? state.origin : ''
    if (base === '') return
    runtimeReportedAt.set(key, Date.now())
    const payload = { agent: RUNTIME_INFO_AGENT, model: info.model, source: 'model-failover' }
    if (info.contextWindow !== undefined) payload.contextWindow = info.contextWindow
    if (info.maxOutput !== undefined) payload.maxOutput = info.maxOutput
    if (typeof info.sessionId === 'string' && info.sessionId !== '') payload.conversationId = info.sessionId
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), RUNTIME_INFO_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
    globalThis.fetch(base.replace(/\/+$/, '') + RUNTIME_INFO_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    }).then((res) => {
      stats.runtimeInfoSent += 1
      if (!res.ok) stats.lastError = '窗口上报被 bili 拒收：' + res.status
      return res.arrayBuffer().then(() => undefined)
    }).catch(() => {
      stats.runtimeInfoFailed += 1
    }).finally(() => clearTimeout(timer))
  }

  /**
   * 包装器：把一次 minimax 调用换成「指向本机 shim 的明文 OpenAI 调用」。
   *
   * 返回 undefined 表示**不接管**，调用方应当原样交给原始 fetcher。
   *
   * @param {object} self adapter 实例
   * @param {string} url 原始上游 URL
   * @param {unknown} init 原始 fetch init
   * @param {Function|undefined} [base] 这一腿原本要用的 fetcher（上行腿优先用它发）
   * @param {unknown} [thisArg] 调用 base 时的 this（原样保留，别改变 fetcher 的绑定）
   * @returns {Promise<{response: Response, rid: string}|undefined>} 已接管时带 rid
   */
  const prepare = async (self, url, init, base, thisArg) => {
    if (!isPlainObject(init) || typeof init.body !== 'string') return undefined
    // 折到自己身上会无限套娃：这条腿的目标就是本 shim 时一律不接管。
    if (isOwnOriginUrl(url, context.port)) return undefined
    let host = ''
    try { host = new URL(url).hostname } catch { return undefined }
    if (context.allowAllHosts !== true && !hosts.has(host)) {
      stats.fallback += 1
      stats.lastError = '上游站点不在白名单里（config.anthropicShimStrictHosts=true 时只接管名单内站点）：' + host
      return undefined
    }
    // 会话上下文由包装后的 stream/send 播种（见 scopeAsyncIterable）；拿不到就照旧（只少一点增强）。
    const scope = REQUEST_SCOPE.getStore()
    const sessionId = isPlainObject(scope) && typeof scope.sessionId === 'string' ? scope.sessionId : null
    const window = isPlainObject(scope) ? pickContextWindow(scope.model) : undefined
    const maxOutput = isPlainObject(scope) ? pickMaxOutput(scope.model) : undefined
    let payload = null
    try { payload = JSON.parse(init.body) } catch { return undefined }
    const folded = anthropicToOpenAiBody(payload)
    if (!folded.ok) {
      stats.fallback += 1
      stats.lastError = 'minimax 请求不能折成 OpenAI：' + folded.reason
      return undefined
    }
    let rid = null
    try {
      rid = randomUUID()
      const messages = folded.body.messages
      pending.set(rid, {
        at: Date.now(),
        url,
        headers: init.headers,
        signal: init.signal,
        payload,
        model: folded.body.model,
        sentCount: messages.length,
        sentChars: JSON.stringify(messages).length,
        sentContent: contentCharsOf(messages),
        // 上行腿的传输：优先复用 adapter 自己的 fetcher（渠道隔离连接池 / 代理 / 国际站
        // X-Forwarded-For 都在那一层），没有可用 fetcher 时才用 node:https 直发。
        base: typeof base === 'function' && base !== globalThis.fetch ? base : null,
        baseThis: thisArg,
        // 重定向语义跟着原请求走：minimax 国际站要用 manual 自己判 307（georoute），
        // 其它渠道多是默认 follow。透传给 fetcher 的那一腿时保持同样的选择。
        redirect: isPlainObject(init) && typeof init.redirect === 'string' ? init.redirect : undefined,
        sessionId,
        leg: null,
        legWaiters: [],
        abort: null,
      })
      sweep()
      stats.intercepted += 1
      stats.lastAt = Date.now()
    } catch (err) {
      if (rid !== null) pending.delete(rid)
      stats.fallback += 1
      stats.lastError = '接管失败：' + describeError(err)
      return undefined
    }
    try {
      // 窗口上报是旁路增强：不 await、失败即忘，绝不拖住这一轮对话。
      reportRuntimeInfo({ model: folded.body.model, contextWindow: window, maxOutput, sessionId })
      // ⚠️ 必须用**全局 fetch**：bili 的 dsh-native 补丁就挂在它上面。adapter 自己的
      // fetcher 可能是渠道隔离传输（刻意绕开全局 fetch），拿它发回环请求就压不到了。
      const response = await globalThis.fetch(origin + '/minimax/' + rid + '/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // bili 的 clientConversationHeader 认 x-session-id（优先级低于 x-bili-plugin-conversation）：
          // 有了它，这条回环请求才会挂到**同一个** bili 会话上，折叠账本不该因换 wire 而换会话。
          ...(sessionId === null ? {} : { 'x-session-id': sessionId }),
        },
        body: JSON.stringify(folded.body),
        ...(init.signal === undefined || init.signal === null ? {} : { signal: init.signal }),
      })
      if (response.status === 410 || response.status === 404) {
        // shim 那边没有这条 rid（pending 被重载换掉、或超过 TTL）：请求没到上游，回退直发是安全的。
        pending.delete(rid)
        stats.fallback += 1
        stats.lastError = '回环请求被 shim 拒收（' + response.status + '），已回退直发'
        try { await response.arrayBuffer() } catch { /* 丢弃失败不影响回退 */ }
        return undefined
      }
      return { response, rid }
    } catch (err) {
      // 回环请求失败（还没拿到任何响应头）：这条回环**没有**出去过，回退到原始直发是安全的。
      pending.delete(rid)
      stats.fallback += 1
      stats.lastError = '回环请求失败（已回退直发）：' + describeError(err)
      return undefined
    }
  }

  /**
   * 返回腿：把 bili 回的那一腿丢掉，改用上游**逐字节原文**流式交回 adapter。
   *
   * adapter 消费的是 `response.body` 上的 Anthropic 帧，而 bili 的返回腿只透传 OpenAI
   * `data:` 帧；把 OpenAI 帧猜回 Anthropic 帧会丢 `message_start` 的 usage、`thinking`
   * 块与流内 `error` 帧 —— 所以压缩只作用于上行，下行零损耗。
   *
   * @param {Response} response bili 返回的 Response
   * @param {string} rid 本次请求的回环 id
   * @returns {Promise<Response>} 上游原文；取不到时是入参本身
   */
  const rebuildReturnLeg = async (response, rid) => {
    if (typeof rid !== 'string' || rid.length === 0) return response
    // 先把 bili 那一腿读完并丢弃：不消费会让这条连接挂到 GC。
    void response.arrayBuffer().catch(() => { /* 丢弃失败不影响回程 */ })
    const entry = await waitForLeg(rid)
    if (entry === null || entry.leg === null) {
      stats.returnLeg.missing += 1
      stats.lastError = '返回腿：上游原文缺失（rid=' + rid + '）'
      return response
    }
    const leg = entry.leg
    stats.returnLeg.restored += 1
    const stream = new ReadableStream({
      start(controller) {
        const push = (chunk) => { try { controller.enqueue(chunk) } catch { /* 已被取消 */ } }
        for (const chunk of leg.chunks) push(chunk)
        if (leg.done) { try { controller.close() } catch { /* 已关 */ } return }
        leg.subscribers.push({
          push,
          close: () => { try { controller.close() } catch { /* 已关 */ } },
          fail: (error) => { try { controller.error(error) } catch { /* 已关 */ } },
        })
      },
      cancel() {
        // adapter 放弃这条流（用户点停止）：把上游请求一起断掉。
        try { entry.abort?.() } catch { /* 已经断了 */ }
      },
    })
    const headers = new Headers()
    headers.set('content-type', leg.contentType.length > 0 ? leg.contentType : 'text/event-stream')
    headers.set('cache-control', 'no-cache')
    return new Response(stream, { status: leg.status, statusText: leg.statusText, headers })
  }

  /**
   * 等某条 rid 的上游响应头到位（leg 建立）。
   * @param {string} rid 回环 id
   * @returns {Promise<object|null>} pending 条目；等不到则为 null
   */
  const waitForLeg = async (rid) => {
    const deadline = Date.now() + LEG_WAIT_MS
    for (;;) {
      const entry = pending.get(rid)
      if (entry === undefined) return null
      if (entry.leg !== null) return entry
      if (Date.now() >= deadline) return null
      await new Promise((resolve) => { setTimeout(resolve, 50) })
    }
  }

  /**
   * 上行腿分派：有渠道 fetcher 就用它，否则用 node:https 直发。
   *
   * 为什么要优先渠道 fetcher：它自带 adapter 配置的**渠道代理 / 隔离连接池 / 国际站
   * X-Forwarded-For**，用 node:https 直发等于把这些部署条件全丢掉（只能接管直连站，
   * 这正是旧实现的覆盖天花板）。fetcher 抛错（还没拿到响应头）时回落 node:https。
   *
   * @param {object} entry pending 条目
   * @param {object} payload 回填后的 Anthropic body
   * @param {http.ServerResponse} res 回给 bili 的响应
   * @param {number} [redirects] 已跟随的重定向次数
   * @returns {void}
   */
  const forward = (entry, payload, res, redirects = 0) => {
    if (typeof entry.base === 'function') {
      void forwardViaFetcher(entry, payload, res, redirects)
      return
    }
    forwardViaNode(entry, payload, res, redirects)
  }

  /**
   * 用 adapter 自己的 fetcher 发上行腿（渠道代理 / 隔离传输都在这一层）。
   *
   * ⚠️ 整段跑在 LEG_SCOPE 里：万一某个 fetcher 内部又调到了本包装，那条请求会原样
   * 透传，绝不会再折一次（递归保护）。
   *
   * @param {object} entry pending 条目
   * @param {object} payload 回填后的 Anthropic body
   * @param {http.ServerResponse} res 回给 bili 的响应
   * @param {number} [redirects] 已跟随的重定向次数
   * @returns {Promise<void>} 完成即表示这条腿已写完（或已回退）
   */
  const forwardViaFetcher = async (entry, payload, res, redirects = 0) => {
    let target = null
    try { target = new URL(entry.url) } catch (err) {
      stats.lastError = '上游 URL 不可用：' + describeError(err)
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'minimax_shim_url', message: stats.lastError } }))
      return
    }
    let body = ''
    try { body = JSON.stringify(payload) } catch (err) {
      stats.lastError = 'minimax body 序列化失败：' + describeError(err)
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'minimax_shim_body', message: stats.lastError } }))
      return
    }
    const controller = new AbortController()
    entry.abort = () => controller.abort()
    if (entry.signal !== undefined && entry.signal !== null && typeof entry.signal.addEventListener === 'function') {
      entry.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }
    res.on('close', () => controller.abort())
    let response = null
    try {
      const init = {
        method: 'POST',
        headers: headersForUpstream(entry.headers, Buffer.byteLength(body, 'utf8')),
        body,
        signal: controller.signal,
        ...(entry.redirect === undefined ? {} : { redirect: entry.redirect }),
      }
      const base = entry.base
      response = await LEG_SCOPE.run(true, () => base.call(entry.baseThis, entry.url, init))
    } catch (err) {
      stats.legFetcherFailures += 1
      stats.lastError = '上行腿（渠道 fetcher）没拿到响应头，回落 node:https：' + describeError(err)
      // 还没拿到任何响应头 ⇒ 这条腿一个字节都没回给 bili，回落到直发是安全的。
      forwardViaNode(entry, payload, res, redirects)
      return
    }
    const status = response.status
    const contentType = String(response.headers.get('content-type') ?? '')
    const location = String(response.headers.get('location') ?? '')
    if (status >= 300 && status < 400 && location !== '' && entry.redirect !== 'manual' && redirects < MAX_REDIRECTS) {
      // 与 node 腿同语义：自己跟随并**原样带上请求头**（跨 origin 跟随会剥 Authorization）。
      try { await response.arrayBuffer() } catch { /* 丢弃失败不影响跟随 */ }
      try { entry.url = new URL(location, target).href } catch { /* 保持原 URL，下面照常回错 */ }
      forward(entry, payload, res, redirects + 1)
      return
    }
    const leg = {
      status,
      statusText: response.statusText,
      contentType,
      chunks: [],
      done: false,
      subscribers: [],
    }
    entry.leg = leg
    const settle = () => {
      if (leg.done) return
      leg.done = true
      for (const sub of leg.subscribers.splice(0)) {
        try { sub.close() } catch { /* 订阅者已走 */ }
      }
    }
    const pushLeg = (chunk) => {
      leg.chunks.push(chunk)
      for (const sub of leg.subscribers) {
        try { sub.push(chunk) } catch { /* 订阅者已走 */ }
      }
    }
    /** 上游没给正文（204 / HEAD 之类）：直接收尾。 */
    if (response.body === null) {
      settle()
      if (!res.headersSent) {
        res.writeHead(status, headersForClient(response.headers))
        res.end()
      }
      return
    }
    const reader = response.body.getReader()
    try {
      if (status < 200 || status >= 300 || !contentType.includes('text/event-stream')) {
        // 非 SSE / 非 2xx 原样回给 bili：那是上游的错误体，伪造事件流会把真实错误码盖掉。
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done === true) break
          if (chunk.value !== undefined) pushLeg(Buffer.from(chunk.value))
        }
        settle()
        if (!res.headersSent) {
          const outHeaders = headersForClient(response.headers)
          // manual 模式下 3xx 要给上游自己判（minimax 国际站的 georoute 就靠 location）。
          if (status >= 300 && status < 400 && location !== '') outHeaders.location = location
          res.writeHead(status, outHeaders)
          res.end(Buffer.concat(leg.chunks))
        }
        return
      }
      // ⚠️ **响应头必须立刻发**：攒完整段再回包会让 bili 的 first-byte 看门狗与 adapter
      // 的首字超时在整整一轮生成里收不到任何字节（豆包 shim 实测：三个请求各挂 180 秒）。
      const outHeaders = headersForClient(response.headers)
      outHeaders['content-type'] = 'text/event-stream'
      res.writeHead(status, outHeaders)
      const folder = createAnthropicSseFolder(entry.model)
      const decoder = new TextDecoder()
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done === true) break
        if (chunk.value === undefined) continue
        const bytes = Buffer.from(chunk.value)
        pushLeg(bytes)
        const text = decoder.decode(bytes, { stream: true })
        if (text.length === 0) continue
        const out = folder.push(text)
        if (out.length === 0) continue
        if (!res.write(out)) await new Promise((resolve) => { res.once('drain', resolve) })
      }
      settle()
      if (folder.state.error !== null) {
        stats.lastUpstreamErrorMessage = String(folder.state.error.message ?? '').slice(0, 200)
      }
      stats.returnLeg.foldedChars = folder.state.text.length
      res.end(folder.flush())
    } catch (err) {
      stats.lastError = '上行腿读流失败：' + describeError(err)
      settle()
      // 头已经发出去（SSE 已开始）就只能断开：此处补终止帧反而会伪造成功。
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'minimax_shim_upstream', message: stats.lastError } }))
      } else res.destroy()
    } finally {
      try { reader.releaseLock() } catch { /* 已关闭 */ }
    }
  }

  /**
   * 直发上游 minimax（node:https）：建 leg、逐帧折 OpenAI 写回 bili、原文留给 adapter。
   *
   * 仅在 adapter 没有可用渠道 fetcher 时使用：这条路只适合直连站（没有渠道代理）。
   *
   * @param {object} entry pending 条目
   * @param {object} payload 回填后的 Anthropic body
   * @param {http.ServerResponse} res 回给 bili 的响应
   * @param {number} [redirects] 已跟随的重定向次数
   * @returns {void}
   */
  const forwardViaNode = (entry, payload, res, redirects = 0) => {
    let target = null
    try { target = new URL(entry.url) } catch (err) {
      stats.lastError = '上游 URL 不可用：' + describeError(err)
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'minimax_shim_url', message: stats.lastError } }))
      return
    }
    let body = ''
    try { body = JSON.stringify(payload) } catch (err) {
      stats.lastError = 'minimax body 序列化失败：' + describeError(err)
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'minimax_shim_body', message: stats.lastError } }))
      return
    }
    const transport = target.protocol === 'https:' ? https : http
    const request = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : target.port,
      path: target.pathname + target.search,
      method: 'POST',
      headers: headersForUpstream(entry.headers, Buffer.byteLength(body, 'utf8')),
    }, (upstream) => {
      const status = upstream.statusCode === undefined ? 502 : upstream.statusCode
      const contentType = String(upstream.headers['content-type'] ?? '')
      const statusText = upstream.statusMessage === undefined ? '' : upstream.statusMessage
      const location = typeof upstream.headers.location === 'string' ? upstream.headers.location : ''
      if (status >= 300 && status < 400 && location !== '' && redirects < MAX_REDIRECTS) {
        // 跨 origin 跟随会剥掉 Authorization，所以这里自己跟随并**原样带上请求头**。
        upstream.resume()
        try { entry.url = new URL(location, target).href } catch { /* 保持原 URL，下面照常回错 */ }
        forward(entry, payload, res, redirects + 1)
        return
      }
      const isStream = status >= 200 && status < 300 && contentType.includes('text/event-stream')
      const leg = {
        status,
        statusText,
        contentType,
        chunks: [],
        done: false,
        subscribers: [],
      }
      entry.leg = leg
      const settle = () => {
        if (leg.done) return
        leg.done = true
        for (const sub of leg.subscribers.splice(0)) {
          try { sub.close() } catch { /* 订阅者已走 */ }
        }
      }
      const pushLeg = (chunk) => {
        leg.chunks.push(chunk)
        for (const sub of leg.subscribers) {
          try { sub.push(chunk) } catch { /* 订阅者已走 */ }
        }
      }
      if (!isStream) {
        // 非 SSE / 非 2xx 原样回给 bili：那是上游的错误体，伪造事件流会把真实错误码盖掉。
        upstream.on('data', (chunk) => pushLeg(Buffer.from(chunk)))
        upstream.on('end', () => {
          settle()
          if (!res.headersSent) {
            res.writeHead(status, headersForClient(upstream.headers))
            res.end(Buffer.concat(leg.chunks))
          }
        })
        upstream.on('error', (err) => {
          stats.lastError = '上游读流失败：' + describeError(err)
          settle()
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { type: 'minimax_shim_upstream', message: stats.lastError } }))
          } else res.destroy()
        })
        return
      }
      // ⚠️ **响应头必须立刻发**：攒完整段再回包会让 bili 的 first-byte 看门狗与 adapter
      // 的首字超时在整整一轮生成里收不到任何字节（豆包 shim 实测：三个请求各挂 180 秒）。
      const outHeaders = headersForClient(upstream.headers)
      outHeaders['content-type'] = 'text/event-stream'
      res.writeHead(status, outHeaders)
      const folder = createAnthropicSseFolder(entry.model)
      upstream.setEncoding('utf8')
      upstream.on('data', (chunk) => {
        pushLeg(Buffer.from(chunk, 'utf8'))
        const out = folder.push(chunk)
        if (out.length === 0) return
        if (!res.write(out)) { upstream.pause(); res.once('drain', () => upstream.resume()) }
      })
      upstream.on('end', () => {
        settle()
        if (folder.state.error !== null) {
          stats.lastUpstreamErrorMessage = String(folder.state.error.message ?? '').slice(0, 200)
        }
        stats.returnLeg.foldedChars = folder.state.text.length
        res.end(folder.flush())
      })
      upstream.on('error', (err) => {
        stats.lastError = '上游读流失败：' + describeError(err)
        settle()
        // 头已经发出去（SSE 已开始），只能收尾断开：此处补终止帧反而会伪造成功。
        res.destroy()
      })
    })
    request.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
      stats.lastError = '上游 ' + Math.round(UPSTREAM_TIMEOUT_MS / 1000) + ' 秒无完整响应'
      request.destroy(new Error('minimax shim upstream timeout'))
    })
    request.on('error', (err) => {
      stats.lastError = '上游失败：' + describeError(err)
      if (entry.leg === null) {
        entry.leg = { status: 502, statusText: 'Bad Gateway', contentType: 'application/json', chunks: [], done: true, subscribers: [] }
      } else if (!entry.leg.done) {
        entry.leg.done = true
        for (const sub of entry.leg.subscribers.splice(0)) {
          try { sub.fail(err) } catch { /* 订阅者已走 */ }
        }
      }
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'minimax_shim_upstream', message: stats.lastError } }))
      } else res.destroy()
    })
    entry.abort = () => request.destroy()
    if (entry.signal !== undefined && entry.signal !== null && typeof entry.signal.addEventListener === 'function') {
      entry.signal.addEventListener('abort', () => request.destroy(), { once: true })
    }
    res.on('close', () => request.destroy())
    request.end(body)
  }

  /**
   * 还原上游请求头（去掉 hop-by-hop 与 content-length）。
   * @param {unknown} original adapter 给的 headers
   * @param {number} length 正文长度
   * @returns {Record<string, string>} 请求头
   */
  function headersForUpstream(original, length) {
    /** @type {Record<string, string>} */
    const out = {}
    const source = original
    if (typeof Headers !== 'undefined' && source instanceof Headers) {
      source.forEach((value, key) => { out[key.toLowerCase()] = value })
    } else if (Array.isArray(source)) {
      for (let index = 0; index + 1 < source.length; index += 2) {
        out[String(source[index]).toLowerCase()] = String(source[index + 1])
      }
    } else if (isPlainObject(source)) {
      for (const [key, value] of Object.entries(source)) {
        if (typeof value === 'string') out[key.toLowerCase()] = value
        else if (Array.isArray(value)) out[key.toLowerCase()] = value.join(', ')
      }
    }
    delete out['content-length']
    delete out['host']
    delete out['connection']
    delete out['transfer-encoding']
    out['content-length'] = String(length)
    return out
  }

  /**
   * 回给 bili 的响应头（只留必要项）。
   * @param {object} upstreamHeaders 上游响应头
   * @returns {Record<string, string>} 响应头
   */
  function headersForClient(upstreamHeaders) {
    /** @type {Record<string, string>} */
    const out = {}
    for (const key of ['content-type', 'cache-control', 'x-request-id']) {
      const value = upstreamHeaders[key]
      if (typeof value === 'string') out[key] = value
    }
    return out
  }

  /** 接住压缩后的明文请求：还原 Anthropic body → 直发上游 → 存原文 + 回 OpenAI SSE。 */
  const handle = (req, res) => {
    const requestUrl = new URL(req.url === undefined ? '/' : req.url, origin)
    if (req.method !== 'POST' || !requestUrl.pathname.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"error":{"type":"minimax_shim_not_found"}}')
      return
    }
    /** @type {Buffer[]} */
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
        res.end('{"error":{"type":"minimax_shim_rid_expired"}}')
        return
      }
      // 不删条目：adapter 遇到 401 续期 / 换号会原样重发，rid 必须还能命中。
      let body = null
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = null }
      if (body === null) {
        stats.fallback += 1
        stats.lastError = '压缩后的请求体不是 JSON'
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'minimax_shim_body', message: stats.lastError } }))
        return
      }
      const messages = Array.isArray(body.messages) ? body.messages : null
      const gotCount = messages === null ? 0 : messages.length
      const gotChars = messages === null ? 0 : JSON.stringify(messages).length
      const gotContent = messages === null ? 0 : contentCharsOf(messages)
      // 「压缩过」= bili 真的改写了 messages。`compacted` 会被 bili 注入的提示词误导，
      // `folded`（正文真的变短）才是压缩真的发生的证据。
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
      }
      const rebuilt = openAiToAnthropicPayload(entry.payload, body)
      if (!rebuilt.ok) {
        // 还原不出合法的 Anthropic 序列：这一轮**不压缩**，用原始 body 直发。宁可少压一次，
        // 也不能把一个会被上游 400 的消息序列发出去。
        stats.rebuildFallback += 1
        stats.lastError = '还原失败（这一轮改用原始 body 直发）：' + rebuilt.reason
        stats.forwarded += 1
        stats.lastAt = Date.now()
        forward(entry, entry.payload, res)
        return
      }
      stats.forwarded += 1
      stats.lastAt = Date.now()
      forward(entry, rebuilt.payload, res)
    })
  }

  return { origin, prepare, handle, rebuildReturnLeg, pending, stats, waitForLeg }
}

/* ==================== 四层：生命周期 ==================== */

/**
 * 收集注册表里的活 adapter。
 * @param {object} ctx Cordis 上下文
 * @param {Set<string>|null} [providers] 裸 id 白名单；空 = 全部
 * @returns {{adapters: Array<{id: string, adapter: object, registration: object|null}>, notes: string[], registeredIds: string[]}} 收集结果
 */
function collectAdapters(ctx, providers) {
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
    if (!isShimProvider(id, providers)) continue
    let registration = null
    try { registration = registry.get?.(id) ?? null } catch { registration = null }
    const adapter = registration === null || registration === undefined ? null : (registration.adapter ?? registration)
    if (adapter === null || !isPlainObject(adapter)) { notes.push(id + ' 取不到 adapter'); continue }
    // 会话接缝装在注册表最外层：优先持有可替换 adapter 字段的注册表项，
    // 绝不拿原始 adapter 当 holder 回写方法。
    const replaceable = registration !== adapter && isPlainObject(registration)
    adapters.push({ id, adapter, registration: replaceable ? registration : null })
  }
  if (adapters.length === 0) {
    notes.push('注册表里没有可接管的 adapter（已判定 ' + registeredIds.length + ' 个键）')
  }
  return { adapters, notes, registeredIds }
}

/**
 * 启动 minimax 压缩 shim。同端口重复调用是**热替换**：端口、已装的包装与计数保持不动。
 *
 * @param {{ctx: object, logger?: object, port?: number, hosts?: string[]}} options 启动参数
 * @returns {Promise<{status: () => object, stop: () => Promise<void>}>} 句柄；stop 幂等
 */
export async function startMinimaxCompressShim(options) {
  const opts = options === undefined || options === null ? {} : options
  const ctx = opts.ctx
  const logger = opts.logger
  const port = Number.isInteger(opts.port) && opts.port > 0 && opts.port < 65536 ? opts.port : 47041
  const info = (text) => { if (logger !== null && logger !== undefined && typeof logger.info === 'function') logger.info(text) }
  const warn = (text) => { if (logger !== null && logger !== undefined && typeof logger.warn === 'function') logger.warn(text) }
  const hosts = new Set(DEFAULT_UPSTREAM_HOSTS)
  if (Array.isArray(opts.hosts)) {
    for (const host of opts.hosts) {
      if (typeof host === 'string' && host.trim() !== '') hosts.add(host.trim().toLowerCase())
    }
  }
  /**
   * 接管范围：裸 id 白名单；空 = **全部**渠道（判据在端点上，见 `isAnthropicMessagesUrl`）。
   * @type {Set<string>|null}
   */
  const providers = Array.isArray(opts.providers) && opts.providers.length > 0
    ? new Set(opts.providers
      .filter((id) => typeof id === 'string' && id.trim() !== '')
      .map((id) => bareProvider(id.trim())))
    : null

  /**
   * 接管范围是否**只**看端点（默认 true）：Anthropic Messages 出现在哪个域名都折成 OpenAI。
   * `config.anthropicShimStrictHosts: true` 时退回旧行为（只接管 hosts 名单内的直连站）。
   */
  const allowAllHosts = opts.allowAllHosts !== false

  const previous = globalThis[STATE_KEY]
  const samePortSlot = previous !== undefined && previous.port === port
  const stats = samePortSlot && previous.stats !== undefined
    ? previous.stats
    : {
        enabled: true, installed: true, effective: false, port,
        intercepted: 0, forwarded: 0, compacted: 0, folded: 0, fallback: 0, rebuildFallback: 0,
        lastError: null, lastAt: null, lastExchange: null, targets: [], notes: [], pendingCount: 0,
        lastUpstreamErrorMessage: null,
        // 新增计数：上行腿是否真的走了渠道 fetcher、窗口上报是否成功。
        legFetcherFailures: 0, runtimeInfoSent: 0, runtimeInfoFailed: 0,
      }
  for (const key of ['intercepted', 'forwarded', 'compacted', 'folded', 'fallback', 'rebuildFallback', 'legFetcherFailures', 'runtimeInfoSent', 'runtimeInfoFailed']) {
    if (typeof stats[key] !== 'number') stats[key] = 0
  }
  if (!isPlainObject(stats.returnLeg)) stats.returnLeg = { restored: 0, missing: 0, foldedChars: 0 }
  for (const key of ['restored', 'missing', 'foldedChars']) {
    if (typeof stats.returnLeg[key] !== 'number') stats.returnLeg[key] = 0
  }
  stats.enabled = true
  stats.installed = true
  stats.port = port
  stats.hosts = [...hosts]

  const impl = createImpl({
    port,
    stats,
    hosts,
    allowAllHosts,
    pending: previous !== undefined && previous.impl !== undefined ? previous.impl.pending : null,
  })

  /** 每个 adapter 实例只包一次 fetcherFor，记下原始实现以便还原。 */
  const samePort = samePortSlot && previous.server !== undefined
  const wrapped = samePort && previous.wrapped instanceof WeakMap ? previous.wrapped : new WeakMap()
  const token = samePort && previous.token !== undefined ? previous.token : {}
  /** 已装包装的记录（WeakMap 不可枚举，stop() 要靠它还原）。 */
  const wrappedList = samePort && Array.isArray(previous.wrappedList) ? previous.wrappedList : []
  /** 已装包装的 adapter 数（WeakMap 不可枚举）。 */
  let wrappedCount = samePort && typeof previous.wrappedCount === 'number' ? previous.wrappedCount : 0
  /** 原 adapter → 注册表里实际使用的会话包装器（幂等，跨热替换沿用）。 */
  const seamed = samePort && previous.seamed instanceof WeakMap ? previous.seamed : new WeakMap()
  /** 会话包装器 → 原 adapter；rebind 时据此识别已经装过的包装器，避免叠层。 */
  const seamSource = samePort && previous.seamSource instanceof WeakMap ? previous.seamSource : new WeakMap()

  /**
   * 把一个原始 fetcher 包成「Anthropic Messages 走压缩腿、其余原样透传」。
   * @param {Function} base 原始 fetcher
   * @returns {Function} 包装后的 fetcher
   */
  const makeWrappedFetcher = (base) => {
    const wrappedFetcher = async function mfMinimaxShimFetcher(input, init) {
      // 上行腿内部又绕回本包装（替身 / 代理装配）：原样透传，绝不二次折叠。
      if (LEG_SCOPE.getStore() === true) return base.call(this, input, init)
      const url = typeof input === 'string'
        ? input
        : isPlainObject(input) && typeof input.url === 'string' ? input.url : String(input)
      const requestMethod = isPlainObject(input) && typeof input.method === 'string' ? input.method : undefined
      const method = isPlainObject(init) && typeof init.method === 'string' ? init.method : requestMethod
      // 端点判断放最前面：拉目录、刷新凭据、签到都走同一个 fetcher，不能被接管。
      if (!isAnthropicMessagesUrl(url)) return base.call(this, input, init)
      if (method === undefined || method.toUpperCase() !== 'POST') return base.call(this, input, init)
      const slot = globalThis[STATE_KEY]
      const current = slot !== undefined && slot.impl !== undefined ? slot.impl : impl
      let taken = undefined
      try {
        taken = await current.prepare(this, url, init, base, this)
      } catch (err) {
        // prepare 只在「回环请求本身失败」时抛：那是网络层错误，必须让 adapter 走它的
        // 传输层重试与换号，不能在这里吞掉。
        current.stats.fallback += 1
        current.stats.lastError = 'portal 透传：' + describeError(err)
        throw err
      }
      if (taken === undefined || taken === null) return base.call(this, input, init)
      return current.rebuildReturnLeg(taken.response, taken.rid)
    }
    wrappedFetcher.__mfMinimaxShimWrapped = true
    return wrappedFetcher
  }

  /**
   * 在 `next()` 的那一刻把 `{sessionId, model}` 播进 REQUEST_SCOPE。
   *
   * 为什么必须包方法而不只是 fetcher：会话 id 只出现在 adapter 的调用参数里，而出站头里
   * 没有任何会话标识。没有它，回环请求落到 bili 就是一条匿名会话，同一个对话的折叠账本
   * 会被劈成两份（Anthropic 侧 / openai 侧各折各的）。
   *
   * 只认「末参是对象且带 sessionId」这一种形状；不认识就原样调用，绝不改造参数。
   *
   * @param {unknown} options 调用参数
   * @param {() => unknown} open 实际发起调用
   * @returns {unknown} 原返回值（异步可迭代时套一层上下文包装）
   */
  const runScoped = (options, open) => {
    const store = contextStoreOf(options)
    if (store === null) return open()
    const result = REQUEST_SCOPE.run(store, open)
    if (result !== null && typeof result === 'object' && typeof result[Symbol.asyncIterator] === 'function') {
      return scopeAsyncIterable(result, store)
    }
    return result
  }

  /**
   * 给一个 adapter 套上会话播种代理，返回代理本身，**不写回 adapter 的任何方法**。
   *
   * Providers Hub 与模型前缀门面都用 Proxy 暴露 `stream`：前者在每次读取时转发
   * `target.stream`，后者把动态绑定结果按属性名缓存。若在这里执行 `adapter.stream = seam`，
   * 写入会穿透 Proxy 改掉底层方法；下一次解析又会得到 `seam` 自己，形成
   * `seam → 门面 → seam` 的同步无限递归（RangeError: Maximum call stack size exceeded，
   * 请求还没到 fetcher 就栈溢出）。所以会话播种只能装在**注册表最外层**的独立代理上。
   *
   * 宿主生产路径走 `prepareCall()` 返回的 `call.stream`，因此该代理也必须包装
   * `prepareCall` 的返回值；只包顶层 `stream` 会静默漏掉会话身份与拦截统计。
   *
   * @param {object} adapter 原 adapter
   * @returns {object} 会话播种代理
   */
  const createSessionSeamProxy = (adapter) => {
    const methodSeams = new Map()
    for (const key of ['stream', 'send']) {
      let original = null
      try { original = adapter[key] } catch { original = null }
      if (typeof original !== 'function' || original.__mfMinimaxShimSeam === true) continue
      const seam = function (...args) {
        return runScoped(args[0], () => Reflect.apply(original, adapter, args))
      }
      seam.__mfMinimaxShimSeam = true
      seam.__mfMinimaxShimOriginal = original
      methodSeams.set(key, seam)
    }

    let originalPrepareCall = null
    try { originalPrepareCall = adapter.prepareCall } catch { originalPrepareCall = null }
    const preparedCall = typeof originalPrepareCall === 'function'
      ? async function (...args) {
          const call = await Reflect.apply(originalPrepareCall, adapter, args)
          if (call === null || typeof call !== 'object' || typeof call.stream !== 'function') return call
          const innerStream = call.stream
          return {
            ...call,
            stream: (options) => runScoped(options, () => Reflect.apply(innerStream, call, [options])),
          }
        }
      : null

    const bound = new Map()
    const bindMethod = (prop) => {
      let value = bound.get(prop)
      if (value === undefined) {
        value = Reflect.get(adapter, prop, adapter)
        if (typeof value === 'function') value = value.bind(adapter)
        bound.set(prop, value)
      }
      return value
    }

    return new Proxy(adapter, {
      get(target, prop) {
        if (typeof prop === 'string' && methodSeams.has(prop)) return methodSeams.get(prop)
        if (prop === 'prepareCall' && preparedCall !== null) return preparedCall
        return bindMethod(prop)
      },
    })
  }

  /**
   * 把会话代理装到注册表项上；已有的代理复用，不重复叠层。
   * @param {object|null} registration 注册表项（其 adapter 字段可替换）
   * @param {object} adapter 原 adapter
   * @returns {boolean} 是否已就位
   */
  const installSessionSeams = (registration, adapter) => {
    if (registration === null || !isPlainObject(registration)) return false
    let wrapper = seamed.get(adapter)
    if (wrapper === undefined) {
      wrapper = createSessionSeamProxy(adapter)
      seamed.set(adapter, wrapper)
      seamSource.set(wrapper, adapter)
    }
    if (registration.adapter === wrapper) return true
    if (registration.adapter !== adapter) {
      stats.notes.push('注册表项已被其他包装器占用，未装会话接缝')
      return false
    }
    try {
      registration.adapter = wrapper
    } catch (err) {
      stats.notes.push('装会话包装器失败：' + describeError(err))
      return false
    }
    wrappedList.push({ kind: 'adapter', holder: registration, key: 'adapter', original: adapter, portal: wrapper })
    return true
  }

  /**
   * 包一个 adapter。返回 false 表示这次没有新装。
   *
   * 接缝按优先级试三种，覆盖所有「请求最终经过一个可替换 fetcher」的装配方式：
   *  1. 实例方法 `fetcherFor(accountId)` —— minimax 这类要按账号现取出口的适配器；
   *  2. `options.fetchImpl` —— 多数适配器的对话腿（`this.options.fetchImpl ?? fetch`）；
   *  3. `options.fetchFor(accountId)` —— 按账号返回 fetcher 的工厂。
   * 三种都没有的适配器**不接管**（结构不认识就别乱碰），原因写进 /status。
   *
   * @param {{id: string, adapter: object, registration: object|null}} item 注册表条目
   * @returns {boolean} 本次是否新装了包装
   */
  const wrapAdapter = (item) => {
    const adapter = item.adapter
    // 已经是本 shim 的会话代理：下一轮 rebind 只需登记，不能再套一层。
    if (seamSource.has(adapter)) return false
    // fetcher 已包过但注册表换回了原 adapter（例如被其他层重建）：只补会话代理。
    if (wrapped.has(adapter)) {
      installSessionSeams(item.registration ?? null, adapter)
      return false
    }
    if (item.registration === null || item.registration === undefined) {
      stats.notes.push(item.id + ' 注册表项不可替换，无法安装会话接缝，不接管')
      return false
    }
    let options = null
    try { options = adapter.options } catch { options = null }

    // 1) fetcherFor
    let original = null
    try { original = adapter.fetcherFor } catch { original = null }
    if (typeof original === 'function') {
      if (original.__mfMinimaxShimPortal !== undefined && typeof original.__mfMinimaxShimOriginal === 'function') {
        original = original.__mfMinimaxShimOriginal
      }
      /**
       * 包装后的 fetcherFor：返回一个被包过的 fetcher。
       * @param {string} accountId 账号 id
       * @returns {Function} fetcher
       */
      const portal = function mfMinimaxShimPortal(accountId) {
        const base = original.call(this, accountId)
        if (typeof base !== 'function') return base
        return makeWrappedFetcher(base)
      }
      portal.__mfMinimaxShimPortal = token
      portal.__mfMinimaxShimOriginal = original
      try {
        adapter.fetcherFor = portal
      } catch (err) {
        stats.notes.push(item.id + ' 装 fetcherFor 包装失败：' + describeError(err))
        return false
      }
      const record = { kind: 'fetcherFor', holder: adapter, key: 'fetcherFor', original, portal }
      wrapped.set(adapter, record)
      wrappedList.push(record)
      wrappedCount += 1
      installSessionSeams(item.registration, adapter)
      return true
    }

    if (!isPlainObject(options)) {
      stats.notes.push(item.id + ' 既没有 fetcherFor 也没有 options（结构不认识），不接管')
      return false
    }

    // 2) options.fetchImpl
    let base = null
    try { base = options.fetchImpl } catch { base = null }
    if (typeof base === 'function') {
      if (base.__mfMinimaxShimWrapped === true) return false
      const portal = makeWrappedFetcher(base)
      const hadOwn = Object.prototype.hasOwnProperty.call(options, 'fetchImpl')
      try { options.fetchImpl = portal } catch (err) {
        stats.notes.push(item.id + ' 装 fetchImpl 包装失败：' + describeError(err))
        return false
      }
      const record = { kind: 'option', holder: options, key: 'fetchImpl', original: base, portal, hadOwn }
      wrapped.set(adapter, record)
      wrappedList.push(record)
      wrappedCount += 1
      installSessionSeams(item.registration, adapter)
      return true
    }

    // 3) options.fetchFor
    let factory = null
    try { factory = options.fetchFor } catch { factory = null }
    if (typeof factory === 'function') {
      if (factory.__mfMinimaxShimPortal !== undefined && typeof factory.__mfMinimaxShimOriginal === 'function') {
        factory = factory.__mfMinimaxShimOriginal
      }
      /**
       * 包装后的 fetchFor 工厂。
       * @param {string} accountId 账号 id
       * @returns {Function} fetcher
       */
      const portal = function mfMinimaxShimFetchFor(accountId) {
        const base = factory.call(this, accountId)
        if (typeof base !== 'function') return base
        return makeWrappedFetcher(base)
      }
      portal.__mfMinimaxShimPortal = token
      portal.__mfMinimaxShimOriginal = factory
      const hadOwn = Object.prototype.hasOwnProperty.call(options, 'fetchFor')
      try { options.fetchFor = portal } catch (err) {
        stats.notes.push(item.id + ' 装 fetchFor 包装失败：' + describeError(err))
        return false
      }
      const record = { kind: 'option', holder: options, key: 'fetchFor', original: factory, portal, hadOwn }
      wrapped.set(adapter, record)
      wrappedList.push(record)
      wrappedCount += 1
      installSessionSeams(item.registration, adapter)
      return true
    }

    stats.notes.push(item.id + ' 没有 fetcherFor / options.fetchImpl / options.fetchFor，不接管')
    return false
  }

  /** 按注册表现状装/补包装。 */
  const rebind = () => {
    const { adapters, notes } = collectAdapters(ctx, providers)
    const targets = []
    for (const item of adapters) {
      if (wrapAdapter(item)) targets.push(item.id)
      else if (!targets.includes(item.id)) targets.push(item.id)
    }
    stats.targets = targets
    stats.notes = notes
    stats.effective = targets.length > 0 && wrappedCount > 0
    stats.pendingCount = impl.pending.size
  }

  // 监听：换端口时先让旧实例退场，成功之后再接管。
  const server = http.createServer((req, res) => {
    const slot = globalThis[STATE_KEY]
    const current = slot !== undefined && slot.impl !== undefined ? slot.impl : impl
    try {
      current.handle(req, res)
    } catch (err) {
      current.stats.lastError = 'shim 处理失败：' + describeError(err)
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"error":{"type":"minimax_shim_internal"}}')
      } else res.destroy()
    }
  })
  server.requestTimeout = 0
  server.headersTimeout = 0
  server.keepAliveTimeout = 65_000

  const listening = await new Promise((resolve) => {
    server.once('error', (err) => {
      stats.lastError = '监听 127.0.0.1:' + port + ' 失败：' + describeError(err)
      warn('[model-failover] minimax 压缩 shim 监听失败：' + stats.lastError)
      resolve(false)
    })
    server.listen(port, '127.0.0.1', () => resolve(true))
  })

  const slot = {
    port,
    stats,
    impl,
    server: listening ? server : undefined,
    wrapped,
    wrappedList,
    seamed,
    seamSource,
    allowAllHosts,
    get wrappedCount() { return wrappedCount },
    token,
    rebindTimer: null,
  }
  globalThis[STATE_KEY] = slot

  rebind()
  if (listening) {
    slot.rebindTimer = setInterval(rebind, REBIND_INTERVAL_MS)
    if (typeof slot.rebindTimer.unref === 'function') slot.rebindTimer.unref()
    if (stats.effective === true) {
      info(`[model-failover] minimax 压缩 shim 就绪：127.0.0.1:${port} 已接管 ${stats.targets.join('/')}（历史按 openai wire 经 bili 压缩后还原成 Anthropic 直发上游）`)
    } else {
      warn(`[model-failover] minimax 压缩 shim 未接管任何 adapter：${stats.notes.join('; ') || '未知原因'}（minimax 请求仍按未压缩直发）`)
    }
  }

  let stopped = false
  return {
    /** @returns {object} 现场状态 */
    status: () => ({
      ...stats,
      listening,
      pendingCount: impl.pending.size,
      hosts: [...hosts],
      allowAllHosts,
      providers: providers === null ? 'all' : [...providers],
    }),
    /** @returns {Promise<void>} 幂等 */
    stop: async () => {
      if (stopped) return
      stopped = true
      const current = globalThis[STATE_KEY]
      if (current === slot) {
        if (slot.rebindTimer !== null) clearInterval(slot.rebindTimer)
        slot.rebindTimer = null
      }
      // 还原包装：只动「还挂着我这份令牌」的槽位。kind='adapter' 还原注册表项，
      // 其余还原 fetcher/options；原 adapter 的 stream/send 从未被改写。
      for (const record of wrappedList) {
        try {
          // 前缀门面 Proxy 的 get 可能命中更早缓存的绑定函数；自有属性描述符
          // 仍直达真正被改写的 target，用它确认这处包装还属于本 shim。
          const own = Object.getOwnPropertyDescriptor(record.holder, record.key)
          const current = own !== undefined && 'value' in own ? own.value : record.holder[record.key]
          if (current !== record.portal) continue
          if (record.kind === 'option' && record.hadOwn !== true) delete record.holder[record.key]
          else record.holder[record.key] = record.original
        } catch { /* adapter 已经不在了 */ }
      }
      wrappedList.length = 0
      if (current === slot) delete globalThis[STATE_KEY]
      if (listening) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { server.closeAllConnections?.() } catch { /* 旧运行时没有这个方法 */ }
            resolve()
          }, STOP_GRACE_MS)
          if (typeof timer.unref === 'function') timer.unref()
          server.close(() => { clearTimeout(timer); resolve() })
        })
      }
    },
  }
}

/**
 * 通用名：这一层现在按**端点**接管所有 Anthropic Messages 请求（minimax 只是它的第一个
 * 用户）。旧名字 {@link startMinimaxCompressShim} 继续可用。
 */
export const startAnthropicWireShim = startMinimaxCompressShim
