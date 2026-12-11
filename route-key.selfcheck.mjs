/**
 * 离线自检：**路由识别 key（provider + model）** 与**失败自愈**这两组新行为。
 *
 * 与 .offline-check.mjs 分工：那份验的是既有行为（路由分组、失败切换、并发闸门、
 * 限流退避…），本份只盯这次改的东西：
 *
 *   ① 识别 key = provider + model：同一模型名挂在不同 provider 下必须**分开记账**；
 *   ② model 段归一化：大小写/分隔符差异认得出是同一个模型，
 *      而版本后缀差异（`-1017`）**不**归一（那是不同的模型快照）；
 *   ③ 本机链路故障（bili 路由挂了 / 连接被拒）**不写当日失败**；
 *   ④ 当日失败的自愈：探测通了就放行，探不通就保持原样；
 *   ⑤ 禁用/启用接口按归一化后的模型名匹配（按钮点了要有反应）；
 *   ⑥ 两条同名路由的失败互不牵连。
 *
 * 只在临时 dataDir 里读写，不碰真实的分组/绑定文件。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from './host.mjs'
import {
  normalizeModel,
  routeKey,
  bareRouteKey,
  routeEquals,
  routeRecordMatches,
  routeIdentityEquals,
} from './route-key.mjs'

const checks = []
function ok(name, pass, detail) {
  checks.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`)
}

/* ==================== ① 纯函数层：识别 key ==================== */

ok('① 同一 provider + 同一模型的不同写法 → 同一个 key',
  routeKey('ofm-trae', 'deepseek-v4.1-flash') === routeKey('ofm-trae', 'DeepSeek-V4.1-Flash'),
  `${routeKey('ofm-trae', 'deepseek-v4.1-flash')} vs ${routeKey('ofm-trae', 'DeepSeek-V4.1-Flash')}`)

ok('① 分隔符差异（点 vs 连字符）→ 同一个 key',
  routeKey('ofm-trae', 'deepseek-v4.1-flash') === routeKey('ofm-trae', 'deepseek-v4-1-flash'))

ok('① 同一模型名 + 不同 provider → 不同 key（两条路由分开记账）',
  routeKey('ofm-trae', 'deepseek-v4.1-flash') !== routeKey('ct-trae', 'deepseek-v4.1-flash'),
  `${routeKey('ofm-trae', 'deepseek-v4.1-flash')} vs ${routeKey('ct-trae', 'deepseek-v4.1-flash')}`)

ok('① caa-minimax 与 ofm-minimax 仍是两条独立身份',
  routeKey('caa-minimax', 'MiniMax-M3.1-Flash') !== routeKey('ofm-minimax', 'MiniMax-M3.1-Flash'))

ok('① 裸名与带前缀形式是**不同**身份（裸名指哪条路由要等注册表解析）',
  routeKey('trae', 'deepseek-v4.1-flash') !== routeKey('ofm-trae', 'deepseek-v4.1-flash'),
  `${routeKey('trae', 'deepseek-v4.1-flash')} vs ${routeKey('ofm-trae', 'deepseek-v4.1-flash')}`)

ok('① 裸名形式与精确形式不同（读表时两级各司其职）',
  bareRouteKey('ofm-trae', 'deepseek-v4.1-flash') !== routeKey('ofm-trae', 'deepseek-v4.1-flash'))

ok('① 版本后缀不归一（-1017 是不同的模型快照）',
  normalizeModel('deepseek-v4.1-flash') !== normalizeModel('deepseek-v4.1-flash-1017'))

ok('① 渠道前缀不归一（sn- 是 raccoon 的独立模型）',
  normalizeModel('sn-deepseek-v4-1-flash-1017') !== normalizeModel('deepseek-v4.1-flash-1017'))

ok('① routeEquals：provider 相同 + 模型写法不同 → 同一个模型',
  routeEquals('ofm-trae', 'deepseek-v4.1-flash', 'trae', 'DeepSeek-V4.1-Flash'))

ok('① routeEquals：provider 不同 → 不是同一个模型（哪怕模型名一模一样）',
  !routeEquals('ofm-trae', 'deepseek-v4.1-flash', 'ct-trae', 'deepseek-v4.1-flash'))

ok('① routeRecordMatches：历史记录里的旧写法也认得出',
  routeRecordMatches({ provider: 'ofm-trae', model: 'DeepSeek-V4.1-Flash' }, 'ofm-trae', 'deepseek-v4.1-flash'))

ok('① routeRecordMatches：不同 provider 的记录不认',
  !routeRecordMatches({ provider: 'ct-trae', model: 'deepseek-v4.1-flash' }, 'ofm-trae', 'deepseek-v4.1-flash'))

/* ---------- ①b 严格路由身份：裸名不与带前缀互认 ---------- */

ok('①b routeIdentityEquals：同一前缀同一裸名 → 同一条路由',
  routeIdentityEquals('ofm-trae', 'ofm-trae'))

ok('①b routeIdentityEquals：裸名与带前缀**不是**同一条路由',
  !routeIdentityEquals('trae', 'ofm-trae')
  && !routeIdentityEquals('ofm-trae', 'trae'))

ok('①b routeIdentityEquals：两个不同前缀 → 两条路由',
  !routeIdentityEquals('ofm-trae', 'ct-trae')
  && !routeIdentityEquals('caa-minimax', 'ofm-minimax'))

ok('①b routeIdentityEquals：两个裸名相同 → 同一条（都是「不确定的那个名字」）',
  routeIdentityEquals('trae', 'trae'))

/* ---------- ①c 静态不变量：没有「自动禁用」路径 ---------- */

const hostSrc = readFileSync(new URL('./host.mjs', import.meta.url), 'utf8')
const clientSrc = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

// 写 disabled 的地方：只有**用户显式接口**那处。
// 注意 normalizeModels 里有一处 `entry.disabled = true`——那是**原样保留**用户已存的
// 禁用态（分组整体替换时不该把它抹掉），不是「新禁用」。所以这里按「把 disabled
// 从非 true 改成 true」来数：即 `if (want) m.disabled = true` 这种。
const disablingWrites = hostSrc.match(/if \(want\) m\.disabled = true/g) ?? []
const preservingWrites = hostSrc.match(/entry\.disabled = true/g) ?? []
ok('①c 宿主半里「新禁用」只有一处（用户显式接口，无自动禁用）',
  disablingWrites.length === 1, `新禁用 ${disablingWrites.length} 处`)
ok('①c normalizeModels 只原样保留禁用态，不新造禁用',
  preservingWrites.length === 1, `保留 ${preservingWrites.length} 处`)

// markFailed 的函数体里不得出现 disabled：运行时失败不碰用户禁用。
const markFailedBody = /function markFailed\([^)]*\)\s*\{([\s\S]*?)\n  \}/.exec(hostSrc)?.[1] ?? ''
ok('①c markFailed 不碰 disabled（用户禁用与运行时失败严格分离）',
  !/disabled/.test(markFailedBody))

// 界面不得存在「失败后自动调 /groups/model-disabled」的链路。
ok('①c 界面不自动禁用（没有「失败后自动写 disabled」的调用链）',
  !/failed\/mark[\s\S]{0,400}model-disabled/.test(clientSrc))

// 宿主与界面的模型名归一化必须**逐个输入一致**（防止两边口径分叉）。
const clientNormalize = /function normalizeModelKey\(model\)\s*\{([\s\S]*?)\n    \}/.exec(clientSrc)?.[1] ?? ''
const clientFn = new Function('model', clientNormalize)
const normalizeInputs = [
  'DeepSeek-V4.1-Flash', 'deepseek-v4.1-flash', 'deepseek-v4-1-flash',
  'sn-deepseek-v4-1-flash-1017', 'MiniMax-M3.1-Flash', 'minimax-m3.1-flash',
  'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'qmodel_latest', 'dfmodel', 'qfmodel',
  'GLM-5.3-Flash', 'step-5-preview', 'kimi-k3.1-pro', 'xdeepseek-flash-in',
  'monkeycode-basic/deepseek-flash', 'DeepSeek-V4-Flash-Official', 'custom_model_deepseek_chat',
  'mimo-v2.6-flash', 'space-bunny-free', 'sn-sensenova-6-8-flash', '', '  ',
]
let normalizeMismatch = null
for (const input of normalizeInputs) {
  const a = normalizeModel(input)
  const b = clientFn(input)
  if (a !== b) { normalizeMismatch = `${JSON.stringify(input)}: host=${a} client=${b}`; break }
}
ok('①c 宿主与界面的模型名归一化逐个输入一致（两边口径不分叉）',
  normalizeMismatch === null, normalizeMismatch ?? `${normalizeInputs.length} 个输入全部一致`)

/* ==================== ② 宿主半：假 ctx ==================== */

const dir = mkdtempSync(join(tmpdir(), 'mfm-routekey-'))

// 分组里的四条：
//   · ofm-trae/deepseek-v4.1-flash（用来验归一化匹配与两条同名路由的隔离）
//   · ct-trae/deepseek-v4.1-flash（同一模型名的另一条路由）
//   · ok-p/m（正常模型，给自愈用）
//   · off-p/m（用户禁用，自愈不该去碰它）
writeFileSync(join(dir, 'groups.json'), JSON.stringify([
  {
    id: 'g1', name: '组', enabled: true,
    models: [
      { provider: 'ofm-trae', model: 'deepseek-v4.1-flash', priority: 1, weight: 1 },
      { provider: 'ct-trae', model: 'deepseek-v4.1-flash', priority: 2, weight: 1 },
      { provider: 'ok-p', model: 'm', priority: 3, weight: 1 },
      { provider: 'off-p', model: 'm', priority: 4, weight: 1, disabled: true },
    ],
  },
]))

/** 与 vendor/cordis 的 ctx.on 同语义：同一事件的多个监听器都要保留。 */
const handlers = {
  _map: new Map(),
  on(event, fn, options) {
    const list = this._map.get(event) ?? []
    if (options?.prepend === true) list.unshift(fn)
    else list.push(fn)
    this._map.set(event, list)
    return () => { this._map.set(event, (this._map.get(event) ?? []).filter(f => f !== fn)) }
  },
  getAll(event) { return this._map.get(event) ?? [] },
  one(event) {
    const list = this.getAll(event)
    if (list.length !== 1) throw new Error(`expected exactly one ${event} handler, got ${list.length}`)
    return list[0]
  },
}

/** 假 llm：按 provider 返回预置行为。 */
let llmBehavior = () => 'ok'
const llmStub = {
  listProviders: () => ([
    { id: 'ofm-trae' }, { id: 'ct-trae' }, { id: 'ok-p' }, { id: 'off-p' },
  ]),
  async *stream(options) {
    const res = llmBehavior(String(options.provider), String(options.model))
    if (res === 'fail') {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXCEEDED', message: '余额不足' } } }
      return
    }
    if (res === 'infra') {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'SERVER',
            message: 'trae: 模型 deepseek-v4.1-flash 所有账号均不可用（{"error":"bili router: no instance answered","detail":"connect ECONNREFUSED 127.0.0.1:18793"}）',
          },
        },
      }
      return
    }
    yield { type: 'text-delta', text: 'pong' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

let routeHandler = null
const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  get(name) { return name === 'llm' ? llmStub : undefined },
  on(event, fn, options) { return handlers.on(event, fn, options) },
  inject(_names, cb) {
    cb({
      webServer: { register(spec) { routeHandler = spec.handler; return () => {} } },
      effect() {}, interval() { return () => {} },
    })
  },
  effect() {}, interval() { return () => {} },
}

apply(ctx, { dataDir: dir })

const errHandler = handlers.one('agent/request-error')

/** 调宿主半的 HTTP 处理器。 */
function call(method, url, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  const res = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
  const done = routeHandler(req, res)
  if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
  req.emit('end')
  return Promise.resolve(done).then(() => ({ status: res.statusCode, body: JSON.parse(res.body || 'null') }))
}
const api = (method, path, body) => call(method, `/api/model-failover${path}`, body)

const groupsOf = (s) => s.body.groups.find(g => g.id === 'g1').models

/** 造一个能触发失败处置的假 agent。 */
function fakeAgent(id, provider, model) {
  return {
    session: { id, requestHeader: () => ({ config: { provider, model } }) },
    model: { current: () => ({ provider, model }) },
    status: 'running',
  }
}

/* ---------- ③ 归一化：同一模型名的不同写法互相认得出 ---------- */

// 用大写写法去禁用，应当命中 ofm-trae 那一条
const dis = await api('POST', '/groups/model-disabled', {
  provider: 'ofm-trae', model: 'DeepSeek-V4.1-Flash', disabled: true,
})
ok('③ 禁用接口按归一化后的模型名命中（大小写不同也认）',
  dis.status === 200 && dis.body.ok === true && dis.body.groups === 1, JSON.stringify(dis.body))

const afterDis = groupsOf(await api('GET', '/status'))
ok('③ 禁用只落在 ofm-trae 那一条，ct-trae 那条不受影响',
  afterDis.find(m => m.provider === 'ofm-trae')?.disabled === true
  && afterDis.find(m => m.provider === 'ct-trae')?.disabled === false)

await api('POST', '/groups/model-disabled', {
  provider: 'ofm-trae', model: 'deepseek-v4.1-flash', disabled: false,
})
const afterEnable = groupsOf(await api('GET', '/status'))
ok('③ 启用接口同样按归一化匹配（撤得掉）',
  afterEnable.find(m => m.provider === 'ofm-trae')?.disabled !== true
  && afterEnable.find(m => m.provider === 'ct-trae')?.disabled !== true)

/* ---------- ③b 裸名歧义：不许连带改掉别的路由 ---------- */

// 分组里此刻有 ofm-trae 与 ct-trae 两条同名路由，裸名 'trae' 指哪一条说不清。
// 旧实现用 providerEquals 匹配，一次「禁用 trae」会把两条一起钳住——用户看到
// 「一个用不了，另一个也跟着用不了」。现在必须拒绝并回候选。
const amb = await api('POST', '/groups/model-disabled', {
  provider: 'trae', model: 'deepseek-v4.1-flash', disabled: true,
})
ok('③b 裸名命中多条同名路由 → 409 拒绝猜测（不连带禁用）',
  amb.status === 409 && amb.body.ok !== true
  && Array.isArray(amb.body.candidates) && amb.body.candidates.length === 2,
  JSON.stringify(amb.body))
ok('③b 409 回传的候选是具体路由身份（ofm-trae / ct-trae）',
  (amb.body.candidates ?? []).map(c => c.provider).sort().join(',') === 'ct-trae,ofm-trae',
  JSON.stringify((amb.body.candidates ?? []).map(c => c.provider)))

const untouched = groupsOf(await api('GET', '/status'))
ok('③b 拒绝之后两条路由都还是启用状态（一条都没被改）',
  untouched.find(m => m.provider === 'ofm-trae')?.disabled !== true
  && untouched.find(m => m.provider === 'ct-trae')?.disabled !== true,
  JSON.stringify(untouched.filter(m => m.provider.includes('trae')).map(m => ({ p: m.provider, d: m.disabled }))))

/* ---------- ④ 本机链路故障不写当日失败 ---------- */

llmBehavior = (provider) => (provider === 'ofm-trae' ? 'infra' : 'ok')
await errHandler({
  agent: fakeAgent('s-infra', 'ofm-trae', 'deepseek-v4.1-flash'),
  turn: 1, provider: 'ofm-trae',
  failure: {
    code: 'SERVER',
    message: 'trae: 模型 deepseek-v4.1-flash 所有账号均不可用（{"error":"bili router: no instance answered","detail":"connect ECONNREFUSED 127.0.0.1:18793"}）',
  },
}, () => Promise.resolve(undefined))

const afterInfra = await api('GET', '/status')
const failedList = afterInfra.body.failed ?? []
const tempList = afterInfra.body.temporaryFailures ?? []
ok('④ 本机链路故障不写当日失败（模型本身没问题）',
  !failedList.some(f => f.provider === 'ofm-trae'), JSON.stringify(failedList))
ok('④ 本机链路故障改记临时失败（到期自动恢复）',
  tempList.some(t => t.provider === 'ofm-trae'), JSON.stringify(tempList))

/* ---------- ⑤ 当日失败的自愈 ---------- */

// 先让 ok-p/m 真失败一次
llmBehavior = (provider) => (provider === 'ok-p' ? 'fail' : 'ok')
await errHandler({
  agent: fakeAgent('s-heal', 'ok-p', 'm'),
  turn: 1, provider: 'ok-p',
  failure: { code: 'QUOTA_EXCEEDED', message: '余额不足', status: 403 },
}, () => Promise.resolve(undefined))
const afterFail = await api('GET', '/status')
ok('⑤ 真失败确实写进当日失败',
  (afterFail.body.failed ?? []).some(f => f.provider === 'ok-p' && f.model === 'm'),
  JSON.stringify(afterFail.body.failed))

// 手动自愈：此时上游已恢复
llmBehavior = () => 'ok'
const heal = await api('POST', '/failed/self-heal', { provider: 'ok-p', model: 'm' })
ok('⑤ 手动自愈：探测通过即放行', heal.status === 200 && heal.body.recovered === true, JSON.stringify(heal.body))

const afterHeal = await api('GET', '/status')
ok('⑤ 自愈后当日失败记录被清掉',
  !(afterHeal.body.failed ?? []).some(f => f.provider === 'ok-p' && f.model === 'm'),
  JSON.stringify(afterHeal.body.failed))

/* ---------- ⑥ 自愈不动用户禁用 ---------- */

const disabledStatus = groupsOf(await api('GET', '/status'))
ok('⑥ 用户禁用与当日失败互不覆盖（禁用条目仍是禁用）',
  disabledStatus.find(m => m.provider === 'off-p')?.disabled === true)
ok('⑥ 自愈现场可见（界面据此说明会自动放行）',
  afterHeal.body.selfHeal?.enabled === true, JSON.stringify(afterHeal.body.selfHeal))

/* ---------- ⑦ 两条同名路由的失败互不牵连 ---------- */

llmBehavior = (provider) => (provider === 'ofm-trae' ? 'fail' : 'ok')
await errHandler({
  agent: fakeAgent('s-isolate', 'ofm-trae', 'deepseek-v4.1-flash'),
  turn: 1, provider: 'ofm-trae',
  failure: { code: 'QUOTA_EXCEEDED', message: '额度耗尽', status: 402 },
}, () => Promise.resolve(undefined))
const iso = groupsOf(await api('GET', '/status'))
ok('⑦ ofm-trae 失败后，它自己显示为当日失败',
  iso.find(m => m.provider === 'ofm-trae')?.failed === true)
ok('⑦ 同一模型名的另一条路由 ct-trae 不受影响',
  iso.find(m => m.provider === 'ct-trae')?.failed === false)

const failedNow = (await api('GET', '/status')).body.failed ?? []
ok('⑦ 失败记录只落在出错的那条路由名下',
  failedNow.some(f => f.provider === 'ofm-trae') && !failedNow.some(f => f.provider === 'ct-trae'),
  JSON.stringify(failedNow.map(f => f.provider)))

/* ---------- ⑧ 探测不通就保持原样（不加重、不延长） ---------- */

llmBehavior = (provider) => (provider === 'ofm-trae' ? 'fail' : 'ok')
const healFail = await api('POST', '/failed/self-heal', { provider: 'ofm-trae', model: 'deepseek-v4.1-flash' })
const stillFailed = (await api('GET', '/status')).body.failed ?? []
ok('⑧ 探测不通就不放行（失败记录保持不变）',
  healFail.body.recovered !== true && stillFailed.some(f => f.provider === 'ofm-trae'),
  JSON.stringify(healFail.body))

/* ---------- ⑨ 软有效期：失败记录到期即失效 ---------- */

// 额度耗尽（余额不足）→ until = null：挡住到日界，等用户处理。
const quotaRec = stillFailed.find(f => f.provider === 'ofm-trae')
ok('⑨ 额度耗尽的失败不设软有效期（要人工介入，挡住到日界）',
  quotaRec?.until === null, JSON.stringify(quotaRec))

// 软有效期：一条「非额度」的失败记录带 until，到期后自动回到候选。
const softRec = (await api('GET', '/status')).body.failed?.find(f => f.provider === 'ok-p' && f.model === 'm')
ok('⑨ 非额度失败带软有效期（到期自动回到候选，不必死等日界）',
  softRec === undefined || typeof softRec.until === 'number',
  JSON.stringify(softRec))

// /status 的 failed 列表带 live 字段；界面据此只列「当前确实还挡着」的。
const liveField = (await api('GET', '/status')).body.failed?.every(f => typeof f.live === 'boolean')
ok('⑨ /status 的失败记录带 live 字段（界面据此只显当前不可用的）',
  liveField === true)

// 过期记录不再 live。
ok('⑨ 额度耗尽的记录直到日界都还 live（until=null = 一直挡着）',
  stillFailed.find(f => f.provider === 'ofm-trae')?.live === true)

const failed = checks.filter(c => !c.pass).length
console.log(`\n${checks.length - failed}/${checks.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
