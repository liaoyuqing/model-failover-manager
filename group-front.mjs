/**
 * group-front.mjs — 分组前端：让 bili 眼里的 origin 与 model 都恒定。
 *
 * ## 为什么需要它
 *
 * bili 的「身份快速路径」要求 **origin 和 model 都与上次记录一致**才信任 usage 基线，
 * 否则每轮降级成 `judging by this payload's own estimate`。而绑定分组（route 模式）的
 * 会话每轮按分组重选模型：分组同层是加权随机时，模型在两个渠道之间来回跳；失败切换、
 * 时段闸门翻转也会换模型。换一次模型，bili 就丢一次基线 → 改用自己的估算判窗 → 判超窗
 * → 发 EMERGENCY distill 逼模型蒸馏**已折叠的块** → 摘要不可能更短 →
 * `gate:no-net-shrink` 反复拒收。
 *
 * 前端把这件事从 bili 眼前移走：会话把请求发到**这一个**回环端点，`model` 字段填**组 id**，
 * 于是 bili 看到的是恒定 origin + 恒定 model；分组内部怎么换模型、怎么静默切换，
 * bili 完全看不见。
 *
 * ## 它与局域网网关的关系
 *
 * 实现完全复用 `lan-gateway.mjs`（同一套候选循环、静默切换、OpenAI SSE 回写），
 * 只改三处运行参数：
 *
 *   · **只绑 127.0.0.1**（局域网网关绑 0.0.0.0）：本机自己的会话流量不需要对外暴露；
 *   · **不要访问令牌**（局域网网关一律要 Bearer）：只监听回环，没有令牌也调不动；
 *   · **独立的进程级状态槽**（局域网网关用 `model-failover-manager.lan-gateway`）：
 *     两个实例互不接管对方的监听套接字。
 *
 * 内层派发走 `ctx.get('llm').stream()`，且**不带 agent**（purpose 为 `group-front`）——
 * bili 的接管闸门对无归属调用一律拒收并直发，所以内层腿不会再被压缩一次，
 * 压缩只发生在外层（会话归属）那一趟。
 *
 * ## 不变量
 *
 *   · 装不上只告警：前端缺失时行为回到今天（会话直连各渠道），不能让插件起不来；
 *   · 不改任何路由规则：分组、候选挑选、失败记账仍由 host.mjs 注入的 runtime 决定；
 *   · 不接管局域网网关：两个实例各用各的状态槽与端口。
 *
 * @module model-failover-manager/group-front
 */

/** 前端自己的进程级状态槽（与局域网网关那个分开，互不热替换）。 */
const FRONT_STATE_KEY = Symbol.for('model-failover-manager.group-front')

/**
 * 局域网网关模块的构建号：必须与 host.mjs 的 LAN_GATEWAY_BUILD 保持一致。
 *
 * 以前这里是**静态 import**（无查询串），于是前端拿到的永远是进程里那份无版本号的
 * lan-gateway 模块：改了网关代码、host 也升了构建号，局域网网关换上了新实现，前端却还在
 * 跑旧的那份（ESM 按 URL 缓存，插件重载不重启进程）。改成带构建号的动态 import 后，
 * 两边拿到的是同一个 URL、同一份实现，改网关时升一次号两边一起换。
 */
const LAN_GATEWAY_BUILD = '11'

/**
 * 启动（或接管）分组前端。
 *
 * @param {object} options - 启动参数。
 * @param {number} options.port - 监听端口（回环）。
 * @param {object} options.logger - 宿主的 ctx.logger（info/warn）。
 * @param {object} options.runtime - host.mjs 注入的路由回调（与局域网网关同一套）。
 * @returns {Promise<{status: () => object, stop: () => Promise<void>}>} 句柄。
 */
export async function startGroupFront({ port, logger, runtime }) {
  const { startLanGateway } = await import('./lan-gateway.mjs?v=' + LAN_GATEWAY_BUILD)
  return startLanGateway({
    port,
    logger,
    // 同一个 runtime 对象可能被两个实例共用；purpose 走副本，避免互相覆盖。
    runtime: { ...runtime, purpose: 'group-front' },
    // 令牌留空且 requireToken=false：只监听回环，不做鉴权。
    token: '',
    corsOrigin: null,
    bindHost: '127.0.0.1',
    requireToken: false,
    stateKey: FRONT_STATE_KEY,
  })
}
