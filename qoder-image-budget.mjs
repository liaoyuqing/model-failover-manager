/**
 * connect-qoder 图片预算运行时兼容补丁。
 *
 * ## 为什么需要它
 *
 * `@dmh2002/dsh-connect-qoder`（下称 connect-qoder）用 pi-ai 的 `PiAiAdapter`
 * 承载 qoder / qoder-global 两条路由，并在 `createQoderAdapter` 里自建了一份
 * resolved profile。它只填了**旧字段名**（`requestImageMaxBytes`），没有填
 * DSH 0.2.3 起 `resolveImageRequestBudget` 真正要读的 `requestImageBudgetCount`
 * ——于是：
 *
 *   allocatedBytes = floor(profile.maxRequestImageBytes / profile.requestImageBudgetCount / 4) * 3
 *                  = floor(20971520 / undefined / 4) * 3 = NaN
 *   maxImageBytes  = Math.min(NaN, profile.maxImageBytes ?? catalogBytes ?? 1048576) = NaN
 *
 * NaN 一路传到 `packages/attachment/attachment-local/src/request-image.ts` 的
 * `checkedInteger(target.maxImageBytes, 'Image request maxImageBytes')`，抛出：
 *
 *   Image request maxImageBytes must be a positive integer.
 *
 * 结果就是**这个渠道只要贴图就失败**，和上下文压缩完全无关。
 *
 * ## 为什么用运行时补丁，而不是改第三方包
 *
 * connect-qoder 自建 profile 是模块里的一个普通对象（`...REQUEST_IMAGE_BUDGETS`
 * 展开而来），`adapter.config.profiles()` 每次返回同一个 Map、Map 里是同一个
 * profile 对象（`invalidate()` 只是换了一个装着同一对象的 Map）。所以在**进程里**
 * 给那个 profile 对象补上两个键即可：
 *
 *   profile.requestImageBudgetCount = 14            （缺了它 → NaN）
 *   profile.maxImageBytes           = 1 MiB          （旧字段名在新宿主上的落点）
 *
 * 14 这个除数是 workbuddy / codearts 同族插件验证过的值：
 *   floor(20971520 / 14 / 4) * 3 = 1_123_473 > 1 MiB，所以 cap 生效在 1 MiB；
 *   换成 15 会得到 1_048_575（差 1 字节），20 只有 786_432，都会把上限压到 1 MiB 以下。
 *
 * 不改第三方包、不改任何磁盘文件；补丁只落在内存里的 profile 对象上，重启宿主（或
 * adapter 被重建）后宿主行为原样恢复。注意它是**就地改写**：停用本插件不会把已经补上的
 * 两个字段抹掉，要恢复只能重启。
 *
 * ## 模块边界
 *
 * 纯函数（`patchImageBudgetProfile` / `allocatedImageBytes` / `effectiveMaxImageBytes`）
 * 不依赖 ctx，可离线自检；`startQoderImageBudgetFix` 才读 llm 注册表并起一个可重试
 * 的认领定时器（connect-qoder 的 apply 与本插件 apply 没有顺序保证）。
 *
 * @module model-failover-manager/qoder-image-budget
 */

import { bareProvider, providerIdentity } from './provider-prefix.mjs'

/**
 * 会走 pi-ai 图片预算的 qoder 渠道（裸 id）。
 *
 * qoder / qoder-global 是 connect-qoder 的两条路由；qodercn 一并列出以防同名渠道
 * 也换成 pi-ai 实现时漏补（当前 qodercn 走 channel-pack，无此问题，补了也无副作用：
 * 只有 profile 里同时有 maxRequestImageBytes 且缺 requestImageBudgetCount 时才动手）。
 *
 * @type {ReadonlySet<string>}
 */
export const QODER_IMAGE_FAMILY = new Set(['qoder', 'qodercn', 'qoder-global'])

/** 每个请求可分摊的图片份数。14 让 20 MiB 的均分份额保持在 1 MiB 之上（见文件头）。 */
export const REQUEST_IMAGE_BUDGET_COUNT = 14

/** 单张图片的硬上限（与旧字段 requestImageMaxBytes 同值）。 */
export const MAX_IMAGE_BYTES = 1048576

/**
 * 按 DSH `resolveImageRequestBudget` 的公式算「均分份额」（未经 cap）。
 *
 * 与宿主实现逐字一致，只把 `undefined` / 非正数折算成 NaN，便于补丁自检判断结果
 * 是否为正。
 *
 * @param {{maxRequestImageBytes?: number, requestImageBudgetCount?: number}} profile
 * @returns {number} 均分字节数；参数缺失或非法时为 NaN。
 */
export function allocatedImageBytes(profile) {
  const max = profile === null || typeof profile !== 'object' ? undefined : profile.maxRequestImageBytes
  const count = profile === null || typeof profile !== 'object' ? undefined : profile.requestImageBudgetCount
  if (typeof max !== 'number' || !Number.isFinite(max)) return Number.NaN
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return Number.NaN
  return Math.floor(max / count / 4) * 3
}

/**
 * 补丁后的 `maxImageBytes`（与 host 的 `Math.min(allocated, cap)` 同形）。
 *
 * @param {{maxRequestImageBytes?: number, requestImageBudgetCount?: number, maxImageBytes?: number}} profile
 * @returns {number} 生效上限；无法算出正数时为 NaN。
 */
export function effectiveMaxImageBytes(profile) {
  const allocated = allocatedImageBytes(profile)
  const cap = profile !== null && typeof profile === 'object' && typeof profile.maxImageBytes === 'number' && profile.maxImageBytes > 0
    ? profile.maxImageBytes
    : MAX_IMAGE_BYTES
  return Math.min(allocated, cap)
}

/**
 * 给一个 resolved profile 就地补齐 DSH 0.2.3 需要的图片预算字段。
 *
 * 只在「profile 声明了 `maxRequestImageBytes`（说明它确实是本补丁要管的对象）且
 * 缺 `requestImageBudgetCount` / `maxImageBytes`」时动手；已经合规的 profile
 * （workbuddy、codearts、未来修好的 connect-qoder）原样返回 false。
 *
 * 安全性：补完后若均分份额算出 0（`maxRequestImageBytes` 极小），把份数降到 1，
 * 保证 `allocated >= 1`，不会把另一个非法值写进去。
 *
 * @param {object} profile resolved profile（就地修改）。
 * @returns {boolean} 是否改动过。
 */
export function patchImageBudgetProfile(profile) {
  if (profile === null || typeof profile !== 'object') return false
  const max = profile.maxRequestImageBytes
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return false
  let changed = false
  const countOk = typeof profile.requestImageBudgetCount === 'number' && Number.isFinite(profile.requestImageBudgetCount) && profile.requestImageBudgetCount > 0
  if (!countOk) {
    profile.requestImageBudgetCount = REQUEST_IMAGE_BUDGET_COUNT
    changed = true
  }
  const capOk = typeof profile.maxImageBytes === 'number' && Number.isFinite(profile.maxImageBytes) && profile.maxImageBytes > 0
  if (!capOk) {
    const legacy = typeof profile.requestImageMaxBytes === 'number' && Number.isFinite(profile.requestImageMaxBytes) && profile.requestImageMaxBytes > 0
      ? Math.floor(profile.requestImageMaxBytes)
      : MAX_IMAGE_BYTES
    const capped = Math.min(legacy, MAX_IMAGE_BYTES)
    profile.maxImageBytes = capped > 0 ? capped : MAX_IMAGE_BYTES
    changed = true
  }
  // 兜底：份数太大导致均分份额 < 1（宿主会再抛 INVALID_CONFIG）时降到 1。
  if (changed && !(allocatedImageBytes(profile) >= 1)) {
    profile.requestImageBudgetCount = 1
  }
  return changed
}

/**
 * 从 llm 注册表里找出本补丁该管的 profile 并就地修补。
 *
 * connect-qoder 的 adapter 是 `DefaultEffortAdapter extends PiAiAdapter`，对外暴露
 * `config.profiles()`（无参、返回 providerId -> profile 的 Map）。这里只按注册表 id
 * 的裸名过滤到 qoder 家族，避免碰到别的渠道的 profile。
 *
 * @param {object} ctx Cordis 上下文。
 * @param {ReadonlySet<string>} [family] 裸 id 集合，默认 {@link QODER_IMAGE_FAMILY}。
 * @returns {Array<{id: string, providerId: string, changed: boolean, maxImageBytes: number}>}
 *   命中的 profile 摘要（maxImageBytes 为修补后按宿主公式算出的生效上限）。
 */
export function collectQoderProfiles(ctx, family = QODER_IMAGE_FAMILY) {
  const out = []
  let registry = null
  try { registry = ctx?.get?.('llm')?.adapters ?? null } catch { registry = null }
  if (registry === null || registry === undefined || typeof registry.forEach !== 'function') return out
  registry.forEach((reg, key) => {
    const id = String(key ?? '')
    if (id === '' || !family.has(bareProvider(id))) return
    const adapter = reg !== null && typeof reg === 'object' && reg.adapter !== undefined ? reg.adapter : reg
    if (adapter === null || typeof adapter !== 'object') return
    let profiles = null
    try {
      const cfg = adapter.config
      profiles = cfg !== null && cfg !== undefined && typeof cfg.profiles === 'function' ? cfg.profiles() : null
    } catch { profiles = null }
    if (profiles === null || profiles === undefined || typeof profiles.forEach !== 'function') return
    profiles.forEach((profile, providerId) => {
      const changed = patchImageBudgetProfile(profile)
      out.push({ id, providerId: String(providerId), changed, maxImageBytes: effectiveMaxImageBytes(profile) })
    })
  })
  return out
}

/**
 * 启动图片预算补丁（事件认领 + 定时兜底）。
 *
 * 与 qoder 压缩 shim 的「认领」同因：connect-qoder 与本插件谁先 apply 没有保证，
 * 冷启动时本插件可能更早，`llm.adapters` 里还没有 qoder。区别在于这里不等：主路径
 * 是订阅 `llm/adapters-updated`（宿主每次 registerAdapter / replace 都会发），adapter
 * 一注册进来当场补；`intervalMs` 那拍只是兜底——事件没挂上、或被别的逻辑吞掉时仍能补。
 *
 * 补丁作用在 adapter 的 profile **对象**上（`config.profiles()` 每次返回同一个 Map、
 * 同一批对象，`invalidate()` 只换 Map 不换对象），所以一次成功即可长期有效；
 * 定时对账顺便兜住 adapter 整个被重建的情形。
 *
 * 定时器 `unref`，不拖住进程退出；`stop()` 幂等，会一并摘掉事件钩子。
 *
 * @param {object} options
 * @param {object} options.ctx Cordis 上下文（读 llm 注册表、订阅 adapters-updated）。
 * @param {object} [options.logger] Cordis logger。
 * @param {ReadonlySet<string>} [options.family] 裸 id 集合。
 * @param {number} [options.intervalMs] 兜底对账间隔，默认 1500ms。
 * @param {number} [options.maxTicks] 兜底最大拍数，默认 400。
 * @returns {{ status: () => object, stop: () => void }}
 */
export function startQoderImageBudgetFix(options = {}) {
  const ctx = options.ctx
  const logger = options.logger
  const family = options.family instanceof Set ? options.family : QODER_IMAGE_FAMILY
  const intervalMs = Number.isInteger(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : 1500
  const maxTicks = Number.isInteger(options.maxTicks) && options.maxTicks > 0 ? options.maxTicks : 400
  const stats = {
    enabled: true,
    patchedProfiles: 0,
    patchedAdapters: [],
    budgets: {},
    ticks: 0,
    eventHooked: false,
    lastError: null,
    lastAt: null,
  }
  let timer = null
  let offEvent = null
  let stopped = false

  /** 停掉兜底定时器（事件钩子已接管后续变化时调用）。 */
  const clearTimer = () => {
    if (timer !== null) {
      try { clearInterval(timer) } catch { /* 已停 */ }
      timer = null
    }
  }

  /**
   * 扫一遍注册表并修补。返回 true 表示「找到了 qoder 家族 adapter」。
   * 与 tick 计数无关：事件触发和定时触发都走这里。
   */
  const scan = () => {
    if (stopped) return true
    try {
      const found = collectQoderProfiles(ctx, family)
      if (found.length === 0) return false
      const touched = new Set()
      for (const f of found) {
        // budgets 始终记录按宿主公式算出的生效上限，方便 /status 直接看出「是不是正整数」
        stats.budgets[f.id + '/' + f.providerId] = f.maxImageBytes
        if (f.changed) {
          stats.patchedProfiles += 1
          touched.add(f.id)
        }
      }
      if (touched.size > 0) {
        stats.patchedAdapters = [...new Set([...stats.patchedAdapters, ...touched])]
        stats.lastAt = new Date().toISOString()
        if (logger !== undefined && logger !== null && typeof logger.info === 'function') {
          logger.info(`[model-failover] 已为 qoder 图片预算打补丁：${[...touched].join(', ')}（requestImageBudgetCount=${REQUEST_IMAGE_BUDGET_COUNT}, maxImageBytes=${MAX_IMAGE_BYTES}）`)
        }
      }
      // 已经找到并补好、且事件钩子在：后续变化由 llm/adapters-updated 兜住，兜底定时器可以收工。
      if (stats.eventHooked) clearTimer()
      return true
    } catch (err) {
      stats.lastError = String(err && err.message ? err.message : err).slice(0, 160)
      return false
    }
  }

  /** 定时拍：记一次 tick。 */
  const run = () => {
    if (stopped) return true
    stats.ticks += 1
    return scan()
  }

  run()

  // 首选：注册表一有变化就补（adapter 可能在 apply 之后才注册进来）。这条路径不靠
  // 轮询，冷启动时连一次 1500ms 的窗口都不必等。
  try {
    if (ctx !== null && ctx !== undefined && typeof ctx.on === 'function') {
      const off = ctx.on('llm/adapters-updated', () => { scan() })
      offEvent = typeof off === 'function' ? off : null
      stats.eventHooked = true
    }
  } catch (err) {
    stats.eventHooked = false
    stats.lastError = String(err && err.message ? err.message : err).slice(0, 160)
  }

  // 兜底：事件没挂上（旧宿主 / 取不到 ctx.on）或被别的逻辑吞掉时，定时对账仍在。
  if (typeof setInterval === 'function') {
    timer = setInterval(() => {
      if (stopped) return
      if (stats.ticks >= maxTicks) {
        try { clearInterval(timer) } catch { /* 已停 */ }
        timer = null
        return
      }
      run()
    }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  return {
    status: () => ({ ...stats, patchedAdapters: [...stats.patchedAdapters], budgets: { ...stats.budgets } }),
    stop: () => {
      stopped = true
      if (offEvent !== null) {
        try { offEvent() } catch { /* 已摘 */ }
        offEvent = null
      }
      if (timer !== null) {
        try { clearInterval(timer) } catch { /* 已停 */ }
        timer = null
      }
    },
  }
}
