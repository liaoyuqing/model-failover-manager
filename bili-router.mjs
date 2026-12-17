/**
 * Conversation-aware reverse proxy that becomes bili's attach origin.
 *
 * ## Why a router, and why it is not fighting bili for a port
 *
 * bili's dsh plugin funnels **both** of its traffic kinds through one variable,
 * `register.base` (aliased as `state.origin`):
 *
 * - model calls: its `globalThis.fetch` patch restamps the upstream URL onto
 *   `readyOrigin(state) + <original path>` and sends it there;
 * - tools and the `/__bili/` control surface: `forwardTool(register.base, …)`.
 *
 * That origin is not hardcoded. `verifyAttachAndRecover()` reads
 * `BILLION_CONTEXT_ATTACH` and, after a version check against
 * `/__bili/plugin/manifest`, sets `state.origin = register.base = <that origin>`.
 * So pointing the variable at a socket this plugin owns puts **every** bili
 * request — model calls, tool calls, panel calls — in front of a router that can
 * choose an instance per conversation. No fetch patching, no port squatter, and
 * the plugin stays the only thing that has to be told where to attach.
 *
 * Earlier attempts could not reach the control surface at all (it never crosses
 * `globalThis.fetch`) and could not own bili's lane port (`EADDRINUSE`).
 *
 * ## Routing rules
 *
 * - A conversation that already has a lane keeps it (sticky, persisted).
 * - Control traffic with no known conversation stays on bili's own instance:
 *   watcher registration, manifest, `/status` and shutdown have a single owner,
 *   and a tool call for a conversation this router never routed belongs there.
 * - All instances share bili's local `sessions.dir` (one `index.db`), so the
 *   shared session index is read once from the default instance: it answers
 *   whether a first-sight conversation already exists and supplies titles, but it
 *   no longer tells which lane "owns" a conversation. A conversation already in
 *   that index stays on the default instance unless it is already sticky.
 * - A brand-new, small conversation may move to a lane (fixed hash slot). The
 *   shared store means every lane sees the same history; sticky routing keeps one
 *   live writer per conversation, as bili's #3923 split-brain hazard still applies
 *   when two instances serve the same session concurrently.
 * - `/__bili/plugin/register` is fanned out to the home instance and every lane,
 *   so each instance knows the plugin; the home instance's answer is returned.
 * - A lane that refuses the connection before any byte is sent is retried, and
 *   what happens then depends on whether the conversation is sticky: a conversation
 *   pinned to that lane fails honestly (503) and the pool is told to repair the
 *   lane — forwarding it elsewhere could race the still-live owner on the same
 *   session — while a conversation that has no state yet moves to the default
 *   instance and is re-pinned there. Once bytes are in flight the request is
 *   never replayed: a model call is not idempotent. Conversation state itself is
 *   never lost either way: it lives in the shared `index.db`.
 *
 * Bodies are streamed, never buffered, except for small control JSON whose
 * conversation id only exists in the body (`/__bili/plugin/tool` sends
 * `{conversationId}` and no session header at all).
 *
 * @module model-failover-manager/bili-router
 */

import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** Headers that name the conversation itself; a turn id never picks an instance. */
export const CONVERSATION_HEADERS = ['x-bili-plugin-conversation', 'x-bili-session']

/** Control surface: single-owner unless the request names a known conversation. */
export const CONTROL_PREFIXES = ['/__bili/', '/__acp/', '/status', '/health', '/metrics']

/** Body/query keys that may carry a conversation id. */
const ID_KEYS = ['conversationId', 'conversation', 'sessionId', 'session']

/** Model endpoints bili compresses; anything else is relayed home untouched. */
const MODEL_PATH = /(?:\/(?:chat\/completions|llm_raw_chat|completions|responses|responses\/compact|messages|conversations))$|:(?:streamGenerateContent|generateContent|countTokens)$/i

/** Plugin registration: every instance must learn the plugin, not just home. */
const REGISTER_PATH = '/__bili/plugin/register'

/** Fork adoption: the child conversation inherits the parent's folded state. */
const FORK_PATH = '/__bili/plugin/fork'

/** Body keys that name the two sides of a fork; the router must follow the parent. */
const FORK_ID_KEYS = ['parentConversationId', 'childConversationId']

/** bili's own session index — the shared store's list of existing conversations. */
const INDEX_PATH = '/__bili/sessions'

/** Largest control body worth reading to find a conversation id. */
export const MAX_PEEK_BYTES = 64 * 1024

/**
 * How much of a fork body to read before forwarding the rest as a stream.
 *
 * A fork payload carries the parent's ordered message prefix, so it can be tens of
 * MiB; the two ids sit at the very front, so a prefix is enough to route it and
 * the remainder never has to be buffered.
 */
const FORK_PEEK_BYTES = 64 * 1024

/** Fallback ceiling for first-sight model requests. */
export const DEFAULT_HOME_MAX_BYTES = 1_048_576

/**
 * Largest model body kept in memory so an egress identity fault can be retried.
 *
 * The retry needs the exact bytes that were sent, so the body has to be retained
 * while it is forwarded. Above this ceiling the router still clears the ledger
 * (so the client's own retry gets through) but does not replay the request itself.
 *
 * 32 MiB covers the largest conversations seen here (~12 MiB of request body);
 * the copy lives only until the turn's answer starts, so the cost is a few tens
 * of MiB while a big turn is in flight, not a per-instance resident ceiling.
 */
export const RETRY_CAPTURE_BYTES = 32 * 1024 * 1024

/** How much of a 400 answer is read to tell an egress identity fault from other rejections. */
const FAULT_PEEK_BYTES = 256 * 1024

/** Minimum gap between two ledger resets for the same conversation. */
const EGRESS_RESET_COOLDOWN_MS = 60_000

/**
 * How often a pinned conversation retries its own instance before giving up.
 *
 * A lane that is being restarted refuses connections for a few seconds; one or
 * two retries ride that out without touching any other instance.
 */
const OWNER_RETRY_ATTEMPTS = 3
/** Gap between those retries. */
const OWNER_RETRY_DELAY_MS = 400

/** How long a ledger reset may take before the router stops waiting for it. */
const EGRESS_RESET_TIMEOUT_MS = 2_000

/** bili's own endpoint that drops one conversation's egress op log. */
const EGRESS_RESET_PATH = '/__bili/egress/reset'

/**
 * Bumped whenever persisted conversation→lane assignments stop being trustworthy.
 *
 * v4: sticky entries may now name bili's own instance, and an entry is never
 * dropped because its instance is momentarily unhealthy. v3 files were written
 * while a health flap could rewrite assignments, so they are discarded and every
 * conversation re-adopts the instance that actually holds its state.
 */
const STICKY_VERSION = 4

/** Lane slots a conversation hashes into; fixed so the count of live lanes cannot reshuffle it. */
const SLOT_COUNT = 16

const INDEX_TTL_MS = 5_000
/**
 * How stale the ownership scan may be before a `status()` call refreshes it.
 *
 * Deliberately much longer than {@link INDEX_TTL_MS}: the settings page polls
 * `/status` every few seconds and only wants conversation titles, while every
 * scan makes each instance answer its session index from synchronous storage
 * work — measured 2026-12-10: the default instance's health endpoint goes from
 * 1 ms to a 156 ms p50 for the whole ~250 ms a scan takes. Status polling must
 * not buy that with every refresh, so it waits for a much older scan.
 */
const STATUS_REFRESH_MS = 60_000
/**
 * How long one instance gets to answer the ownership scan.
 *
 * bili answers `/__bili/sessions` from synchronous storage work on its own event
 * loop, and a lane that is folding a multi-megabyte conversation regularly needs
 * more than a second (`slow-ingest: took=3685ms`). Measured 2026-12-10: home's
 * 79-session index answers 893ms cold / ~300ms warm, and a lane busy on a 5 MiB
 * request took 1648ms — the query queues behind the fold. Too short a deadline
 * makes a busy lane look unreadable, which then cascades: the scan counts as
 * incomplete (new conversations stop being distributed) and the pool's health
 * tick starts counting the lane as failing.
 */
const INDEX_TIMEOUT_MS = 5_000
/** Consecutive unreadable scans after which an unpublished lane leaves the scan targets (multi-DB mode). */
const RETIRE_AFTER = 3
/** How often a retired lane is probed for coming back (multi-DB mode). */
const RETIRED_PROBE_MS = 30_000
const STICKY_MAX = 32768
const STICKY_PERSIST_MAX = 16384
const STICKY_SAVE_MS = 2_000

/** Hop-by-hop headers this proxy must not copy in either direction. */
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-connection',
])

const LOOPBACK = '127.0.0.1'

/** @param {number} ms Delay. @returns {Promise<void>} Resolves after the delay. */
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms) })

/** @param {string} path URL pathname. @returns {boolean} True for a model endpoint. */
export function isModelPath(path) {
  return MODEL_PATH.test(path)
}

/**
 * Whether a pathname belongs to bili's control surface.
 * @param {string} pathname URL pathname.
 * @returns {boolean} True for control paths.
 */
export function isControlPath(pathname) {
  return CONTROL_PREFIXES.some((prefix) => (prefix.endsWith('/') ? pathname.startsWith(prefix) : pathname === prefix))
}

/** FNV-1a: cheap, stable across restarts, good enough to spread conversations. */
function hashKey(key) {
  let hash = 0x811c9dc5
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash
}

/** @param {unknown} value Candidate id. @returns {string} Trimmed id or ''. */
function cleanId(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

/**
 * Strip the `session-` prefix so both id spellings resolve to one entry.
 *
 * bili's index reports some conversations with the prefix and some without, while
 * the id a request carries keeps whatever its host used.
 *
 * @param {string} id Conversation id.
 * @returns {string} Id without the prefix.
 */
function bareId(id) {
  return id.startsWith('session-') ? id.slice('session-'.length) : id
}

/**
 * Every spelling one conversation id is known by.
 *
 * bili stores the same conversation as `session-<uuid>` (plugin lane) and as the
 * bare `<uuid>` (model lane), and a request may carry either. Looking a
 * conversation up by the exact string therefore misses half of the traffic: a
 * request whose spelling differs from the indexed one looks like a brand-new
 * conversation, and a new conversation is either assigned to a fresh lane or —
 * when its body is over `homeMaxBytes` — parked on the default instance. Both
 * outcomes give the same conversation two sticky entries (and potentially two
 * live writers), which is exactly the split-brain contest bili detects (#3923).
 *
 * The store itself is shared by all instances, so this is about live writers,
 * not about losing persisted conversation state.
 *
 * @param {string} id Conversation id in any spelling.
 * @returns {string[]} Distinct spellings, the given one first.
 */
function spellings(id) {
  const bare = bareId(id)
  return [...new Set([id, bare, `session-${bare}`])]
}

/**
 * Find the bili entry script, or report that bili is not installed.
 *
 * A missing bili must leave the rest of this plugin untouched, so detection is a
 * pure filesystem question with no side effects and no spawn. The ambient inputs
 * are parameters rather than ambient reads so the behaviour can be exercised on a
 * machine that does have bili installed.
 *
 * @param {string} [configured] Explicit `biliPoolScript` from config.
 * @param {object} [ambient] Where to look, defaulting to this process.
 * @param {string} [ambient.dshHome] DSH home directory.
 * @param {string} [ambient.cwd] Directory to resolve `billion-context` from.
 * @param {string} [ambient.moduleUrl] Module URL to resolve `billion-context` from.
 * @returns {{installed: boolean, script: string|null, source: string, reason: string}} Detection result.
 */
export function detectBiliInstall(configured, ambient = {}) {
  if (typeof configured === 'string' && configured.trim() !== '' && existsSync(configured.trim())) {
    return { installed: true, script: configured.trim(), source: 'config.biliPoolScript', reason: '' }
  }
  const dshHome = ambient.dshHome ?? process.env['DSH_HOME']
  const cwd = ambient.cwd ?? process.cwd()
  const moduleUrl = ambient.moduleUrl ?? import.meta.url
  /** @type {string[]} */
  const packages = []
  for (const from of [moduleUrl, join(cwd, 'noop.js')]) {
    try {
      packages.push(createRequire(from).resolve('billion-context/package.json'))
    } catch {
      /* 这一处解析不到不代表没装 */
    }
  }
  if (typeof dshHome === 'string' && dshHome !== '') {
    packages.push(join(dshHome, 'profiles', 'web', 'node_modules', 'billion-context', 'package.json'))
  }
  for (const pkg of packages) {
    if (!existsSync(pkg)) continue
    const script = join(dirname(pkg), 'dist', 'index.js')
    if (existsSync(script)) return { installed: true, script, source: pkg, reason: '' }
  }
  return {
    installed: false,
    script: null,
    source: '',
    reason: '未检测到 bili（billion-context）安装；多实例池不启用，本插件其它功能不受影响',
  }
}

/**
 * Start the router. `listen()` runs synchronously inside this call, so the socket
 * is bound before the caller returns — bili's attach verification happens after
 * network round trips and must find the origin already answering.
 *
 * @param {object} options Router options.
 * @param {number} options.port Port to bind on loopback.
 * @param {number} options.homePort bili's own instance (its lane port).
 * @param {boolean} [options.sharedStore] True when all instances share one bili
 *   sessions directory (single DB); false for one `BILI_SESSIONS_DIR` per lane
 *   (multi DB). Defaults to true.
 * @param {string} [options.stateDir] Where the sticky map is persisted.
 * @param {number} [options.homeMaxBytes] Largest first-sight model body allowed onto a lane.
 * @param {number} [options.indexTtlMs] How long an ownership scan stays fresh.
 * @param {number} [options.statusRefreshMs] How stale a scan may be before `status()` refreshes it.
 * @param {number} [options.retryCaptureBytes] Largest model body kept for an egress-ledger replay.
 * @param {boolean} [options.refreshOnStatus] Let `status()` start a background
 *   ownership scan when the last one is stale. The settings page reads status
 *   without sending traffic, and conversation titles come from that scan.
 * @param {(line: string) => void} [options.log] Diagnostic sink.
 * @param {(error: Error) => void} [options.onBindError] Called when the port cannot be held.
 * @returns {{port: number, listening: boolean, setLanes: (ports: number[]) => void, status: () => object, stop: () => void}} Router handle.
 */
export function startBiliRouter({
  port,
  homePort,
  sharedStore = true,
  stateDir,
  homeMaxBytes = DEFAULT_HOME_MAX_BYTES,
  indexTtlMs = INDEX_TTL_MS,
  statusRefreshMs = STATUS_REFRESH_MS,
  retryCaptureBytes = RETRY_CAPTURE_BYTES,
  refreshOnStatus = false,
  log = () => {},
  onBindError = () => {},
}) {
  const sticky = new Map()
  const stickyFile = stateDir === undefined ? null : join(stateDir, 'sticky.json')
  const stats = {
    requests: 0,
    modelRouted: 0,
    modelHome: 0,
    keptIndexed: 0,
    keptBig: 0,
    keptUnknownSize: 0,
    keptNoIndex: 0,
    degradedHome: 0,
    adoptedOwner: 0,
    forkRouted: 0,
    forkHome: 0,
    controlLane: 0,
    controlHome: 0,
    fanout: 0,
    fallbackHome: 0,
    ownerTried: 0,
    ownerDown: 0,
    egressResets: 0,
    egressRetries: 0,
    egressResetSkipped: 0,
    splits: 0,
    unmatched: 0,
    errors: 0,
    lastError: /** @type {string|null} */ (null),
    byPort: /** @type {Record<string, number>} */ ({}),
    startedAt: new Date().toISOString(),
  }
  /** @type {number[]} */
  let lanes = []
  /**
   * Called with a lane port when a conversation pinned to it could not be reached.
   *
   * The router deliberately does not move such a conversation (see `forward`);
   * the pool is the only side that can bring the instance back, so it gets told
   * immediately instead of waiting for the next health tick.
   * @type {((port: number) => void)|null}
   */
  let ownerDownHandler = null
  /**
   * Bytes of stored state per lane port (multi-DB mode only). Empty in shared
   * mode; assignment then uses the fixed hash slot.
   * @type {Map<number, number>}
   */
  let laneWeights = new Map()
  let listening = false
  let stopped = false
  /** Port actually bound; only differs from the request when 0 was asked for. */
  let boundPort = port

  if (stickyFile !== null && existsSync(stickyFile)) {
    try {
      const parsed = JSON.parse(readFileSync(stickyFile, 'utf8'))
      // v2 的键带头部前缀、且是在"老会话也会被搬走"的逻辑下写的，整表作废。
      if (parsed?.v === STICKY_VERSION) {
        for (const [key, value] of Object.entries(parsed?.sticky ?? {})) {
          if (typeof value === 'number') sticky.set(key, value)
        }
      }
    } catch {
      /* 粘性表坏了只丢局部性 */
    }
  }

  /** @type {NodeJS.Timeout|null} */
  let saveTimer = null
  const scheduleSave = () => {
    if (stickyFile === null || saveTimer !== null || stopped) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      try {
        mkdirSync(dirname(stickyFile), { recursive: true })
        /** @type {Record<string, number>} */
        const out = {}
        let index = 0
        for (const [key, value] of sticky) {
          if (index >= STICKY_PERSIST_MAX) break
          out[key] = value
          index += 1
        }
        writeFileSync(stickyFile, JSON.stringify({ v: STICKY_VERSION, sticky: out }), 'utf8')
      } catch {
        /* 只影响重启后的局部性 */
      }
    }, STICKY_SAVE_MS)
    if (typeof saveTimer?.unref === 'function') saveTimer.unref()
  }

  /** @param {number} target Port that served a request. */
  const noteServed = (target) => {
    stats.byPort[String(target)] = (stats.byPort[String(target)] ?? 0) + 1
  }

  /**
   * Where a conversation's state lives.
   *
   * This answers "which instance holds the folded history", never "which instance
   * is healthy right now" — conflating the two is what tore conversations apart:
   * a lane that missed one health probe used to make every conversation pinned to
   * it look unknown, and the next request re-assigned it somewhere else.
   *
   * @param {string} id Conversation id, in either spelling.
   * @returns {number|undefined} Owner port (a lane, or bili's own instance).
   */
  const stickyPort = (id) => {
    for (const spelling of spellings(id)) {
      const port = sticky.get(spelling)
      if (port !== undefined) return port
    }
    return undefined
  }

  /**
   * Whether an instance may take traffic at this moment.
   * @param {number} port Instance port.
   * @returns {boolean} True for bili's own instance and for healthy lanes.
   */
  const usable = (port) => port === homePort || lanes.includes(port)

  /**
   * Assign a lane to a conversation this router has never seen.
   *
   * All lanes share one `index.db`, so there is no per-lane stored size to
   * balance. A fixed slot count spreads conversations evenly and, unlike the live
   * lane count, keeps a conversation's slot stable when fewer lanes are published.
   *
   * @param {string} id Conversation id.
   * @returns {number} Chosen lane port.
   */
  const assign = (id) => {
    const slot = hashKey(id) % SLOT_COUNT
    let chosen = lanes[slot % lanes.length]
    if (!sharedStore && laneWeights.size > 0) {
      let bestWeight = Number.POSITIVE_INFINITY
      for (let offset = 0; offset < lanes.length; offset += 1) {
        const port = lanes[(slot + offset) % lanes.length]
        const weight = laneWeights.get(port)
        if (weight === undefined || weight >= bestWeight) continue
        bestWeight = weight
        chosen = port
      }
    }
    sticky.set(id, chosen)
    if (sticky.size > STICKY_MAX) {
      const oldest = sticky.keys().next()
      if (oldest.done !== true) sticky.delete(oldest.value)
    }
    scheduleSave()
    return chosen
  }

  /**
   * Pin a conversation to the instance that already holds its state.
   * @param {string} id Conversation id.
   * @param {number} port Owner port.
   * @returns {void}
   */
  const adopt = (id, port) => {
    if (sticky.get(id) === port) return
    sticky.set(id, port)
    scheduleSave()
  }

  // ── 共享索引：这条会话是否已存在（只读默认实例） ─────────────────────────────
  /**
   * Read a JSON document from a loopback port with a hard deadline.
   * @param {number} target Port to read from.
   * @param {string} path Request path.
   * @param {number} timeoutMs Deadline.
   * @returns {Promise<{status: number, headers: object, body: Buffer}>} Response.
   */
  const readJson = (target, path, timeoutMs) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: LOOPBACK, port: target, method: 'GET', path, headers: { host: `${LOOPBACK}:${target}` } }, (res) => {
      /** @type {Buffer[]} */
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)))
    req.on('error', reject)
    req.end()
  })

  /**
   * POST a small JSON document to a loopback port with a hard deadline.
   *
   * @param {number} target Port to write to.
   * @param {string} path Request path.
   * @param {object} payload JSON body.
   * @param {number} timeoutMs Deadline.
   * @returns {Promise<{status: number, headers: object, body: Buffer}>} Response.
   */
  const readJsonPost = (target, path, payload, timeoutMs) => new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const req = httpRequest({
      host: LOOPBACK,
      port: target,
      method: 'POST',
      path,
      headers: {
        host: `${LOOPBACK}:${target}`,
        'content-type': 'application/json',
        'content-length': String(body.length),
      },
    }, (res) => {
      /** @type {Buffer[]} */
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)))
    req.on('error', reject)
    req.end(body)
  })

  /** @type {Map<string, {port: number, requests: number}>} */
  let ownerMap = new Map()
  /** Conversation titles from the last shared-index read, keyed by both id spellings. */
  let titleMap = new Map()
  /**
   * Outcome of the last shared-index read (default instance), so callers can see
   * whether the existence check/title source is currently readable.
   * @type {Map<number, {ok: boolean, ms: number}>}
   */
  let scanPorts = new Map()
  let ownerAt = 0
  let ownerOk = false
  let ownerComplete = false
  /** @type {Promise<boolean>|null} */
  let ownerInFlight = null
  /** Every lane port ever published (multi-DB mode), so unhealthy lanes are still scanned. */
  const seenLanes = new Set()
  /** Consecutive scans that could not read a port's index (multi-DB mode). */
  const unreadable = new Map()
  /** Ports dropped from `seenLanes`; probed at most once per `RETIRED_PROBE_MS`. */
  const retired = new Map()
  /** Conversations found on more than one instance (multi-DB mode). */
  let splitMap = new Map()
  /** Splits already logged, so one split is reported once. */
  const reportedSplits = new Set()
  /** Last ledger reset per conversation, so a fault storm cannot rewrite it repeatedly. */
  const egressResetAt = new Map()

  /**
   * Drop one conversation's egress op log on the instance that just rejected it.
   *
   * bili refuses a turn whose new rows carry content-derived ids while its ledger
   * still holds an envelope-id row with the same content (`egress_identity`, 400,
   * bytes not recorded). Clearing the ledger lets the next attempt bootstrap from
   * an empty log instead of colliding again. Both id spellings are tried because
   * plugin-lane conversations are stored as `session-<uuid>` and model-lane ones
   * as the bare uuid.
   *
   * @param {number} port Instance that answered with the fault.
   * @param {string} id Conversation id as the router knows it.
   * @returns {Promise<boolean>} True when some spelling was accepted.
   */
  const resetEgress = async (port, id) => {
    const now = Date.now()
    const last = egressResetAt.get(id) ?? 0
    if (now - last < EGRESS_RESET_COOLDOWN_MS) {
      stats.egressResetSkipped += 1
      return false
    }
    egressResetAt.set(id, now)
    const bare = bareId(id)
    const spellings = [...new Set([id, bare, `session-${bare}`])]
    let accepted = false
    for (const sessionId of spellings) {
      try {
        const res = await readJsonPost(port, EGRESS_RESET_PATH, { sessionId }, EGRESS_RESET_TIMEOUT_MS)
        if (res.status < 200 || res.status >= 300) continue
        let parsed = null
        try {
          parsed = JSON.parse(res.body.toString('utf8'))
        } catch {
          /* 2xx 非 JSON 也算接口接受 */
        }
        if (parsed !== null && parsed?.ok === false) continue
        if (parsed?.hadLog === true || parsed?.sessionLoaded === true) {
          stats.egressResets += 1
          log(`egress 账本已清：${sessionId} @ ${port}`)
          return true
        }
        accepted = true
      } catch {
        /* 换一种写法再试；都失败就交给日志看护兜底 */
      }
    }
    if (accepted) {
      // 共享库多进程下 responder 的 `sessionLoaded` 可能为 false，只要 reset 2xx 被接受即可。
      stats.egressResets += 1
      log(`egress 账本 reset 已被接受：${id} @ ${port}`)
      return true
    }
    log(`egress 账本清不掉：${id} @ ${port}（三种 id 写法都没被接受）`)
    return false
  }

  /**
   * Probe retired ports out of band and re-admit the ones that answer.
   *
   * Retired ports deliberately stay out of the ownership scan: including them would
   * keep `ownerComplete` false forever, and a permanently dead lane would then
   * silently turn the whole pool into one instance.
   *
   * @returns {Promise<void>} Resolves when the due probes finish.
   */
  const probeRetired = async () => {
    const now = Date.now()
    for (const [port, lastAt] of [...retired]) {
      if (now - lastAt < RETIRED_PROBE_MS) continue
      retired.set(port, now)
      try {
        const res = await readJson(port, INDEX_PATH, INDEX_TIMEOUT_MS)
        if (res.status < 200 || res.status >= 300) continue
        retired.delete(port)
        unreadable.delete(port)
        seenLanes.add(port)
        log(`归属扫描：lane ${port} 又能读到索引了，重新纳入扫描目标`)
      } catch {
        /* 仍然读不到，继续退役 */
      }
    }
  }

  /**
   * Read the shared session index once from the default instance.
   *
   * Every lane opens the same `index.db`, so all of them return the same rows.
   * Scanning each lane and interpreting the copies as ownership claims would mark
   * every conversation as split across every instance. One read answers both
   * "does this conversation already exist" and "what is its title".
   *
   * @returns {Promise<boolean>} True when the shared index was readable.
   */
  const refreshSharedOwners = async () => {
    const startedAt = Date.now()
    try {
      const res = await readJson(homePort, INDEX_PATH, INDEX_TIMEOUT_MS)
      if (res.status < 200 || res.status >= 300) {
        ownerOk = false
        ownerComplete = false
        scanPorts = new Map([[homePort, { ok: false, ms: Date.now() - startedAt }]])
        return false
      }
      const parsed = JSON.parse(res.body.toString('utf8'))
      const sessions = Array.isArray(parsed?.sessions) ? parsed.sessions : []
      /** @type {Map<string, {port: number, requests: number}>} */
      const next = new Map()
      /** @type {Map<string, string>} */
      const nextTitles = new Map()
      for (const session of sessions) {
        const id = cleanId(session?.id)
        if (id === '') continue
        const key = bareId(id)
        const title = typeof session?.title === 'string' ? session.title.trim() : ''
        if (title !== '') {
          nextTitles.set(id, title)
          if (key !== id) nextTitles.set(key, title)
        }
        const requests = Number.isFinite(Number(session?.requests)) ? Number(session.requests) : 0
        // 归属表按裸 id 记并把所有已有会话指向默认实例：共享库里没有"哪台持有"
        // 这个问题；粘性已钉在 lane 的会话优先走粘性，其余已有会话留在默认实例。
        const current = next.get(key)
        if (current === undefined || requests > current.requests) next.set(key, { port: homePort, requests })
      }
      ownerMap = next
      titleMap = nextTitles
      scanPorts = new Map([[homePort, { ok: true, ms: Date.now() - startedAt }]])
      ownerAt = Date.now()
      ownerOk = true
      ownerComplete = true
      return true
    } catch {
      ownerOk = false
      ownerComplete = false
      scanPorts = new Map([[homePort, { ok: false, ms: Date.now() - startedAt }]])
      return false
    }
  }

  /**
   * Read every instance's session index (multi-DB mode). Each lane owns a
   * separate `BILI_SESSIONS_DIR`, so the owner scan can attribute a conversation
   * to the lane that actually holds its rows.
   *
   * @returns {Promise<boolean>} True when at least one index was readable;
   *   `ownerComplete` says whether all of them were.
   */
  const refreshIsolatedOwners = async () => {
    const targets = [homePort, ...[...seenLanes].filter((port) => port !== homePort)]
    const rows = await Promise.all(targets.map(async (target) => {
      const startedAt = Date.now()
      try {
        const res = await readJson(target, INDEX_PATH, INDEX_TIMEOUT_MS)
        if (res.status < 200 || res.status >= 300) {
          return { target, ok: false, sessions: [], ms: Date.now() - startedAt }
        }
        const parsed = JSON.parse(res.body.toString('utf8'))
        return {
          target,
          ok: true,
          sessions: Array.isArray(parsed?.sessions) ? parsed.sessions : [],
          ms: Date.now() - startedAt,
        }
      } catch {
        return { target, ok: false, sessions: [], ms: Date.now() - startedAt }
      }
    }))
    const readable = rows.filter((row) => row.ok)
    if (readable.length === 0) {
      ownerOk = false
      ownerComplete = false
      scanPorts = new Map(rows.map((row) => [row.target, { ok: false, ms: row.ms }]))
      return false
    }
    /** @type {Map<string, {port: number, requests: number}>} */
    const next = new Map()
    /** @type {Map<string, string>} */
    const nextTitles = new Map()
    /** Every instance that reports a conversation, keyed by the bare id. */
    const copies = new Map()
    for (const row of readable) {
      for (const session of row.sessions) {
        const id = cleanId(session?.id)
        if (id === '') continue
        const key = bareId(id)
        const title = typeof session?.title === 'string' ? session.title.trim() : ''
        if (title !== '') {
          nextTitles.set(id, title)
          if (key !== id) nextTitles.set(key, title)
        }
        const requests = Number.isFinite(Number(session?.requests)) ? Number(session.requests) : 0
        // 归属表按裸 id 记：同一个会话在索引里可能写成 `session-<uuid>`，而请求
        // 带的是裸 uuid。只按索引那一种写法记，另一半流量就会把它当成新会话。
        const current = next.get(key)
        if (current === undefined || requests > current.requests) next.set(key, { port: row.target, requests })
        const perPort = copies.get(key) ?? new Map()
        perPort.set(row.target, Math.max(perPort.get(row.target) ?? 0, requests))
        copies.set(key, perPort)
      }
    }
    // 分裂会话：两台各持一部分历史，任何一台都拼不回字节一致的回合。挑一台当唯一归属
    // （优先粘性里已经在喂的那台，否则请求数最多），并把两种 id 写法都钉到它上面，
    // 否则请求带哪种写法就会喂到哪台，两份状态继续互相覆盖。副本一律不动，只认归属。
    /** @type {Map<string, Array<{port: number, requests: number}>>} */
    const nextSplits = new Map()
    for (const [key, perPort] of copies) {
      if (perPort.size < 2) continue
      const list = [...perPort.entries()].map(([port, requests]) => ({ port, requests }))
      const stuck = stickyPort(key)
      const pinned = stuck !== undefined && list.some((copy) => copy.port === stuck) ? stuck : undefined
      const owner = pinned ?? list.reduce((best, copy) => (copy.requests > best.requests ? copy : best), list[0]).port
      const requests = Math.max(...list.map((copy) => copy.requests))
      next.set(key, { port: owner, requests })
      nextSplits.set(key, list)
      if (reportedSplits.has(key)) continue
      reportedSplits.add(key)
      stats.splits += 1
      log(`会话分裂：${key} 同时存在于 ${list.map((copy) => `${copy.port}(${copy.requests})`).join('、')}；只喂 ${owner}，其余副本保留但不再接收新回合`)
    }
    splitMap = nextSplits
    // 永久读不到、且已经不在发布列表里的 lane 移出扫描目标：留着它会让「读不全」永远成立，
    // 新会话就再也分不到 lane 了。仍在发布列表里的不归这里管——健康探测摘掉它之后才轮到退役。
    for (const row of rows) {
      if (row.ok) {
        unreadable.delete(row.target)
        continue
      }
      if (row.target === homePort || lanes.includes(row.target)) continue
      const streak = (unreadable.get(row.target) ?? 0) + 1
      if (streak < RETIRE_AFTER) {
        unreadable.set(row.target, streak)
        continue
      }
      seenLanes.delete(row.target)
      unreadable.delete(row.target)
      retired.set(row.target, Date.now())
      log(`归属扫描：lane ${row.target} 连续 ${RETIRE_AFTER} 次读不到索引且已不在发布列表里，移出扫描目标（每 ${Math.round(RETIRED_PROBE_MS / 1000)} 秒试探一次，回来就重新纳入）`)
    }
    ownerMap = next
    titleMap = nextTitles
    scanPorts = new Map(rows.map((row) => [row.target, { ok: row.ok, ms: row.ms }]))
    ownerAt = Date.now()
    ownerOk = true
    ownerComplete = rows.every((row) => row.ok || retired.has(row.target))
    void probeRetired()
    return true
  }

  /**
   * Refresh the owner map using the configured store topology.
   * @returns {Promise<boolean>} Whether the read produced a usable map.
   */
  const refreshOwners = () => {
    if (ownerInFlight !== null) return ownerInFlight
    ownerInFlight = (async () => {
      try {
        return sharedStore ? await refreshSharedOwners() : await refreshIsolatedOwners()
      } finally {
        ownerInFlight = null
      }
    })()
    return ownerInFlight
  }

  /**
   * Look up whether a conversation already exists in the shared store. The
   * returned port is always the default instance (sticky routing overrides it for
   * conversations already pinned to a lane).
   * @param {string} id Conversation id.
   * @returns {Promise<{ok: boolean, complete: boolean, port: number|undefined}>} Lookup result.
   */
  const ownerAnywhere = async (id) => {
    // `indexTtlMs: 0` means "never trust a cached scan" — a plain `<= ttl` would still
    // accept a scan taken in the same millisecond.
    if (!(ownerOk && indexTtlMs > 0 && Date.now() - ownerAt <= indexTtlMs)) await refreshOwners()
    return { ok: ownerOk, complete: ownerComplete, port: ownerMap.get(bareId(id))?.port }
  }

  // ── request helpers ────────────────────────────────────────────────────────
  /**
   * Conversation id from headers and query string.
   * @param {import('node:http').IncomingMessage} req Request.
   * @param {URLSearchParams} query Parsed query.
   * @returns {string} Conversation id or ''.
   */
  const idOf = (req, query) => {
    for (const name of CONVERSATION_HEADERS) {
      const value = cleanId(req.headers[name])
      if (value !== '') return value
    }
    for (const name of ID_KEYS) {
      const value = cleanId(query.get(name))
      if (value !== '') return value
    }
    return ''
  }

  /**
   * Conversation id inside a small JSON control body.
   * @param {Buffer} body Buffered body.
   * @returns {string} Conversation id or ''.
   */
  const idOfBody = (body) => {
    try {
      const parsed = JSON.parse(body.toString('utf8'))
      for (const name of ID_KEYS) {
        const value = cleanId(parsed?.[name])
        if (value !== '') return value
      }
    } catch {
      /* 不是 JSON 就当它没带会话身份 */
    }
    return ''
  }

  /**
   * Buffer a bounded body.
   * @param {import('node:http').IncomingMessage} req Request.
   * @param {number} limit Hard byte ceiling.
   * @returns {Promise<Buffer>} Body bytes.
   */
  const readBody = (req, limit) => new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body over peek limit'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })

  /**
   * Read at most `limit` bytes and leave the rest of the request unread.
   *
   * The request is paused before the listeners come off, so nothing is lost
   * between this call and the `pipe()` that forwards the remainder.
   *
   * @param {import('node:http').IncomingMessage} req Request.
   * @param {number} limit Byte ceiling for the prefix.
   * @returns {Promise<{prefix: Buffer, ended: boolean}>} Prefix and whether the body ended inside it.
   */
  const readPrefix = (req, limit) => new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    /** @param {boolean} ended Whether the request ended within the prefix. */
    const finish = (ended) => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      if (!ended) req.pause()
      resolve({ prefix: Buffer.concat(chunks), ended })
    }
    const onData = (chunk) => {
      chunks.push(chunk)
      size += chunk.length
      if (size >= limit) finish(false)
    }
    const onEnd = () => finish(true)
    const onError = (error) => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      reject(error)
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })

  /**
   * Pull the parent and child ids out of a fork body prefix.
   *
   * The payload is JSON whose first fields are the two ids, so a prefix scan is
   * enough; a full parse would mean buffering the parent's whole message list.
   *
   * @param {Buffer} prefix Leading bytes of the fork body.
   * @returns {{parent: string, child: string}} Ids, empty when absent.
   */
  const forkIdsOf = (prefix) => {
    const text = prefix.toString('utf8')
    /** @param {string} key Field name. @returns {string} Id or ''. */
    const pick = (key) => {
      const match = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]{1,512})"`).exec(text)
      return match === null ? '' : cleanId(match[1])
    }
    return { parent: pick(FORK_ID_KEYS[0]), child: pick(FORK_ID_KEYS[1]) }
  }

  /**
   * Read a bounded prefix of an upstream answer without losing the rest.
   *
   * @param {import('node:http').IncomingMessage} upRes Upstream answer.
   * @param {number} limit Bytes to keep before giving up on classifying it.
   * @returns {Promise<{body: Buffer, overflow: boolean}>} Buffered prefix; on
   *   overflow the prefix is pushed back so the caller can still stream the whole
   *   answer.
   */
  const peekUpstream = (upRes, limit) => new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    let settled = false
    /** @param {boolean} overflow Whether the limit was hit. */
    const finish = (overflow) => {
      if (settled) return
      settled = true
      upRes.off('data', onData)
      upRes.off('end', onEnd)
      upRes.off('error', onError)
      resolve({ body: Buffer.concat(chunks), overflow })
    }
    const onData = (chunk) => {
      size += chunk.length
      if (size > limit) {
        // 超限就不当身份故障处理：先停流，再把已读的部分塞回去，调用方照常整段转发。
        upRes.pause()
        try {
          upRes.unshift(Buffer.concat(chunks))
        } catch {
          /* 塞不回去就只丢这一段前缀，响应头仍然如实回传 */
        }
        finish(true)
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => finish(false)
    const onError = () => finish(false)
    upRes.on('data', onData)
    upRes.on('end', onEnd)
    upRes.on('error', onError)
  })

  /**
   * Send one request upstream and stream the answer back.
   *
   * Rejects only when nothing was sent (the connection never came up), which is
   * the single case where retrying elsewhere is safe. The one exception is bili's
   * `egress_identity` 400: it refuses the turn before forwarding it upstream, so
   * nothing was generated and the exact bytes can be replayed once after the
   * ledger is cleared.
   *
   * @param {import('node:http').IncomingMessage} req Incoming request.
   * @param {import('node:http').ServerResponse} res Outgoing response.
   * @param {number} target Upstream port.
   * @param {Buffer|null} body Buffered body, or null to stream the request.
   * @param {Buffer|null} [prefix] Bytes already read off the request; written first,
   *   then the unread remainder is piped. The client's own content-length stays
   *   correct because every byte is still forwarded exactly once.
   * @param {object} [options] Replay support.
   * @param {string} [options.sessionId] Conversation id, used to clear its egress ledger.
   * @param {boolean} [options.capture] Keep a copy of the streamed body so a ledger
   *   fault can be replayed. Never buffers more than `RETRY_CAPTURE_BYTES`.
   * @param {boolean} [options.retried] True on the replay itself, so it never replays twice.
   * @returns {Promise<void>} Resolves once the exchange is under way.
   */
  const forwardOnce = async (req, res, target, body, prefix = null, options = {}) => {
    const headers = { ...req.headers }
    for (const name of HOP_HEADERS) delete headers[name]
    headers.host = `${LOOPBACK}:${target}`
    if (body !== null) headers['content-length'] = String(body.length)

    /** Set when this attempt is replaced by a replay, so its late events stop acting. */
    let superseded = false
    /**
     * Copy of the streamed body, kept only when a replay is allowed.
     * @type {{chunks: Buffer[], size: number, overflow: boolean, ended: boolean}|null}
     */
    let capture = null

    /**
     * Relay one upstream answer, or clear the ledger and replay the turn when bili
     * rejected it for an egress identity collision.
     * @param {import('node:http').IncomingMessage} upRes Upstream answer.
     * @returns {Promise<void>} Resolves once the answer is relayed or replayed.
     */
    const relay = async (upRes) => {
      const status = upRes.statusCode ?? 502
      const outHeaders = { ...upRes.headers }
      for (const name of HOP_HEADERS) delete outHeaders[name]
      // writeHead(code, undefined, headers) 会把 headers 当成 statusMessage 丢掉，必须分两种写法。
      const writeHead = () => {
        if (typeof upRes.statusMessage === 'string' && upRes.statusMessage !== '') {
          res.writeHead(status, upRes.statusMessage, outHeaders)
        } else {
          res.writeHead(status, outHeaders)
        }
        if (typeof res.flushHeaders === 'function') res.flushHeaders()
      }
      if (status !== 400 || options.sessionId === undefined) {
        writeHead()
        upRes.pipe(res)
        upRes.on('error', () => res.destroy())
        return
      }
      const peeked = await peekUpstream(upRes, FAULT_PEEK_BYTES)
      if (!peeked.overflow && peeked.body.toString('utf8').includes('egress_identity')) {
        const cleared = await resetEgress(target, options.sessionId)
        if (cleared && options.retried !== true && capture !== null && capture.ended && !capture.overflow) {
          superseded = true
          stats.egressRetries += 1
          log(`egress 身份冲突：${options.sessionId} @ ${target} 账本已清，原样字节重放一次`)
          forwardOnce(req, res, target, Buffer.concat(capture.chunks), null, { ...options, retried: true, capture: false })
            .catch((error) => {
              stats.errors += 1
              stats.lastError = String(error?.message ?? error)
              res.destroy()
            })
          return
        }
      }
      writeHead()
      if (peeked.overflow) {
        res.write(peeked.body)
        upRes.pipe(res)
        upRes.on('error', () => res.destroy())
      } else {
        res.end(peeked.body)
      }
    }

    const upstream = httpRequest(
      { host: LOOPBACK, port: target, method: req.method, path: req.url, headers },
      (upRes) => {
        void relay(upRes).catch((error) => {
          stats.errors += 1
          stats.lastError = String(error?.message ?? error)
          res.destroy()
        })
      },
    )

    await new Promise((resolve, reject) => {
      /** @param {Error} error Connection failure. */
      const onError = (error) => {
        cleanup()
        // 这次尝试已经作废（调用方会重试或改道）：留一个空监听，免得之后的 error 事件没人接。
        upstream.on('error', () => {})
        reject(error)
      }
      /** @param {import('node:net').Socket} socket Upstream socket. */
      const onSocket = (socket) => {
        if (socket.connecting) socket.once('connect', () => { cleanup(); resolve() })
        else { cleanup(); resolve() }
      }
      const cleanup = () => {
        upstream.off('error', onError)
        upstream.off('socket', onSocket)
      }
      upstream.once('error', onError)
      upstream.once('socket', onSocket)
    })

    // 连接已建立：此后任何失败都只能如实结束，重放会重复一次生成。
    upstream.on('error', (error) => {
      if (superseded) return
      stats.errors += 1
      stats.lastError = String(error?.message ?? error)
      res.destroy()
    })
    res.on('close', () => {
      if (!superseded && !res.writableEnded) upstream.destroy()
    })
    if (options.retried !== true) noteServed(target)
    if (body !== null) upstream.end(body)
    else if (prefix !== null) {
      upstream.write(prefix)
      req.pipe(upstream)
    } else {
      // 连接已建立才开始留副本：连接建不起来时 req 一个字节都没被读，回落默认实例仍能照常流式转发。
      if (options.capture === true) {
        capture = { chunks: [], size: 0, overflow: false, ended: false }
        req.on('data', (chunk) => {
          if (capture === null || capture.overflow) return
          capture.size += chunk.length
          if (capture.size > retryCaptureBytes) {
            capture.overflow = true
            capture.chunks = []
            return
          }
          capture.chunks.push(chunk)
        })
        req.on('end', () => {
          if (capture !== null) capture.ended = true
        })
      }
      req.pipe(upstream)
    }
  }

  /**
   * Forward, with an explicit policy for "the lane never accepted the connection".
   *
   * The policy is the whole point of this function. A lane refusing the
   * connection is the one moment where it is tempting to just send the request
   * somewhere else — but the shared `index.db` does NOT make that safe while the
   * pinned owner may still be alive: two instances serving the same session
   * concurrently compete over its rows (#3923, split-brain). Conversation data
   * stays intact in the shared store either way; what has to be protected is the
   * single live writer and its in-memory fold state / prefix cache.
   *
   * So:
   * - `fail` — the conversation is pinned to that instance. Retry the owner, then
   *   answer 503 and tell the pool to repair it. Never touch another instance,
   *   never rewrite the pin; the history remains safe in the shared index.
   * - `repin` — a conversation that was *just* assigned to a lane and has no
   *   state anywhere yet. The default instance is a safe home for it, and it is
   *   re-pinned there so it cannot flip back later and end up on two instances.
   * - `home` — traffic that never had an owner (control plane, unknown paths).
   *
   * @param {import('node:http').IncomingMessage} req Incoming request.
   * @param {import('node:http').ServerResponse} res Outgoing response.
   * @param {number} target Upstream port.
   * @param {Buffer|null} body Buffered body, or null to stream.
   * @param {Buffer|null} [prefix] Bytes already read off the request.
   * @param {object} [options] Replay support, passed through to `forwardOnce`.
   * @param {'fail'|'repin'|'home'} [options.refusal] What to do when the lane refuses.
   * @param {string} [options.id] Conversation id, needed by the `repin` policy.
   * @returns {Promise<void>} Resolves once the exchange is under way (or was answered).
   */
  const forward = async (req, res, target, body, prefix = null, options = {}) => {
    const refusal = options.refusal ?? 'home'
    const attempts = refusal === 'fail' ? OWNER_RETRY_ATTEMPTS : 1
    /** @type {unknown} */
    let lastError = null
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await forwardOnce(req, res, target, body, prefix, options)
        return
      } catch (error) {
        if (target === homePort) throw error
        lastError = error
        if (attempt < attempts) await sleep(OWNER_RETRY_DELAY_MS)
      }
    }
    const detail = String(lastError?.message ?? lastError)
    if (refusal === 'fail') {
      stats.ownerDown += 1
      log(`归属实例 ${target} 拒连（${detail}）：绝不改发默认实例（避免与原实例并发写同一会话，触发 bili split-brain）；会话数据仍在共享库中；已通知池立刻修复`)
      if (ownerDownHandler !== null) {
        try {
          ownerDownHandler(target)
        } catch {
          /* 通知失败不影响这一条如实失败 */
        }
      }
      if (!res.headersSent) {
        res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' })
        res.end(JSON.stringify({
          error: 'bili router: no instance answered',
          detail: `owner instance ${target} refused the connection: ${detail}`,
          port: target,
        }))
      }
      // 客户端可能还在发 body：排空它，连接才能干净收掉。
      req.resume()
      return
    }
    stats.fallbackHome += 1
    if (refusal === 'repin' && typeof options.id === 'string' && options.id !== '') {
      adopt(options.id, homePort)
      log(`lane ${target} 拒连（${detail}），这条还没有状态的新会话改由默认实例接手，并改钉在默认实例`)
    } else {
      log(`lane ${target} 拒连（${detail}），这一条改回默认实例`)
    }
    await forwardOnce(req, res, homePort, body, prefix, options)
  }

  /**
   * Register the plugin with the home instance and every lane; answer with home's reply.
   * @param {import('node:http').IncomingMessage} req Incoming request.
   * @param {import('node:http').ServerResponse} res Outgoing response.
   * @param {Buffer} body Buffered registration body.
   * @returns {Promise<void>} Resolves once the answer is written.
   */
  const fanoutRegister = async (req, res, body) => {
    const targets = [homePort, ...lanes.filter((lane) => lane !== homePort)]
    stats.fanout += 1
    const answers = await Promise.all(targets.map(async (target) => {
      try {
        return await new Promise((resolve, reject) => {
          const headers = { ...req.headers, host: `${LOOPBACK}:${target}`, 'content-length': String(body.length) }
          for (const name of HOP_HEADERS) delete headers[name]
          const upstream = httpRequest({ host: LOOPBACK, port: target, method: req.method, path: req.url, headers }, (upRes) => {
            /** @type {Buffer[]} */
            const chunks = []
            upRes.on('data', (chunk) => chunks.push(chunk))
            upRes.on('end', () => resolve({ status: upRes.statusCode ?? 502, headers: upRes.headers, body: Buffer.concat(chunks) }))
            upRes.on('error', reject)
          })
          upstream.setTimeout(5_000, () => upstream.destroy(new Error('register timeout')))
          upstream.on('error', reject)
          upstream.end(body)
        })
      } catch (error) {
        return { status: 0, headers: {}, body: Buffer.alloc(0), error: String(error?.message ?? error) }
      }
    }))
    const home = answers[0]
    if (home.status === 0) throw new Error(`home register failed: ${home.error}`)
    for (let index = 1; index < answers.length; index += 1) {
      if (answers[index].status === 0) log(`lane ${targets[index]} 注册失败：${answers[index].error}`)
    }
    const outHeaders = { ...home.headers }
    for (const name of HOP_HEADERS) delete outHeaders[name]
    res.writeHead(home.status, outHeaders)
    res.end(home.body)
  }

  /**
   * Route one request.
   * @param {import('node:http').IncomingMessage} req Incoming request.
   * @param {import('node:http').ServerResponse} res Outgoing response.
   * @returns {Promise<void>} Resolves once handled.
   */
  const handle = async (req, res) => {
    stats.requests += 1
    let parsed
    try {
      parsed = new URL(req.url ?? '/', `http://${LOOPBACK}`)
    } catch {
      parsed = new URL('/', `http://${LOOPBACK}`)
    }
    const pathname = parsed.pathname
    const control = isControlPath(pathname)
    const model = !control && isModelPath(pathname)
    const declared = Number(req.headers['content-length'])
    const hasDeclared = Number.isFinite(declared) && declared >= 0

    let id = idOf(req, parsed.searchParams)
    /** @type {Buffer|null} */
    let body = null
    /** @type {Buffer|null} */
    let prefix = null

    // fork 的 body 带着父会话的消息前缀，可能有几十 MiB：只读前面一小段拿两个 id，
    // 剩下的原样流式转发，绝不整包缓冲。
    if (control && pathname === FORK_PATH && (req.method === 'POST' || req.method === 'PUT')) {
      const read = await readPrefix(req, FORK_PEEK_BYTES)
      if (read.ended) {
        body = read.prefix
      } else {
        prefix = read.prefix
      }
      const fork = forkIdsOf(read.prefix)
      // 采纳做在哪台，子会话的状态就在哪台；子的模型请求与工具调用必须跟着去同一台，
      // 否则父的折叠成果白继承（代理侧会退化成 "fork parent not found … starting fresh"）。
      const parentOwner = fork.parent === '' ? undefined : stickyPort(fork.parent) ?? (await ownerAnywhere(fork.parent)).port
      const target = parentOwner === undefined ? homePort : parentOwner
      if (fork.child !== '') adopt(fork.child, target)
      let served = target
      try {
        await forwardOnce(req, res, target, body, prefix)
      } catch (error) {
        if (target === homePort) throw error
        stats.fallbackHome += 1
        log(`fork 目标 ${target} 拒连（${String(error?.message ?? error)}），改回默认实例并把子会话改钉在默认实例`)
        if (fork.child !== '') adopt(fork.child, homePort)
        served = homePort
        await forwardOnce(req, res, homePort, body, prefix)
      }
      if (served === homePort) stats.forkHome += 1
      else stats.forkRouted += 1
      return
    }

    const peekable = control && (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')
      && hasDeclared && declared > 0 && declared <= MAX_PEEK_BYTES
    if (peekable) {
      try {
        body = await readBody(req, declared)
      } catch (error) {
        stats.errors += 1
        stats.lastError = String(error?.message ?? error)
        res.writeHead(413, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'control body too large for this router' }))
        return
      }
      if (id === '') id = idOfBody(body)
    }

    if (control) {
      if (pathname === REGISTER_PATH && body !== null) {
        await fanoutRegister(req, res, body)
        return
      }
      if (id === '') {
        stats.controlHome += 1
        await forward(req, res, homePort, body)
        return
      }
      // 控制面跟着会话走：已经知道归属就去那台，哪怕它此刻没通过健康探测——
      // 忙和死是两件事，把工具调用挪走只会让代理报 "unknown plugin conversation"。
      let owner = stickyPort(id)
      if (owner === undefined) {
        const scan = await ownerAnywhere(id)
        if (scan.port !== undefined) {
          owner = scan.port
          adopt(id, owner)
          stats.adoptedOwner += 1
        }
      }
      if (owner === undefined || owner === homePort) {
        stats.controlHome += 1
        await forward(req, res, homePort, body)
        return
      }
      // 那台没通过健康探测也先试它；连接建不起来时**如实失败**（`refusal: 'fail'`），
      // 绝不改发默认实例——原实例可能仍活着，两个写者会争同一会话。
      if (usable(owner)) stats.controlLane += 1
      else {
        stats.degradedHome += 1
        stats.ownerTried += 1
      }
      await forward(req, res, owner, body, null, { refusal: 'fail', id })
      return
    }

    if (!model) {
      stats.unmatched += 1
      await forward(req, res, homePort, body)
      return
    }

    if (id === '') {
      stats.modelHome += 1
      await forward(req, res, homePort, body)
      return
    }

    // 模型请求带会话 id：命中 egress 身份冲突时先清账本，再决定能不能原样重放。
    // 留副本只在声明体积放得下时开，超限的会话仍然能清账本，只是由客户端自己重试。
    const replay = { sessionId: id, capture: hasDeclared && declared <= retryCaptureBytes }

    const known = stickyPort(id)
    if (known !== undefined) {
      if (known === homePort) {
        stats.modelHome += 1
        stats.keptIndexed += 1
        await forward(req, res, homePort, body, null, replay)
        return
      }
      if (usable(known)) {
        stats.modelRouted += 1
        await forward(req, res, known, body, null, { ...replay, refusal: 'fail' })
        return
      }
      // 归属没变，只是那台此刻没应答：仍然先试它，连接建不起来就**如实失败**，
      // 并且**绝不改写粘性**。会话数据在共享库里不会丢，但改发默认实例可能让
      // 原实例与默认实例并发写同一会话；先由池把原实例修回来。
      stats.degradedHome += 1
      stats.ownerTried += 1
      await forward(req, res, known, body, null, { ...replay, refusal: 'fail' })
      return
    }

    const scan = await ownerAnywhere(id)
    if (scan.port !== undefined) {
      // 索引里已经有这条会话（粘性表丢了、或是路由重启后第一次见它）：认领，别新分配。
      adopt(id, scan.port)
      stats.adoptedOwner += 1
      if (scan.port === homePort) {
        stats.modelHome += 1
        stats.keptIndexed += 1
        await forward(req, res, homePort, body, null, replay)
        return
      }
      if (!usable(scan.port)) {
        stats.degradedHome += 1
        stats.ownerTried += 1
        await forward(req, res, scan.port, body, null, { ...replay, refusal: 'fail' })
        return
      }
      stats.modelRouted += 1
      await forward(req, res, scan.port, body, null, { ...replay, refusal: 'fail' })
      return
    }

    // 共享索引读不到时无法判断它是不是老会话，不给新会话分配 lane，留在默认实例。
    if (!scan.ok || !scan.complete || lanes.length === 0) {
      stats.modelHome += 1
      stats.keptNoIndex += 1
      await forward(req, res, homePort, body, null, replay)
      return
    }
    if (!hasDeclared) {
      stats.modelHome += 1
      stats.keptUnknownSize += 1
      await forward(req, res, homePort, body, null, replay)
      return
    }
    if (declared > homeMaxBytes) {
      stats.modelHome += 1
      stats.keptBig += 1
      await forward(req, res, homePort, body, null, replay)
      return
    }

    stats.modelRouted += 1
    const target = assign(id)
    // 新会话在哪儿都没有状态：分到的 lane 拒连时改由默认实例接手，并把它改钉在默认实例，
    // 免得它下一轮又被分回那台不可用的 lane。
    await forward(req, res, target, body, null, { ...replay, refusal: 'repin', id })
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      stats.errors += 1
      stats.lastError = String(error?.message ?? error)
      if (res.headersSent) {
        res.destroy()
        return
      }
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'bili router: no instance answered', detail: stats.lastError }))
    })
  })

  // 升级类请求（WebSocket / CONNECT）没有可用的会话身份，也不能被 HTTP 转发拆开：
  // 原样把字节接到默认实例上，保证这类通道仍然可用。
  /**
   * Pipe a raw upgrade exchange to bili's own instance.
   * @param {import('node:http').IncomingMessage} req Upgrade request.
   * @param {import('node:net').Socket} socket Client socket.
   * @param {Buffer} head Bytes already read past the headers.
   * @returns {void}
   */
  const pipeRaw = (req, socket, head) => {
    const upstream = connect(homePort, LOOPBACK, () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        lines.push(`${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}`)
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head !== undefined && head.length > 0) upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
    stats.unmatched += 1
  }
  server.on('upgrade', pipeRaw)
  server.on('connect', pipeRaw)
  // 模型流可以持续几分钟：不要让 Node 的默认请求超时掐掉它。
  server.requestTimeout = 0
  server.headersTimeout = 0
  server.keepAliveTimeout = 65_000
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('error', (error) => {
    listening = false
    log(`监听 ${LOOPBACK}:${port} 失败：${String(error?.message ?? error)}`)
    onBindError(error instanceof Error ? error : new Error(String(error)))
  })
  server.on('listening', () => {
    listening = true
    const address = server.address()
    if (address !== null && typeof address === 'object' && typeof address.port === 'number') boundPort = address.port
    log(`已在 ${LOOPBACK}:${boundPort} 接管 bili 的附着入口（默认实例 ${homePort}）`)
  })
  server.listen(port, LOOPBACK)

  return {
    /** Port actually bound; equals the requested port unless 0 was requested. */
    get port() { return boundPort },
    get listening() { return listening },
    /**
     * Publish the healthy lane ports. Called by the pool once instances answer.
     *
     * Publishing fewer lanes never drops a conversation's assignment: it only
     * decides which instances may take traffic right now.
     *
     * @param {number[]} ports Healthy lane ports.
     * @param {Record<number, number>} [weights] Per-lane stored bytes (multi-DB
     *   mode only); ignored when all lanes share one `index.db`.
     * @returns {void}
     */
    setLanes(ports, weights) {
      lanes = ports.filter((value) => Number.isInteger(value) && value > 0)
      for (const value of lanes) seenLanes.add(value)
      if (sharedStore || weights === undefined) return
      const next = new Map()
      for (const value of lanes) {
        const weight = weights[value] ?? weights[String(value)]
        if (typeof weight === 'number' && Number.isFinite(weight) && weight >= 0) next.set(value, weight)
      }
      laneWeights = next
    },
    /**
     * Register the callback fired when a pinned conversation's instance refused
     * the connection. The pool uses it to repair that lane immediately instead of
     * waiting for the next health tick.
     * @param {((port: number) => void)|null} handler Handler, or null to clear.
     * @returns {void}
     */
    setOwnerDownHandler(handler) {
      ownerDownHandler = typeof handler === 'function' ? handler : null
    },
    /**
     * Shared-index read result, refreshed when older than the index TTL. With one
     * `index.db` only the default instance is queried.
     *
     * @returns {Promise<{at: number, ports: Record<string, {ok: boolean, ms: number}>}>} Scan result.
     */
    scanNow: async () => {
      if (!(ownerOk && indexTtlMs > 0 && Date.now() - ownerAt <= indexTtlMs)) await refreshOwners()
      /** @type {Record<string, {ok: boolean, ms: number}>} */
      const ports = {}
      for (const [port, result] of scanPorts) ports[String(port)] = { ok: result.ok, ms: result.ms }
      return { at: ownerAt, ports }
    },
    /** @returns {object} Live router status. */
    status: () => {
      // 会话名来自共享索引，而索引平时只在有请求判会话是否存在时才读。设置页只读状态、不发流量，
      // 所以这里在索引过期时后台补一次，下一次轮询就能显示名字；不阻塞本次返回。
      if (refreshOnStatus && indexTtlMs > 0 && !(ownerOk && Date.now() - ownerAt <= statusRefreshMs)) {
        void refreshOwners()
      }
      return {
        listening,
        port: boundPort,
        homePort,
        homeMaxBytes,
        lanes: [...lanes],
        requests: stats.requests,
        modelRouted: stats.modelRouted,
        modelHome: stats.modelHome,
        keptIndexed: stats.keptIndexed,
        keptBig: stats.keptBig,
        keptUnknownSize: stats.keptUnknownSize,
        keptNoIndex: stats.keptNoIndex,
        degradedHome: stats.degradedHome,
        adoptedOwner: stats.adoptedOwner,
        forkRouted: stats.forkRouted,
        forkHome: stats.forkHome,
        controlLane: stats.controlLane,
        controlHome: stats.controlHome,
        fanout: stats.fanout,
        fallbackHome: stats.fallbackHome,
        ownerTried: stats.ownerTried,
        ownerDown: stats.ownerDown,
        egressResets: stats.egressResets,
        egressRetries: stats.egressRetries,
        egressResetSkipped: stats.egressResetSkipped,
        splits: stats.splits,
        unmatched: stats.unmatched,
        errors: stats.errors,
        lastError: stats.lastError,
        sharedStore,
        byPort: { ...stats.byPort },
        sticky: sticky.size,
        scan: {
          at: ownerAt,
          ports: Object.fromEntries([...scanPorts].map(([port, result]) => [String(port), { ok: result.ok, ms: result.ms }])),
        },
        stickyMap: [...sticky.entries()].slice(0, 50).map(([id, lane]) => ({
          id,
          port: lane,
          title: titleMap.get(id) ?? titleMap.get(bareId(id)) ?? '',
        })),
        indexOk: ownerOk,
        indexComplete: ownerComplete,
        indexedSessions: ownerMap.size,
        // Shared store: every instance reads the same rows, so cross-instance
        // "copies" cannot be attributed to one lane. Kept empty for API stability.
        splitSessions: sharedStore
          ? []
          : [...splitMap.entries()].slice(0, 50).map(([id, copies]) => ({
            id,
            title: titleMap.get(id) ?? titleMap.get(`session-${id}`) ?? '',
            copies: copies.map((copy) => ({ port: copy.port, requests: copy.requests })),
          })),
        retiredLanes: sharedStore ? [] : [...retired.keys()],
        startedAt: stats.startedAt,
      }
    },
    /** @returns {void} */
    stop() {
      if (stopped) return
      stopped = true
      listening = false
      if (saveTimer !== null) clearTimeout(saveTimer)
      try {
        server.close()
      } catch {
        /* 已经关了 */
      }
      for (const socket of sockets) socket.destroy()
      sockets.clear()
    },
  }
}
