// 采样写盘线程的定点验证：迁移、追加、幂等、读回。
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startMetricsWriter } from './metrics-writer.mjs'

const wait = (ms) => new Promise(r => setTimeout(r, ms))
/**
 * 轮询到条件成立为止（有上限）。写盘线程是异步的：机器一忙，固定 sleep 会偶发读不到文件，
 * 那样的红是假红，只会让回归失去意义。
 * @param {() => any} probe 条件成立时返回真值；未成立时返回 undefined 或抛错。
 * @param {number} timeoutMs 上限。
 * @returns {Promise<any>} 成立时的返回值，或超时后的 undefined。
 */
const until = async (probe, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try { const value = probe(); if (value !== undefined) return value } catch { /* 还没写出来 */ }
    if (Date.now() >= deadline) return undefined
    await wait(50)
  }
}
/** 读日志的非空行；文件还没写出来时返回 undefined。 */
const readRows = (file) => {
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean)
  return rows.length === 0 ? undefined : rows
}
let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS ', name, extra) } else { fail++; console.log('FAIL ', name, extra) }
}

const dir = mkdtempSync(join(tmpdir(), 'ofm-metrics-'))
const legacy = join(dir, 'metrics.json')
const log = join(dir, 'metrics.jsonl')
const logs = []
const logger = { info: (m) => logs.push(m), warn: (m) => logs.push('WARN ' + m) }

// 旧格式：一整份 JSON，两个桶共 3 条样本
writeFileSync(legacy, JSON.stringify({
  'p/m': [{ ttftMs: 10, at: 1 }, { ttftMs: 20, at: 2, probe: true }],
  'q/n': [{ ttftMs: 30, at: 3 }],
}), 'utf8')

const writer = startMetricsWriter({ logFile: log, legacyFile: legacy, logger })
ok('写盘线程起得来', writer !== null)
const lines = await until(() => readRows(log)) ?? []
ok('迁移后日志只有一行快照', lines.length === 1, `lines=${lines.length}`)
const snap = JSON.parse(lines[0] ?? '{}')
ok('快照行带版本与标记', snap.v === 3 && snap.snapshot === true, JSON.stringify({ v: snap.v, s: snap.snapshot }))
ok('快照内容就是旧文件的桶（原样搬运，不解析不重排）',
  snap.samples?.['p/m']?.length === 2 && snap.samples['p/m'][1].probe === true && snap.samples['q/n'].length === 1,
  JSON.stringify(Object.keys(snap.samples ?? {})))
ok('旧文件没被改动或删除', existsSync(legacy))

// 追加两条
writer.append('p/m', { ttftMs: 40, at: 4 })
writer.append('q/n', { ttftMs: 50, at: 5, ok: false, errorCode: 'X' })
const after = await until(() => { const rows = readRows(log); return rows !== undefined && rows.length >= 3 ? rows : undefined }) ?? []
ok('追加只加行，不重写快照', after.length === 3, `lines=${after.length}`)
ok('快照仍是首行', JSON.parse(after[0] ?? '{}').snapshot === true)
const rowAppend = JSON.parse(after[2] ?? '{}')
ok('追加行形如 {k,s}', rowAppend.k === 'q/n' && rowAppend.s?.at === 5 && rowAppend.s?.errorCode === 'X', JSON.stringify(rowAppend))
ok('快照行体积没变（没被整体重写）', after[0]?.length === lines[0]?.length,
  `${lines[0]?.length} vs ${after[0]?.length}`)

// 幂等：再起一个线程，不该出现第二个快照
writer.stop()
await wait(100)
const writer2 = startMetricsWriter({ logFile: log, legacyFile: legacy, logger })
const again = await until(() => readRows(log)) ?? []
ok('重启不再迁移（不会多出第二个快照）', again.filter(l => JSON.parse(l).snapshot === true).length === 1,
  `snapshots=${again.filter(l => JSON.parse(l).snapshot === true).length}`)
writer2.append('p/m', { ttftMs: 60, at: 6 })
const last = await until(() => { const rows = readRows(log); return rows !== undefined && rows.length >= 4 ? rows : undefined }) ?? []
ok('重启后仍能追加', JSON.parse(last[last.length - 1] ?? '{}').s?.at === 6)

// 按宿主的读法还原：快照 + 逐行追加
const rows = {}
for (const line of readFileSync(log, 'utf8').split('\n')) {
  if (!line) continue
  const r = JSON.parse(line)
  if (r.snapshot === true) { for (const [k, l] of Object.entries(r.samples)) (rows[k] ??= []).push(...l); continue }
  (rows[r.k] ??= []).push(r.s)
}
ok('宿主读回：p/m 4 条、q/n 2 条', rows['p/m'].length === 4 && rows['q/n'].length === 2,
  JSON.stringify({ pm: rows['p/m'].length, qn: rows['q/n'].length }))
ok('读回顺序按追加先后', rows['p/m'].map(s => s.at).join(',') === '1,2,4,6',
  rows['p/m'].map(s => s.at).join(','))

// 全新部署：没有旧文件时也要有快照起点
const dir2 = mkdtempSync(join(tmpdir(), 'ofm-metrics2-'))
const log2 = join(dir2, 'metrics.jsonl')
const w3 = startMetricsWriter({ logFile: log2, legacyFile: join(dir2, 'metrics.json'), logger })
const fresh = (await until(() => readRows(log2)) ?? []).join('\n')
ok('没有旧文件时写空快照', JSON.parse(fresh || '{}').snapshot === true && Object.keys(JSON.parse(fresh || '{}').samples ?? { x: 1 }).length === 0, fresh)
w3.stop()

// 坏旧文件：不抛、不留坏行
const dir3 = mkdtempSync(join(tmpdir(), 'ofm-metrics3-'))
writeFileSync(join(dir3, 'metrics.json'), '{"p/m":[{"at":1}', 'utf8')
const log3 = join(dir3, 'metrics.jsonl')
const w4 = startMetricsWriter({ logFile: log3, legacyFile: join(dir3, 'metrics.json'), logger })
const broken = (await until(() => readRows(log3)) ?? []).join('\n')
ok('坏旧文件退化成空快照，日志仍可解析',
  Object.keys(JSON.parse(broken || '{}').samples ?? { x: 1 }).length === 0)
w4.stop()

// 标记：删掉日志就是真的清空历史，旧文件不会被偷偷搬回来
writer2.stop()
await wait(150)
rmSync(log)
const w5 = startMetricsWriter({ logFile: log, legacyFile: legacy, logger })
const wiped = (await until(() => readRows(log)) ?? []).join('\n')
const marker = await until(() => { try { return readFileSync(join(dir, 'metrics.migrated'), 'utf8').trim() } catch { return undefined } })
ok('删掉日志后不会被旧文件重新导入（有迁移标记）',
  Object.keys(JSON.parse(wiped || '{}').samples ?? { x: 1 }).length === 0, marker)
w5.stop()

console.log(`\n${pass}/${pass + fail} 通过`)
for (const l of logs) console.log('LOG ', l)
writer2.stop()
await wait(100)
for (const d of [dir, dir2, dir3]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
process.exit(fail === 0 ? 0 : 1)
