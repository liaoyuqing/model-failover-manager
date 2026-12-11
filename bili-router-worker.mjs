/**
 * Worker body of {@link module:model-failover-manager/bili-router-thread}.
 *
 * It runs the whole router — request forwarding **and** the ownership scan — on
 * its own thread, so neither the per-request proxy hop nor a scan's JSON parse
 * ever waits on the DSH host's event loop.
 *
 * ## Protocol
 *
 * Host → worker: `{ id, type, payload }` with `type` one of
 * `setLanes` / `scanNow` / `status` / `stop`. Every request gets exactly one
 * `{ id, type: 'reply', ok, result | error }` answer.
 *
 * Worker → host, unsolicited: `{ type: 'log', line }`, `{ type: 'ownerDown', port }`,
 * `{ type: 'bindError', message }`.
 *
 * ## Why readiness goes through a SharedArrayBuffer
 *
 * `prepareBiliRouter()` in the host must be able to announce
 * `BILLION_CONTEXT_ATTACH` **synchronously**, with the port already bound: bili
 * refuses to spawn a fallback instance when its explicit attach target is
 * unreachable, so a late announcement costs model traffic. `postMessage` cannot
 * be awaited synchronously, so the bound port is published through an
 * `Int32Array` the host blocks on with `Atomics.wait`.
 *
 * @module model-failover-manager/bili-router.worker
 */

import { parentPort, workerData } from 'node:worker_threads'

import { startBiliRouter } from './bili-router.mjs'

const { options, readySab, stoppedSab } = workerData

/** @type {Int32Array} `[state, boundPort]` — state: 1 listening, 2 failed. */
const ready = new Int32Array(readySab)
/** @type {Int32Array} `[stopped]` — 1 once the listening socket is released. */
const stopped = new Int32Array(stoppedSab)

/**
 * Publish one of the shared flags and wake the host.
 * @param {Int32Array} view Flag view.
 * @param {number} index Slot to write.
 * @param {number} value Value to write.
 * @returns {void}
 */
function publish(view, index, value) {
  Atomics.store(view, index, value)
  Atomics.notify(view, index)
}

/**
 * Send one unsolicited event to the host.
 * @param {object} message Event payload.
 * @returns {void}
 */
function emit(message) {
  try {
    parentPort.postMessage(message)
  } catch {
    /* 主线程已经走了：没什么可做的 */
  }
}

let router = null
try {
  router = startBiliRouter({
    ...options,
    log: (line) => emit({ type: 'log', line }),
    onBindError: (error) => {
      publish(ready, 0, 2)
      emit({ type: 'bindError', message: String(error?.message ?? error) })
    },
  })
} catch (error) {
  publish(ready, 0, 2)
  emit({ type: 'bindError', message: String(error?.message ?? error) })
  throw error
}

router.setOwnerDownHandler((port) => emit({ type: 'ownerDown', port }))

// `server.listen()` binds on the next tick, so readiness is polled rather than
// assumed: announcing an unbound port is exactly the failure this design avoids.
const readyTimer = setInterval(() => {
  if (router.listening) {
    clearInterval(readyTimer)
    publish(ready, 1, router.port)
    publish(ready, 0, 1)
  }
}, 2)
if (typeof readyTimer.unref === 'function') readyTimer.unref()

parentPort.on('message', (message) => {
  const id = message?.id
  const type = message?.type
  const reply = (result) => emit({ id, type: 'reply', ok: true, result })
  const fail = (error) => emit({ id, type: 'reply', ok: false, error: String(error?.message ?? error) })
  try {
    if (type === 'setLanes') {
      router.setLanes(message.payload?.ports ?? [], message.payload?.weights)
      reply(true)
    } else if (type === 'scanNow') {
      router.scanNow().then(reply, fail)
    } else if (type === 'status') {
      reply(router.status())
    } else if (type === 'stop') {
      // 先放掉监听套接字再回执：宿主紧接着要在同一个端口上起新路由。
      router.stop()
      publish(stopped, 0, 1)
      reply(true)
    } else {
      fail(new Error(`unknown request type: ${String(type)}`))
    }
  } catch (error) {
    fail(error)
  }
})
