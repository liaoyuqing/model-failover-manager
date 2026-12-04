/**
 * Worker thread that owns the speed-sample log file.
 *
 * ## Why a thread, and why this file
 *
 * Every other piece of this plugin runs on the host's single JS thread: routing,
 * the concurrency gate, the shims, the HTTP API. None of it can leave that thread
 * without adding IPC latency to a request's critical path. The sample log is the
 * one place where the work is both heavy and off-path:
 *
 *   · the old writer serialised **every** sample and rewrote the whole file on a
 *     1.5 s debounce — 65 MB at the time this was written, and the sample list has
 *     no cap, so each flush kept getting slower;
 *   · the file now is append-only (one JSON object per line, first line a
 *     snapshot), so a record costs one small write instead of a full rewrite.
 *
 * The worker still earns its keep on the boot path: migrating the legacy
 * single-object file means reading 65 MB and writing it back wrapped as a
 * snapshot line, which is pure byte shuffling that would otherwise block the
 * first paint of the settings page.
 *
 * ## Contract
 *
 * The main thread owns the in-memory samples used by the dashboard; this worker
 * only persists. It never parses the legacy file (byte wrapping keeps it off the
 * parser), it reports failures instead of throwing, and it is unref'd so a stuck
 * write can never keep the host alive.
 *
 * @module model-failover-manager/metrics-writer
 */

import { Worker } from 'node:worker_threads'

/**
 * Start the writer.
 *
 * @param {object} options Writer options.
 * @param {string} options.logFile Append-only JSONL file to write.
 * @param {string} options.legacyFile Old single-object file, migrated once.
 * @param {{warn: Function, info: Function}} [options.logger] Plugin logger.
 * @returns {{append: (key: string, sample: object) => void, stop: () => void}|null}
 *   Handle, or null when the thread could not be started (caller then falls back
 *   to the synchronous writer).
 */
export function startMetricsWriter({ logFile, legacyFile, logger }) {
  try {
    const worker = new Worker(new URL('./metrics-writer.worker.mjs', import.meta.url), {
      workerData: { logFile, legacyFile },
    })
    // 写盘线程不该把宿主钉住：进程该退出时就退出，最多丢最后几条样本。
    worker.unref()
    worker.on('message', (message) => {
      if (message?.type === 'ready' && message.migrated) {
        logger?.info('[model-failover] 采样历史已迁移为追加式日志（metrics.jsonl），旧的 metrics.json 不再写入，可手动删除')
      }
      if (message?.type === 'error') {
        logger?.warn(`[model-failover] 采样落盘线程报错：${message.message}`)
      }
    })
    worker.on('error', (error) => {
      logger?.warn(`[model-failover] 采样落盘线程崩溃：${String(error && error.message ? error.message : error)}`)
    })
    return {
      /**
       * Persist one sample. Serialising a single sample is microseconds; the
       * 65 MB serialisation is what this design removes.
       * @param {string} key Sample bucket key.
       * @param {object} sample Observation record.
       * @returns {void}
       */
      append(key, sample) {
        try {
          worker.postMessage({ type: 'append', line: `${JSON.stringify({ k: key, s: sample })}\n` })
        } catch {
          // 线程已退出：样本留在内存里给看板用，磁盘历史断一条不是致命错误。
        }
      },
      /** @returns {void} Terminate the writer thread. */
      stop() {
        try {
          worker.terminate()
        } catch {
          /* 已经退出 */
        }
      },
    }
  } catch (error) {
    logger?.warn(`[model-failover] 采样落盘线程启动失败，退回同步写整份文件：${String(error && error.message ? error.message : error)}`)
    return null
  }
}
