/**
 * bili egress 身份冲突的找回工具：发现当前 bili 实例，按会话清掉 egress 账本。
 *
 * bili 的 egress 守卫在请求丢失 envelope id 时会用内容哈希现造 id，撞上旧账本里的
 * 同一段内容就返回 400 egress_identity（bytes were not recorded）。清掉那条会话的
 * 账本后重试即可重新 anchor；清账接口是每个实例本地的 `POST /__bili/egress/reset`。
 *
 * 单实例（多实例池关闭）和多实例池都可能有多个 bili 进程，端口不是固定的：
 * 优先读 bili 的 instance registry 与 port-zone.json，过滤掉已经退出的 pid；
 * 环境变量 BILI_EGRESS_PORTS / BILI_GUARD_PORTS 可显式覆盖（逗号分隔）。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const RESET_PATH = '/__bili/egress/reset'
const DEFAULT_PORTS = [18793, 18794, 18800, 18801, 18802, 18803, 18804]

/** @param {unknown} value Raw port-like value. @returns {number|null} Valid TCP port or null. */
function parsePort(value) {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null
}

/** @param {unknown} value Raw pid-like value. @returns {number|null} Valid pid or null. */
function parsePid(value) {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  return Number.isInteger(n) && n > 0 ? n : null
}

/** @param {number} pid Process id. @returns {boolean} True while the process exists. */
function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** @param {number[]} values Ports. @returns {number[]} Unique valid ports in order. */
function uniquePorts(values) {
  const out = []
  const seen = new Set()
  for (const value of values) {
    const port = parsePort(value)
    if (port === null || seen.has(port)) continue
    seen.add(port)
    out.push(port)
  }
  return out
}

/** @returns {string} bili's per-user state root. */
function biliStateRoot() {
  const xdg = typeof process.env.XDG_STATE_HOME === 'string' && process.env.XDG_STATE_HOME.trim() !== ''
    ? process.env.XDG_STATE_HOME.trim()
    : null
  if (xdg !== null) return join(xdg, 'billion-context')
  const home = homedir()
  // Windows 上 bili 把 state 放在 %APPDATA%/../Local/state 或用户目录下的 .local/state。
  if (process.platform === 'win32') return join(home, '.local', 'state', 'billion-context')
  return join(home, '.local', 'state', 'billion-context')
}

/**
 * Discover ports that may currently host a bili instance.
 *
 * @param {Array<number|string>} [extraPorts] Additional ports to probe.
 * @returns {number[]} Candidate loopback ports (non-empty).
 */
export function biliEgressPorts(extraPorts = []) {
  const explicit = process.env.BILI_EGRESS_PORTS ?? process.env.BILI_GUARD_PORTS
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    const parsed = uniquePorts(explicit.split(',').map((part) => part.trim()).filter(Boolean))
    if (parsed.length > 0) return uniquePorts([...parsed, ...extraPorts])
  }
  const root = biliStateRoot()
  const ports = []
  try {
    const dir = join(root, 'instances')
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      try {
        const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        const pid = parsePid(record?.pid)
        if (pid !== null && !pidAlive(pid)) continue
        const port = parsePort(record?.port)
        if (port !== null) ports.push(port)
      } catch {
        /* 单个记录坏了不影响其它实例 */
      }
    }
  } catch {
    /* 还没有 registry 就继续用 port-zone 与 fallback */
  }
  try {
    const zone = JSON.parse(readFileSync(join(root, 'port-zone.json'), 'utf8'))
    const lanes = zone?.lanes
    if (lanes !== null && typeof lanes === 'object') {
      for (const value of Object.values(lanes)) {
        const port = parsePort(typeof value === 'object' && value !== null ? value.port : value)
        if (port !== null) ports.push(port)
      }
    }
    const origin = parsePort(zone?.proxyOrigin ?? zone?.origin ?? zone?.proxy?.port)
    if (origin !== null) ports.push(origin)
  } catch {
    /* 没写 port-zone.json 就用默认端口 */
  }
  ports.push(...extraPorts)
  const found = uniquePorts(ports)
  return found.length > 0 ? found : uniquePorts([...DEFAULT_PORTS, ...extraPorts])
}

/**
 * Clear one conversation's egress ledger on every candidate bili instance.
 *
 * Tries the id as given, the bare uuid, and the `session-` spelling, because
 * plugin-lane history stores `session-<uuid>` while model-lane history stores the
 * bare uuid. A 2xx response with `ok !== false` counts as accepted; `hadLog` or
 * `sessionLoaded` true is preferred and returned immediately.
 *
 * @param {string} sessionId Conversation id from the failing request/log.
 * @param {object} [options] Recovery options.
 * @param {Array<number|string>} [options.ports] Explicit ports to try.
 * @param {Array<number|string>} [options.extraPorts] Additional ports appended to discovery.
 * @param {number} [options.timeoutMs] Per-request timeout.
 * @returns {Promise<{ok: boolean, port?: number, sessionId?: string, hadLog?: boolean, sessionLoaded?: boolean, attempts: number, ports?: number[], error?: string}>}
 *   Result; `ok` is true once some candidate accepted the reset.
 */
export async function resetBiliEgress(sessionId, options = {}) {
  const raw = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (raw === '') return { ok: false, attempts: 0, error: 'missing sessionId' }
  const bare = raw.startsWith('session-') ? raw.slice('session-'.length) : raw
  const spellings = [...new Set([raw, bare, `session-${bare}`].filter((value) => value !== ''))]
  const explicit = Array.isArray(options.ports) && options.ports.length > 0
    ? uniquePorts(options.ports)
    : []
  const ports = explicit.length > 0
    ? uniquePorts([...explicit, ...(options.extraPorts ?? [])])
    : biliEgressPorts(options.extraPorts ?? [])
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs >= 100 && options.timeoutMs <= 60_000
    ? options.timeoutMs
    : 2000
  let attempts = 0
  let accepted = null
  for (const port of ports) {
    for (const id of spellings) {
      attempts += 1
      try {
        const res = await fetch(`http://127.0.0.1:${port}${RESET_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: id }),
          signal: AbortSignal.timeout(timeoutMs),
        })
        // 必须真的是 2xx：不能拿没有 status 的假响应当成功（离线自检里出现过这种桩）。
        if (!(Number(res?.status) >= 200 && Number(res?.status) < 300)) continue
        let body = null
        try {
          body = await res.json()
        } catch {
          /* 2xx 但非 JSON：按已接受处理 */
        }
        if (body !== null && body?.ok === false) continue
        const result = {
          ok: true,
          port,
          sessionId: id,
          hadLog: body?.hadLog === true,
          sessionLoaded: body?.sessionLoaded === true,
          attempts,
        }
        if (result.hadLog || result.sessionLoaded) return result
        if (accepted === null) accepted = result
      } catch {
        /* 端口没开、超时或连接被拒：继续试其它实例/写法 */
      }
    }
  }
  if (accepted !== null) return accepted
  return { ok: false, attempts, ports, error: `no bili instance accepted egress reset (${attempts} attempt(s))` }
}

