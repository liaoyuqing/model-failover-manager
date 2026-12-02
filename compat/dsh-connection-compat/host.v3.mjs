/**
 * dsh-connection-compat — 运行时给 `ctx.connection` 补回被删除的 requestRejection()。
 *
 * 背景（不改任何包文件，也不改第三方插件的代码，只在内存里补一个方法）：
 * `HostConnectionService.requestRejection()` 在 commit 71753fdf91
 * 「refactor(connection): add connection auth provider for remote connection (#8266)」
 * （2026-11-12，0.2.2-rc.2 起的迁移项）中被删除。旧实现是：
 *     requestRejection(request) {
 *       const admission = this.admit(request)
 *       return 'rejection' in admission ? admission.rejection : undefined
 *     }
 * 官方的等价替代表述见 docs/upgrade-guide/v0.2.2-rc.2/connection-page-peer/guide.zh.md
 * 第 2 条：「使用 `admit` 替代 `requestRejection`」。
 *
 * 为什么必须补：仍在调用旧 API 的插件里，dsh-better-sidebar 0.32.1 的
 * `const fence = (req) => ctx.connection.requestRejection(req) === void 0`
 * 是唯一没有 typeof 保护的调用点。它挂在 11 条 webServer 路由的入口，
 * 于是每次请求都同步抛 TypeError，被 @deepseek-ai/dsh-host-webserver 的
 * 兜底 listener catch 接住（packages/host/webserver/src/index.ts:650-663
 * 「Per-request failures log and answer 400 — never a process exit」），
 * 写出一份空 body 的 400。在书房点开 md 时右侧面板报的就是这个 400。
 *
 * 关键（v2，2026-11-14）：必须用 `Symbol.for('cordis.original')` 取出真实服务实例
 * 再调 admit()。Cordis 把服务包成按「访问方 scope」解析的可追踪代理；从代理上
 * 调 admit() 时 `this` 会被换成访问方的 shadow 上下文，于是 `admit()` 内部的
 * `this.authentication` 变成一次服务查找 `connection.authentication`，而访问方
 * （本插件、dsh-better-sidebar、dshmarket）都没 inject 这个名字，于是抛
 *     cannot get property "connection.authentication" without inject
 * 这正是本插件 v1 的失效原因：v1 闭包捕获的是自己的代理，所以
 * 补回来的 requestRejection() 每次调用都抛异常 —— 书房 md 依旧 400，
 * 插件市场的门禁（dshmarket 的 refuseUnadmitted，捕获异常后按 403 处理）
 * 报出「这个请求来自不受信任的地址，已拒绝」。
 *
 * 语义对齐：本方法只回答「这个请求会不会被拒」，成功时返回 undefined，
 * 不返回 Peer、不建立身份、不改变任何状态 —— 与旧签名
 * `requestRejection(request): 401 | 403 | undefined` 完全一致
 * （旧类型定义 ConnectionRequestRejection = 401 | 403 | undefined）。
 * 注意新版 admit 还会返回 503（认证提供者失败），旧签名没有 503；
 * 503 表示「拒绝」，一律映射成 undefined 以外的值即可让 fence 拒绝该请求，
 * 因此保留 503 原值不会放松任何判定，也不会让本该被拒的请求通过。
 *
 * 若将来本体重新提供 requestRejection()，本插件自动让位，不做任何覆盖。
 */

export const name = 'connection-compat'

/** 依赖注入：等服务就绪后再挂载，避免读到 undefined。 */
export const inject = ['connection']

/** 目标服务名。 */
const SERVICE = 'connection'

/** Cordis 可追踪代理上指回真实服务实例的符号。 */
const ORIGINAL = Symbol.for('cordis.original')

/**
 * 取出可追踪代理背后的真实服务实例。
 * @param value - `ctx.get()` / `ctx.connection` 拿到的服务值，可能是代理。
 * @returns 真实实例；不含该符号时原样返回。
 */
function rawServiceOf(value) {
  if (value === null || value === undefined) return value
  try {
    // 代理的 get trap 对该符号直接返回 target。
    const original = value[ORIGINAL]
    return original === undefined ? value : original
  } catch {
    return value
  }
}

/**
 * 旧 requestRejection() 的等价实现：走新版 admit()，只取拒绝状态。
 * @param raw - 真实 connection 服务实例（必须带可调用的 admit）。
 * @param request - 请求头与取消/断连事实，与旧签名同一形状。
 * @returns 401/403/503 表示拒绝，undefined 表示放行。
 * @throws 当 admit() 自身抛出时原样向上抛，由调用方的路由兜底处理。
 */
function requestRejectionOf(raw, request) {
  const admission = raw.admit(request)
  // admit 的两种结果：{ peer } 放行，{ rejection } 拒绝。
  // 只读 rejection，避免把 Peer 泄漏给只想要布尔判定的旧消费者。
  return admission !== null && typeof admission === 'object' && 'rejection' in admission
    ? admission.rejection
    : undefined
}

/**
 * 在一个对象上定义 requestRejection()。
 * @param target - 挂载目标（服务实例或其原型）。
 * @param impl - requestRejection() 实现。
 * @returns 挂载后 `target.requestRejection` 是否可调用。
 */
function defineRequestRejection(target, impl) {
  if (target === null || typeof target !== 'object' && typeof target !== 'function') return false
  try {
    Object.defineProperty(target, 'requestRejection', {
      value: impl,
      configurable: true,
      writable: true,
      enumerable: false,
    })
    return typeof target.requestRejection === 'function'
  } catch {
    return false
  }
}

/**
 * 挂载插件。
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
  const service = ctx.get(SERVICE) ?? ctx.connection
  if (service === undefined || service === null) {
    ctx.logger?.warn?.('connection-compat: connection 服务不可用，未挂载')
    return
  }
  // 真实实例：代理上调用 admit() 会因 `this.authentication` 的 scope 解析而抛错。
  const raw = rawServiceOf(service)

  // 本体若重新提供该方法，它是类上的原型方法；本插件挂的是实例自有属性。
  // 只让位给原型上的实现，实例自有属性一律当作本插件（或旧版本插件）挂的，
  // 允许被本版覆盖 —— 否则 v1 留下的坏实现会一直生效。
  if (raw !== null && raw !== undefined && typeof Object.getPrototypeOf(raw)?.requestRejection === 'function') {
    ctx.logger?.info?.('connection-compat: 本体已提供 connection.requestRejection()，插件让位')
    return
  }
  if (typeof raw.admit !== 'function') {
    ctx.logger?.warn?.('connection-compat: connection.admit() 不可用，无法补回 requestRejection()')
    return
  }

  // 用箭头函数固定真实实例，避免 this 被换成访问方的 shadow 上下文。
  const impl = request => requestRejectionOf(raw, request)
  let mounted = defineRequestRejection(raw, impl)

  // 实例上不可写时（代理/冻结）退到原型：消费方从原型链同样能取到。
  if (!mounted) {
    mounted = defineRequestRejection(Object.getPrototypeOf(raw), impl)
  }
  // 从另一个上下文重新取一次服务，确认补上的方法对消费方真实可见。
  if (mounted) {
    const again = ctx.get(SERVICE)
    mounted = again !== undefined && typeof again.requestRejection === 'function'
  }

  if (mounted) {
    ctx.logger?.info?.('connection-compat: 已补回 ctx.connection.requestRejection()（0.2.2-rc.2 起官方移除，改用 admit）')
  } else {
    ctx.logger?.warn?.('connection-compat: 未能挂载 requestRejection()，旧版插件仍会收到空 body 的 400')
  }
}
