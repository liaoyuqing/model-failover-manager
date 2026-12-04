/**
 * qoder 家族路由的「压缩形态」判定。
 *
 * ## 三种形态
 *
 * 同一个裸名 `qoder` 在注册表里可能有三种完全不同的实现，它们拿到上下文压缩的
 * 方式也完全不同——守卫必须分清，否则要么把「本来有压缩」的路由误降级，要么把
 * 「根本没压缩」的路由误报成已覆盖（2026-10-26 那种静默失效）：
 *
 *  · `shim-patched` —— channel-pack / providers-hub 那份 `QoderEncryptedInfer`：
 *    正文 WASM 加密后直发 `openapi.qoder.*`，bili 既认不出路径也解不了密文。
 *    只有本插件的 qoder 压缩 shim 把 `prepareInfer` 换成「明文 OpenAI 指向本机
 *    `/chat/completions`」之后才有压缩（见 qoder-compress-shim.mjs）。
 *
 *  · `native-loopback` —— `@dmh2002/dsh-connect-qoder`：它是 pi-ai 适配器，请求是
 *    **明文 OpenAI**，发到它自己进程内的 loopback shim（`http://127.0.0.1:<port>/v1/chat/completions`），
 *    由那个 shim 再加密发上游。关键点：bili 的 `isModelApiUrl` **不看主机名**，
 *    只认路径后缀 `/chat/completions`，所以这条 loopback 请求天然会被 bili 改写、
 *    压缩、再回投到同一个 loopback 端口。实测 bili 日志里 `forward POST →
 *    http://<loopback>:49552/v1/chat/completions` 伴随 `inbound=8.4MiB
 *    outbound=341KiB` 就是这条链路。**因此 connect-qoder 不需要任何 shim
 *    就已经有 bili 压缩**——它不在「压缩旁路」名单里，也不该被降级。
 *
 *  · `encrypted` —— 有 `prepareInfer` 但 shim 没接管到运行时那份拷贝：仍然直发
 *    加密端点、没有压缩，必须按旁路处理。
 *
 * `unknown` 用于注册表里查不到该 provider、或结构不认识：保守按「未覆盖」处理
 * （宁可降级也不谎报已覆盖）。
 *
 * 本模块不读 ctx 之外的状态，函数接受注册表 Map，便于离线自检。
 *
 * @module model-failover-manager/qoder-route-kind
 */

import { bareProvider } from './provider-prefix.mjs'

/** qoder 家族的裸 id。与 qoder-compress-shim.mjs 的 SHIM_PROVIDER_IDS 保持同步。 */
export const QODER_FAMILY = new Set(['qoder', 'qodercn', 'qoder-global'])

/**
 * 从 adapter 的配置里找「这条路由往哪发」的 baseUrl 线索。
 *
 * connect-qoder 的 profile 形如
 * `{ provider, displayName, ..., piProvider, ...REQUEST_IMAGE_BUDGETS }`，其中
 * `piProvider` 是 pi-ai 的 provider 对象（带 `models` 数组与 `getModels()`）。
 * 模型描述符的 `baseUrl` 是 `http://127.0.0.1:<port>/v1`。不同 pi-ai 版本把
 * models 挂在 `provider.models` 或 `provider.getModels()`，这里两种都试。
 *
 * @param {object} adapter llm 注册表里的 adapter。
 * @returns {string} 找到的第一个 baseUrl（可能为空串）。
 */
export function adapterBaseUrlOf(adapter) {
  if (adapter === null || typeof adapter !== 'object') return ''
  const pick = (provider) => {
    if (provider === null || typeof provider !== 'object') return ''
    if (typeof provider.baseUrl === 'string' && provider.baseUrl) return provider.baseUrl
    const fromArray = (arr) => {
      if (!Array.isArray(arr)) return ''
      for (const m of arr) {
        if (m !== null && typeof m === 'object' && typeof m.baseUrl === 'string' && m.baseUrl) return m.baseUrl
      }
      return ''
    }
    const direct = fromArray(provider.models)
    if (direct) return direct
    try {
      const got = typeof provider.getModels === 'function' ? provider.getModels() : null
      const fromGetter = fromArray(got)
      if (fromGetter) return fromGetter
    } catch { /* getModels 抛错时按没有线索处理 */ }
    return ''
  }
  // 路径一：adapter.config.profiles() 里各 profile 的 piProvider。
  try {
    const cfg = adapter.config
    const profiles = cfg !== null && cfg !== undefined && typeof cfg.profiles === 'function' ? cfg.profiles() : null
    if (profiles !== null && profiles !== undefined && typeof profiles.forEach === 'function') {
      let found = ''
      profiles.forEach((profile) => {
        if (found) return
        if (profile === null || typeof profile !== 'object') return
        found = pick(profile.piProvider) || (typeof profile.baseUrl === 'string' ? profile.baseUrl : '')
      })
      if (found) return found
    }
  } catch { /* 结构不认识就继续找别的线索 */ }
  // 路径二：adapter 自身直接带 baseUrl / models（少数装配方式）。
  return pick(adapter)
}

/**
 * 判断一个 baseUrl 是否指向本机 loopback。
 *
 * @param {unknown} url 任意字符串。
 * @returns {boolean} 是 loopback 则为 true。
 */
export function isLoopbackBaseUrl(url) {
  const s = String(url ?? '')
  if (!s) return false
  try {
    const { hostname } = new URL(s)
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
  } catch {
    return false
  }
}

/**
 * 判定一条 qoder 路由此刻的压缩形态。
 *
 * @param {string} provider 注册表 id（可带前缀）。
 * @param {Map<string, object>|null|undefined} registry llm 的 adapter 注册表。
 * @param {(provider: string) => boolean} [shimCovers] 现成的 shim 覆盖判定（channel-pack 那份）。
 * @returns {{kind: 'shim-patched'|'native-loopback'|'encrypted'|'unknown', id: string|null, baseUrl: string, hasPrepareInfer: boolean, shimCovers: boolean}}
 *   kind 为压缩形态；id 为命中的注册表 id；baseUrl 为探测到的地址线索。
 */
export function qoderRouteKindOf(provider, registry, shimCovers) {
  const bare = bareProvider(provider)
  const fallback = { kind: 'unknown', id: null, baseUrl: '', hasPrepareInfer: false, shimCovers: false }
  if (!QODER_FAMILY.has(bare)) return fallback
  if (registry === null || registry === undefined || typeof registry.forEach !== 'function') return fallback
  // 先认**精确 id**（调用方通常传 liveProviderIdOf 的结果），这样多前缀下不会挑错
  // 路由；注册表里没有精确 id 时再退回「按裸名找第一条活 adapter」。
  let hit = null
  const extract = (reg) => {
    const adapter = reg !== null && typeof reg === 'object' && reg.adapter !== undefined ? reg.adapter : reg
    return adapter !== null && typeof adapter === 'object' ? adapter : null
  }
  try {
    const exact = registry.get?.(String(provider))
    if (exact !== undefined && exact !== null) {
      const adapter = extract(exact)
      if (adapter !== null) hit = { id: String(provider), adapter }
    }
  } catch { /* get 不可用则退回扫描 */ }
  if (hit === null) {
    registry.forEach((reg, key) => {
      if (hit !== null) return
      const id = String(key ?? '')
      if (id === '' || bareProvider(id) !== bare) return
      const adapter = extract(reg)
      if (adapter === null) return
      hit = { id, adapter }
    })
  }
  if (hit === null) return fallback
  const { id, adapter } = hit
  const hasPrepareInfer = typeof adapter.prepareInfer === 'function' ||
    (typeof Object.getPrototypeOf === 'function' && (() => { try { return typeof Object.getPrototypeOf(adapter)?.prepareInfer === 'function' } catch { return false } })())
  const baseUrl = adapterBaseUrlOf(adapter)
  const covered = typeof shimCovers === 'function' ? !!shimCovers(provider) : false
  const info = { id, baseUrl, hasPrepareInfer, shimCovers: covered }
  // 明文 loopback（connect-qoder）：bili 原生就能压缩，不需要 shim。
  if (isLoopbackBaseUrl(baseUrl)) return { kind: 'native-loopback', ...info }
  // 有 prepareInfer 的加密器：看 shim 有没有接管到运行时那份。
  if (hasPrepareInfer) return { kind: covered ? 'shim-patched' : 'encrypted', ...info }
  // 结构不认识：保守按未覆盖处理。
  return { kind: 'unknown', ...info }
}
