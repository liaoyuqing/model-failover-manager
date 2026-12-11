/**
 * Host-side handle for the router that runs on its own thread.
 *
 * ## Why the router moved off the host thread
 *
 * Measured 2026-12-10 on this machine, same request interleaved against three
 * targets while the DSH host process burned ~1.7 cores:
 *
 * | target | p50 | p90 | max |
 * | --- | --- | --- | --- |
 * | home instance, direct | 2 ms | 3 ms | 176 ms |
 * | same router code, own thread | 2 ms | 3 ms | 39 ms |
 * | same router code, inside the host | 93 ms | 575 ms | 912 ms |
 *
 * The proxy itself costs nothing; what costs is sharing an event loop with the
 * host. Every model turn crosses the router, so that latency (and its jitter,
 * which shows up as token gaps in a stream) is paid on every request. A worker
 * thread gets its own loop, so the hop stops depending on what the host is
 * doing. The ownership scan moves with it for the same reason.
 *
 * ## What stays synchronous
 *
 * `prepareBiliRouter()` must announce `BILLION_CONTEXT_ATTACH` with the port
 * already bound, because bili treats an unreachable explicit attach target as
 * "do not spawn a fallback instance". This handle therefore blocks on a
 * `SharedArrayBuffer` flag (`Atomics.wait`) until the worker reports the bound
 * port, and only then returns — the caller's synchronous contract is unchanged.
 * Everything else is ordinary request/response messaging.
 *
 * @module model-failover-manager/bili-router-thread
 */

import { Worker } from 'node:worker_threads'

/** Readiness states published by the worker. */
const READY_LISTENING = 1
const READY_FAILED = 2

/** How long the host blocks for the worker to bind before giving up. */
const DEFAULT_READY_TIMEOUT_MS = 10_000

/**
 * How many times the host retries the bind before declaring the router dead.
 *
 * A port that was *just* released is not necessarily free yet: terminating the previous
 * router thread, or the host reloading the plugin while the old thread is still closing,
 * leaves a window of a few hundred milliseconds of `EADDRINUSE`. One attempt was enough to
 * strand the whole pool for good (measured 2026-12-11 09:32: the pool was torn down by a
 * plugin reload and never came back).
 */
const BIND_ATTEMPTS = 3
/** Delay between bind attempts, in milliseconds. */
const BIND_RETRY_MS = 250

/**
 * Start the router on a worker thread and wait until its port is bound.
 *
 * @param {object} options Router options, forwarded to `startBiliRouter` unchanged.
 * @param {number} options.port Port to bind on loopback.
 * @param {number} options.homePort bili's own instance (its lane port).
 * @param {string} [options.stateDir] Where the sticky map is persisted.
 * @param {(line: string) => void} [options.log] Diagnostic sink.
 * @param {(error: Error) => void} [options.onBindError] Called when the port cannot be held.
 * @param {number} [options.readyTimeoutMs] How long to block for the bind.
 * @returns {object} Router handle; `status()`, `scanNow()`, `setLanes()` and `stop()` are async.
 */
export function startBiliRouterThread(options) {
  const { log = () => {}, onBindError = () => {}, readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS, ...routerOptions } = options

  /** @type {Map<number, {resolve: Function, reject: Function}>} */
  const pending = new Map()
  let nextId = 1
  let dead = false
  /** @type {((port: number) => void)|null} */
  let ownerDownHandler = null

  const failAll = (reason) => {
    dead = true
    for (const entry of pending.values()) entry.reject(new Error(reason))
    pending.clear()
  }

  /** 当前这一轮尝试的线程；失败的尝试立刻作废，免得它的 exit 把好的状态搅掉。 */
  let activeWorker = null
  /** @type {Int32Array|null} 成功那一轮的 `stopped` 标志。 */
  let stopped = null

  /**
   * 同步睡一小会儿（`Atomics.wait` 在主线程可用）。
   * @param {number} ms 毫秒。
   * @returns {void}
   */
  const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

  /**
   * 起一个线程并等它绑上端口。
   * @param {number} attempt 第几次尝试（从 1 起）。
   * @returns {{worker: Worker, ready: Int32Array, stopped: Int32Array, state: number, boundPort: number}} 结果。
   */
  const spawnAndWait = (attempt) => {
    const readySab = new SharedArrayBuffer(8)
    const stoppedSab = new SharedArrayBuffer(4)
    const ready = new Int32Array(readySab)
    const attemptStopped = new Int32Array(stoppedSab)

    const worker = new Worker(new URL('./bili-router-worker.mjs', import.meta.url), {
      workerData: { options: routerOptions, readySab, stoppedSab },
    })
    // 路由线程不该把宿主钉住：宿主要退出时它跟着走，和路由跑在宿主里时一样。
    worker.unref()
    activeWorker = worker

    worker.on('message', (message) => {
      if (activeWorker !== worker) return
      if (message?.type === 'reply') {
        const entry = pending.get(message.id)
        if (entry === undefined) return
        pending.delete(message.id)
        if (message.ok === true) entry.resolve(message.result)
        else entry.reject(new Error(String(message.error)))
        return
      }
      if (message?.type === 'log') {
        log(String(message.line))
        return
      }
      if (message?.type === 'ownerDown') {
        if (ownerDownHandler !== null) {
          try {
            ownerDownHandler(Number(message.port))
          } catch {
            /* 通知失败不影响路由自己的处置 */
          }
        }
        return
      }
      if (message?.type === 'bindError') onBindError(new Error(String(message.message)))
    })
    worker.on('error', (error) => {
      if (activeWorker !== worker) return
      failAll(`bili 路由线程出错：${String(error?.message ?? error)}`)
      onBindError(error instanceof Error ? error : new Error(String(error)))
    })
    worker.on('exit', (code) => {
      if (activeWorker !== worker) return
      failAll(`bili 路由线程已退出（code ${code}）`)
    })

    // 同步等绑定：宿主必须拿到「端口已在听」才能宣告附着目标。
    Atomics.wait(ready, 0, 0, readyTimeoutMs)
    const state = Atomics.load(ready, 0)
    const boundPort = Atomics.load(ready, 1)
    if (state !== READY_LISTENING) {
      // 这一轮没成：先作废再终止，否则它的 exit 会把 failAll 打在还没用上的状态上。
      activeWorker = null
      void worker.terminate()
    }
    void attempt
    return { worker, ready, stopped: attemptStopped, state, boundPort }
  }

  /**
   * 绑定失败时的空句柄：接口齐全，全部是空操作。
   * @param {string} reason 为什么没绑上。
   * @returns {object} 失败句柄。
   */
  const failedHandle = (reason) => ({
    port: routerOptions.port,
    listening: false,
    setLanes: async () => {},
    setOwnerDownHandler: () => {},
    scanNow: async () => ({ at: 0, ports: {} }),
    status: async () => ({ listening: false, port: routerOptions.port, error: reason }),
    stop: async () => {},
    stopSync: () => {},
  })

  // 端口可能只是「刚被放掉还没真正空出来」：上一条路由线程被终止、或宿主重载插件时
  // 停旧起新撞在一起，都会留下几百毫秒的 EADDRINUSE 窗口。旧版一次失败就宣告失败，
  // 池于是永远停在「路由未就绪」（真机 2026-12-11 09:32）。这里重试几次再认输。
  let worker = null
  let boundPort = 0
  let lastReason = `路由线程 ${readyTimeoutMs}ms 内没有绑上端口 ${routerOptions.port}`
  for (let attempt = 1; attempt <= BIND_ATTEMPTS; attempt += 1) {
    const spawned = spawnAndWait(attempt)
    if (spawned.state === READY_LISTENING) {
      worker = spawned.worker
      stopped = spawned.stopped
      boundPort = spawned.boundPort
      break
    }
    lastReason = spawned.state === READY_FAILED
      ? `路由端口 ${routerOptions.port} 绑定失败`
      : `路由线程 ${readyTimeoutMs}ms 内没有绑上端口 ${routerOptions.port}`
    if (attempt < BIND_ATTEMPTS) {
      log(`路由端口 ${routerOptions.port} 第 ${attempt} 次没绑上（${lastReason}），${BIND_RETRY_MS}ms 后重试`)
      sleepSync(BIND_RETRY_MS)
    }
  }

  if (worker === null || stopped === null) {
    onBindError(new Error(lastReason))
    return failedHandle(lastReason)
  }

  /**
   * One request/response round trip to the worker.
   * @param {string} type Request type.
   * @param {object} [payload] Request payload.
   * @returns {Promise<any>} Worker answer.
   */
  const call = (type, payload) => new Promise((resolve, reject) => {
    if (dead) {
      reject(new Error('bili 路由线程已不在'))
      return
    }
    const id = nextId
    nextId += 1
    pending.set(id, { resolve, reject })
    worker.postMessage({ id, type, payload })
  })

  return {
    /** Port the worker actually bound. */
    get port() { return boundPort },
    /** Whether the router is serving. */
    get listening() { return !dead },
    /**
     * Publish the healthy lane ports.
     * @param {number[]} ports Lane ports.
     * @param {Record<number, number>} [weights] Stored bytes per lane port.
     * @returns {Promise<boolean>} Resolves once the worker applied them.
     */
    setLanes: (ports, weights) => call('setLanes', { ports, weights }),
    /**
     * Register the callback fired when a pinned conversation's instance refused the connection.
     * @param {((port: number) => void)|null} handler Handler, or null to clear.
     * @returns {void}
     */
    setOwnerDownHandler(handler) {
      ownerDownHandler = typeof handler === 'function' ? handler : null
    },
    /** @returns {Promise<{at: number, ports: Record<string, {ok: boolean, ms: number}>}>} Scan result. */
    scanNow: () => call('scanNow'),
    /** @returns {Promise<object>} Live router status. */
    status: () => call('status'),
    /** @returns {Promise<void>} Resolves once the thread is gone. */
    stop: async () => {
      if (dead) return
      try {
        await call('stop')
      } catch {
        /* 线程已经不在了：直接收尾 */
      }
      dead = true
      await worker.terminate()
    },
    /**
     * Stop and wait for the listening socket to be released, without yielding.
     *
     * The host replaces the router on the same port synchronously, so the old
     * thread has to let go of the port before the new one binds.
     * @returns {void}
     */
    stopSync: () => {
      if (dead) return
      dead = true
      try {
        worker.postMessage({ id: 0, type: 'stop' })
      } catch {
        /* 线程已经不在了 */
      }
      Atomics.wait(stopped, 0, 0, 5_000)
      void worker.terminate()
    },
  }
}
