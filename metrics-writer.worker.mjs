/**
 * Worker body of {@link module:model-failover-manager/metrics-writer}.
 *
 * Responsibilities, in order:
 *  1. On start, make sure the append-only log exists. If only the legacy
 *     single-object `metrics.json` is on disk, wrap its bytes into the first
 *     (snapshot) line — no parse, no re-serialise, so a 65 MB migration costs a
 *     byte copy instead of 65 MB of `JSON.parse` + `JSON.stringify`.
 *  2. Append one line per recorded sample.
 *
 * It deliberately does not keep a copy of the samples: the main thread holds the
 * authoritative list for the dashboard, and duplicating it here would double the
 * plugin's memory for a job that only needs a file handle.
 *
 * @module model-failover-manager/metrics-writer.worker
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'

const { logFile, legacyFile } = workerData

/** Snapshot line version: bumped only if the line shape itself changes. */
const SNAPSHOT_VERSION = 3

function report(message) {
  try {
    parentPort.postMessage({ type: 'error', message })
  } catch {
    /* 主线程已退出 */
  }
}

/**
 * 迁移完成标记，与日志同目录。
 *
 * 没有它的话，用户删掉 `metrics.jsonl` 想清空历史，下次启动又会把旧 `metrics.json`
 * 整份搬回来——「删了又回来」比不删更让人困惑。
 */
const MARKER_NAME = 'metrics.migrated'

/**
 * Make sure the log exists.
 * @returns {boolean} True when this run created or migrated the log.
 */
function ensureLog() {
  try {
    mkdirSync(dirname(logFile), { recursive: true })
    const hasLog = existsSync(logFile) && statSync(logFile).size > 0
    const marker = join(dirname(logFile), MARKER_NAME)
    if (hasLog) {
      // 补标记：日志已经在（手工迁移、或本改造之前就生成了日志），标记却没写上。
      // 不补的话，用户删日志清空历史时旧文件又会被搬回来。
      if (!existsSync(marker)) writeFileSync(marker, `${new Date().toISOString()}\n`, 'utf8')
      return false
    }
    let samples = '{}'
    if (existsSync(legacyFile) && !existsSync(marker)) {
      const text = readFileSync(legacyFile, 'utf8').trim()
      // 先验证能解析、再原样搬运字节：验证的解析结果立刻丢掉（省一次 65 MB 的
      // stringify），而「能解析」保证了包出来的快照行一定可解析——否则一条坏旧文件
      // 会把日志首行变成永久无效行。这些 CPU 都在本线程里烧，主线程照常起服务。
      if (text.startsWith('{') && text.endsWith('}')) {
        try {
          JSON.parse(text)
          samples = text
        } catch {
          report('旧采样文件无法解析，按空历史迁移')
        }
      } else if (text !== '') {
        report('旧采样文件不是一个 JSON 对象，按空历史迁移')
      }
    }
    writeFileSync(logFile, `{"v":${SNAPSHOT_VERSION},"snapshot":true,"samples":${samples}}\n`, 'utf8')
    writeFileSync(marker, `${new Date().toISOString()}\n`, 'utf8')
    return true
  } catch (error) {
    report(`初始化追加式日志失败：${String(error)}`)
    return false
  }
}

const migrated = ensureLog()
parentPort.postMessage({ type: 'ready', migrated })

parentPort.on('message', (message) => {
  if (message?.type !== 'append' || typeof message.line !== 'string') return
  try {
    // 逐条同步写：样本是几百字节、每秒几条，合并写入的收益抵不上
    // 「进程被杀时丢一批」的代价。
    appendFileSync(logFile, message.line, 'utf8')
  } catch (error) {
    report(`追加样本失败：${String(error)}`)
  }
})
