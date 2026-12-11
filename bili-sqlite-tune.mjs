/**
 * Preload that tunes SQLite for bili's `index.db` connections.
 *
 * It raises the page cache, keeps temporary tables in memory and relaxes fsync
 * to WAL's NORMAL. All three are connection-level and cost nothing when unused:
 * the cache is allocated lazily as pages are read, `temp_store` only decides
 * where a sort that outgrows memory lands, and `synchronous` only changes how
 * often a commit waits for the disk.
 *
 * ## Why a preload and not a PRAGMA from outside
 *
 * `cache_size` is a **connection-level** PRAGMA: it only affects the connection
 * that issues it. bili opens its own connection inside its own process
 * (`require("node:sqlite")` → `new DatabaseSync(path)`) and exposes no
 * configuration key for the page cache — `storage.*` covers backend, WAL
 * reclamation cap, archive window and the JSON writer, nothing about the cache.
 * An outside connection cannot change another connection's cache.
 *
 * So the knob has to reach bili's own connection. This module is loaded into the
 * lane process through `node --import` before bili's entry runs, and wraps the
 * `DatabaseSync` export so every connection opened on a file named `index.db`
 * gets a larger cache right after construction.
 *
 * ## Why this survives a bili upgrade
 *
 * Nothing under `node_modules` is modified: the wrapper is installed at runtime
 * in the lane process only, and it is inert when the environment variable is
 * absent. Reinstalling or upgrading bili cannot overwrite it, and it does not
 * touch bili's `codeFingerprint`.
 *
 * ## Failure posture
 *
 * Every step is best-effort. A missing `node:sqlite`, a non-writable export, or a
 * PRAGMA that SQLite refuses leaves bili running on SQLite's defaults — the same
 * behaviour as before this module existed. Each failure is reported once on
 * stderr so a silent no-op is visible in the lane's `bili.err.log`.
 *
 * @module model-failover-manager/bili-sqlite-tune
 */

import { createRequire } from 'node:module'
import { basename } from 'node:path'

/** Environment variable carrying the requested cache size in KiB. */
const ENV_KEY = 'OFM_BILI_PAGE_CACHE_KIB'

/**
 * Emit one diagnostic line on stderr.
 *
 * stderr is what a lane's `bili.err.log` already collects, so these lines land
 * next to bili's own storage warnings.
 *
 * @param {string} line Message without a trailing newline.
 * @returns {void}
 */
function report(line) {
  try {
    process.stderr.write(`[ofm-sqlite-tune] ${line}\n`)
  } catch {
    /* stderr closed: nothing useful left to do */
  }
}

/**
 * Read and validate the requested cache size.
 *
 * @returns {number} Cache size in KiB, or 0 when tuning is off or the value is unusable.
 */
function requestedKib() {
  const raw = process.env[ENV_KEY]
  if (raw === undefined || raw === '') return 0
  const kib = Number(raw)
  if (!Number.isInteger(kib) || kib <= 0) {
    report(`${ENV_KEY}=${JSON.stringify(raw)} 非法（需正整数 KiB），不调整页缓存`)
    return 0
  }
  return kib
}

const kib = requestedKib()
if (kib > 0) {
  try {
    const require = createRequire(import.meta.url)
    const sqlite = require('node:sqlite')
    const Original = sqlite?.DatabaseSync
    if (typeof Original !== 'function') {
      report('node:sqlite 没有 DatabaseSync，跳过页缓存调整')
    } else {
      let announced = false
      class TunedDatabaseSync extends Original {
        /**
         * @param {string} location Database file path, or `':memory:'`.
         * @param {object} [options] Options forwarded to `DatabaseSync` unchanged.
         */
        constructor(location, options) {
          super(location, ...(options === undefined ? [] : [options]))
          // Only bili's session index is worth a large cache. Its other stores
          // (an in-memory cache, read-only probes) keep SQLite's defaults.
          if (typeof location !== 'string' || basename(location) !== 'index.db') return
          try {
            this.exec(`PRAGMA cache_size = -${kib}`)
            // bili 的会话查询会按 token 窗口做 ORDER BY / GROUP BY；默认 temp_store 是
            // 文件，中等规模的临时排序就会落到磁盘。放内存里是纯收益，且不需要写盘。
            this.exec('PRAGMA temp_store = MEMORY')
            // WAL 模式下 NORMAL 只在 checkpoint 时 fsync，写入路径上少掉每事务一次的
            // 同步落盘；代价是掉电可能丢掉最后几轮尚未 checkpoint 的压缩状态（库本身
            // 不会损坏）。bili 每轮都要写会话状态，这是本地耗时里最直接的磁盘项。
            this.exec('PRAGMA synchronous = NORMAL')
            if (!announced) {
              announced = true
              const applied = this.prepare('PRAGMA cache_size').get()?.cache_size
              report(`index.db 页缓存已设为 ${applied} KiB，temp_store=MEMORY（${location}）`)
            }
          } catch (error) {
            report(`设置页缓存失败（${location}）：${String(error && error.message ? error.message : error)}`)
          }
        }
      }
      sqlite.DatabaseSync = TunedDatabaseSync
      if (sqlite.DatabaseSync !== TunedDatabaseSync) {
        report('DatabaseSync 导出不可写，页缓存调整未生效')
      }
    }
  } catch (error) {
    report(`加载 node:sqlite 失败，页缓存调整未生效：${String(error && error.message ? error.message : error)}`)
  }
}
