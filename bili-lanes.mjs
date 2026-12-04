/**
 * bili lane lifecycle: spawn, probe, stop, and describe N independent bili
 * proxy instances.
 *
 * ## Why lanes must not share a sessions directory
 *
 * bili accepts `BILI_SESSIONS_DIR` (or `sessions.dir`) as its state root and
 * always names the database `index.db` inside it. Two processes pointed at the
 * same directory do not refuse to start: the second one logs a warning ("both
 * processes will write the same sessions directory", #394) and both keep writing.
 * Compression state is per session and per database, so a shared directory means
 * two writers corrupting one index. Every lane therefore gets its own directory.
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

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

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

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

/**
 * Create a lane supervisor bound to one state root.
 *
 * @param {object} options Supervisor options.
 * @param {string} [options.stateDir] State root (lanes, pool.json, sticky file).
 * @param {string} options.biliScript Absolute path to bili's `dist/index.js`.
 * @param {string} [options.nodeBin] Node executable (defaults to the current one).
 * @param {number} [options.startTimeoutMs] How long a spawn may take to answer.
 * @param {(line: string) => void} [options.log] Diagnostic sink.
 * @returns {object} Supervisor handle.
 */
export function createLaneSupervisor(options) {
  const stateDir = resolve(options.stateDir || DEFAULT_STATE_DIR)
  const nodeBin = options.nodeBin || process.execPath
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
   * Spawn one lane and wait until it answers.
   * @param {{name: string, port: number}} lane Lane to start.
   * @returns {Promise<{ok: boolean, pid: number, probe?: object, error?: string}>} Outcome.
   */
  const startLane = async (lane) => {
    const dir = laneDir(lane.name)
    const sessions = join(dir, 'sessions')
    mkdirSync(sessions, { recursive: true })
    const out = openSync(join(dir, 'bili.out.log'), 'a')
    const err = openSync(join(dir, 'bili.err.log'), 'a')
    const child = spawn(
      nodeBin,
      [options.biliScript, 'start', '--host', '127.0.0.1', '--port', String(lane.port)],
      {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', out, err],
        env: { ...process.env, BILI_SESSIONS_DIR: sessions },
      },
    )
    child.unref()
    const deadline = Date.now() + startTimeoutMs
    while (Date.now() < deadline) {
      if (!isAlive(child.pid)) return { ok: false, pid: child.pid, error: 'process exited during startup' }
      const probe = await probeLane(lane.port)
      if (probe.ok) return { ok: true, pid: child.pid, probe }
      await sleep(400)
    }
    return { ok: false, pid: child.pid, error: `no /status within ${startTimeoutMs}ms` }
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
        // 探测要重试：一个刚起来或正在压大库的实例完全可能几秒不回 /status（真机见过 13s），
        // 一次超时就判它「楔死」并杀掉，等于在用户正用它的时候换掉进程。
        let probe = await probeLane(lane.port)
        for (let attempt = 0; attempt < 2 && !probe.ok; attempt += 1) {
          await sleep(1000)
          probe = await probeLane(lane.port)
        }
        if (probe.ok) {
          kept.set(lane.name, { ...known, action: 'kept', probe })
          continue
        }
        if (await portOpen(lane.port)) {
          // 端口有人听但连续三次都不应答：这条 lane 确实楔死了。
          try {
            process.kill(known.pid)
          } catch {
            /* lane exited between the liveness check and the kill */
          }
          await sleep(400)
        } else {
          // Port free → the recorded pid was recycled by an unrelated process; never kill it.
          log(`${lane.name}: 记录的 pid ${known.pid} 仍在但端口空闲，按已失效处理（不杀进程）`)
        }
      }
      pending.push(lane)
    }

    // 并行拉起：5 个实例串行要等 5 次启动，而它们之间没有任何依赖。
    // 端口各不相同，同时 spawn 不会互相踩。
    const started = await Promise.all(
      pending.map(async (lane) => ({ lane, outcome: await startLane(lane) })),
    )
    const fresh = new Map()
    for (const { lane, outcome } of started) {
      const entry = {
        name: lane.name,
        port: lane.port,
        dir: laneDir(lane.name),
        pid: outcome.pid,
        startedAt: new Date().toISOString(),
        action: outcome.ok ? 'started' : 'failed',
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
   * Ensure bili's own instance answers on its zone port.
   *
   * Once an attach target is announced, bili refuses to spawn a second instance
   * ("explicit attach target … NOT spawning a second instance; re-checks
   * continue"), so the pool has to provide the default instance the router
   * forwards to. It is started **without** `BILI_SESSIONS_DIR`, so it uses the
   * `sessions.dir` from bili's own config — that is where the user's existing
   * conversations and their compression state live, and pointing a fresh
   * instance at an empty directory would make it re-fold every old session.
   *
   * The instance is deliberately left running when the pool stops: it is exactly
   * the proxy bili would have spawned itself, and bili adopts it again.
   *
   * @param {number} port bili's zone port.
   * @returns {Promise<{ok: boolean, port: number, pid: number|null, action: string, probe?: object, error?: string}>} Outcome.
   */
  const ensureHome = async (port) => {
    const existing = await probeLane(port)
    if (existing.ok) return { ok: true, port, pid: null, action: 'kept', probe: existing }
    const dir = join(stateDir, 'home')
    mkdirSync(dir, { recursive: true })
    const out = openSync(join(dir, 'bili.out.log'), 'a')
    const err = openSync(join(dir, 'bili.err.log'), 'a')
    const env = { ...process.env }
    delete env.BILI_SESSIONS_DIR
    const child = spawn(
      nodeBin,
      [options.biliScript, 'start', '--host', '127.0.0.1', '--port', String(port)],
      { detached: true, windowsHide: true, stdio: ['ignore', out, err], env },
    )
    child.unref()
    const deadline = Date.now() + startTimeoutMs
    while (Date.now() < deadline) {
      if (!isAlive(child.pid)) {
        return { ok: false, port, pid: child.pid, action: 'failed', error: 'process exited during startup' }
      }
      const probe = await probeLane(port)
      if (probe.ok) return { ok: true, port, pid: child.pid, action: 'started', probe }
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
   * @returns {Promise<Array<object>>} One entry per recorded lane.
   */
  const status = async () => {
    const state = readState()
    return Promise.all(
      state.lanes.map(async (lane) => {
        const alive = isAlive(lane.pid)
        const probe = alive ? await probeLane(lane.port) : { ok: false, status: 0, ms: 0 }
        return { ...lane, alive, health: probe }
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
      if (!isAlive(lane.pid)) continue
      try {
        process.kill(lane.pid)
        stopped.push(lane.name)
      } catch {
        /* lane already gone */
      }
    }
    writeState([])
    return stopped
  }

  return { stateDir, laneDir, ensureLanes, ensureHome, status, stopAll, readState, writeState }
}
