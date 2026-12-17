/**
 * bili lane lifecycle: spawn, probe, stop, and describe N bili proxy instances.
 *
 * ## Store topologies
 *
 * `sharedStore: true` (the default) gives every instance bili's own
 * `sessions.dir` — one local-disk `index.db` (SQLite WAL, #5046/#5082/#5091).
 * Turning the pool off then never strands conversations in a lane-only store.
 * What remains hazardous is two instances writing the SAME session at once
 * (split-brain contest, #3923), so the router keeps one live writer per
 * conversation via sticky routing. Shared RWX/NFS storage is NOT supported.
 *
 * `sharedStore: false` restores the legacy topology: each lane gets its own
 * `BILI_SESSIONS_DIR` (`<stateDir>/lane-N/sessions`), the default instance keeps
 * `sessions.dir`. This isolates SQLite write queues at the cost of making a
 * lane's conversations invisible to the default instance once the pool stops;
 * the router scans every lane's index and tracks cross-instance splits. Use it
 * only deliberately, when one shared `index.db` is the bottleneck.
 *
 * ## Why instances are probed instead of trusted
 *
 * A lane's port may be held by a stale process from an earlier run, and a fresh
 * spawn may exit on a port conflict before it ever listens. `ensureLanes` probes
 * the lane's own session index and only reports a lane usable when the socket
 * actually answers; a 401/403 counts, because authentication is not part of
 * liveness.
 *
 * @module model-failover-manager/bili-lanes
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * Preload that raises SQLite's page cache on bili's own `index.db` connections.
 * Loaded with `node --import` only when `pageCacheKib` is positive.
 */
const TUNE_MODULE = fileURLToPath(new URL('./bili-sqlite-tune.mjs', import.meta.url))

/** Environment variable `bili-sqlite-tune.mjs` reads the requested cache size from. */
const TUNE_ENV_KEY = 'OFM_BILI_PAGE_CACHE_KIB'

/**
 * Bili's own state root, where every running proxy writes an instance record.
 *
 * The record is the only reliable way to learn the **actual** proxy pid: bili's
 * `start` command is a launcher that spawns the long-lived proxy and exits, so the
 * pid returned by `spawn()` belongs to the launcher, not to the process holding
 * the lane port. Recording the launcher is what left orphan lanes behind after a
 * host restart.
 *
 * @returns {string} Absolute path of `<state>/billion-context`.
 */
function biliStateRoot() {
  const stateHome = process.env['XDG_STATE_HOME'] || join(homedir(), '.local', 'state')
  return join(stateHome, 'billion-context')
}

/**
 * Path of bili's configuration file, matching bili's own resolution order.
 * @returns {string} Absolute config path.
 */
function biliConfigFile() {
  return process.env['BILI_CONFIG_FILE'] || join(homedir(), '.config', 'billion-context', 'billion-context.json')
}

/**
 * Session store every instance must share: `sessions.dir`, else bili's default.
 * @returns {string} Absolute sessions directory.
 */
function sharedSessionsDir() {
  try {
    const parsed = JSON.parse(readFileSync(biliConfigFile(), 'utf8'))
    const configured = parsed?.sessions?.dir
    if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured.trim())
  } catch {
    /* 没有配置文件就走 bili 的默认根 */
  }
  const dataHome = process.env['XDG_DATA_HOME'] || join(homedir(), '.local', 'share')
  return resolve(join(dataHome, 'billion-context', 'sessions'))
}

/**
 * Compare two filesystem paths the way this platform does.
 * @param {string} left First path.
 * @param {string} right Second path.
 * @returns {boolean} True when they name the same directory.
 */
function samePath(left, right) {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * Read every live bili instance record.
 * @returns {Array<{port: number, pid: number, sessionsDir: string, origin: string}>} Records.
 */
function readBiliInstances() {
  const dir = join(biliStateRoot(), 'instances')
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const entry = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (!Number.isInteger(entry?.port) || !Number.isInteger(entry?.pid) || entry.pid <= 0) continue
      out.push({
        port: entry.port,
        pid: entry.pid,
        sessionsDir: typeof entry.sessionsDir === 'string' ? entry.sessionsDir : '',
        origin: typeof entry.origin === 'string' ? entry.origin : '',
      })
    } catch {
      /* 损坏的记录跳过 */
    }
  }
  return out
}

/**
 * Live bili instance answering on a port.
 * @param {number} port Lane port.
 * @returns {{port: number, pid: number, sessionsDir: string, origin: string}|null} Instance, or null.
 */
function instanceOnPort(port) {
  for (const entry of readBiliInstances()) {
    if (entry.port !== port) continue
    if (!entry.origin.endsWith(`:${port}`)) continue
    if (!isAlive(entry.pid)) continue
    return entry
  }
  return null
}

/**
 * Resolve the process that actually owns a lane port.
 * @param {number} port Lane port.
 * @param {number} fallback Launcher pid.
 * @returns {number} Proxy pid when known, else the launcher pid.
 */
function actualPid(port, fallback) {
  return instanceOnPort(port)?.pid ?? fallback
}

/**
 * How hard `ensureHome` tries to reach the default instance before spawning one.
 *
 * The default instance carries the largest database, and while it folds a long
 * conversation it can miss the plain probe timeout. Spawning on that miss is
 * wasted work at best (bili refuses a second instance on the same port) and a
 * false "started" at worst.
 */
const HOME_PROBE_RETRIES = 3
const HOME_PROBE_RETRY_MS = 1200
const HOME_PROBE_TIMEOUT_MS = 5000

/**
 * Default state root: everything this pool owns lives under one directory, and it
 * is derived from `DSH_HOME` so the same build works on another machine. Deployments
 * that keep bili's databases elsewhere set `biliPoolStateDir` (Settings writes it to
 * `settings.json`), which overrides this.
 */
export const DEFAULT_STATE_DIR = join(process.env['DSH_HOME'] || join(homedir(), '.dsh'), 'bili-state')

/**
 * Directory leaf name for lane `index`.
 * @param {number} index Zero-based lane index.
 * @returns {string} Directory name.
 */
export function laneName(index) {
  return `lane-${index}`
}

/**
 * Build the lane plan.
 * @param {number} lanes Lane count (1..16).
 * @param {number} basePort First lane port.
 * @returns {Array<{name: string, index: number, port: number}>} Lane plan.
 */
export function planLanes(lanes, basePort) {
  return Array.from({ length: lanes }, (_, index) => ({
    name: laneName(index),
    index,
    port: basePort + index,
  }))
}

/** @param {number} pid Process id. @returns {boolean} Whether the process exists. */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Whether something is listening on a loopback port.
 *
 * Used only to decide whether a recorded lane may be killed: a stale pid whose
 * port is free was reused by an unrelated process (Windows recycles ids quickly),
 * and killing it would take down whatever now owns that id.
 *
 * @param {number} port Loopback port.
 * @param {number} [timeoutMs] Connect timeout.
 * @returns {Promise<boolean>} True when a TCP connect succeeds.
 */
export function portOpen(port, timeoutMs = 800) {
  return new Promise((done) => {
    const socket = connect(port, '127.0.0.1')
    const finish = (result) => {
      socket.destroy()
      done(result)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * Probe a lane's HTTP surface.
 *
 * The probe asks for bili's own session index rather than a generic path: an
 * unrecognized path is relayed to the model upstream, so liveness would depend on
 * the network and on the upstream's mood (and it filled bili's log with forwarded
 * 403s). `/__bili/sessions` is answered by the instance itself.
 *
 * Only a transport error or a 5xx means "not serving": any other status still
 * proves the listener works, including 401/403 without a token and 404 on a bili
 * build that does not expose the index.
 *
 * @param {number} port Lane port.
 * @param {number} [timeoutMs] Probe timeout.
 * @returns {Promise<{ok: boolean, status: number, ms: number, error?: string}>} Probe result.
 */
export async function probeLane(port, timeoutMs = 2000) {
  const started = Date.now()
  try {
    const res = await fetch(`http://127.0.0.1:${port}/__bili/sessions`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    // 读掉响应体，否则 undici 会把连接挂住直到 GC。
    await res.arrayBuffer().catch(() => {})
    return { ok: res.status < 500, status: res.status, ms: Date.now() - started }
  } catch (error) {
    return { ok: false, status: 0, ms: Date.now() - started, error: String(error) }
  }
}

/**
 * Ask an instance whether it is alive, without touching its session index.
 *
 * `/__bili/health` is answered from memory (measured 1–2 ms), while
 * `/__bili/sessions` is answered from synchronous storage work on the
 * instance's own event loop — measured 2026-12-10: the default instance's
 * health endpoint goes from a 1 ms p50 to 156 ms for the whole ~250 ms an
 * index read takes, i.e. an index read stalls whatever else that instance is
 * serving. Liveness therefore never pays for an index read; only a lane that
 * does not answer the cheap probe falls back to `probeLane`.
 *
 * @param {number} port Lane port.
 * @param {number} [timeoutMs] Probe timeout.
 * @returns {Promise<{ok: boolean, status: number, ms: number, error?: string}>} Probe result.
 */
export async function probeHealth(port, timeoutMs = 2000) {
  const started = Date.now()
  try {
    const res = await fetch(`http://127.0.0.1:${port}/__bili/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    // 读掉响应体，否则 undici 会把连接挂住直到 GC。
    await res.arrayBuffer().catch(() => {})
    return { ok: res.status < 500, status: res.status, ms: Date.now() - started }
  } catch (error) {
    return { ok: false, status: 0, ms: Date.now() - started, error: String(error) }
  }
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

/**
 * How long an instance that is merely busy is given to answer before it may be
 * treated as wedged.
 *
 * bili answers `/__bili/sessions` from synchronous storage work on its own event
 * loop, and a lane folding a multi-megabyte conversation regularly needs seconds
 * (`slow-ingest: took=3685ms`). Killing it after a couple of 2 s misses takes
 * down the one process that holds that conversation's fold state — and the router
 * then refuses the connection, which is how a conversation ends up with a second
 * copy of itself on another instance.
 */
const PATIENCE_PROBE_TIMEOUT_MS = 5_000
/** How many patient probes are tried before a live instance counts as wedged. */
const PATIENCE_PROBE_ATTEMPTS = 3

/**
 * 耐心探测一条 lane：**先打便宜端点，只有它不应答才退到索引读**。
 *
 * 与池的 `laneHealth` 同一口径：`/__bili/health` 从内存回答（实测 15ms；默认实例上索引读
 * 要 ~350ms，而且会卡住实例自己的事件循环），所以存活判定不该为一次索引读买单。索引读只在
 * 便宜探针失败时才付——它花的时间长，但能区分「忙到连 health 都答不上来」与「真的死了」，
 * 而这两种的处置完全不同（前者继续沿用，后者才重起）。
 *
 * @param {number} port Lane port.
 * @returns {Promise<{ok: boolean, status: number, ms: number, error?: string}>} Probe result.
 */
async function probePatiently(port) {
  for (let attempt = 1; attempt <= PATIENCE_PROBE_ATTEMPTS; attempt += 1) {
    const cheap = await probeHealth(port, PATIENCE_PROBE_TIMEOUT_MS)
    if (cheap.ok) return cheap
    if (attempt < PATIENCE_PROBE_ATTEMPTS) await sleep(1000)
  }
  return probeLane(port, PATIENCE_PROBE_TIMEOUT_MS)
}

/**
 * 一条「进程活着、端口还没开」的 lane 还算不算「启动中」。
 *
 * 真机 lane-3 的 `index.db-wal` 有 106 MB（其它 lane 只有 26–41 MB），启动期的 WAL 恢复
 * 满 CPU 跑十几分钟。90 秒的启动超时对它不够，而「超时 = 失败」会让上层再 spawn 一个去
 * 抢同一个库、或让保活把它当楔死杀掉 —— 于是它每次都从头恢复，永远起不来。
 *
 * 所以：进程活着 + 端口未开 + 距 `startedAt` 还在宽限期内 ⇒ 按「启动中」处理，
 * 既不杀也不重 spawn，只继续观察。超出宽限期才按「记录已失效」处理（仍然不杀，
 * 因为 Windows 会把 pid 号发给别的进程）。
 */
const STARTING_GRACE_MS = 20 * 60_000

/**
 * @param {{startedAt?: string|null}} known pool.json 里的 lane 记录
 * @returns {boolean} 还在启动宽限期内则为 true
 */
function withinStartingGrace(known) {
  const raw = known?.startedAt
  if (typeof raw !== 'string' || raw === '') return false
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return false
  const age = Date.now() - at
  return age >= -60_000 && age < STARTING_GRACE_MS
}

/**
 * 读某个进程的累计 CPU 时间（秒）。拿不到时返回 null。
 *
 * Node 没有跨平台的「别的进程 CPU」接口，只能走系统命令：Windows 上起一个 PowerShell
 * 约 100–300ms，所以**只在准备判它楔死这种低频时刻**调用，不要放进每个健康间隔。
 *
 * @param {number} pid 进程 id
 * @returns {number|null} 累计 CPU 秒；读不到为 null
 */
export function processCpuSeconds(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).CPU`],
        { encoding: 'utf8', timeout: 5000, windowsHide: true },
      )
      const value = Number.parseFloat(String(out).trim())
      return Number.isFinite(value) ? value : null
    }
    // Linux：/proc/<pid>/stat 的第 14/15 个字段是 utime/stime（clock ticks）。
    // 第 2 个字段（comm）可能带空格与括号，所以从最后一个 ')' 之后开始切。
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const tail = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const ticks = Number(tail[11]) + Number(tail[12])
    return Number.isFinite(ticks) ? ticks / 100 : null
  } catch {
    return null
  }
}

/**
 * 进程是不是「在忙」：两次采样之间 CPU 时间明显在涨，就说明它在干活（启动期的 WAL 恢复、
 * 重建索引），端口不应答是正常的，不是楔死。
 *
 * @param {number} pid 进程 id
 * @param {number} [intervalMs] 两次采样的间隔
 * @returns {Promise<boolean>} 在忙则为 true；读不到 CPU 时按「不忙」处理（保持老口径）
 */
export async function isProcessBusy(pid, intervalMs = 1500) {
  const first = processCpuSeconds(pid)
  if (first === null) return false
  await new Promise((done) => { setTimeout(done, intervalMs) })
  const second = processCpuSeconds(pid)
  if (second === null) return false
  // 采样间隔里用掉四分之一以上的单核时间，就算「在忙」
  return second - first > (intervalMs / 1000) * 0.25
}

/**
 * Create a lane supervisor bound to one state root.
 *
 * @param {object} options Supervisor options.
 * @param {string} [options.stateDir] Pool state root (lane logs, pool.json, sticky file).
 * @param {string} options.biliScript Absolute path to bili's `dist/index.js`.
 * @param {string} [options.nodeBin] Node executable (defaults to the current one).
 * @param {number} [options.startTimeoutMs] How long a spawn may take to answer.
 * @param {number} [options.pageCacheKib] SQLite page cache for each instance's
 *   `index.db`, in KiB. 0 (the default) leaves SQLite's own 2 MB default alone.
 * @param {boolean} [options.sharedStore] True (default) to give every instance
 *   one `index.db` from bili's config; false to give each lane its own
 *   `BILI_SESSIONS_DIR`.
 * @param {(line: string) => void} [options.log] Diagnostic sink.
 * @returns {object} Supervisor handle.
 */
export function createLaneSupervisor(options) {
  const stateDir = resolve(options.stateDir || DEFAULT_STATE_DIR)
  const sharedStore = options.sharedStore !== false
  const nodeBin = options.nodeBin || process.execPath
  const pageCacheKib = Number.isInteger(options.pageCacheKib) && options.pageCacheKib > 0
    ? options.pageCacheKib
    : 0
  // `--import` as an argv element rather than NODE_OPTIONS: NODE_OPTIONS splits on
  // whitespace, so an installation path containing a space would break the preload.
  const tuneArgv = pageCacheKib > 0 ? ['--import', pathToFileURL(TUNE_MODULE).href] : []

  /**
   * Environment overlay for a tuned spawn; an empty object when tuning is off.
   *
   * @returns {Record<string, string>} Variables to merge into the child environment.
   */
  const tuneEnv = () => (pageCacheKib > 0 ? { [TUNE_ENV_KEY]: String(pageCacheKib) } : {})
  /**
   * Environment where `BILI_SESSIONS_DIR` is dropped, so bili resolves its own
   * configured `sessions.dir` — the store where the user's conversations live.
   * @returns {Record<string, string>} Child environment.
   */
  const sharedEnv = () => {
    const env = { ...process.env, ...tuneEnv() }
    delete env.BILI_SESSIONS_DIR
    return env
  }
  /** Directory holding one lane's private sessions database (multi-DB mode). */
  const laneSessionsDir = (name) => join(laneDir(name), 'sessions')
  /**
   * Environment for one lane: shared config store in shared mode, its own
   * `BILI_SESSIONS_DIR` in isolated mode.
   * @param {string} name Lane name.
   * @returns {Record<string, string>} Child environment.
   */
  const laneEnv = (name) => {
    const env = sharedEnv()
    if (!sharedStore) env.BILI_SESSIONS_DIR = laneSessionsDir(name)
    return env
  }
  // bili 冷启动不便宜：真机实测 5 个实例并行时，有的要 40–60s 才回 /status（它要迁移/打开
  // 自己的库）。超时太短会把"慢但活着"的实例记成 failed，虽然池启动后会重新探测，
  // 但清单里写 failed 会让人误判。90s 覆盖实测的最慢一次。
  const startTimeoutMs = options.startTimeoutMs ?? 90_000
  const log = options.log ?? (() => {})

  const stateFile = () => join(stateDir, 'pool.json')
  const laneDir = (name) => join(stateDir, name)

  const readState = () => {
    const file = stateFile()
    if (!existsSync(file)) return { lanes: [] }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      return Array.isArray(parsed?.lanes) ? parsed : { lanes: [] }
    } catch {
      return { lanes: [] }
    }
  }

  const writeState = (lanes) => {
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(stateFile(), `${JSON.stringify({ lanes }, null, 2)}\n`, 'utf8')
  }

  /**
   * Replace (or append) one lane's record without touching the others.
   *
   * Reviving a single lane must not rewrite the whole plan: the other lanes are
   * still serving and their pids are the only handle the stop path has.
   *
   * @param {object} entry Lane record to store.
   * @returns {void}
   */
  const saveLaneEntry = (entry) => {
    const state = readState()
    const lanes = Array.isArray(state.lanes) ? [...state.lanes] : []
    const at = lanes.findIndex((row) => row?.name === entry.name)
    if (at >= 0) lanes[at] = entry
    else lanes.push(entry)
    writeState(lanes)
  }

  /**
   * Spawn one lane and wait until it answers.
   * @param {{name: string, port: number}} lane Lane to start.
   * @returns {Promise<{ok: boolean, pid: number, probe?: object, error?: string}>} Outcome.
   */
  const startLane = async (lane) => {
    const dir = laneDir(lane.name)
    mkdirSync(dir, { recursive: true })
    if (!sharedStore) mkdirSync(laneSessionsDir(lane.name), { recursive: true })
    const sharedDir = sharedStore ? sharedSessionsDir() : laneSessionsDir(lane.name)
    const occupant = instanceOnPort(lane.port)
    if (occupant !== null) {
      const usesShared = sharedStore
        ? occupant.sessionsDir === '' || samePath(occupant.sessionsDir, sharedDir)
        : occupant.sessionsDir !== '' && samePath(occupant.sessionsDir, sharedDir)
      if (usesShared) {
        const probe = await probePatiently(lane.port)
        if (!probe.ok) {
          // 共享库实例占着端口却没答：它在忙或正在启动。**不能再 spawn 第二个**去抢同一个库，
          // 记成启动中交给守护巡检继续探；真楔死了巡检会按既有规则杀掉重起。
          return {
            ok: true,
            starting: true,
            pid: occupant.pid,
            probe,
            error: `port ${lane.port} is held by pid ${occupant.pid} but did not answer`,
          }
        }
        log(`${lane.name}: 沿用同库实例 pid ${occupant.pid} (port ${lane.port}，库 ${sharedDir})`)
        return { ok: true, pid: occupant.pid, probe, adopted: true }
      }
      log(`${lane.name}: 端口 ${lane.port} 被 pid ${occupant.pid} 占用，其库 ${occupant.sessionsDir || '(unknown)'} 不是目标库 ${sharedDir}，先停掉`)
      try {
        process.kill(occupant.pid)
      } catch {
        /* 已经退出 */
      }
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (!(await portOpen(lane.port))) break
        await sleep(250)
      }
      if (await portOpen(lane.port)) {
        return { ok: false, pid: occupant.pid, error: `port ${lane.port} is still held by pid ${occupant.pid}` }
      }
    }
    const out = openSync(join(dir, 'bili.out.log'), 'a')
    const err = openSync(join(dir, 'bili.err.log'), 'a')
    const child = spawn(
      nodeBin,
      [...tuneArgv, options.biliScript, 'start', '--host', '127.0.0.1', '--port', String(lane.port)],
      {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', out, err],
        env: laneEnv(lane.name),
      },
    )
    child.unref()
    const deadline = Date.now() + startTimeoutMs
    while (Date.now() < deadline) {
      if (!isAlive(child.pid) && instanceOnPort(lane.port) === null) {
        return { ok: false, pid: child.pid, error: 'process exited during startup' }
      }
      const probe = await probeLane(lane.port)
      if (probe.ok) {
        // 等 bili 把真正的 proxy pid 写进 instance registry；spawn() 拿到的是启动器。
        await sleep(150)
        return { ok: true, pid: actualPid(lane.port, child.pid), probe }
      }
      await sleep(400)
    }
    // ⚠️ 超时**不等于**失败：进程还活着就说明它还在启动。真机 lane-3 的 106 MB WAL 恢复
    // 满 CPU 跑十几分钟，90 秒根本不够。把它记成 failed 会让上层再 spawn 一个去抢同一个库
    // 与端口，或让保活把它当楔死杀掉 —— 那正是这条 lane 永远起不来的根因。
    if (isAlive(child.pid) || instanceOnPort(lane.port) !== null) {
      return {
        ok: true,
        starting: true,
        pid: actualPid(lane.port, child.pid),
        probe: { ok: false, status: 0, ms: 0 },
        error: `no /status within ${startTimeoutMs}ms（进程仍在运行，按启动中处理）`,
      }
    }
    return { ok: false, pid: actualPid(lane.port, child.pid), error: `no /status within ${startTimeoutMs}ms（进程已退出）` }
  }

  /**
   * Start (or reuse) the given lanes. Idempotent: a healthy lane on the planned
   * port is kept instead of being restarted, so a host restart does not churn
   * proxies that are already serving.
   *
   * @param {Array<{name: string, port: number}>} plan Lane plan.
   * @returns {Promise<Array<object>>} One entry per planned lane.
   */
  const ensureLanes = async (plan) => {
    const state = readState()
    /** 已健康、可直接沿用的 lane：name → 记录 */
    const kept = new Map()
    /** 需要拉起的 lane，按 plan 顺序 */
    const pending = []
    for (const lane of plan) {
      const known = state.lanes.find((entry) => entry.name === lane.name)
      if (known && known.port === lane.port && isAlive(known.pid)) {
        // 探测要有耐心：一个刚起来或正在压大库的实例完全可能好几秒不回 /status
        // （真机见过 13s，折叠大会话时一次 ingest 就能卡 3.6s）。按两次 2s 超时就判它
        // 「楔死」并杀掉，等于在用户正用它的时候换掉进程——而它一重启，路由就会拒连。
        const probe = await probePatiently(lane.port)
        if (probe.ok) {
          kept.set(lane.name, { ...known, pid: actualPid(lane.port, known.pid), action: 'kept', probe })
          continue
        }
        if (await portOpen(lane.port)) {
          // 端口有人听但耐心探完仍不应答：这条 lane 确实楔死了。
          try {
            process.kill(known.pid)
          } catch {
            /* lane exited between the liveness check and the kill */
          }
          await sleep(400)
        } else if (withinStartingGrace(known)) {
          // 进程还活着、端口还没开：它多半正在做启动期的重活（大 WAL 恢复会满 CPU 跑十几分钟）。
          // **绝不能**再 spawn 一个去抢同一个库与端口 —— 两个进程抢一个 index.db 只会两败俱伤。
          log(`${lane.name}: pid ${known.pid} 仍在运行、端口尚未打开，按启动中处理（不再拉起第二个）`)
          kept.set(lane.name, { ...known, action: 'starting', probe: { ok: false, status: 0, ms: 0 } })
          continue
        } else {
          // Port free → the recorded pid was recycled by an unrelated process; never kill it.
          log(`${lane.name}: 记录的 pid ${known.pid} 仍在但端口空闲且已过启动宽限，按已失效处理（不杀进程）`)
        }
      }
      pending.push(lane)
    }

    // 共享库模式串行拉起：所有实例打开同一个本地 index.db，同时冷启动会让它们
    // 排队做 quick_check / 迁移并争 SQLite 写锁（bili #4939 实测首行日志要等几十秒）。
    // 独立库模式各写各的，沿用并行拉起。
    let started = []
    if (sharedStore) {
      for (const lane of pending) {
        started.push({ lane, outcome: await startLane(lane) })
      }
    } else {
      started = await Promise.all(pending.map(async (lane) => ({ lane, outcome: await startLane(lane) })))
    }
    const fresh = new Map()
    for (const { lane, outcome } of started) {
      const prior = state.lanes.find((entry) => entry.name === lane.name)
      const entry = {
        name: lane.name,
        port: lane.port,
        dir: laneDir(lane.name),
        pid: outcome.pid,
        startedAt: outcome.adopted === true ? (prior?.startedAt ?? new Date().toISOString()) : new Date().toISOString(),
        action: outcome.starting === true ? 'starting' : outcome.adopted === true ? 'kept' : outcome.ok ? 'started' : 'failed',
        probe: outcome.probe,
        error: outcome.error,
      }
      log(`${lane.name} port=${lane.port} pid=${outcome.pid} ${entry.action}${outcome.error ? ` (${outcome.error})` : ''}`)
      fresh.set(lane.name, entry)
    }

    // 结果按 plan 顺序返回，pool.json 也按同一顺序落盘（界面上的次序稳定）。
    const results = plan.map((lane) => kept.get(lane.name) ?? fresh.get(lane.name))
    writeState(results.map((entry) => ({
      name: entry.name,
      port: entry.port,
      dir: entry.dir,
      pid: entry.pid,
      startedAt: entry.startedAt,
      action: entry.action,
      probe: entry.probe,
      error: entry.error,
    })))
    return results
  }

  /**
   * Bring one lane back after it stopped answering — the supervisor's repair path.
   *
   * `ensureLanes` only runs when the pool is (re)built, so a lane whose process
   * dies afterwards stays dead for as long as the host lives: the health tick
   * merely drops it from the published set, and the router quietly keeps sending
   * everything to the default instance. This is the missing half — one lane at a
   * time, reusing the exact safety rules of the full pass.
   *
   * ## Why liveness is judged by the port, not the recorded pid
   *
   * Windows recycles pids within minutes. A lane that died hours ago leaves a pid
   * behind that now belongs to some unrelated process, so `isAlive` says "alive"
   * while nothing listens on the lane port at all — the exact shape this machine
   * showed (`pool.json` pid 21772 was alive, port 18800 was ECONNREFUSED). The
   * port therefore decides, and the pid is only used to *kill* a wedged listener
   * that the pool actually recorded (never an unrelated process: a free port means
   * the pid was recycled, so it is left alone).
   *
   * @param {{name: string, port: number}} lane Lane to repair.
   * @returns {Promise<object>} Fresh lane record (also written to pool.json).
   */
  const ensureLane = async (lane) => {
    const state = readState()
    const known = state.lanes.find((entry) => entry?.name === lane.name)
    const probe = await probePatiently(lane.port)
    if (probe.ok) {
      // 端口应声就说明在服务：pid 记录可能是 recycled 的，不能凭 isAlive 反推。
      const entry = {
        name: lane.name,
        port: lane.port,
        dir: laneDir(lane.name),
        pid: actualPid(lane.port, known?.pid ?? null),
        startedAt: known?.startedAt ?? new Date().toISOString(),
        action: 'kept',
        probe,
      }
      saveLaneEntry(entry)
      log(`${lane.name} port=${lane.port} pid=${entry.pid} kept（端口应答，按在服务处理）`)
      return entry
    }
    if (known && known.port === lane.port && isAlive(known.pid)) {
      if (await portOpen(lane.port)) {
        // 有人听着但耐心探完仍不应答：这条 lane 确实楔死了，杀掉重起。
        try {
          process.kill(known.pid)
        } catch {
          /* lane exited between the liveness check and the kill */
        }
        await sleep(400)
      } else if (withinStartingGrace(known)) {
        // 进程还活着、端口还没开：它多半正在做启动期的重活（大 WAL 恢复）。
        // **绝不能**再 spawn 一个去抢同一个库与端口 —— 真机 lane-3 就是被这条路径反复
        // 重启，每次都从头恢复 106 MB WAL，永远起不来。
        log(`${lane.name}（端口 ${lane.port}）pid ${known.pid} 仍在运行、端口尚未打开，按启动中处理（不再拉起第二个）`)
        const entry = { ...known, action: 'starting', probe: { ok: false, status: 0, ms: 0 } }
        saveLaneEntry(entry)
        return entry
      } else {
        // Port free → the recorded pid was recycled by an unrelated process; never kill it.
        log(`${lane.name}: 记录的 pid ${known.pid} 仍在但端口空闲且已过启动宽限，按已失效处理（不杀进程）`)
      }
    }
    const outcome = await startLane(lane)
    const entry = {
      name: lane.name,
      port: lane.port,
      dir: laneDir(lane.name),
      pid: outcome.pid,
      startedAt: new Date().toISOString(),
      action: outcome.starting === true ? 'starting' : outcome.adopted === true ? 'kept' : outcome.ok ? 'started' : 'failed',
      probe: outcome.probe,
      error: outcome.error,
    }
    saveLaneEntry(entry)
    log(`${lane.name} port=${lane.port} pid=${outcome.pid} ${entry.action}${outcome.error ? ` (${outcome.error})` : ''}`)
    return entry
  }

  /**
   * Ensure bili's own instance answers on its zone port.
   *
   * Once an attach target is announced, bili refuses to spawn a second instance
   * ("explicit attach target … NOT spawning a second instance; re-checks
   * continue"), so the pool has to provide the default instance the router
   * forwards to. It is started **without** `BILI_SESSIONS_DIR`, so it uses the
   * `sessions.dir` from bili's own config — that is where the user's existing
   * conversations and their compression state live. In shared mode every lane
   * resolves the same store; in isolated mode each lane keeps a private one and
   * the default instance is where conversations stay visible once the pool stops.
   *
   * The instance is deliberately left running when the pool stops: it is exactly
   * the proxy bili would have spawned itself, and bili adopts it again.
   *
   * An instance already answering on the port is kept, never replaced: it holds
   * the user's compression state, and killing it would tear down whatever fold it
   * is in the middle of. `action` distinguishes the two kept cases — `kept` when
   * it answered a plain probe, `kept-peer` when a spawn this call made lost the
   * bind to it and exited — and both report `pid: null`, because the pool does not
   * own that process (so a preload the pool would have passed cannot be in effect
   * there).
   *
   * @param {number} port bili's zone port.
   * @returns {Promise<{ok: boolean, port: number, pid: number|null, action: string, probe?: object, error?: string}>} Outcome.
   */
  const ensureHome = async (port) => {
    // 先按"活着但可能很忙"来探：默认实例背着最大的库，正在折一个长会话时回
    // /__bili/sessions 会超过单次探测超时。直接判成"没起"就会去 spawn 第二个实例，
    // 而 bili 明确拒绝派生第二个、端口也已被占，那个子进程必然绑定失败退出——
    // 结果就是拉起的进程死了、端口上答话的仍是老进程，而循环看到端口有响应就
    // 当成自己起的，日志、pool.json 和页缓存是否生效全部失真（真机 11:59 就这么撞过）。
    let existing = await probeLane(port)
    for (let attempt = 0; !existing.ok && attempt < HOME_PROBE_RETRIES; attempt += 1) {
      await sleep(HOME_PROBE_RETRY_MS)
      existing = await probeLane(port, HOME_PROBE_TIMEOUT_MS)
    }
    if (existing.ok) return { ok: true, port, pid: null, action: 'kept', probe: existing }
    const dir = join(stateDir, 'home')
    mkdirSync(dir, { recursive: true })
    const out = openSync(join(dir, 'bili.out.log'), 'a')
    const err = openSync(join(dir, 'bili.err.log'), 'a')
    const env = sharedEnv()
    const child = spawn(
      nodeBin,
      [...tuneArgv, options.biliScript, 'start', '--host', '127.0.0.1', '--port', String(port)],
      { detached: true, windowsHide: true, stdio: ['ignore', out, err], env },
    )
    child.unref()
    // 端口上有响应不等于"我的子进程起来了"：只有子进程还活着时，那个响应才可能是它。
    let childExited = false
    child.on('exit', () => { childExited = true })
    const deadline = Date.now() + startTimeoutMs
    while (Date.now() < deadline) {
      if (childExited || !isAlive(child.pid)) {
        // 子进程死了但端口还答话：端口属于另一个（更早就在跑的）实例。
        const peer = await probeLane(port)
        if (peer.ok) {
          log(`默认实例 ${port} 已由先前就在运行的进程提供（pid ${child.pid} 绑定失败后退出）；该进程不经过本插件的预加载`)
          return { ok: true, port, pid: null, action: 'kept-peer', probe: peer }
        }
        return { ok: false, port, pid: child.pid, action: 'failed', error: 'process exited during startup' }
      }
      const probe = await probeLane(port)
      if (probe.ok && !childExited) return { ok: true, port, pid: child.pid, action: 'started', probe }
      await sleep(400)
    }
    return { ok: false, port, pid: child.pid, action: 'failed', error: `no /status within ${startTimeoutMs}ms` }
  }

  /**
   * Describe lanes without changing them.
   *
   * Probes run in parallel: with 5 lanes a sequential probe would add half a second
   * to every `/status` call, and the settings page polls it every 5 seconds.
   *
   * @param {object} [statusOptions] Options.
   * @param {boolean} [statusOptions.probe] Whether to ask each instance for its
   *   session index. Pass false when the caller already has a fresh read (the
   *   router's ownership scan) and only needs process liveness; `health` is then
   *   null for live lanes. Defaults to true.
   * @returns {Promise<Array<object>>} One entry per recorded lane.
   */
  const status = async (statusOptions = {}) => {
    const probe = statusOptions.probe !== false
    const state = readState()
    return Promise.all(
      state.lanes.map(async (lane) => {
        // spawn() 记录的可能是 bili 启动器；启动器退出后仍由真正 proxy 占着端口，
        // 所以记录 pid 不活时再问一次 instance registry，别把在服务的 lane 报成死的。
        const pid = isAlive(lane.pid) ? lane.pid : (instanceOnPort(lane.port)?.pid ?? lane.pid)
        const alive = isAlive(pid)
        // probe: false 只回答"进程还在不在"，把存活与应答分开：调用方若已有
        // 一份本轮索引读取结果（路由的共享索引读取），就不该再让每台实例读第二次。
        const health = alive
          ? (probe ? await probeLane(lane.port) : null)
          : { ok: false, status: 0, ms: 0 }
        return { ...lane, pid, alive, health }
      }),
    )
  }

  /**
   * Stop every recorded lane.
   * @returns {string[]} Names of the lanes actually signalled.
   */
  const stopAll = () => {
    const state = readState()
    const stopped = []
    for (const lane of state.lanes) {
      // 记录里可能既有启动器 pid、又有 registry 里的真正 proxy pid。两个都杀：
      // 老 pool.json 只记了启动器时，真正的 proxy 就是靠这一手才不会被落下。
      const targets = new Set()
      if (isAlive(lane.pid)) targets.add(lane.pid)
      const proxy = instanceOnPort(lane.port)?.pid
      if (proxy !== undefined && isAlive(proxy)) targets.add(proxy)
      let signalled = false
      for (const pid of targets) {
        try {
          process.kill(pid)
          signalled = true
        } catch {
          /* lane already gone */
        }
      }
      if (signalled) stopped.push(lane.name)
    }
    writeState([])
    return stopped
  }

  return { stateDir, laneDir, laneSessionsDir, sharedStore, pageCacheKib, ensureLanes, ensureLane, ensureHome, status, stopAll, readState, writeState }
}
