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
 * - A first-sight model request only moves to a lane when bili's own session
 *   index does not list the conversation **and** the body is small enough that it
 *   cannot be carrying an existing history. Moving a large established session to
 *   an empty instance makes that instance re-fold the whole transcript, which on
 *   a real 4.2M-token session never converged.
 * - `/__bili/plugin/register` is fanned out to the home instance and every lane,
 *   so each instance knows the plugin; the home instance's answer is returned.
 * - A lane that refuses the connection before any byte is sent falls back home.
 *   Once bytes are in flight the request is never replayed: a model call is not
 *   idempotent.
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

/** bili's own session index — the only trustworthy answer to "where does this live". */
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
const INDEX_TIMEOUT_MS = 800
/** Consecutive unreadable scans after which an unpublished lane leaves the scan targets. */
const RETIRE_AFTER = 3
/** How often a retired lane is probed for coming back. */
const RETIRED_PROBE_MS = 30_000
const STICKY_MAX = 32768
const STICKY_PERSIST_MAX = 16384
const STICKY_SAVE_MS = 2_000

/** Hop-by-hop headers this proxy must not copy in either direction. */
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-connection',
])

const LOOPBACK = '127.0.0.1'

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
 * @param {string} [options.stateDir] Where the sticky map is persisted.
 * @param {number} [options.homeMaxBytes] Largest first-sight model body allowed onto a lane.
 * @param {number} [options.indexTtlMs] How long an ownership scan stays fresh.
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
  stateDir,
  homeMaxBytes = DEFAULT_HOME_MAX_BYTES,
  indexTtlMs = INDEX_TTL_MS,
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
    unmatched: 0,
    errors: 0,
    lastError: /** @type {string|null} */ (null),
    byPort: /** @type {Record<string, number>} */ ({}),
    startedAt: new Date().toISOString(),
  }
  /** @type {number[]} */
  let lanes = []
  /**
   * Bytes of stored state per lane port, published by the pool host.
   *
   * Empty until the host supplies it; assignment then falls back to hashing.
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
   * @param {string} id Conversation id.
   * @returns {number|undefined} Owner port (a lane, or bili's own instance).
   */
  const stickyPort = (id) => sticky.get(id)

  /**
   * Whether an instance may take traffic at this moment.
   * @param {number} port Instance port.
   * @returns {boolean} True for bili's own instance and for healthy lanes.
   */
  const usable = (port) => port === homePort || lanes.includes(port)

  /**
   * Assign a lane to a conversation this router has never seen.
   *
   * With per-lane weights published, the lightest lane wins: what has to stay
   * balanced is stored bytes, not conversation count — one long conversation can
   * outweigh twenty short ones, and a pure hash happily stacks the long ones on
   * one instance. Ties, and the no-weights case, fall back to a fixed slot count
   * rather than the live lane count, so publishing fewer lanes cannot reshuffle
   * which slot an id hashes to.
   *
   * @param {string} id Conversation id.
   * @returns {number} Chosen lane port.
   */
  const assign = (id) => {
    const slot = hashKey(id) % SLOT_COUNT
    let chosen = lanes[slot % lanes.length]
    if (laneWeights.size > 0) {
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

  // ── 归属扫描：这条会话的状态到底在哪台 ───────────────────────────────────────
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

  /** @type {Map<string, {port: number, requests: number}>} */
  let ownerMap = new Map()
  /** Conversation titles from the last scan, keyed by both id spellings. */
  let titleMap = new Map()
  /**
   * Per-port outcome of the last scan, so health checks can reuse it instead of
   * asking every instance for its session index a second time.
   * @type {Map<number, {ok: boolean, ms: number}>}
   */
  let scanPorts = new Map()
  let ownerAt = 0
  let ownerOk = false
  let ownerComplete = false
  /** @type {Promise<boolean>|null} */
  let ownerInFlight = null
  /** Every lane port ever published, so a momentarily unhealthy lane is still scanned. */
  const seenLanes = new Set()
  /** Consecutive scans that could not read a port's index. */
  const unreadable = new Map()
  /** Ports dropped from `seenLanes`; probed at most once per `RETIRED_PROBE_MS`. */
  const retired = new Map()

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
   * Read every instance's session index.
   *
   * @returns {Promise<boolean>} True when at least one index was readable; the
   *   `ownerComplete` flag says whether all of them were.
   */
  const refreshOwners = () => {
    if (ownerInFlight !== null) return ownerInFlight
    const targets = [homePort, ...[...seenLanes].filter((port) => port !== homePort)]
    ownerInFlight = (async () => {
      try {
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
        for (const row of readable) {
          for (const session of row.sessions) {
            const id = cleanId(session?.id)
            if (id === '') continue
            const title = typeof session?.title === 'string' ? session.title.trim() : ''
            if (title !== '') {
              nextTitles.set(id, title)
              const bare = bareId(id)
              if (bare !== id) nextTitles.set(bare, title)
            }
            const requests = Number.isFinite(Number(session?.requests)) ? Number(session.requests) : 0
            const current = next.get(id)
            // 已经分裂过的会话认请求数最多的那台：那台才是在跑的状态。
            if (current === undefined || requests > current.requests) next.set(id, { port: row.target, requests })
          }
        }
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
        // 判定「读全了没有」要看**退出扫描之后**还剩几台读不到：本次扫描里刚退役掉的那台
        // 已经不在目标集合里了，再把它算进"读不全"会让这一轮白白拒绝分流，而且下一轮才
        // 恢复正常——这台实例自己要等一个请求周期才能用上。
        ownerComplete = rows.every((row) => row.ok || retired.has(row.target))
        void probeRetired()
        return true
      } finally {
        ownerInFlight = null
      }
    })()
    return ownerInFlight
  }

  /**
   * Look up which instance already holds a conversation.
   * @param {string} id Conversation id.
   * @returns {Promise<{ok: boolean, complete: boolean, port: number|undefined}>} Lookup result.
   */
  const ownerAnywhere = async (id) => {
    // `indexTtlMs: 0` means "never trust a cached scan" — a plain `<= ttl` would still
    // accept a scan taken in the same millisecond.
    if (!(ownerOk && indexTtlMs > 0 && Date.now() - ownerAt <= indexTtlMs)) await refreshOwners()
    return { ok: ownerOk, complete: ownerComplete, port: ownerMap.get(id)?.port }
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
   * Send one request upstream and stream the answer back.
   *
   * Rejects only when nothing was sent (the connection never came up), which is
   * the single case where retrying elsewhere is safe.
   *
   * @param {import('node:http').IncomingMessage} req Incoming request.
   * @param {import('node:http').ServerResponse} res Outgoing response.
   * @param {number} target Upstream port.
   * @param {Buffer|null} body Buffered body, or null to stream the request.
   * @param {Buffer|null} [prefix] Bytes already read off the request; written first,
   *   then the unread remainder is piped. The client's own content-length stays
   *   correct because every byte is still forwarded exactly once.
   * @returns {Promise<void>} Resolves once the exchange is under way.
   */
  const forwardOnce = async (req, res, target, body, prefix = null) => {
    const headers = { ...req.headers }
    for (const name of HOP_HEADERS) delete headers[name]
    headers.host = `${LOOPBACK}:${target}`
    if (body !== null) headers['content-length'] = String(body.length)

    const upstream = httpRequest(
      { host: LOOPBACK, port: target, method: req.method, path: req.url, headers },
      (upRes) => {
        const outHeaders = { ...upRes.headers }
        for (const name of HOP_HEADERS) delete outHeaders[name]
        // writeHead(code, undefined, headers) 会把 headers 当成 statusMessage 丢掉，必须分两种写法。
        if (typeof upRes.statusMessage === 'string' && upRes.statusMessage !== '') {
          res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, outHeaders)
        } else {
          res.writeHead(upRes.statusCode ?? 502, outHeaders)
        }
        if (typeof res.flushHeaders === 'function') res.flushHeaders()
        upRes.pipe(res)
        upRes.on('error', () => res.destroy())
      },
    )

    await new Promise((resolve, reject) => {
      /** @param {Error} error Connection failure. */
      const onError = (error) => { cleanup(); reject(error) }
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
      stats.errors += 1
      stats.lastError = String(error?.message ?? error)
      res.destroy()
    })
    res.on('close', () => {
      if (!res.writableEnded) upstream.destroy()
    })
    noteServed(target)
    if (body !== null) upstream.end(body)
    else if (prefix !== null) {
      upstream.write(prefix)
      req.pipe(upstream)
    } else req.pipe(upstream)
  }

  /**
   * Forward with a home fallback when the lane never accepted the connection.
   * @param {import('node:http').IncomingMessage} req Incoming request.
   * @param {import('node:http').ServerResponse} res Outgoing response.
   * @param {number} target Upstream port.
   * @param {Buffer|null} body Buffered body, or null to stream.
   * @param {Buffer|null} [prefix] Bytes already read off the request.
   * @returns {Promise<void>} Resolves once the exchange is under way.
   */
  const forward = async (req, res, target, body, prefix = null) => {
    try {
      await forwardOnce(req, res, target, body, prefix)
    } catch (error) {
      if (target === homePort) throw error
      stats.fallbackHome += 1
      log(`lane ${target} 拒连（${String(error?.message ?? error)}），这一条改回默认实例`)
      await forwardOnce(req, res, homePort, body, prefix)
    }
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
      if (!usable(owner)) {
        stats.degradedHome += 1
        stats.controlHome += 1
        await forward(req, res, homePort, body)
        return
      }
      stats.controlLane += 1
      await forward(req, res, owner, body)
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

    const known = stickyPort(id)
    if (known !== undefined) {
      if (known === homePort) {
        stats.modelHome += 1
        stats.keptIndexed += 1
        await forward(req, res, homePort, body)
        return
      }
      if (usable(known)) {
        stats.modelRouted += 1
        await forward(req, res, known, body)
        return
      }
      // 归属没变，只是那台此刻没应答：这一条交给默认实例，**绝不改写粘性**。
      // 改写等于把会话撕成两份，两边各折一遍、前缀缓存互相作废。
      stats.degradedHome += 1
      stats.modelHome += 1
      await forward(req, res, homePort, body)
      return
    }

    const scan = await ownerAnywhere(id)
    if (scan.port !== undefined) {
      // 这条会话已经在某台上有状态（粘性表丢了、或是路由重启后第一次见它）：认领，别新分配。
      adopt(id, scan.port)
      stats.adoptedOwner += 1
      if (scan.port === homePort) {
        stats.modelHome += 1
        stats.keptIndexed += 1
        await forward(req, res, homePort, body)
        return
      }
      if (!usable(scan.port)) {
        stats.degradedHome += 1
        stats.modelHome += 1
        await forward(req, res, homePort, body)
        return
      }
      stats.modelRouted += 1
      await forward(req, res, scan.port, body)
      return
    }

    // 索引读不全（或全读不到）时不给新会话分配 lane：它可能就住在那台没应答的实例上，
    // 分配过去只会造出第二份状态。留在默认实例是安全的一侧。
    if (!scan.ok || !scan.complete || lanes.length === 0) {
      stats.modelHome += 1
      stats.keptNoIndex += 1
      await forward(req, res, homePort, body)
      return
    }
    if (!hasDeclared) {
      stats.modelHome += 1
      stats.keptUnknownSize += 1
      await forward(req, res, homePort, body)
      return
    }
    if (declared > homeMaxBytes) {
      stats.modelHome += 1
      stats.keptBig += 1
      await forward(req, res, homePort, body)
      return
    }

    stats.modelRouted += 1
    await forward(req, res, assign(id), body)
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
     * @param {Record<number, number>} [weights] Stored bytes per lane port, used to
     *   spread new conversations towards the lightest instance. Omit to keep the
     *   previous weights; pass an empty object to drop them.
     * @returns {void}
     */
    setLanes(ports, weights) {
      lanes = ports.filter((value) => Number.isInteger(value) && value > 0)
      for (const value of lanes) seenLanes.add(value)
      if (weights === undefined) return
      const next = new Map()
      for (const value of lanes) {
        const weight = weights[value] ?? weights[String(value)]
        if (typeof weight === 'number' && Number.isFinite(weight) && weight >= 0) next.set(value, weight)
      }
      laneWeights = next
    },
    /**
     * Per-instance index read results, refreshed when older than the index TTL.
     *
     * The pool's health check calls this instead of probing each instance itself:
     * the scan already pays for one index read per instance, and bili answers it
     * from synchronous storage work, so a second read per health tick is pure
     * contention.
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
      // 会话名来自归属扫描，而扫描平时只在有请求要判归属时才跑。设置页只读状态、不发流量，
      // 所以这里在扫描过期时后台补一次，下一次轮询就能显示名字；不阻塞本次返回。
      if (refreshOnStatus && indexTtlMs > 0 && !(ownerOk && Date.now() - ownerAt <= indexTtlMs)) {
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
        unmatched: stats.unmatched,
        errors: stats.errors,
        lastError: stats.lastError,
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
        retiredLanes: [...retired.keys()],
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
