/**
 * qoder 压缩旁路 shim —— 让 qoder/qodercn 的 WASM 加密端点也能吃到
 * billion-context（bili）的压缩。
 *
 * 背景：bili 只压缩它认得的协议路径（/chat/completions、/v1/messages…）。
 * qoder 真实推理走 /algo/api/v2/.../agent_chat_generation，请求体被 WASM 加密、
 * Authorization 是 COSY 签名，bili 既认不出路径、也无法解析请求体，只能原样直发，
 * 于是这些会话拿不到任何压缩。
 *
 * 做法（把「加密」这一步挪到压缩之后）：
 *   1. 截住 adapter 的 QoderEncryptedInfer#prepareInfer（明文 ask 在这里，加密器也在这里）；
 *   2. 不返回加密请求，而返回一个**明文 OpenAI 请求**，指向本机 shim，路径以
 *      /chat/completions 结尾 —— bili 会认它、压缩它，再转发回本机 shim；
 *   3. shim 拿压缩后的 messages 重建 ask，用**真正的** prepareInfer 加密，
 *      直接发往 qoder 上游（绕开 bili，避免二次改写）；
 *   4. 上游的 qoder SSE 原样穿回 adapter —— 响应方向不需要任何翻译。
 *
 * 因此只有请求方向变了：明文进 bili，密文出进程。任何一步出问题都退回原行为，
 * 不会让 qoder 彻底不可用。
 */

const PENDING_TTL_MS = 120_000
/**
 * 归还 wasm 上下文前的宽限期。
 *
 * adapter 遇到 409 `duplicate_request`（`qoder-adapter.js` 的 `duplicateRetried`
 * 分支）会 `continue` 重发**同一条加密请求** —— 也就是同一个 rid 第二次打进来。
 * 若第一次转发后就 free 掉 context，那次重发必然撞上已释放的实例：wasm 直接
 * trap，本 shim 回 502，adapter 把它归成不可重试的失败。所以释放推迟一小段，
 * 期间同一条 rid 再进来还能正常重新加密。
 */
const RELEASE_GRACE_MS = 5_000
const PENDING_MAX = 256

/**
 * 本 shim 接管的渠道（裸 id）。
 *
 * 与 host.mjs 的 QODER_SHIM_PROVIDERS 同源，这里单独列一份而不是从 host 导入：
 * host 是异步动态 import 本模块，反向 import host 会形成循环，且 shim 也允许被
 * 单独启动（调试用）。两份名单要一起改。
 */
const SHIM_PROVIDER_IDS = new Set(['qoder', 'qodercn'])
/**
 * 从 llm 注册表挑出本 shim 接管的 adapter（纯函数，便于离线自检）。
 *
 * 每个插件都有自己的 provider 前缀（ofm- / caa- / cq- …），所以**同一个裸名会有多个
 * 同时在线**：ofm-qoder 由 dsh-our-free-model 注册（走它内联进 pack.js 的那份加密器），
 * caa-qoder 由 dsh-providers-hub（旧名 dsh-codearts-auth）注册（走它自己 lib/qoder-wasm.js 的另一份拷贝）——
 * 两份是**不同的类**。本 shim 的整套设计是「给真正在跑的那份 adapter 的类原型打
 * prepareInfer 补丁 + 给每个活 adapter 装 fetchImpl 传送门」（见下面的排障注释：多份
 * 拷贝时只有活的那个打上才算数），所以这里必须**逐个全收**，只挑一条会漏掉另一条，
 * 而 /status 仍会显示已接管。
 *
 * 顺序：先按 SHIM_PROVIDER_IDS 的裸名顺序（qoder 在 qodercn 前），同名内保持注册表
 * 的枚举顺序。登记的是注册表里的原 id：它既是补丁的落点，也是 /status 的诊断标签，
 * 不该被改写。
 *
 * @param {Map<string, object> | null | undefined} registry llm 的 adapter 注册表。
 * @returns {{ adapters: Array<{ id: string, adapter: object }>, missing: string[], registeredIds: string[] }}
 *   adapters 为全部命中的 (注册表 id, adapter) 对（一个注册表 id 一条）；
 *   missing 为注册表里**一条都没命中**的裸名；registeredIds 为注册表里的全部键（诊断用）。
 */
export function collectShimRegistrations(registry) {
  /** @type {string[]} */
  const registeredIds = []
  if (registry !== null && registry !== undefined && typeof registry.forEach === 'function') {
    try { registry.forEach((_value, key) => registeredIds.push(String(key))) } catch { /* 注册表不可枚举时按无 adapter 处理 */ }
  }
  // 裸名 -> 该裸名在注册表里的全部 id（保持枚举顺序）。多前缀下同名会有多条。
  /** @type {Map<string, string[]>} */
  const idsByBare = new Map()
  for (const registered of registeredIds) {
    const bare = bareProvider(registered)
    if (!SHIM_PROVIDER_IDS.has(bare)) continue
    const bucket = idsByBare.get(bare)
    if (bucket === undefined) idsByBare.set(bare, [registered])
    else bucket.push(registered)
  }
  /** @type {Array<{ id: string, adapter: object }>} */
  const adapters = []
  /** @type {string[]} */
  const missing = []
  for (const bare of SHIM_PROVIDER_IDS) {
    const ids = idsByBare.get(bare)
    if (ids === undefined) { missing.push(bare); continue }
    let hit = false
    for (const id of ids) {
      let reg = null
      try { reg = registry.get?.(id) ?? null } catch { reg = null }
      const adapter = reg === null || reg === undefined ? null : (reg.adapter ?? reg)
      if (adapter === null) continue
      hit = true
      adapters.push({ id, adapter })
    }
    // missing 只报「一条都没命中」的裸名：同名多条里坏一条不影响另一条照常接管。
    if (!hit) missing.push(bare)
  }
  return { adapters, missing, registeredIds }
}


/**
 * 认领注入口时的固定 label。
 *
 * 注入口（pack.js 里的 `globalThis.__mfQoderEncryptor = QoderEncryptedInfer`）要等
 * dsh-our-free-model 的 pack 真正 apply 之后才存在，而本插件的 apply 可能更早 ——
 * 宿主冷启动就是这个顺序。一次性读取会把「还没到」误判成「没有」，于是 shim 一直
 * 不接管、qoder 全量上下文直发。所以认领要可重试。
 */
const ADOPT_LABEL = 'pack:__mfQoderEncryptor'
/** 认领重试：1.5s 一拍，最多 400 拍（约 10 分钟），够 cover 宿主冷启动与手动重载。 */
const ADOPT_INTERVAL_MS = 1500
const ADOPT_MAX_TICKS = 400

/**
 * 对账间隔：把「注册表里的活 adapter 是否还挂着我打的补丁」重新核一次。
 *
 * 补丁挂在类原型上，只对**同一份模块拷贝**的实例生效。pack 自更新或 fiber 重启会
 * 重新 import 一个全新的类，旧补丁留在旧原型上，新实例照常加密直发，而 /status 仍
 * 报已接管。10s 是「宿主换拷贝」与「多扫几次注册表」之间的折中：代价是每拍两次
 * Map 查找，不值得更快。
 */
const RECONCILE_INTERVAL_MS = 10000

/**
 * 把 adapter 的 ask 折成 OpenAI chat body（交给 bili 压缩的形状）。
 *
 * ask.history 本身就是 OpenAI 形状的 messages（role/content/tool_calls/tool_call_id），
 * 所以这里只做「加 system + 改字段名」，不做语义转换。
 *
 * @param ask QoderEncryptedInfer.prepareInfer 的入参
 * @returns 可以交给 bili 的 OpenAI 请求体
 */
export function askToOpenAiBody(ask) {
  const messages = []
  if (typeof ask.systemText === 'string' && ask.systemText.length > 0) {
    messages.push({ role: 'system', content: ask.systemText })
  }
  for (const m of Array.isArray(ask.history) ? ask.history : []) {
    if (m === null || typeof m !== 'object') continue
    const msg = { role: m.role, content: m.content }
    if (m.tool_calls !== undefined) msg.tool_calls = m.tool_calls
    if (m.tool_call_id !== undefined) msg.tool_call_id = m.tool_call_id
    messages.push(msg)
  }
  const body = { model: ask.modelKey, stream: true, messages }
  if (Array.isArray(ask.tools) && ask.tools.length > 0) body.tools = ask.tools
  if (ask.maxTokens !== undefined) body.max_tokens = ask.maxTokens
  if (ask.reasoningEffort !== undefined) body.reasoning_effort = ask.reasoningEffort
  return body
}

/**
 * 用压缩后的 OpenAI body 重建 ask：替换 messages / tools / 输出预算 / reasoningEffort，
 * 其余（modelKey、isReasoning、isVl、displayName、business、contextWindow…）
 * 沿用原 ask —— 那些是协议字段，压缩不该动。
 *
 * ⚠️ 除 messages 之外，**bili 还会改写请求的其它部分**，还原时必须听它的：
 *  · `tools`：它会注入/改写工具表（ACP 通道的压缩工具就靠这个让模型认识契约）；
 *    返回**空数组**表示「这一轮不给工具」，要删掉而不是把原工具表发回去；
 *  · 输出预算：它会按窗口夹紧，可能写成 `max_tokens` 或 `max_completion_tokens`；
 *  · `reasoning_effort`：上行时带过去了，回来要听它的。
 *
 * @param ask 原 ask
 * @param body shim 收到的（可能已被压缩的）OpenAI body
 * @returns 新 ask；形状不合法时返回 null，调用方应退回原 ask
 */
export function applyCompressedBody(ask, body) {
  if (body === null || typeof body !== 'object') return null
  if (!Array.isArray(body.messages) || body.messages.length === 0) return null
  let systemText = ask.systemText
  const history = []
  for (const m of body.messages) {
    if (m === null || typeof m !== 'object') return null
    if (typeof m.role !== 'string') return null
    if (m.role === 'system') {
      if (typeof m.content === 'string') systemText = m.content
      continue
    }
    const item = { role: m.role, content: m.content }
    if (m.tool_calls !== undefined) item.tool_calls = m.tool_calls
    if (m.tool_call_id !== undefined) item.tool_call_id = m.tool_call_id
    history.push(item)
  }
  if (history.length === 0) return null
  const next = { ...ask, systemText, history }
  if (Array.isArray(body.tools)) {
    // 非空：以 bili 的工具表为准（它可能注入/改写）；空数组：这轮不给工具，删掉而不是
    // 把原表发回去 —— 「声明了工具但一个都没给」比缺席更含糊（与 trae shim 同口径）。
    if (body.tools.length > 0) next.tools = body.tools
    else delete next.tools
  }
  // 两者都在时以 `max_completion_tokens` 为准：它只在 bili 主动夹紧时出现。都必须 > 0
  // 才采信 —— 0 / 负数会把请求写坏，那不是 bili 的本意。
  const budget = typeof body.max_completion_tokens === 'number' && body.max_completion_tokens > 0
    ? body.max_completion_tokens
    : typeof body.max_tokens === 'number' && body.max_tokens > 0 ? body.max_tokens : undefined
  if (budget !== undefined) next.maxTokens = budget
  if (body.reasoning_effort !== undefined) next.reasoningEffort = body.reasoning_effort
  return next
}

import http from 'node:http'
import https from 'node:https'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// 剥插件前缀（ofm-qoder / caa-qoder → qoder）：本 shim 按裸名认领 adapter，见 provider-prefix.mjs
import { bareProvider } from './provider-prefix.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * 找出 Providers Hub（dsh-providers-hub，旧包名 dsh-codearts-auth）的 qoder-wasm.js：
 * 优先配置，其次从当前 home 下的 profiles/<name>/node_modules 里找。
 * 找不到就返回 null（调用方据此禁用 shim）。
 *
 * @param explicit 显式配置的绝对路径
 * @returns qoder-wasm.js 的绝对路径，或 null
 */
export function resolveQoderWasmPath(explicit) {
  if (typeof explicit === 'string' && explicit.length > 0 && existsSync(explicit)) return explicit
  // <home>/plugins/model-failover-manager → <home>/profiles/<name>/node_modules/...
  for (let dir = HERE, i = 0; i < 5 && dir.length > 3; i += 1, dir = dirname(dir)) {
    const profiles = join(dir, 'profiles')
    if (!existsSync(profiles)) continue
    let entries = []
    try { entries = readdirSync(profiles, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      // 新旧两个包名都找：0.2.0-rc.11 起改名，老 profile 里装的仍是旧名。
      for (const pkg of ['dsh-providers-hub', 'dsh-codearts-auth']) {
        const candidate = join(profiles, entry.name, 'node_modules', pkg, 'lib', 'qoder-wasm.js')
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return null
}



/**
 * 进程级状态槽。放 globalThis 而不是模块作用域：插件重载会重新 import 本模块，
 * 但监听端口、补丁和计数都属于进程本身，必须跨重载存活。
 */
const STATE_KEY = '__mfQoderShim'

/**
 * 挂在加密器实例上的「被推迟的释放」回调。
 *
 * 用 Symbol 而不是普通属性名：实例来自别人的包，普通属性可能与上游字段冲突。
 * 存在即表示本 shim 曾把一次 `dispose()` 推迟到用完为止。
 */
const RELEASE_KEY = Symbol.for('mf.qoder.deferredRelease')

/**
 * 取一条消息的正文文本（字符串或分段数组都摊平成字符串）。
 *
 * @param message 一条 OpenAI message
 * @returns 正文字符串
 */
function contentOf(message) {
  const c = message?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
  return ''
}

/**
 * 6 位哈希，只用于判断两条正文是否相同（不是安全用途）。
 *
 * @param text 正文
 * @returns 十六进制哈希
 */
function hashOf(text) {
  let h = 0
  for (let i = 0; i < text.length; i += 1) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0
  return (h >>> 0).toString(16)
}

/**
 * 逐条比对发出去的正文与回来的正文，给出人可读的差异摘要。
 *
 * @param before prepare 阶段留存的 { role, len, hash } 列表
 * @param after 回来后解析出的 messages
 * @returns 差异条目数组
 */
function diffMessages(before, after) {
  if (!Array.isArray(before)) return []
  const out = []
  const max = Math.max(before.length, after.length)
  for (let i = 0; i < max; i += 1) {
    const b = before[i]
    const a = after[i]
    const text = contentOf(a)
    if (b === undefined) {
      out.push({ index: i, kind: 'added', role: a?.role ?? null, len: text.length, peek: text.slice(0, 160) })
      continue
    }
    if (a === undefined) {
      out.push({ index: i, kind: 'removed', role: b.role, len: b.len })
      continue
    }
    if (hashOf(text) === b.hash) continue
    out.push({
      index: i, kind: text.length > b.len ? 'grown' : 'shrunk', role: a?.role ?? b.role,
      beforeLen: b.len, afterLen: text.length, delta: text.length - b.len,
      // 变长时给尾部（通常追加在末尾），变短时给头部（通常是摘要替换）
      peek: text.length > b.len ? text.slice(-160) : text.slice(0, 160),
    })
  }
  return out
}

/**
 * 一组消息的正文净长度（只算 content，不算 JSON 字段名与工具定义）。
 *
 * 用它而不是 JSON 长度：bili 会在正文之外添加字段或指令，JSON 长度会变长，
 * 但那不是压缩。只有正文真的变短、或条数变少，才说明上下文被压缩了。
 *
 * @param messages OpenAI messages 数组
 * @returns 正文字符数
 */
function contentCharsOf(messages) {
  if (!Array.isArray(messages)) return 0
  return messages.reduce((sum, m) => {
    const c = m?.content
    if (typeof c === 'string') return sum + c.length
    if (Array.isArray(c)) return sum + c.reduce((k, part) => k + (typeof part?.text === 'string' ? part.text.length : 0), 0)
    return sum
  }, 0)
}


/**
 * 修 pack.js 里 `withStrings` 释放**输入**字符串的缺陷 —— 这是 `ofm-qoder` 请求
 * 报「unreachable」的真正成因，与账号、网络、模型无关。
 *
 * `writeString` 走 `__wbindgen_export2` 分配内存，把指针交给 Rust 侧导出函数作输入，
 * 所有权在**调用时**已转移给 Rust。JS 再从 `finally` 里用 `__wbindgen_export4(ptr,len,1)`
 * 释放一遍，会把 Rust 堆的分配元数据写坏：当场未必报错，**下一次** wasm 调用才 trap 出
 * `RuntimeError: unreachable`（或 `memory access out of bounds`）。
 *
 * 同一份 wasm 二进制（SHA-256 与 pack.js 附带的那份完全一致）在 Providers Hub 的 glue
 * `qoder-wasm.js` 里对此有明确记载：「绝不可拿它对 `qodercontext_new` 的输入字符串调用
 * ……手工释放会当场 trap `unreachable`（实测）」。该实现从不释放输入串，只释放 result。
 * 所以 `caa-qoder` 能跑而 `ofm-qoder` 几乎全废 —— 两处是同渠道、不同 glue。
 *
 * 补的是**别人的包**，所以只在能唯一定位那一段时动手；上游自更新会整份覆盖 pack.js，
 * 故每次装载都核对一次（与 `ensurePackHook` 同一套机制）。
 *
 * @param packPath pack.js 的绝对路径
 * @returns {{state: string, detail: string}} state 取 ok / repaired / skipped / failed
 */
function ensurePackStringFix(packPath) {
  const MARK = '输入串所有权在调用时已归 Rust'
  let text
  try {
    text = readFileSync(packPath, 'utf8')
  } catch (err) {
    return { state: 'skipped', detail: '读不到 pack.js：' + (err && err.code ? err.code : String(err)) }
  }
  if (text.includes(MARK)) return { state: 'ok', detail: '输入串释放已修（标记已在）' }
  // 这份构建没有 `withStrings` 辅助函数（`prepareInfer` 里内联 writeString），
  // 因此不存在「在 finally 里释放输入串」这个缺陷。这一条必须与「找不到待修片段」
  // 区分开：前者是**不需要修**，报告成 skipped 会让人以为补丁没生效。
  if (!text.includes('withStrings')) {
    const frees = (text.match(/__wbindgen_export4/g) ?? []).length
    // 唯一合法的调用是 callString 里释放 Rust 新分配的输出串。
    if (frees <= 1) {
      return { state: 'ok', detail: '本构建没有 withStrings，输入串本就不释放（无需修补）' }
    }
  }
  const bad = '      for (let i = 0; i < pointers.length; i++) freeString(pointers[i], lengths[i]);'
  const count = text.split(bad).length - 1
  if (count !== 1) {
    return { state: 'skipped', detail: '待修片段出现 ' + count + ' 次（无法唯一定位）' }
  }
  // 整段重写而不是只删那一行：留着空的 `try/finally` 会让这个函数读起来像还在释放，
  // 下一个人很容易把释放加回去。新写法的契约写在注释里。
  const block = [
    '  const withStrings = (texts, invoke) => {',
    '    const pointers = [];',
    '    const lengths = [];',
    '    try {',
    '      for (const text of texts) {',
    '        pointers.push(writeString(text));',
    '        lengths.push(lastLength);',
    '      }',
    '      return invoke(pointers, lengths);',
    '    } finally {',
    bad,
    '    }',
    '  };',
  ].join('\n')
  const good = [
    '  const withStrings = (texts, invoke) => {',
    '    const pointers = [];',
    '    const lengths = [];',
    '    for (const text of texts) {',
    '      pointers.push(writeString(text));',
    '      lengths.push(lastLength);',
    '    }',
    '    // ' + MARK + '（writeString → __wbindgen_export2）；JS 再释放一遍会打坏',
    '    // Rust 堆的分配元数据，下一次 wasm 调用即 trap `unreachable`。故不在输入侧释放。',
    '    // 本段由 model-failover-manager 的 qoder shim 补丁写入；上游发布包会整份覆盖它。',
    '    return invoke(pointers, lengths);',
    '  };',
  ].join('\n')
  const whole = text.split(block).length - 1
  const patched = whole === 1 ? text.replace(block, good) : text.replace(bad, good.slice(good.indexOf('    // '), good.indexOf('    return invoke')))
  try {
    writeFileSync(packPath, patched, 'utf8')
  } catch (err) {
    return { state: 'failed', detail: '写入失败：' + (err && err.message ? err.message.slice(0, 80) : String(err)) }
  }
  return { state: 'repaired', detail: '已修输入串释放，从下一次宿主启动起生效（重载插件前需重启）' }
}

/** 停服宽限：先停止监听，既有连接自然收尾；超时再强拆，避免端口长期被占。 */
/**
 * 从 pack.js 文本里摘掉一段本模块装过的 `} finally { ... }` 归还块。
 *
 * 不能写成 `[\s\S]*?` 从文件头扫：`buildRequest` 之前还有别的 `} finally {`，
 * 惰性量词会把整个文件前段吞进去。这里以标记行为锚，先向上找到紧邻的
 * `} finally {`，再向下找到与它配对的 `}`（按缩进判定 `      }`），只摘这一段。
 *
 * @param text pack.js 全文
 * @param mark 块内注释里的标记行文案（不含 `// ` 前缀）
 * @returns 摘掉该块后的文本；无法唯一定位时返回 null
 */
function stripContextBlock(text, mark) {
  const MARK_LINE = '        // ' + mark + '：本类没有 dispose'
  const at = text.indexOf(MARK_LINE)
  if (at < 0) return null
  if (text.indexOf(MARK_LINE, at + 1) >= 0) return null
  const head = '      } finally {\n'
  const headAt = text.lastIndexOf(head, at)
  if (headAt < 0) return null
  const tail = '\n      }\n'
  const tailAt = text.indexOf(tail, at)
  if (tailAt < 0) return null
  // 头尾之间不该再夹另一个 `} finally {`（那说明锚到了别的块）。
  if (text.slice(headAt + head.length, tailAt).includes(head)) return null
  return text.slice(0, headAt) + text.slice(tailAt + tail.length)
}

/**
 * 让 pack.js 在每次推理后归还 wasm 的 `QoderContext`。
 *
 * `QoderEncryptedInfer` 这个内联类**没有 dispose**（类体只有 constructor / static create /
 * prepareInfer），而 `buildRequest` 每次推理都 `create()` 一个新上下文。不归还就是每次
 * 推理泄漏一个上下文（实测 40 KB 正文约 8.5 KB/次，线性增长）。
 *
 * 只释放 context，绝不动 `create` 的输入字符串：那些所有权已归 Rust，手工释放会当场
 * trap `unreachable` —— 这正是本文件另一处补丁（`ensurePackStringFix`）在修的反向错误。
 *
 * 补的是别人的包，所以只在能唯一定位那一小段时动手；上游整份覆盖 pack.js 后,
 * 每次装载都会重新核对一次。
 *
 * @param packPath pack.js 的绝对路径
 * @returns {{state: string, detail: string}} state 取 ok / repaired / skipped / failed
 */
function ensurePackContextFree(packPath) {
  const MARK = 'QoderContext 延迟归还（__wbg_qodercontext_free）'
  /** v1 的标记：它在 `buildRequest` 的 finally 里立刻归还，会让 shim 的二次加密 trap。 */
  const MARK_V1 = 'QoderContext 归还（__wbg_qodercontext_free）'
  let text
  try {
    text = readFileSync(packPath, 'utf8')
  } catch (err) {
    return { state: 'skipped', detail: '读不到 pack.js：' + (err && err.code ? err.code : String(err)) }
  }
  if (text.includes(MARK)) return { state: 'ok', detail: 'context 延迟归还已装（标记已在）' }
  const bad = '        business: { type: "agent" }\n      });\n    };'
  // 补丁要把 `return client.prepareInfer({` 一起包进 try，否则 finally 无处可挂。
  const openOld = '      return client.prepareInfer({'
  const openNew = '      try {\n        return client.prepareInfer({'
  // v1 已就地装过：整段退回原样（含它加的那个 `try {`），否则 `bad` 定位不到，
  // 而残留的 `try` 没有 finally 就是语法错误。必须先退回、再定位。
  // 两份 pack 构建对那段注释的折行不同，所以按「标记 → 就近的 finally 起头」定位，
  // 不能用 `[\s\S]*?` 从文件头扫：buildRequest 之前还有别的 `} finally {`。
  if (text.includes(MARK_V1)) {
    const rolled = stripContextBlock(text, MARK_V1)
    if (rolled === null) {
      return { state: 'skipped', detail: 'v1 归还块出现多次或格式漂移，无法安全改写' }
    }
    text = rolled.split(openNew).join(openOld)
  }
  const count = text.split(bad).length - 1
  if (count !== 1) {
    return { state: 'skipped', detail: '待修片段出现 ' + count + ' 次（无法唯一定位）' }
  }
  const good = [
    '        business: { type: "agent" }',
    '      });',
    '      } finally {',
    '        // ' + MARK + '：本类没有 dispose，context 只能在真正用完时还回去。',
    '        // ⚠️ 不能在这里立刻归还：本实例会被 qoder shim 借出，等 bili 压缩完再用**同一实例**',
    '        // 重新 prepareInfer；context 一释放，那次调用就 trap `unreachable`（实测）。',
    '        // 故把归还挂到实例上（Symbol.for 与 shim 的 RELEASE_KEY 同一个键），由 release() 执行；',
    '        // 独立使用 pack（没有 shim）时不会执行 —— 与本类原本从不释放的行为一致，不算回归。',
    '        try {',
    "          const releaseKey = Symbol.for('mf.qoder.deferredRelease')",
    '          if (client.context && client[releaseKey] === void 0) {',
    '            const owned = client.context',
    '            client[releaseKey] = () => { try { client.g.exports.__wbg_qodercontext_free(owned, 0) } catch { /* 已释放过 */ } }',
    '          }',
    '        } catch { /* 冻结实例：退回不释放，与本类原行为一致 */ }',
    '      }',
    '    };',
  ].join('\n')
  if (text.split(openOld).length - 1 !== 1) {
    return { state: 'skipped', detail: '找不到唯一的 `return client.prepareInfer({`' }
  }
  const patched = text.replace(openOld, openNew).replace(bad, good)
  try {
    writeFileSync(packPath, patched, 'utf8')
  } catch (err) {
    return { state: 'failed', detail: '写入失败：' + (err && err.message ? err.message.slice(0, 80) : String(err)) }
  }
  return { state: 'repaired', detail: '已装 context 延迟归还，从下一次宿主启动起生效（重载插件前需重启）' }
}

/**
 * 让 pack.js 归还每次推理的 `requestresult` 结构。
 *
 * `prepareInfer` 拿到 Rust 新分配的 `result` 后只读 url/headers/body，**从不释放它**。
 * 那个结构体的所有权在导出调用返回时已交给 JS，不还回去就是每次推理泄漏一整个
 * result —— 实测 40 KB 正文约 55 KB/次，比 context 泄漏大一个量级。
 *
 * 与 `ensurePackContextFree` 是一对：那个还 context（较小），这个还 result（较大）。
 * 两者都只释放 Rust 新分配的对象，绝不碰 `create` 的输入串。
 *
 * @param packPath pack.js 的绝对路径
 * @returns {{state: string, detail: string}} state 取 ok / repaired / skipped / failed
 */
function ensurePackResultFree(packPath) {
  const MARK = 'requestresult 归还（__wbg_requestresult_free）'
  let text
  try {
    text = readFileSync(packPath, 'utf8')
  } catch (err) {
    return { state: 'skipped', detail: '读不到 pack.js：' + (err && err.code ? err.code : String(err)) }
  }
  if (text.includes(MARK)) return { state: 'ok', detail: 'result 归还已装（标记已在）' }
  const openOld = '    return {\n      // ⚠️ 参数顺序：(栈指针, ptr) —— 与直觉相反'
  const count = text.split(openOld).length - 1
  if (count !== 1) {
    return { state: 'skipped', detail: '待修片段出现 ' + count + ' 次（无法唯一定位）' }
  }
  const openNew = [
    '    try {',
    '      return {',
    '      // ⚠️ 参数顺序：(栈指针, ptr) —— 与直觉相反',
  ].join('\n')
  const closeOld = [
    '      body: readResultString((stack, ptr) => g.exports.requestresult_body(stack, ptr))',
    '    };',
    '  }',
  ].join('\n')
  if (text.split(closeOld).length - 1 !== 1) {
    return { state: 'skipped', detail: '找不到唯一的 result 读取块结尾' }
  }
  const closeNew = [
    '      body: readResultString((stack, ptr) => g.exports.requestresult_body(stack, ptr))',
    '    };',
    '    } finally {',
    '      // ' + MARK + '：Rust 新分配的结构，所有权已交给 JS，不还会每次推理泄漏一个。',
    '      // 只释放 result，不碰 create 的输入串（那些所有权已归 Rust）。',
    '      try { if (result) g.exports.__wbg_requestresult_free(result, 0) } catch { /* 释放失败不影响本次请求 */ }',
    '    }',
    '  }',
  ].join('\n')
  const patched = text.replace(openOld, openNew).replace(closeOld, closeNew)
  try {
    writeFileSync(packPath, patched, 'utf8')
  } catch (err) {
    return { state: 'failed', detail: '写入失败：' + (err && err.message ? err.message.slice(0, 80) : String(err)) }
  }
  return { state: 'repaired', detail: '已装 result 归还，从下一次宿主启动起生效（重载插件前需重启）' }
}

/**
 * 在 dsh-our-free-model 的打包产物里补回「暴露加密器」那一行。
 *
 * 那个插件把 qoder 的加密器内联进 vendor/channel-pack/pack.js 且不导出，外部插件
 * 拿不到它 —— 没有它就无法把「先压缩再加密」接进来。pack.js 里有一行把这个类挂到
 * globalThis.__mfQoderEncryptor；该插件的自更新会用官方发布包整份替换 pack.js，
 * 那一行随之消失，压缩链路就静默退回直发。
 *
 * 所以每次装载都检查一次：钩子不在就补上。补的是**别人的包**，因此只在确实缺失、
 * 且能唯一定位类定义末尾时动手；结果写进 /status 的 qoderShim.hookRepair。
 *
 * @param packPath pack.js 的绝对路径
 * @returns {{state: string, detail: string}} state 取 ok / repaired / skipped / failed
 */
function ensurePackHook(packPath) {
  const HOOK_MARK = '__mfQoderEncryptor'
  let text
  try {
    text = readFileSync(packPath, 'utf8')
  } catch (err) {
    return { state: 'skipped', detail: '读不到 pack.js：' + (err && err.code ? err.code : String(err)) }
  }
  if (text.includes(HOOK_MARK)) {
    // 钩子还在，但引用名可能随上游重命名而失效；只提示，不改。
    const refsClass = new RegExp('globalThis\\.' + HOOK_MARK + '\\s*=\\s*QoderEncryptedInfer\\b').test(text)
    return refsClass
      ? { state: 'ok', detail: '注入口已在' }
      : { state: 'stale', detail: '注入口在，但已不指向 QoderEncryptedInfer（上游可能重命名了类）' }
  }
  const lines = text.split('\n')
  // 类定义行必须唯一，找不到就不动它 —— 这是别人的包，宁可报告也不猜。
  const declIndexes = []
  for (let i = 0; i < lines.length; i += 1) {
    if (/^var QoderEncryptedInfer = class\b/.test(lines[i])) declIndexes.push(i)
  }
  if (declIndexes.length !== 1) {
    return { state: 'skipped', detail: '类定义行数为 ' + declIndexes.length + '（无法唯一定位）' }
  }
  let endIndex = -1
  for (let i = declIndexes[0]; i < lines.length; i += 1) {
    if (lines[i] === '};') { endIndex = i; break }
  }
  if (endIndex < 0) return { state: 'skipped', detail: '找不到类体结束的 };' }
  const hook = [
    '',
    '// ── model-failover-manager 注入口（本地补丁，不是上游代码）──────',
    '// 本 pack 内联了 qoder 的加密器却只当模块局部变量用，外部插件拿不到它，',
    '// 也就无法把「先压缩再加密」接进来。这里挂到进程级槽一次；没人读它时不影响功能。',
    'try {',
    '  globalThis.' + HOOK_MARK + ' = QoderEncryptedInfer;',
    '} catch { /* 只读环境，忽略 */ }',
  ].join('\n')
  lines.splice(endIndex + 1, 0, hook)
  try {
    writeFileSync(packPath, lines.join('\n'), 'utf8')
  } catch (err) {
    return { state: 'failed', detail: '写入失败：' + (err && err.message ? err.message.slice(0, 80) : String(err)) }
  }
  return { state: 'repaired', detail: '已补回注入口，从下一次宿主启动起生效' }
}

/**
 * 找出所有 dsh-our-free-model 的 pack.js 拷贝。
 *
 * ⚠️ 只找 <home>/plugins/dsh-our-free-model 是不够的：profile 把该插件作为
 * `github:` 依赖装进 `<home>/profiles/<name>/node_modules`，宿主真正 import 的是
 * 那一份。2026-10-27 实测：plugins/ 那份带着注入口、profiles/web 那份没有，
 * 于是本函数报告「注入口已在」而运行中的加密器根本没被暴露，压缩静默失效。
 *
 * 两份都可能是「正在加载的那份」，所以全部返回、全部核对。
 *
 * @returns {{path: string, scope: string}[]} pack.js 绝对路径列表（可能为空）
 */
function resolvePackPaths() {
  const found = []
  const seen = new Set()
  const push = (path, scope) => {
    if (!existsSync(path)) return
    let real = path
    try { real = realpathSync(path) } catch { /* 用原路径 */ }
    if (seen.has(real)) return
    seen.add(real)
    found.push({ path: real, scope })
  }
  for (let dir = HERE, i = 0; i < 5 && dir.length > 3; i += 1, dir = dirname(dir)) {
    push(join(dir, 'plugins', 'dsh-our-free-model', 'vendor', 'channel-pack', 'pack.js'), 'plugins')
    const profiles = join(dir, 'profiles')
    if (!existsSync(profiles)) continue
    let entries = []
    try { entries = readdirSync(profiles, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      push(join(profiles, entry.name, 'node_modules', 'dsh-our-free-model', 'vendor', 'channel-pack', 'pack.js'), 'profile:' + entry.name)
    }
  }
  return found
}
const STOP_GRACE_MS = 2000

/**
 * 找出「运行时真正在用的」QoderEncryptedInfer。
 *
 * ⚠️ 不能只 patch 磁盘上的 dsh-providers-hub/lib/qoder-wasm.js（旧包名 dsh-codearts-auth 的同名目录同理）：
 * dsh-our-free-model 把整个 qoder adapter + wasm 源码**内联打包**进了自己的
 * vendor/channel-pack/pack.js，并在那里注册 qoder / qodercn。运行时真正在跑的
 * QoderEncryptedInfer 是 pack.js 里那份拷贝 —— 实测给独立包打补丁后，真实请求
 * 照发加密端点（tap 抓到），而补丁计数始终为 0。
 *
 * 所以这里从 llm 注册表拿**已注册的 adapter 实例**，直接补它的原型；再退回磁盘模块
 * 兜底（有些装机方式下 qoder 不由 our-free-model 接管）。
 *
 * @param ctx Cordis 上下文
 * @param wasmPath 磁盘上的 qoder-wasm.js 绝对路径（可为 null）
 * @returns 目标列表与诊断说明
 */
async function collectTargets(ctx, wasmPath) {
  const targets = []
  const notes = []
  const seen = new Set()
  const push = (label, holder) => {
    if (holder === null || holder === undefined || seen.has(holder)) return
    let original
    try { original = holder.prepareInfer } catch (err) { notes.push(label + ' 读取 prepareInfer 失败：' + (err && err.message ? err.message.slice(0, 60) : String(err))); return }
    if (typeof original !== 'function') return
    seen.add(holder)
    targets.push({ label, holder, original })
  }

  // 磁盘上的独立包（有些装机方式下 qoder 不由 our-free-model 接管）。
  if (typeof wasmPath === 'string' && wasmPath.length > 0) {
    let real = wasmPath
    try { real = realpathSync(wasmPath) } catch { real = wasmPath }
    const urls = new Set([
      pathToFileURL(real).href,
      pathToFileURL(real.replace(/^[A-Z]:/, (m) => m.toLowerCase())).href,
    ])
    for (const url of urls) {
      try {
        const mod = await import(url)
        const Cls = mod.QoderEncryptedInfer
        // label 必须唯一：盘符大小写会分裂成两个 ESM 实例（实测 Node 22/Windows），
        // 两者尾部 40 字符完全相同，用尾部当 label 会让第二个被当成第一个而漏打补丁。
        if (typeof Cls === 'function') push('wasm:' + url, Cls.prototype)
      } catch (err) {
        notes.push('载入失败 ' + url.slice(-40) + ' :: ' + (err && err.code ? err.code : String(err)))
      }
    }
  }

  // 优先：宿主进程里由 dsh-our-free-model 暴露出来的加密器（见 pack.js 的注入口）。
  // 这是唯一能拿到「内联打包那份」的方式：它是模块局部变量，不导出、也不在对象图上。
  try {
    const exposed = globalThis.__mfQoderEncryptor
    if (typeof exposed === 'function' && exposed.prototype !== undefined) {
      push('pack:__mfQoderEncryptor', exposed.prototype)
    } else if (exposed !== undefined) {
      notes.push('globalThis.__mfQoderEncryptor 存在但不是类（' + typeof exposed + '）')
    }
  } catch (err) {
    notes.push('读取 __mfQoderEncryptor 失败：' + (err && err.message ? err.message.slice(0, 60) : String(err)))
  }

  // 注册表里的实际 adapter：既装「传送门」，也顺手把它的**真实类原型**纳入目标。
  //
  // ⚠️ 只靠 globalThis 注入口与磁盘上那份 qoder-wasm.js 是不够的：宿主里同时存在
  // 好几份 QoderEncryptedInfer（pack.js 内联一份、dsh-providers-hub 的 lib 一份，
  // 盘符大小写还会再分裂一次 ESM 实例），而运行时真正 new 出来的是哪一份，取决于
  // 谁先注册进 llm 注册表 —— 实测另外几份全打上了、prepareInfer 计数仍是 0。所以
  // 这里直接从**活着的 adapter 实例**反查它的类原型，无论它是哪份拷贝。
  let registry = null
  try { registry = ctx?.get?.('llm')?.adapters ?? null } catch { registry = null }
  const registrations = collectShimRegistrations(registry)
  for (const bare of registrations.missing) notes.push('注册表里没有 ' + bare + ' adapter')
  // 每个活 adapter 的真实类原型都要纳入目标：多前缀下同名 provider 有多条在线
  // （ofm-qoder 与 caa-qoder 各走自己那份加密器拷贝），漏一条就等于那条链路没接管。
  for (const item of registrations.adapters) {
    let proto = null
    try { proto = Object.getPrototypeOf(item.adapter) } catch { proto = null }
    if (proto === null || proto === undefined) {
      notes.push(item.id + ' 取不到原型')
      continue
    }
    push('adapter:' + item.id, proto)
  }

  return { targets, notes, adapters: registrations.adapters }
}
/**
 * 造一份实现：持有一轮装载的 pending 表，负责把 ask 截成明文 OpenAI 请求，
 * 以及处理 bili 压缩后送回来的请求。stats 由调用方传入（跨重载共享）。
 *
 * @param context.port 本机监听端口
 * @param context.stats 共享计数对象
 * @returns 实现对象 { origin, prepare, handle }
 */
function createImpl(context) {
  const origin = 'http://127.0.0.1:' + context.port
  const stats = context.stats
  // 热替换时沿用上一轮的 pending 表：在途请求的 rid 是上一轮 prepare 注册的，
  // 换一张空表会让它们全部命中 410。
  const pending = context.pending instanceof Map ? context.pending : new Map()

  /**
   * 借出未归还的加密器实例（WeakSet，不阻止 GC）。
   *
   * adapter 的 `buildRequest` 一旦 `return client.prepareInfer(...)` 就会在 `finally`
   * 里 `client.dispose()`，而本 shim 要等 bili 压缩完（一次网络往返）才重新加密。
   * 这中间那个 wasm `QoderContext` 不能被释放，所以 prepare 时把它登记为「借出」，
   * 由 `release()` 归还时才真正 dispose。
   */
  const borrowed = context.borrowed instanceof WeakSet ? context.borrowed : new WeakSet()
  /**
   * 推迟释放：登记借出。
   *
   * dispose 本身已被 `startQoderShim` 里的包装换成「借出中就推迟」，本函数只记账。
   *
   * @param instance 正在被本 shim 使用的加密器实例
   */
  const retain = (instance) => {
    if (instance === null || typeof instance !== 'object') return
    borrowed.add(instance)
  }
  /**
   * 归还并真正释放。
   *
   * 幂等：被 dispose 包装推迟过的那次释放会被重放一次，重复调用无害
   *（`QoderEncryptedInfer.dispose` 自带 `disposed` 护栏）。
   *
   * @param instance 已用完的加密器实例
   */
  const release = (instance) => {
    if (instance === null || typeof instance !== 'object') return
    borrowed.delete(instance)
    const deferred = instance[RELEASE_KEY]
    if (typeof deferred === 'function') {
      try { deferred() } catch { /* 清理失败不影响本次请求的结论 */ }
    }
  }

  const sweep = () => {
    const now = Date.now()
    for (const [rid, entry] of pending) {
      if (now - entry.at > PENDING_TTL_MS || pending.size > PENDING_MAX) {
        pending.delete(rid)
        // 过期条目的加密器实例再也不会被 handle 用到：现在归还，否则它的
        // wasm `QoderContext` 会一直占着（adapter 那次 dispose 已被推迟）。
        if (entry.releaseTimer !== undefined) clearTimeout(entry.releaseTimer)
        release(entry.self)
      }
    }
  }

  /**
   * 延后归还：给 adapter 的 409 重发留一次重新加密的机会。
   *
   * 立刻 free 会让同一条 rid 的第二次请求撞上已释放的 context（wasm trap）。
   * 定时器 `unref()`，不因此把进程留住。
   *
   * @param entry pending 表里的条目
   */
  const releaseLater = (entry) => {
    if (entry.releaseTimer !== undefined) clearTimeout(entry.releaseTimer)
    entry.releaseTimer = setTimeout(() => {
      entry.releaseTimer = undefined
      release(entry.self)
    }, RELEASE_GRACE_MS)
    if (typeof entry.releaseTimer.unref === 'function') entry.releaseTimer.unref()
  }

  /**
   * 是否是一条「非 OpenAI 帧」的噪声：既不带 choices/usage，也不带任何错误字段。
   *
   * qoder 的包装层里混着 firstTokenDuration、serverDuration 这类计时心跳；它们既不是
   * 正文也不是终止信号，透传下去只会让下游多解析一条无用帧。
   *
   * @param value 已解析的 JSON 值（解析失败时传 null/undefined）
   * @returns 是噪声帧则为 true
   */
  const isHeartbeatFrame = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
    value.choices === undefined && value.usage === undefined &&
    value.code === undefined && value.message === undefined &&
    value.error === undefined && value.statusCodeValue === undefined && value.type === undefined

  /**
   * 把 qoder 的**包装** SSE 拆成裸 OpenAI SSE。
   *
   * qoder 上游每一帧都是 `data:{"headers":{…},"body":"<真正的 JSON 或 [DONE]>"}`，
   * 之外还有 `event:finish` 这类非 data 行。adapter 自己有 unwrapQoderEnvelopeStream
   * 负责拆它，但 bili 读的是**同一份字节**、按裸 OpenAI 协议解析：包装帧里没有
   * choices、也没有 finish_reason，于是 bili 到 EOF 都等不到终止事件，判「流被截断」，
   * 丢掉它本地的 reply 记录并在客户端塞一个 in-band error。
   *
   * 拆干净以后两种解析器都满意：bili 看到标准帧（含 [DONE]），adapter 的 unwrap 对
   * 裸帧原样放行（innerTextOf 返回 null 就 pass through）。
   *
   * @param state 逐字节缓冲状态 {buffer}
   * @param chunk 一段上游文本
   * @returns 该输出的文本（可能为空）
   */
  const unwrapEnvelopeChunk = (state, chunk) => {
    state.buffer += chunk
    let out = ''
    let newline
    while ((newline = state.buffer.indexOf('\n')) !== -1) {
      const line = state.buffer.slice(0, newline).replace(/\r$/, '')
      state.buffer = state.buffer.slice(newline + 1)
      // 空行是**帧分隔符**：bili 按 \n\n 切帧，只给 \n 会让它把多帧并成一段 JSON 解不出来，
      // 于是到 EOF 都看不到 [DONE]（就是「stream truncated」的真因）。非 data 行
      // （event:finish 之类）直接丢掉，它们只属于包装层。
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') { out += 'data: [DONE]\n\n'; continue }
      let envelope = null
      try { envelope = JSON.parse(payload) } catch { envelope = null }
      // 不是包装帧（上游直接给了裸 OpenAI 帧）也要过一遍心跳过滤：qoder 的
      // `event:finish` 后面跟的就是一段裸 data（firstTokenDuration 之类），
      // 它不是 OpenAI 帧，留着只会让下游多解析一条无用行。
      if (envelope === null || typeof envelope !== 'object' || envelope.body === undefined) {
        if (isHeartbeatFrame(envelope)) continue
        out += 'data: ' + payload + '\n\n'
        continue
      }
      const inner = typeof envelope.body === 'string' ? envelope.body : JSON.stringify(envelope.body)
      const trimmed = inner.trim()
      if (trimmed === '[DONE]') { out += 'data: [DONE]\n\n'; continue }
      if (trimmed.length === 0) continue
      let parsed = null
      try { parsed = JSON.parse(trimmed) } catch { parsed = undefined }
      // 心跳：既没有 choices/usage，也没有错误字段 —— bili 与 adapter 都应当看不到它。
      if (isHeartbeatFrame(parsed)) continue
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.choices === undefined &&
        (parsed.code !== undefined || parsed.message !== undefined || parsed.error !== undefined ||
          parsed.statusCodeValue !== undefined || parsed.type !== undefined)) {
        // 与 adapter 的 unwrap 一致：把包装层里的错误摊平成一行 model_error，
        // 否则 adapter 侧读到的是一段没有 choices 的正文，报错文案会丢。
        const message = typeof parsed.message === 'string' ? parsed.message : inner
        out += 'data: ' + JSON.stringify({ ...parsed.code === undefined ? {} : { code: parsed.code }, message, type: 'model_error' }) + '\n\n'
        continue
      }
      out += 'data: ' + trimmed + '\n\n'
    }
    return out
  }

  /** 用该实例自己的原始 prepareInfer 加密，node:https 直连上游，SSE 拆包装后穿回。 */
  const forward = (real, res) => {
    const target = new URL(real.url)
    const transport = target.protocol === 'https:' ? https : http
    const headers = {}
    for (const [k, v] of Object.entries(real.headers === undefined || real.headers === null ? {} : real.headers)) headers[k] = v
    headers['content-length'] = Buffer.byteLength(real.body, 'utf8')
    const upstream = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : target.port,
      path: target.pathname + target.search,
      method: 'POST',
      headers,
    }, (up) => {
      // 正文被拆包改写过了，上游声明的长度与编码都不再成立：留着 content-length 会让
      // 客户端按原长度读，读到一半就截断（正是改写后最容易踩的坑）。
      const outHeaders = {}
      for (const [k, v] of Object.entries(up.headers)) {
        const key = k.toLowerCase()
        if (key === 'content-length' || key === 'content-encoding' || key === 'transfer-encoding') continue
        outHeaders[k] = v
      }
      res.writeHead(up.statusCode === undefined ? 502 : up.statusCode, outHeaders)
      // 只有流式正文才需要拆包。错误回包（JSON）原样穿回：它没有包装层，
      // 拆一遍反而会把错误正文改坏。
      const isStream = String(up.headers?.['content-type'] ?? '').includes('text/event-stream')
      if (!isStream) {
        up.pipe(res)
        up.on('error', () => res.destroy())
        return
      }
      // 上游是 qoder 的包装 SSE，bili 只会当裸 OpenAI 帧解析（见 unwrapEnvelopeChunk）。
      // 逐段拆包再写回，客户端与 bili 读到的是同一种形状。
      up.setEncoding('utf8')
      const state = { buffer: '' }
      let tail = ''
      up.on('data', (chunk) => {
        const out = unwrapEnvelopeChunk(state, chunk)
        if (out.length === 0) return
        tail = (tail + out).slice(-512)
        if (!res.write(out)) { up.pause(); res.once('drain', () => up.resume()) }
      })
      up.on('end', () => {
        // 收尾：缓冲区里剩下的半行也过一遍，别把最后一帧吞掉。
        const rest = unwrapEnvelopeChunk(state, '\n')
        if (rest.length > 0) { tail = (tail + rest).slice(-512); res.write(rest) }
        stats.lastUpstreamTail = tail
        res.end()
      })
      up.on('error', () => res.destroy())
    })
    upstream.on('error', (err) => {
      stats.lastError = '上游失败：' + (err && err.message ? err.message : String(err))
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'qoder_shim_upstream', message: stats.lastError } }))
      } else {
        res.destroy()
      }
    })
    res.on('close', () => upstream.destroy())
    upstream.end(real.body)
  }

  /** 把一次 ask 换成指向本机 shim 的明文 OpenAI 请求。 */
  const prepare = (self, ask, original) => {
    let rid = null
    try {
      const body = askToOpenAiBody(ask)
      if (!Array.isArray(body.messages) || body.messages.length === 0) throw new Error('empty messages')
      // 从这里到 handle 里 `release()` 之间，adapter 的 finally 可能随时 dispose 这个
      // 实例；先登记为借出，那一次 dispose 会被包装推迟到我们用完为止。
      retain(self)
      rid = randomUUID()
      pending.set(rid, {
        self, ask, original, at: Date.now(), used: 0,
        sentMessages: body.messages.length,
        sentChars: JSON.stringify(body.messages).length,
        sentContent: contentCharsOf(body.messages),
        // 留存发出去的正文指纹，供 handle 逐条比对（只留哈希与长度，省内存）
        sentList: body.messages.map((m) => ({ role: m?.role, len: contentOf(m).length, hash: hashOf(contentOf(m)) })),
      })
      sweep()
      stats.intercepted += 1
      // bili 是否把它的压缩工具放进了这次请求 —— 这是「压缩链路真的接上了」的直接证据，
      // 因为 bili 不会给不经它转发的请求注入任何工具。
      try {
        const names = Array.isArray(body.tools) ? body.tools.map((t) => String(t?.function?.name ?? t?.name ?? '')) : []
        stats.lastPreparedTools = names.slice(0, 12)
        // bili 的工具叫 acp_status / acp_cache / search_context / compress / decompress，
        // 名字里没有 "bili" —— 按品牌名匹配永远为空，会被误读成「bili 没注入工具」。
        stats.lastPreparedBiliTools = names.filter((n) => /^(acp_|compress$|decompress$|search_context$)/.test(n))
        stats.lastPreparedSystemChars = contentOf(body.messages[0]).length
      } catch { /* 诊断字段，失败不影响转发 */ }
      return {
        url: origin + '/qoder/' + rid + '/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }
    } catch (err) {
      if (rid !== null) pending.delete(rid)
      // 登记了借出但没能走到 handle（没有 bili 往返），现在就该归还。
      release(self)
      stats.fallback += 1
      stats.lastError = 'prepareInfer 直通：' + (err && err.message ? err.message : String(err))
      return original.call(self, ask)
    }
  }

  /** 接住 bili 压缩后的明文请求：重建 ask → 用同一实例重新加密 → 直连上游。 */
  const handle = (req, res) => {
    const url = new URL(req.url === undefined ? '/' : req.url, origin)
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"error":{"type":"qoder_shim_not_found"}}')
      return
    }
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const segments = url.pathname.split('/')
      const fromPath = segments.length >= 3 ? segments[segments.length - 3] : ''
      const rid = fromPath !== '' ? fromPath : url.searchParams.get('rid')
      const entry = rid === null ? undefined : pending.get(rid)
      if (entry === undefined) {
        stats.fallback += 1
        res.writeHead(410, { 'content-type': 'application/json' })
        res.end('{"error":{"type":"qoder_shim_rid_expired"}}')
        return
      }
      // 不删条目：adapter 遇到 409 duplicate_request / 排队后会原样重发，rid 必须还能命中。
      entry.used += 1
      // 上一轮已经排了延后归还：这次还要用同一个实例重新加密，先撤销。
      if (entry.releaseTimer !== undefined) {
        clearTimeout(entry.releaseTimer)
        entry.releaseTimer = undefined
      }
      let body = null
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = null }
      const messages = body !== null && Array.isArray(body.messages) ? body.messages : null
      const gotChars = messages === null ? 0 : JSON.stringify(messages).length
      const gotCount = messages === null ? 0 : messages.length
      const gotContent = contentCharsOf(messages)
      // 「压缩过」= bili 真的改写了 messages。留一份可核对的样本，否则看不出
      // 是压缩接上了，还是 bili 只是原样透传。
      const changed = messages !== null && (gotCount !== entry.sentMessages || gotChars !== entry.sentChars)
      const shrank = gotContent < entry.sentContent
      if (changed) stats.compacted += 1
      // 两种「改动」要分开计：bili 注入系统提示也会让 messages 变，那不是压缩。
      // 只有正文真的变短（folded）才说明上下文被压下来了。
      if (shrank) stats.folded += 1
      stats.lastExchange = {
        rid,
        at: Date.now(),
        changed,
        beforeCount: entry.sentMessages,
        afterCount: gotCount,
        beforeChars: entry.sentChars,
        afterChars: gotChars,
        // 正文长度与条数才是压缩的证据；JSON 长度变长通常意味着 bili 加了别的东西。
        beforeContent: entry.sentContent,
        afterContent: gotContent,
        contentShrank: gotContent < entry.sentContent,
        // 逐条比对：哪几条被改、怎么改的。bili 只在正文里加东西时 JSON 长度会变长，
        // 但条数与正文长度不变 —— 那不是压缩，看 diff 就能分辨。
        diff: messages === null ? [] : diffMessages(entry.sentList, messages).slice(0, 8),
      }
      // bili 压缩回来的这次请求里带了哪些工具：只有带了 ACP 压缩工具，模型才真的能
      // 主动压缩，而不是被动等 bili 在阈值处改写。这里记录**回来后**的工具名。
      try {
        const toolNames = Array.isArray(body?.tools) ? body.tools.map((t) => String(t?.function?.name ?? t?.name ?? '')) : []
        stats.lastCompactedTools = toolNames.slice(0, 12)
        stats.lastCompactedBiliTools = toolNames.filter((n) => /^(acp_|compress$|decompress$|search_context$)/.test(n))
      } catch { /* 诊断字段，失败不影响转发 */ }
      // 诊断环：只留最近几次交换的规模与结果。lastExchange 只保留最后一条，
      // 而一次探针会打出多次重试，单看最后一条无法判断「大请求到底进没进来」。
      if (!Array.isArray(stats.recentExchanges)) stats.recentExchanges = []
      stats.recentExchanges.push({
        at: Date.now(),
        rid,
        beforeCount: entry.sentMessages,
        afterCount: gotCount,
        beforeContent: entry.sentContent,
        afterContent: gotContent,
        shrank,
        msgs: entry.sentMessages,
      })
      if (stats.recentExchanges.length > 6) stats.recentExchanges.splice(0, stats.recentExchanges.length - 6)
      const nextAsk = body === null ? null : applyCompressedBody(entry.ask, body)
      // ⚠️ 不能在 `entry.self` 上重新加密：adapter 的 `buildRequest` 用 try/finally
      // 包着 `client.prepareInfer(...)`，`finally` 里 `client?.dispose()` 把 wasm
      // `QoderContext` 立刻释放了（那是它防止堆只增不减的正确做法）。而本 shim 的
      // 「重新加密」发生在**之后**（要等 bili 压缩完把请求送回来），此时那个实例
      // 必然已 disposed，`prepareInfer` 会直接抛
      // `qoder: QoderEncryptedInfer 已 dispose，不能再次 prepareInfer`
      // —— 这正是 /status 里 `intercepted:5 / forwarded:0 / fallback:5` 的成因。
      //
      // 修法不是「另造一个实例」（`create()` 需要 uid/machineId，而它们只在 wasm
      // context 里，实例上取不到），而是**把 dispose 推迟到本 shim 用完**：
      // `prepare` 时把实例登记为在用，`release()` 时才让它真正 free（见 startQoderShim
      // 里对 dispose 的包装）。这样 adapter 的 finally 照常调用 dispose，只是不生效。
      let real = null
      try {
        real = entry.original.call(entry.self, nextAsk === null ? entry.ask : nextAsk)
      } catch (err) {
        releaseLater(entry)
        stats.fallback += 1
        stats.lastError = '重新加密失败：' + (err && err.message ? err.message : String(err))
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'qoder_shim_encrypt', message: stats.lastError } }))
        return
      }
      stats.forwarded += 1
      stats.lastAt = Date.now()
      // 转发结束后才允许真正释放：`forward` 已经把 real 的字节全部读进内存了。
      // 用延后归还而不是立刻释放，给 adapter 的 409 重发留一次机会。
      releaseLater(entry)
      forward(real, res)
    })
  }

  return { origin, prepare, handle, pending, retained: borrowed, retain, release }
}


/**
 * 给已注册的 adapter 实例换掉 fetchImpl：这是唯一不依赖「拿到加密器类」的接缝。
 *
 * dsh-our-free-model 把 qoder adapter + wasm 内联进 pack.js，加密器类是模块局部变量
 * 且对象图被 Cordis 访问守卫包住，拿不到原型。但 adapter.sendEncrypted 最终调用
 * `this.fetchImpl(url, init)` —— 换成我们自己的即可在**加密之后**接管请求。
 *
 * 代价：拿到的是**当前请求的最终 URL**，body 已是被上游协议要求的样子，所以这条路
 * 只用来**观测**（例如确认请求到底走向 shim 还是直连加密端点），不参与压缩。
 *
 * @param adapters collectTargets 找到的 adapter 列表
 * @param stats 共享计数
 * @returns 卸载函数数组
 */
function installPortals(adapters, stats) {
  const restores = []
  // 探针：给活着的 adapter 的**类原型**包一层 stream。它的存在与否直接回答
  // 「注册表里这个实例到底是不是在跑的那个」——fetchImpl 传送门为 0 时，
  // 这个计数能区分「实例不对」和「实例对但走了别的出口」。
  if (!Array.isArray(stats.streamProbe)) stats.streamProbe = []
  for (const item of adapters) {
    const adapter = item.adapter
    let proto
    try { proto = Object.getPrototypeOf(adapter) } catch { proto = null }
    if (proto === null || typeof proto !== 'object') continue
    const originalStream = proto.stream
    if (typeof originalStream !== 'function' || originalStream.__mfStreamProbe === true) continue
    const proxied = function mfQoderStreamProbe(options) {
      try {
        stats.streamCalls = (stats.streamCalls === undefined ? 0 : stats.streamCalls) + 1
        const seen = stats.streamProbe.find((s) => s.id === item.id)
        const entry = {
          id: item.id,
          ctor: String(this?.constructor?.name ?? '?').slice(0, 60),
          provider: String(options?.provider ?? ''),
          model: String(options?.model ?? ''),
          msgs: Array.isArray(options?.messages) ? options.messages.length : -1,
          ownFetch: Object.prototype.hasOwnProperty.call(this ?? {}, 'fetchImpl'),
          fetchIsPortal: this?.fetchImpl?.__mfPortal === true,
          at: Date.now(),
        }
        if (seen === undefined) stats.streamProbe.push(entry)
        else Object.assign(seen, entry)
      } catch { /* 诊断字段，失败不影响转发 */ }
      return originalStream.call(this, options)
    }
    proxied.__mfStreamProbe = true
    try {
      proto.stream = proxied
      restores.push(() => { try { proto.stream = originalStream } catch { /* 卸载期忽略 */ } })
    } catch { /* 只读原型，跳过 */ }
  }
  for (const item of adapters) {
    const adapter = item.adapter
    let current
    try { current = adapter.fetchImpl } catch { continue }
    if (current === undefined || current === null || current.__mfPortal === true) continue
    const original = current
    const portal = async function mfQoderShimPortal(url, init) {
      stats.seenRequests += 1
      stats.lastRequestUrl = String(url).slice(0, 100)
      return original.call(this, url, init)
    }
    portal.__mfPortal = true
    try {
      adapter.fetchImpl = portal
      restores.push(() => { try { adapter.fetchImpl = original } catch { /* 卸载期忽略 */ } })
      stats.portals = (stats.portals === undefined ? 0 : stats.portals) + 1
    } catch { /* 只读实例，跳过 */ }
  }
  return restores
}

/**
 * 启动 qoder 压缩 shim。同端口重复调用是热替换：服务器与计数保持不动，只把请求
 * 处理换成新实现，所以改完 shim 代码重载插件即可生效，也不会打断既有连接。
 *
 * @param options.ctx Cordis 上下文（用于从 llm 注册表取真实 adapter 类）
 * @param options.logger Cordis logger
 * @param options.port 本机监听端口（127.0.0.1）
 * @param options.wasmPath 可选，磁盘上的 qoder-wasm.js 绝对路径
 * @returns 句柄：{ status(), stop() }；stop 是幂等的 async
 */
export async function startQoderShim(options) {
  const opts = options === undefined ? {} : options
  const ctx = opts.ctx
  const logger = opts.logger
  const port = Number.isInteger(opts.port) && opts.port > 0 && opts.port < 65536 ? opts.port : 47001
  const wasmPath = resolveQoderWasmPath(opts.wasmPath)
  const info = (text) => { if (logger !== undefined && logger !== null && typeof logger.info === 'function') logger.info(text) }

  const inert = (reason) => {
    const stats = {
      enabled: false, installed: false, port,
      wasmPath: wasmPath === null ? null : wasmPath,
      intercepted: 0, forwarded: 0, compacted: 0, folded: 0, fallback: 0,
      lastError: reason, lastAt: null, targets: [], seenRequests: 0, portals: 0,
      hookRepair,
    }
    return { status: () => ({ ...stats }), stop: () => {} }
  }

  // 内联打包那份加密器只能靠 pack.js 里的注入口拿到。那个包会被它自己的自更新
  // 整份替换，钩子随之消失，所以每次装载都核对一次并在缺失时补回去。
  //
  // 磁盘上可能同时存在多份 pack.js（plugins/ 的开发副本 + profiles/<name>/node_modules
  // 的实际安装副本），宿主只 import 其中一份，所以全部核对：任何一份缺注入口，
  // 都可能在下次宿主重启后才轮到它生效。
  const hookChecks = []
  // 两个独立的补丁都要核对：注入口（让本 shim 拿得到加密器）与输入串释放
  //（让那个加密器本身不会把 wasm 堆打坏）。后者缺了，注入口再全也没用 ——
  // 每次 prepareInfer 都会在下一次 wasm 调用 trap `unreachable`。
  const stringChecks = []
  // 第三处：每次推理新建的 wasm `QoderContext` 要归还，否则堆线性增长直到耗尽。
  // 它与输入串释放是一对反向错误：一个漏放（泄漏），一个多放（trap），都要修。
  const contextChecks = []
  // 第四处：`requestresult` 结构本身也要归还，它是每次推理泄漏量最大的一处。
  const resultChecks = []
  {
    const packs = resolvePackPaths()
    if (packs.length === 0) {
      hookChecks.push({ scope: '-', state: 'skipped', detail: '没找到 dsh-our-free-model/vendor/channel-pack/pack.js' })
      stringChecks.push({ scope: '-', state: 'skipped', detail: '没找到 pack.js' })
      contextChecks.push({ scope: '-', state: 'skipped', detail: '没找到 pack.js' })
      resultChecks.push({ scope: '-', state: 'skipped', detail: '没找到 pack.js' })
    } else {
      for (const p of packs) {
        const result = ensurePackHook(p.path)
        hookChecks.push({ scope: p.scope, path: p.path, ...result })
        const fixed = ensurePackStringFix(p.path)
        stringChecks.push({ scope: p.scope, path: p.path, ...fixed })
        const freed = ensurePackContextFree(p.path)
        contextChecks.push({ scope: p.scope, path: p.path, ...freed })
        const resultFreed = ensurePackResultFree(p.path)
        resultChecks.push({ scope: p.scope, path: p.path, ...resultFreed })
      }
    }
  }
  /**
   * 输入串释放补丁的对外结论。
   *
   * 与 `hookRepair` 分开报：这两件事的修法不同（一个补一行注入，一个改一段 finally），
   * 合成一条会让人以为「注入口 ok」就代表 qoder 能跑 —— 恰恰不是。
   */
  const worstOf = (checks) => {
    const rank = { failed: 5, 'pending-restart': 4, repaired: 3, stale: 2, skipped: 1, ok: 0 }
    let pick = checks[0]
    for (const c of checks) {
      if ((rank[c.state] ?? 0) > (rank[pick.state] ?? 0)) pick = c
    }
    return pick
  }
  const stringRepair = {
    state: stringChecks.length === 1 ? stringChecks[0].state : worstOf(stringChecks).state,
    detail: stringChecks.map((c) => c.scope + ': ' + c.detail).join('；'),
    copies: stringChecks.map((c) => ({ scope: c.scope, state: c.state })),
  }
  /**
   * wasm 堆归还补丁的对外结论。
   *
   * 与输入串修复分开报：那个是「别多放」（多放会 trap），这个是「别漏放」（漏放会
   * 线性增长到耗尽）。两者都 ok 才代表这个加密器长期可用。
   */
  const contextRepair = {
    state: contextChecks.length === 1 ? contextChecks[0].state : worstOf(contextChecks).state,
    detail: contextChecks.map((c) => c.scope + ': ' + c.detail).join('；'),
    copies: contextChecks.map((c) => ({ scope: c.scope, state: c.state })),
  }
  /**
   * `requestresult` 归还补丁的对外结论。
   *
   * 与 context 归还分开报：context 小（每次约 8.5 KB），result 大（实测 40 KB 正文约
   * 55 KB/次）；只修一个，堆仍然会涨到耗尽。
   */
  const resultRepair = {
    state: resultChecks.length === 1 ? resultChecks[0].state : worstOf(resultChecks).state,
    detail: resultChecks.map((c) => c.scope + ': ' + c.detail).join('；'),
    copies: resultChecks.map((c) => ({ scope: c.scope, state: c.state })),
  }
  const hookRepair = {
    state: hookChecks.length === 1 ? hookChecks[0].state : worstOf(hookChecks).state,
    detail: hookChecks.map((c) => c.scope + ': ' + c.detail).join('；'),
    copies: hookChecks.map((c) => ({ scope: c.scope, state: c.state })),
  }
  /**
   * 注入口写进文件，不等于当前进程已经执行过它：宿主启动时 import 过 pack.js，
   * 内存里那份模块是**改动前**求值的，globalThis 上仍是 undefined。2026-10-26 的
   * 事故就是这样：文件里的钩子被 profile 重装整份换掉，而 /status 只核对文件、
   * 报「ok」，于是静默失效。所以这里必须再问一次进程自己拿没拿到那个类。
   */
  /**
   * 读一次进程里的注入口对象。
   *
   * 注入口由 dsh-our-free-model 的 pack 在 **它自己 apply 的时候**写入，而本插件可能
   * 更早 apply（宿主冷启动就是这个顺序）。所以「读不到」有两种完全不同的含义：
   * 还没到，或者永远不会有。这里只回答「现在有没有」，由调用方决定要不要等。
   *
   * @returns 暴露出来的类，或 null
   */
  const readLiveEncryptor = () => {
    try {
      const value = globalThis.__mfQoderEncryptor
      return typeof value === 'function' && value.prototype !== undefined ? value : null
    } catch { return null }
  }
  /** 注入口还有可能在未来出现（文件里有、只是 pack 还没 apply）。 */
  const hookPossible = hookChecks.some((c) => c.state === 'ok' || c.state === 'repaired' || c.state === 'stale')

  const collected = await collectTargets(ctx, wasmPath)
  if (collected.targets.length === 0 && !hookPossible) {
    return inert('找不到可打补丁的 QoderEncryptedInfer' + (collected.notes.length > 0 ? '：' + collected.notes.join('; ') : ''))
  }

  const previous = globalThis[STATE_KEY]
  const stats = previous !== undefined && previous.stats !== undefined
    ? previous.stats
    : {
        enabled: true, installed: true, port, wasmPath,
        intercepted: 0, forwarded: 0, compacted: 0, folded: 0, fallback: 0,
        lastError: null, lastAt: null, targets: [], seenRequests: 0, portals: 0,
      }
  if (typeof stats.folded !== 'number') stats.folded = 0
  // 上表中没有的计数字段（新增字段时旧 stats 对象会缺）补零，避免 /status 出现 undefined。
  for (const key of ['intercepted', 'forwarded', 'compacted', 'seenRequests', 'portals']) {
    if (typeof stats[key] !== 'number') stats[key] = 0
  }
  stats.enabled = true
  stats.installed = true
  stats.port = port
  stats.wasmPath = wasmPath
  stats.targets = collected.targets.map((t) => t.label)
  stats.notes = collected.notes
  stats.hookRepair = hookRepair
  stats.stringRepair = stringRepair
  stats.contextRepair = contextRepair
  stats.resultRepair = resultRepair
  // 一个长期可用的 qoder 加密器需要**四个**补丁都在：注入口让它可见，输入串修复让它
  // 不 trap（多放了会立刻炸），context 与 result 归还让它不漏（漏放了会线性增长到耗尽，
  // result 比 context 大一个量级）。只报告其一，会让人以为「已接管」就等于「能用」。
  const worst = worstOf([...stringChecks, ...contextChecks, ...resultChecks])
  stats.wasmFixState = worst.state === 'repaired' || worst.state === 'pending-restart'
    ? 'needs-restart'
    : worst.state === 'failed'
      ? 'failed'
      : worst.state === 'ok'
        ? 'ok'
        : 'unknown'
  // 沿用上一轮的 pending：在途请求的 rid 属于上一轮的 prepare。
  // `borrowed` 也要沿用：热替换发生在请求中途时，那些实例必须仍被认作「借出」，
  // 否则 adapter 的 dispose 会在新 impl 里立刻生效，打成已释放的 context。
  const impl = createImpl({
    port,
    stats,
    pending: previous !== undefined && previous.impl !== undefined ? previous.impl.pending : null,
    borrowed: previous !== undefined && previous.impl !== undefined ? previous.impl.retained : null,
  })

  /**
   * 装 dispatcher（幂等）。dispatcher 不随重载更换：它只读全局状态槽，重载时换掉
   * 槽里的 impl 就生效，因此 stop() 能可靠还原，也不会层层套娃。
   */
  const ensureDispatcher = (entry) => {
    if (entry.fn === undefined) {
      entry.fn = function mfQoderShimDispatch(ask) {
        const state = globalThis[STATE_KEY]
        if (state === undefined) return entry.box.original.call(this, ask)
        return state.impl.prepare(this, ask, entry.box.original)
      }
    }
    if (entry.holder.prepareInfer !== entry.fn) entry.holder.prepareInfer = entry.fn
  }

  const patched = previous !== undefined && Array.isArray(previous.patched) ? previous.patched : []

  /**
   * 把目标原型上的 `dispose` 换成「借出中则推迟」版本（幂等）。
   *
   * adapter 的 `buildRequest` 是 `try { return client.prepareInfer(...) } finally
   * { client?.dispose() }` —— `finally` 在 `return` 求值**之后**立刻跑，于是它把
   * wasm `QoderContext` 释放掉了，而本 shim 要等 bili 压缩完才重新加密。那一步必然抛
   * `qoder: QoderEncryptedInfer 已 dispose，不能再次 prepareInfer`。
   *
   * 直接改 adapter 不可行（它在别人的包里），但加密器的 `dispose` 在我们手上：借出期间
   * 只把释放动作记到实例的 {@link RELEASE_KEY} 上，`release()` 时再真正执行。adapter
   * 的清理语义因此保持不变（它仍然调用 dispose，只是我们决定了生效时机）。
   *
   * pack.js 内联的那份类**没有** dispose（它从不释放），所以这里可能无事可做 ——
   * 那种情况下的泄漏由输入串修复后的正常单次分配能力覆盖，不需要额外处理。
   *
   * @param entry patched 里的一条记录（holder 为承载 prepareInfer 的原型对象）
   */
  const ensureDeferredDispose = (entry) => {
    const holder = entry.holder
    if (entry.disposeBox !== undefined) {
      // holder 可能随重载换成新的原型对象：装到新对象上，但保留最初的实现。
      if (holder.dispose === entry.disposeBox.fn) return
      try { holder.dispose = entry.disposeBox.fn } catch { return }
      return
    }
    let original
    try { original = holder.dispose } catch { return }
    if (typeof original !== 'function') return
    const box = { original, fn: null }
    box.fn = function mfQoderDeferredDispose(...args) {
      const state = globalThis[STATE_KEY]
      const retained = state === undefined || state.impl === undefined ? undefined : state.impl.retained
      if (retained instanceof WeakSet && retained.has(this)) {
        // 借出中：这次释放推迟到 release()，否则后面的重新加密会拿到已释放的 context。
        try { this[RELEASE_KEY] = () => box.original.apply(this, args) } catch { /* 冻结对象：退回立即释放 */ }
        try { if (this[RELEASE_KEY] !== undefined) return } catch { /* 同上是只读实例 */ }
      }
      return box.original.apply(this, args)
    }
    try { holder.dispose = box.fn } catch { return }
    entry.disposeBox = box
  }

  /**
   * 把一个目标挂上 dispatcher。重复调用安全：同一个 label 只保留一条记录。
   *
   * @param label 唯一标识这个 holder（见 collectTargets 的 label 约定）
   * @param holder 承载 prepareInfer 的原型对象
   * @param original 别人实现的 prepareInfer
   */
  const patchTarget = (label, holder, original) => {
    const existing = patched.find((p) => p.label === label)
    if (existing === undefined) {
      const entry = { label, holder, box: { original }, fn: undefined }
      ensureDispatcher(entry)
      patched.push(entry)
      return
    }
    existing.holder = holder
    // ⚠️ 重载时 holder.prepareInfer 已经是本模块装的 dispatcher，把它当「原始实现」
    // 会让 handle 里的重新加密再次走进 dispatcher —— 请求自己转发给自己，计数暴涨
    // 且最终 502。只有拿到的确实是别人实现的函数时才更新 box.original。
    if (original !== existing.fn) existing.box.original = original
    ensureDispatcher(existing)
    ensureDeferredDispose(existing)
  }
  for (const t of collected.targets) patchTarget(t.label, t.holder, t.original)

  /**
   * 让补丁**跟着注册表走**，而不是只在挂载那一刻打一次。
   *
   * dsh-our-free-model 的 adapter 会被它自己的 fiber 重启/自更新替换成新实例（新实例
   * 的类原型也可能是另一份模块拷贝），那一刻我们挂上去的 prepareInfer 就随旧实例一起
   * 消失，而 /status 仍然报「已接管」——2026-10-30 的现场就是这样：三个目标全在、
   * 计数全 0、qoder 请求照常加密直发。
   *
   * 所以每拍重新扫一遍注册表里的活实例，把还没打过的原型补上。开销是一次 Map 查找，
   * 且只在流的**间隔**里跑（没有请求时不做任何事）。
   */
  const rescanTargets = async () => {
    try {
      const fresh = await collectTargets(ctx, wasmPath)
      for (const t of fresh.targets) patchTarget(t.label, t.holder, t.original)
      return fresh
    } catch (err) {
      stats.rescanError = err && err.message ? String(err.message).slice(0, 120) : String(err)
      return null
    }
  }

  /**
   * 认领运行时真正在用的加密器（pack.js 内联那份），成功即打上补丁。
   *
   * pack 的 apply 与「本插件 apply」没有顺序保证：宿主冷启动时本插件先 apply，
   * 那时注入口还不存在。所以这里既做首次尝试，也作为重试定时器的回调 —— 只在
   * 还没认领到的时候继续试，认领成功后不再消耗任何资源。
   *
   * @returns 本次是否认领成功（此前已认领也算成功）
   */
  const adoptRuntimeEncryptor = () => {
    if (stats.effective === true) return true
    const Cls = readLiveEncryptor()
    if (Cls === null) return false
    patchTarget(ADOPT_LABEL, Cls.prototype, Cls.prototype.prepareInfer)
    const labels = new Set(patched.map((p) => p.label))
    stats.targets = [...labels]
    stats.effective = true
    stats.adoptedAt = new Date().toISOString()
    stats.notes = collected.notes
    info('[model-failover] qoder 压缩 shim 已认领运行时加密器（pack:__mfQoderEncryptor），此后 qoder 请求走「明文进 bili → 压缩 → 再加密发上游」')
    return true
  }
  adoptRuntimeEncryptor()
  if (stats.effective !== true) {
    stats.effective = false
    stats.notes = [
      ...collected.notes,
      '还没认领到运行时加密器（globalThis.__mfQoderEncryptor 为空）：dsh-our-free-model 的 pack 尚未 apply，本 shim 会继续重试认领',
    ]
  }

  // 无论有没有打到类，都给真实 adapter 装传送门（诊断 + 覆盖率证明）。
  const portals = installPortals(collected.adapters, stats)

  /**
   * 认领定时器跨重载共用一份：热替换只换回调，不叠加定时器。
   *
   * 只在「注入口有可能出现、但此刻还没有」时启动；认领成功或插件卸载即自我注销。
   * unref 让它不拖住进程退出。
   */
  const retry = previous !== undefined && previous.retry !== undefined
    ? previous.retry
    : { fn: null, timer: null, ticks: 0 }
  retry.fn = adoptRuntimeEncryptor
  stats.adoptTicks = retry.ticks
  if (stats.effective !== true && hookPossible && retry.timer === null && typeof setInterval === 'function') {
    retry.timer = setInterval(() => {
      retry.ticks += 1
      stats.adoptTicks = retry.ticks
      const slot = globalThis[STATE_KEY]
      if (slot === undefined || retry.fn === null || retry.ticks > ADOPT_MAX_TICKS) {
        clearInterval(retry.timer)
        retry.timer = null
        return
      }
      // 只换 impl 的话，这里可能仍是旧模块的回调；旧的也能用（认领逻辑与模块版本无关）
      if (retry.fn()) {
        clearInterval(retry.timer)
        retry.timer = null
      }
    }, ADOPT_INTERVAL_MS)
    if (typeof retry.timer.unref === 'function') retry.timer.unref()
  }

  /**
   * 对账定时器：跨热替换共用一份，只换回调。
   *
   * 类原型的补丁只在「同一份模块拷贝」的实例之间传递。宿主换了拷贝（pack 自更新、
   * fiber 重启后重新 import）就会冒出一个没打过补丁的类，而进程里其它几份补丁仍在，
   * /status 依旧报已接管 —— 这正是 2026-10-30 之前 counters 全 0 的成因。对账间隔里
   * 重新扫一遍注册表，把新冒出来的拷贝补上，代价是每拍两次 Map 查找（ESM import 已被
   * 模块缓存挡住）。unref 让它不拖住进程退出。
   */
  const reconcile = previous !== undefined && previous.reconcile !== undefined
    ? previous.reconcile
    : { fn: null, timer: null, ticks: 0 }
  reconcile.fn = rescanTargets
  stats.reconcileTicks = reconcile.ticks
  if (reconcile.timer === null && typeof setInterval === 'function') {
    reconcile.timer = setInterval(() => {
      reconcile.ticks += 1
      const state = globalThis[STATE_KEY]
      if (state === undefined || reconcile.fn === null) {
        clearInterval(reconcile.timer)
        reconcile.timer = null
        return
      }
      state.stats.reconcileTicks = reconcile.ticks
      state.stats.lastReconcileAt = Date.now()
      Promise.resolve(reconcile.fn()).catch(() => { /* 对账失败下一拍再来 */ })
    }, RECONCILE_INTERVAL_MS)
    if (typeof reconcile.timer.unref === 'function') reconcile.timer.unref()
  }

  if (previous !== undefined && previous.port === port && previous.server !== undefined) {
    previous.impl = impl
    previous.patched = patched
    previous.retry = retry
    previous.reconcile = reconcile
    info('[model-failover] qoder 压缩 shim 已热替换实现（继续复用 127.0.0.1:' + port + '，覆盖 ' + patched.length + ' 个目标）')
    return { status: () => ({ ...stats, liveSeen: readLiveEncryptor() !== null }), stop: previous.stop }
  }
  if (previous !== undefined) await previous.stop()

  const server = http.createServer((req, res) => {
    const state = globalThis[STATE_KEY]
    const current = state === undefined ? impl : state.impl
    current.handle(req, res)
  })

  let stopped = false
  /** 退场：把 dispatcher 换回原始实现、停止监听。幂等。 */
  const stop = async () => {
    if (stopped) return
    stopped = true
    if (retry.timer !== null) {
      try { clearInterval(retry.timer) } catch { /* 已停 */ }
      retry.timer = null
    }
    for (const p of patched) {
      try { if (p.holder !== undefined && p.holder.prepareInfer === p.fn) p.holder.prepareInfer = p.box.original } catch { /* 还原失败不影响进程退出 */ }
      // dispose 包装同样要撤：留着它会让「借出」之外的释放路径仍走我们的分支。
      if (p.disposeBox !== undefined) {
        try { if (p.holder.dispose === p.disposeBox.fn) p.holder.dispose = p.disposeBox.original } catch { /* 同上 */ }
      }
    }
    if (reconcile.timer !== null) {
      try { clearInterval(reconcile.timer) } catch { /* 已停 */ }
      reconcile.timer = null
    }
    // 排了延后归还的条目在退场时要立刻结算：定时器 unref 过，但留着它们会让
    // 已经没人用的 wasm 上下文一直占着内存。只结算定时器，不清 pending —— 退场
    // 期间可能还有请求正在往返，137 条 410 会把它打回直发。
    for (const [, entry] of impl.pending) {
      if (entry.releaseTimer !== undefined) {
        try { clearTimeout(entry.releaseTimer) } catch { /* 已停 */ }
        entry.releaseTimer = undefined
        impl.release(entry.self)
      }
    }
    for (const restore of portals) { try { restore() } catch { /* 同上 */ } }
    try {
      const state = globalThis[STATE_KEY]
      if (state !== undefined && state.stop === stop) delete globalThis[STATE_KEY]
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

  // listen 的失败是异步 'error' 事件：没有监听器时它就是未捕获异常，会结束整个宿主
  // 进程（端口被占是常态：旧实例还没退干净、或另一份部署用同一个端口）。本 shim 的
  // 承诺是「装不上只告警、qoder 退回直发」，所以必须折成可捕获的失败，并把已经打上的
  // 补丁与 portal 全部还原，不留半接管状态。
  try {
    await new Promise((done, fail) => {
      const onError = (err) => { server.removeListener('listening', onListening); fail(err) }
      const onListening = () => { server.removeListener('error', onError); done() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    })
  } catch (err) {
    stats.lastError = '监听 127.0.0.1:' + port + ' 失败：' + (err && err.message ? err.message : String(err))
    await stop()
    throw err
  }
  // 监听之后的运行时错误同样不能让进程崩：记进 /status，让受影响的请求各自失败。
  server.on('error', (err) => { stats.lastError = '监听期间错误：' + (err && err.message ? err.message : String(err)) })
  globalThis[STATE_KEY] = { port, wasmPath, stats, impl, patched, portals, retry, reconcile, server, stop }
  info('[model-failover] qoder 压缩 shim 已监听 127.0.0.1:' + port + '（明文经 bili 压缩后再加密发往上游；覆盖 ' + patched.length + ' 个目标：' + stats.targets.join(', ') + '）')

  /**
   * 句柄。status() 里的 liveSeen 是**实时**读的：stats.effective 只在认领那一刻写一次，
   * 而注入口可能在本插件 apply 之后才由 pack 写好，两者不一致时 liveSeen 能说明到底是
   * 「进程里没有」还是「有但没认领」。
   */
  return { status: () => ({ ...stats, liveSeen: readLiveEncryptor() !== null }), stop }
}
