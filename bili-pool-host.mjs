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

import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createLaneSupervisor, isProcessBusy, planLanes, probeHealth, probeLane } from './bili-lanes.mjs'

/** 本文件所在目录：看护脚本和它同放一处。 */
const HERE = dirname(fileURLToPath(import.meta.url))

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
  /** @type {NodeJS.Timeout|null} */
  let reviveTimer = null
  /** @type {number[]} */
  let healthyPorts = []

  /** 连续多少次探测失败才把一个还活着的 lane 从可用集合里摘掉。 */
  const HEALTH_FAIL_TOLERANCE = 3
  /** @type {Map<number, number>} */
  const failStreak = new Map()

  /**
   * 自动重启的退避表：连续失败一次翻一倍，封顶 10 分钟。
   *
   * lane 起来后几秒又死（端口冲突、库损坏、系统内存吃紧）是这个池最可能的
   * 失败形状；固定间隔重试等于拿 spawn 当忙等，会把日志和内存一起刷爆。
   */
  const REVIVE_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000]
  /**
   * 「活着但连续不应答」多久才算楔死并可重启。
   *
   * 不能沿用 HEALTH_FAIL_TOLERANCE：bili 折一个大会话时回 /__bili/sessions
   * 就是会超过探测超时，按三次就杀等于在用户正用它的时候换掉进程（README
   * 里那条规则就是为此写的）。这里要连续 60 个健康间隔（默认 5 分钟）都不
   * 应答，才认定它不是忙、是真楔死了——真机 2026-12-10 就是按 60 秒的阈值
   * 把正在折 10 MiB 会话的 lane 一轮一轮杀掉，每次重启又让路由拒连、进而把
   * 会话撕成两份。
   */
  const WEDGED_STREAK = 60
  /**
   * 「进程在满负荷工作」最多可以连续放过几次才真的按楔死重启。
   *
   * 端口不应答有两种完全不同的成因：进程死了/卡死，以及进程在满 CPU 做启动期的重活
   * （真机 lane-3 的 106 MB WAL 恢复要十几分钟）。只看端口会把后者一轮轮杀掉，每次都从头
   * 再来。所以先看 CPU 是不是在涨；在涨就放过，超过这个次数才认定它是真的卡死。
   * 按每 30 秒一次算，40 次约 20 分钟 —— 足够一条大 WAL 的 lane 恢复完。
   */
  const MAX_BUSY_SKIPS = 40
  /** @type {Map<string, number>} 每条 lane 已连续「忙」放过几次 */
  const busySkips = new Map()
  /**
   * 判定「这一轮没应答」之前，给一台可能只是忙的实例的宽裕时限。
   *
   * 路由的归属扫描给每台实例的时限很短（它要为新会话的分配负责），而 bili 是
   * 在自己的事件循环上用同步存储调用回答索引的——实测一次 ingest 能卡 3.6s。
   * 用扫描的结论直接判失败，会让一台只是在折大会话的 lane 被摘出健康集合、
   * 再被守护按楔死杀掉。
   */
  const PATIENCE_PROBE_TIMEOUT_MS = 5_000
  /**
   * 每条 lane 的重启现场。
   *
   * @type {Map<string, {attempts: number, nextAt: number, lastAt: number,
   *   action: string, error: string|null, pending: boolean}>}
   */
  const revive = new Map()
  /** 重启现场里最近一次的真实结果，供 /status 说明「为什么还没恢复」。 */
  let reviveBusy = false

  /** @param {string} name Lane name. @returns {object} Its revive record (created on demand). */
  const reviveRecord = (name) => {
    let record = revive.get(name)
    if (record === undefined) {
      record = { attempts: 0, nextAt: 0, lastAt: 0, action: '', error: null, pending: false }
      revive.set(name, record)
    }
    return record
  }

  /** @param {object} row Lane row from `laneHealth`. @returns {string} Why it is considered down. */
  const downReason = (row) => {
    if (row.alive !== true) return 'process-gone'
    if ((failStreak.get(row.port) ?? 0) >= WEDGED_STREAK) return 'wedged'
    return ''
  }

  /**
   * 把一条已经不可用的 lane 重新拉起来。
   *
   * `ensureLanes` 只在池重建时跑一次，之后进程没了就再也没人管：健康巡检只
   * 把它从发布列表里摘掉，路由随后把所有流量交给默认实例，界面上的表现就是
   * 「lane 停了而且不会回来」。这里补上那半边。
   *
   * 一次只修一条：并行重启多条会让几条同时冷启动、抢同一个磁盘与 CPU，反而
   * 把还活着的 lane 拖慢；退避表保证失败的那条不会连环重试。
   *
   * @param {{name: string, port: number}} lane Lane to revive.
   * @returns {Promise<boolean>} Whether it came back.
   */
  const reviveLane = async (lane) => {
    const record = reviveRecord(lane.name)
    record.pending = true
    try {
      const entry = await supervisor.ensureLane({ name: lane.name, port: lane.port })
      record.lastAt = Date.now()
      record.action = entry.action
      record.error = entry.error ?? null
      if (entry.action === 'failed') {
        const backoff = REVIVE_BACKOFF_MS[Math.min(record.attempts, REVIVE_BACKOFF_MS.length - 1)]
        record.attempts += 1
        record.nextAt = Date.now() + backoff
        logger.warn(
          `[model-failover] bili 池：${lane.name}（端口 ${lane.port}）重启失败：${entry.error ?? '未知原因'}；` +
          `${Math.round(backoff / 1000)}s 后重试（第 ${record.attempts} 次）`,
        )
        return false
      }
      if (entry.action === 'starting') {
        // 进程还活着、端口还没开：它在启动期（多半是大 WAL 恢复）。既不算恢复也不算失败，
        // 更不能再 spawn 一个 —— 下一轮健康探测看到它应答了就会自动发布。
        record.nextAt = Date.now() + options.healthIntervalMs * 6
        log(`${lane.name}（端口 ${lane.port}）仍在启动中（pid ${entry.pid ?? '未知'}），继续观察`)
        return false
      }
      record.attempts = 0
      record.nextAt = 0
      log(`${lane.name}（端口 ${lane.port}）已恢复：pid ${entry.pid ?? '未知'}，重新加入分流`)
      return true
    } finally {
      record.pending = false
    }
  }

  /**
   * 按本轮探测结果修复已经不可用的 lane。
   *
   * @param {Array<object>} rows Lane rows from `laneHealth`.
   * @returns {Promise<void>} Resolves when this round of repair is done.
   */
  const reviveDownLanes = async (rows) => {
    if (reviveBusy) return
    const now = Date.now()
    const down = rows.filter((row) => typeof row?.port === 'number' && downReason(row) !== '')
    if (down.length === 0) {
      // 全都回来了：清掉退避，下一次故障按最短间隔重试而不是接着上次的惩罚。
      for (const record of revive.values()) {
        record.attempts = 0
        record.nextAt = 0
      }
      return
    }
    const record = reviveRecord(down[0].name)
    if (record.pending || now < record.nextAt) return
    reviveBusy = true
    try {
      const reason = downReason(down[0])
      if (reason === 'wedged') {
        // 忙和死是两件事：进程在满 CPU 做启动期恢复（大 WAL）时端口就是不应答。杀了它只会
        // 让它从头再来 —— 真机 lane-3 的 106 MB WAL 就是这么被 5 分钟一杀、永远起不来的。
        const pid = down[0].pid
        if (typeof pid === 'number' && (await isProcessBusy(pid))) {
          const skips = (busySkips.get(down[0].name) ?? 0) + 1
          busySkips.set(down[0].name, skips)
          if (skips <= MAX_BUSY_SKIPS) {
            logger.info(
              `[model-failover] bili 池：${down[0].name}（端口 ${down[0].port}）进程在满负荷工作（CPU 持续增长），按「忙」处理、不重启（第 ${skips}/${MAX_BUSY_SKIPS} 次）`,
            )
            reviveRecord(down[0].name).nextAt = Date.now() + options.healthIntervalMs * 6
            return
          }
          logger.warn(
            `[model-failover] bili 池：${down[0].name} 已连续 ${MAX_BUSY_SKIPS} 次「忙」仍不应答，按楔死重启`,
          )
        } else {
          busySkips.delete(down[0].name)
        }
        logger.warn(
          `[model-failover] bili 池：${down[0].name}（端口 ${down[0].port}）进程还在但连续 ${WEDGED_STREAK} 次不应答，按楔死重启`,
        )
      } else {
        logger.warn(
          `[model-failover] bili 池：${down[0].name}（端口 ${down[0].port}）进程已不在，正在重启`,
        )
      }
      await reviveLane(down[0])
    } catch (error) {
      const record2 = reviveRecord(down[0].name)
      record2.error = String(error?.message ?? error)
      record2.attempts += 1
      record2.nextAt = Date.now() + REVIVE_BACKOFF_MS[Math.min(record2.attempts, REVIVE_BACKOFF_MS.length - 1)]
      logger.warn(`[model-failover] bili 池：重启 ${down[0].name} 时抛错：${record2.error}`)
    } finally {
      reviveBusy = false
    }
  }

  /**
   * Health for every recorded lane, from one cheap probe per instance.
   *
   * Liveness never reads an instance's session index any more. bili answers
   * `/__bili/sessions` from synchronous storage work on its own event loop — a
   * 344 MB instance takes about half a second — and measured 2026-12-10 the
   * default instance's health endpoint goes from a 1 ms p50 to 156 ms for the
   * whole ~250 ms an index read takes, i.e. an index read stalls whatever else
   * that instance is serving. Health used to reuse the router's ownership scan,
   * so every health tick, every revive tick and every settings-page poll paid
   * that stall on every instance. `/__bili/health` is answered from memory in
   * 1–2 ms and is now the liveness signal; the index read stays only as the
   * fallback for an instance that does not answer even that, where it still
   * separates "busy" from "dead".
   *
   * @returns {Promise<Array<object>>} One entry per recorded lane, with `health`.
   */
  const laneHealth = async () => {
    const rows = await supervisor.status({ probe: false })
    return Promise.all(rows.map(async (lane) => {
      // pid 记录会说谎：Windows 几分钟就把 pid 号发给别的进程，一条早死的 lane
      // 留下的 pid 往往「还活着」，而它自己的端口早就没人听了。反过来，端口在
      // 应答就是权威证据——池接手时也可能继承一个不是它 spawn 的实例
      // （`ensureLane` 的 kept 分支）。所以存活一律以端口应答为准。
      const cheap = await probeHealth(lane.port, PATIENCE_PROBE_TIMEOUT_MS)
      if (cheap.ok) return { ...lane, alive: true, health: cheap }
      // 便宜探针都不应答才退到索引读：它花的时间长，但能区分「忙到连 health 都答不上来」
      // 与「真的死了」，而这两种的处置完全不同（前者继续发布，后者才摘出健康集合）。
      const probed = await probeLane(lane.port, PATIENCE_PROBE_TIMEOUT_MS)
      return probed.ok ? { ...lane, alive: true, health: probed } : { ...lane, health: probed }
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
  // 路由跑在自己的线程里，发布是一次跨线程往返：等它确认，池的「已发布」才名副其实。
  await router.setLanes(healthyPorts, laneWeights())

  // 路由看到「某条会话的归属实例拒连」时立刻修那一条。路由不会把这样的会话改发
  // 别处（那会给它造出第二份折叠状态），所以这台实例能不能尽快回来，直接决定这一
  // 轮请求是白等还是能过——不该等下一个健康间隔，更不该等退避表。
  if (typeof router.setOwnerDownHandler === 'function') {
    router.setOwnerDownHandler((port) => {
      const lane = plan.find((row) => row.port === port)
      if (lane === undefined) return
      const record = reviveRecord(lane.name)
      if (record.pending) return
      record.nextAt = 0
      void reviveLane(lane).catch((error) => {
        logger.warn(`[model-failover] bili 池：按路由通知修复 ${lane.name} 时抛错：${String(error?.message ?? error)}`)
      })
    })
  }

  // egress 身份看护：客户端某一轮算不出信封 id 时 bili 会硬 400，客户端按同一份
  // body 重试就是死循环。看护订阅 bili 日志，见到该 400 就清掉那条会话的账本，
  // 让下一轮按当轮 id 重新 bootstrap（细节见 bili-egress-guard.mjs）。
  /** @type {import('node:child_process').ChildProcess|null} */
  let guard = null
  try {
    guard = spawn(process.execPath, [join(HERE, 'bili-egress-guard.mjs')], {
      cwd: HERE,
      stdio: 'ignore',
      windowsHide: true,
    })
    guard.unref()
    log(`egress 看护已启动（pid ${guard.pid ?? '未知'}）`)
  } catch (error) {
    logger.warn(`[model-failover] egress 看护启动失败：${String(error?.message ?? error)}`)
  }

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
        await router.setLanes(healthyPorts, laneWeights())
      } catch {
        /* 探测失败保持上一次的可用集合，别因为一次抖动停掉分流 */
      }
    })()
  }, options.healthIntervalMs)
  if (typeof healthTimer?.unref === 'function') healthTimer.unref()

  /**
   * 守护巡检：把死掉/楔死的 lane 重新拉起来。
   *
   * 与健康巡检分两个定时器，理由是两个动作的花费差三个数量级：探测是几百
   * 毫秒的 loopback 请求，重启是一次 bili 冷启动（实测 40–60s，还要迁移它
   * 自己的库）。合在一起的话，一次重启会把整轮探测卡住，健康集合与分流就
   * 停在几十秒前的样子。
   *
   * 周期取 max(健康间隔, 5s)：重启的判定本身依赖连续计数，跑得比探测更快
   * 只会重复读同一份结论。
   */
  reviveTimer = setInterval(() => {
    void (async () => {
      try {
        const rows = await laneHealth()
        await reviveDownLanes(rows)
        // 修复完立刻重算发布集合，恢复的 lane 不必等下一轮健康探测才接流量。
        healthyPorts = await probeLanes()
        await router.setLanes(healthyPorts, laneWeights())
        state.attached = healthyPorts.length > 0
      } catch {
        /* 巡检失败保持上一次的可用集合：一次抖动不该把已经分好的流量收回来 */
      }
    })()
  }, Math.max(options.healthIntervalMs, 5000))
  if (typeof reviveTimer?.unref === 'function') reviveTimer.unref()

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
    // 守护现场：哪条 lane 被判定为不可用、重启到第几次、下一次什么时候试。
    // 没有这一段，「lane 停了而且没恢复」在界面上就只剩一个红色状态，看不出是
    // 正在退避等待、还是一直起不来。
    revive: {
      wedgedStreak: WEDGED_STREAK,
      backoffMs: REVIVE_BACKOFF_MS,
      busy: reviveBusy,
      lanes: [...revive.entries()].map(([name, record]) => ({
        name,
        attempts: record.attempts,
        pending: record.pending,
        action: record.action,
        error: record.error,
        nextAt: record.nextAt === 0 ? null : new Date(record.nextAt).toISOString(),
        lastAt: record.lastAt === 0 ? null : new Date(record.lastAt).toISOString(),
      })),
    },
  })

  const stop = async () => {
    if (healthTimer !== null) clearInterval(healthTimer)
    healthTimer = null
    if (reviveTimer !== null) clearInterval(reviveTimer)
    reviveTimer = null
    if (guard !== null) {
      try {
        guard.kill()
      } catch {
        /* 看护可能已经自行退出：杀不掉不算错误 */
      }
      guard = null
    }
    state.attached = false
    // 先撤分流再停进程：中间那一瞬的请求会回到 bili 自己的实例，而不是打到一个正在退出的 lane。
    if (typeof router.setOwnerDownHandler === 'function') router.setOwnerDownHandler(null)
    // 路由可能已经先一步被宿主收掉了（停池顺序改成「先收路由线程、再停 lane」）。
    // 撤分流这一步失败**不能**拦住停进程：否则 5 条 lane 会变成没人管的孤儿进程，
    // 既占端口又占库，而池已经不会再有人去复活它们。
    try {
      await router.setLanes([])
    } catch {
      /* 路由已不在：流量本来就到不了 lane，直接往下停进程 */
    }
    const stopped = supervisor.stopAll()
    if (stopped.length > 0) log(`已停止 ${stopped.join(', ')}`)
    // 默认实例故意留着：它就是 bili 本来会自己拉起的那个代理，池撤掉后宿主会重新收养它。
  }

  // 保留 lanes 变量供排障：起 lane 时的失败原因就写在里面（status() 会重新探测）。
  void lanes

  return { status, stop }
}
