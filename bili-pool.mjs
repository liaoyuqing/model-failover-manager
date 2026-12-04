#!/usr/bin/env node
/**
 * CLI over {@link createLaneSupervisor}: start, inspect, or stop bili lanes.
 *
 * The host plugin uses the same supervisor through `bili-pool-host.mjs`; this
 * entry point exists so the pool can be exercised (and repaired) without
 * restarting DSH.
 *
 * Usage:
 *   node bili-pool.mjs start [--lanes 2] [--base-port 18800]
 *   node bili-pool.mjs ensure [--lanes 2] [--base-port 18800]
 *   node bili-pool.mjs status [--json]
 *   node bili-pool.mjs stop
 *
 * Env: BILI_POOL_STATE, BILI_POOL_BASE_PORT, BILI_POOL_LANES, BILI_POOL_NODE,
 *      BILI_POOL_SCRIPT.
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_STATE_DIR, createLaneSupervisor, planLanes } from './bili-lanes.mjs'
import { detectBiliInstall } from './bili-router.mjs'

const DEFAULT_BASE_PORT = 18800
const DEFAULT_LANES = 2

function parseArgs(argv) {
  const options = {
    lanes: Number(process.env.BILI_POOL_LANES || DEFAULT_LANES),
    basePort: Number(process.env.BILI_POOL_BASE_PORT || DEFAULT_BASE_PORT),
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--lanes') {
      options.lanes = Number(argv[index + 1])
      index += 1
    } else if (flag === '--base-port') {
      options.basePort = Number(argv[index + 1])
      index += 1
    } else if (flag === '--json') {
      options.json = true
    }
  }
  return options
}

const [command, ...rest] = process.argv.slice(2)
const options = parseArgs(rest)

/**
 * State root this CLI should look at.
 *
 * The CLI is a maintenance tool for one deployment, so it has to agree with what
 * that deployment's host is actually using: an explicit env wins, then the value
 * Settings wrote into `settings.json`, then the portable default.
 *
 * @returns {string} Absolute or deployment-relative state root.
 */
function resolveStateDir() {
  if (process.env.BILI_POOL_STATE) return process.env.BILI_POOL_STATE
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  try {
    const settings = JSON.parse(readFileSync(join(dshHome, 'model-failover-manager', 'settings.json'), 'utf8'))
    if (typeof settings.biliPoolStateDir === 'string' && settings.biliPoolStateDir.trim() !== '') {
      return settings.biliPoolStateDir.trim()
    }
  } catch {
    /* 没装宿主或还没写过设置，用默认值 */
  }
  return DEFAULT_STATE_DIR
}

// 入口脚本按与宿主相同的探测顺序找：显式 env → 本机 DSH profile 里的 bili。
const detected = detectBiliInstall(process.env.BILI_POOL_SCRIPT || undefined, { cwd: process.cwd(), moduleUrl: import.meta.url })
const supervisor = createLaneSupervisor({
  stateDir: resolveStateDir(),
  biliScript: detected.script ?? '',
  nodeBin: process.env.BILI_POOL_NODE || process.execPath,
  log: (line) => process.stdout.write(`${line}\n`),
})
if (command === 'start' || command === 'ensure') {
  if (!detected.installed) {
    process.stderr.write(`${detected.reason}\n`)
    process.exit(1)
  }
}

switch (command) {
  case 'start':
  case 'ensure': {
    const results = await supervisor.ensureLanes(planLanes(options.lanes, options.basePort))
    process.stdout.write(
      options.json
        ? `${JSON.stringify(results, null, 2)}\n`
        : `${results
            .map((row) =>
              row.action === 'failed'
                ? `${row.name} port=${row.port} FAILED: ${row.error}`
                : `${row.name} port=${row.port} pid=${row.pid} ${row.action} ${row.probe?.ms ?? 0}ms ${row.dir}`,
            )
            .join('\n')}\n`,
    )
    break
  }
  case 'status': {
    const rows = await supervisor.status()
    process.stdout.write(
      options.json
        ? `${JSON.stringify(rows, null, 2)}\n`
        : rows.length === 0
          ? 'no lanes recorded\n'
          : `${rows
              .map(
                (row) =>
                  `${row.name} port=${row.port} pid=${row.pid} alive=${row.alive} ` +
                  `status=${row.health.status} ${row.health.ms}ms ${row.dir}`,
              )
              .join('\n')}\n`,
    )
    break
  }
  case 'stop': {
    const stopped = supervisor.stopAll()
    process.stdout.write(stopped.length > 0 ? `stopped ${stopped.join(', ')}\n` : 'nothing running\n')
    break
  }
  default:
    process.stdout.write('usage: node bili-pool.mjs <start|ensure|status|stop> [--lanes N] [--base-port P] [--json]\n')
    process.exitCode = 2
}
