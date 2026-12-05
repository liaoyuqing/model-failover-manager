/**
 * Host-side composition of the lane pool.
 *
 * ## What changed, and why the old invariant is gone
 *
 * The pool used to fan out by rewriting bili's `globalThis.fetch` hop. That can
 * only ever move **model** calls: bili's tools and `/__bili/` control surface use
 * `register.base` and never cross that chain, so a conversation living on a lane
 * answered `404 unknown plugin conversation` for every tool call.
 *
 * The fan-out point is now bili's attach origin (see `bili-router.mjs`): the
 * router is a real listening socket, bili is told to attach to it through
 * `BILLION_CONTEXT_ATTACH`, and both traffic kinds arrive there. Nothing fights
 * for bili's own lane port — the router listens on its own port and treats bili's
 * instance as the home upstream.
 *
 * ## Failure posture
 *
 * Lanes are started first and published to the router only while they answer. With
 * no healthy lane the router still works: every request goes to bili's own
 * instance, exactly as before the pool existed. A missing bili installation stops
 * the pool before anything is spawned or any environment variable is touched.
 *
 * @module model-failover-manager/bili-pool-host
 */

import { statSync } from 'node:fs'
import { join } from 'node:path'

import { createLaneSupervisor, planLanes, probeLane } from './bili-lanes.mjs'

/**
 * Start the pool: bring up the lanes, then publish the healthy ones to the router.
 *
 * @param {object} params Call parameters.
 * @param {{info: Function, warn: Function}} params.logger Plugin logger.
 * @param {object|null} params.router Router handle from `startBiliRouter`, or null
 *   when the pool must not run (disabled, or bili is not installed).
 * @param {(reason: string) => void} [params.onFatal] Called when the pool cannot keep
 *   its promise and the attach announcement must be withdrawn.
 * @param {object} params.options Validated pool options.
 * @param {boolean} params.options.enabled Master switch.
 * @param {number} params.options.lanes Lane count.
 * @param {number} params.options.basePort First lane port.
 * @param {number} params.options.lanePort bili's own instance port (router home).
 * @param {string} params.options.stateDir State root for lanes and the sticky map.
 * @param {string} params.options.biliScript Absolute path to bili's `dist/index.js`.
 * @param {number} params.options.healthIntervalMs Upstream probe interval.
 * @param {number} [params.options.pageCacheKib] SQLite page cache per instance's
 *   `index.db`, in KiB. 0 leaves SQLite's own default in place.
 * @param {string} [params.options.reason] Why the router is absent.
 * @returns {Promise<object|null>} Handle with `status()` and `stop()`, or null when disabled.
 */
export async function startBiliPool({ logger, router, onFatal, options }) {
  if (!options.enabled) return null

  const log = (line) => logger.info(`[model-failover] bili 池：${line}`)

  // 没有路由就没有分流点：不起 lane、不碰环境变量，只把原因如实报给 /status。
  if (router === null || router === undefined) {
    const reason = options.reason ?? '路由未就绪'
    logger.warn(`[model-failover] bili 池未启动：${reason}`)
    return {
      status: async () => ({
        enabled: true,
        attached: false,
        reason,
        home: null,
        lanes: [],
        healthy: [],
      }),
      stop: async () => {},
    }
  }

  const supervisor = createLaneSupervisor({
    stateDir: options.stateDir,
    biliScript: options.biliScript,
    pageCacheKib: options.pageCacheKib,
    log,
  })
  const plan = planLanes(options.lanes, options.basePort)
  const state = { attached: false, reason: '', startedAt: null }
  /** @type {NodeJS.Timeout|null} */
  let healthTimer = null
  /** @type {number[]} */
  let healthyPorts = []

  /** 连续多少次探测失败才把一个还活着的 lane 从可用集合里摘掉。 */
  const HEALTH_FAIL_TOLERANCE = 3
  /** @type {Map<number, number>} */
  const failStreak = new Map()

  /**
   * Health for every recorded lane, from a single index read per instance.
   *
   * The router's ownership scan already asks each instance for its session index,
   * and bili answers that from synchronous storage work on its own event loop — a
   * 344 MB instance takes about half a second. Probing on top of the scan made
   * every instance serve that read twice per interval (three times once the
   * settings page polls `/status`), so health now reuses the scan and only falls
   * back to a direct probe for an instance the scan did not reach, or when the
   * scan is older than one health interval.
   *
   * @returns {Promise<Array<object>>} One entry per recorded lane, with `health`.
   */
  const laneHealth = async () => {
    const rows = await supervisor.status({ probe: false })
    let scan = null
    if (typeof router.scanNow === 'function') {
      try {
        scan = await router.scanNow()
      } catch {
        scan = null
      }
    }
    const fresh = scan !== null && Date.now() - scan.at <= options.healthIntervalMs
    return Promise.all(rows.map(async (lane) => {
      if (lane.alive !== true) return lane
      const scanned = fresh ? scan.ports[String(lane.port)] : undefined
      if (scanned !== undefined) {
        return { ...lane, health: { ok: scanned.ok, status: scanned.ok ? 200 : 0, ms: scanned.ms } }
      }
      return { ...lane, health: await probeLane(lane.port) }
    }))
  }

  /**
   * Lane ports that may take traffic right now.
   *
   * A live process that misses one probe stays published: bili can be too busy
   * folding a large conversation to answer within the deadline, and pulling it out
   * of the set would push its conversations onto the default instance for as long
   * as the flap lasts. Only a dead process drops immediately; a live one has to
   * fail repeatedly.
   *
   * @returns {Promise<number[]>} Publishable lane ports.
   */
  const probeLanes = async () => {
    const rows = await laneHealth()
    /** @type {number[]} */
    const next = []
    for (const lane of rows) {
      if (lane === null || typeof lane.port !== 'number') continue
      const alive = lane.alive === true
      if (alive && lane.health?.ok !== false) {
        failStreak.delete(lane.port)
        next.push(lane.port)
        continue
      }
      if (!alive) {
        failStreak.delete(lane.port)
        continue
      }
      const streak = (failStreak.get(lane.port) ?? 0) + 1
      failStreak.set(lane.port, streak)
      if (streak < HEALTH_FAIL_TOLERANCE) next.push(lane.port)
    }
    return next
  }

  /**
   * Stored bytes per lane port, so the router can steer new conversations at the
   * lightest instance instead of trusting a hash to balance sizes.
   *
   * @returns {Record<number, number>} Lane port to `index.db` size in bytes.
   */
  const laneWeights = () => {
    /** @type {Record<number, number>} */
    const weights = {}
    for (const lane of supervisor.readState().lanes) {
      if (typeof lane?.port !== 'number') continue
      try {
        weights[lane.port] = statSync(join(supervisor.laneDir(lane.name), 'sessions', 'index.db')).size
      } catch {
        /* 还没有库（刚起或还没写入）就当它最轻 */
        weights[lane.port] = 0
      }
    }
    return weights
  }

  // 默认实例必须由本插件提供：一旦宣告了附着目标，bili 就明确拒绝再派生第二个实例
  // （"explicit attach target … NOT spawning a second instance"），路由的 home 就没有着落。
  // 它用 bili 自己配置里的 sessions.dir 起，老会话的压缩状态原样保留。
  const home = await supervisor.ensureHome(options.lanePort)
  if (!home.ok) {
    const reason = `bili 自己的实例（端口 ${options.lanePort}）起不来：${home.error ?? '未知原因'}；已撤回附着宣告，宿主会退回它自带的单实例`
    logger.warn(`[model-failover] bili 池未接管：${reason}`)
    if (typeof onFatal === 'function') onFatal(reason)
    return {
      status: async () => ({
        enabled: true,
        attached: false,
        reason,
        home,
        lanes: [],
        healthy: [],
      }),
      stop: async () => {},
    }
  }
  log(`默认实例 ${options.lanePort} ${home.action}${home.pid === null ? '' : `（pid ${home.pid}）`}`)
  // 复用的默认实例不是本插件拉起的，也就没有走过预加载：页缓存只覆盖 lane。
  // 它是背着最大那个库的实例，不说清楚就会以为"池里所有实例都调过了"。
  if (options.pageCacheKib > 0 && home.pid === null) {
    logger.warn(`[model-failover] 默认实例 ${options.lanePort} 是先前就在运行的进程，页缓存 ${options.pageCacheKib} KiB 对它不生效（只对 lane 生效）；要让它也生效需重启该实例`)
  }

  const lanes = await supervisor.ensureLanes(plan)
  healthyPorts = await probeLanes()

  // 一个 lane 都没有也照常运行：路由把一切交给 bili 自己的实例，压缩行为与池出现前一致。
  router.setLanes(healthyPorts, laneWeights())
  state.attached = healthyPorts.length > 0
  state.startedAt = new Date().toISOString()
  if (healthyPorts.length === 0) {
    state.reason = '没有可用的 lane（全部起不来或没通过 /status 探测），全部流量留在 bili 自己的实例'
    logger.warn(`[model-failover] bili 池未接管：${state.reason}`)
  } else {
    log(`已发布 ${healthyPorts.length} 个实例给路由：${healthyPorts.join(', ')}`)
  }

  healthTimer = setInterval(() => {
    void (async () => {
      try {
        healthyPorts = await probeLanes()
        router.setLanes(healthyPorts, laneWeights())
      } catch {
        /* 探测失败保持上一次的可用集合，别因为一次抖动停掉分流 */
      }
    })()
  }, options.healthIntervalMs)
  if (typeof healthTimer?.unref === 'function') healthTimer.unref()

  /** @returns {Promise<object>} Live pool status for `/status`. */
  const status = async () => ({
    enabled: true,
    attached: state.attached,
    reason: state.reason,
    startedAt: state.startedAt,
    lanePort: options.lanePort,
    pageCacheKib: supervisor.pageCacheKib,
    home,
    healthy: healthyPorts,
    lanes: await laneHealth(),
  })

  const stop = async () => {
    if (healthTimer !== null) clearInterval(healthTimer)
    healthTimer = null
    state.attached = false
    // 先撤分流再停进程：中间那一瞬的请求会回到 bili 自己的实例，而不是打到一个正在退出的 lane。
    router.setLanes([])
    const stopped = supervisor.stopAll()
    if (stopped.length > 0) log(`已停止 ${stopped.join(', ')}`)
    // 默认实例故意留着：它就是 bili 本来会自己拉起的那个代理，池撤掉后宿主会重新收养它。
  }

  // 保留 lanes 变量供排障：起 lane 时的失败原因就写在里面（status() 会重新探测）。
  void lanes

  return { status, stop }
}
