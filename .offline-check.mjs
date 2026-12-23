/**
 * 离线自检：用假的 ctx 直接跑宿主半的监听器与 HTTP 处理器，不重启宿主即可验证行为。
 * 只在临时 dataDir 里读写，不碰真实的分组/绑定文件。
 *
 * 对齐新版宿主的契约：
 *   · 模型切换只经 `agent.model.select()`（写 durable model/selection）；
 *     `agent/request` 已废弃，改 provider/model 会让整轮崩掉 —— 本插件绝不注册它。
 *   · 健康检查挂在 `agent/status` 的 running 边沿（pre-step 之前的窗口）。
 *   · 失败切换在 `agent/request-error` 里 select + followup 排队续跑，不再返回 retry。
 *
 * 覆盖：
 *   ① 子代理沿 parentSession 继承分组（旧 bug 写进去的无 explicit 绑定必须被忽略）
 *   ② 子代理换模型走 agent.model.select()，不经 sessionController
 *   ③ 子代理彻底失败 → 切到组内下一个 + 排队续跑（不返回 retry）
 *   ④ 新子代理沿用宿主继承来的模型，不被拽回组内第一名
 *   ⑤ 每次发消息的健康检查：可用即保留，失败/出窗/过期才切
 *   ⑥ 给子代理绑分组不改变「新会话默认分组」
 *   ⑦ 手动标记失败 / ⑧ 禁用参与路由
 */
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from './host.mjs'
import { collectShimRegistrations } from './qoder-compress-shim.mjs'
// connect-qoder（明文 loopback）的路由形态判定与图片预算运行时补丁，见两个模块顶部
import { qoderRouteKindOf, adapterBaseUrlOf, isLoopbackBaseUrl } from './qoder-route-kind.mjs'
import {
  collectQoderProfiles,
  patchImageBudgetProfile,
  allocatedImageBytes,
  effectiveMaxImageBytes,
  startQoderImageBudgetFix,
} from './qoder-image-budget.mjs'
// provider 前缀换算（六个插件各一个前缀 + 裸 id 共存），见 provider-prefix.mjs 顶部
import {
  PROVIDER_PREFIXES,
  providerIdentity,
  bareProvider,
  canonicalProvider,
  providerEquals,
  channelBare,
  claimFreeChannels,
} from './provider-prefix.mjs'

const dir = mkdtempSync(join(tmpdir(), 'mfm-offline-'))
// 与宿主同一套判据：北京时间当前小时，造一个「此刻必然不在窗内」的时段
const bjHour = Number(new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit',
}).format(new Date()))
const badHour = (bjHour + 5) % 24
// 同理：今天的星期序数，用来造一个「此刻必然不在可用星期内」的条目
const bjWeekday = new Date(Date.UTC(
  Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date())),
  Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', month: '2-digit' }).format(new Date())) - 1,
  Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', day: '2-digit' }).format(new Date())),
)).getUTCDay()

writeFileSync(join(dir, 'groups.json'), JSON.stringify([
  // g1：子代理继承链用
  { id: 'g1', name: 'G1', enabled: true, models: [
    { provider: 'p', model: 'm1', priority: 1 },
    { provider: 'p', model: 'm2', priority: 2 },
    { provider: 'p', model: 'm3', priority: 3 },
  ] },
  // g2：每轮健康检查的主分组
  { id: 'g2', name: 'G2', enabled: true, models: [
    { provider: 'p', model: 'm1', priority: 1 },
    { provider: 'p', model: 'm2', priority: 2 },
    { provider: 'p', model: 'm5', priority: 5 },
  ] },
  // g4：m4 的时段此刻必然不命中
  { id: 'g4', name: 'G4', enabled: true, models: [
    { provider: 'p', model: 'm4', priority: 1, windows: [{ from: badHour, to: badHour }] },
    { provider: 'p', model: 'm5', priority: 2 },
  ] },
  // g5：m6 的时段只在「今天」生效，而那个时段此刻必然不命中 → 不可路由
  // （星期是时段的作用域：今天在列，就要按时段判定）
  { id: 'g5', name: 'G5', enabled: true, models: [
    { provider: 'p', model: 'm6', priority: 1, weekdays: [bjWeekday], windows: [{ from: badHour, to: badHour }] },
    { provider: 'p', model: 'm5', priority: 2 },
  ] },
  // g6：m7 的时段只在「别的日子」生效 —— 今天不在列，所以不受时段限制、全天可用
  { id: 'g6', name: 'G6', enabled: true, models: [
    { provider: 'p', model: 'm7', priority: 1, weekdays: [(bjWeekday + 3) % 7], windows: [{ from: badHour, to: badHour }] },
    { provider: 'p', model: 'm5', priority: 2 },
  ] },
]))
writeFileSync(join(dir, 'failed.json'), '[]')
writeFileSync(join(dir, 'default-binding.json'), JSON.stringify({ groupId: null }))
writeFileSync(join(dir, 'session-bindings.json'), JSON.stringify([
  { sessionId: 'parent-1', groupId: 'g1', mode: 'route' },
  { sessionId: 'sub-legacy', groupId: 'g1', mode: 'route' }, // 无 explicit：历史 bug 写入
  { sessionId: 'sub-explicit', groupId: 'g1', mode: 'route', explicit: true },
  // 每轮健康检查
  { sessionId: 'keep-1', groupId: 'g2', mode: 'route' },     // 当前 m2 可用 → 保留
  { sessionId: 'out-keep', groupId: 'g2', mode: 'failover' },// 当前 m99 不在组 → 不插手
  { sessionId: 'win-sess', groupId: 'g4', mode: 'route' },    // m4 出窗 → 切 m5
  { sessionId: 'exp-1', groupId: 'g5', mode: 'route' },       // m6 今天限时且出窗 → 切 m5
  { sessionId: 'day-scope', groupId: 'g6', mode: 'route' },   // m7 今天不限时 → 保留
  { sessionId: 'probe-1', groupId: 'g2', mode: 'route' },     // m1 被标记失败 → 切 m2
]))

const appended = []
const followups = []
function makeSession(id, header, model) {
  const state = { model }
  return {
    id,
    header,
    state,
    append(type, data) { appended.push({ id, type, data }) },
    requestHeader() { return { config: { provider: 'p', model: state.model } } },
  }
}
/**
 * 假 Agent，按宿主新契约提供 `model.select/current` 与 `followup`。
 *
 * `selection` 模拟宿主的 durable model/selection 投影：select() 写它并抛一条
 * model/selection 事件（真实宿主由 AgentModel 完成），current() 读它 ——
 * 正是 preStep 取本步 selection 的那条路径。
 */
function makeAgent(id, header, model) {
  const session = makeSession(id, header, model)
  let selection
  const agent = {
    id,
    session,
    options: { provider: 'p', model },
    model: {
      current() { return selection ?? { provider: 'p', model: session.state.model } },
      select(next) {
        selection = { ...next }
        session.state.model = next.model
        appended.push({ id, type: 'model/selection', data: { ...next } })
        for (const fn of handlers.getAll('session/event')) fn(session, { type: 'model/selection', data: { ...next } })
      },
    },
    followup(message) {
      if (agent.status !== 'idle') throw new Error(`agent "${id}" cannot followup while ${agent.status}`)
      followups.push({ id, message })
    },
    status: 'idle',
  }
  return agent
}
const agents = [
  makeAgent('parent-1', {}, 'm1'),
  makeAgent('sub-legacy', { origin: 'subagent', parentSession: 'parent-1' }, 'm1'),
  makeAgent('sub-explicit', { origin: 'subagent', parentSession: 'parent-1' }, 'm1'),
  makeAgent('keep-1', {}, 'm2'),
  makeAgent('out-keep', {}, 'm99'),
  makeAgent('win-sess', {}, 'm4'),
  makeAgent('exp-1', {}, 'm6'),
  makeAgent('day-scope', {}, 'm7'),
  // ⑤ 之后才用到：m1 被标记失败后要切的会话
  makeAgent('probe-1', {}, 'm1'),
]

const handlers = new Map()
/** 取某事件的监听器数组（不存在时为空数组，不写入）。 */
handlers.getAll = event => handlers.get(event) ?? []
/** 取单监听器事件的唯一监听器；多监听器事件返回最后一个。 */
handlers.one = event => handlers.getAll(event).at(-1)
let routeHandler = null
let selectModelCalls = 0
/**
 * 假的 Our Free Model 账号池。
 *
 * 只对下文列出的 provider 报出两个可用账号——正是「池里有这个 provider 的账号」这一事实，
 * 而 'codearts' 明明也有历史账号：插件必须靠 config.ofmHandoffExcludeProviders
 * 而不是账号存在性来判断是否换号。
 *
 * 额外的 pool-zero / pool-allzero / pool-err 是 ⑩b 积分用例用的：积分按 provider
 * 缓存同一份结果，同一个 provider 上验不了「查到 0 积分」「全部 0 积分」「查不到」
 * 三种互斥的现场。
 */
const poolCalls = []
/** provider -> 账号 id 列表（每个都 enabled） */
const POOL_PROVIDERS = {
  'pool-p': ['pool-p-1', 'pool-p-2'],
  'pool-zero': ['pool-zero-1', 'pool-zero-2'],
  'pool-allzero': ['pool-allzero-1', 'pool-allzero-2'],
  'pool-err': ['pool-err-1', 'pool-err-2'],
  'pool-mixed': ['pool-mixed-1', 'pool-mixed-2'],
  'pool-q429': ['pool-q429-1', 'pool-q429-2'],
  'pool-rl': ['pool-rl-1', 'pool-rl-2'],
  // 停用账号：真实池照样把它列给调用方（enabled: false），渠道包的余额查询也照样会
  // 查它。⑩b 用它验「停用的 0 积分账号不能被算成可用账号没钱」。
  'pool-disabled': ['pool-disabled-1', 'pool-disabled-2', 'pool-disabled-3'],
}
/** 停用的账号 id（假池在 listAccountsByProvider 里把它们的 enabled 报成 false） */
const POOL_DISABLED = new Set(['pool-disabled-1'])
/** 账号 id -> Map(model -> resetAt)：假池的冷却标记（updateModelRateLimit 的落点） */
const poolMarks = new Map()
const accountPool = {
  listAccountsByProvider(provider) {
    const ids = POOL_PROVIDERS[provider]
    if (ids === undefined) return []
    return ids.map(id => {
      const enabled = !POOL_DISABLED.has(id)
      const marks = poolMarks.get(id)
      // 与真实池同构：只有「还未过期」的标记才算数（过期的由 sweepExpiredRateLimits 清掉）
      if (marks === undefined) return { id, provider, enabled }
      const live = Object.fromEntries([...marks].filter(([, at]) => at > Date.now()))
      return Object.keys(live).length === 0
        ? { id, provider, enabled }
        : { id, provider, enabled, modelRateLimits: live }
    })
  },
  async getAvailableAccount(provider, model) {
    poolCalls.push(['getAvailableAccount', provider, model])
    const ids = POOL_PROVIDERS[provider]
    if (ids === undefined) return null
    // 真实池按存储顺序取第一个「enabled + 该模型无未过期冷却」的账号；假池照此实现，
    // 否则「写了标记就会换到下一个账号」这件事在自检里根本不成立。
    const next = ids.find(id => {
      if (POOL_DISABLED.has(id)) return false
      const at = poolMarks.get(id)?.get(model)
      return at === undefined || Date.now() >= at
    })
    return next === undefined ? null : { entry: { id: next } }
  },
  async updateModelRateLimit(accountId, model, resetAt) {
    poolCalls.push(['updateModelRateLimit', accountId, model, resetAt])
    // 与真实池同一条约定：只接受比现值更大的解禁时刻
    const marks = poolMarks.get(accountId) ?? new Map()
    const current = marks.get(model)
    if (current !== undefined && current >= resetAt) return
    marks.set(model, resetAt)
    poolMarks.set(accountId, marks)
  },
}
/** 假的 goal 服务：记录 resume 调用，并可预置某个会话的 goal 现场 */
const goalCalls = []
const goalState = new Map() // sessionId -> { id, revision, phase, activation }
const goalsService = {
  get(agent) {
    const st = goalState.get(String(agent?.session?.id))
    return st === undefined ? undefined : { ...st }
  },
  resume(agent, ref) {
    const sid = String(agent?.session?.id)
    goalCalls.push({ sid, ref: { ...ref } })
    const st = goalState.get(sid)
    if (st === undefined) throw new Error('no current goal')
    if (st.id !== ref.id || st.revision !== ref.revision) throw new Error('stale goal ref')
    if (st.phase === 'active' && st.activation === 'armed') throw new Error('already active and armed')
    if (st.phase !== 'active') throw new Error(`invalid phase ${st.phase}`)
    goalState.set(sid, { ...st, activation: 'armed' })
    return { ...goalState.get(sid) }
  },
}

const mountState = { count: 0, stub: false }
const applyTwice = (target, conf) => {
  mountState.count += 1
  mountState.stub = mountState.count > 1
  apply(target, conf)
  mountState.stub = false
}

// ㉞ 免费渠道推荐要读这两个服务：默认不存在（与原先「取不到就按没有算」一致），
// 只有那一段测试期间才装上，避免改变其它断言的现场。
let managerStub
let llmStub

const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  get(name) {
    if (name === 'pluginManager') return managerStub
    if (name === 'llm') return llmStub
    if (name === 'accountPool') return accountPool
    if (name === 'goals') return goalsService
    if (name === 'agents') return { list: () => agents, get: (id) => agents.find(a => a.id === id) }
    if (name === 'sessionController') {
      return {
        // 与宿主同一条规则：子代理会话一律拒绝（session/agent-busy）。
        // 新版插件根本不该走这条路——调用次数必须保持 0。
        selectModel({ sessionId, model }) {
          selectModelCalls++
          const agent = agents.find(a => a.id === sessionId)
          if (agent?.session?.header?.origin === 'subagent') {
            return Promise.reject(new Error(`session "${sessionId}" is owned by subagent routing`))
          }
          agent.model.select({ provider: 'p', model })
          return Promise.resolve()
        },
      }
    }
    return undefined
  },
  /** 同一事件的多个监听器都要保留：agent/status 上可能还挂着别的观察者。 */
  /**
   * 与 vendor/cordis 的 ctx.on 同语义：第三个参数是 { prepend }，prepend 用 unshift。
   *
   * 少了这一段，「㉖ 抢在 goal-round-driver 之前读 goal」就验不出来——删掉插件的
   * `{ prepend: true }` 照样全绿，那这条断言只是装饰。
   */
  on(event, fn, options) {
    // 只在第一次挂载时真正登记：同一进程里插件本来就只 apply 一次。
    if (mountState.stub) return () => {}
    const list = handlers.getAll(event)
    if (options?.prepend === true) list.unshift(fn)
    else list.push(fn)
    handlers.set(event, list)
    return () => { handlers.set(event, handlers.getAll(event).filter(f => f !== fn)) }
  },
  inject(_names, cb) {
    cb({
      webServer: { register(spec) { routeHandler = spec.handler; return () => {} } },
      effect() {}, interval() { return () => {} },
    })
  },
  effect() {}, interval() { return () => {} },
}

// 真实主机里 goal-round-driver 先于本插件装载，它监听 agent/error 并在**同一个 emit** 里
// 同步 disarm 活跃目标。这里先装上同样的监听器，本插件要抢在它前面读到 armed 现场，
// 就只能靠 prepend —— 这正是 ㉖ 要验的那条性质。
ctx.on('agent/error', ({ agent }) => {
  const sid = String(agent?.session?.id)
  const st = goalState.get(sid)
  if (st !== undefined && st.phase === 'active') goalState.set(sid, { ...st, activation: 'disarmed' })
})

// 主实例把「失败时换账号」开到旧行为：⑩ / ⑩b 验的是换号机制本身（选号、写冷却、
// 积分感知）。出厂默认关这件事由 ㊿ 用独立实例单独验，两边不互相牵连。
// 离线自检不拉起真实的 egress 日志看护子进程（后面的用例会用假 HTTP 实例验恢复路径）。
process.env.BILI_EGRESS_GUARD = '0'
applyTwice(ctx, { dataDir: dir, ofmAccountHandoff: true })

// 插件在本进程只挂一次，所以直接取唯一那份监听器（下方 agent/error 的取法同理）。
const errHandler = handlers.one('agent/request-error')

/**
 * 等 handler 把响应体写出来（有上限）。
 *
 * 重挂后的 /status、/metrics 是异步的：固定 sleep 在机器一忙时读不到 body，
 * 后面再 `.groups.find(...)` 就直接崩成 TypeError，那样的红是假红。
 *
 * @param {{body: string}} res 假响应对象。
 * @param {number} [timeoutMs] 上限。
 * @returns {Promise<string>} 响应体（超时则为空串）。
 */
async function waitBody(res, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (res.body === '' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  return res.body
}

function call(method, url, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  const res = {
    statusCode: 0, body: '',
    setHeader() {}, end(s) { this.body = s },
  }
  const done = routeHandler(req, res)
  if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
  req.emit('end')
  return Promise.resolve(done).then(() => ({ status: res.statusCode, body: JSON.parse(res.body || 'null') }))
}
const api = (method, path, body) => call(method, `/api/model-failover${path}`, body)
const sessionInfo = async (id) => (await api('GET', `/session-info?sessionId=${id}`)).body
const switchOf = (id) => appended.filter(a => a.id === id && a.type === 'model/selection').at(-1)?.data?.model ?? null

/**
 * 让一个会话此刻「打算用」某个模型。
 *
 * 真实宿主里这段状态由 AgentModel 从 durable model/selection 投影读出来，
 * 所以这里走 agent.model.select() —— 与本插件自己的切换同一条路径。
 */
function useModel(id, model) {
  agents.find(a => a.id === id).model.select({ provider: 'p', model })
}

/**
 * 跑一次「新一轮开始」：先发 status running（插件的挂钩），再看这一轮
 * pre-step 会读到哪个模型。宿主 preStep 先 emoji model.current() 取 selection，
 * 所以两者必须分别是「切换前窗口」与「切换后生效值」。
 */
async function runPreStep(id) {
  const agent = agents.find(a => a.id === id)
  for (const fn of handlers.getAll('agent/status')) fn({ agent, status: 'running' })
  // 插件的 reroute 是 void 的异步任务，让微任务跑完再读 selection。
  await new Promise(resolve => setTimeout(resolve, 0))
  return agent.model.current().model
}

const checks = []
function ok(name, pass, detail) {
  checks.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`)
}

// ── ① 子代理继承 ───────────────────────────────────────────────────────────
const legacy = await sessionInfo('sub-legacy')
ok('① 子代理忽略自身绑定、继承父会话分组',
  legacy.effectiveBinding?.groupId === 'g1'
  && legacy.effectiveBinding?.inherited === true
  && legacy.effectiveBinding?.viaSessionId === 'parent-1',
  JSON.stringify(legacy.effectiveBinding))

// ② 子代理换模型走自己的通道
selectModelCalls = 0
const set = await api('POST', '/session-model', { sessionId: 'sub-legacy', provider: 'p', model: 'm2' })
ok('② 子代理设模型成功且不经 sessionController',
  set.body.ok === true && selectModelCalls === 0 && set.body.model?.model === 'm2',
  `selectModelCalls=${selectModelCalls}`)
ok('② 子代理切换经 agent.model.select() 写 durable model/selection', switchOf('sub-legacy') === 'm2')

// ③ 失败续跑：select 新模型 + 排队续跑，不再返回 retry
ok('③ 插件不再注册已废弃的 agent/request', !handlers.has('agent/request'))

const failedAgent = agents.find(a => a.id === 'sub-explicit')
// 真实时序：request-error 运行在失败步骤收尾阶段，驱动器仍在跑（status=running）。
failedAgent.status = 'running'
const action = await errHandler(
  { agent: failedAgent, turn: 1, provider: 'p', failure: { code: 'QUOTA_EXCEEDED', message: '余额不足', status: 403 } },
  () => Promise.resolve(undefined),
)
ok('③ 彻底失败不返回 retry（本步 selection 已冻结，retry 也换不了模型）', action === undefined, JSON.stringify(action))
ok('③ 失败后切到组内下一个而不是被拽回第一个', switchOf('sub-explicit') === 'm2')
ok('③ 失败当下不投递续跑（驱动器还在跑，排队会被搁浅）',
  !followups.some(f => f.id === 'sub-explicit'))
failedAgent.status = 'idle'
for (const fn of handlers.getAll('agent/status')) fn({ agent: failedAgent, status: 'idle' })
ok('③ idle 边沿不同步投递（followup 会同步唤醒驱动器再发一次 running，嵌在 idle dispatch 里会让 GUI 收到倒序）',
  !followups.some(f => f.id === 'sub-explicit'))
await Promise.resolve()
ok('③ 本轮收尾（idle）后一个微任务内完成投递', followups.some(f => f.id === 'sub-explicit'))
ok('③ 续跑消息不会伪装成 user 发言',
  followups.find(f => f.id === 'sub-explicit')?.message?.source?.kind === 'model-failover')

const fresh = makeAgent('sub-fresh', { origin: 'subagent', parentSession: 'parent-1' }, 'm3')
agents.push(fresh)
ok('③ 新子代理沿用宿主继承来的 m3（组内第一是 m1）', (await runPreStep('sub-fresh')) === 'm3')

// ④ 每轮健康检查
ok('④ 当前模型可用 → 保留，不切换', (await runPreStep('keep-1')) === 'm2')
const outBefore = agents.find(a => a.id === 'out-keep').session.state.model
ok('④ 当前模型不在分组内 → 不插手用户的选择', (await runPreStep('out-keep')) === outBefore)
ok('④ 模型超出北京时间时段 → 切到组内可用模型', (await runPreStep('win-sess')) === 'm5')
ok('④ 时段今天生效且此刻出窗 → 切到组内可用模型', (await runPreStep('exp-1')) === 'm5')
ok('④ 时段只对别的日子生效 → 今天不受时段限制，保留不切', (await runPreStep('day-scope')) === 'm7')

// ⑤ 被标记当日失败的模型：新一轮必须换掉
ok('⑤ p/m1 已被标记当日失败', (await api('GET', '/status')).body.failed.some(f => f.provider === 'p' && f.model === 'm1'))
ok('⑤ 新一轮把失败的模型换成组内下一个', (await runPreStep('probe-1')) === 'm2')

// ⑥ 子代理绑分组不改默认分组
const defBefore = JSON.stringify((await api('GET', '/status')).body.defaultBinding)
await api('POST', '/session-group', { sessionId: 'sub-legacy', groupId: 'g1', mode: 'route' })
const defAfter = JSON.stringify((await api('GET', '/status')).body.defaultBinding)
ok('⑥ 子代理绑分组不改变「新会话默认分组」', defBefore === defAfter, `${defBefore} → ${defAfter}`)

// ⑦ 手动把分组里的模型标记为失败（分组页签模型块上的「失败」按钮）
const markAgent = makeAgent('mark-1', {}, 'm2')
agents.push(markAgent)
await api('POST', '/session-group', { sessionId: 'mark-1', groupId: 'g2', mode: 'route' })
await api('POST', '/failed/reset', { provider: 'p', model: 'm1' })
useModel('mark-1', 'm2')
ok('⑦ 前置：m2 可用时新一轮保留 m2', (await runPreStep('mark-1')) === 'm2')
const marked = await api('POST', '/failed/mark', { provider: 'p', model: 'm2' })
ok('⑦ 手动标记接口返回 ok', marked.body.ok === true)
const markRow = (await api('GET', '/status')).body.failed.find(f => f.provider === 'p' && f.model === 'm2')
ok('⑦ 复用同一份当日失败记录（code=MANUAL）',
  !!markRow && markRow.code === 'MANUAL', markRow && `code=${markRow.code} count=${markRow.count}`)
ok('⑦ 标记后下一轮换成组内其它可用模型', (await runPreStep('mark-1')) === 'm1')
await api('POST', '/failed/reset', { provider: 'p', model: 'm2' })
ok('⑦ 恢复失败后：仍不可用则保持替换结果（m1）', (await runPreStep('mark-1')) === 'm1')
useModel('mark-1', 'm2')
ok('⑦ 换回 m2 后新一轮仍保留它（恢复生效）', (await runPreStep('mark-1')) === 'm2')

// ⑧ 禁用参与路由：与失败分开的持久状态
const dis = await api('POST', '/groups/model-disabled', { provider: 'p', model: 'm2', disabled: true })
ok('⑧ 禁用接口成功，且覆盖所有含该模型的分组',
  dis.body.ok === true && dis.body.disabled === true, `groups=${dis.body.groups}`)
const m2Of = async () => (await api('GET', '/status')).body.groups.find(g => g.id === 'g2').models.find(m => m.model === 'm2')
ok('⑧ /status 回传 disabled=true', (await m2Of()).disabled === true)
ok('⑧ 禁用后下一轮不再选它（m2 是当前模型也会被换掉）', (await runPreStep('mark-1')) === 'm1')
ok('⑧ 禁用不受「恢复失败」影响（不是同一条状态）',
  (await api('POST', '/failed/reset', { provider: 'p', model: 'm2' })).body.ok === true
  && (await m2Of()).disabled === true)
const en = await api('POST', '/groups/model-disabled', { provider: 'p', model: 'm2', disabled: false })
ok('⑧ 解除禁用后字段被移除', en.body.disabled === false && !(await m2Of()).disabled)
useModel('mark-1', 'm2')
ok('⑧ 解除禁用后重新可被选中', (await runPreStep('mark-1')) === 'm2')

/* ⑨ bili 限流闸门的临时失败：到期自动恢复，绝不写成当日失败
 *
 * 真实报文（billion-context #4204，dist/index.js 的 makeReject）：
 *   429 bili_throttle_hold：`upstream rate-limited 2 consecutive request(s) to
 *     xiaohuanxiong.com for model "x"; bili is holding outbound sends until
 *     2026-11-23T22:01:49.355Z (~591s, exponential backoff) instead of amplifying
 *     — zero egress while held, auto-resumes when the limit clears (#4204)`
 *   424 bili_throttle_terminal：`… bili stops amplifying after 5 consecutive rate
 *     limits — resend manually once the provider recovers (a background probe keeps
 *     checking at most every 30s) (#4204)`
 *
 * 判据必须是文案：适配器会把 bili 的响应压成自己的 RATE_LIMIT/429，机器码
 * bili_throttle_* 往往传不到这一层。 */
const throttleAgent = makeAgent('throttle-1', {}, 'm2')
agents.push(throttleAgent)
await api('POST', '/session-group', { sessionId: 'throttle-1', groupId: 'g2', mode: 'route' })
await api('POST', '/failed/reset', {})
useModel('throttle-1', 'm2')

const holdUntil = new Date(Date.now() + 600_000).toISOString()
const holdMessage = 'upstream rate-limited 2 consecutive request(s) to xiaohuanxiong.com for model "sn-deepseek-v4-1-flash-1017";'
  + ` bili is holding outbound sends until ${holdUntil} (~591s, exponential backoff) instead of amplifying`
  + ' — zero egress while held, auto-resumes when the limit clears (#4204)'
throttleAgent.status = 'running'
await errHandler(
  { agent: throttleAgent, turn: 2, provider: 'p', failure: { code: 'RATE_LIMIT', message: holdMessage, status: 429 } },
  () => Promise.resolve(undefined),
)
const statusAfterHold = (await api('GET', '/status')).body
ok('⑨ bili 限流回绝不写当日失败（否则这个模型被停用到日界）',
  !statusAfterHold.failed.some(f => f.provider === 'p' && f.model === 'm2'),
  JSON.stringify(statusAfterHold.failed.filter(f => f.model === 'm2')))
const tempEntry = (statusAfterHold.temporaryFailures || []).find(e => e.provider === 'p' && e.model === 'm2')
ok('⑨ 记成临时失败，到期时刻取自报文里的绝对时间',
  !!tempEntry && Math.abs(tempEntry.until - Date.parse(holdUntil)) < 2000,
  tempEntry && `until=${new Date(tempEntry.until).toISOString()}`)
ok('⑨ 临时失败期间该模型不参与路由挑选（换到组内其它模型）',
  (await runPreStep('throttle-1')) === 'm1')

// 到期即恢复：把 until 拨到过去，下一次挑选就该重新看到 m2 可用。
// （temporaryFailureOf 到期即删，正是「到时间自动从失败列表恢复」的实现。）
const tempKey = 'p/m2'
{
  const path = join(dir, 'failed.json')
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  ok('⑨ 临时失败不落 failed.json（当日失败表只放真正的当日失败）',
    (Array.isArray(raw) ? raw : []).every(f => f.model !== 'm2' || f.code !== 'RATE_LIMIT'),
    JSON.stringify(raw.filter(f => f.model === 'm2')))
}
useModel('throttle-1', 'm1')
ok('⑨ 未到期时 m1 保持不变（当下没有理由切走）', (await runPreStep('throttle-1')) === 'm1')

// 434 terminal 分支：没有绝对时刻，只有「最多每 N 秒探一次」。
// 先把会话放回 m2 —— provider/model 取自请求头，切到 m1 之后再发就会记成 m1。
await api('POST', '/failed/reset', {})
useModel('throttle-1', 'm2')
const terminalMessage = 'upstream rate-limited 5 consecutive request(s) to xiaohuanxiong.com'
  + ' for model "sn-deepseek-v4-1-flash-1017"; bili stops amplifying after 5 consecutive rate limits'
  + ' — resend manually once the provider recovers (a background probe keeps checking at most every 30s) (#4204)'
throttleAgent.status = 'running'
await errHandler(
  { agent: throttleAgent, turn: 3, provider: 'p', failure: { code: 'RATE_LIMIT', message: terminalMessage, status: 424 } },
  () => Promise.resolve(undefined),
)
const terminalEntry = ((await api('GET', '/status')).body.temporaryFailures || []).find(e => e.provider === 'p' && e.model === 'm2')
ok('⑨ terminal 分支也记临时失败，且用 30s 探测周期兜底',
  !!terminalEntry && terminalEntry.until - Date.now() <= 45_000,
  terminalEntry && `剩余 ${Math.round((terminalEntry.until - Date.now()) / 1000)}s`)

// 手动恢复必须同时清临时失败：用户点了「恢复」，界面显示成功就不能还卡着。
await api('POST', '/failed/reset', { provider: 'p', model: 'm2' })
ok('⑨ 手动恢复同时清掉临时失败',
  ((await api('GET', '/status')).body.temporaryFailures || []).every(e => !(e.provider === 'p' && e.model === 'm2')))

// 换号不该被触发：bili 的 hold 按「账号+主机」记，换号拿到的还是同一条 hold。
const handoffProbe = []
{
  const before = (await api('GET', '/status')).body.failureLog || []
  await errHandler(
    { agent: throttleAgent, turn: 4, provider: 'p', failure: { code: 'RATE_LIMIT', message: holdMessage, status: 429 } },
    () => Promise.resolve(undefined),
  )
  const after = (await api('GET', '/status')).body.failureLog || []
  handoffProbe.push(...after.filter(e => e.outcome === 'account-handoff'))
  ok('⑨ bili 限流回绝不触发换号重试（同渠道换号拿到同一条 hold）',
    handoffProbe.length === (before.filter(e => e.outcome === 'account-handoff').length),
    JSON.stringify(handoffProbe))
}
await api('POST', '/failed/reset', {})

// ⑨c 判定放宽：适配器把 bili 的限流报文压成自己的机器码/状态码，本层拿不到 bili 文案，
// 也要认成定时恢复的临时错误。否则它落到 markFailed 写成当日失败 —— 用户看到的就是
// 「临时错误被当成永久失败，模型停用一整天」，且不会切模型续跑。
await api('POST', '/failed/reset', {})
useModel('throttle-1', 'm2')
throttleAgent.status = 'running'
await errHandler(
  { agent: throttleAgent, turn: 5, provider: 'p', failure: { code: 'RATE_LIMIT', message: 'upstream rate limited', status: 200 } },
  () => Promise.resolve(undefined),
)
{
  const s = (await api('GET', '/status')).body
  ok('⑨c 只有机器码 RATE_LIMIT（无 bili 文案）也记临时失败、不写当日失败',
    !s.failed.some(f => f.provider === 'p' && f.model === 'm2')
      && (s.temporaryFailures || []).some(e => e.provider === 'p' && e.model === 'm2'),
    JSON.stringify({ failed: s.failed.filter(f => f.model === 'm2'), temp: s.temporaryFailures }))
  ok('⑨c 临时失败期间切到组内其它模型（换模型续跑，不是原地不动）',
    (await runPreStep('throttle-1')) === 'm1')
}

// 只有状态码、机器码不可读时：429 本身就是限流的最强证据。
await api('POST', '/failed/reset', {})
useModel('throttle-1', 'm2')
throttleAgent.status = 'running'
await errHandler(
  { agent: throttleAgent, turn: 6, provider: 'p', failure: { code: 'UNKNOWN', message: 'upstream rejected', status: 429 } },
  () => Promise.resolve(undefined),
)
{
  const s = (await api('GET', '/status')).body
  ok('⑨c HTTP 429 即使机器码是 UNKNOWN 也记临时失败',
    (s.temporaryFailures || []).some(e => e.provider === 'p' && e.model === 'm2'),
    JSON.stringify(s.temporaryFailures))
}

// Retry-After 解析出的毫秒数是最准的到期时刻，应当优先于报文里的兜底估算。
await api('POST', '/failed/reset', {})
useModel('throttle-1', 'm2')
const retryAfterAt = Date.now() + 120_000
throttleAgent.status = 'running'
await errHandler(
  { agent: throttleAgent, turn: 7, provider: 'p', failure: { code: 'RATE_LIMIT', message: 'rate limited', status: 429, providerRetryAfterMs: retryAfterAt - Date.now() } },
  () => Promise.resolve(undefined),
)
{
  const e = ((await api('GET', '/status')).body.temporaryFailures || []).find(x => x.provider === 'p' && x.model === 'm2')
  ok('⑨c providerRetryAfterMs 优先作为到期时刻',
    !!e && Math.abs(e.until - retryAfterAt) < 2000,
    e && `until=${new Date(e.until).toISOString()} want=${new Date(retryAfterAt).toISOString()}`)
}
await api('POST', '/failed/reset', {})

// ⑨ 状态序列诊断：续跑投递必须落在 idle 与下一次 running 之间
for (const fn of handlers.getAll('agent/status')) fn({ agent: failedAgent, status: 'running' })
const logResp = await api('GET', '/debug/status-log?sessionId=sub-explicit&limit=200')
const entries = logResp.body.entries ?? []
const lastSeq = (predicate) => [...entries].reverse().find(predicate)?.seq ?? -1
const idleSeq = lastSeq(e => e.kind === 'agent/status' && e.running === false)
const schedSeq = lastSeq(e => e.kind === 'continuation/scheduled')
const delivSeq = lastSeq(e => e.kind === 'continuation/delivered')
const runSeq = lastSeq(e => e.kind === 'agent/status' && e.running === true)
ok('⑨ 诊断接口可按会话取回状态事件序列', entries.length > 0, `entries=${entries.length}`)
ok('⑨ 顺序：idle → 排队续跑 → 投递 → running（running 不会嵌在 idle 之前）',
  idleSeq > 0 && idleSeq < schedSeq && schedSeq <= delivSeq && delivSeq < runSeq,
  `idle=${idleSeq} sched=${schedSeq} deliv=${delivSeq} running=${runSeq}`)
for (const fn of handlers.getAll('api-session/status')) fn('sub-explicit', true)
const logResp2 = await api('GET', '/debug/status-log?sessionId=sub-explicit&limit=5')
ok('⑨ 诊断同时记录转发给 GUI 的 api-session/status',
  (logResp2.body.entries ?? []).some(e => e.kind === 'api-session/status' && e.running === true),
  JSON.stringify((logResp2.body.entries ?? []).at(-1)))

// ⑨b 切换不得把活跃 goal 暂停：goal-round-driver 见到 agent/error 就 disarm，
//     而 failover 正是靠「让本轮以错误收尾」换模型，所以必须在续跑前把授权恢复。
//     界面把 active+disarmed 显示成「已暂停的目标」——这就是用户报的现象。
const goalSid = 'goal-sess'
const goalAgent = makeAgent(goalSid, {}, 'm1')
agents.push(goalAgent)
await api('POST', '/session-group', { sessionId: goalSid, groupId: 'g2', mode: 'route' })
goalState.set(goalSid, { id: 'goal-a', revision: 3, phase: 'active', activation: 'armed' })
goalCalls.length = 0
goalAgent.status = 'running'
await errHandler(
  { agent: goalAgent, turn: 1, provider: 'p', failure: { code: 'QUOTA_EXCEEDED', message: '余额不足', status: 403 } },
  () => Promise.resolve(undefined),
)
// 模拟宿主：切换时 goal 被 goal-round-driver disarm（我们只关心续跑阶段能否恢复）
goalState.set(goalSid, { id: 'goal-a', revision: 3, phase: 'active', activation: 'disarmed' })
goalAgent.status = 'idle'
for (const fn of handlers.getAll('agent/status')) fn({ agent: goalAgent, status: 'idle' })
await new Promise(resolve => setTimeout(resolve, 5))
ok('⑨b 切换后把被 disarm 的活跃 goal 重新 arm',
  goalState.get(goalSid)?.activation === 'armed',
  JSON.stringify(goalState.get(goalSid)))
ok('⑨b 恢复用的是切换前记下的 ref（revision 做 CAS）',
  goalCalls.some(c => c.sid === goalSid && c.ref.id === 'goal-a' && c.ref.revision === 3),
  JSON.stringify(goalCalls))
// 已经 armed 的 goal 不该被重复 resume（resume 会抛 GOAL_INVALID_TRANSITION）
goalState.set('goal-armed-2', { id: 'goal-b', revision: 1, phase: 'active', activation: 'armed' })
const armedAgent = makeAgent('goal-armed-2', {}, 'm1')
agents.push(armedAgent)
await api('POST', '/session-group', { sessionId: 'goal-armed-2', groupId: 'g2', mode: 'route' })
goalCalls.length = 0
armedAgent.status = 'running'
await errHandler(
  { agent: armedAgent, turn: 1, provider: 'p', failure: { code: 'QUOTA_EXCEEDED', message: '余额不足', status: 403 } },
  () => Promise.resolve(undefined),
)
armedAgent.status = 'idle'
for (const fn of handlers.getAll('agent/status')) fn({ agent: armedAgent, status: 'idle' })
await new Promise(resolve => setTimeout(resolve, 5))
ok('⑨b 本来就 armed 的 goal 不会被重复 resume',
  goalCalls.every(c => c.sid !== 'goal-armed-2'),
  JSON.stringify(goalCalls))
// 用户主动 pause 的 goal 绝不能被切换复活
goalState.set('goal-paused-3', { id: 'goal-c', revision: 2, phase: 'paused', activation: 'disarmed' })
const pausedAgent = makeAgent('goal-paused-3', {}, 'm1')
agents.push(pausedAgent)
await api('POST', '/session-group', { sessionId: 'goal-paused-3', groupId: 'g2', mode: 'route' })
goalCalls.length = 0
pausedAgent.status = 'running'
await errHandler(
  { agent: pausedAgent, turn: 1, provider: 'p', failure: { code: 'QUOTA_EXCEEDED', message: '余额不足', status: 403 } },
  () => Promise.resolve(undefined),
)
pausedAgent.status = 'idle'
for (const fn of handlers.getAll('agent/status')) fn({ agent: pausedAgent, status: 'idle' })
await new Promise(resolve => setTimeout(resolve, 5))
ok('⑨b 用户 pause 的 goal 不被切换复活',
  goalState.get('goal-paused-3')?.phase === 'paused'
  && goalState.get('goal-paused-3')?.activation === 'disarmed',
  JSON.stringify(goalState.get('goal-paused-3')))
// 三个 goal 用例各自切换都会在本子上记一条「当日失败」；清干净再跑后面的用例，
// 否则 ⑫ 会因为 g2 组内模型全被标记而找不到目标。
await api('POST', '/failed/reset', {})

// 离线自检不碰线上：任何 codearts 状态查询都返回空池、无签名证据。
// ⑪ 会按用例改写这个桩。
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  if (String(url).includes('/api/codearts/status')) return { ok: true, async json() { return { usage: { slots: [] } } } }
  return { ok: false, async json() { return {} } }
}

// ⑩ Our Free Model 换账号的 provider 归属：名单内的 provider 不参与换号
const caAgent = makeAgent('codearts-1', {}, 'm1')
agents.push(caAgent)
await api('POST', '/session-group', { sessionId: 'codearts-1', groupId: 'g2', mode: 'route' })
caAgent.status = 'running'
const caAction = await errHandler(
  { agent: caAgent, turn: 1, provider: 'codearts', failure: { code: 'hard_credit', message: 'codearts 上游错误 (http 402): quota exhausted', status: 402 } },
  () => Promise.resolve(undefined),
)
caAgent.status = 'idle'
const caLog = (await api('GET', '/status')).body.failureLog.find(f => f.provider === 'codearts')
ok('⑩ 名单内的 provider 不写账号冷却（池里就算留着它的历史账号）',
  !poolCalls.some(c => c[0] === 'updateModelRateLimit' && String(c[1]).startsWith('codearts')),
  JSON.stringify(poolCalls))
ok('⑩ codearts 失败不再被当成换号重试', caAction?.kind !== 'retry' && caLog?.outcome !== 'account-handoff',
  JSON.stringify({ action: caAction, outcome: caLog?.outcome }))
ok('⑩ codearts 失败照常进分组路由（标记失败 + 选下一个）',
  caLog?.outcome === 'switched' || caLog?.outcome === 'no-target', JSON.stringify(caLog))

// 对照：不在名单里的 provider 仍走换号（且写池级冷却）
const ofmAgent = makeAgent('ofm-1', {}, 'm1')
agents.push(ofmAgent)
await api('POST', '/session-group', { sessionId: 'ofm-1', groupId: 'g2', mode: 'route' })
ofmAgent.status = 'running'
const ofmAction = await errHandler(
  { agent: ofmAgent, turn: 1, provider: 'pool-p', failure: { code: 'QUOTA_EXCEEDED', message: '额度用尽', status: 403 } },
  () => Promise.resolve(undefined),
)
ofmAgent.status = 'idle'
ok('⑩ 名单外的 provider 仍先换账号重试（非限流失败也写冷却标记）',
  ofmAction?.kind === 'retry' && poolCalls.some(c => c[0] === 'updateModelRateLimit' && c[1] === 'pool-p-1'),
  JSON.stringify({ action: ofmAction, calls: poolCalls }))
ok('⑩ /status 回传生效的排除名单',
  JSON.stringify((await api('GET', '/status')).body.ofmHandoffExcludeProviders) === JSON.stringify(['codearts']))

// ⑩b 积分感知换号：只在上游报「积分不足/余额不足」时读渠道积分，把 0 积分的账号跳过一整天
//
// 账号池服务本身没有积分：积分只能经 /api/channel-pack 的 credits.balances 读，
// 而且要浏览器会话认证。这里把两件事都换成可控桩：credentials 给一把合法密钥，
// fetch 按 provider 回不同的余额现场。
{
  const baseGetBeforeCredit = ctx.get
  const baseFetchBeforeCredit = globalThis.fetch
  /** provider -> credits.balances 的 accounts 数组；null 表示这个渠道不提供余额查询 */
  const creditStub = new Map()
  const creditRequests = []
  const browserSecret = Buffer.alloc(32, 7).toString('base64url')
  ctx.get = (name) => {
    if (name === 'credentials') {
      return { async readRecord() { return { payload: { secret: browserSecret } } } }
    }
    return baseGetBeforeCredit.call(ctx, name)
  }
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/api/channel-pack')) {
      const body = JSON.parse(init.body)
      const provider = body.payload.payload.provider
      creditRequests.push({ provider, cookie: /dsh-auth-[^=]+=v1\./.test(String(init.headers.cookie)) })
      const accounts = creditStub.get(provider)
      if (accounts === undefined) {
        return { ok: true, async json() { return { type: 'server-response', rpcId: body.rpcId, result: { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${provider}` } } } } }
      }
      return { ok: true, async json() { return { type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accounts } } } } }
    }
    return baseFetchBeforeCredit(url, init)
  }
  /** 余额行：total 为 null 表示该账号查询失败（不是 0） */
  const bal = (accountId, total, error) => ({
    accountId,
    nickname: accountId,
    balance: total === null ? null : { total, packages: [], unit: '积分' },
    ...(error === undefined ? {} : { error }),
  })
  const marksOf = (accountId, model) => poolMarks.get(accountId)?.get(model)
  const bjHourOf = (ms) => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  }).format(new Date(ms))

  /** 在某 provider 上跑一次换号，返回插件给宿主的动作 */
  async function handoffOn(provider, failure, sessionId) {
    const a = makeAgent(sessionId, {}, 'm1')
    agents.push(a)
    await api('POST', '/session-group', { sessionId, groupId: 'g2', mode: 'route' })
    a.status = 'running'
    const act = await errHandler({ agent: a, turn: 1, provider, failure }, () => Promise.resolve(undefined))
    a.status = 'idle'
    return act
  }
  /** 清掉假池的冷却标记：这些用例验的是「一次换号怎么选」，不该被上一轮的标记影响 */
  const clearMarks = (...providers) => {
    for (const provider of providers) for (const id of POOL_PROVIDERS[provider]) poolMarks.delete(id)
  }

  // (1) 一半账号 0 积分：0 的那个跳过到当日日界线，另一个照常按失败冷却，且确实换到它
  clearMarks('pool-zero')
  creditStub.set('pool-zero', [
    bal('pool-zero-1', 0),
    bal('pool-zero-2', 500),
  ])
  creditRequests.length = 0
  const zeroAction = await handoffOn('pool-zero', { code: 'QUOTA_EXCEEDED', message: '积分不足', status: 402 }, 'credit-half-1')
  const zeroUntil = marksOf('pool-zero-1', 'm1')
  const zeroOtherUntil = marksOf('pool-zero-2', 'm1')
  ok('⑩b 报积分不足时读渠道积分（一次 RPC，带自签浏览器会话 cookie）',
    creditRequests.length === 1 && creditRequests[0].provider === 'pool-zero' && creditRequests[0].cookie === true,
    JSON.stringify(creditRequests))
  ok('⑩b 积分为 0 的账号被跳过到当日日界线（北京时间 8 点）',
    Number.isFinite(zeroUntil) && bjHourOf(zeroUntil) === '08:00' && zeroUntil > Date.now(),
    `until=${Number.isFinite(zeroUntil) ? bjHourOf(zeroUntil) : String(zeroUntil)}`)
  ok('⑩b 积分正常的账号仍按失败冷却（不是整天跳过）',
    Number.isFinite(zeroOtherUntil) && zeroOtherUntil - Date.now() <= 90_000,
    `until=${Number.isFinite(zeroOtherUntil) ? Math.round((zeroOtherUntil - Date.now()) / 1000) + 's' : String(zeroOtherUntil)}`)
  ok('⑩b 换号重试落在积分正常的那个账号上（不是被跳过 0 积分的那个）',
    zeroAction?.kind === 'retry' && marksOf('pool-zero-2', 'm1') !== undefined,
    JSON.stringify({ action: zeroAction, marks: [...poolMarks.entries()].map(([k, v]) => [k, [...v.keys()]]) }))
  ok('⑩b /status 回传读到的积分现场',
    (await api('GET', '/status')).body.creditBalances.some(b => b.provider === 'pool-zero'
      && b.accounts.some(a => a.accountId === 'pool-zero-1' && a.total === 0)),
    JSON.stringify((await api('GET', '/status')).body.creditBalances))

  // (2) 可用账号全都 0 积分：换号换不出额度来，交给分组路由换模型，且不把整池写成跳过
  clearMarks('pool-allzero')
  creditStub.set('pool-allzero', [
    bal('pool-allzero-1', 0),
    bal('pool-allzero-2', 0),
  ])
  const allZeroAction = await handoffOn('pool-allzero', { code: 'QUOTA_EXCEEDED', message: '余额不足', status: 403 }, 'credit-allzero-1')
  ok('⑩b 全部账号积分都是 0 时不做无意义换号（交给分组路由换模型）',
    allZeroAction?.kind !== 'retry', JSON.stringify(allZeroAction))
  ok('⑩b 全部 0 积分时不把整池写成跳过（否则渠道直接选不出号，看起来像池坏了）',
    POOL_PROVIDERS['pool-allzero'].every(id => marksOf(id, 'm1') === undefined),
    JSON.stringify(POOL_PROVIDERS['pool-allzero'].map(id => [id, marksOf(id, 'm1') ?? null])))

  // (3) 渠道不提供余额查询（buddy / codearts 这类）：按「积分未知」退回纯失败换号
  clearMarks('pool-err')
  const errAction = await handoffOn('pool-err', { code: 'QUOTA_EXCEEDED', message: '余额不足', status: 403 }, 'credit-err-1')
  ok('⑩b 读不到积分时退回按失败换号（不因查询失败就停手）',
    errAction?.kind === 'retry' && marksOf('pool-err-1', 'm1') !== undefined,
    JSON.stringify({ action: errAction, mark: marksOf('pool-err-1', 'm1') ?? null }))
  ok('⑩b 读不到积分不会被当成 0 积分（账号不会被整天跳过）',
    Number.isFinite(marksOf('pool-err-1', 'm1')) && marksOf('pool-err-1', 'm1') - Date.now() <= 90_000,
    `until=${marksOf('pool-err-1', 'm1') - Date.now()}ms`)

  // (4) 单账号余额查询失败不能连坐：同一渠道里失败的账号是「未知」，不是 0
  clearMarks('pool-mixed')
  creditStub.set('pool-mixed', [
    bal('pool-mixed-1', null, '积分查询失败（凭据失效或响应异常）'),
    bal('pool-mixed-2', 0),
  ])
  const mixedAction = await handoffOn('pool-mixed', { code: 'QUOTA_EXCEEDED', message: '积分不足', status: 402 }, 'credit-mixed-1')
  ok('⑩b 单个账号余额查询失败不算 0 积分（凭据失效不该整天被跳过）',
    marksOf('pool-mixed-1', 'm1') === undefined
      || marksOf('pool-mixed-1', 'm1') - Date.now() <= 90_000,
    `until=${marksOf('pool-mixed-1', 'm1') === undefined ? '未写' : marksOf('pool-mixed-1', 'm1') - Date.now() + 'ms'}`)
  ok('⑩b 查询失败的那个账号仍参与换号（换到它就是成功重试）',
    mixedAction?.kind === 'retry', JSON.stringify(mixedAction))

  // (5) 积分不足压过限流判定：上游把额度用尽包成 429 时仍要换号，而不是当限流换模型
  clearMarks('pool-q429')
  creditStub.set('pool-q429', [bal('pool-q429-1', 0), bal('pool-q429-2', 900)])
  const quota429Action = await handoffOn('pool-q429', { code: 'RATE_LIMIT', message: '余额不足，请充值', status: 429 }, 'credit-429-1')
  ok('⑩b 429 + 余额不足按额度用尽处理：换号而不是记临时失败',
    quota429Action?.kind === 'retry' && (await api('GET', '/status')).body.temporaryFailures.every(e => e.model !== 'm1' || e.provider !== 'pool-q429'),
    JSON.stringify(quota429Action))

  // (6) 对照：报文明确是限流时仍算限流，不因「积分不足」正则过宽而抢走限流处置
  clearMarks('pool-rl')
  creditStub.set('pool-rl', [bal('pool-rl-1', 0), bal('pool-rl-2', 900)])
  creditRequests.length = 0
  const rateLimitAction = await handoffOn('pool-rl', { code: 'RATE_LIMIT', message: 'upstream rate limited: too many requests', status: 429 }, 'credit-rl-1')
  ok('⑩b 明确是限流的报文不触发积分查询（限流换模型，换号拿到的是同一条 hold）',
    rateLimitAction?.kind !== 'retry' && creditRequests.length === 0,
    JSON.stringify({ action: rateLimitAction, requests: creditRequests }))

  // (7) 停用的 0 积分账号不能连坐：渠道包按 provider 返回全部账号（含停用），若直接拿
  // 它和「可用账号数」比，pool-disabled 上 3 个账号里 2 个可用、其中 1 个 0 积分，
  // 一旦把停用的那个也算进来就会凑成「全都 0 积分」而放弃换号——真实池却还有可用账号。
  clearMarks('pool-disabled')
  creditStub.set('pool-disabled', [
    bal('pool-disabled-1', 0),   // 停用账号：它的积分与换号无关
    bal('pool-disabled-2', 0),   // 可用但没钱
    bal('pool-disabled-3', 700), // 可用且有钱：换号应该换到它
  ])
  const disabledAction = await handoffOn('pool-disabled', { code: 'QUOTA_EXCEEDED', message: '积分不足', status: 402 }, 'credit-disabled-1')
  ok('⑩b 停用的 0 积分账号不算进「可用账号没钱」（照样换号，不误判成整池没钱）',
    disabledAction?.kind === 'retry', JSON.stringify(disabledAction))
  ok('⑩b 停用的账号不写跳过标记（它本来就不参与选号）',
    marksOf('pool-disabled-1', 'm1') === undefined,
    `mark=${marksOf('pool-disabled-1', 'm1') ?? '未写'}`)
  ok('⑩b 换号换到可用且有钱的那个账号（它只按失败冷却，不像 0 积分账号那样被跳过一整天）',
    bjHourOf(marksOf('pool-disabled-2', 'm1') ?? 0) === '08:00'
      && Number.isFinite(marksOf('pool-disabled-3', 'm1'))
      && marksOf('pool-disabled-3', 'm1') - Date.now() <= 90_000,
    JSON.stringify({ zero: bjHourOf(marksOf('pool-disabled-2', 'm1') ?? 0), paid: Math.round(((marksOf('pool-disabled-3', 'm1') ?? 0) - Date.now()) / 1000) + 's' }))

  clearMarks('pool-zero', 'pool-allzero', 'pool-err', 'pool-mixed', 'pool-q429', 'pool-rl', 'pool-disabled')
  ctx.get = baseGetBeforeCredit
  globalThis.fetch = baseFetchBeforeCredit
}
await api('POST', '/failed/reset', {})

// ⑪ dsh-codearts：分辨「可以重建账号池」与「billion-context 拒绝转发签名请求」
let restartCalls = 0
let codeartsRegistered = true
/** 假的 /api/codearts/status 应答；每个用例改写它 */
let codeartsStatus = { usage: { slots: [] } }
let providersHubRestarts = 0
const fakeLoader = {
  *entries() {
    // Providers Hub 排在前面：旧实现用 includes('dsh-codearts') 匹配会先命中它
    // （旧包名 dsh-codearts-auth 以 dsh-codearts 开头），把「重建账号池」打在错误的实例上
    // （真正的 codearts 池仍是死的）。现在按包名精确匹配，命中的是 llm-codearts；
    // 两种包名都可能出现在已装 profile 里，所以两条都摆上。
    yield { options: { id: 'codearts-auth', name: 'dsh-providers-hub' }, fiber: { uid: 6, async restart() { providersHubRestarts += 1 } } }
    yield { options: { id: 'codearts-auth', name: 'dsh-codearts-auth' }, fiber: { uid: 9, async restart() { providersHubRestarts += 1 } } }
    yield { options: { id: 'llm-codearts', name: 'dsh-codearts' }, fiber: { uid: 7, async restart() { restartCalls += 1 } } }
    yield { options: { id: 'other', name: 'some-other-plugin' }, fiber: { uid: 8, async restart() { throw new Error('不该重启这个') } } }
  },
}
const baseGet = ctx.get.bind(ctx)
const baseFetch = globalThis.fetch   // 即 ⑩ 之前装的桩
ctx.get = (name) => {
  if (name === 'loader') return fakeLoader
  if (name === 'llm') return { listProviders: () => codeartsRegistered ? [{ id: 'p', name: 'P' }, { id: 'codearts', name: 'CodeArts' }] : [{ id: 'p', name: 'P' }] }
  return baseGet(name)
}
// 插件用 fetch 读 codearts 状态接口；离线自检里换成可控应答，绝不发真实请求。
globalThis.fetch = async (url) => {
  if (String(url).includes('/api/codearts/status')) {
    return { ok: true, async json() { return codeartsStatus } }
  }
  return { ok: false, async json() { return {} } }
}

const poolEmptyMsg = 'codearts 当前没有可用账号（全部被禁用或冷却中），请稍后重试'
// ⑩ 已把 codearts 标成当日失败（那是它对真实上游错误的正确处置）；清掉再验 ⑪。
await api('POST', '/failed/reset', { provider: 'codearts', model: 'm1' })

/** 跑一次 codearts 失败，返回插件给宿主的动作 */
async function failOnCodearts(sessionId, failure, provider = 'codearts') {
  const a = makeAgent(sessionId, {}, 'm1')
  agents.push(a)
  await api('POST', '/session-group', { sessionId, groupId: 'g2', mode: 'route' })
  a.status = 'running'
  const act = await errHandler({ agent: a, turn: 1, provider, failure }, () => Promise.resolve(undefined))
  a.status = 'idle'
  return act
}
const lastLogFor = async (sessionId) => (await api('GET', '/status')).body.failureLog.find(f => f.sessionId === sessionId)

// B 类：池里账号被停用，但不是签名问题 → 重启条目即可
codeartsStatus = { usage: { slots: [
  { id: 'a1', state: 'disabled', detail: 'upstream 401' },
  { id: 'a2', state: 'disabled', detail: 'upstream 401' },
] } }
const reviveAction = await failOnCodearts('codearts-pool-1', { code: 'RATE_LIMIT', status: 429, message: poolEmptyMsg })
ok('⑪ 池被停用（非签名）时重启 dsh-codearts 条目', restartCalls === 1, `restartCalls=${restartCalls}`)
ok('⑪ 重建账号池成功后返回 retry（同一步重试，不换模型）', reviveAction?.kind === 'retry', JSON.stringify(reviveAction))
ok('⑪ 诊断记录 codearts-retry', (await lastLogFor('codearts-pool-1'))?.outcome === 'codearts-retry', JSON.stringify(await lastLogFor('codearts-pool-1')))
ok('⑪ 未把可自愈的池状态写成「模型当日失败」',
  !(await api('GET', '/status')).body.failed.some(f => f.provider === 'codearts'))

// A 类：billion-context 拒绝转发签名请求 → 重启没有任何用，也不能重试
const resignDetail = JSON.stringify({ error: { type: 'signed_request_requires_resign', code: 'bili_resign_unavailable' } })
codeartsStatus = { usage: { slots: [
  { id: 'a1', state: 'disabled', detail: resignDetail },
  { id: 'a2', state: 'disabled', detail: resignDetail },
] } }
const blockedAction = await failOnCodearts('codearts-signature-1', { code: 'RATE_LIMIT', status: 429, message: poolEmptyMsg })
ok('⑪ 签名中间层拒绝时不重启（重启救不了）', restartCalls === 1, `restartCalls=${restartCalls}`)
ok('⑪ 签名中间层拒绝时不返回 retry（避免对注定失败的链路反复重试）', blockedAction?.kind !== 'retry', JSON.stringify(blockedAction))
// 拒签之后仍要走分组路由，所以这一轮的**最后**一条诊断是 switched；
// 拒签本身的诊断是它前面那条。断言要看「记过没有」，不能假定它是最后一条。
const blockedLog = (await api('GET', '/status')).body.failureLog
  .find(f => f.sessionId === 'codearts-signature-1' && f.outcome === 'codearts-signature-blocked')
ok('⑪ 诊断记录 codearts-signature-blocked 并给出修法',
  blockedLog?.outcome === 'codearts-signature-blocked'
  && (String(blockedLog.detail ?? '').includes('billion-context') || String(blockedLog.detail ?? '').includes('重签')),
  JSON.stringify(blockedLog))
ok('⑪ 拒签后仍然换模型（不再因为拒签就停住整个会话）',
  (await lastLogFor('codearts-signature-1'))?.outcome === 'capacity-switched',
  JSON.stringify(await lastLogFor('codearts-signature-1')))

// 池状态读不到（接口不可达）时按未知处理，不盲目重启
globalThis.fetch = async () => ({ ok: false, async json() { return {} } })
const unknownAction = await failOnCodearts('codearts-unknown-1', { code: 'RATE_LIMIT', status: 429, message: poolEmptyMsg })
ok('⑪ 池状态不可读时不盲目重启也不 retry', restartCalls === 1 && unknownAction?.kind !== 'retry',
  `restartCalls=${restartCalls} action=${JSON.stringify(unknownAction) ?? 'undefined'}`)
ok('⑪ 诊断记录 codearts-unrecoverable', (await lastLogFor('codearts-unknown-1'))?.outcome === 'codearts-unrecoverable',
  JSON.stringify(await lastLogFor('codearts-unknown-1')))

// /status 回传现场快照，界面能据此直接告诉用户该怎么办
globalThis.fetch = baseFetch
await api('POST', '/status')
const heal = (await api('GET', '/status')).body.codeartsSelfHeal
ok('⑪ /status 回传 codeartsSelfHeal 现场快照',
  heal && typeof heal.loaderAvailable === 'boolean' && typeof heal.blockedBySignature === 'boolean',
  JSON.stringify(heal))

// ⑫ 并发打满（capped）不能当成「账号故障」去重启，必须落给分组路由。
//    这正是用户报的「选了路由，但模型报错没有正确路由」：旧判定只数 disabled/cooling，
//    capped 不计，于是既不自愈也不换模型，直接把它们当成不可恢复放弃。
globalThis.fetch = async (url) => {
  if (String(url).includes('/api/codearts/status')) {
    return { ok: true, async json() { return codeartsStatus } }
  }
  return { ok: false, async json() { return {} } }
}
await api('POST', '/failed/reset', { provider: 'codearts', model: 'm1' })
restartCalls = 0
// 两个账号都没坏，只是并发满：active 达到 max，state=capped
codeartsStatus = { usage: { slots: [
  { id: 'a1', active: 2, max: 2, state: 'capped', detail: 'upstream session cap hit' },
  { id: 'a2', active: 2, max: 2, state: 'capped', detail: 'upstream session cap hit' },
] } }
const cappedAction = await failOnCodearts('codearts-capped-1', { code: 'soft_rate', status: 429, message: poolEmptyMsg })
ok('⑫ 并发打满时绝不重启账号池（重启只会打断在跑的请求）', restartCalls === 0, `restartCalls=${restartCalls}`)
ok('⑫ 并发打满时照常进分组路由（换模型，而不是放弃）',
  (await lastLogFor('codearts-capped-1'))?.outcome === 'capacity-switched',
  JSON.stringify(await lastLogFor('codearts-capped-1')))
ok('⑫ 并发打满不算不可恢复（action 不是被 codearts 分支拦下的 undefined）',
  cappedAction?.kind !== 'retry', JSON.stringify(cappedAction))
const cappedDiag = (await api('GET', '/status')).body.codeartsSelfHeal.lastDiagnosis
ok('⑫ 诊断给出 capped 而非 unknown', cappedDiag?.kind === 'capped', JSON.stringify(cappedDiag))

// ⑫b 并发类失败必须**临时**处置：写短冷却，不写当日失败。
//     这是用户报的「触发到模型并发时，临时切换到路由中其他模型」的核心契约。
const cappedStatus = (await api('GET', '/status')).body
ok('⑫b 并发失败不写进当日失败列表（否则一整天不参与路由）',
  !cappedStatus.failed.some(f => f.provider === 'codearts' && f.model === 'm1'),
  JSON.stringify(cappedStatus.failed))
const cooldownRow = cappedStatus.capacityCooldowns.find(c => c.key === 'codearts/m1')
ok('⑫b 并发失败写进 capacityCooldowns（短冷却）',
  cooldownRow !== undefined && cooldownRow.until > Date.now(), JSON.stringify(cooldownRow))
ok('⑫b capacityCooldowns 带可读原因',
  typeof cooldownRow?.reason === 'string' && cooldownRow.reason.length > 0, JSON.stringify(cooldownRow))
ok('⑫b 记录会话被从原模型临时换走（provider/model 是原模型）',
  (() => {
    const sw = cappedStatus.capacitySwitches.find(s => s.sessionId === 'codearts-capped-1')
    return sw?.provider === 'codearts' && sw?.model === 'm1'
  })(), JSON.stringify(cappedStatus.capacitySwitches))
ok('⑫b /status 回传并发三参数（冷却/排队超时/回切保护）',
  typeof cappedStatus.capacityCooldownMs === 'number'
  && typeof cappedStatus.concurrencyQueueTimeoutMs === 'number'
  && typeof cappedStatus.capacitySwitchRevertMs === 'number',
  JSON.stringify({
    cooldown: cappedStatus.capacityCooldownMs,
    queueTimeout: cappedStatus.concurrencyQueueTimeoutMs,
    revert: cappedStatus.capacitySwitchRevertMs,
  }))
// 冷却中的模型必须被排除出路由候选：这才是「临时切换到组内其它模型」的实际效果。
// 用一个同时含 codearts/m1 与 p/m5 的分组验证（g2 里没有 codearts/m1）。
await api('POST', '/groups', { id: 'gk', name: 'GK', models: [
  { provider: 'codearts', model: 'm1', priority: 1 },
  { provider: 'p', model: 'm5', priority: 2 },
] })
await api('POST', '/capacity/reset', {})
await api('POST', '/failed/reset', {})
const kSwitch = await (async () => {
  const a = makeAgent('capacity-pick-1', {}, 'm1')
  agents.push(a)
  await api('POST', '/session-group', { sessionId: 'capacity-pick-1', groupId: 'gk', mode: 'route' })
  a.status = 'running'
  const act = await errHandler({ agent: a, turn: 1, provider: 'codearts', failure: { code: 'soft_rate', status: 429, message: poolEmptyMsg } }, () => Promise.resolve(undefined))
  a.status = 'idle'
  return act
})()
const kSwitchLog = await lastLogFor('capacity-pick-1')
ok('⑫b 并发满时切到组内下一个模型（而不是原地不动）',
  kSwitchLog?.outcome === 'capacity-switched' && String(kSwitchLog.detail).includes('p/m5'),
  JSON.stringify(kSwitchLog))
ok('⑫b 并发满时不返回 retry（同一步重试仍会用同一个满模型）',
  kSwitch?.kind !== 'retry', JSON.stringify(kSwitch))
const kStatus = (await api('GET', '/status')).body
const kRow = kStatus.groups.find(g => g.id === 'gk')?.models?.find(m => m.provider === 'codearts' && m.model === 'm1')
ok('⑫b /status 的分组条目带 capacityCooldown（界面可显示冷却中）',
  kRow?.capacityCooldown !== null && typeof kRow?.capacityCooldown?.until === 'number',
  JSON.stringify(kRow))
// 冷却期内组内挑选必须避开它，直接命中 p/m5
ok('⑫b 冷却期内再挑一次仍然避开它', (() => {
  const pick = kStatus.activeModels.find(m => m.sessionId === 'capacity-pick-1')
  return pick?.provider === 'p' && pick?.model === 'm5'
})(), JSON.stringify(kStatus.activeModels))
await api('POST', '/capacity/reset', {})
await api('POST', '/failed/reset', {})
ok('⑫b 手动解除并发冷却后回到候选',
  (await api('GET', '/status')).body.capacityCooldowns.every(c => c.key !== 'codearts/m1'))
await api('POST', '/failed/reset', { provider: 'p', model: 'm1' })

// ── ㊶ 归属看前缀、记账看裸名：同名的两条路由不能被认成同一个插件 ──────────
// 六前缀之后，同一个裸名会有多个插件的路由（ofm-qoder 与 caa-qoder）。失败处置里
// 有两处按「归属」分流，必须看前缀：
//   · codearts 账号池自愈（重启 dsh-codearts 条目）只属于 ca- 与裸 codearts；
//     caa-codearts 是 Providers Hub 的路由，重启 dsh-codearts 救不了它。
//   · Our Free Model 的换号只属于 ofm- 与裸 id；ca-/caa- 的账号由各自的插件管。
// 之前这里把 provider 先剥成裸名再判归属，前缀信息全丢，两条判据都退化成「按裸名
// 猜」——caa-codearts 会被当成 dsh-codearts 的池故障，去重启一个无关的实例。
await api('POST', '/failed/reset', {})
await api('POST', '/capacity/reset', {})
restartCalls = 0
providersHubRestarts = 0
// 池子读得到「账号被停用」，所以 codearts 分支会真的走重建分支
codeartsStatus = { usage: { slots: [
  { id: 'a1', state: 'disabled', detail: 'upstream 401' },
] } }
// Providers Hub 的路由（caa-codearts）失败：不该去重启 dsh-codearts 的条目
const caaAction = await failOnCodearts('caa-pool-1', { code: 'RATE_LIMIT', status: 429, message: poolEmptyMsg }, 'caa-codearts')
const caaOutcome = (await lastLogFor('caa-pool-1'))?.outcome
ok('㊶ caa-codearts 的失败不进 dsh-codearts 的自愈分支（那是别人的账号池）',
  !String(caaOutcome ?? '').startsWith('codearts-'),
  `outcome=${caaOutcome}`)
ok('㊶ caa-codearts 的失败不重启任何条目（既不 dsh-codearts 也不 Providers Hub）',
  restartCalls === 0 && providersHubRestarts === 0,
  `restartCalls=${restartCalls} providersHubRestarts=${providersHubRestarts}`)
ok('㊶ caa-codearts 的失败落进分组路由，不返回 retry（重试对 Providers Hub 无意义）',
  caaAction?.kind !== 'retry', JSON.stringify(caaAction))

// 同一个名字、同一句话，但属于 dsh-codearts 自己（ca-codearts）：照旧走自愈分支
// （自愈本身有没有重启条目取决于 30s 冷却，这里只守「进了哪条分支」）
const caPrefixedAction = await failOnCodearts('ca-pool-1', { code: 'RATE_LIMIT', status: 429, message: poolEmptyMsg }, 'ca-codearts')
const caOutcome = (await lastLogFor('ca-pool-1'))?.outcome
ok('㊶ ca-codearts 的失败照旧进 dsh-codearts 的自愈分支（与裸 codearts 同一条路径）',
  String(caOutcome ?? '').startsWith('codearts-'),
  `outcome=${caOutcome}`)
ok('㊶ 自愈只重启 dsh-codearts，绝不重启 Providers Hub（按包名精确匹配）',
  providersHubRestarts === 0, `providersHubRestarts=${providersHubRestarts}`)

// 换号只属于 Our Free Model：caa- 前缀的路由不走 OFM 的账号池。
// 用 'caa-pool-p'（裸名 pool-p，池里真有两个可用账号）做这个用例：裸名不在排除名单里，
// 所以只要前缀被提前剥掉，它就会真的换号——这条断言因此能抓住「剥前缀后判归属」。
const poolCallsBefore = poolCalls.length
const caaHandoffAction = await failOnCodearts('caa-handoff-1', { code: 'QUOTA_EXCEEDED', message: '额度用尽', status: 403 }, 'caa-pool-p')
ok('㊶ caa- 路由的失败不触发 Our Free Model 的换号（账号不归它管）',
  poolCalls.length === poolCallsBefore && caaHandoffAction?.kind !== 'retry',
  JSON.stringify({ action: caaHandoffAction, calls: poolCalls.slice(poolCallsBefore) }))
await api('POST', '/failed/reset', {})
await api('POST', '/capacity/reset', {})

// ⑬ 模型并发上限：按模型（全局）配置生效，且 llm/stream 闸门按它判满并当场交给路由换模型。
await api('POST', '/failed/reset', { provider: 'codearts', model: 'm1' })
await api('POST', '/groups', { id: 'gc', name: 'GC', models: [
  { provider: 'pc', model: 'mc', priority: 1 },
] })
// 并发以模型为单位配置；分组条目上的 concurrency 不再生效
const concSet = await api('POST', '/model-concurrency', { provider: 'pc', model: 'mc', concurrency: 1 })
ok('⑬ POST /model-concurrency 生效', concSet.status === 200 && concSet.body?.concurrency === 1,
  JSON.stringify(concSet.body))
const gcStatus = (await api('GET', '/status')).body.groups.find(g => g.id === 'gc')
ok('⑬ 分组条目回传生效的并发上限', gcStatus?.models?.[0]?.concurrency === 1, JSON.stringify(gcStatus?.models?.[0]))
ok('⑬ /status.modelConcurrency 带按模型配置',
  (await api('GET', '/status')).body.modelConcurrency?.['pc/mc'] === 1,
  JSON.stringify((await api('GET', '/status')).body.modelConcurrency))
ok('⑬ 分组条目回传当前 inflight',
  typeof gcStatus?.models?.[0]?.inflight === 'number', JSON.stringify(gcStatus?.models?.[0]))
// 同一模型出现在第二个分组时，上限仍然来自按模型的配置，不随分组漂移
await api('POST', '/groups', { id: 'gc2', name: 'GC2', models: [
  { provider: 'pc', model: 'mc', priority: 1 },
] })
const gc2Status = (await api('GET', '/status')).body.groups.find(g => g.id === 'gc2')
ok('⑬ 同一模型在其它分组沿用同一上限', gc2Status?.models?.[0]?.concurrency === 1,
  JSON.stringify(gc2Status?.models?.[0]))
// 清除覆盖后回落到 defaultConcurrency（本用例默认 0 = 不限 → null）
const concCleared = await api('POST', '/model-concurrency', { provider: 'pc', model: 'mc', concurrency: null })
ok('⑬ 清除覆盖后回落默认（不限）',
  concCleared.status === 200 && concCleared.body?.concurrency === null && concCleared.body?.effective === null,
  JSON.stringify(concCleared.body))
ok('⑬ 非法并发值被拒绝',
  (await api('POST', '/model-concurrency', { provider: 'pc', model: 'mc', concurrency: -3 })).status === 400)
// 恢复 1，供后面的闸门与看板断言使用
await api('POST', '/model-concurrency', { provider: 'pc', model: 'mc', concurrency: 1 })
// 直接驱动 llm/stream 闸门：并发已满时第二个流不再排队等槽，而是当场以 CAPACITY_TIMEOUT
// 收尾——宿主把它当一次失败交给 agent/request-error，本插件据此换到组内空闲模型。
const streamHandler = handlers.getAll('llm/stream').at(-1)
ok('⑬ 插件注册了 llm/stream（并发闸门与速度采样挂在这里）', typeof streamHandler === 'function',
  `listeners=${handlers.getAll('llm/stream').length}`)
/** 造一个可控的假流：yield 几个 delta 与 usage，再由 releaseFlag 决定何时结束 */
function fakeStream(gate) {
  return (async function* () {
    yield { type: 'text-delta', index: 0, text: 'hel' }
    yield { type: 'text-delta', index: 0, text: 'lo' }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 8 } }
    if (gate !== undefined) await gate
    yield { type: 'finish', reason: 'stop' }
  })()
}
const gateA = Promise.withResolvers()
const outA = []
const outB = []
let bCalledUpstream = false
const iterA = await streamHandler({ provider: 'pc', model: 'mc', messages: [] }, () => fakeStream(gateA.promise))
const iterB = await streamHandler({ provider: 'pc', model: 'mc', messages: [] }, () => {
  bCalledUpstream = true
  return fakeStream()
})
// gate 由测试外部放开；流自己绝不 resolve 自己的 gate（否则会自我死锁）。
const finishedA = (async () => { for await (const c of iterA) outA.push(c.type) })()
const finishedB = (async () => { for await (const c of iterB) outB.push(c) })()
await new Promise(r => setTimeout(r, 40))
// 第二个流在闸门里就被判失败：唯一一个 chunk 是 finish(error)，没有首字、没有 usage。
ok('⑬ 并发=1 时第二个流不再排队，当场以 CAPACITY_TIMEOUT 失败（满了就换模型）',
  outB.length === 1 && outB[0]?.type === 'finish' && outB[0]?.reason?.kind === 'error'
  && outB[0]?.reason?.failure?.code === 'CAPACITY_TIMEOUT',
  `outB=${JSON.stringify(outB)}`)
ok('⑬ 满了就不再去上游（不占着连接空等首字）', bCalledUpstream === false)
ok('⑬ 第一个流不受第二个流失败影响（还没跑完）', outA.includes('finish') === false, `outA=${JSON.stringify(outA)}`)
const cappedRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pc' && r.model === 'mc')
// 记进采样是为了看板能说明「为什么切了」；只记成功会让满槽失败变成看不见的空白。
ok('⑬ 满槽失败记进采样（看板看得见原因，不冒充成功）',
  cappedRow?.lastErrorCode === 'CAPACITY_TIMEOUT',
  JSON.stringify({ lastErrorCode: cappedRow?.lastErrorCode, okSamples: cappedRow?.okSamples }))
gateA.resolve()
await Promise.all([finishedA, finishedB])
ok('⑬ 第一个流完整透传（闸门不改写 chunk）',
  outA.join(',') === 'text-delta,text-delta,usage,finish', `outA=${outA.join(',')}`)
// 闸门放开后再跑一次成功调用：上面那条满槽失败不是成功样本，而 ⑰/⑱/⑲ 的 token 累计
// 需要两个成功样本（这是这次改动与之前唯一的行为差别）。
const openGate = Promise.withResolvers()
const iterOpen = await streamHandler({ provider: 'pc', model: 'mc', messages: [] }, () => fakeStream(openGate.promise))
openGate.resolve()
for await (const _c of iterOpen) { /* 只为补一个成功样本 */ }

// ⑬b 未配置并发上限的模型：不排队，但「当前并发」照样计数（数据看板要显示它）
//     上限与计数是两件事：limit=0 只意味着「不排队」，不是「不统计」。
//     这一条盯的正是那个曾经把计数整段跳过的早退分支。
await api('POST', '/groups', { id: 'gu', name: 'GU', models: [
  { provider: 'pu', model: 'mu', priority: 1 },
] })
const guRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pu' && r.model === 'mu')
ok('⑬b 未配置上限：看板行 concurrency 为 null（不限）但 inflight 仍是数字',
  guRow?.concurrency === null && typeof guRow?.inflight === 'number' && guRow.inflight === 0,
  JSON.stringify(guRow && { concurrency: guRow.concurrency, inflight: guRow.inflight, queued: guRow.queued }))
const looseA = Promise.withResolvers()
const looseB = Promise.withResolvers()
const iterU1 = await streamHandler({ provider: 'pu', model: 'mu', messages: [] }, () => fakeStream(looseA.promise))
const iterU2 = await streamHandler({ provider: 'pu', model: 'mu', messages: [] }, () => fakeStream(looseB.promise))
const outU1 = []
const outU2 = []
const doneU1 = (async () => { for await (const c of iterU1) outU1.push(c.type) })()
const doneU2 = (async () => { for await (const c of iterU2) outU2.push(c.type) })()
await new Promise(r => setTimeout(r, 40))
ok('⑬b 不限上限时两个流同时拿到首字（没有排队）', outU1.length > 0 && outU2.length > 0,
  `outU1=${JSON.stringify(outU1)} outU2=${JSON.stringify(outU2)}`)
const liveRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pu' && r.model === 'mu')
ok('⑬b 不限上限的模型进行中计数跟着流走（此刻 2）',
  liveRow?.inflight === 2 && liveRow?.queued === 0,
  JSON.stringify({ inflight: liveRow?.inflight, queued: liveRow?.queued }))
const liveStatus = (await api('GET', '/status')).body.groups.find(g => g.id === 'gu')?.models?.[0]
ok('⑬b /status 也报出进行中计数（不只有上限的模型才有）',
  liveStatus?.concurrency === null && liveStatus?.inflight === 2,
  JSON.stringify({ concurrency: liveStatus?.concurrency, inflight: liveStatus?.inflight }))
// ⑭b 实时总速度：借 ⑬b 的两路并发窗口读它，因为这一格问的正是「此刻在跑的请求加起来多快」。
//     它不是历史 P50（那两个数回答的不是同一个问题），所以必须在流还没结束时才有值。
ok('⑭b 有流在跑时行上带活跃区间合计速度 aggregateTps > 0',
  typeof liveRow?.aggregateTps === 'number' && liveRow.aggregateTps > 0,
  JSON.stringify({ aggregateTps: liveRow?.aggregateTps }))
looseA.resolve()
looseB.resolve()
await Promise.all([doneU1, doneU2])
const afterRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pu' && r.model === 'mu')
ok('⑬b 流结束后计数归零（不会只涨不落）',
  afterRow?.inflight === 0 && afterRow?.queued === 0,
  JSON.stringify({ inflight: afterRow?.inflight, queued: afterRow?.queued }))
// 实时值必须跟着流消失：留着会让看板一直显示一个不动的数，比空着更容易误读。
ok('⑭b 流结束后合计速度回到 null（不留一个不动的数）',
  afterRow?.aggregateTps === null, JSON.stringify({ aggregateTps: afterRow?.aggregateTps }))
ok('⑬b 两个流都完整透传（无上限这条路也不改写 chunk）',
  outU1.join(',') === 'text-delta,text-delta,usage,finish'
  && outU2.join(',') === 'text-delta,text-delta,usage,finish',
  `outU1=${outU1.join(',')} outU2=${outU2.join(',')}`)
// ⑭c 活跃区间合计：分母必须是「这批请求共同的活跃区间」，不是每个请求各算各的时长。
//     构造一个「很早就产出、之后一直没动静」的请求 A 和一个「刚开始、一口气吐很多」的
//     请求 B：A 已静默 600ms，B 的字符是在最近几十毫秒里出的。若各请求各算各的时长
//     （旧口径），B 会被算成上万 tok/s 的瞬时值；用共同区间作分母，读数就是
//     (A+B 的总字符) ÷ 4 ÷ 区间秒数，量级在千级。
const holdLateA = Promise.withResolvers()
const holdLateB = Promise.withResolvers()
async function* charStream(text, gate) {
  yield { type: 'text-delta', text }
  await gate
  yield { type: 'finish', reason: 'stop' }
}
const iterLateA = await streamHandler({ provider: 'pu', model: 'mu', messages: [] }, () => charStream('aaaa', holdLateA.promise))
const doneLateA = (async () => { for await (const _c of iterLateA) { /* 保持活跃 */ } })()
await new Promise(r => setTimeout(r, 600))
const iterLateB = await streamHandler({ provider: 'pu', model: 'mu', messages: [] }, () => charStream('b'.repeat(4000), holdLateB.promise))
const doneLateB = (async () => { for await (const _c of iterLateB) { /* 保持活跃 */ } })()
await new Promise(r => setTimeout(r, 60))
const lateRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pu' && r.model === 'mu')
ok('⑭c 合计速度的分母是共同活跃区间（刚起步的请求不会虚高）',
  typeof lateRow?.aggregateTps === 'number' && lateRow.aggregateTps > 200 && lateRow.aggregateTps < 8000,
  JSON.stringify({ aggregateTps: lateRow?.aggregateTps }))
holdLateA.resolve()
holdLateB.resolve()
await Promise.all([doneLateA, doneLateB])
await api('DELETE', '/groups/gu')

// ⑭d 默认并发（面板级设置）：改一次对「所有没有单独设上限的模型」生效，并且落进 settings.json。
//     出厂值来自 config；界面覆盖存 settings.json，重启后仍在。0 是合法上限（不限），
//     所以「没设置」只能用 null 表示，不能用 0 冒充——否则清空界面输入框会变成「设成不限」。
await api('POST', '/groups', { id: 'gdef', name: 'GDEF', models: [
  { provider: 'pd', model: 'md', priority: 1 },
  { provider: 'pd', model: 'md2', priority: 2 },
] })
const dflBefore = (await api('GET', '/status')).body
ok('⑭d 默认并发未覆盖时跟随 config 出厂值',
  dflBefore.settings?.defaultConcurrency === null
  && dflBefore.defaultConcurrency === dflBefore.configDefaultConcurrency,
  JSON.stringify({ settings: dflBefore.settings?.defaultConcurrency, eff: dflBefore.defaultConcurrency, cfg: dflBefore.configDefaultConcurrency }))
const dflRowBefore = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pd' && r.model === 'md')
ok('⑭d 没设默认并发时模型不限（concurrency 为 null）', dflRowBefore?.concurrency === null,
  JSON.stringify({ concurrency: dflRowBefore?.concurrency }))
const dflSet = await api('POST', '/settings', { defaultConcurrency: 1 })
const dflAfter = (await api('GET', '/status')).body
const dflRowAfter = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pd' && r.model === 'md')
ok('⑭d 设了默认并发后，没单独配置的模型立刻按它算',
  dflSet.status === 200 && dflAfter.defaultConcurrency === 1
  && dflAfter.settings?.defaultConcurrency === 1 && dflRowAfter?.concurrency === 1,
  JSON.stringify({ status: dflSet.status, eff: dflAfter.defaultConcurrency, row: dflRowAfter?.concurrency }))
// 闸门认的是同一个生效值：默认 1 时第二个流也当场判满，交给人去换模型。
const holdDefault = Promise.withResolvers()
const iterDef = await streamHandler({ provider: 'pd', model: 'md', messages: [] }, () => fakeStream(holdDefault.promise))
const doneDef = (async () => { for await (const _c of iterDef) { /* 占住唯一的槽 */ } })()
await new Promise(r => setTimeout(r, 30))
const outDef2 = []
const iterDef2 = await streamHandler({ provider: 'pd', model: 'md', messages: [] }, () => fakeStream())
for await (const c of iterDef2) outDef2.push(c)
ok('⑭d 默认并发同样会被闸门判满（超了立刻交给路由，不排队）',
  outDef2.length === 1 && outDef2[0]?.type === 'finish' && outDef2[0]?.reason?.failure?.code === 'CAPACITY_TIMEOUT',
  JSON.stringify(outDef2))
holdDefault.resolve()
await doneDef
ok('⑭d 非法默认并发被拒绝',
  (await api('POST', '/settings', { defaultConcurrency: -1 })).status === 400)
const dflCleared = await api('POST', '/settings', { defaultConcurrency: null })
const dflClearedStatus = (await api('GET', '/status')).body
const dflRowCleared = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pd' && r.model === 'md')
ok('⑭d 清空后回落 config 出厂值（模型重新不限）',
  dflCleared.status === 200 && dflClearedStatus.settings?.defaultConcurrency === null
  && dflClearedStatus.defaultConcurrency === dflClearedStatus.configDefaultConcurrency
  && dflRowCleared?.concurrency === null,
  JSON.stringify({ settings: dflClearedStatus.settings?.defaultConcurrency, eff: dflClearedStatus.defaultConcurrency, row: dflRowCleared?.concurrency }))
await api('DELETE', '/groups/gdef')

// ⑬c 并发满了换模型，不排队（这条盯的是「不要排队」的终点，不只是闸门那一刻）
//     闸门立刻判失败只是第一步：这次失败要真的变成「临时切到组内其它模型」；而整组都满
//     时必须等槽位释放再切，不能就此判死——否则「不排队」就变成了「直接失败」。
await api('POST', '/groups', { id: 'gcap', name: 'GCAP', models: [
  { provider: 'pcx', model: 'mx', priority: 1 },
  { provider: 'pcx', model: 'mx2', priority: 2 },
] })
await api('POST', '/model-concurrency', { provider: 'pcx', model: 'mx', concurrency: 1 })
await api('POST', '/model-concurrency', { provider: 'pcx', model: 'mx2', concurrency: 1 })
// 顺序很关键：会话先绑组（此刻 mx 空着，所以落在 priority 1 的 mx），再把 mx 占满。
// 反过来做就成了「会话本来就在 mx2 上，却收到一条 mx 的满分失败」——那不是要验的场景。
const a = makeAgent('cap-switch-1', {}, 'mx')
agents.push(a)
await api('POST', '/session-group', { sessionId: 'cap-switch-1', groupId: 'gcap', mode: 'route' })
const routedTo = switchOf('cap-switch-1')
const holdMx = Promise.withResolvers()
const iterMx = await streamHandler({ provider: 'pcx', model: 'mx', messages: [] }, () => fakeStream(holdMx.promise))
const drainMx = (async () => { for await (const _c of iterMx) { /* 只为占住槽位 */ } })()
await new Promise(r => setTimeout(r, 30))
{
  const mxRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pcx' && r.model === 'mx')
  ok('⑬c 会话先绑到组的首选模型（它是后面失败的模型）', routedTo === 'mx', JSON.stringify({ routedTo }))
  ok('⑬c 先占满 mx（1/1），组内还剩 mx2 空着', mxRow?.inflight === 1, JSON.stringify({ inflight: mxRow?.inflight }))
  a.status = 'running'
  const startedAt = Date.now()
  await errHandler({ agent: a, turn: 1, provider: 'pcx',
    failure: { code: 'CAPACITY_TIMEOUT', message: 'pcx/mx 的并发已满（1/1），立刻换组内其它模型' } },
    () => Promise.resolve(undefined))
  const elapsedMs = Date.now() - startedAt
  a.status = 'idle'
  const log = await lastLogFor('cap-switch-1')
  // 不是原地重试同一个满模型，而是换到空闲的兄弟——这才是「临时切到其他模型」。
  ok('⑬c 并发满了临时切到组内空闲的兄弟模型',
    log?.outcome === 'capacity-switched' && switchOf('cap-switch-1') === 'mx2',
    JSON.stringify({ outcome: log?.outcome, model: switchOf('cap-switch-1') }))
  ok('⑬c 有兄弟可用时立刻切，没在任何地方等槽', elapsedMs < 1000, `elapsedMs=${elapsedMs}`)
  for (const fn of handlers.getAll('agent/status')) fn({ agent: a, status: 'idle' })
  await Promise.resolve()
  ok('⑬c 切换后照样排一条续跑（换了模型，话得接着说）',
    followups.some(f => f.id === 'cap-switch-1'), JSON.stringify(followups.map(f => f.id)))
}
holdMx.resolve()
await drainMx

// ⑬c 续：整组都满 → 等槽位释放（concurrencyQueueTimeoutMs 只管这一段），而不是判死
const holdMxAgain = Promise.withResolvers()
const holdMx2 = Promise.withResolvers()
const iterMxA = await streamHandler({ provider: 'pcx', model: 'mx', messages: [] }, () => fakeStream(holdMxAgain.promise))
const iterMx2 = await streamHandler({ provider: 'pcx', model: 'mx2', messages: [] }, () => fakeStream(holdMx2.promise))
const drainMxA = (async () => { for await (const _c of iterMxA) { /* 占住 */ } })()
const drainMx2 = (async () => { for await (const _c of iterMx2) { /* 占住 */ } })()
await new Promise(r => setTimeout(r, 30))
{
  const pcxRows = (await api('GET', '/metrics')).body.rows.filter(r => r.provider === 'pcx')
  const rowOf = (name) => pcxRows.find(r => r.model === name)
  ok('⑬c 组内两个模型都占满（各自 1/1）',
    rowOf('mx')?.inflight === 1 && rowOf('mx2')?.inflight === 1,
    JSON.stringify(pcxRows.map(r => ({ m: r.model, i: r.inflight, q: r.queued }))))
  const a = makeAgent('cap-wait-1', {}, 'mx')
  agents.push(a)
  await api('POST', '/session-group', { sessionId: 'cap-wait-1', groupId: 'gcap', mode: 'route' })
  a.status = 'running'
  const waiting = errHandler({ agent: a, turn: 1, provider: 'pcx',
    failure: { code: 'CAPACITY_TIMEOUT', message: 'pcx/mx 的并发已满（1/1），立刻换组内其它模型' } },
    () => Promise.resolve(undefined))
  await new Promise(r => setTimeout(r, 60))
  // 唯一能换过去的 mx2 也满 → 只能等它释放；看板上的 queued 就是这件事的读数。
  // 这一刻 errHandler 还没返回，所以这条断言证明的是「在等」，不是「等完失败了」。
  const waitingRows = (await api('GET', '/metrics')).body.rows.filter(r => r.provider === 'pcx')
  ok('⑬c 整组都满时不判死，转成等槽位（看板 queued≥1）',
    waitingRows.reduce((sum, r) => sum + (r.queued ?? 0), 0) >= 1,
    JSON.stringify(waitingRows.map(r => ({ m: r.model, i: r.inflight, q: r.queued }))))
  // 两个槽位一起放开：等的是哪一个都不影响「等到了就切」这件事，也避免用例自己死锁。
  holdMx2.resolve()
  holdMxAgain.resolve()
  await waiting
  a.status = 'idle'
  const log = await lastLogFor('cap-wait-1')
  const picks = appended.filter(e => e.id === 'cap-wait-1').map(e => e.data?.model)
  // 等到的那个模型必须真的换了人（不是原地不动），并且记成一次并发切换。
  ok('⑬c 槽位一释放就切过去（等到就是切，不是放弃）',
    log?.outcome === 'capacity-switched' && picks.at(-1) === 'mx2',
    JSON.stringify({ outcome: log?.outcome, picks }))
  const freedRows = (await api('GET', '/metrics')).body.rows.filter(r => r.provider === 'pcx')
  ok('⑬c 等到槽位后 queued 归零（等人这件事有始有终）',
    freedRows.every(r => (r.queued ?? 0) === 0), JSON.stringify(freedRows.map(r => ({ m: r.model, q: r.queued }))))
}
await Promise.all([drainMxA, drainMx2])
await api('POST', '/model-concurrency', { provider: 'pcx', model: 'mx', concurrency: null })
await api('POST', '/model-concurrency', { provider: 'pcx', model: 'mx2', concurrency: null })
await api('POST', '/capacity/reset', {})
await api('DELETE', '/groups/gcap')

// ⑬d 按会话占位：会话这一轮还在跑（哪怕两条流之间有工具调用的间隙），它占的那一格
//     不能还回去——否则间隙里别的会话会挤进来，等它回来时被「并发已满」赶到备用模型上。
//     这一整段直接驱动 llm/stream 闸门，用 options.sessionId（普通对话请求不带 purpose）
//     区分「会话本轮请求」与「辅助调用」。
await api('POST', '/groups', { id: 'gsh', name: 'GSH', models: [
  { provider: 'psh', model: 'sh', priority: 1 },
] })
await api('POST', '/model-concurrency', { provider: 'psh', model: 'sh', concurrency: 1 })
const shRow = async () => (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'psh' && r.model === 'sh')
const drainStream = async (it) => { const out = []; for await (const c of it) out.push(c); return out }
{
  // 会话 hold-1 进入 running，发第一笔请求；流跑完后（模拟「这一步结束了，下去跑工具」）
  // 它那一格必须**仍在**——这是整段的关键前置。
  const hold1 = makeAgent('hold-1', {}, 'sh')
  hold1.status = 'running'
  agents.push(hold1)
  const iter1 = await streamHandler({ provider: 'psh', model: 'sh', sessionId: 'hold-1', messages: [] },
    () => fakeStream())
  const out1 = await drainStream(iter1)
  ok('⑬d 会话本轮请求跑完一条流（正常收尾）',
    out1.map(c => c.type).join(',') === 'text-delta,text-delta,usage,finish', `out1=${out1.map(c => c.type).join(',')}`)
  ok('⑬d 流结束后会话仍占着那一格（跑工具的间隙不会被抢走）',
    (await shRow())?.inflight === 1, JSON.stringify({ inflight: (await shRow())?.inflight }))

  // 另一个会话此刻挤进来：同一个 1/1 的模型必须当场 CAPACITY_TIMEOUT，且不去上游。
  const other1 = makeAgent('other-1', {}, 'sh')
  other1.status = 'running'
  agents.push(other1)
  let otherUpstream = false
  const iterOther = await streamHandler({ provider: 'psh', model: 'sh', sessionId: 'other-1', messages: [] },
    () => { otherUpstream = true; return fakeStream() })
  const outOther = await drainStream(iterOther)
  ok('⑬d 另一个会话在间隙里抢不到：当场 CAPACITY_TIMEOUT（不排队、不占着连接）',
    outOther.length === 1 && outOther[0]?.reason?.failure?.code === 'CAPACITY_TIMEOUT' && otherUpstream === false,
    `outOther=${JSON.stringify(outOther.map(c => c.type))} upstream=${otherUpstream}`)

  // 同一个会话本轮的第二笔请求（第二步）是重入：不重复计数、也不被判满。
  const iter1b = await streamHandler({ provider: 'psh', model: 'sh', sessionId: 'hold-1', messages: [] },
    () => fakeStream())
  const out1b = await drainStream(iter1b)
  ok('⑬d 同一会话本轮第二笔请求是重入（不被自己的占位判满）',
    out1b.map(c => c.type).join(',') === 'text-delta,text-delta,usage,finish' && (await shRow())?.inflight === 1,
    `out1b=${out1b.map(c => c.type).join(',')} inflight=${(await shRow())?.inflight}`)

  // 该会话的辅助调用（带 purpose）打在同一条路由上：搭现成的格子，不另占、也不失败。
  const iterAux = await streamHandler({ provider: 'psh', model: 'sh', sessionId: 'hold-1', purpose: 'compaction', messages: [] },
    () => fakeStream())
  const outAux = await drainStream(iterAux)
  ok('⑬d 同会话辅助调用（如压缩）搭现成占位，不被自己的格判满',
    outAux.map(c => c.type).join(',') === 'text-delta,text-delta,usage,finish' && (await shRow())?.inflight === 1,
    `outAux=${outAux.map(c => c.type).join(',')} inflight=${(await shRow())?.inflight}`)

  // 会话回到 idle：这一轮结束，那一格才还回去。此后另一个会话就能占到了。
  hold1.status = 'idle'
  for (const fn of handlers.getAll('agent/status')) fn({ agent: hold1, status: 'idle' })
  ok('⑬d 会话回到 idle 后占位释放（归零）', (await shRow())?.inflight === 0,
    JSON.stringify({ inflight: (await shRow())?.inflight }))
  const iterFree = await streamHandler({ provider: 'psh', model: 'sh', sessionId: 'other-1', messages: [] },
    () => fakeStream())
  const outFree = await drainStream(iterFree)
  ok('⑬d 释放后另一个会话占得到（不再被判满）',
    outFree.map(c => c.type).join(',') === 'text-delta,text-delta,usage,finish' && (await shRow())?.inflight === 1,
    `outFree=${outFree.map(c => c.type).join(',')} inflight=${(await shRow())?.inflight}`)

  // 会话被销毁（子代理跑完、会话关掉）时即使没走 idle 边沿也要把占位还回去。
  other1.status = 'idle'
  for (const fn of handlers.getAll('agent/disposed')) fn({ agent: other1 })
  ok('⑬d 会话销毁时占位一并释放（agent/disposed）', (await shRow())?.inflight === 0,
    JSON.stringify({ inflight: (await shRow())?.inflight }))
}
await api('POST', '/model-concurrency', { provider: 'psh', model: 'sh', concurrency: null })
await api('DELETE', '/groups/gsh')

// ⑭ 数据看板：首字延迟与输出速度
const metrics = (await api('GET', '/metrics')).body
ok('⑭ /metrics 返回分组内模型的看板行', Array.isArray(metrics?.rows) && metrics.rows.length > 0,
  `rows=${metrics?.rows?.length}`)
const mcRow = metrics.rows.find(r => r.provider === 'pc' && r.model === 'mc')
ok('⑭ 看板行带首字延迟与速度字段',
  mcRow !== undefined && 'ttftP50' in mcRow && 'tpsP50' in mcRow && 'samples' in mcRow,
  JSON.stringify(mcRow))
ok('⑭ 采集到了样本（两次调用）', mcRow?.samples >= 2, `samples=${mcRow?.samples}`)
ok('⑭ 首字延迟是正数（毫秒）', typeof mcRow?.ttftP50 === 'number' && mcRow.ttftP50 >= 0, `ttftP50=${mcRow?.ttftP50}`)
ok('⑭ 输出速度按 usage.outputTokens 算出正数（token/s）',
  typeof mcRow?.tpsP50 === 'number' && mcRow.tpsP50 > 0, `tpsP50=${mcRow?.tpsP50}`)
ok('⑭ 看板行同时带并发现场（上限/占用/排队）',
  mcRow?.concurrency === 1 && typeof mcRow?.inflight === 'number' && typeof mcRow?.queued === 'number',
  JSON.stringify({ concurrency: mcRow?.concurrency, inflight: mcRow?.inflight, queued: mcRow?.queued }))
ok('⑭ 未采集过的模型也有行（样本 0，字段为 null）', (() => {
  const empty = metrics.rows.find(r => r.samples === 0)
  return empty !== undefined && empty.ttftP50 === null && empty.tpsP50 === null
})(), JSON.stringify(metrics.rows.find(r => r.samples === 0)))

// ⑮ 日期筛选：按北京时间整天，在 Host 侧筛（区间内的分位数与合计要在同一批样本上算）
const bjDay = (offsetDays) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(Date.now() + offsetDays * 86_400_000))
const today = bjDay(0)
const tomorrow = bjDay(1)
const longAgo = bjDay(-30)
// 今天：mc 有刚才那两次采样
const todayMetrics = (await api('GET', `/metrics?since=${today}&until=${today}`)).body
const todayRow = todayMetrics.rows.find(r => r.provider === 'pc' && r.model === 'mc')
ok('⑮ 今天区间包含今天的采样', todayRow?.samples >= 2, JSON.stringify(todayRow && { s: todayRow.samples }))
// 只筛未来：一条都没有
const futureMetrics = (await api('GET', `/metrics?since=${tomorrow}`)).body
const futureRow = futureMetrics.rows.find(r => r.provider === 'pc' && r.model === 'mc')
ok('⑮ 区间外没有样本时 samples=0、分位数为 null',
  futureRow?.samples === 0 && futureRow?.ttftP50 === null && futureRow?.tpsP50 === null,
  JSON.stringify(futureRow && { s: futureRow.samples, t: futureRow.ttftP50 }))
// 一个覆盖很久以前到很久以后的区间：仍包含今天的采样
const wideMetrics = (await api('GET', `/metrics?since=${longAgo}&until=${tomorrow}`)).body
const wideRow = wideMetrics.rows.find(r => r.provider === 'pc' && r.model === 'mc')
ok('⑮ 宽区间仍包含今天采样', wideRow?.samples >= 2, JSON.stringify(wideRow && { s: wideRow.samples }))
ok('⑮ 只给 since 也生效（until 开放）',
  (await api('GET', `/metrics?since=${today}`)).body.rows.find(r => r.provider === 'pc' && r.model === 'mc')?.samples >= 2)
ok('⑮ /metrics 回显筛选区间',
  (() => {
    const w = todayMetrics.window
    return w?.since === today && w?.until === today
  })(), JSON.stringify(todayMetrics.window))
ok('⑮ 非法日期被忽略，等价于不筛',
  (await api('GET', '/metrics?since=not-a-date')).body.rows.find(r => r.provider === 'pc' && r.model === 'mc')?.samples >= 2)
ok('⑮ 不传日期时 window 为 null（表示未筛选）',
  (await api('GET', '/metrics')).body.window?.null === undefined && (await api('GET', '/metrics')).body.window?.since === null)

// ⑯ 请求被拒（输入超长 / 按参数拒绝）也必须正确路由：
//    这类 400 换号无效、原地重试也无效，唯一有效的是换模型；而且不能把它写成
//    「当日失败」——模型本身没坏，只是这条请求超过它的上限。
const rejectedMsg = 'workbuddy 上游失败：请求被上游拒绝（http 400）（code 11115，requestId 7dec406a）。'
  + 'prompt is too long (upstream code 11115)。本次输入加上历史对话超过了模型上限。请精简内容、删掉大附件，或新建任务。'
  + '该请求被上游按参数拒绝：与网络、账号、额度都无关，换账号也不会改变结果，请按上面的提示调整后重试'
await api('POST', '/failed/reset', {})
// 该会话绑到只有一个别的模型的组，便于断言「换到了谁」
await api('POST', '/groups', { id: 'gr', name: 'GR', models: [
  { provider: 'p', model: 'm1', priority: 1 },
  { provider: 'p', model: 'm2', priority: 2 },
] })
const rejAgent = makeAgent('rejected-1', {}, 'm1')
agents.push(rejAgent)
await api('POST', '/session-group', { sessionId: 'rejected-1', groupId: 'gr', mode: 'route' })
rejAgent.status = 'running'
const rejAction = await errHandler(
  { agent: rejAgent, turn: 1, provider: 'p', failure: { code: 'client', status: 400, message: rejectedMsg } },
  () => Promise.resolve(undefined),
)
rejAgent.status = 'idle'
const rejLog = await lastLogFor('rejected-1')
ok('⑯ 请求被拒时照常进分组路由（而不是原地不动）',
  rejLog?.outcome === 'rejected-switched', JSON.stringify(rejLog))
ok('⑯ 换到了组内下一个模型',
  String(rejLog?.detail ?? '').includes('p/m2'), JSON.stringify(rejLog))
ok('⑯ 请求被拒不返回 retry（同一步重试还是同一个超限模型）',
  rejAction?.kind !== 'retry', JSON.stringify(rejAction))
ok('⑯ 请求被拒不写「当日失败」（模型没坏，只是这条请求太大）',
  !(await api('GET', '/status')).body.failed.some(f => f.provider === 'p' && f.model === 'm1'),
  JSON.stringify((await api('GET', '/status')).body.failed))
ok('⑯ 请求被拒不走换账号（换号改变不了上下文上限）',
  !(await api('GET', '/status')).body.failureLog.some(
    f => f.sessionId === 'rejected-1' && f.outcome === 'account-handoff'))

// ⑯b 同一个超限模型不能被下一轮又选回来（否则每次续跑都白烧一次上游请求）。
//     它没被标记当日失败，只能靠「本轮已试过」名单排除；组内没有别的可用模型时
//     应当明确报 no-target，而不是回到原模型再失败一次。
await api('POST', '/groups', { id: 'gr2', name: 'GR2', models: [
  { provider: 'p', model: 'm9', priority: 1 },
] })
const soloAgent = makeAgent('rejected-solo', {}, 'm9')
agents.push(soloAgent)
await api('POST', '/session-group', { sessionId: 'rejected-solo', groupId: 'gr2', mode: 'route' })
soloAgent.status = 'running'
await errHandler(
  { agent: soloAgent, turn: 1, provider: 'p', failure: { code: 'client', status: 400, message: rejectedMsg } },
  () => Promise.resolve(undefined),
)
soloAgent.status = 'idle'
ok('⑯b 组内只剩同一个超限模型时报 no-target（不回到它再失败一次）',
  (await lastLogFor('rejected-solo'))?.outcome === 'no-target',
  JSON.stringify(await lastLogFor('rejected-solo')))

// ⑯c 纯文本没有超限字样、只是普通网关 400：仍按「真失败」处理（不被误判）
await api('POST', '/failed/reset', {})
const plainAgent = makeAgent('plain400', {}, 'm1')
agents.push(plainAgent)
await api('POST', '/session-group', { sessionId: 'plain400', groupId: 'gr', mode: 'route' })
plainAgent.status = 'running'
await errHandler(
  { agent: plainAgent, turn: 1, provider: 'p', failure: { code: 'client', status: 400, message: 'bad gateway request shape' } },
  () => Promise.resolve(undefined),
)
plainAgent.status = 'idle'
ok('⑯c 普通 400 仍按当日失败处理（阈值不过宽）',
  (await api('GET', '/status')).body.failed.some(f => f.provider === 'p' && f.model === 'm1'),
  JSON.stringify((await api('GET', '/status')).body.failed))
await api('POST', '/failed/reset', {})

// ⑰ token 用量：入/出分别累加，且只统计适配器报了 usage 的调用
const tokRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pc' && r.model === 'mc')
ok('⑰ 看板行带 token 汇总字段',
  tokRow !== undefined && 'inTokens' in tokRow && 'outTokens' in tokRow && 'tokenSamples' in tokRow,
  JSON.stringify(tokRow && { i: tokRow.inTokens, o: tokRow.outTokens, n: tokRow.tokenSamples }))
// fakeStream 每次吐 input 10 / output 8；成功的两跑 = ⑬ 的 A 与紧接着那次补跑（B 被闸门判满、没有 usage）
ok('⑰ 输入 token 是区间内累加值（10×2）', tokRow?.inTokens === 20, `in=${tokRow?.inTokens}`)
ok('⑰ 输出 token 是区间内累加值（8×2）', tokRow?.outTokens === 16, `out=${tokRow?.outTokens}`)
ok('⑰ tokenSamples 只数带 usage 的样本', tokRow?.tokenSamples >= 2, `n=${tokRow?.tokenSamples}`)
const emptyTokRow = (await api('GET', '/metrics')).body.rows.find(r => r.samples === 0)
ok('⑰ 没采样过的模型 token 为 0 而不是 null（sum of nothing）',
  emptyTokRow !== undefined && emptyTokRow.inTokens === 0 && emptyTokRow.outTokens === 0
  && emptyTokRow.tokenSamples === 0, JSON.stringify(emptyTokRow))

// ⑱ 采样落盘：看板数据必须跨重启保留
//     追加式日志（一行一条）+ 写盘线程，所以没有 1.5s 防抖：给线程几十毫秒即可。
await new Promise(r => setTimeout(r, 400))
const metricsPath = join(dir, 'metrics.jsonl')
ok('⑱ 采样写进了 dataDir/metrics.jsonl', existsSync(metricsPath), metricsPath)
/** 把日志还原成 `key -> 样本数组`：首行快照 + 其后逐条追加。 */
const readLogRows = () => {
  const out = {}
  if (!existsSync(metricsPath)) return out
  for (const line of readFileSync(metricsPath, 'utf8').split('\n')) {
    if (line === '') continue
    const row = JSON.parse(line)
    if (row.snapshot === true) {
      for (const [k, list] of Object.entries(row.samples ?? {})) (out[k] ??= []).push(...list)
      continue
    }
    (out[row.k] ??= []).push(row.s)
  }
  return out
}
/**
 * 把 `key -> 样本数组` 整份写成快照行（等价于旧版整份覆写）。
 * 追加行随之丢弃——历史仍然只有这一份，不会翻倍。
 * @param {Record<string, any[]>} rows 桶键 -> 样本数组。
 * @returns {void}
 */
const writeLogRows = (rows) => {
  writeFileSync(metricsPath, `${JSON.stringify({ v: 3, snapshot: true, samples: rows })}\n`, 'utf8')
}
const onDisk = readLogRows()
ok('⑱ 落盘内容按 provider/model 分组，且带 token 字段',
  (onDisk?.['pc/mc']?.length ?? 0) >= 2
  && onDisk['pc/mc'].every(s => 'inTokens' in s && 'outTokens' in s)
  && onDisk['pc/mc'].some(s => s.inTokens === 10 && s.outTokens === 8),
  JSON.stringify(onDisk?.['pc/mc']?.slice(-2)))
// 模拟重启：用同一个 dataDir 重新 apply 一次，历史样本应被读回
const ctx2 = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
let routeHandler2 = null
ctx2.get = baseGet
ctx2.on = ctx.on
ctx2.inject = (_n, cb) => cb({
  webServer: { register(spec) { routeHandler2 = spec.handler; return () => {} } },
  effect() {}, interval() { return () => {} },
})
applyTwice(ctx2, { dataDir: dir })
const res2 = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
const req2 = new EventEmitter()
req2.method = 'GET'; req2.url = '/api/model-failover/metrics'
routeHandler2(req2, res2)
req2.emit('end')
await new Promise(r => setTimeout(r, 30))
const restarted = JSON.parse(res2.body || '{}').rows?.find(r => r.provider === 'pc' && r.model === 'mc')
ok('⑱ 重启后样本仍在（samples/token 都能读回）',
  restarted?.samples >= 2 && restarted?.inTokens === 20 && restarted?.outTokens === 16,
  JSON.stringify(restarted && { s: restarted.samples, i: restarted.inTokens, o: restarted.outTokens }))
ok('⑱ 重启后首字与速度分位数也在', typeof restarted?.tpsP50 === 'number' && typeof restarted?.ttftP50 === 'number',
  JSON.stringify(restarted && { t: restarted.tpsP50, f: restarted.ttftP50 }))

// ⑲ 采样不设条数上限：历史全部保留，统计不被「最近 N 条」偷换
//     造超过旧上限（200）的调用次数，看板行数必须一条不少地累加。
const BULK = 220
const beforeBulk = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pc' && r.model === 'mc')
const beforeSamples = beforeBulk?.samples ?? 0
// 带 usage 的样本数另算：闸门判满的那次失败样本没有 token，不能算进 10/8 的倍数里。
const beforeTokenSamples = beforeBulk?.tokenSamples ?? 0
for (let i = 0; i < BULK; i++) {
  // 逐条串行：并发上限是 1，并发跑会在闸门里排队
  const iter = await streamHandler({ provider: 'pc', model: 'mc', messages: [] }, () => fakeStream())
  for await (const _chunk of iter) { /* 消费完整个流，触发采样 */ }
}
const bulkMetrics = (await api('GET', '/metrics')).body
const bulkRow = bulkMetrics.rows.find(r => r.provider === 'pc' && r.model === 'mc')
ok('⑲ 超过 200 条也不裁剪，样本数等于实际调用次数',
  bulkRow?.samples === beforeSamples + BULK,
  `before=${beforeSamples} after=${bulkRow?.samples} expect=${beforeSamples + BULK}`)
ok('⑲ /metrics 不再声明每模型条数上限（sampleLimit 为 null）',
  bulkMetrics.sampleLimit === null, `sampleLimit=${JSON.stringify(bulkMetrics.sampleLimit)}`)
ok('⑲ token 合计按全部样本累加（不是最近 200 条）',
  bulkRow?.inTokens === 10 * (beforeTokenSamples + BULK)
  && bulkRow?.outTokens === 8 * (beforeTokenSamples + BULK),
  JSON.stringify({ i: bulkRow?.inTokens, o: bulkRow?.outTokens, n: bulkRow?.samples }))
await new Promise(r => setTimeout(r, 400))
ok('⑲ 全量样本也照样落盘（重启后能读回同样条数）', (() => {
  const saved = readLogRows()
  return Array.isArray(saved?.['pc/mc']) && saved['pc/mc'].length >= beforeSamples + BULK
})(), 'ok')

// ── ⑳ 看板排序的持久化（settings.metricsSort） ─────────────────────────────
//     排序存在宿主侧的 settings.json，而不是浏览器的 localStorage：刷新页面、
//     换个浏览器、换台机器看到的都是同一份；坏值必须回落成默认序，不能让插件带病启动。
const sortDefault = (await api('GET', '/status')).body.settings
ok('⑳ 初始没有记忆的排序（默认序）', sortDefault.metricsSort === null, JSON.stringify(sortDefault))
const sortSaved = await api('POST', '/settings', { metricsSort: { key: 'tps', dir: 'desc' } })
ok('⑳ 点表头后排序被存下（key + dir）',
  sortSaved.body.settings?.metricsSort?.key === 'tps' && sortSaved.body.settings?.metricsSort?.dir === 'desc',
  JSON.stringify(sortSaved.body.settings?.metricsSort))
ok('⑳ 排序落盘到 settings.json（这是跨重启保留的前提）',
  JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).metricsSort?.key === 'tps')
ok('⑳ 认不出的列名回落成默认序（旧值不该带病启动）',
  (await api('POST', '/settings', { metricsSort: { key: 'nope', dir: 'desc' } })).body.settings?.metricsSort === null)
ok('⑳ 显式传 null 也合法（用户退回默认序）',
  (await api('POST', '/settings', { metricsSort: null })).body.settings?.metricsSort === null)
ok('⑳ 方向只认 desc，其余一律 asc（界面只有两态）',
  (await api('POST', '/settings', { metricsSort: { key: 'rate', dir: 'sideways' } })).body.settings?.metricsSort?.dir === 'asc')
ok('⑳ 非对象排序值也回落成默认序（数组/字符串都不算）',
  (await api('POST', '/settings', { metricsSort: 'tps' })).body.settings?.metricsSort === null)
await api('POST', '/settings', { metricsSort: { key: 'tokens', dir: 'desc' } })

// 模拟重启：新 ctx 读同一份 settings.json，上次的排序必须还在
const ctx3 = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
let routeHandler3 = null
ctx3.get = baseGet
ctx3.on = ctx.on
ctx3.inject = (_n, cb) => cb({
  webServer: { register(spec) { routeHandler3 = spec.handler; return () => {} } },
  effect() {}, interval() { return () => {} },
})
applyTwice(ctx3, { dataDir: dir })
const res3 = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
const req3 = new EventEmitter()
req3.method = 'GET'; req3.url = '/api/model-failover/status'
routeHandler3(req3, res3)
req3.emit('end')
await new Promise(r => setTimeout(r, 30))
const restoredSort = JSON.parse(res3.body || '{}').settings?.metricsSort
ok('⑳ 重启后仍是上次的排序（用户刷新页面不用重排）',
  restoredSort?.key === 'tokens' && restoredSort?.dir === 'desc', JSON.stringify(restoredSort))

// ── ㉑ 历史 token 用量：看板大字不随日期筛选变化 ────────────────────────────
const allTok = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pc' && r.model === 'mc')
ok('㉑ 看板行带「历史 token 用量」三个字段',
  allTok !== undefined && 'lifetimeInTokens' in allTok && 'lifetimeOutTokens' in allTok && 'lifetimeTokenSamples' in allTok,
  JSON.stringify(allTok && { i: allTok.lifetimeInTokens, o: allTok.lifetimeOutTokens, n: allTok.lifetimeTokenSamples }))
ok('㉑ 不加筛选时历史用量与区间合计一致（口径自洽）',
  allTok?.lifetimeInTokens === allTok?.inTokens && allTok?.lifetimeOutTokens === allTok?.outTokens,
  JSON.stringify({ li: allTok?.lifetimeInTokens, i: allTok?.inTokens, lo: allTok?.lifetimeOutTokens, o: allTok?.outTokens }))
const emptyWin = (await api('GET', '/metrics?since=1990-01-01&until=1990-01-02')).body.rows.find(r => r.provider === 'pc' && r.model === 'mc')
ok('㉑ 换到没有样本的区间：区间内用量归零（副行参考所选区间）',
  emptyWin !== undefined && emptyWin.samples === 0 && emptyWin.inTokens === 0 && emptyWin.outTokens === 0,
  JSON.stringify(emptyWin && { s: emptyWin.samples, i: emptyWin.inTokens, o: emptyWin.outTokens }))
ok('㉑ 但历史用量原地不动（大字说的是「一共用掉多少」）',
  emptyWin?.lifetimeInTokens === allTok?.lifetimeInTokens && emptyWin?.lifetimeOutTokens === allTok?.lifetimeOutTokens,
  JSON.stringify(emptyWin && { li: emptyWin.lifetimeInTokens, lo: emptyWin.lifetimeOutTokens }))
ok('㉑ 历史 token 样本数也不随筛选变化',
  emptyWin?.lifetimeTokenSamples === allTok?.lifetimeTokenSamples,
  JSON.stringify({ a: emptyWin?.lifetimeTokenSamples, b: allTok?.lifetimeTokenSamples }))

// ── ㉒ 按看板当前排序重设路由优先级 ────────────────────────────────────────
await api('POST', '/groups', { id: 'go', name: 'GO', models: [
  { provider: 'p', model: 'm1', priority: 1 },
  { provider: 'p', model: 'm2', priority: 2 },
  { provider: 'p', model: 'm3', priority: 3 },
] })
const groupOf = async (id) => (await api('GET', '/groups')).body.groups.find(g => g.id === id)
const prioOf = (g, model) => g.models.find(m => m.model === model)?.priority ?? null

const reordered = await api('POST', '/groups/reorder-priority', { groupId: 'go', start: 10, order: [
  { provider: 'p', model: 'm3' }, { provider: 'p', model: 'm1' },
] })
ok('㉒ 按给定顺序从起始序号写回优先级',
  reordered.body.ok === true && reordered.body.start === 10 && reordered.body.applied === 2,
  JSON.stringify(reordered.body))
let goGroup = await groupOf('go')
ok('㉒ 顺序里第一个拿到起始序号，第二个 +1',
  prioOf(goGroup, 'm3') === 10 && prioOf(goGroup, 'm1') === 11,
  JSON.stringify({ m3: prioOf(goGroup, 'm3'), m1: prioOf(goGroup, 'm1') }))
ok('㉒ 没送进来的模型保持原优先级（排除无数据模型不会把它清空）', prioOf(goGroup, 'm2') === 2)
ok('㉒ 一次落盘：groups.json 里就是新值',
  JSON.parse(readFileSync(join(dir, 'groups.json'), 'utf8'))
    .find(g => g.id === 'go').models.find(m => m.model === 'm3').priority === 10)
ok('㉒ 起始序号可自定义（不传就默认 1）',
  (await api('POST', '/groups/reorder-priority', { groupId: 'go', order: [{ provider: 'p', model: 'm3' }] })).body.start === 1)

await api('POST', '/groups/reorder-priority', { groupId: 'go', start: 1, order: [
  { provider: 'p', model: 'm1' }, { provider: 'p', model: 'm1' }, { provider: 'p', model: 'mX' }, { provider: 'p', model: 'm2' },
] })
goGroup = await groupOf('go')
ok('㉒ 重复条目只认第一次、组外模型被忽略，序号仍然连续',
  prioOf(goGroup, 'm1') === 1 && prioOf(goGroup, 'm2') === 2,
  JSON.stringify({ m1: prioOf(goGroup, 'm1'), m2: prioOf(goGroup, 'm2') }))

const reorderBad = (body) => api('POST', '/groups/reorder-priority', body)
ok('㉒ start 越界被拒（挡住手改请求体写进来的天文数字）',
  (await reorderBad({ groupId: 'go', start: 0, order: [{ provider: 'p', model: 'm1' }] })).status === 400)
ok('㉒ start 非整数被拒',
  (await reorderBad({ groupId: 'go', start: 1.5, order: [{ provider: 'p', model: 'm1' }] })).status === 400)
ok('㉒ 空 order 被拒',
  (await reorderBad({ groupId: 'go', order: [] })).status === 400)
ok('㉒ 缺 groupId 被拒',
  (await reorderBad({ order: [{ provider: 'p', model: 'm1' }] })).status === 400)
ok('㉒ 分组不存在返回 404',
  (await reorderBad({ groupId: 'no-such-group', order: [{ provider: 'p', model: 'm1' }] })).status === 404)
ok('㉒ 全是组外模型时整批拒绝（不留半套优先级）',
  (await reorderBad({ groupId: 'go', order: [{ provider: 'p', model: 'mX' }] })).status === 400)

// ── ㉓ 一键测速 ────────────────────────────────────────────────────────────
//     probeModel 走 ctx.get('llm').stream。这里给假 llm 补一个受闸门控制的流，
//     好在「跑着的时候」验证并发保护与进度快照。
let probeGateRelease = null
const probeGate = new Promise(resolve => { probeGateRelease = resolve })
const probeStream = async function* () {
  await probeGate
  yield { type: 'text-delta', text: 'pong' }
  // 制造一点真实的首字→末字间隔：同一毫秒里算不出 tps
  await new Promise(r => setTimeout(r, 20))
  yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
const getBeforeProbe = ctx.get
ctx.get = (name) => {
  const svc = getBeforeProbe(name)
  if (name === 'llm') return Object.assign({}, svc, { stream: () => probeStream() })
  return svc
}
const waitNotRunning = async () => {
  for (let i = 0; i < 80; i++) {
    const snap = (await api('GET', '/speedtest')).body
    if (snap.running === false) return snap
    await new Promise(r => setTimeout(r, 25))
  }
  return (await api('GET', '/speedtest')).body
}

const startedProbe = await api('POST', '/speedtest', { models: [
  { provider: 'p', model: 'm1' }, { provider: 'p', model: 'm2' },
] })
ok('㉓ 启动测速立刻返回任务快照（不等测完：整组几十个模型扛不住一次请求）',
  startedProbe.status === 200 && startedProbe.body.total === 2 && startedProbe.body.running === true,
  JSON.stringify({ status: startedProbe.status, total: startedProbe.body.total, running: startedProbe.body.running }))
ok('㉓ 已在跑时不允许再起一个（并测会把首字延迟测成排队时间）',
  (await api('POST', '/speedtest', { models: [{ provider: 'p', model: 'm3' }] })).status === 409)
ok('㉓ GET 也能拿到进度（界面 1.5s 轮询这条）',
  (await api('GET', '/speedtest')).body.total === 2)

probeGateRelease()
const probeDone = await waitNotRunning()
ok('㉓ 测完 running=false 且 done=total',
  probeDone.running === false && probeDone.done === 2, JSON.stringify({ r: probeDone.running, d: probeDone.done }))
ok('㉓ 每个模型一行结果，带首字/速度/token',
  probeDone.results?.length === 2
  && probeDone.results.every(r => r.ok === true && typeof r.ttftMs === 'number' && typeof r.tps === 'number'
    && r.inTokens === 3 && r.outTokens === 2),
  JSON.stringify(probeDone.results?.map(r => ({ ok: r.ok, f: r.ttftMs, s: r.tps, i: r.inTokens, o: r.outTokens }))))
ok('㉓ 结果按 provider/model 对齐，界面据此在模型列挂副行',
  probeDone.results?.map(r => `${r.provider}/${r.model}`).sort().join(',') === 'p/m1,p/m2',
  JSON.stringify(probeDone.results?.map(r => `${r.provider}/${r.model}`)))

await api('POST', '/groups', { id: 'gs', name: 'GS', models: [
  { provider: 'p', model: 'm1', priority: 1 },
  { provider: 'p', model: 'm2', priority: 2, disabled: true },
] })
const probeByGroup = await api('POST', '/speedtest', { groupId: 'gs' })
ok('㉓ 按分组测速时跳过已禁用的模型（它在路由里根本不会被选中）',
  probeByGroup.status === 200 && probeByGroup.body.total === 1, JSON.stringify(probeByGroup.body))
await waitNotRunning()
ok('㉓ 没有可测模型时报 400（不是静默起一个空任务）',
  (await api('POST', '/speedtest', { models: [] })).status === 400)
ok('㉓ 连分组也不给时报 400', (await api('POST', '/speedtest', {})).status === 400)

// ── ㉗ 单模型测速 ──────────────────────────────────────────────────────────
//     「一键测速」测整组，但用户经常只想确认某一个模型（刚报错的、刚换号的、
//     甚至已经禁用的）。走的是同一个 models 清单入口，差别只在清单长度与
//     「显式点名的不排除禁用模型」。
const probeIdle = await api('GET', '/speedtest')
ok('㉗ 快照带 targets 清单（界面标「哪几行在测」只能靠它，刷新页面也靠它接上）',
  Array.isArray(probeIdle.body.targets) && probeIdle.body.targets.length === 1
  && probeIdle.body.targets[0].model === 'm1', JSON.stringify(probeIdle.body.targets))
const probeOne = await api('POST', '/speedtest', { models: [{ provider: 'p', model: 'm2' }] })
ok('㉗ 单个模型可以单独发起（total=1，不牵连整组）',
  probeOne.status === 200 && probeOne.body.total === 1 && probeOne.body.running === true,
  JSON.stringify({ s: probeOne.status, t: probeOne.body.total, r: probeOne.body.running }))
ok('㉗ 单模型任务的 targets 就是这一行',
  JSON.stringify(probeOne.body.targets) === JSON.stringify([{ provider: 'p', model: 'm2' }]),
  JSON.stringify(probeOne.body.targets))
// m2 在分组 gs 里是 disabled:true：按分组测会跳过它，单独点名要照测——
// 想单独点某一行的场景就是「它到底还通不通」，禁用状态不该挡掉这次排查。
const probeOneDone = await waitNotRunning()
ok('㉗ 单独点名的模型即使在分组里被禁用也照测',
  probeOneDone.results?.length === 1 && probeOneDone.results[0].model === 'm2'
  && probeOneDone.results[0].ok === true, JSON.stringify(probeOneDone.results))
ok('㉗ 单模型结果与整组同一份字段（首字/速度/token 都在），界面复用同一行渲染',
  probeOneDone.results?.[0]?.inTokens === 3 && probeOneDone.results?.[0]?.outTokens === 2
  && typeof probeOneDone.results?.[0]?.ttftMs === 'number',
  JSON.stringify(probeOneDone.results?.[0]))

  // ㉘ 缓存命中的 token 是输入的一部分：看板的大字必须把它算进去
  //     （DSH 的 usage 把 cacheReadTokens/cacheWriteTokens 拆开报，billed input
  //       = 三者之和；只看 inputTokens 会把命中缓存的那部分整段丢掉）。
  //     /metrics 只列分组里出现过的模型，所以先给它一个分组。
  await api('POST', '/groups', { id: 'gc', name: 'GC', models: [
    { provider: 'pc', model: 'cache-mc', priority: 1 },
  ] })
  const cacheStream = async function* () {
    yield { type: 'text-delta', text: 'hi' }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 8, cacheReadTokens: 400, cacheWriteTokens: 100 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  {
    const s = await streamHandler({ provider: 'pc', model: 'cache-mc' }, () => cacheStream())
    for await (const _c of s) { /* 只驱动，不改写 */ }
  }
  const cacheRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pc' && r.model === 'cache-mc')
  ok('㉘ 看板行带缓存命中的字段（输入拆分成未命中 + 命中 + 写入）',
    cacheRow !== undefined
    && cacheRow.cacheReadTokens === 400 && cacheRow.cacheWriteTokens === 100
    && cacheRow.inTokens === 10 && cacheRow.outTokens === 8,
    JSON.stringify(cacheRow && { i: cacheRow.inTokens, o: cacheRow.outTokens, r: cacheRow.cacheReadTokens, w: cacheRow.cacheWriteTokens }))
  ok('㉘ 历史 token 总用量含缓存命中（400 + 100 + 10 + 8）',
    cacheRow?.lifetimeInTokens === 10 && cacheRow?.lifetimeCacheReadTokens === 400 && cacheRow?.lifetimeCacheWriteTokens === 100,
    JSON.stringify(cacheRow && { li: cacheRow.lifetimeInTokens, lr: cacheRow.lifetimeCacheReadTokens, lw: cacheRow.lifetimeCacheWriteTokens }))
  // 区间筛选：缓存字段与其它 token 字段一起随窗口变化，历史字段原地不动
  const cacheEmpty = (await api('GET', '/metrics?since=1990-01-01&until=1990-01-02')).body.rows.find(r => r.provider === 'pc' && r.model === 'cache-mc')
  ok('㉘ 换到空区间：缓存字段随区间归零，但历史缓存用量原地不动',
    cacheEmpty?.cacheReadTokens === 0 && cacheEmpty?.cacheWriteTokens === 0
    && cacheEmpty?.lifetimeCacheReadTokens === 400 && cacheEmpty?.lifetimeCacheWriteTokens === 100,
    JSON.stringify(cacheEmpty && { r: cacheEmpty.cacheReadTokens, w: cacheEmpty.cacheWriteTokens, lr: cacheEmpty.lifetimeCacheReadTokens, lw: cacheEmpty.lifetimeCacheWriteTokens }))
  // 没有缓存字段的旧样本：缓存字段显示 0 而不是 null（与既有 inTokens/outTokens 口径一致）
  const legacyRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pc' && r.model === 'mc')
  ok('㉘ 没有缓存字段的调用：缓存字段显示 0（不拿 null 冒充未知，与 inTokens 口径一致）',
    legacyRow !== undefined && legacyRow.cacheReadTokens === 0 && legacyRow.cacheWriteTokens === 0,
    JSON.stringify(legacyRow && { r: legacyRow.cacheReadTokens, w: legacyRow.cacheWriteTokens }))

// ── ㊾ 记账键统一：看板行、采样桶、并发闸门按同一个「渠道裸 id + 模型」 ─────────
//     闸门与采样一直按裸 id 记（ofm-qoder → qoder），而 /metrics 旧版按分组条目原文
//     取键。装了前缀门面之后条目是 ofm-trae 这种，于是看板对这些行永远显示 0 次采样、
//     无首字/速度、inflight 恒为 0，并发上限也形同虚设。这一段把两个方向都钉住。
{
  // 让假 llm 的 stream 走真实链路（宿主里 llm.stream 就是 llm/stream 瀑布）：
  // 只有这样测速的那次往返才会经过闸门与采样，否则测的是一条不记账的旁路。
  const getBeforeProbeBlock = ctx.get
  const llmThroughGate = (name) => {
    const svc = getBeforeProbeBlock(name)
    if (name === 'llm') return Object.assign({}, svc, { stream: (options) => streamHandler(options, () => probeStream()) })
    return svc
  }

  // (a) 条目带前缀、调用也带前缀 → 落在同一行（旧版这里会是 0）
  // 用独立分组 id：⑫b 的 gk 还留在 groups 里，重名会让 POST /groups 多推一条同名分组，
  // 后面按 id 取那条时读到的是先加入的那条（分组条目完全不同）。
  await api('POST', '/groups', { id: 'gmf1', name: 'GMF1', models: [
    { provider: 'ofm-pk', model: 'mk1', priority: 1 },
  ] })
  await api('POST', '/model-concurrency', { provider: 'ofm-pk', model: 'mk1', concurrency: 1 })
  {
    const s = await streamHandler({ provider: 'ofm-pk', model: 'mk1', messages: [] }, () => fakeStream())
    for await (const _c of s) { /* 消费完整个流，触发采样 */ }
  }
  const prefixedRow = (await api('GET', '/metrics')).body.rows.find(r => r.model === 'mk1')
  ok('㊾ 条目与调用都是注册表 id（ofm-pk）：采样落在这一行上',
    prefixedRow !== undefined && prefixedRow.samples === 1 && prefixedRow.okSamples === 1
    && typeof prefixedRow.ttftP50 === 'number',
    JSON.stringify(prefixedRow && { s: prefixedRow.samples, t: prefixedRow.ttftP50 }))
  // 键是**路由身份**（写成 ofm-pk 就记 ofm-pk），不是剥掉前缀的裸名：caa-minimax 与
  // ofm-minimax 各有一份上限，共用一份就会互相卡住。
  ok('㊾ 并发上限按路由身份记进表里（写成 ofm-pk，键就是 ofm-pk/mk1）',
    (await api('GET', '/status')).body.modelConcurrency['ofm-pk/mk1'] === 1
    && (await api('GET', '/status')).body.groups.find(g => g.id === 'gmf1').models[0].concurrency === 1,
    JSON.stringify((await api('GET', '/status')).body.modelConcurrency))

  // (b) 条目写裸名、调用用带前缀的 id → 仍是同一行（反向方向）
  await api('POST', '/groups', { id: 'gmf2', name: 'GMF2', models: [
    { provider: 'pk', model: 'mk2', priority: 1 },
  ] })
  {
    const s = await streamHandler({ provider: 'ofm-pk', model: 'mk2', messages: [] }, () => fakeStream())
    for await (const _c of s) { /* 同上 */ }
  }
  const bareRow = (await api('GET', '/metrics')).body.rows.find(r => r.model === 'mk2')
  ok('㊾ 条目写裸 pk、调用用 ofm-pk：采样照样落在裸名那一行（记账键按裸 id）',
    bareRow !== undefined && bareRow.samples === 1 && bareRow.provider === 'pk',
    JSON.stringify(bareRow && { s: bareRow.samples, p: bareRow.provider }))

  // (c) 一行 = 一个渠道 + 一个模型：两个分组各挂同一条也只出一行，并列出两个分组
  await api('POST', '/groups', { id: 'gdup1', name: 'GDUP1', models: [
    { provider: 'ofm-pd', model: 'md1', priority: 1 },
  ] })
  await api('POST', '/groups', { id: 'gdup2', name: 'GDUP2', models: [
    { provider: 'pd', model: 'md1', priority: 1 },
  ] })
  const dupRows = (await api('GET', '/metrics')).body.rows.filter(r => r.model === 'md1')
  ok('㊾ 同渠道同模型挂在两个分组（一个带前缀一个裸名）只出一行',
    dupRows.length === 1, 'rows=' + JSON.stringify(dupRows.map(r => r.provider)))
  ok('㊾ 这一行带 groupNames / groups：界面据此显示「它属于哪几个分组」',
    Array.isArray(dupRows[0]?.groupNames) && dupRows[0].groupNames.length === 2
    && dupRows[0].groupNames.includes('GDUP1') && dupRows[0].groupNames.includes('GDUP2')
    && Array.isArray(dupRows[0]?.groups) && dupRows[0].groups.length === 2,
    JSON.stringify(dupRows[0] && { names: dupRows[0].groupNames, groups: dupRows[0].groups }))

  // (d) 测速也进采样，且带 probe 标记（界面据此说明「历史列里有 N 次是测速打出来的」）
  ctx.get = llmThroughGate
  const beforeProbeRow = (await api('GET', '/metrics')).body.rows.find(r => r.model === 'mk1')
  const probeStarted = await api('POST', '/speedtest', { models: [{ provider: 'ofm-pk', model: 'mk1' }] })
  const probeFinished = await waitNotRunning()
  ctx.get = getBeforeProbeBlock
  ok('㊾ 测速结果带实际命中的路由 route（界面据此显示「测的是哪条路由」）',
    probeStarted.status === 200 && probeFinished.results?.[0]?.route === 'ofm-pk',
    JSON.stringify(probeFinished.results?.[0] && { route: probeFinished.results[0].route, ok: probeFinished.results[0].ok }))
  const afterProbeRow = (await api('GET', '/metrics')).body.rows.find(r => r.model === 'mk1')
  ok('㊾ 测速的一次往返计入首字/速度统计（samples 比之前多 1）',
    afterProbeRow?.samples === (beforeProbeRow?.samples ?? 0) + 1,
    `before=${beforeProbeRow?.samples} after=${afterProbeRow?.samples}`)
  ok('㊾ /metrics 行带 probeSamples：界面能说清「其中几样本是测速」',
    afterProbeRow?.probeSamples === (beforeProbeRow?.probeSamples ?? 0) + 1,
    JSON.stringify({ p: afterProbeRow?.probeSamples }))
  await new Promise(r => setTimeout(r, 1800))
  ok('㊾ 测速样本落盘时带 probe 标记（老样本没有该字段 = 不是测速）', (() => {
    const saved = readLogRows()
    const list = saved['ofm-pk/mk1'] ?? []
    return list.filter(s => s.probe === true).length === 1
  })(), 'ok')

  // (e) 测速不被并发闸门拦截：并发 1 且已被占满时，测速仍要成功
  //     （一个正被会话打满的模型恰恰是用户最想确认的那一个）
  const holdGate = Promise.withResolvers()
  const holdIter = await streamHandler({ provider: 'ofm-pk', model: 'mk1', messages: [] }, () => fakeStream(holdGate.promise))
  const holdTask = (async () => { for await (const _c of holdIter) { /* 占着槽位不结束 */ } })()
  await new Promise(r => setTimeout(r, 30))
  ok('㊾ 先占满并发槽位（模拟会话把这个模型打满）',
    (await api('GET', '/status')).body.groups.find(g => g.id === 'gmf1').models[0].inflight === 1,
    JSON.stringify((await api('GET', '/status')).body.groups.find(g => g.id === 'gmf1').models[0]))
  ctx.get = llmThroughGate
  const probeUnderFull = await api('POST', '/speedtest', { models: [{ provider: 'ofm-pk', model: 'mk1' }] })
  const probeUnderFullDone = await waitNotRunning()
  ctx.get = getBeforeProbeBlock
  ok('㊾ 并发已满时测速仍然成功（闸门对测速放行，不判 CAPACITY_TIMEOUT）',
    probeUnderFull.status === 200 && probeUnderFullDone.results?.[0]?.ok === true,
    JSON.stringify(probeUnderFullDone.results?.[0] && {
      ok: probeUnderFullDone.results[0].ok, code: probeUnderFullDone.results[0].errorCode,
    }))
  holdGate.resolve()
  await holdTask
  await api('POST', '/model-concurrency', { provider: 'ofm-pk', model: 'mk1', concurrency: null })

  // (f) 历史样本桶**不跨路由合并**：两个插件各一条同名路由，各留各的样本、各出一行。
  //     旧版会把 caa-pmig/mig1 并进 ofm-pmig/mig1（那时记账键剥了前缀，两条共用一个桶），
  //     合并等于把一条链路的历史算到另一条头上——正是用户报的「两个模型数据没分开」。
  const savedNow = readLogRows()
  savedNow['ofm-pmig/mig1'] = [
    { ttftMs: 100, inTokens: 1, outTokens: 1, speedTps: 10, waitMs: 0, ok: true, errorCode: null, errorMessage: null, at: 1 },
    { ttftMs: 200, inTokens: 2, outTokens: 2, speedTps: 20, waitMs: 0, ok: true, errorCode: null, errorMessage: null, at: 2 },
  ]
  savedNow['caa-pmig/mig1'] = [
    { ttftMs: 300, inTokens: 3, outTokens: 3, speedTps: 30, waitMs: 0, ok: true, errorCode: null, errorMessage: null, at: 3 },
  ]
  // 裸名桶也塞一条：它是历史遗留（旧版记账一律剥成裸名），同一份数据不能算给两条
  // 路由，只能归裸名解析到的那条——这里的 llmStub 没注册任何 provider，解析不出前缀，
  // 所以裸名桶就是裸名条目自己的，带前缀的两行都读不到它。
  savedNow['pmig/mig1'] = [
    { ttftMs: 400, inTokens: 4, outTokens: 4, speedTps: 40, waitMs: 0, ok: true, errorCode: null, errorMessage: null, at: 4 },
  ]
  writeLogRows(savedNow)
  // 两条条目都建上：迁移用例的分组必须真的在 groups 里，否则 /metrics 根本不会列出这一行
  // （它只列分组里出现过的模型）。先建好，用完一起删。
  await api('POST', '/groups', { id: 'gmig', name: 'GMIG', models: [
    { provider: 'ofm-pmig', model: 'mig1', priority: 1 },
    { provider: 'caa-pmig', model: 'mig1', priority: 2 },
  ] })
  const mountAgain = () => {
    const c = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
    let handler = null
    c.get = getBeforeProbeBlock
    c.on = ctx.on
    c.inject = (_n, cb) => cb({
      webServer: { register(spec) { handler = spec.handler; return () => {} } },
      effect() {}, interval() { return () => {} },
    })
    applyTwice(c, { dataDir: dir })
    return handler
  }
  const readMetricsWith = async (handler) => {
    const res = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
    const req = new EventEmitter()
    req.method = 'GET'; req.url = '/api/model-failover/metrics'
    handler(req, res)
    req.emit('end')
    return JSON.parse((await waitBody(res)) || '{}').rows ?? []
  }
  const migRows = (await readMetricsWith(mountAgain())).filter(r => r.model === 'mig1')
  const migOf = (p) => migRows.find(r => r.provider === p)
  ok('㊾ 两条同名路由各占一行（看板据此把两条链路分开显示，不再并成一行）',
    migRows.length === 2, 'rows=' + JSON.stringify(migRows.map(r => r.provider + '=' + r.samples)))
  ok('㊾ 历史桶不跨路由合并：各读各的样本（2 条 / 1 条），裸名桶不重复计入',
    migOf('ofm-pmig')?.samples === 2 && migOf('caa-pmig')?.samples === 1,
    JSON.stringify(migRows.map(r => r.provider + '=' + r.samples)))
  ok('㊾ 每个桶内部按 at 升序（最近一次失败与分位数都按顺序取，顺序错了会读到更早的样本）', (() => {
    const asc = (a) => a.every((s, i) => i === 0 || s.at >= a[i - 1].at)
    return asc(savedNow['ofm-pmig/mig1']) && asc(savedNow['caa-pmig/mig1'])
  })(), 'ok')
  // 再挂一次：同键重复读回时按 at 升序并、不同键互不影响，样本数不会越迁越多
  const migAgain = (await readMetricsWith(mountAgain())).filter(r => r.model === 'mig1')
  ok('㊾ 再次启动不重复累加（同一份历史不会越迁越多）',
    migAgain.find(r => r.provider === 'ofm-pmig')?.samples === 2
    && migAgain.find(r => r.provider === 'caa-pmig')?.samples === 1,
    JSON.stringify(migAgain.map(r => r.provider + '=' + r.samples)))

  // (g) 反向兜底：条目写**带前缀**、历史桶却停在裸名（旧版记账一律剥前缀）时要能认领回来，
  //     否则升级后老模型在看板上集体变成「一次都没跑过」——metrics.json 里明明有几万条样本
  //     （真机 74 个桶里绝大多数是裸名键，条目全带前缀）。裸名桶只归「裸名此刻解析到的
  //     那条路由」（ownsBareBucket）：两条同名路由都在时谁都不认，历史不会被算两遍。
  savedNow['pq/mq1'] = [
    { ttftMs: 100, inTokens: 1, outTokens: 1, speedTps: 10, waitMs: 0, ok: true, errorCode: null, errorMessage: null, at: 1 },
    { ttftMs: 200, inTokens: 2, outTokens: 2, speedTps: 20, waitMs: 0, ok: true, errorCode: null, errorMessage: null, at: 2 },
  ]
  writeLogRows(savedNow)
  await api('POST', '/groups', { id: 'gmig2', name: 'GMIG2', models: [
    { provider: 'ofm-pq', model: 'mq1', priority: 1 },
    { provider: 'caa-pq', model: 'mq1', priority: 2 },
  ] })
  /** 按给定的注册表 id 列表挂一次插件，用来控制裸名解析到哪条路由 */
  const mountWithLlm = (ids) => {
    const c = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
    let handler = null
    c.get = (name) => (name === 'llm' ? { listProviders: () => ids.map(id => ({ id })) } : baseGet(name))
    c.on = ctx.on
    c.inject = (_n, cb) => cb({
      webServer: { register(spec) { handler = spec.handler; return () => {} } },
      effect() {}, interval() { return () => {} },
    })
    applyTwice(c, { dataDir: dir })
    return handler
  }
  const pqRows = (await readMetricsWith(mountWithLlm(['ofm-pq']))).filter(r => r.model === 'mq1')
  ok('㊾ 条目写带前缀、历史桶是裸名时仍认领得到（否则升级后老模型一律显示「没跑过」）',
    pqRows.find(r => r.provider === 'ofm-pq')?.samples === 2,
    JSON.stringify(pqRows.map(r => r.provider + '=' + r.samples)))
  ok('㊾ 裸名桶只归解析到的那条路由，另一条同名路由不重复计入',
    pqRows.find(r => r.provider === 'caa-pq')?.samples === 0,
    JSON.stringify(pqRows.map(r => r.provider + '=' + r.samples)))
  const pqRowsCa = (await readMetricsWith(mountWithLlm(['caa-pq']))).filter(r => r.model === 'mq1')
  ok('㊾ 裸名解析到另一条路由时，历史跟着换过去（归属按解析结果，不按前缀顺序猜）',
    pqRowsCa.find(r => r.provider === 'caa-pq')?.samples === 2
    && pqRowsCa.find(r => r.provider === 'ofm-pq')?.samples === 0,
    JSON.stringify(pqRowsCa.map(r => r.provider + '=' + r.samples)))

  await api('DELETE', '/groups/gmig2')
  await api('DELETE', '/groups/gmig')
  await api('POST', '/failed/reset', {})
  await api('POST', '/capacity/reset', {})
}

ctx.get = baseGet
globalThis.fetch = baseFetch

// ㉔ 请求根本没发出去就抛的失败（UNKNOWN_MODEL）只在 agent/error 上可见：
//     用户报的 `pi-ai provider "codearts" has no configured model "glm-5.3-flash"`
//     就是这一条（prepareCall 同步抛，不进 agent/request-error 的 waterfall）。
//     这条入口从 agent 反查 provider/model，所以假 Agent 要能给出 model.current()。
const llmErr = (code, message) => {
  const err = new Error(message)
  err.name = 'LlmError'
  err.code = code
  err.failure = { code, message }
  return err
}
// 一个进程里插件只会被 apply 一次：⑱/⑳ 的「模拟重启」不该往同一个 handlers 里再挂
// 监听器（那样每个事件都攒三份实例，断言只能靠猜该用哪一份）。改成只让第一次 apply
// 注册监听器与路由；后两次仍真正执行（读回 settings/采样、重写 status 路由都靠它），
// 只是把不是 webServer.register 的注册 API 全部换成空实现。
// prepend 过的监听器排在列表第一位；goal-round-driver 是后注册的替身，只能排在它之后。
// 取插件那份（按实现特征认），不要按下标取：下标取法会把「prepend 生效了吗」这件事
// 混进 ㉔/㉕ 的断言里，真正的顺序性质由 ㉖ 单独断言。
const agentErrorHandler = handlers.getAll('agent/error').find(f => String(f).includes('llmFailureOf')) ?? (() => {})
const driverStandIn = handlers.getAll('agent/error').find(f => !String(f).includes('llmFailureOf')) ?? (() => {})
if (typeof errHandler !== 'function') throw new Error('agent/request-error 没有注册监听器')
// 插件没挂 agent/error 时这里取到的是替身：下面的 ㉔/㉕/㉖ 会自然报 FAIL，而不是把整份自检炸掉。
if (typeof agentErrorHandler !== 'function') throw new Error('agent/error 没有任何监听器')
{
  const a1 = makeAgent('err-only-1', {}, 'm1')
  agents.push(a1)
  await api('POST', '/session-group', { sessionId: 'err-only-1', groupId: 'g2', mode: 'route' })
  await api('POST', '/failed/reset', { provider: 'p', model: 'm1' })
  await api('POST', '/failed/reset', { provider: 'p', model: 'm2' })
  useModel('err-only-1', 'm1')
  // 真实时序：agent/error 在 turn 收尾阶段抛出，驱动器仍在跑（status=running）。
  a1.status = 'running'
  await agentErrorHandler({
    agent: a1, turn: 7, step: 1,
    error: llmErr('UNKNOWN_MODEL', 'pi-ai provider "codearts" has no configured model "glm-5.3-flash"'),
  })
  ok('㉔ 未配置模型（UNKNOWN_MODEL）也路由：切到组内下一个模型', switchOf('err-only-1') === 'm2',
    `→ ${switchOf('err-only-1')}`)
  ok('㉔ 该失败被记为当日失败（不再被路由选中）',
    (await api('GET', '/status')).body.failed.some(f => f.provider === 'p' && f.model === 'm1' && f.code === 'UNKNOWN_MODEL'))
  a1.status = 'idle'
  for (const fn of handlers.getAll('agent/status')) fn({ agent: a1, status: 'idle' })
  await Promise.resolve()
  ok('㉔ 切完模型仍排队一条续跑（本轮以错误收尾，下一轮用新模型继续）',
    followups.some(f => f.id === 'err-only-1'))
}

// ㉕ 两条入口同时可见时不能连跳两个模型：NO_ADAPTER 先经 request-error 换到 m2，
//     宿主随后在 turn 收尾时再发一次 agent/error（同一个 turn）——第二次必须被跳过。
{
  const a2 = makeAgent('err-only-2', {}, 'm1')
  agents.push(a2)
  await api('POST', '/session-group', { sessionId: 'err-only-2', groupId: 'g2', mode: 'route' })
  await api('POST', '/failed/reset', { provider: 'p', model: 'm1' })
  await api('POST', '/failed/reset', { provider: 'p', model: 'm2' })
  useModel('err-only-2', 'm1')
  a2.status = 'running'
  const action = await errHandler(
    { agent: a2, turn: 3, provider: 'p', failure: { code: 'NO_ADAPTER', message: 'pi-ai adapter does not own provider' } },
    () => Promise.resolve(undefined),
  )
  ok('㉕ request-error 换到组内下一个模型', action === undefined && switchOf('err-only-2') === 'm2',
    `action=${JSON.stringify(action)} → ${switchOf('err-only-2')}`)
  await agentErrorHandler({
    agent: a2, turn: 3, step: 1,
    error: llmErr('NO_ADAPTER', 'pi-ai adapter does not own provider'),
  })
  ok('㉕ 同一个 turn 的第二次进入（agent/error）被跳过，不连跳两个模型',
    switchOf('err-only-2') === 'm2', `→ ${switchOf('err-only-2')}`)
}

// ㉖ agent/error 那条入口也要保住目标：goal-round-driver 与我们在同一个 emit 里，
//     它在我们的监听器之后同步 disarm；所以 ref 必须在第一个 await 之前抓下来，
//     并且本监听器要 prepend 在它前面，否则读到的是已 disarm 的 goal（只认 armed）。
{
  const sid = 'goal-agent-error'
  const ga = makeAgent(sid, {}, 'm1')
  agents.push(ga)
  await api('POST', '/session-group', { sessionId: sid, groupId: 'g2', mode: 'route' })
  await api('POST', '/failed/reset', { provider: 'p', model: 'm1' })
  await api('POST', '/failed/reset', { provider: 'p', model: 'm2' })
  useModel(sid, 'm1')
  goalState.set(sid, { id: 'goal-d', revision: 5, phase: 'active', activation: 'armed' })
  goalCalls.length = 0
  ga.status = 'running'
  // 真实宿主是同步 emit：同一个调用栈里按注册顺序把同一个 payload 交给每个监听器。
  // 这里必须走真实顺序而不是「先调插件再调替身」——后者等于把要验的 prepend 写死了。
  const errPayload = {
    agent: ga, turn: 9, step: 1,
    error: llmErr('UNKNOWN_MODEL', 'pi-ai provider "codearts" has no configured model "glm-5.3-flash"'),
  }
  for (const fn of handlers.getAll('agent/error')) {
    const ret = fn(errPayload)
    if (ret !== undefined) await ret
  }
  ok('㉖ agent/error 监听器 prepend 在 goal-round-driver 之前（它在同一个 emit 里 disarm）',
    handlers.getAll('agent/error')[0] === agentErrorHandler,
    `index=${handlers.getAll('agent/error').indexOf(agentErrorHandler)}`)
  ok('㉖ agent/error 入口照样换到组内下一个模型', switchOf(sid) === 'm2', `→ ${switchOf(sid)}`)
  ga.status = 'idle'
  for (const fn of handlers.getAll('agent/status')) fn({ agent: ga, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 5))
  ok('㉖ 切换后把被 disarm 的活跃 goal 重新 arm（ref 抓在 await 之前）',
    goalState.get(sid)?.activation === 'armed', JSON.stringify(goalState.get(sid)))
  ok('㉖ 恢复用的仍是切换前的 ref（revision 做 CAS）',
    goalCalls.some(c => c.sid === sid && c.ref.id === 'goal-d' && c.ref.revision === 5),
    JSON.stringify(goalCalls))
}

// ── ㉘ 看板的行级动作：恢复失败 / 改并发 / 从路由移除 ─────────────────────
//     界面新加的三个按钮都落在既有 HTTP 接口上（/failed/reset、/model-concurrency、
//     /groups PUT）。这里守住它们的口径，避免界面以为「只清这个模型」而接口实际清了
//     全部（/failed/reset 不带 provider/model 就是清全天），或以为「移除只动这一行」
//     而 PUT 把整份分组清单顶掉。
{
  // 先造两个当日失败：m1 在分组 go 里、m3 在分组 go 里，另一个分组 g2 里的 m2
  await api('POST', '/failed/mark', { provider: 'p', model: 'm1' })
  await api('POST', '/failed/mark', { provider: 'p', model: 'm3' })
  await api('POST', '/failed/mark', { provider: 'p', model: 'm2' })
  await api('POST', '/groups', { id: 'g3', name: 'G3', models: [
    { provider: 'q', model: 'n1', priority: 1 },
    { provider: 'q', model: 'n2', priority: 2, disabled: true },
  ] })
  // 看板「移除」走 PUT /groups 的整体替换：n2 被禁用、n1 优先级 1，都不许被动到
  const g3Before = (await api('GET', '/groups')).body.groups.find(g => g.id === 'g3')
  const g3Kept = g3Before.models.filter(m => m.model !== 'n1').map(m => ({
    provider: m.provider, model: m.model, priority: m.priority ?? 99, disabled: m.disabled === true,
  }))
  const removed = await api('PUT', '/groups', { id: 'g3', models: g3Kept })
  const g3After = (await api('GET', '/groups')).body.groups.find(g => g.id === 'g3')
  ok('㉘ 从分组移除：整体替换后目标模型不在分组里了',
    removed.status === 200 && g3After.models.every(m => m.model !== 'n1'),
    JSON.stringify(g3After.models))
  ok('㉘ 移除只动被摘掉的那一行：其余模型的优先级与禁用状态原样保留',
    g3After.models.length === 1 && g3After.models[0].model === 'n2'
    && g3After.models[0].priority === 2 && g3After.models[0].disabled === true,
    JSON.stringify(g3After.models))
  ok('㉘ 移除后该模型不在任何分组里（不再参与路由）',
    (await api('GET', '/status')).body.groups.every(g => g.models.every(m => m.model !== 'n1')))
  // 看板「恢复」走带 provider/model 的 /failed/reset：只清这一个模型
  await api('POST', '/failed/reset', { provider: 'p', model: 'm1' })
  const failedNow = (await api('GET', '/status')).body.failed
  ok('㉘ 恢复单个失败模型：只清这一个，同组其它模型仍留在失败名单里',
    !failedNow.some(f => f.provider === 'p' && f.model === 'm1')
    && failedNow.some(f => f.provider === 'p' && f.model === 'm3'),
    JSON.stringify(failedNow.map(f => f.model)))
  ok('㉘ 恢复后该模型重新参与路由（不再被标 failed）',
    // failed / concurrency 都是 /status 上的派生字段；/groups 返回的是原始分组
    (await api('GET', '/status')).body.groups
      .find(g => g.id === 'go').models.find(m => m.model === 'm1').failed === false)
  // 看板「并发」列的提交与「模型」页签同一份：/model-concurrency 按模型持久化
  await api('POST', '/model-concurrency', { provider: 'p', model: 'm2', concurrency: 2 })
  ok('㉘ 看板上改并发上限：按模型记录、对所有分组生效',
    (await api('GET', '/status')).body.modelConcurrency['p/m2'] === 2)
  // 生效上限是分组条目上看不到的派生值（/status 才算出来）：所有分组里 m2 必须一致
  const m2Status = (await api('GET', '/status')).body.groups
    .map(g => g.models.find(m => m.model === 'm2'))
    .filter(Boolean)
  ok('㉘ 并发上限不在分组条目上：所有分组里 m2 看到的生效上限一致',
    m2Status.length > 0 && m2Status.every(m => m.concurrency === 2), JSON.stringify(m2Status))
  await api('POST', '/model-concurrency', { provider: 'p', model: 'm2', concurrency: null })
  ok('㉘ 并发清空后回落到默认（不再出现在 modelConcurrency 里）',
    (await api('GET', '/status')).body.modelConcurrency['p/m2'] === undefined)
  await api('DELETE', '/groups/g3')
  await api('DELETE', '/groups/gc')
  await api('POST', '/failed/reset', {})
}

// ── ㉙ 看板状态列：错误码一直看得见，完整报错走悬停 ───────────────────────
//     状态列副行放错误码（截断显示），title 里是完整报错文案。错误码与文案
//     必须成对出现：只有码看不出「上游到底说了什么」，只有文案又没法归类。
{
  // 一次失败调用：finish 带上 failure 的 code 与 message
  const failStream = async function* () {
    yield { type: 'text-delta', index: 0, text: 'partial' }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UPSTREAM_500', message: '上游 500：provider overloaded, retry later' } } }
  }
  await api('POST', '/groups', { id: 'ge', name: 'GE', models: [
    { provider: 'pe', model: 'em1', priority: 1 },
  ] })
  {
    const iter = await streamHandler({ provider: 'pe', model: 'em1', messages: [] }, () => failStream())
    for await (const _c of iter) { /* 消费到 finish，触发采样 */ }
  }
  const errRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pe' && r.model === 'em1')
  ok('㉙ 失败行带上错误码', errRow?.lastErrorCode === 'UPSTREAM_500',
    JSON.stringify(errRow && { c: errRow.lastErrorCode }))
  ok('㉙ 失败行带上完整报错文案（悬停要看的就是它）',
    errRow?.lastErrorMessage === '上游 500：provider overloaded, retry later',
    JSON.stringify(errRow && { m: errRow.lastErrorMessage }))
  // 成功之后，错误码与文案都要让位给最新的成功（否则会一直挂着旧错误）
  const okStream = async function* () {
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  {
    const iter = await streamHandler({ provider: 'pe', model: 'em1', messages: [] }, () => okStream())
    for await (const _c of iter) { /* 消费 */ }
  }
  const errRow2 = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'pe' && r.model === 'em1')
  ok('㉙ 成功之后仍报区间内最后一次失败（错误码/文案跟着「最后一次失败」走，不被后来的成功顶掉）',
    errRow2?.lastErrorCode === 'UPSTREAM_500'
    && errRow2?.lastErrorMessage === '上游 500：provider overloaded, retry later',
    JSON.stringify(errRow2 && { c: errRow2.lastErrorCode, m: errRow2.lastErrorMessage }))
  // 当日失败记录带原因：看板悬停优先用它（「所有重试耗尽后」的最终结论）
  const peAgent = makeAgent('pe-agent', {}, 'em2')
  peAgent.status = 'running'
  await errHandler({ agent: peAgent, turn: 1, provider: 'pe', failure: { code: 'QUOTA_EXCEEDED', message: '余额不足' } },
    () => Promise.resolve(undefined))
  const failedEntry = (await api('GET', '/status')).body.failed.find(f => f.provider === 'pe' && f.model === 'em2')
  ok('㉙ 当日失败记录带错误码与原因（看板悬停的文案来源）',
    failedEntry?.code === 'QUOTA_EXCEEDED' && failedEntry?.reason === '余额不足',
    JSON.stringify(failedEntry))
  await api('DELETE', '/groups/ge')
  await api('POST', '/failed/reset', {})
}

// ── ㉛ 失败文案不是字符串时，宁可没有文案 ──────────────────────────────
//     宿主把非 Error 的抛出值归一化成 HarnessError(String(value), 'UNKNOWN')，
//     message 就成了字符串 "[object Object]"。把它显示在看板上等于什么都没说，
//     错误码还在（那才是可归类的部分），文案必须留空。
{
  const objStream = async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: '[object Object]' } } }
  }
  await api('POST', '/groups', { id: 'go', name: 'GO', models: [
    { provider: 'po', model: 'om1', priority: 1 },
  ] })
  {
    const iter = await streamHandler({ provider: 'po', model: 'om1', messages: [] }, () => objStream())
    for await (const _c of iter) { /* 消费到 finish */ }
  }
  const objRow = (await api('GET', '/metrics')).body.rows.find(r => r.provider === 'po' && r.model === 'om1')
  ok('㉛ 「[object Object]」不算文案（错误码保留）',
    objRow?.lastErrorCode === 'UNKNOWN' && !objRow?.lastErrorMessage,
    JSON.stringify(objRow && { c: objRow.lastErrorCode, m: objRow.lastErrorMessage }))
  await api('DELETE', '/groups/go')
}

// ── ㉚ 「配置了路由却报错不自动路由」的两道回归 ────────────────────────────
//     真实故障（session-45110bcc turn 94，2026-10-26 21:00）有两条独立的成因，
//     都在这里钉住：
//     ① 内层监听器不调 next() 就返回 ⇒ 短路整条 waterfall，本插件压根没被调用；
//     ② 续跑消息投递失败就丢弃 ⇒ 模型换了、会话却停在原地。
//
//     ① 的现场是「llm-error-retry 的重试预算耗尽后直接 return undefined」：
//     它 prepend 在最外层，不放行 → 我们这条监听器根本不在链上。
//     这里用「内层监听器短路」复现同一形状：调用 next() 的那一层不往下传。
{
  const sid = 'short-circuit'
  const sa = makeAgent(sid, {}, 'm1')
  agents.push(sa)
  await api('POST', '/session-group', { sessionId: sid, groupId: 'g2', mode: 'route' })
  await api('POST', '/failed/reset', { provider: 'p', model: 'm1' })
  await api('POST', '/failed/reset', { provider: 'p', model: 'm2' })
  useModel(sid, 'm1')
  sa.status = 'running'
  // 内层短路：返回 undefined 却不把失败交给下游（真实插件的 exhausted 分支）。
  // 我们的监听器在这条链上，所以它**拿不到**这次失败 —— 只能靠 agent/error 入口兜。
  const shortCircuit = await errHandler(
    { agent: sa, turn: 11, provider: 'p', failure: { code: 'INVALID_REQUEST', message: '内容太长了，请精简输入或开启新对话', status: 400 } },
    () => Promise.resolve(undefined),
  )
  ok('㉚ 内层不表态时本插件不返回 retry（retry 也换不了已冻结的 selection）',
    shortCircuit === undefined, JSON.stringify(shortCircuit))
  // 宿主在 waterfall 之后照样抛 LlmError，turn 收尾时以 agent/error 广播。
  await agentErrorHandler({
    agent: sa, turn: 11, step: 1,
    error: llmErr('INVALID_REQUEST', '内容太长了，请精简输入或开启新对话'),
  })
  ok('㉚ 内层短路后，agent/error 入口照样把失败路由出去（不靠「自己最外层」的前提）',
    switchOf(sid) === 'm2', `→ ${switchOf(sid)}`)
  ok('㉚ 被拒的模型不算「当日失败」（上下文超长不是模型坏了，换个模型照样能用）',
    !(await api('GET', '/status')).body.failed.some(f => f.provider === 'p' && f.model === 'm1'))
  sa.status = 'idle'
  for (const fn of handlers.getAll('agent/status')) fn({ agent: sa, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 5))
  ok('㉚ 切换后照常排队续跑（模型换了，话也得接着说）',
    followups.some(f => f.id === sid))
}

// ② 续跑投递失败不许丢：followup 抛错时条目留在原地，等下一个窗口再试。
{
  const sid = 'cont-retry'
  const ca = makeAgent(sid, {}, 'm1')
  agents.push(ca)
  await api('POST', '/session-group', { sessionId: sid, groupId: 'g2', mode: 'route' })
  await api('POST', '/failed/reset', { provider: 'p', model: 'm1' })
  await api('POST', '/failed/reset', { provider: 'p', model: 'm2' })
  useModel(sid, 'm1')
  ca.status = 'running'
  await errHandler(
    { agent: sa2(sid), turn: 12, provider: 'p', failure: { code: 'QUOTA_EXCEEDED', message: '余额不足' } },
    () => Promise.resolve(undefined),
  )
  ok('㉚ 失败后切到组内下一个', switchOf(sid) === 'm2', `→ ${switchOf(sid)}`)
  // 让 followup 抛错：agent 还��� running 时宿主会拒绝排队
  ca.status = 'running'
  ca.followup = () => { throw new Error('agent is busy') }
  for (const fn of handlers.getAll('agent/status')) fn({ agent: ca, status: 'idle' })
  await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 5))
  const log = (await api('GET', '/debug/status-log')).body
  ok('㉚ 投递失败时留下「continuation/failed」痕迹（不是静默消失）',
    log.entries.some(e => e.kind === 'continuation/failed' && e.sessionId === sid),
    JSON.stringify(log.entries.filter(e => e.kind.startsWith('continuation/')).map(e => e.kind)))
  ok('㉚ 投递失败时待续跑仍在队列里（等下一个窗口再试，不是丢掉）',
    log.pendingContinuations.includes(sid), JSON.stringify(log.pendingContinuations))
}
// 上面那段需要一个「取回假 Agent」的辅助（续跑链路用的是 session id，不是 agent 对象）
function sa2(id) { return agents.find(a => a.id === id) }

// ── ㉜ 模型选择弹窗出厂即开启（settings.dialogMode） ────────────────────────
//     新装用户第一次点模型位就该看到左右分区弹窗：出厂值是 true。用户关掉后
//     写进 settings.json，重新 apply 必须仍读到 false —— 出厂值只在「没存过」
//     时生效，不能把用户自己的选择顶回去。
{
  /** 用给定 dataDir 重新 apply 一次，返回该实例的 HTTP 调用器（等价于一次宿主重启） */
  const mountOn = (dataDir) => {
    let handler = null
    const c = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
    c.get = baseGet
    c.on = ctx.on
    c.inject = (_n, cb) => cb({
      webServer: { register(spec) { handler = spec.handler; return () => {} } },
      effect() {}, interval() { return () => {} },
    })
    applyTwice(c, { dataDir })
    return (method, path, body) => {
      const req = new EventEmitter()
      req.method = method
      req.url = `/api/model-failover${path}`
      const res = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
      const done = handler(req, res)
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
      return Promise.resolve(done).then(() => ({ status: res.statusCode, body: JSON.parse(res.body || 'null') }))
    }
  }

  const freshDir = mkdtempSync(join(tmpdir(), 'mfm-dialog-'))
  const freshApi = mountOn(freshDir)
  const freshStatus = (await freshApi('GET', '/status')).body
  ok('㉜ 新装（还没有 settings.json）默认就是弹窗模式',
    freshStatus.settings?.dialogMode === true, JSON.stringify(freshStatus.settings))
  ok('㉜ 出厂值不落盘（用户没改过就不该生成 settings.json）',
    !existsSync(join(freshDir, 'settings.json')))

  await freshApi('POST', '/settings', { dialogMode: false })
  ok('㉜ 关掉弹窗会写进 settings.json',
    JSON.parse(readFileSync(join(freshDir, 'settings.json'), 'utf8')).dialogMode === false)
  const restartedApi = mountOn(freshDir)
  ok('㉜ 重启后仍是用户关掉的状态（出厂 true 不顶回已存的值）',
    (await restartedApi('GET', '/status')).body.settings?.dialogMode === false)
  ok('㉜ 重新打开又回到 true 并存盘',
    (await restartedApi('POST', '/settings', { dialogMode: true })).body.settings?.dialogMode === true
    && JSON.parse(readFileSync(join(freshDir, 'settings.json'), 'utf8')).dialogMode === true)
}

// ── ㉝ 依赖 dsh-llm-error-retry：一次装两件、重复安装只跑一份 ────────────────
// 只读静态文件、不联网：依赖能不能真拉下来是安装时 pnpm 的事，这里守的是
// 「拉下来之后一定被装载」与「两条安装路径不会各跑一个重试实例」这两件事。
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const depSpec = pkg.dependencies?.['dsh-llm-error-retry']
ok('㉝ package.json 依赖 dsh-llm-error-retry，且固定到 GitHub 上的具体 commit',
  typeof depSpec === 'string' && /^github:liaoyuqing\/dsh-llm-error-retry#[0-9a-f]{40}$/.test(depSpec),
  String(depSpec))

const patchText = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8')
// 只认本 patch 的形状（文件由本仓库自己维护）：id 与 name 认不出来就说明有行没按
// 预期装载，让它在自检里挂掉，好过悄悄少一行。
function insertRows(text) {
  const out = []
  let cur = null
  for (const line of text.split(/\r?\n/)) {
    const id = line.match(/^\s*- id:\s*(\S+)\s*$/)
    // name 在 patch 里是不带引号的相对路径；历史上也写成过单引号，两种都认。
    const name = line.match(/^\s*name:\s*'?([^'\s]+)'?\s*$/)
    if (id) { cur = { id: id[1], name: null }; out.push(cur); continue }
    if (name && cur && !cur.name) cur.name = name[1]
  }
  return out
}
const rows = insertRows(patchText)
// 本包 + compat/ 下五个兼容子包，全部用相对路径（由 profile 组装器锚定在 patch 所在目录），
// 这样整包可以整体搬动或整体安装，运行时不需要 node_modules 解析。
const EXPECTED_ROWS = [
  { id: 'model-failover-manager', name: './host.mjs' },
  { id: 'connection-compat', name: './compat/dsh-connection-compat/host.v3.mjs' },
  { id: 'connection-admit-compat', name: './compat/dsh-connection-admit-compat/host.mjs' },
  { id: 'sidebar-scroller-compat', name: './compat/dsh-sidebar-scroller-compat/host.mjs' },
  { id: 'subagent-prune', name: './compat/dsh-subagent-prune/host.mjs' },
  { id: 'ofm-revive-compat', name: './compat/dsh-ofm-revive-compat/host.mjs' },
]
ok('㉝ patch 插入本插件与五个兼容子包（全部相对路径，整包可整体搬动）',
  JSON.stringify(rows) === JSON.stringify(EXPECTED_ROWS),
  JSON.stringify(rows))
ok('㉝ 每个插入的路径都指向真实存在的文件（少一个宿主就起不来）',
  rows.every(r => r.name !== null && existsSync(new URL(r.name, import.meta.url))),
  JSON.stringify(rows.filter(r => r.name === null || !existsSync(new URL(r.name, import.meta.url)))))
// 刻意不插 llm-error-retry：本机部署由 $DSH_HOME 层持有该条目，两层各插一行同 id
// 会产生两个实例、各自重试同一条请求。这条断言守住「不再插回去」。
ok('㉝ 不在本 patch 里插 llm-error-retry 行（同 id 两行会跑出两个重试实例）',
  rows.every(r => r.id !== 'llm-error-retry'), JSON.stringify(rows.map(r => r.id)))

const clientText = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
ok('㉝ 弹窗新增「错误重试」页签，且只在停在该页签时探测',
  clientText.includes("var RETRY_UI = '/llm-error-retry'")
  && clientText.includes("setTab('retry')")
  && clientText.includes("tab !== 'retry'"))
ok('㉝ 页签内容内嵌重试插件自己的页面与配置接口（不在本插件里重写一份编辑器）',
  clientText.includes("fetch(RETRY_UI + '/api/config'")
  && clientText.includes("e('iframe', { src: RETRY_UI"))

// ── ㉞ 免费渠道推荐页签：推荐表 / 安装状态 / 一键安装 ────────────────────────
// 装没装读 pluginManager.listBundles()（profile 依赖），在线渠道读 llm 注册表；
// 一键安装必须落在同一个 installBundle 上，且构建脚本待批准要原样抛回，不代批。
managerStub = {
  bundles: [{ name: 'dsh-connect-workbuddy', version: '5.16.0' }],
  installCalls: [],
  async listBundles() { return this.bundles },
  async installBundle(spec) { this.installCalls.push(spec); return { applied: true } },
}
llmStub = { listProviders: () => [{ id: 'codearts' }, { id: 'qoder' }, { id: 'unrelated' }] }

const fc = (await api('GET', '/free-channels')).body
const chOf = (id) => fc.channels.find(c => c.id === id) || {}
ok('㉞ GET /free-channels 回六个推荐渠道：装没装读 profile 依赖，在线渠道读 llm 注册表',
  fc.managerAvailable === true
  && fc.channels.length === 6
  // 卡片顺序 = FREE_CHANNEL_LEAD_ID 那句排在 FREE_CHANNELS 其余项之前；认领顺序另算
  // （聚合渠道最后认领，且彼此按 FREE_CHANNELS 原数组顺序）
  && fc.channels.map(c => c.id).join(',') === 'codearts-auth,our-free-model,codearts,workbuddy,trae,qoder'
  && fc.channels.every(c => typeof c.pkg === 'string' && typeof c.spec === 'string')
  // 安装 spec 必须是 npm 包名：github: / git+ 源会拉 codeload tarball，pnpm 每次安装
  // profile 都重拉一遍（不支持 Range），GitHub 慢时会把插件市场的更新拖过超时。
  && fc.channels.every(c => /^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9.-]*$/.test(c.spec))
  && chOf('trae').pkg === 'dsh-connect-trae' && chOf('trae').spec === 'dsh-connect-trae'
  && chOf('qoder').pkg === '@dmh2002/dsh-connect-qoder' && chOf('qoder').spec === '@dmh2002/dsh-connect-qoder'
  && chOf('workbuddy').installed === true && chOf('workbuddy').version === '5.16.0'
  && chOf('codearts').installed === false && chOf('codearts').version === null
  && chOf('trae').installed === false && chOf('qoder').installed === false
  // 第二个聚合渠道跟随插件市场用新包名 dsh-providers-hub；旧名 dsh-codearts-auth 只用于已装检测
  && chOf('codearts-auth').pkg === 'dsh-providers-hub' && chOf('codearts-auth').spec === 'dsh-providers-hub'
  && chOf('codearts-auth').installed === false && chOf('codearts-auth').version === null
  && chOf('codearts-auth').installedAs === null
  && JSON.stringify(chOf('codearts').providers) === '["codearts"]'
  // trae / qoder 的专用连接器没装，同名 provider 归聚合渠道（否则聚合卡片会显示「无在线渠道」）
  && JSON.stringify(chOf('trae').providers) === '[]'
  && JSON.stringify(chOf('qoder').providers) === '[]'
  && JSON.stringify(chOf('our-free-model').providers) === '["qoder"]'
  // 它的正则刻意不含 codearts / workbuddy：那两个 id 由各自的专用卡片认领，重复计数会让
  // 同一路由在两张卡片上各算一次。此刻注册表里也没有它的渠道 id，所以是空数组。
  && JSON.stringify(chOf('codearts-auth').providers) === '[]',
  JSON.stringify(fc))

const inst = await api('POST', '/free-channels/install', { id: 'codearts' })
ok('㉞ 一键安装走 pluginManager.installBundle（与插件市场同一个引擎）',
  inst.status === 200 && inst.body.ok === true
  && managerStub.installCalls.length === 1 && managerStub.installCalls[0] === 'dsh-codearts',
  JSON.stringify(inst.body))

managerStub.installBundle = async () => ({ applied: false, pendingBuilds: ['esbuild'] })
const pend = await api('POST', '/free-channels/install', { id: 'our-free-model' })
ok('㉞ 需要执行构建脚本时按失败回执原样抛出待批准项，不替用户批准',
  pend.status === 409 && pend.body.ok === false
  && JSON.stringify(pend.body.pendingBuilds) === '["esbuild"]'
  && /需要先批准/.test(pend.body.message),
  JSON.stringify(pend.body))

const unknownChannel = await api('POST', '/free-channels/install', { id: 'nope' })
ok('㉞ 未知渠道 id 直接拒绝', unknownChannel.status === 409 && unknownChannel.body.ok === false, JSON.stringify(unknownChannel.body))

// 专用连接器装了就由它认领同名的 trae / qoder；聚合渠道只列没人认领的在线渠道，不重复计数。
managerStub = {
  bundles: [
    { name: 'dsh-connect-trae', version: '4.6.12' },
    { name: '@dmh2002/dsh-connect-qoder', version: '1.16.4' },
    { name: 'dsh-our-free-model', version: '2.0.0' },
    { name: 'dsh-codearts-auth', version: '2.12.261101' },
  ],
  async listBundles() { return this.bundles },
  async installBundle() { return { applied: true } },
}
llmStub = {
  listProviders: () => [
    { id: 'trae' }, { id: 'trae-global' }, { id: 'qoder' }, { id: 'qoder-global' }, { id: 'qodercn' },
    // 第二个聚合渠道独有的渠道 id（专用连接器与 Our Free Model 都不认领这些）
    { id: 'buddy' }, { id: 'magicrew' },
  ],
}
const fcOwned = (await api('GET', '/free-channels')).body
const ownOf = (id) => fcOwned.channels.find(c => c.id === id) || {}
ok('㉞ trae / qoder 装了就归专用连接器，聚合渠道只列剩下的（同名 provider 不重复计数）',
  ownOf('trae').installed === true && ownOf('trae').version === '4.6.12'
  && ownOf('qoder').installed === true && ownOf('qoder').version === '1.16.4'
  && ownOf('our-free-model').installed === true
  && JSON.stringify(ownOf('trae').providers) === '["trae","trae-global"]'
  && JSON.stringify(ownOf('qoder').providers) === '["qoder","qoder-global"]'
  && JSON.stringify(ownOf('our-free-model').providers) === '["qodercn"]'
  // 两个聚合渠道都装了：Our Free Model 排在推荐表前面，先认领；Providers Hub 只拿它剩下的。
  // 这里装的是旧包名 dsh-codearts-auth：installedAs 要报它，版本照旧读出真实值。
  && ownOf('codearts-auth').installed === true && ownOf('codearts-auth').version === '2.12.261101'
  && ownOf('codearts-auth').installedAs === 'dsh-codearts-auth'
  && JSON.stringify(ownOf('codearts-auth').providers) === '["buddy","magicrew"]',
  JSON.stringify(fcOwned))

// 已经装了旧包名时点安装：不再装新包名（同一个插件、同一个 codearts-auth 条目，两份同时加载会双注册）
const dupInstallCalls = []
managerStub.installBundle = async (spec) => { dupInstallCalls.push(spec); return { applied: true } }
const dupInstall = await api('POST', '/free-channels/install', { id: 'codearts-auth' })
ok('㉞ 已装旧包名时安装新包名被拦下（同一插件的新旧包名不重复装）',
  dupInstall.status === 200 && dupInstall.body.ok === true
  && /已安装/.test(dupInstall.body.message)
  && dupInstallCalls.length === 0,
  JSON.stringify(dupInstall.body))

// 反向：新包名装的 profile 也要认（installedAs 报实际装着的那个名字）
managerStub.bundles = [
  { name: 'dsh-connect-trae', version: '4.6.12' },
  { name: 'dsh-providers-hub', version: '2.13.261102' },
]
const fcNewName = (await api('GET', '/free-channels')).body
const newNameCh = fcNewName.channels.find(c => c.id === 'codearts-auth') || {}
ok('㉞ 新包名装的 profile 同样报已安装，installedAs 报新包名与真实版本',
  newNameCh.installed === true && newNameCh.installedAs === 'dsh-providers-hub'
  && newNameCh.version === '2.13.261102',
  JSON.stringify(newNameCh))

managerStub = undefined
llmStub = undefined
const fcNoManager = (await api('GET', '/free-channels')).body
ok('㉞ 取不到插件管理服务时 installed 回 null（界面显示「状态未检测」，不谎报未安装）',
  fcNoManager.managerAvailable === false && fcNoManager.channels.every(c => c.installed === null),
  JSON.stringify(fcNoManager))

// ── ㊴ provider 前缀：六插件各一前缀 + 裸 id 共存 ───────────────────────────
// 六个免费渠道插件用同名 provider（qoder、trae、codearts…），宿主每个 id 只允许一个
// adapter。方案是每个插件一个前缀（ofm- / ca- / cw- / ct- / cq- / caa-），由 llm 门面
// 加在**真实注册表**侧，插件自身代码不改。本段把 provider-prefix.mjs 的纯函数逐条钉住：
// 身份拆分、等价判断（裸配置兼容 / 不同插件不等价）、认领用的 channelBare、认领算法。
// 第 ⑯ 条起是「接入宿主后」的行为：前缀解析顺序、失败键按裸名、分组条目按 providerEquals。
const PREFIX_CHANNELS = [
  { id: 'our-free-model', pkg: 'dsh-our-free-model', prefix: 'ofm-', aggregator: true, providers: /^(qoder|qodercn|trae|cline|lobster|loomy|raccoon|minimax|zcode|gemini|eac|our-free)/i },
  { id: 'codearts', pkg: 'dsh-codearts', prefix: 'ca-', providers: /^codearts/i },
  { id: 'workbuddy', pkg: 'dsh-connect-workbuddy', prefix: 'cw-', providers: /^workbuddy/i },
  { id: 'trae', pkg: 'dsh-connect-trae', prefix: 'ct-', providers: /^(trae|trae-enterprise|trae-global)$/i },
  { id: 'qoder', pkg: '@dmh2002/dsh-connect-qoder', prefix: 'cq-', providers: /^(qoder|qoder-global)$/i },
  // 第二个聚合渠道：市场名 dsh-providers-hub（旧名 dsh-codearts-auth 同发同版本，只是已装检测用）
  { id: 'codearts-auth', pkg: 'dsh-providers-hub', legacyPkg: 'dsh-codearts-auth', prefix: 'caa-', aggregator: true, providers: /^(buddy|opencode|officeace|accio|astudio|autoclaw|autoclawintl|modelscope|qiniu|codely|magicrew)$/i },
]
/** 跑一遍认领，返回 { channelId: providers[] } 的 JSON（断言里直接比字符串） */
const claims = (ids, isInstalled = () => false) => JSON.stringify(
  Object.fromEntries(claimFreeChannels({ channels: PREFIX_CHANNELS, providerIds: ids, isInstalled })))

ok('㊴ PROVIDER_PREFIXES 是六个插件前缀，顺序 = 推荐表数组顺序（ofm- 在 ca- 之前；与卡片先后无关）',
  Object.isFrozen(PROVIDER_PREFIXES)
  && JSON.stringify(PROVIDER_PREFIXES) === '["ofm-","ca-","cw-","ct-","cq-","caa-"]',
  JSON.stringify(PROVIDER_PREFIXES))

// host.mjs 的 FREE_CHANNELS 必须与它同序同值：两边各改一半会让认领与解析走岔
const hostSourceForPrefixes = readFileSync(new URL('./host.mjs', import.meta.url), 'utf8')
const declaredPrefixes = [...hostSourceForPrefixes.matchAll(/prefix: '(ofm-|ca-|cw-|ct-|cq-|caa-)'/g)].map(m => m[1])
ok('㊴ host.mjs 的 FREE_CHANNELS 六条各带 prefix，顺序与 PROVIDER_PREFIXES 一致',
  JSON.stringify(declaredPrefixes) === JSON.stringify([...PROVIDER_PREFIXES]),
  JSON.stringify(declaredPrefixes))

ok('㊴ providerIdentity 拆出前缀与裸名（ofm-qoder / caa-codearts / ca-codearts）',
  JSON.stringify(providerIdentity('ofm-qoder')) === '{"prefix":"ofm-","bare":"qoder"}'
  && JSON.stringify(providerIdentity('caa-codearts')) === '{"prefix":"caa-","bare":"codearts"}'
  // ca- 不是 caa- 的前缀：caa-codearts 必须落在 caa- 上，不能落成 ca- + 'a-codearts'
  && JSON.stringify(providerIdentity('ca-codearts')) === '{"prefix":"ca-","bare":"codearts"}',
  JSON.stringify([providerIdentity('ofm-qoder'), providerIdentity('caa-codearts'), providerIdentity('ca-codearts')]))

ok('㊴ providerIdentity 对未打门面的裸 id、空串、null 都给空前缀',
  JSON.stringify(providerIdentity('codearts')) === '{"prefix":"","bare":"codearts"}'
  && JSON.stringify(providerIdentity('qoder')) === '{"prefix":"","bare":"qoder"}'
  && JSON.stringify(providerIdentity('')) === '{"prefix":"","bare":""}'
  && JSON.stringify(providerIdentity(null)) === '{"prefix":"","bare":""}',
  JSON.stringify([providerIdentity('codearts'), providerIdentity('qoder'), providerIdentity(''), providerIdentity(null)]))

ok('㊴ bareProvider 剥一次前缀，未命中前缀的 id 原样返回',
  bareProvider('ofm-qoder') === 'qoder' && bareProvider('caa-codearts') === 'codearts'
  && bareProvider('cq-qodercn') === 'qodercn' && bareProvider('qoder') === 'qoder'
  && bareProvider('') === '',
  JSON.stringify(['ofm-qoder', 'caa-codearts', 'cq-qodercn', 'qoder'].map(bareProvider)))

ok('㊴ canonicalProvider 保留前缀（同一插件的路由各算一份），裸 id 也原样',
  canonicalProvider('ofm-qoder') === 'ofm-qoder'
  && canonicalProvider('caa-codearts') === 'caa-codearts'
  && canonicalProvider('qoder') === 'qoder',
  JSON.stringify(['ofm-qoder', 'caa-codearts', 'qoder'].map(canonicalProvider)))

ok('㊴ providerEquals：裸配置能对上自己的前缀（groups.json 写裸 codearts 也能命中 ca-codearts）',
  providerEquals('codearts', 'ca-codearts') === true
  && providerEquals('ca-codearts', 'codearts') === true
  && providerEquals('qoder', 'ofm-qoder') === true,
  JSON.stringify([providerEquals('codearts', 'ca-codearts'), providerEquals('qoder', 'ofm-qoder')]))

ok('㊴ providerEquals：不同插件的前缀互不等价（ca-codearts ≠ caa-codearts，ofm-qoder ≠ caa-qoder）',
  providerEquals('ca-codearts', 'caa-codearts') === false
  && providerEquals('ofm-qoder', 'caa-qoder') === false
  && providerEquals('qoder', 'qoder-global') === false,
  JSON.stringify([providerEquals('ca-codearts', 'caa-codearts'), providerEquals('ofm-qoder', 'caa-qoder'), providerEquals('qoder', 'qoder-global')]))

ok('㊴ channelBare：别的插件前缀下的 id 一律不算本渠道（ca- 看到 caa-codearts 返回 null）',
  channelBare('ca-', 'caa-codearts') === null
  && channelBare('caa-', 'ca-codearts') === null,
  JSON.stringify([channelBare('ca-', 'caa-codearts'), channelBare('caa-', 'ca-codearts')]))

ok('㊴ channelBare：裸 id 对任何渠道都可见，本渠道前缀下的 id 剥成裸名',
  channelBare('ofm-', 'qoder') === 'qoder'
  && channelBare('cq-', 'qoder') === 'qoder'
  && channelBare('caa-', 'caa-codearts') === 'codearts',
  JSON.stringify([channelBare('ofm-', 'qoder'), channelBare('cq-', 'qoder'), channelBare('caa-', 'caa-codearts')]))

// (a) 全裸 id 的旧世界：认领结果必须与加前缀之前完全一致
ok('㊴ claimFreeChannels (a) 全裸 id：Our Free Model 吃九个渠道、codearts / workbuddy 各归各卡',
  claims(['qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini', 'codearts', 'workbuddy', 'workbuddy-global'])
  === JSON.stringify({
    'our-free-model': ['qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini'],
    codearts: ['codearts'], workbuddy: ['workbuddy', 'workbuddy-global'],
    trae: [], qoder: [], 'codearts-auth': [],
  }),
  claims(['qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini', 'codearts', 'workbuddy', 'workbuddy-global']))

// (b) 全前缀视图：归属由前缀决定，caa-codearts 归 Providers Hub 而不是 dsh-codearts
ok('㊴ claimFreeChannels (b) 全前缀视图：ca-codearts 归 codearts 卡，caa-* 归 codearts-auth 卡',
  claims(['ofm-qoder', 'ofm-trae', 'ca-codearts', 'cw-workbuddy', 'caa-codearts', 'caa-buddy', 'caa-opencode'])
  === JSON.stringify({
    'our-free-model': ['ofm-qoder', 'ofm-trae'], codearts: ['ca-codearts'], workbuddy: ['cw-workbuddy'],
    trae: [], qoder: [], 'codearts-auth': ['caa-codearts', 'caa-buddy', 'caa-opencode'],
  }),
  claims(['ofm-qoder', 'ofm-trae', 'ca-codearts', 'cw-workbuddy', 'caa-codearts', 'caa-buddy', 'caa-opencode']))

// (c) 混合视图：门面只覆盖了 Our Free Model，trae 还是裸 id
ok('㊴ claimFreeChannels (c) 混合视图（ofm-qoder + 裸 trae）两条都归 Our Free Model',
  claims(['ofm-qoder', 'trae']) === JSON.stringify({
    'our-free-model': ['ofm-qoder', 'trae'], codearts: [], workbuddy: [], trae: [], qoder: [], 'codearts-auth': [],
  }),
  claims(['ofm-qoder', 'trae']))

// (d) 撞号：专用连接器装了就自己认领 ct-trae，没装就让给 Our Free Model
ok('㊴ claimFreeChannels (d) 专用连接器装了：ct-trae 归 trae 卡，Our Free Model 不重复计数',
  claims(['ct-trae'], pkg => pkg === 'dsh-connect-trae') === JSON.stringify({
    'our-free-model': [], codearts: [], workbuddy: [], trae: ['ct-trae'], qoder: [], 'codearts-auth': [],
  }),
  claims(['ct-trae'], pkg => pkg === 'dsh-connect-trae'))
ok('㊴ claimFreeChannels (d) 专用连接器没装：同一条 ct-trae 让给 Our Free Model（否则两张卡都没有它）',
  claims(['ct-trae'], () => false) === JSON.stringify({
    'our-free-model': ['ct-trae'], codearts: [], workbuddy: [], trae: [], qoder: [], 'codearts-auth': [],
  }),
  claims(['ct-trae'], () => false))

// (e) 装没装未知（pluginManager 不可用）→ 按静态顺序认领，专用连接器优先
ok('㊴ claimFreeChannels (e) isInstalled 为 null 时按静态顺序认领（专用连接器先拿）',
  claims(['ct-trae'], () => null) === JSON.stringify({
    'our-free-model': [], codearts: [], workbuddy: [], trae: ['ct-trae'], qoder: [], 'codearts-auth': [],
  }),
  claims(['ct-trae'], () => null))

// 同一插件的裸 id 与它自己的前缀 id 同时在线（门面正在生效 / 还没生效的交界）：
// 两条都要认出、都要归同一张卡，且不能让 Providers Hub 抢走 qoder。
ok('㊴ claimFreeChannels 混合视图：裸 qoder 与 ofm-qodercn / caa-qoder 同时在线都归 Our Free Model',
  claims(['qoder', 'ofm-qodercn', 'caa-qoder', 'codearts']) === JSON.stringify({
    'our-free-model': ['qoder', 'ofm-qodercn', 'caa-qoder'], codearts: ['codearts'],
    workbuddy: [], trae: [], qoder: [], 'codearts-auth': [],
  }),
  claims(['qoder', 'ofm-qodercn', 'caa-qoder', 'codearts']))

// ⑯ 前缀解析顺序：裸 qoder 在 ofm-qoder 与 caa-qoder 同时在线时解析到 ofm-qoder
// （PROVIDER_PREFIXES 的顺序＝推荐表数组顺序：Our Free Model 在聚合渠道里先认领，
//  卡片排第几由 FREE_CHANNEL_LEAD_ID 单独决定，不影响这里）。
// liveProviderIdOf 在 apply 闭包里，所以从 /session-model 这条路验证它写进 selection 的值。
llmStub = { listProviders: () => [{ id: 'caa-qoder' }, { id: 'ofm-qoder' }] }
const pfxOrderAgent = makeAgent('pfx-order-1', {}, 'm1')
agents.push(pfxOrderAgent)
await api('POST', '/session-group', { sessionId: 'pfx-order-1', groupId: 'g2', mode: 'route' })
await api('POST', '/session-model', { sessionId: 'pfx-order-1', provider: 'qoder', model: 'm1' })
ok('㊴ 裸 qoder 在 ofm-qoder 与 caa-qoder 同时在线时解析到 ofm-qoder（顺序＝卡片顺序）',
  appended.filter(a => a.id === 'pfx-order-1' && a.type === 'model/selection').at(-1)?.data?.provider === 'ofm-qoder',
  JSON.stringify(appended.filter(a => a.id === 'pfx-order-1').at(-1)?.data))
llmStub = undefined

// ⑰ 失败键按裸名合计：ofm-qoder 的失败必须让分组里那条裸 qoder 也显示「当日失败」，
// 否则路由会立刻再选中它（liveProviderIdOf 又解析回 ofm-qoder），形成失败死循环。
const pfxGroup = (await api('POST', '/groups', {
  name: 'zz-prefix-check',
  models: [
    { provider: 'qoder', model: 'pfx-m1', priority: 1 },
    { provider: 'qoder', model: 'pfx-m2', priority: 2 },
  ],
})).body.group
await api('POST', '/failed/mark', { provider: 'ofm-qoder', model: 'pfx-m1' })
const pfxFailed = (await api('GET', '/status')).body.groups.find(g => g.id === pfxGroup.id)?.models.find(m => m.model === 'pfx-m1')
ok('㊴ 失败键按裸名：ofm-qoder 的失败让分组里的裸 qoder 条目也变成「当日失败」',
  pfxFailed?.failed === true, JSON.stringify(pfxFailed))

// ⑱ 解除失败也走 providerEquals：界面传的是裸 qoder，失败表里记的可能是 ofm-qoder，
// 两边必须能对上（不同插件前缀之间仍不等价，见 ⑧ 那条断言）。
await api('POST', '/failed/reset', { provider: 'qoder', model: 'pfx-m1' })
const pfxCleared = (await api('GET', '/status')).body.groups.find(g => g.id === pfxGroup.id)?.models.find(m => m.model === 'pfx-m1')
ok('㊴ 解除失败按 providerEquals：传裸 qoder 能清掉 ofm-qoder 记下的那条当日失败',
  pfxCleared?.failed === false, JSON.stringify(pfxCleared))

// ⑲ 分组条目按 providerEquals 匹配注册表 id：当前模型是 ofm-qoder/pfx-m1，分组里是裸
// 'qoder' 且该条此刻不在生效时段 —— 必须能被认出来并换走。若 groupMember 用 ===，
// 查不到条目 → routable() 的时段检查被跳过 → 会话原地不动。
const pfxGmGroup = (await api('POST', '/groups', {
  name: 'zz-prefix-groupmember',
  models: [
    { provider: 'qoder', model: 'pfx-m1', priority: 1, windows: [{ from: badHour, to: badHour }] },
    { provider: 'qoder', model: 'pfx-m2', priority: 2 },
  ],
})).body.group
const pfxGmAgent = makeAgent('pfx-gm-1', {}, 'pfx-m1')
agents.push(pfxGmAgent)
await api('POST', '/session-group', { sessionId: 'pfx-gm-1', groupId: pfxGmGroup.id, mode: 'route' })
pfxGmAgent.model.select({ provider: 'ofm-qoder', model: 'pfx-m1' })
const pfxGmAfter = await runPreStep('pfx-gm-1')
ok('㊴ groupMember 按 providerEquals 对上注册表 id：ofm-qoder 的出窗条目被换到组内下一个',
  pfxGmAfter === 'pfx-m2', JSON.stringify({ after: pfxGmAfter, sel: pfxGmAgent.model.current() }))

// 收尾：临时分组与失败记账都清掉，后面的段落还要用同一份 ctx / groups
await api('DELETE', '/groups/' + encodeURIComponent(pfxGroup.id))
await api('DELETE', '/groups/' + encodeURIComponent(pfxGmGroup.id))
await api('POST', '/failed/reset', {})
await api('POST', '/capacity/reset', {})
ok('㊴ 自检用的临时分组与失败记账已清掉',
  (await api('GET', '/status')).body.groups.every(g => g.id !== pfxGroup.id && g.id !== pfxGmGroup.id))

// ── ㊵ qoder 压缩 shim 认领注册表里的 adapter：一个裸名可能有多条活路由 ──────
// 这一段补的是「㊴ 覆盖不到的装配路径」：collectTargets 不经过 host.mjs，改坏它
// offline-check 原本抓不到（上线时真发生过一次：数组误用 .has()，shim 整个启动失败，
// 263 项仍全绿）。断言放在导出的纯函数 collectShimRegistrations 上。
//
// 多前缀之后**同一个裸名会有多个活 adapter**（ofm-qoder 走 dsh-our-free-model 内联的
// encryptor，caa-qoder 走 dsh-providers-hub（旧名 dsh-codearts-auth）自己那份 qoder-wasm.js —— 两份是不同的类），
// 所以这里必须**逐个全收**：只挑一条会漏掉另一条，而 /status 仍显示已接管。
const shimMap = (ids) => new Map(ids.map((id) => [id, { adapter: { tag: id } }]))
const shimIds = (ids) => collectShimRegistrations(shimMap(ids)).adapters.map(a => a.id)
const shimMissing = (ids) => collectShimRegistrations(shimMap(ids)).missing
ok('㊵ 无门面：注册表里是裸 qoder/qodercn 时两条都命中，id 原样带出',
  JSON.stringify(shimIds(['qoder', 'qodercn'])) === '["qoder","qodercn"]'
  && shimMissing(['qoder', 'qodercn']).length === 0,
  JSON.stringify(shimIds(['qoder', 'qodercn'])))
ok('㊵ 门面态：ofm-qoder 与 caa-qoder 同时在线时两条都收（两条各有自己的加密器拷贝）',
  JSON.stringify(shimIds(['ofm-qoder', 'caa-qoder', 'qodercn'])) === '["ofm-qoder","caa-qoder","qodercn"]'
  && shimMissing(['ofm-qoder', 'caa-qoder', 'qodercn']).length === 0,
  JSON.stringify({ ids: shimIds(['ofm-qoder', 'caa-qoder', 'qodercn']), missing: shimMissing(['ofm-qoder', 'caa-qoder', 'qodercn'])}))
ok('㊵ 同名多条：按 SHIM_PROVIDER_IDS 顺序分组（qoder 在 qodercn 前），组内保持注册表枚举顺序',
  JSON.stringify(shimIds(['caa-qodercn', 'caa-qoder', 'qoder'])) === '["caa-qoder","qoder","caa-qodercn"]',
  JSON.stringify(shimIds(['caa-qodercn', 'caa-qoder', 'qoder'])))
ok('㊵ missing 只报「一条都没命中」的裸名：同名里坏一条不影响另一条',
  JSON.stringify(shimMissing(['ofm-qoder'])) === '["qodercn"]'
  && JSON.stringify(shimIds(['ofm-qoder'])) === '["ofm-qoder"]',
  JSON.stringify({ ids: shimIds(['ofm-qoder']), missing: shimMissing(['ofm-qoder'])}))
ok('㊵ 注册表里只有别的渠道时两个裸名都算缺失（notes 文案照旧，不静默接管）',
  JSON.stringify(shimMissing(['ca-codearts', 'trae', 'caa-buddy'])) === '["qoder","qodercn"]',
  JSON.stringify(shimMissing(['ca-codearts', 'trae', 'caa-buddy'])))
ok('㊵ 注册表缺失/不可枚举不抛错，只是全部记为缺失',
  JSON.stringify(collectShimRegistrations(null).missing) === '["qoder","qodercn"]'
  && JSON.stringify(collectShimRegistrations(new Map()).missing) === '["qoder","qodercn"]',
  JSON.stringify(collectShimRegistrations(null)))
ok('㊵ 注册表的值就是 adapter 本身（不带 .adapter 包装）时同样命中',
  JSON.stringify(collectShimRegistrations(new Map([['caa-qoder', { prepareInfer() {} }]])).adapters.map(a => a.id)) === '["caa-qoder"]',
  JSON.stringify(collectShimRegistrations(new Map([['caa-qoder', { prepareInfer() {} }]])).adapters.map(a => a.id)))

// ── ㊶ connect-qoder（@dmh2002/dsh-connect-qoder）：路由形态 + 图片预算运行时补丁 ──
// 这条渠道是**明文 loopback**（pi-ai 适配器把请求发到它自己进程内的
// http://127.0.0.1:<port>/v1/chat/completions），bili 的 isModelApiUrl 只看路径后缀、
// 不看主机名，所以它本来就有压缩 —— 不该被当成旁路降级（qoder-route-kind.mjs）。
// 但它自建的 profile 缺 DSH 0.2.3 要读的 requestImageBudgetCount，导致
// maxImageBytes 算成 NaN、贴图报「Image request maxImageBytes must be a positive
// integer.」（qoder-image-budget.mjs）。这两件事都在这里钉住。
{
  // connect-qoder 的 REQUEST_IMAGE_BUDGETS：只有旧字段名 requestImageMaxBytes，
  // 没有 requestImageBudgetCount —— 这正是 NaN 的来源。
  const connectQoderProfile = () => ({
    provider: 'qoder',
    displayName: 'Qoder',
    streamIdleTimeoutMs: 30000,
    configuredMaxTokens: 32000,
    modelErrors: new Map(),
    maxRequestImageBytes: 20971520,
    requestImagePixelBudget: 4194304,
    requestImageMaxBytes: 1048576,
    maxRequestImages: 50,
    imageOffloadCountQuantum: 10,
    piProvider: { id: 'qoder', models: [{ id: 'qmodel_latest', baseUrl: 'http://127.0.0.1:51234/v1' }] },
  })
  // 宿主 lib/index.js 的 resolveImageRequestBudget 逐字复刻 + attachment-local
  // request-image.ts 的 checkedInteger 闸门（NaN 会穿过后面的 `maxImageBytes < 1`）。
  const hostMaxImageBytes = (profile) => {
    const allocated = Math.floor(profile.maxRequestImageBytes / profile.requestImageBudgetCount / 4) * 3
    const maxImageBytes = Math.min(allocated, profile.maxImageBytes ?? 1048576)
    if (!(Number.isSafeInteger(maxImageBytes) && maxImageBytes > 0)) {
      throw new Error('Image request maxImageBytes must be a positive integer.')
    }
    return maxImageBytes
  }
  const before = connectQoderProfile()
  let beforeErr = ''
  try { hostMaxImageBytes(before) } catch (e) { beforeErr = e.message }
  ok('㊶ connect-qoder 原始 profile 会触发用户报的那句 maxImageBytes 错误（复现根因）',
    beforeErr === 'Image request maxImageBytes must be a positive integer.', beforeErr || '未抛错')

  const profiles = new Map([['qoder', connectQoderProfile()]])
  const adapter = { config: { profiles: () => profiles } }
  const registry = new Map([['qoder', { provider: 'qoder', adapter }]])
  const ctxQ = { get: (n) => (n === 'llm' ? { adapters: registry, listProviders: () => [{ id: 'qoder' }] } : undefined) }
  const rows = collectQoderProfiles(ctxQ)
  const patched = profiles.get('qoder')
  ok('㊶ collectQoderProfiles 命中 connect-qoder 的 profile 并补齐两个字段',
    rows.length === 1 && rows[0].changed === true
    && patched.requestImageBudgetCount === 14 && patched.maxImageBytes === 1048576,
    JSON.stringify(rows))
  ok('㊶ 补丁后宿主判据给出正整数 1 MiB（贴图不再报错）',
    hostMaxImageBytes(patched) === 1048576, String(hostMaxImageBytes(patched)))
  ok('㊶ 14 是「均分份额仍高于 1 MiB」的除数（15 差一字节、20 更低），故 cap 落在 1 MiB',
    allocatedImageBytes(patched) === 1123473
    && effectiveMaxImageBytes(patched) === 1048576
    && Math.floor(20971520 / 15 / 4) * 3 === 1048575,
    JSON.stringify({ allocated: allocatedImageBytes(patched), eff: effectiveMaxImageBytes(patched) }))
  ok('㊶ 补丁幂等：已合规的 profile 不再改动',
    patchImageBudgetProfile(patched) === false)
  ok('㊶ 只碰 qoder 家族：其它渠道的 profile 即使结构相同也不动',
    (() => {
      const other = connectQoderProfile(); other.provider = 'other'
      const otherProfiles = new Map([['other', other]])
      const out = collectQoderProfiles({ get: (n) => (n === 'llm' ? {
        adapters: new Map([['other', { adapter: { config: { profiles: () => otherProfiles } } }]]),
      } : undefined) })
      return out.length === 0 && other.requestImageBudgetCount === undefined
    })())

  const kind = qoderRouteKindOf('qoder', registry, () => false)
  ok('㊶ connect-qoder 路由判为 native-loopback（bili 原生压缩，不降级）',
    kind.kind === 'native-loopback' && isLoopbackBaseUrl(kind.baseUrl),
    JSON.stringify(kind))
  ok('㊶ adapterBaseUrlOf 从 piProvider.models[].baseUrl 读到 loopback 地址',
    adapterBaseUrlOf(adapter) === 'http://127.0.0.1:51234/v1', adapterBaseUrlOf(adapter))
  // 多前缀共存：精确 id 优先，不能被同裸名的另一条路由抢走。
  const registryMixed = new Map([
    ['caa-qoder', { adapter: { config: { profiles: () => new Map([['qoder', { ...connectQoderProfile(), piProvider: undefined, baseUrl: 'https://api.example.com/v1' }]]) } } }],
    ['qoder-global', { adapter: { config: { profiles: () => new Map([['qoder-global', connectQoderProfile()]]) } } }],
  ])
  const kindG = qoderRouteKindOf('qoder-global', registryMixed, () => false)
  ok('㊶ 多前缀下按精确 id 命中 qoder-global（不被 caa-qoder 抢走）',
    kindG.id === 'qoder-global' && kindG.kind === 'native-loopback', JSON.stringify(kindG))
  // 老形态（channel-pack 加密器，无 baseUrl）不受影响：有 prepareInfer 仍按 shim 判。
  const encRegistry = new Map([['qodercn', { adapter: { prepareInfer() {} } }]])
  ok('㊶ 无 loopback baseUrl 的加密器仍判 encrypted / shim 接管后 shim-patched（不被误当 loopback）',
    qoderRouteKindOf('qodercn', encRegistry, () => false).kind === 'encrypted'
    && qoderRouteKindOf('qodercn', encRegistry, () => true).kind === 'shim-patched',
    JSON.stringify({
      enc: qoderRouteKindOf('qodercn', encRegistry, () => false).kind,
      cov: qoderRouteKindOf('qodercn', encRegistry, () => true).kind,
    }))
  ok('㊶ 非 qoder 家族一律 unknown（不干扰其它渠道）',
    qoderRouteKindOf('ca-codearts', registry, () => true).kind === 'unknown')

  // 认领时机：connect-qoder 与本插件谁先 apply 没有保证。adapter 晚到（apply 时注册表
  // 还是空的、或装的是另一份 profile 对象）时，必须靠 llm/adapters-updated 事件补上，
  // 且不能依赖 1500ms 的定时器。这里用空注册表启动，再「晚注册」adapter，断言事件路径
  // 立刻就修好了。
  {
    let liveRegistry = new Map()
    const listeners = []
    const lateCtx = {
      get: (n) => (n === 'llm' ? { adapters: liveRegistry } : undefined),
      on: (event, fn) => { if (event === 'llm/adapters-updated') listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) } },
    }
    const handle = startQoderImageBudgetFix({ ctx: lateCtx, intervalMs: 3600000, maxTicks: 1 })
    ok('㊶ 补丁启动时注册表为空：无改动、但事件钩子已挂上',
      handle.status().patchedProfiles === 0 && handle.status().eventHooked === true,
      JSON.stringify(handle.status()))
    const lateProfile = connectQoderProfile()
    liveRegistry = new Map([['qoder', { adapter: { config: { profiles: () => new Map([['qoder', lateProfile]]) } } }]])
    for (const fn of listeners) fn()
    ok('㊶ adapter 晚注册时靠 llm/adapters-updated 立刻补齐（不靠定时器）',
      lateProfile.requestImageBudgetCount === 14 && lateProfile.maxImageBytes === 1048576
      && handle.status().patchedProfiles === 1,
      JSON.stringify({ count: lateProfile.requestImageBudgetCount, max: lateProfile.maxImageBytes, st: handle.status() }))
    const before = lateProfile.requestImageBudgetCount
    for (const fn of listeners) fn()
    ok('㊶ 事件重复触发不会重复计数（幂等：已合规不改动）',
      handle.status().patchedProfiles === 1 && lateProfile.requestImageBudgetCount === before)
    handle.stop()
    ok('㊶ stop 摘掉事件钩子，之后注册表变化不再修补',
      (() => {
        const after = connectQoderProfile()
        liveRegistry = new Map([['qoder', { adapter: { config: { profiles: () => new Map([['qoder', after]]) } } }]])
        for (const fn of listeners.slice()) fn()
        return after.requestImageBudgetCount === undefined && handle.status().patchedProfiles === 1
      })())
  }

  // 宿主接线：/status.compressionGuard 要暴露每条 qoder 路由的形态（connect-qoder 显示
  // native-loopback），并且 native-loopback 时该裸名算「已覆盖」而不是「待接管」。
  const ctxPre = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
  let routeHandlerPre = null
  ctxPre.get = (name) => (name === 'llm'
    ? { adapters: registry, listProviders: () => [{ id: 'qoder' }] }
    : baseGet(name))
  ctxPre.on = (event, fn, options) => ctx.on(event, fn, options)
  ctxPre.inject = (_n, cb) => cb({
    webServer: { register(spec) { routeHandlerPre = spec.handler; return () => {} } },
    effect() {}, interval() { return () => {} },
  })
  const BILI_KEY = '__BILI_DSH_COMPACTION_VERDICT__'
  const prevVerdict = globalThis[BILI_KEY]
  globalThis[BILI_KEY] = 'active'
  applyTwice(ctxPre, { dataDir: dir, uncompressedProviders: ['qoder'] })
  const resPre = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
  const reqPre = new EventEmitter()
  reqPre.method = 'GET'; reqPre.url = '/api/model-failover/status'
  routeHandlerPre(reqPre, resPre)
  reqPre.emit('end')
  await new Promise((r) => setTimeout(r, 30))
  const guardPre = JSON.parse(resPre.body || '{}').compressionGuard ?? {}
  ok('㊶ /status.compressionGuard 报出 qoder 路由形态 native-loopback 且不再算旁路',
    (guardPre.qoderRoutes ?? []).some((r) => r.id === 'qoder' && r.kind === 'native-loopback')
    && !(guardPre.shimPending ?? []).includes('qoder'),
    JSON.stringify({ routes: guardPre.qoderRoutes, pending: guardPre.shimPending, covered: guardPre.shimCovered }))  // 端点族表：protocolGaps 不再只盯 TRAE，而要覆盖所有「wire 不在 bili 白名单」的渠道，
  // 并且每条都要带可执行的修法（界面要能说清「怎么办」）。Gemini / Responses 是原生可压的，
  // 绝不能出现在这张表里——那会误导用户去关压缩。
  const gapRows = guardPre.protocolGaps ?? []
  const gapIds = gapRows.map((row) => row.provider)
  ok('㊷ /status.compressionGuard.protocolGaps 覆盖端点白名单外的协议（含 accio）且每条带修法',
    gapIds.includes('accio')
    && gapRows.every((row) => typeof row.fix === 'string' && row.fix !== '')
    && !gapIds.includes('gemini') && !gapIds.includes('astudio') && !gapIds.includes('minimax'),
    JSON.stringify(gapRows))
  if (prevVerdict === undefined) delete globalThis[BILI_KEY]
  else globalThis[BILI_KEY] = prevVerdict
}

// 插件市场详情页渲染 locale meta.detail 指到的文档，图片按文档所在目录解析
// （packages/util/plugin-detail/src/document.ts 的 detailImage）：所以详情文档写在
// docs/ 里、图片用同级相对路径，文件也必须在 package.json 的 files 里才随包发布。
for (const [localeFile, docFile] of [['locale/zh.json', 'docs/market.zh.md'], ['locale/en.json', 'docs/market.en.md']]) {
  const meta = JSON.parse(readFileSync(new URL('./' + localeFile, import.meta.url), 'utf8')).meta
  const base = docFile.slice('docs/'.length)
  ok('㉞ ' + localeFile + ' 的 meta.detail 指向市场详情文档，且该文档引用的截图都在包里',
    meta.detail === docFile
    && existsSync(new URL('./' + docFile, import.meta.url))
    && pkg.files.includes(docFile)
    && [...readFileSync(new URL('./' + docFile, import.meta.url), 'utf8').matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)]
      .every(m => m[1].startsWith('http') || (existsSync(new URL('./docs/' + m[1], import.meta.url)) && pkg.files.includes('docs/' + m[1]))),
    String(meta.detail) + ' / ' + base)
}

ok('㉞ 每个渠道给出 GitHub 仓库地址，并提供一键复制',
  clientText.includes("repo: 'https://github.com/elegant01/dsh-codearts'")
  && clientText.includes("repo: 'https://github.com/dingminhua/dsh-connect-workbuddy'")
  && clientText.includes("repo: 'https://github.com/Ebony-Vinyl/dsh-our-free-model'")
  && clientText.includes("repo: 'https://github.com/dingminhua/dsh-connect-trae'")
  && clientText.includes("repo: 'https://github.com/dingminhua/dsh-connect-qoder'")
  // 第二个聚合渠道的仓库是 dsh-providers-hub 上游（zhuweiyou/… 是 fork；安装 spec 跟随市场写新名）
  && clientText.includes("repo: 'https://github.com/iJetLi/dsh-providers-hub'")
  && clientText.includes('function copyText(')
  && clientText.includes("navigator.clipboard.writeText")
  && clientText.includes("'复制链接'"))

ok('㉞ 弹窗有「免费渠道」页签，只在停在该页签时读一次，安装按钮走本插件的 HTTP 接口',
  clientText.includes("setTab('channels')")
  && clientText.includes("tab !== 'channels'")
  && clientText.includes("apiGet(API + '/free-channels')")
  && clientText.includes("apiSend(API + '/free-channels/install', 'POST'")
  && clientText.includes("'免费渠道'"))

// 优先展示的那张卡：宿主用 FREE_CHANNEL_LEAD_ID 决定卡片顺序，浏览器半在「宿主还没回话」
// 的兜底分支里要用同一个 id，两边各改一半会让冷启动时的顺序与宿主不一致。
const hostLeadId = /const FREE_CHANNEL_LEAD_ID = '([^']+)'/.exec(readFileSync(new URL('./host.mjs', import.meta.url), 'utf8'))?.[1]
const clientLeadId = /var LEAD_CHANNEL_ID = '([^']+)'/.exec(clientText)?.[1]
ok('㉞ 卡片优先项在宿主与浏览器半各写一份且一致（都指向 Providers Hub）',
  hostLeadId === 'codearts-auth' && clientLeadId === hostLeadId,
  `host=${hostLeadId} client=${clientLeadId}`)
ok('㉞ 优先项只改展示顺序：认领仍按推荐表原数组（Our Free Model 先认领，Providers Hub 只拿剩下的）',
  (() => {
    const claims = (ids) => claimFreeChannels({
      channels: PREFIX_CHANNELS, providerIds: ids, isInstalled: () => null,
    })
    // 只有 caa- 那条时它归 Providers Hub（没人跟它抢）
    const alone = claims(['caa-buddy'])
    // 两条 qoder 同时在线时 ofm-qoder 与 caa-qoder 都归 Our Free Model —— 聚合渠道按原数组
    // 先后认领，把卡片提前不影响这件事；Providers Hub 只拿它独占的那些 id。
    const both = claims(['caa-qoder', 'ofm-qoder', 'caa-buddy'])
    return JSON.stringify(alone.get('codearts-auth')) === '["caa-buddy"]'
      && JSON.stringify(both.get('our-free-model')) === '["caa-qoder","ofm-qoder"]'
      && JSON.stringify(both.get('codearts-auth')) === '["caa-buddy"]'
  })(),
  JSON.stringify(Object.fromEntries(claimFreeChannels({
    channels: PREFIX_CHANNELS,
    providerIds: ['caa-qoder', 'ofm-qoder', 'caa-buddy'],
    isInstalled: () => null,
  }))))

// ── ㉟ 路由分组页签：调优先级与移出分组 ────────────────────────────────────
// 这两件事在页签里就地做（不用开「编辑」弹窗），落到宿主已有的两个入口：
// 上/下移 = 交换两个条目的 priority 后整表送回 PUT /groups；移出 = 同一入口去掉一条。
// 下面既守界面接线，也守宿主这两个入口真的「只动被动的条目」。
ok('㉟ 分组页签每个模型带 ↑ ↓ ✕，分别调顺序与移出本分组',
  clientText.includes("moveGroupModel(g, idx, -1)")
  && clientText.includes("moveGroupModel(g, idx, 1)")
  && clientText.includes("removeGroupModel(g, m.provider, m.model)")
  && clientText.includes("}, '↑')") && clientText.includes("}, '↓')") && clientText.includes("}, '✕')"))

ok('㉟ 首/末位没有可去方向时按钮压暗并禁用，而不是点了没反应',
  clientText.includes('disabled: idx === 0')
  && clientText.includes('disabled: idx === list.length - 1')
  && clientText.includes('idx === 0 ? S.mIconOff : {}')
  && clientText.includes("mIconOff: { opacity: .25, cursor: 'default' }"))

ok('㉟ 调顺序只交换相邻两条的 priority（不整体重排，没动过的优先级保持原样）',
  clientText.includes('var a = Object.assign({}, sorted[index])')
  && clientText.includes('var b = Object.assign({}, sorted[j])')
  && clientText.includes('if (pa !== pb) { a.priority = pb; b.priority = pa }')
  && clientText.includes("apiSend(API + '/groups', 'PUT', { id: g.id, models: sorted })"))

// 宿主侧：整表替换要保持每条自己的时段/截止日/禁用，移走一条不动其余
const gCreated = (await api('POST', '/groups', {
  name: 'zz-move-check',
  models: [
    {
      provider: 'a', model: 'm1', priority: 5, windows: [{ from: 1, to: 2 }],
      weekdays: [1, 3],
    },
    { provider: 'a', model: 'm2', priority: 9 },
  ],
})).body
const gId = gCreated.group.id
const gNow = (await api('GET', '/status')).body.groups.find(g => g.id === gId)
ok('㉟ 新建分组的条目按给定 priority（5 / 9）落库',
  JSON.stringify(gNow.models.map(m => m.priority)) === '[5,9]', JSON.stringify(gNow.models))

// 与 client.js 相同的做法：把 m2 上移一位
const ordered = gNow.models.slice().sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
const up = { ...ordered[1] }
const down = { ...ordered[0] }
const pa = up.priority ?? 99
const pb = down.priority ?? 99
if (pa !== pb) { up.priority = pb; down.priority = pa }
ordered[0] = up
ordered[1] = down
const moved = await api('PUT', '/groups', { id: gId, models: ordered })
const m1 = moved.body.group.models.find(m => m.model === 'm1')
const m2 = moved.body.group.models.find(m => m.model === 'm2')
ok('㉟ 上移一位：两条交换 priority，而 m1 的闸门原样带过去',
  m2.priority === 5 && m1.priority === 9
  && JSON.stringify(m1.gates) === '[{"windows":[{"from":1,"to":2}],"weekdays":[1,3],"mode":"allow","enabled":true}]',
  JSON.stringify(moved.body.group.models))

const removed = await api('PUT', '/groups', { id: gId, models: moved.body.group.models.filter(m => m.model !== 'm1') })
ok('㉟ 移出分组：只少那一条，剩下那条的 order 与内容不动',
  removed.body.group.models.length === 1
  && removed.body.group.models[0].model === 'm2'
  && removed.body.group.models[0].priority === 5,
  JSON.stringify(removed.body.group.models))
await api('DELETE', '/groups/' + encodeURIComponent(gId))
ok('㉟ 自检用的临时分组已清掉',
  (await api('GET', '/status')).body.groups.every(g => g.id !== gId))

// ── ㊱ 数据看板：口径说明默认收起，P50 / P90 有解释 ─────────────────────
// 说明常驻会白白吃掉表格高度，改成可折叠；P90 是分位数，不写清楚没人该猜得出。
ok('㊱ 看板的指标说明默认收起，点一下才展开',
  clientText.includes('var metricsHelpPair = React.useState(false)')
  && clientText.includes("metricsHelp && e('div', { style: { fontSize: '11px'")
  && clientText.includes("metricsHelp && e('div', { style: S.metricsNote }")
  && clientText.includes('setMetricsHelp(!metricsHelp)')
  && clientText.includes("'收起指标说明 ▴'"))

ok('㊱ 说明里解释 P50 / P90 是分位数（P90 = 90% 的请求都比它快）',
  clientText.includes('P50 / P90 是同一批采样的分位数')
  && clientText.includes('P90 表示 90% 的请求都比它快')
  && clientText.includes('首字给 P90'))

// ── ㊱′ token 列的副行：缓存命中率百分比，明细进悬停 / 点开 ────────────────
// 副行只留一个命中率数字（四个拆分数挤进一格会被列宽截掉），明细仍然一步可得：
// 桌面靠悬停，触屏靠点开——触屏上没有悬停，入口不能只剩 title。
// 副行不写「缓存命中率」四个字：格子里只有一个百分比，标签是噪音，含义由悬停
// 提示与展开的明细给出。
ok('㊱′ token 副行是缓存命中率百分比（不摊四个数，也不带文字标签）',
  clientText.includes("(rangeRatio === null ? '—' : fmtRatio(rangeRatio))")
  && !clientText.includes("'缓存命中率 ' + (rangeRatio")
  && !clientText.includes('var split = []')
  && !clientText.includes('split.map('))

ok('㊱′ 缓存命中率的分母是 billed input（输入 + 命中 + 写入），不是输入 + 输出',
  clientText.includes('function cacheHitRatioOf(inT, readT, writeT)')
  && clientText.includes('var billedInput = input + read + write')
  && clientText.includes('return (read + write) / billedInput'))

ok('㊱′ 区间内四个拆分放在副行的悬停提示里，明细可点开（触屏没有悬停）',
  clientText.includes("title: '所选区间内的用量拆分：\\n输入 '")
  && clientText.includes("onClick: function () {\n                      setDetailOpen(function (prev) {")
  && clientText.includes("'↑输入 ' + fmtTokens(rangeIn)")
  && clientText.includes("'命中 ' + fmtTokens(rangeRead)")
  && clientText.includes("'写入 ' + fmtTokens(rangeWrite)")
  && clientText.includes("'↓输出 ' + fmtTokens(rangeOut)"))

ok('㊱′ 区间内没有用量时不画副行（不写 0%）',
  clientText.includes("rangeTotal !== null && e('button', {")
  && clientText.includes("rangeTotal !== null && detailOpen[k] && e('div', { style: S.metricsNumDetail }"))

// 表头顺序、行内单元格顺序、列模板必须一致：只改表头不改单元格会让数据错位。
const headStart = clientText.indexOf('metricsHeadStyle(layout.fullscreen)')
// 表头之后的第一处 sorted.map 才是看板的行映射（文件里更早还有两处同名的）
const headOrder = [...clientText.slice(
  headStart,
  clientText.indexOf('sorted.map(', headStart),
).matchAll(/sortHead\('(\w+)', '([^']+)'/g)].map(m => m[2])
const rowStart = clientText.indexOf("return e('div', { key: k, style: style },")
const rowText = clientText.slice(rowStart, rowStart + 30000)
const cellOrder = ['metricsCellModel', 'tokenCell(r)', 'p90Cell(r.ttftP50', 'speedCell(r)', 'rateCell(r)',
  'metricsConcEdit', 'metricsTagCell']
  .map(k => [rowText.indexOf(k), k]).sort((a, b) => a[0] - b[0]).map(x => x[1])
const deskCols = /metricsRow: \{[\s\S]*?gridTemplateColumns: '([^']+)'/.exec(clientText)[1]
  .replace(/minmax\([^)]*\)/g, 'X').split(/\s+/).filter(Boolean).length
const fullCols = /gridTemplateColumns: '([^']+)',\s*\n\s*minWidth: '([^']+)'/.exec(clientText)[1]
  .split(/\s+/).filter(Boolean).length
ok('㊱′ 表头、行内单元格、列模板三者同一套列序',
  headOrder.join(',') === '模型,token,首字,速度,成功率,并发,状态'
  && cellOrder.length === 7
  && deskCols === 7 && fullCols === 7,
  JSON.stringify({ headOrder, cellOrder, deskCols, fullCols }))

// token 列的副行是百分比（不带文字标签），成功率列只放百分比。列宽按内容定，
// 桌面与全屏两套模板必须一致，否则全屏那一套会把副行截成省略号。
const deskColsRaw = /metricsRow: \{[\s\S]*?gridTemplateColumns: '([^']+)'/.exec(clientText)[1]
  .replace(/minmax\([^)]*\)/g, 'X').split(/\s+/).filter(Boolean)
const fullColsRaw = /gridTemplateColumns: '([^']+)',\s*\n\s*minWidth: '([^']+)'/.exec(clientText)[1]
  .split(/\s+/).filter(Boolean)
ok('㊱″ token 列收窄到 100px、成功率列收窄到 42px',
  deskColsRaw[1] === '100px' && deskColsRaw[4] === '42px'
  && fullColsRaw[1] === '100px' && fullColsRaw[4] === '42px',
  JSON.stringify({ deskColsRaw, fullColsRaw }))

// 输入框里供应商名右边的看板按钮：点一下直接开分区弹框并停在数据看板页签。
ok('㊱″ 输入框里有看板按钮，点了直接停在数据看板页签',
  clientText.includes("'aria-label': '打开数据看板'")
  && clientText.includes('onClick: function () { openDashboard() }')
  && clientText.includes("setTab('dashboard')")
  && clientText.includes('open && ((dialogMode || forceDialog) ? dialog() : dropdown())'),
  null)

// 看板按钮不能嵌在选型按钮里（button 里嵌 button 不合法），所以标签拆成
// 两段按钮：供应商名一段、模型名一段，中间是看板按钮。
const labelBlock = clientText.slice(clientText.indexOf('e(\'div\', { style: S.triggerLabel }'),
  clientText.indexOf('open && ((dialogMode || forceDialog)'))
const chartAt = labelBlock.indexOf('S.chartBtn')
const modelNameAt = labelBlock.indexOf('S.triggerName')
// 看板按钮与模型名按钮是兄弟：看板按钮的元素必须在模型名按钮之前闭合。
const chartClosedBeforeModel = chartAt >= 0 && modelNameAt > chartAt
  && labelBlock.slice(chartAt, modelNameAt).includes('}),')
ok('㊱″ 触发区拆成两段按钮，看板按钮在供应商名之后',
  labelBlock.indexOf('S.triggerProvider') >= 0
  && chartAt > labelBlock.indexOf('S.triggerProvider')
  && modelNameAt > chartAt
  && chartClosedBeforeModel,
  null)

// ── ㊲ CodeArts 凭据镜像：并入本插件后仍按原判据镜像（原 dsh-codearts-resign-bridge）──
// 这段既守静态接线（宿主挂载 / 设置页 / 手动同步入口），也用临时账号库跑一遍真实同步：
// 镜像的判据是「每个可用账号 → 一个候选 ref」，写进去的字段名必须是 bili 解析认的那三个。
const bridgeModule = await import(new URL('./codearts-resign-bridge.mjs', import.meta.url))
const hostText = readFileSync(new URL('./host.mjs', import.meta.url), 'utf8')
ok('㊲ 宿主静态挂载了凭据镜像，并把现场放进 /status.resignBridge',
  hostText.includes("from './codearts-resign-bridge.mjs'")
  && hostText.includes('startCodeartsResignBridge({')
  && hostText.includes('resignBridge: describeResignBridge(),')
  && hostText.includes('if (resignBridgeHandle) resignBridgeHandle.stop()'))

ok('㊲ 设置页可改开关与间隔，另有「立即同步」的独立入口',
  hostText.includes('settings.resignBridgeEnabled')
  && hostText.includes('settings.resignBridgeIntervalSeconds')
  && hostText.includes('/resign-bridge/sync')
  && clientText.includes("'CodeArts 凭据镜像'")
  && clientText.includes("API + '/resign-bridge/sync'"))

// 真跑一遍：临时账号库 + 假 credentials 服务，不碰真实凭据
const bridgeDir = mkdtempSync(join(tmpdir(), 'mfm-resign-'))
const accountsPath = join(bridgeDir, 'accounts.json')
const jetHubPath = join(bridgeDir, 'state.json')
const expired = new Date(Date.now() - 3600_000).toISOString()
// 同一份到期时间在下面两次写盘里复用：轮换必须只因为 AK 变，不能因为时间戳变
const expSoon = new Date(Date.now() + 3600_000).toISOString()
writeFileSync(accountsPath, JSON.stringify({
  order: ['a-old', 'a-1', 'a-2'],
  accounts: {
    'a-old': { accessKeyId: 'AKOLD', secretAccessKey: 'SKOLD', token: 'TOLD', expiration: expired },
    'a-1': { accessKeyId: 'AK1', secretAccessKey: 'SK1', token: 'T1', expiration: expSoon },
    'a-2': { accessKeyId: 'AK2', secretAccessKey: 'SK2', token: '', expiration: expSoon },
  },
}))
writeFileSync(jetHubPath, JSON.stringify({
  accounts: [
    { provider: 'codearts', credentialRef: 'REF_A', enabled: true },
    { provider: 'other', credentialRef: 'REF_X' },
    { provider: 'codearts', credentialRef: 'REF_B', enabled: false },
  ],
}))
const writes = []
const bridgeLogger = { info() {}, warn() {}, error() {}, debug() {} }
const bridgeHandle = bridgeModule.startCodeartsResignBridge({
  ctx: { get: (n) => (n === 'credentials' ? { set: (ref, payload) => writes.push({ ref, payload }) } : undefined) },
  logger: bridgeLogger,
  settings: { enabled: true, intervalSeconds: 10 },
  fallbackRefs: ['REF_FALLBACK'],
  accountsFile: accountsPath,
  jetHubStateFile: jetHubPath,
})
const firstSync = await bridgeHandle.syncNow()
ok('㊲ 每个可用账号各写一个 ref：过期账号跳过，禁用/非 codearts 的 ref 不进候选',
  JSON.stringify(firstSync.mirroredRefs) === '["REF_A","REF_FALLBACK"]'
  && firstSync.accountCount === 2
  && writes.length === 2
  && writes[0].ref === 'REF_A' && writes[1].ref === 'REF_FALLBACK',
  JSON.stringify({ refs: firstSync.mirroredRefs, writes: writes.map(w => w.ref) }))

const firstPayload = JSON.parse(writes[0].payload)
ok('㊲ 凭据字段名与 bili 解析一致（access_key_id / secret_access_key / security_token）',
  firstPayload.access_key_id === 'AK1' && firstPayload.secret_access_key === 'SK1'
  && firstPayload.security_token === 'T1' && typeof firstPayload.expires_at === 'string',
  JSON.stringify(Object.keys(firstPayload)))

const secondSync = await bridgeHandle.syncNow()
ok('㊲ 内容没变就不重写（每 10 秒一轮，不能每次都往凭据库塞一遍）',
  secondSync.lastWroteCount === 0 && writes.length === 2, String(secondSync.lastWroteCount))

// 密钥轮换：AK 变了必须立刻落库
writeFileSync(accountsPath, JSON.stringify({
  order: ['a-1', 'a-2'],
  accounts: {
    'a-1': { accessKeyId: 'AK1-NEW', secretAccessKey: 'SK1', token: 'T1', expiration: expSoon },
    'a-2': { accessKeyId: 'AK2', secretAccessKey: 'SK2', token: '', expiration: expSoon },
  },
}))
const rotated = await bridgeHandle.syncNow()
ok('㊲ 账号轮换后立刻把新 AK 写进去（不等到下一轮、也不比对时间戳）',
  rotated.lastWroteCount === 1 && JSON.parse(writes.filter(w => w.ref === 'REF_A').at(-1).payload).access_key_id === 'AK1-NEW',
  String(rotated.lastWroteCount))

const off = bridgeHandle.reconfigure({ enabled: false })
ok('㊲ 关掉后状态里说清「已关闭」，同步不再写任何东西',
  off.enabled === false && off.skipReason === '已关闭')
bridgeHandle.stop()

// 闸门现场：bili 的候选 ref 完全由 jet-hub 的 enabled/providerClosed 决定，
// 而 fallbackRefs 会让镜像「看起来永远成功」——闸门必须被单独读出来并报出来。
const gateBefore = await bridgeHandle.inspectGate?.() ?? null
// 上面已经 stop()，单独再开一个句柄读闸门（setup 阶段 REF_B 是停用的）
const gateProbe = bridgeModule.startCodeartsResignBridge({
  ctx: { get: (n) => (n === 'credentials' ? { set: () => {} } : undefined) },
  logger: bridgeLogger,
  settings: { enabled: true, intervalSeconds: 10 },
  fallbackRefs: ['REF_FALLBACK'],
  accountsFile: accountsPath,
  jetHubStateFile: jetHubPath,
})
const gateOpen = await gateProbe.inspectGate()
ok('㊳ 闸门现场：bili 能枚举到的 ref 数单独可见（不是靠镜像成功来推断）',
  gateOpen.seedless === undefined
  && gateOpen.accountsTotal === 2
  && gateOpen.accountsDisabled === 1
  && gateOpen.seeableRefs === 1
  && gateOpen.staleRefs === 1
  && gateOpen.closed === false,
  JSON.stringify(gateOpen))

// 用户关掉整个供应商：这次一个 ref 都枚举不到 —— 正是 bili 在转发前拒收的形态
writeFileSync(jetHubPath, JSON.stringify({
  providerClosed: { codearts: true },
  accounts: [
    { provider: 'codearts', credentialRef: 'REF_A', enabled: false },
    { provider: 'codearts', credentialRef: 'REF_B', enabled: false },
  ],
}))
const gateBlind = await gateProbe.inspectGate()
ok('㊳ 关掉供应商后 seeableRefs 归零且 closed=true —— 凭据镜像却照样成功',
  gateBlind.closed === true && gateBlind.seeableRefs === 0 && gateBlind.staleRefs === 2,
  JSON.stringify(gateBlind))
const blindSync = await gateProbe.syncNow()
// 三个事实一起构成那个盲区：①镜像没报错 ②还写进了 fallback（所以
// mirroredRefs 非空、/status 看起来「有落点」）③而 bili 能枚举到的真实 ref 是 0。
ok('㊳ 闸门关闭时镜像仍然「成功」并写进 fallback —— 这正是必须单独报闸门的原因',
  blindSync.lastError === null
  && blindSync.mirroredRefs.includes('REF_FALLBACK')
  && blindSync.gate.closed === true && blindSync.gate.seeableRefs === 0,
  JSON.stringify({ mirrored: blindSync.mirroredRefs, gate: blindSync.gate }))
gateProbe.stop()

const noCredHandle = bridgeModule.startCodeartsResignBridge({
  ctx: { get: () => undefined }, logger: bridgeLogger,
  settings: { enabled: true, intervalSeconds: 10 }, accountsFile: accountsPath, jetHubStateFile: jetHubPath,
})
const noCred = await noCredHandle.syncNow()
ok('㊲ 没有 credentials 服务时只记录原因，不报错也不写',
  noCred.skipReason && noCred.skipReason.includes('credentials') && noCred.lastSyncAt === null,
  String(noCred.skipReason))
noCredHandle.stop()

// 宿主 HTTP：/status 现场 + 设置项校验 + 手动同步
const hostStatus = (await api('GET', '/status')).body
ok('㊲ /status.resignBridge 回开关、间隔、落点与最近结果',
  hostStatus.resignBridge && typeof hostStatus.resignBridge.enabled === 'boolean'
  && typeof hostStatus.resignBridge.intervalSeconds === 'number'
  && Array.isArray(hostStatus.resignBridge.mirroredRefs)
  && 'skipReason' in hostStatus.resignBridge,
  JSON.stringify(hostStatus.resignBridge))

const intervalTooSmall = await api('POST', '/settings', { resignBridgeIntervalSeconds: 5 })
const intervalOk = await api('POST', '/settings', { resignBridgeIntervalSeconds: 30 })
const intervalStatus = (await api('GET', '/status')).body
ok('㊲ 同步间隔的下限是 10 秒（5 秒被拒，30 秒生效）',
  intervalTooSmall.status === 400
  && intervalOk.body.settings.resignBridgeIntervalSeconds === 30
  && intervalStatus.resignBridge.intervalSeconds === 30,
  JSON.stringify({ rejected: intervalTooSmall.status, live: intervalStatus.resignBridge.intervalSeconds }))

const syncCall = await api('POST', '/resign-bridge/sync', {})
ok('㊲ POST /resign-bridge/sync 手动触发一轮并回传现场',
  syncCall.status === 200 && syncCall.body.ok === true && syncCall.body.resignBridge !== undefined,
  JSON.stringify(syncCall.body.resignBridge || syncCall.body))

// ── ㊷ 前缀供应商仍被压缩链路认得：门面加前缀、守卫按裸名归一 ──────────────
// 两件事必须一起立住，否则「加前缀」会把压缩链路的判据打挂：
//   ① 门面（llm-prefix-facade）把 id **和显示名**都加前缀，且 consumer 侧仍看到裸形态；
//   ② 压缩旁路守卫（host.mjs 的 compressionGapOf / describeCompressionGuard）按裸名
//      归一，所以 ofm-qoder / ct-trae 这类注册表 id 与名单里的 qoder / trae 对得上。
// 显示名那条不是外观问题：模型选择器与设置页只用 name 当标题，id 加了名字没加，
// 界面里就会并排出现多个同名提供商。
// 门面是**独立部署**的包目录（见 README「门面部署」），不在本仓库内：干净 clone 出来
// 只有本插件，没有 ../model-failover-provider-prefix/。所以按可选依赖处理 —— 装了就跑
// 这几条断言，没装就明说跳过，别让自检在 clone 上第一步就 import 失败。
const prefixFacadeModule = await import('../model-failover-provider-prefix/llm-prefix-facade.mjs')
  .catch(() => null)

if (prefixFacadeModule === null) {
  console.log('SKIP  ㊷ 门面未部署（找不到 ../model-failover-provider-prefix/），跳过 9 条断言（门面的 id/显示名翻译与压缩守卫的前缀归一共两类）')
} else {
  const {
    createPrefixedLlmFacade,
    prefixedProviderName,
    baseProviderName,
  } = prefixFacadeModule

  ok('㊷ 显示名加前缀是幂等的（重复套门面不会变成 ca-ca-CodeArts）',
    prefixedProviderName('ca-', 'CodeArts', 'codearts') === 'ca-CodeArts'
    && prefixedProviderName('ca-', 'ca-CodeArts', 'codearts') === 'ca-CodeArts'
    && baseProviderName('ca-', 'ca-CodeArts') === 'CodeArts'
    && baseProviderName('ca-', 'CodeArts') === 'CodeArts',
    [prefixedProviderName('ca-', 'CodeArts', 'codearts'), baseProviderName('ca-', 'ca-CodeArts')].join(' / '))
  ok('㊷ 显示名缺失时退回裸 id 再前缀（宿主要求 displayName 非空，空串会让整批目录注册失败）',
    prefixedProviderName('ca-', '', 'codearts') === 'ca-codearts'
    && prefixedProviderName('ca-', undefined, 'codearts') === 'ca-codearts',
    prefixedProviderName('ca-', '', 'codearts'))

  // 假 realLlm：只实现门面会用到的那几个成员，注册表用 Map 记账替身。
  const prefixRegistrations = new Map()
  const prefixDirectory = []
  const prefixRealLlm = {
    registerAdapter(providers, adapter) {
      for (const provider of providers) prefixRegistrations.set(provider, adapter)
      return () => { for (const provider of providers) prefixRegistrations.delete(provider) }
    },
    registerConfigurableProviders(entries) {
      prefixDirectory.push(entries.map(entry => ({ ...entry })))
      const handle = () => {}
      handle.replace = (next) => { prefixDirectory.push(next.map(entry => ({ ...entry }))) }
      return handle
    },
    listConfigurableProviders: () => prefixDirectory.at(-1) ?? [],
    // 真实 llm 的 name 取自 adapter.providerInfo（门面已加前缀）；这里照样造一份带
    // 前缀的名字，才能验出 listProviders 把显示名也剥回裸形态。
    listProviders: () => [...prefixRegistrations.keys()].map((id) => ({ id, name: 'ca-CodeArts' })),
    listModels: async (provider) => [{ provider, id: 'deepseek-v4.1-flash-1017' }],
    resolveModelInfo: async (provider, model) => ({ provider, id: model }),
  }
  const prefixFacade = createPrefixedLlmFacade(prefixRealLlm, { prefix: 'ca-' })
  prefixFacade.registerAdapter(['codearts'], {
    providerInfo: (provider) => ({ id: provider, name: 'CodeArts' }),
    listModels: async (provider) => [{ provider, id: 'deepseek-v4.1-flash-1017' }],
  })
  ok('㊷ 门面把 id 与显示名一起加前缀（注册表里是 ca-codearts / ca-CodeArts）',
    prefixRegistrations.has('ca-codearts')
    && prefixRegistrations.get('ca-codearts').providerInfo('ca-codearts').name === 'ca-CodeArts',
    JSON.stringify([...prefixRegistrations.keys()].map((id) => id + '=' + prefixRegistrations.get(id).providerInfo(id).name)))

  const prefixDirectoryHandle = prefixFacade.registerConfigurableProviders([
    { provider: 'codearts', displayName: 'CodeArts', settingsNs: 'llm-codearts', settingsPath: [], declared: false },
  ])
  ok('㊷ 设置页目录条目同样带前缀（provider 与 displayName 都翻译）',
    prefixDirectory[0]?.[0]?.provider === 'ca-codearts' && prefixDirectory[0]?.[0]?.displayName === 'ca-CodeArts',
    JSON.stringify(prefixDirectory[0]))
  // 渠道插件会用 replace 重发整张目录（dsh-connect-workbuddy 的 syncRegionRegistration 就是），
  // 门面不翻译就会用裸 id 覆盖掉带前缀的那份 —— 模型设置页随即出现两个同名提供商。
  prefixDirectoryHandle.replace([
    { provider: 'codearts', displayName: 'CodeArts', settingsNs: 'llm-codearts', settingsPath: [], declared: false },
    { provider: 'codearts-cn', displayName: 'CodeArts 中国', settingsNs: 'llm-codearts', settingsPath: [], declared: false },
  ])
  const prefixReplaced = prefixDirectory.at(-1)
  ok('㊷ 目录 replace 也翻译（否则渠道插件一次设置变更就把前缀覆盖回裸 id）',
    prefixReplaced.length === 2
    && prefixReplaced.every((entry) => entry.provider.startsWith('ca-') && entry.displayName.startsWith('ca-')),
    JSON.stringify(prefixReplaced.map((entry) => entry.provider + '/' + entry.displayName)))
  ok('㊷ consumer 侧看到的仍是自己写的那份（provider 与 displayName 都剥回裸形态）',
    prefixFacade.listConfigurableProviders().every((entry) => !entry.provider.startsWith('ca-') && !entry.displayName.startsWith('ca-'))
    && prefixFacade.listProviders().every((info) => info.id === 'codearts' && info.name === 'CodeArts'),
    JSON.stringify({ directory: prefixFacade.listConfigurableProviders().map((entry) => entry.provider + '/' + entry.displayName), providers: prefixFacade.listProviders() }))

  // 压缩旁路守卫：名单是裸名，注册表 id 带前缀 —— 两侧必须能对上，否则 ofm-qoder 会被
  // 当成「有压缩的正常渠道」送进路由，实际却没有压缩。
  // bili 的生效判据是 host.mjs 读的 globalThis 标记；这里直接置位，读完再清掉。
  const BILI_VERDICT_KEY = '__BILI_DSH_COMPACTION_VERDICT__'
  const previousVerdict = globalThis[BILI_VERDICT_KEY]
  globalThis[BILI_VERDICT_KEY] = 'active'
  await api('POST', '/groups', { id: 'gpre', name: 'GPRE', models: [
    { provider: 'ofm-qoder', model: 'q1', priority: 1 },
    { provider: 'ct-trae', model: 't1', priority: 2 },
    { provider: 'p', model: 'm1', priority: 3 },
  ] })
  const ctx4 = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
  let routeHandler4 = null
  ctx4.get = baseGet
  ctx4.on = (event, fn, options) => ctx.on(event, fn, options)
  ctx4.inject = (_n, cb) => cb({
    webServer: { register(spec) { routeHandler4 = spec.handler; return () => {} } },
    effect() {}, interval() { return () => {} },
  })
  // 名单里同时放 trae：守卫的 shim 覆盖清单必须是「qoder 与 trae 的并集」，
  // 只查 qoder 会让 trae 永远被判成旁路（它其实有 shim）。
  applyTwice(ctx4, { dataDir: dir, uncompressedProviders: ['qoder', 'trae'] })
  const res4 = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
  const req4 = new EventEmitter()
  req4.method = 'GET'; req4.url = '/api/model-failover/status'
  routeHandler4(req4, res4)
  req4.emit('end')
  await new Promise(r => setTimeout(r, 30))
  const guardNow = JSON.parse(res4.body || '{}').compressionGuard ?? {}
  const guardDowngraded = (guardNow.downgradedModels ?? []).map((row) => row.provider).sort()
  ok('㊷ 带前缀的注册表 id 仍被守卫认出（ofm-qoder / ct-trae 都被降为兜底候选）',
    guardDowngraded.includes('ofm-qoder') && guardDowngraded.includes('ct-trae'),
    JSON.stringify(guardDowngraded))
  ok('㊷ 裸 id 渠道不受牵连（前缀只影响归属判定，不改名单匹配）',
    !guardDowngraded.includes('p'),
    JSON.stringify(guardDowngraded))
  ok('㊷ shim 覆盖清单是 qoder 与 trae 的并集（只查 qoder 会让 trae 永远显示「待接管」）',
    JSON.stringify([...(guardNow.shimPending ?? [])].sort()) === '["qoder","trae"]'
    && (guardNow.shimCovered ?? []).length === 0,
    JSON.stringify({ pending: guardNow.shimPending, covered: guardNow.shimCovered }))
  // 恢复现场：bili 标记是全局的，留着会让后续断言以为压缩代理正在生效。
  if (previousVerdict === undefined) delete globalThis[BILI_VERDICT_KEY]
  else globalThis[BILI_VERDICT_KEY] = previousVerdict
  routeHandler4({ method: 'DELETE', url: '/api/model-failover/groups/gpre', on() {}, emit() {} }, { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } })
}

// ── ㊳ 插件市场：截图清单、卡片图标、50 字描述 ─────────────────────────────
// 市场读的是仓库根这一个文件与 locale 里的短描述，改完推送即生效；这里守的是
// 「不会因为路径写错/漏进 files 而在市场里变空图」与「描述不超字数、两处同句」。
const shotsJson = JSON.parse(readFileSync(new URL('./screenshots.json', import.meta.url), 'utf8'))
const shots = Array.isArray(shotsJson) ? shotsJson : shotsJson.screenshots
ok('㊳ screenshots.json 给市场 1 到 8 张仓库内截图，且都在 package.json 的 files 里',
  Array.isArray(shots) && shots.length >= 1 && shots.length <= 8
  && shots.every(p => typeof p === 'string' && !p.startsWith('/') && !p.includes('..')
    && existsSync(new URL('./' + p, import.meta.url)) && pkg.files.includes(p)),
  Array.isArray(shots) ? shots.length + ' 张' : String(shots))

const iconBytes = readFileSync(new URL('./assets/icon-180.png', import.meta.url))
ok('㊳ 市场卡片图标是随包发布的方形 PNG（SVG 会被市场拒绝）',
  iconBytes[0] === 0x89 && iconBytes.subarray(1, 4).toString('latin1') === 'PNG'
  && pkg.files.includes('assets/icon-180.png'),
  iconBytes.length + ' bytes')

const zhMeta = JSON.parse(readFileSync(new URL('./locale/zh.json', import.meta.url), 'utf8')).meta
const enMeta = JSON.parse(readFileSync(new URL('./locale/en.json', import.meta.url), 'utf8')).meta
// 描述字数不再设上限（市场卡片按 5 行截断、详情页不截断），只守「同一句」与
// 「说得出覆盖了哪些平台」这两件最容易漏掉的事。
ok('㊳ 市场描述在 package.json 与中文 locale 是同一句',
  typeof pkg.description === 'string' && pkg.description.trim() !== ''
  && zhMeta.description === pkg.description,
  [...pkg.description].length + ' 字：' + pkg.description)
ok('㊳ 市场描述点名了六个免费渠道与它们覆盖的平台，不是一句泛泛的话',
  ['Our Free Model', 'CodeArts', 'WorkBuddy', 'Trae', 'Qoder', 'Providers Hub',
    'CodeBuddy', 'LobsterAI', 'MiniMax', 'ZCode', 'Gemini', 'Accio', 'AStudio']
    .every(name => zhMeta.description.includes(name)),
  zhMeta.description)
ok('㊳ 英文市场描述以句号结尾（awesome-dsh-plugin 的硬性要求）',
  typeof enMeta.description === 'string' && enMeta.description.trim().endsWith('.'),
  enMeta.description)
// 三句话必须出现在市场文案里、且在中英两边同时出现：它们是最能决定「装不装」的三件事。
// 本地路由转发与局域网转发是同一个功能在两种口径下的说法，只守关键词不守句式。
// 开头那句允许改措辞（例如是否写「无限 token」），但「免费」与「失败自动切换」不得缺。
const marketLead = { zh: '免费使用', zhKey: '请求失败自动切换', en: 'Free models', enKey: 'automatic failover' }
ok('㊳ 中英市场描述都以「免费使用模型 + 失败自动切换」开头',
  zhMeta.description.startsWith(marketLead.zh) && zhMeta.description.slice(0, 40).includes(marketLead.zhKey)
  && enMeta.description.startsWith(marketLead.en) && enMeta.description.slice(0, 80).includes(marketLead.enKey),
  JSON.stringify({ zh: zhMeta.description.slice(0, 24), en: enMeta.description.slice(0, 40) }))
ok('㊳ 中英市场描述都写了局域网路由转发（OpenAI 兼容、两种方言、服务端切换）',
  ['局域网路由', '/v1/chat/completions', '/v1/responses', 'OpenAI 兼容'].every(s => zhMeta.description.includes(s))
  && ['LAN gateway', '/v1/chat/completions', '/v1/responses', 'OpenAI-compatible'].every(s => enMeta.description.includes(s)),
  JSON.stringify({ zh: zhMeta.description.includes('/v1/responses'), en: enMeta.description.includes('/v1/responses') }))
// ── ㊸ 局域网转发：分组以 OpenAI 兼容接口开放给局域网 ─────────────────────
//
// 这一段的每一条都对应需求里的一句：可开可关、model 字段＝路由名、局域网调用的
// 并发与界面会话一起统计、失败时静默切换（客户端看不到被换过）。
const { request: httpRequest } = await import('node:http')

// 总开关出厂关闭：局域网转发把模型能力暴露到本机之外，必须用户显式打开。
const lanOff = (await api('GET', '/status')).body.lanGateway
ok('㊸ 局域网总开关出厂关闭（不默认对外开放）',
  lanOff?.enabled === false && lanOff?.running === false, JSON.stringify({ enabled: lanOff?.enabled, running: lanOff?.running }))
// 排障现场：qoder 系收到的是 user 轮、别家是 system 行，名单必须能在 /status 里看到——
// 否则「这条渠道为什么没听话」只能靠翻代码猜。
ok('㊸ /status 回传生效的「system 挂成用户轮」名单（排障时不用翻代码）',
  JSON.stringify(lanOff?.systemAsUserProviders) === JSON.stringify(['qoder', 'qodercn']),
  JSON.stringify(lanOff?.systemAsUserProviders))

// 三条测试路由：fail→ok（静默切换）、半截失败（已出字后不重来）、阻塞（并发现场）
const mkLanGroup = async (name, provider, models) => (await api('POST', '/groups', {
  name, models: models.map((m, i) => ({ provider, model: m, priority: i + 1 })),
})).body.group
const gLanA = await mkLanGroup('LAN-A', 'p', ['lmfail', 'lmok'])
const gLanB = await mkLanGroup('LAN-B', 'p', ['lmhalf'])
const gLanC = await mkLanGroup('LAN-C', 'p', ['lmblock'])
const gLanT = await mkLanGroup('LAN-T', 'p', ['lmtool'])
const gLanF = await mkLanGroup('LAN-F', 'p', ['lmfail2'])
const gLanQ = await mkLanGroup('LAN-Q', 'ofm-qoder', ['lmok'])
// LAN-QS：首个候选是普通渠道（lmfail 必失败），第二个是 qoder 系。
// 一次请求里先后试到两类通道，形态必须按候选各换一次。
// lmfail2 已被 LAN-F 记进当日失败表，这里要用一个还没被记账的名字。
const gLanQS = await mkLanGroup('LAN-QS', 'p', ['lmfail3'])
gLanQS.models.push({ provider: 'ofm-qoder', model: 'lmok', priority: 2 })
await api('PUT', '/groups', { id: gLanQS.id, models: gLanQS.models })
await api('PUT', '/groups', { id: gLanA.id, lanEnabled: true, lanAlias: 'lan-a' })
await api('PUT', '/groups', { id: gLanB.id, lanEnabled: true, lanAlias: 'lan-b' })
await api('PUT', '/groups', { id: gLanC.id, lanEnabled: true, lanAlias: 'lan-c' })
await api('PUT', '/groups', { id: gLanT.id, lanEnabled: true, lanAlias: 'lan-t' })
await api('PUT', '/groups', { id: gLanF.id, lanEnabled: true, lanAlias: 'lan-f' })
await api('PUT', '/groups', { id: gLanQ.id, lanEnabled: true, lanAlias: 'lan-q' })
await api('PUT', '/groups', { id: gLanQS.id, lanEnabled: true, lanAlias: 'lan-qs' })

// 别名撞名必须拒绝：两条路由同名，其中一条永远打不到
const dupAlias = await api('POST', '/groups', { name: 'LAN-DUP', lanAlias: 'lan-a', models: [{ provider: 'p', model: 'lmok' }] })
ok('㊸ 别名撞名时拒绝保存（否则同名的另一条路由永远打不到）',
  dupAlias.status === 409, JSON.stringify(dupAlias.body))
if (dupAlias.body?.group) await api('DELETE', '/groups/' + encodeURIComponent(dupAlias.body.group.id))

// 起网关：端口可能在别的进程手里，换一个再试（自检不能假设某个端口空闲）
let lanPort = 0
for (let attempt = 0; attempt < 6 && lanPort === 0; attempt += 1) {
  const candidate = 47100 + Math.floor(Math.random() * 400)
  const res = await api('POST', '/lan-gateway', { enabled: true, port: candidate })
  if (res.body?.lanGateway?.running === true) lanPort = candidate
}
const lanOn = (await api('GET', '/status')).body.lanGateway
ok('㊸ 总开关打开后立即监听（无需重启宿主）',
  lanPort > 0 && lanOn?.enabled === true && lanOn?.running === true && lanOn?.port === lanPort,
  JSON.stringify({ lanPort, running: lanOn?.running, port: lanOn?.port, startError: lanOn?.startError }))
ok('㊸ 监听在 0.0.0.0 并给出可复制的 baseUrl 与局域网地址',
  lanOn?.bindHost === '0.0.0.0' && String(lanOn?.baseUrl ?? '').startsWith('http://')
  && String(lanOn?.baseUrl ?? '').endsWith('/v1'),
  JSON.stringify({ bindHost: lanOn?.bindHost, baseUrl: lanOn?.baseUrl, addresses: lanOn?.addresses }))

// 访问令牌：开网关时自动生成、落在 lan-token.txt 里，界面通过
// GET /lan-gateway/token 取。这里按界面同一条路取，绝不假设某个固定值。
const lanTokenRes = await api('GET', '/lan-gateway/token')
const lanToken = typeof lanTokenRes.body?.token === 'string' ? lanTokenRes.body.token : ''
ok('㊸ 开关打开后就能取到访问令牌（界面靠它复制给客户端）',
  lanToken.length >= 32 && lanTokenRes.body?.authRequired === true,
  JSON.stringify({ len: lanToken.length, authRequired: lanTokenRes.body?.authRequired }))
ok('㊸ /status 只说「有令牌」，不回传令牌本身（它每 3 秒轮询一次）',
  lanOn?.authRequired === true && lanOn?.tokenConfigured === true && !JSON.stringify(lanOn ?? {}).includes(lanToken.slice(0, 16)),
  JSON.stringify({ authRequired: lanOn?.authRequired, tokenConfigured: lanOn?.tokenConfigured }))

const lanCall = (method, path, body, options = {}) => new Promise((resolve, reject) => {
  const payload = body === undefined ? null : JSON.stringify(body)
  const headers = payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
  // 默认带上正确的令牌：下面各段测的是路由与方言，鉴权本身另有专项断言。
  if (options.token !== null) headers.authorization = 'Bearer ' + (options.token ?? lanToken)
  if (options.origin !== undefined) headers.origin = options.origin
  const req = httpRequest({
    host: '127.0.0.1', port: lanPort, path, method, headers,
  }, (res) => {
    const chunks = []
    res.on('data', (chunk) => chunks.push(chunk))
    res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }))
  })
  req.on('error', reject)
  if (payload !== null) req.write(payload)
  req.end()
})
const lanChat = (body) => lanCall('POST', '/v1/chat/completions', body)

// 鉴权与跨站：这四组断言就是「端口监听 0.0.0.0 也不裸奔」这条承诺的验收线。
// 顺序放在路由测试之前，后面的调用全部默认带正确令牌。
{
  const noToken = await lanCall('GET', '/v1/models', undefined, { token: null })
  ok('㊸ 不带令牌一律 401（端口监听 0.0.0.0，这是唯一凭据）',
    noToken.status === 401 && noToken.text.includes('unauthorized'), String(noToken.status))
  const badToken = await lanCall('GET', '/v1/models', undefined, { token: 'definitely-not-it' })
  ok('㊸ 令牌不对同样 401（错令牌与没带令牌一个待遇）',
    badToken.status === 401, String(badToken.status))
  const xKey = await lanCall('GET', '/v1/models', undefined, { token: null })
  const xKeyAllowed = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port: lanPort, path: '/v1/models', method: 'GET', headers: { 'x-api-key': lanToken },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, acao: res.headers['access-control-allow-origin'] ?? null }))
    })
    req.on('error', reject)
    req.end()
  })
  ok('㊸ x-api-key 也能带令牌（不同客户端的习惯），且默认不回任何 CORS 头',
    xKeyAllowed.status === 200 && xKeyAllowed.acao === null && noToken.headers?.['access-control-allow-origin'] === undefined,
    JSON.stringify({ status: xKeyAllowed.status, acao: xKeyAllowed.acao, xKey: xKey.status }))
  const health = await lanCall('GET', '/healthz', undefined, { token: null })
  ok('㊸ /healthz 不需要令牌，但只回 ok 与 build（不泄露分组名）',
    health.status === 200 && health.text.includes('"build"') && !health.text.includes('lan-a'),
    health.text.slice(0, 100))
  const preflight = await lanCall('OPTIONS', '/v1/models', undefined, { token: null, origin: 'http://evil.example' })
  ok('㊸ CORS 预检放行（浏览器预检之后才带 Authorization），但仍不回 ACAO',
    preflight.status === 204 && preflight.headers?.['access-control-allow-origin'] === undefined,
    JSON.stringify({ status: preflight.status, acao: preflight.headers?.['access-control-allow-origin'] ?? null }))
  const crossOrigin = await lanCall('GET', '/v1/models', undefined, { origin: 'http://evil.example' })
  ok('㊸ 跨站请求拿不到 ACAO：浏览器里打开的任意网页读不到响应',
    crossOrigin.status === 200 && crossOrigin.headers?.['access-control-allow-origin'] === undefined,
    JSON.stringify({ status: crossOrigin.status, acao: crossOrigin.headers?.['access-control-allow-origin'] ?? null }))
}

// 假 llm：按模型决定这段流怎么走。走的是 host 里 llm/stream 那条链路，
// 所以并发闸门、失败记账、采样判定与界面会话完全同一套。
let lanRelease = null
const lanAttempts = []
// 网关交给宿主的完整 options，按序留存：system/tools/stop 这类「翻译是否到位」
// 只能在这里看——从响应反推会把模型的自由发挥误当成网关的行为。
const lanOptions = []
function lanUpstream(options) {
  lanAttempts.push(options.model)
  lanOptions.push(options)
  const model = String(options.model)
  return (async function* () {
      // 名字以 lmfail 开头一律失败：lan-f 用的 lmfail2 需要一个尚未被记账的名字，
      // 否则该组会先因「当日失败」变成 no_candidate，走不到 502 那条路。
      if (model.startsWith('lmfail')) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream 500', code: 'SERVER_ERROR' } } }
        return
      }
      if (model === 'lmhalf') {
        yield { type: 'text-delta', index: 0, text: 'PART' }
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'stream broke', code: 'STREAM_ERROR' } } }
        return
      }
      if (model === 'lmblock') {
        await new Promise((resolve) => { lanRelease = resolve })
      }
      if (model === 'lmtool') {
        // 上游的块序号是跳号的（1、5），且两个调用的增量交错到达。
        yield { type: 'tool-call-delta', index: 5, id: 'call_b', name: 'second', argumentsDelta: '{"b":' }
        yield { type: 'tool-call-delta', index: 1, id: 'call_a', name: 'first', argumentsDelta: '{"a":' }
        yield { type: 'tool-call-delta', index: 5, argumentsDelta: '1}' }
        yield { type: 'tool-call-delta', index: 1, argumentsDelta: '2}' }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: 'OK' }
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}
// 宿主里 llm.stream() 就是 ctx.waterfall('llm/stream', …) 的入口，并发闸门与速度采样
// 都挂在那条 waterfall 上。桩若直接返回自己的生成器，网关就绕开了闸门，局域网调用
// 也就不进同一份并发账——这里照宿主的做法走一遍注册链，桩与真机行为才一致。
llmStub = {
  // ofm-qoder 是「只认用户轮」那一类的样本：网关对它的 system 投递形态与别家不同。
  listProviders: () => [{ id: 'p' }, { id: 'ofm-qoder' }],
  stream: (options) => streamHandler(options, () => lanUpstream(options)),
}

const models = JSON.parse((await lanCall('GET', '/v1/models')).text)
const listed = (models.data ?? []).map((m) => m.id).sort()
ok('㊸ /v1/models 只列已开放的分组，id 即调用方要填的 model 字段',
  JSON.stringify(listed) === JSON.stringify(['lan-a', 'lan-b', 'lan-c', 'lan-f', 'lan-q', 'lan-qs', 'lan-t']), JSON.stringify(listed))
ok('㊸ 没打开的分组不出现在 /v1/models（G1 与它自己的 id 都不在）',
  !listed.includes('G1') && !listed.includes('g1'), JSON.stringify(listed))

// ① 首个候选失败 → 静默换下一个，客户端只看到一份完整回答
const switched = await lanChat({ model: 'lan-a', messages: [{ role: 'user', content: 'hi' }] })
const switchedBody = JSON.parse(switched.text)
ok('㊸ 首个候选失败时静默换到组内下一个，客户端拿到 200 与完整回答',
  switched.status === 200
  && switchedBody?.choices?.[0]?.message?.content === 'OK'
  && switchedBody?.model === 'lan-a',
  JSON.stringify({ status: switched.status, content: switchedBody?.choices?.[0]?.message?.content }))
ok('㊸ 客户端看不到被换过：回答里没有前一个候选的残留，也没有重复内容',
  switchedBody?.choices?.length === 1
  && String(switchedBody.choices[0].message.content).split('OK').length === 2,
  JSON.stringify(switchedBody?.choices))
ok('㊸ 失败候选按现有语义记账（当日失败表里出现 lmfail）',
  (await api('GET', '/status')).body.failed.some(f => f.provider === 'p' && f.model === 'lmfail'),
  JSON.stringify((await api('GET', '/status')).body.failed.map(f => f.model)))
// system/developer 必须真的交给宿主：从响应猜「模型听没听」不可靠（模型的自由发挥
// 会盖过指令），所以直接看网关递给 llm.stream 的 options。
// lan-c 的流要等放行才出字，响应头也在那之后才 flush——先起请求、放行、再 await。
const sysCall = lanChat({ model: 'lan-c', messages: [
  { role: 'system', content: '第一条系统提示' },
  { role: 'user', content: 'hi' },
  { role: 'developer', content: '第二条系统提示' },
] })
await new Promise((r) => setTimeout(r, 30))
if (typeof lanRelease === 'function') lanRelease()
await sysCall
const sysOpts = lanOptions.at(-1)
// 系统提示必须走 messages 的首条 system 行，而不是 options.system：宿主自己的
// agent-loop 就是只发一条 messages 序列（dsh-llm 的 GenerateOptions.system 是
// 给一次性调用者的旁路），qoder 系适配器只认 messages 里的 system 行，
// 走 options.system 会被静默丢弃（实测：指令完全不生效）。
const sysRow = Array.isArray(sysOpts?.messages) ? sysOpts.messages[0] : undefined
ok('㊸ system 与 developer 合并成首条 system 消息（多个按顺序合并）',
  sysRow?.role === 'system'
    && sysRow?.source?.kind === 'system-prompt'
    && (sysRow?.content ?? []).map((b) => b.text).join('') === '第一条系统提示\n\n第二条系统提示',
  JSON.stringify(sysRow?.content))
ok('㊸ 不再用 options.system（宿主 loop 不发它，qoder 系也不读）',
  sysOpts?.system === undefined, JSON.stringify(sysOpts?.system))
ok('㊸ messages 里除首条外没有别的 system/developer 行',
  Array.isArray(sysOpts?.messages) && sysOpts.messages.slice(1).every((m) => m.role !== 'system' && m.role !== 'developer'),
  JSON.stringify((sysOpts?.messages ?? []).map((m) => m.role)))

// qoder 系把 system 挂成首条 **user** 消息：它的适配器只把 options.system 转成
// payload 顶层的 systemText，而那个字段的上游不读；同样的文字进对话轮才生效。
// 形态按候选决定，所以同一次请求换到别家时仍要各自拿到自己认的那种。
const qoderCall = lanChat({ model: 'lan-q', messages: [
  { role: 'system', content: '第一条系统提示' },
  { role: 'user', content: 'hi' },
  { role: 'developer', content: '第二条系统提示' },
] })
await qoderCall
const qoderOpts = lanOptions.at(-1)
const qoderHead = Array.isArray(qoderOpts?.messages) ? qoderOpts.messages[0] : undefined
ok('㊸ qoder 系的 system 提示挂成首条 user 消息（它的上游只读用户轮）',
  qoderHead?.role === 'user'
    && qoderHead?.source?.kind === 'user'
    && (qoderHead?.content ?? []).map((b) => b.text).join('') === '第一条系统提示\n\n第二条系统提示'
    && qoderOpts?.messages[1]?.role === 'user',
  JSON.stringify((qoderOpts?.messages ?? []).map((m) => m.role)))
ok('㊸ qoder 系不发 system 行，也不用 options.system',
  Array.isArray(qoderOpts?.messages) && qoderOpts.messages.every((m) => m.role !== 'system')
    && qoderOpts?.system === undefined,
  JSON.stringify({ roles: (qoderOpts?.messages ?? []).map((m) => m.role), system: qoderOpts?.system }))
// 同一次请求先后试到两类通道：形态按候选各换一次，而不是整条请求只定一次。
const optionsBefore = lanOptions.length
const switchForm = await lanChat({ model: 'lan-qs', messages: [
  { role: 'system', content: '切换时的系统提示' },
  { role: 'user', content: 'hi' },
] })
const switchOpts = lanOptions.slice(optionsBefore)
ok('㊸ 一次请求内按候选切换投递形态：普通渠道发 system 行，换到 qoder 系改发 user 轮',
  switchForm.status === 200
    && switchOpts.length === 2
    && switchOpts[0]?.messages?.[0]?.role === 'system'
    && switchOpts[1]?.messages?.[0]?.role === 'user',
  JSON.stringify({ status: switchForm.status, heads: switchOpts.map((o) => o?.messages?.[0]?.role) }))
ok('㊸ 两种形态带的是同一段文本（切换不改变客户端写的内容）',
  switchOpts.every((o) => (o?.messages?.[0]?.content ?? []).map((b) => b.text).join('') === '切换时的系统提示'),
  JSON.stringify(switchOpts.map((o) => (o?.messages?.[0]?.content ?? []).map((b) => b.text).join(''))))

// 形态不同、文本相同：换成别家（非 qoder）时同一段 system 文本仍以 system 行送出。
ok('㊸ 两类通道拿到同一段文本，只是挂的角色不同（形态按候选切换）',
  sysRow?.role === 'system'
    && qoderHead?.role === 'user'
    && (sysRow?.content ?? []).map((b) => b.text).join('') === (qoderHead?.content ?? []).map((b) => b.text).join(''),
  JSON.stringify({ system: sysRow?.role, qoder: qoderHead?.role }))
ok('㊸ purpose 标成 lan-gateway（宿主的采样与日志据此区分来源）',
  sysOpts?.purpose === 'lan-gateway', String(sysOpts?.purpose))

ok('㊸ usage 把缓存命中计入 prompt_tokens（与宿主 TokenUsage 口径一致）',
  switchedBody?.usage?.prompt_tokens === 6 && switchedBody?.usage?.completion_tokens === 2,
  JSON.stringify(switchedBody?.usage))

// ①' 组内全部候选都失败：502 upstream_error（code 取最后一个候选的失败码），而不是伪装成成功或空回答
const allFail = await lanChat({ model: 'lan-f', messages: [{ role: 'user', content: 'hi' }] })
ok('㊸ 组内候选全失败时返回 502 而不是空回答',
  allFail.status === 502 && JSON.parse(allFail.text)?.error?.type === 'upstream_error',
  allFail.status + ' ' + allFail.text.slice(0, 140))
// 候选全被当日失败表排除时是 503 no_candidate：与「试过但都失败」是两种不同的拒绝。
const noCand = await lanChat({ model: 'lan-f', messages: [{ role: 'user', content: 'hi' }] })
ok('㊸ 没有候选时返回 503 no_candidate（与 502 区分）',
  noCand.status === 503 && JSON.parse(noCand.text)?.error?.code === 'no_candidate',
  noCand.status + ' ' + noCand.text.slice(0, 120))

// ② 分组 id 也能当 model：别名改掉后老调用不会立刻失效
const byId = await lanChat({ model: gLanA.id, messages: [{ role: 'user', content: 'hi' }] })
ok('㊸ 分组 id 同样能解析成路由（别名改名不影响老调用）',
  byId.status === 200 && JSON.parse(byId.text)?.model === 'lan-a', String(byId.status))

// ③ 已出字后失败：不能重来，只能如实报错；客户端看到的内容不重复
const half = await lanChat({ model: 'lan-b', stream: true, messages: [{ role: 'user', content: 'hi' }] })
ok('㊸ 已出字后失败以 error 事件收尾，且内容只出现一次（不重来）',
  half.status === 200
  && (half.text.match(/PART/g) ?? []).length === 1
  && half.text.includes('"error"'),
  half.text.slice(0, 200))
// OpenAI 客户端（含官方 SDK）靠 data: [DONE] 判断「正常结束」，少了它只能等连接关闭。
// 出错那条路也要补：客户端不必靠断开去猜「没有后文了」。
ok('㊸ 流式成功与出错都以 data: [DONE] 收尾（OpenAI 客户端据此判「结束」）',
  half.text.trimEnd().endsWith('data: [DONE]'), JSON.stringify(half.text.slice(-40)))
// lmblock 的流要等放行才出字，响应头也在那之后才 flush——先起请求、放行、再 await，
// 直接 await 会把自检挂死在这里。
const okStream = lanChat({ model: 'lan-c', stream: true, messages: [{ role: 'user', content: 'hi' }] })
await new Promise((r) => setTimeout(r, 30))
if (typeof lanRelease === 'function') lanRelease()
const okStreamDone = await okStream
ok('㊸ 成功那条流同样以 [DONE] 收尾', okStreamDone.text.trimEnd().endsWith('data: [DONE]'),
  JSON.stringify(okStreamDone.text.slice(-60)))

// ④ 局域网调用的并发与界面会话一起统计：请求在跑时 /status 的 inflight 必须是 1
const blocked = lanChat({ model: 'lan-c', stream: true, messages: [{ role: 'user', content: 'hi' }] })
let lanInflight = 0
for (let i = 0; i < 50 && lanInflight === 0; i += 1) {
  await new Promise((r) => setTimeout(r, 20))
  const row = (await api('GET', '/status')).body.groups
    .find(g => g.id === gLanC.id)?.models?.find(m => m.model === 'lmblock')
  lanInflight = row?.inflight ?? 0
}
ok('㊸ 局域网请求占用的是同一份并发账（此刻 inflight = 1）',
  lanInflight === 1, 'inflight=' + lanInflight)
if (typeof lanRelease === 'function') lanRelease()
const blockedDone = await blocked
ok('㊸ 放行后局域网请求正常收尾，并发计数归零',
  blockedDone.status === 200 && blockedDone.text.includes('OK'), blockedDone.text.slice(0, 120))

// ④' 流式工具调用：index 必须是 0..n-1 的位置（上游块序号会跳号），
// id 与函数名只在首片发一次，参数增量按同一个 index 拼得起来。
const toolStream = await lanChat({ model: 'lan-t', stream: true, messages: [{ role: 'user', content: 'hi' }] })
const toolFrames = toolStream.text.split('\n')
  .filter((l) => l.startsWith('data: '))
  .map((l) => l.slice(6))
  .filter((l) => l !== '[DONE]')
  .map((l) => { try { return JSON.parse(l) } catch { return null } })
  .filter(Boolean)
const toolDeltas = toolFrames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? [])
const toolIndexes = [...new Set(toolDeltas.map((d) => d.index))]
ok('㊸ 流式 tool_calls 的 index 重排成 0..n-1（上游块序号会跳号，照抄会让客户端拼出洞）',
  JSON.stringify(toolIndexes) === JSON.stringify([0, 1]), JSON.stringify(toolIndexes))
const toolNames = toolDeltas.filter((d) => d.function?.name).map((d) => d.function.name)
ok('㊸ 函数名只在首片发一次，不会重复下发', JSON.stringify(toolNames) === JSON.stringify(['second', 'first']), JSON.stringify(toolNames))
const toolIds = toolDeltas.filter((d) => d.id).map((d) => d.id)
ok('㊸ 调用 id 也只在首片发一次', JSON.stringify(toolIds) === JSON.stringify(['call_b', 'call_a']), JSON.stringify(toolIds))
const assembled = [0, 1].map((at) => toolDeltas.filter((d) => d.index === at).map((d) => d.function?.arguments ?? '').join(''))
ok('㊸ 两个调用的参数各自拼成合法 JSON（交错增量不会串味）',
  assembled.every((a) => { try { JSON.parse(a); return true } catch { return false } }), JSON.stringify(assembled))
ok('㊸ 工具调用的流仍以 [DONE] 收尾 + finish_reason=tool_calls',
  toolStream.text.trimEnd().endsWith('data: [DONE]')
  && toolFrames.at(-1)?.choices?.[0]?.finish_reason === 'tool_calls',
  JSON.stringify(toolFrames.at(-1)?.choices?.[0]?.finish_reason))

// ── ㊸' Responses 方言：同一批路由也按 /v1/responses 开放 ──────────────────
// 新版客户端（以及只实现 Responses 的 SDK）不走 chat.completions。这一组断言守的是
// 「两种方言在同一个分组上给出同样的可用性」：请求形状、非流式对象、SSE 事件序列、
// 失败切换、已出字后不重来。
const lanResponses = (body) => lanCall('POST', '/v1/responses', body)
const sseEvents = (text) => text.split('\n\n').filter(Boolean).map((block) => {
  const line = block.split('\n').find((l) => l.startsWith('data: '))
  if (line === undefined) return null
  try { return JSON.parse(line.slice(6)) } catch { return null }
}).filter(Boolean)

const respPlain = await lanResponses({ model: 'lan-a', input: 'hi' })
const respPlainBody = JSON.parse(respPlain.text)
ok("㊸' Responses 非流式返回标准 Response 对象（resp_ id、output 数组、output_text）",
  respPlain.status === 200
  && respPlainBody?.object === 'response'
  && String(respPlainBody?.id).startsWith('resp_')
  && respPlainBody?.output?.[0]?.type === 'message'
  && respPlainBody?.output?.[0]?.content?.[0]?.type === 'output_text'
  && respPlainBody?.output_text === 'OK',
  JSON.stringify({ status: respPlain.status, id: respPlainBody?.id, text: respPlainBody?.output_text }))
ok("㊸' usage 换成 Responses 字段名（input_tokens 仍把缓存命中算进来）",
  respPlainBody?.usage?.input_tokens === 6 && respPlainBody?.usage?.output_tokens === 2
  && respPlainBody?.usage?.input_tokens_details?.cached_tokens === 1,
  JSON.stringify(respPlainBody?.usage))

const respStream = await lanResponses({ model: 'lan-a', input: 'hi', stream: true })
const respEvents = sseEvents(respStream.text)
const respTypes = respEvents.map((e) => e.type)
ok("㊸' 流式事件按 Responses 的序列发出，每帧带自增 sequence_number",
  JSON.stringify(respTypes.slice(0, 4)) === JSON.stringify([
    'response.created', 'response.in_progress', 'response.output_item.added', 'response.content_part.added',
  ])
  && respEvents.every((e, i) => e.sequence_number === i)
  && respTypes.at(-1) === 'response.completed',
  JSON.stringify(respTypes))
ok("㊸' 流式收尾不发 data: [DONE]（Responses 以 response.completed 表示结束）",
  !respStream.text.includes('[DONE]'), JSON.stringify(respStream.text.slice(-40)))
const respDone = respEvents.at(-1)?.response
ok("㊸' response.completed 带完整 output_text 与 status=completed",
  respDone?.status === 'completed' && respDone?.output_text === 'OK'
  && respDone?.output?.[0]?.content?.[0]?.type === 'output_text',
  JSON.stringify({ status: respDone?.status, text: respDone?.output_text }))

// 静默切换要在出字之前发生：lan-r 的首个候选 lmfail4 必失败，第二个是 qoder 系。
// 单独建组是因为 lan-qs 的 lmfail3 已被上面的 chat 调用记进当日失败表，下一次就不会再被选中。
const gLanR = await mkLanGroup('LAN-R', 'p', ['lmfail4'])
gLanR.models.push({ provider: 'ofm-qoder', model: 'lmok', priority: 2 })
await api('PUT', '/groups', { id: gLanR.id, models: gLanR.models })
await api('PUT', '/groups', { id: gLanR.id, lanEnabled: true, lanAlias: 'lan-r' })
const respSwitchBefore = lanOptions.length
const respSwitch = await lanResponses({ model: 'lan-r', input: 'hi' })
const respSwitchBody = JSON.parse(respSwitch.text)
ok("㊸' responses 与 chat 共用候选循环：首个候选失败时同样静默换到下一个",
  respSwitch.status === 200 && respSwitchBody?.output_text === 'OK'
  && lanOptions.length - respSwitchBefore === 2,
  JSON.stringify({ status: respSwitch.status, text: respSwitchBody?.output_text, attempts: lanOptions.length - respSwitchBefore }))

// 工具往返：function_call / function_call_output 必须还原成宿主认识的消息形状，
// 从递进 llm.stream 的 options 看最准（从响应倒推会把模型的自由发挥当成网关行为）。
const respTool = await lanResponses({
  model: 'lan-a',
  instructions: '你是天气助手',
  input: [
    { role: 'user', content: [{ type: 'input_text', text: '北京天气' }] },
    { type: 'function_call', call_id: 'call_x', name: 'get_weather', arguments: '{"city":"北京"}' },
    { type: 'function_call_output', call_id: 'call_x', output: '晴' },
  ],
  tools: [{ type: 'function', name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: {} } }],
})
const respToolOpts = lanOptions.at(-1)
const respRoles = (respToolOpts?.messages ?? []).map((m) => m.role)
const respCallBlock = (respToolOpts?.messages ?? []).flatMap((m) => m.content ?? []).find((b) => b?.type === 'tool-call')
ok("㊸' responses 的工具往返能还原：function_call 变 assistant 的 tool-call 块、输出变 tool 消息",
  respTool.status === 200 && JSON.stringify(respRoles) === JSON.stringify(['system', 'user', 'assistant', 'tool'])
  && respCallBlock?.name === 'get_weather' && respCallBlock?.id === 'call_x'
  && respCallBlock?.arguments === '{"city":"北京"}',
  JSON.stringify({ status: respTool.status, roles: respRoles, block: respCallBlock }))
ok("㊸' instructions 进 system 行、扁平 tools 被翻成宿主 ToolSchema",
  respToolOpts?.messages?.[0]?.role === 'system'
  && (respToolOpts?.messages?.[0]?.content ?? []).map((b) => b.text).join('') === '你是天气助手'
  && respToolOpts?.tools?.[0]?.name === 'get_weather',
  JSON.stringify({ head: respToolOpts?.messages?.[0]?.role, tools: respToolOpts?.tools }))

// lan-b 的 lmhalf 已被上面那条 chat 断言记进当日失败表，这里先单独恢复它：
// 要验的是「已出字后失败」，不是「候选全被排除」。
await api('POST', '/failed/reset', { provider: 'p', model: 'lmhalf' })
const respHalf = await lanResponses({ model: 'lan-b', input: 'hi', stream: true })
const respHalfEvents = sseEvents(respHalf.text)
ok("㊸' 已出字后上游失败：responses 补一个 response.failed，内容只出现一次",
  respHalf.status === 200
  && (respHalf.text.match(/PART/g) ?? []).length === 1
  && respHalfEvents.at(-1)?.type === 'response.failed'
  && respHalfEvents.at(-1)?.response?.status === 'failed',
  JSON.stringify({ last: respHalfEvents.at(-1)?.type, status: respHalfEvents.at(-1)?.response?.status }))

const respPrev = await lanResponses({ model: 'lan-a', input: 'hi', previous_response_id: 'resp_x' })
ok("㊸' previous_response_id 明确 400（网关不保存历史，静默忽略会少一段上下文）",
  respPrev.status === 400 && respPrev.text.includes('previous_response_id'), respPrev.text.slice(0, 120))
const respById = await lanCall('GET', '/v1/responses/resp_x')
ok("㊸' GET /v1/responses/:id 返回 404（store 恒为 false，没有历史可取）",
  respById.status === 404, String(respById.status))

// ⑤ 关掉某组：立刻从 /v1/models 消失，调用 404（已建立的连接不受影响）
await api('PUT', '/groups', { id: gLanA.id, lanEnabled: false })
const closedCall = await lanChat({ model: 'lan-a', messages: [{ role: 'user', content: 'hi' }] })
const listedAfter = (JSON.parse((await lanCall('GET', '/v1/models')).text).data ?? []).map((m) => m.id)
ok('㊸ 关掉的分组立刻 404 且从 /v1/models 消失',
  closedCall.status === 404 && !listedAfter.includes('lan-a'),
  JSON.stringify({ status: closedCall.status, listed: listedAfter }))

// ⑥ 总开关关掉：停止监听，端口不再响应
const offRes = await api('POST', '/lan-gateway', { enabled: false })
let refused = false
try { await lanCall('GET', '/healthz') } catch { refused = true }
ok('㊸ 关掉总开关即停止监听（端口不再响应，无需重启宿主）',
  offRes.body?.lanGateway?.running === false && refused,
  JSON.stringify({ running: offRes.body?.lanGateway?.running, refused }))

// ⑥' 重置令牌：旧令牌当场失效，在跑的网关热替换同一套接字（无需重启插件）
{
  const backOn = await api('POST', '/lan-gateway', { enabled: true, port: lanPort })
  const wasOn = backOn.body?.lanGateway?.running === true
  const reset = await api('POST', '/lan-gateway/token', {})
  const fresh = typeof reset.body?.token === 'string' ? reset.body.token : ''
  const oldStill = await lanCall('GET', '/v1/models', undefined, { token: lanToken })
  const freshWorks = await lanCall('GET', '/v1/models', undefined, { token: fresh })
  ok('㊸ 重置令牌后旧令牌立刻 401、新令牌可用（在跑的网关热替换同一套接字）',
    wasOn && fresh !== '' && fresh !== lanToken && oldStill.status === 401 && freshWorks.status === 200,
    JSON.stringify({ wasOn, len: fresh.length, old: oldStill.status, fresh: freshWorks.status }))
  await api('POST', '/lan-gateway', { enabled: false })
}

// ⑦ 热替换必须换掉**请求处理函数**，不只是运行时回调 ─────────────────────────
// 端口上的监听器是在「上一条目那一版模块」里创建时闭包住 handleRequest 的。
// Loader 重建条目、重新 import 新 lan-gateway.mjs 后，若只把 runtime 换掉，
// 源码里新增的端点永远走不到：构建号提了、文件也改了，可端口上还是旧路由表
// （实测：热替换后 POST /v1/responses 仍 404，提示里也没有这个端点）。
// 这里把同一份源码复制两份、只改 /healthz 的服务名当版本标记，在同一端口上
// 先后启动两次，看新实例的标记是否真的接管了这个套接字。
{
  const gwSource = readFileSync(new URL('./lan-gateway.mjs', import.meta.url), 'utf8')
  const hotDir = mkdtempSync(join(tmpdir(), 'mfm-hotswap-'))
  const marker = 'model-failover-manager LAN gateway'
  const patched = gwSource.split(marker).join(marker + ' v2')
  ok("㊸' 热替换测试的源码复制生效（找不到服务名就说明文案被改了，这条防线要跟着改）",
    patched !== gwSource, String(patched === gwSource))
  writeFileSync(join(hotDir, 'v1.mjs'), gwSource)
  writeFileSync(join(hotDir, 'v2.mjs'), patched)
  const { pathToFileURL } = await import('node:url')
  // 只满足 startLanGateway 会碰到的成员：热替换测的是套接字与处理函数的归属，
  // 不是路由解析。
  const hotRuntime = {
    describeRoutes: () => [], resolveRoute: () => null,
    firstCandidate: () => null, nextCandidate: () => null, onFailure: () => {},
    keyOf: (c) => String(c), llm: () => ({ stream: () => (async function* () {})() }),
    liveProviderIdOf: (x) => x, systemAsUserTurn: () => false, attachments: () => null,
  }
  const quietLogger = { info() {}, warn() {} }
  const gwA = await (await import(pathToFileURL(join(hotDir, 'v1.mjs')).href))
    .startLanGateway({ port: 0, logger: quietLogger, runtime: hotRuntime, token: 'hotswap-token' })
  const hotPort = gwA.status().port
  const gwB = await (await import(pathToFileURL(join(hotDir, 'v2.mjs')).href))
    .startLanGateway({ port: hotPort, logger: quietLogger, runtime: hotRuntime, token: 'hotswap-token' })
  // 这里不能用 lanCall：它指向的是上面已被关掉的那条临时网关，端口早就没人听了。
  const hotHealth = await new Promise((resolve) => {
    const probe = httpRequest({ host: '127.0.0.1', port: hotPort, path: '/healthz', method: 'GET' }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
    })
    probe.on('error', () => resolve(null))
    probe.end()
  })
  await gwB.stop()
  ok("㊸' 同一端口热替换后新实例的请求处理函数立刻生效（不重启、端口不闪断）",
    gwB.status().port === hotPort && (hotHealth?.text ?? '').includes(marker + ' v2'),
    JSON.stringify({ port: hotPort, service: hotHealth?.text?.slice(0, 90) }))
}

// 收尾：临时分组、失败记账、llm 桩都清掉，后面几段还要用同一份 ctx
for (const g of [gLanA, gLanB, gLanC, gLanT, gLanF, gLanQ, gLanQS, gLanR]) await api('DELETE', '/groups/' + encodeURIComponent(g.id))
await api('POST', '/failed/reset', {})
llmStub = undefined
ok('㊸ 自检用的临时分组已清掉',
  (await api('GET', '/status')).body.groups.every(g => !g.name.startsWith('LAN-')))

// ㊹ 模型页签的「＋」菜单：已在组内的条目再点一次就是剔除
//
// 与看板的「移除」同一条语义（分组级动作，只动这一个分组的清单），
// 但入口在模型页签，所以校验点分两处：client.js 里那条分支，以及宿主
// /groups PUT 的整表替换是否真的按 providerSame 摘掉且不动其余条目。
{
  const km = 'k-remove-toggle'
  const created = (await api('POST', '/groups', {
    name: 'toggle-check',
    models: [
      { provider: 'ofm-qoder', model: km, priority: 3 },
      { provider: 'a', model: 'keep-1', priority: 7 },
      { provider: 'a', model: 'keep-2', priority: 12 },
    ],
  })).body
  const toggleId = created.group.id
  const before = (await api('GET', '/status')).body.groups.find(g => g.id === toggleId)
  ok('㊹ 前置：分组里三条模型就位',
    before.models.length === 3, JSON.stringify(before.models.map(m => m.provider + '/' + m.model)))

  // 界面送上来的清单按 providerSame 过滤：注册表 id ofm-qoder 与裸 qoder 视为同一渠道。
  const rest = before.models
    .filter(m => !(/^(?:ofm-)?qoder$/i.test(m.provider) && m.model === km))
    .map(m => ({ provider: m.provider, model: m.model, priority: m.priority }))
  const putRes = await api('PUT', '/groups', { id: toggleId, models: rest })
  const after = (await api('GET', '/status')).body.groups.find(g => g.id === toggleId)
  ok('㊹ 剔除后只剩另外两条', putRes.body.ok === true && after.models.length === 2,
    JSON.stringify(after.models.map(m => m.model)))
  ok('㊹ 剔除不动其余条目的优先级',
    JSON.stringify(after.models.map(m => m.priority)) === '[7,12]',
    JSON.stringify(after.models.map(m => m.priority)))

  ok('㊹ 模型页签的 ＋ 菜单里，已入组那条的点击走剔除而不是加入',
    clientText.includes('if (inGroup) removeFromGroup(')
    && clientText.includes("title: inGroup ? '再点一次从「' + g.name + '」剔除'"))
  ok('㊹ 剔除用的是分组级整表替换（只动这一个分组）',
    clientText.includes('function removeFromGroup(groupId, providerId, modelId)')
    && clientText.includes("apiSend(API + '/groups', 'PUT', { id: groupId, models: rest })")
    && clientText.includes('providerSame(m.provider, providerId) && m.model === modelId'))

  // ── 分组里失败模型的压暗：失败表按裸渠道名记账，分组条目按注册表 id 存，
  // 两者必须归一成同一个键才对得上；否则分组里失败的模型会照常高亮（本次修复）。
  //
  // model 段现在是**归一化**的（见 route-key.mjs）：`DeepSeek-V4.1-Flash` 与
  // `deepseek-v4.1-flash` 是同一个模型，逐字拼原文会认不出同一次失败。
  ok('㊹ 失败表查找按路由身份精确优先、裸名兜底（不残留 keyOf 拼原文）',
    clientText.includes('function failKeyOf(provider, model)')
    && clientText.includes('function failedIndexOf(failedList)')
    && clientText.includes("var hit = exact[prov + '/' + normalizeModelKey(model)]")
    && clientText.includes('function normalizeModelKey(model)')
    && !/failedMap\[/.test(clientText)
    && !/failedDetail\[keyOf\(/.test(clientText))
  ok('㊹ 分组页签认 Host 下发的 failed 标记（条目写裸名时按裸名兜底，不能漏）',
    clientText.includes('var f = m.failed === true || lookupFailed(m.provider, m.model) !== null'))
  ok('㊹ 模型页签与可选模型池同样走失败索引（否则带前缀的渠道不显示「当日失败」）',
    clientText.includes('var failed = lookupFailed(providerGroup.id, m.id) !== null')
    && clientText.includes('failed: lookupFailed(m.provider, m.model) !== null'))
  ok('㊹ 当日失败的块用灰字压暗（与「禁用」的虚线区分开）',
    clientText.includes("chipFailed: {\n        opacity: .45,")
    && clientText.includes("color: 'var(--dsw-alias-label-tertiary)',")
    && clientText.includes("textDecoration: 'line-through'")
    && clientText.includes("mRowOff: { opacity: .62, borderStyle: 'dashed' }"))

  await api('DELETE', '/groups/' + encodeURIComponent(toggleId))
}

// ── ㊿ 账号换号默认关闭 + 路由条目的星期/生效/禁用时间 ────────────────────────
//
// 两件事各有自己的现场：
//  · 换号默认关是用独立 dataDir 新挂一次验的（出厂值 + settings 覆盖 + 回落到 config）；
//  · 「关着时不碰账号池」只能在同一份实例上翻开关验，因为监听器闭包读的是同一个变量。
//  · 时间闸门既验宿主判定（挑谁），也验 client.js 的接线（弹框与摘要是否真被用上）。
{
  const bjBag = (atMs) => {
    const bag = {}
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(atMs)).forEach((p) => { if (p.type !== 'literal') bag[p.type] = p.value })
    return bag
  }
  const bjWeekdayOf = (atMs) => {
    const b = bjBag(atMs)
    return new Date(Date.UTC(Number(b.year), Number(b.month) - 1, Number(b.day))).getUTCDay()
  }
  const today = bjWeekdayOf(Date.now())
  const otherDay = (today + 3) % 7

  /** 用给定 dataDir 新挂一个实例（等价于一次宿主重启），返回它的 HTTP 调用器 */
  const mountFresh = (dataDir) => {
    let handler = null
    const c = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
    c.get = baseGet
    c.on = ctx.on
    c.inject = (_n, cb) => cb({
      webServer: { register(spec) { handler = spec.handler; return () => {} } },
      effect() {}, interval() { return () => {} },
    })
    applyTwice(c, { dataDir })
    return (method, path, body) => {
      const req = new EventEmitter()
      req.method = method
      req.url = `/api/model-failover${path}`
      const res = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
      const done = handler(req, res)
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
      return Promise.resolve(done).then(() => ({ status: res.statusCode, body: JSON.parse(res.body || 'null') }))
    }
  }

  // ---- (一) 换号开关：出厂关、可开、可回到「跟随 config」 ----
  const offDir = mkdtempSync(join(tmpdir(), 'mfm-handoff-off-'))
  const offApi = mountFresh(offDir)
  ok('㊿ 新装的插件默认不换账号（出厂 ofmAccountHandoff = false）',
    (await offApi('GET', '/status')).body.ofmAccountHandoff === false,
    JSON.stringify((await offApi('GET', '/status')).body.ofmAccountHandoff))

  const onRes = await offApi('POST', '/settings', { ofmAccountHandoff: true })
  ok('㊿ 设置页打开后 /status 立刻报 true（不必重启宿主）',
    onRes.body.ok === true && (await offApi('GET', '/status')).body.ofmAccountHandoff === true,
    JSON.stringify(onRes.body))
  ok('㊿ 开关落进 settings.json，重启后仍然是用户选的 true',
    JSON.parse(readFileSync(join(offDir, 'settings.json'), 'utf8')).ofmAccountHandoff === true
    && (await mountFresh(offDir)('GET', '/status')).body.ofmAccountHandoff === true)

  await offApi('POST', '/settings', { ofmAccountHandoff: null })
  ok('㊿ 传 null 回到「跟随 config」，同样当场生效',
    JSON.parse(readFileSync(join(offDir, 'settings.json'), 'utf8')).ofmAccountHandoff === null
    && (await offApi('GET', '/status')).body.ofmAccountHandoff === false)
  ok('㊿ 非法值被挡下（400），不会把开关写成半开半关',
    (await offApi('POST', '/settings', { ofmAccountHandoff: 'yes' })).status === 400)

  // ---- (二) 关着的时候真的不碰账号池 ----
  // 主实例是按 ofmAccountHandoff: true 挂载的（⑩/⑩b 验的是换号机制本身），
  // 这里翻成 false 再跑一次同样的失败，看账号池有没有被调用。
  const poolProvider = 'pool-rl'
  const callsBefore = poolCalls.length
  await api('POST', '/settings', { ofmAccountHandoff: false })
  const offAgent = makeAgent('handoff-off-1', {}, 'm1')
  agents.push(offAgent)
  await api('POST', '/session-group', { sessionId: 'handoff-off-1', groupId: 'g2', mode: 'route' })
  offAgent.status = 'running'
  await errHandler(
    { agent: offAgent, turn: 1, provider: poolProvider, failure: { code: 'QUOTA_EXCEEDED', message: '额度用尽', status: 403 } },
    () => Promise.resolve(undefined),
  )
  offAgent.status = 'idle'
  const offLog = (await api('GET', '/status')).body.failureLog.find(f => f.provider === poolProvider)
  ok('㊿ 关掉后失败完全不碰账号池（listAccountsByProvider / getAvailableAccount 都不调）',
    !poolCalls.slice(callsBefore).some(c => c[1] === poolProvider || String(c[2]) === poolProvider),
    JSON.stringify(poolCalls.slice(callsBefore)))
  ok('㊿ 关掉后失败直接走分组路由换模型（不记 account-handoff）',
    offLog !== undefined && offLog.outcome !== 'account-handoff',
    JSON.stringify(offLog))
  await api('POST', '/settings', { ofmAccountHandoff: null })  // 回落到 config（这里为 true）
  ok('㊿ 恢复后开关回到 config 的出厂值',
    (await api('GET', '/status')).body.ofmAccountHandoff === true)

  // ---- (三) 路由时间闸门：一组 = 多个时段 + 生效星期 + 模式 ----
  //
  // 语义要点：一组里的多段时段「命中任意一段算命中」；星期是该组的作用域
  // （没勾的日期该组不参与、全天可用）；mode 决定命中之后是放行还是拦下。
  const gateGroup = (await api('POST', '/groups', {
    name: 'zz-gate-check',
    models: [
      // 白名单组：今天生效且此刻必然出窗 → 不可路由
      { provider: 'p', model: 'g-today-window', priority: 1, gates: [{ windows: [{ from: badHour, to: badHour }], weekdays: [today], mode: 'allow' }] },
      // 白名单组只对别的日子生效 → 今天该组不参与，全天可用
      { provider: 'p', model: 'g-other-day', priority: 2, gates: [{ windows: [{ from: badHour, to: badHour }], weekdays: [otherDay], mode: 'allow' }] },
      // 没有任何配置 → 全天可用
      { provider: 'p', model: 'g-always', priority: 3 },
    ],
  })).body
  const gateId = gateGroup.group.id
  // POST /groups 回的是存下来的条目本身（没配闸门时没有 gates 这个键），不是 /status 的投影，
  // 所以这里按「有就比、没有就当空」比对。
  const gateOf = (m) => (m.gates ?? []).map(g => ({ windows: g.windows ?? null, weekdays: g.weekdays ?? null, mode: g.mode }))
  ok('㊿ 一组的多段时段、星期与模式原样落库（不隐式改写成单段）',
    JSON.stringify(gateGroup.group.models.map(gateOf))
      === JSON.stringify([
        [{ windows: [{ from: badHour, to: badHour }], weekdays: [today], mode: 'allow' }],
        [{ windows: [{ from: badHour, to: badHour }], weekdays: [otherDay], mode: 'allow' }],
        [],
      ]),
    JSON.stringify(gateGroup.group.models))

  const gateAgent = makeAgent('gate-1', {}, 'g-today-window')
  agents.push(gateAgent)
  await api('POST', '/session-group', { sessionId: 'gate-1', groupId: gateId, mode: 'route' })
  ok('㊿ 今天在限时名单里且此刻出窗 → 跳过它，落到「今天不受限」那条（优先级 2）',
    (await runPreStep('gate-1')) === 'g-other-day', switchOf('gate-1'))

  // 没勾的日期不受时段限制：把「只在别的日子限时」那条钉成优先级 1 再跑一次，
  // 它今天应当照常被选中（旧语义会把它当成「今天不可用」而跳过）。
  await api('PUT', '/groups', {
    id: gateId,
    models: [
      { provider: 'p', model: 'g-other-day', priority: 1, gates: [{ windows: [{ from: badHour, to: badHour }], weekdays: [otherDay], mode: 'allow' }] },
      { provider: 'p', model: 'g-today-window', priority: 2, gates: [{ windows: [{ from: badHour, to: badHour }], weekdays: [today], mode: 'allow' }] },
    ],
  })
  const scopeAgent = makeAgent('gate-scope', {}, 'g-today-window')
  agents.push(scopeAgent)
  await api('POST', '/session-group', { sessionId: 'gate-scope', groupId: gateId, mode: 'route' })
  ok('㊿ 没勾的日期 = 不受该组限制（全天可用），不是「不可用」',
    (await runPreStep('gate-scope')) === 'g-other-day', switchOf('gate-scope'))

  // 一组里的多段：命中任意一段就算命中。第一段必然出窗，第二段把当前小时包进去。
  await api('PUT', '/groups', {
    id: gateId,
    models: [
      { provider: 'p', model: 'g-multi', priority: 1, gates: [{ windows: [{ from: badHour, to: badHour }, { from: bjHour, to: bjHour }], weekdays: [today], mode: 'allow' }] },
      { provider: 'p', model: 'g-always', priority: 2 },
    ],
  })
  const multiAgent = makeAgent('gate-multi', {}, 'g-multi')
  agents.push(multiAgent)
  await api('POST', '/session-group', { sessionId: 'gate-multi', groupId: gateId, mode: 'route' })
  ok('㊿ 组内多段时段：任意一段此刻命中就放行（不是要求全部命中）',
    (await runPreStep('gate-multi')) === 'g-multi', switchOf('gate-multi'))

  // 同一组的两段都出窗 → 白名单组拦下。
  await api('PUT', '/groups', {
    id: gateId,
    models: [
      { provider: 'p', model: 'g-multi', priority: 1, gates: [{ windows: [{ from: badHour, to: badHour }, { from: (badHour + 1) % 24, to: (badHour + 1) % 24 }], weekdays: [today], mode: 'allow' }] },
      { provider: 'p', model: 'g-always', priority: 2 },
    ],
  })
  const multiMissAgent = makeAgent('gate-multi-miss', {}, 'g-multi')
  agents.push(multiMissAgent)
  await api('POST', '/session-group', { sessionId: 'gate-multi-miss', groupId: gateId, mode: 'route' })
  ok('㊿ 组内所有时段都出窗 → 白名单组拦下',
    (await runPreStep('gate-multi-miss')) === 'g-always', switchOf('gate-multi-miss'))

  // 黑名单组：落在「时段内禁用」的窗口里就不参与路由。
  await api('PUT', '/groups', {
    id: gateId,
    models: [
      { provider: 'p', model: 'g-denied', priority: 1, gates: [{ windows: [{ from: bjHour, to: bjHour }], weekdays: [today], mode: 'deny' }] },
      { provider: 'p', model: 'g-always', priority: 2 },
    ],
  })
  const denyAgent = makeAgent('gate-deny', {}, 'g-denied')
  agents.push(denyAgent)
  await api('POST', '/session-group', { sessionId: 'gate-deny', groupId: gateId, mode: 'route' })
  ok('㊿ 黑名单组：此刻落在禁用时段内 → 该模型不参与路由',
    (await runPreStep('gate-deny')) === 'g-always', switchOf('gate-deny'))

  // 黑名单组的窗口此刻不命中 → 照常参与路由（与白名单相反的方向）。
  await api('PUT', '/groups', {
    id: gateId,
    models: [
      { provider: 'p', model: 'g-denied-ok', priority: 1, gates: [{ windows: [{ from: badHour, to: badHour }], weekdays: [today], mode: 'deny' }] },
      { provider: 'p', model: 'g-always', priority: 2 },
    ],
  })
  const denyOkAgent = makeAgent('gate-deny-ok', {}, 'g-denied-ok')
  agents.push(denyOkAgent)
  await api('POST', '/session-group', { sessionId: 'gate-deny-ok', groupId: gateId, mode: 'route' })
  ok('㊿ 黑名单组的时段不覆盖此刻 → 照常参与路由',
    (await runPreStep('gate-deny-ok')) === 'g-denied-ok', switchOf('gate-deny-ok'))

  // 开关：停用的组不参与判定。把「今天在窗内」的白名单组停掉，应等同没有闸门、全天可用。
  await api('PUT', '/groups', {
    id: gateId,
    models: [
      { provider: 'p', model: 'g-today-window', priority: 1, gates: [{ windows: [{ from: badHour, to: badHour }], weekdays: [today], mode: 'allow', enabled: false }] },
      { provider: 'p', model: 'g-other-day', priority: 2, gates: [{ windows: [{ from: badHour, to: badHour }], weekdays: [otherDay], mode: 'allow' }] },
    ],
  })
  const toggleAgent = makeAgent('gate-toggle', {}, 'g-today-window')
  agents.push(toggleAgent)
  await api('POST', '/session-group', { sessionId: 'gate-toggle', groupId: gateId, mode: 'route' })
  ok('㊿ 停用的组不参与判定：停掉「今天在窗内」的闸门后，该模型全天可用',
    (await runPreStep('gate-toggle')) === 'g-today-window', switchOf('gate-toggle'))

  // 校验：非法值丢掉这一项、重复值去重升序
  const putRes = await api('PUT', '/groups', {
    id: gateId,
    models: [
      { provider: 'p', model: 'g-wrong-weekday', priority: 1, gates: [{ windows: [{ from: 1, to: 2 }], weekdays: [3, 1, 3] }] },
      { provider: 'p', model: 'g-no-window', priority: 2, gates: [{ windows: [], weekdays: [1], mode: 'deny' }] },
      { provider: 'p', model: 'g-today-ok', priority: 3, gates: [{ windows: [{ from: 1, to: 2 }], weekdays: [9] }] },
    ],
  })
  const putModels = putRes.body.group.models
  const byModel = (name) => putModels.find(m => m.model === name) || {}
  ok('㊿ 星期去重升序；越界星期整组丢弃；没有时段的组直接丢掉（黑名单组会整天禁用）',
    JSON.stringify(byModel('g-wrong-weekday').gates[0].weekdays ?? null) === '[1,3]'
    && byModel('g-no-window').gates === undefined
    && (byModel('g-today-ok').gates[0].weekdays ?? null) === null,
    JSON.stringify(putModels))
  await api('DELETE', '/groups/' + encodeURIComponent(gateId))

  // 启动迁移：老版本把「生效区间」写进 groups.json 时折算了 until，
  // 那两项现在已经取消；装载时要安静丢弃，不能因为残留字段报错或留下半生效状态。
  const migDir = mkdtempSync(join(tmpdir(), 'mfm-gate-mig-'))
  writeFileSync(join(migDir, 'groups.json'), JSON.stringify([
    { id: 'gm', name: 'GM', enabled: true, models: [
      { provider: 'p', model: 'm1', priority: 1, activeFrom: '2026-01-01 08:00', activeUntil: '2027-05-06 23:59', windows: [{ from: 9, to: 18 }], weekdays: [1] },
      { provider: 'p', model: 'm2', priority: 2, until: '2027-05-06' },
      // v141 的形状：时段写在组上（from/to），装载时收成该组的一段 windows。
      { provider: 'p', model: 'm3', priority: 3, gates: [{ from: 1, to: 2, weekdays: [1, 3], enabled: true }] },
    ] },
  ]))
  const migApi = mountFresh(migDir)
  const migModels = (await migApi('GET', '/status')).body.groups.find(g => g.id === 'gm').models
  ok('㊿ 老配置里残留的 activeFrom / activeUntil / until 装载时被丢弃，旧闸门折算成 gates',
    migModels.every(m => !('activeFrom' in m) && !('activeUntil' in m) && !('until' in m))
    && JSON.stringify(migModels.find(m => m.model === 'm1').gates)
      === '[{"windows":[{"from":9,"to":18}],"weekdays":[1],"mode":"allow","enabled":true}]',
    JSON.stringify(migModels))
  ok('㊿ v141 的单时段 gate 收成该组的一段 windows，模式默认为白名单',
    JSON.stringify(migModels.find(m => m.model === 'm3').gates)
      === '[{"windows":[{"from":1,"to":2}],"weekdays":[1,3],"mode":"allow","enabled":true}]',
    JSON.stringify(migModels))
  ok('㊿ 迁移写回 groups.json，残留的生效区间不再留在磁盘上',
    !JSON.parse(readFileSync(join(migDir, 'groups.json'), 'utf8'))[0].models[0].activeFrom,
    readFileSync(join(migDir, 'groups.json'), 'utf8'))

  // ---- (四) 界面接线 ----
  ok('㊿ 时间闸门弹框按组配置：多段时段 / 星期 / 模式，不再有生效区间',
    clientText.includes('时间闸门（可多组）')
    && clientText.includes('function withGate(i, patch)')
    && clientText.includes('function withWindow(i, wi, patch)')
    && clientText.includes('function addWindow(i)')
    && clientText.includes('function removeWindow(i, wi)')
    && clientText.includes('function dayToggle(g, i, d)')
    && clientText.includes("'仅此时段可路由'")
    && clientText.includes("'时段内禁用'")
    && !clientText.includes("'生效区间'")
    && !clientText.includes("type: 'datetime-local'"))
  ok('㊿ 弹框把星期讲成「每组的作用域」：没勾的日期该组不参与，不是不可用',
    clientText.includes('这组在哪些星期生效')
    && clientText.includes('勾上的日期这组才判定')
    && clientText.includes('都没勾 = 这组每天生效'))
  ok('㊿ 摘要把模式写出来（禁用 / 仅），并列出一组里的多段时段',
    clientText.includes('function timeGateSummary(entry)')
    && clientText.includes("(g.mode === 'deny' ? '禁用 ' : '仅 ')")
    && clientText.includes('days.length > 0 && days.length < 7')
    && clientText.includes('var gate = timeGateSummary(entry)'))
  ok('㊿ 闸门独占模型行第二行、宽 80%、全灰无边框，并且能点开闸门配置',
    clientText.includes("' · 时段 ' + gate") === false
    && clientText.includes("flex: '1 1 100%', width: '100%', maxWidth: '100%', boxSizing: 'border-box'")
    // 摘要本身仍限 80% 宽，行尾留给状态标签（当日失败 / 已禁用）
    && clientText.includes("flex: '0 1 80%', maxWidth: '80%'")
    && clientText.includes('mGateTag')
    && clientText.includes("f && e('span', { style: Object.assign({}, S.pill, S.pillWarn, S.mGateTag) }, '\u5f53\u65e5\u5931\u8d25')")
    && clientText.includes("off && e('span', { style: Object.assign({}, S.pill, S.mGateTag) }, '\u5df2\u7981\u7528')")
    && clientText.includes('// 时间闸门独占本行的第二行')
    && clientText.includes("color: 'var(--dsw-alias-label-tertiary)', background: 'transparent'")
    && clientText.includes("border: 'none', borderRadius: '3px', cursor: 'pointer'")
    && clientText.includes('S.mGateDeny') === false && clientText.includes('gateHasDeny') === false
    // 页签里点闸门直接弹配置页（不先开分组编辑），弹窗本体是模块级 GateDialog
    // 弹窗读的是可更新的 draft（不是打开那一刻的快照），否则点添加/删除界面不刷新
    && clientText.includes('setGateTarget({ groupId: g.id, draft: m })')
    && clientText.includes('var entry = gateTarget.draft')
    && clientText.includes('setGateTarget(Object.assign({}, gateTarget, { draft: next }))')
    && clientText.includes("((status && status.groups) || []).find(function (x) { return x.id === gateTarget.groupId })")
    && clientText.includes('function GateDialog(props)')
    && clientText.includes('function gateEditor()')
    && clientText.includes('onCommit: function (patch) {')
    // 编辑弹窗里点闸门用的是同一个 GateDialog
    && clientText.includes('return e(GateDialog, {')
    && clientText.includes('setScheduleFor({ index: index, key: rowKey })')
    // 闸门行行首有一枚 ⏱ 图标（与编辑弹窗里同一个字形），点它开配置页
    && clientText.includes('S.mGateRow')
    && clientText.includes('S.mGateIcon')
    && clientText.includes("}, '\\u23f1'),")
    && clientText.includes("}, gate || '全天候')"))
  ok('㊿ 弹框写回时清掉旧字段 from/to/until（否则新旧两套字段会同时存在）',
    clientText.includes('until: undefined,'))
  ok('㊿ 设置页有「失败时换账号」开关，读 /status.ofmAccountHandoff 并写回 settings',
    clientText.includes('var accountHandoff = !!(status && status.ofmAccountHandoff)')
    && clientText.includes("apiSend(API + '/settings', 'POST', { ofmAccountHandoff: !accountHandoff })")
    && clientText.includes('失败时换账号（兼容）'))

  await api('POST', '/failed/reset', {})
}

// ── ㊶ 会话收尾（病态重复 / 输出上限）换模型 ────────────────────────────
//
// 用户报的三类「会话没跑完就收尾」都要能路由到别的模型：思考陷入病态重复、
// 输出撞上 token 上限、会话被中断。前两类在宿主眼里不是失败（max-tokens 根本不
// 派发 agent/request-error），只能挂在 turn/end 上，所以这里既验请求入口的短路，
// 也验 turn/end 入口的接线。
{
  // 每组用独立的分组与模型，避免与前面用例的当日失败表互相污染。
  const degGroup = async (models) => (await api('POST', '/groups', {
    name: 'zz-deg-' + Math.random().toString(36).slice(2, 8),
    models,
  })).body.group.id
  const bindDeg = async (id, groupId) =>
    await api('POST', '/session-group', { sessionId: id, groupId, mode: 'route' })
  const addDegAgent = (id, model) => {
    const a = makeAgent(id, {}, model)
    agents.push(a)
    a.status = 'idle'
    return a
  }
  const degStatus = async () => (await api('GET', '/status')).body

  // ---- (一) 病态重复：机器码 + 内层愿意重试 ----
  // 病态重复先让内层（llm-error-retry）表态：它注入「换一种思路」后重试一次是有意义的，
  // 模型拿到新提示常能自己跳出循环。内层表态 retry 时本轮不换模型。
  const loopG = await degGroup([
    { provider: 'p', model: 'lo-a', priority: 1 },
    { provider: 'p', model: 'lo-b', priority: 2 },
    { provider: 'p', model: 'lo-c', priority: 3 },
  ])
  const loopAgent = addDegAgent('deg-loop', 'lo-a')
  await bindDeg('deg-loop', loopG)
  let loopInnerRetried = false
  const loopSelBefore = switchOf('deg-loop')
  const loopAction = await errHandler(
    { agent: loopAgent, turn: 121, step: 1, provider: 'p', failure: { code: 'REASONING_LOOP', message: '模型思考陷入病态重复，已中止本轮（**不是**输出 token 上限）。判据：尾部 304 行里只有 22 行不重复' } },
    () => { loopInnerRetried = true; return Promise.resolve({ kind: 'retry' }) },
  )
  ok('㊶ 病态重复先让内层表态：内层要重试就尊重它（不抢着换模型）',
    loopInnerRetried === true && loopAction?.kind === 'retry' && switchOf('deg-loop') === loopSelBefore,
    `innerRetried=${loopInnerRetried} action=${JSON.stringify(loopAction)} switch=${switchOf('deg-loop')} before=${loopSelBefore}`)
  ok('㊶ 内层重试时本轮不写当日失败、也不打冷却',
    !(await degStatus()).failed.some(f => f.model === 'lo-a')
    && !(await degStatus()).temporaryFailures.some(t => t.model === 'lo-a'))
  ok('㊶ 内层重试的处置记进 failureLog（inner-retry）',
    (await degStatus()).failureLog.some(f => f.outcome === 'inner-retry'))

  // ---- (一b) 病态重复：内层不再重试（注入预算用完 / 无规则）----
  // 内层不表态（next() 返回 undefined）时才轮到本插件换模型，并打临时冷却。
  const loop2G = await degGroup([
    { provider: 'p', model: 'ld-a', priority: 1 },
    { provider: 'p', model: 'ld-b', priority: 2 },
    { provider: 'p', model: 'ld-c', priority: 3 },
  ])
  const loop2Agent = addDegAgent('deg-loop2', 'ld-a')
  await bindDeg('deg-loop2', loop2G)
  await errHandler(
    { agent: loop2Agent, turn: 126, step: 1, provider: 'p', failure: { code: 'REASONING_LOOP', message: '模型思考陷入病态重复，已中止本轮（**不是**输出 token 上限）。' } },
    () => Promise.resolve(undefined),
  )
  ok('㊶ 内层放弃重试后当场换到组内下一个模型', switchOf('deg-loop2') === 'ld-b', `→ ${switchOf('deg-loop2')}`)
  ok('㊶ 换模型这条路径不写当日失败（模型没坏，只是这条路走不通）',
    !(await degStatus()).failed.some(f => f.model === 'ld-a'))
  ok('㊶ 换模型这条路径记一段短冷却，到期自动回到候选',
    (await degStatus()).temporaryFailures.some(t => t.model === 'ld-a' && t.until > Date.now()))
  ok('㊶ 换模型这条路径的处置结果记为 degenerate-switched',
    (await degStatus()).failureLog.some(f => f.model === 'ld-a' && f.outcome === 'degenerate-switched'))

  // ---- (二) 病态重复：只认文案（机器码被改写）----
  const txtG = await degGroup([
    { provider: 'p', model: 'tx-a', priority: 1 },
    { provider: 'p', model: 'tx-b', priority: 2 },
  ])
  const txtAgent = addDegAgent('deg-text', 'tx-a')
  await bindDeg('deg-text', txtG)
  await errHandler(
    { agent: txtAgent, turn: 122, step: 1, provider: 'p', failure: { code: 'TRANSPORT', message: '模型思考陷入重复，已中止本轮' } },
    () => Promise.resolve(undefined),
  )
  ok('㊶ 机器码丢失时凭文案也能认出病态重复并换模型',
    switchOf('deg-text') === 'tx-b', `→ ${switchOf('deg-text')}`)

  // ---- (三) 对照：普通失败仍写当日失败 ----
  const norG = await degGroup([
    { provider: 'p', model: 'no-a', priority: 1 },
    { provider: 'p', model: 'no-b', priority: 2 },
  ])
  const norAgent = addDegAgent('deg-normal', 'no-a')
  await bindDeg('deg-normal', norG)
  await errHandler(
    { agent: norAgent, turn: 123, step: 1, provider: 'p', failure: { code: 'SERVER', message: '上游返回 500，重试也没有变好' } },
    () => Promise.resolve(undefined),
  )
  ok('㊶ 普通失败仍然写当日失败（退化类是豁免，不是普遍放宽）',
    (await degStatus()).failed.some(f => f.model === 'no-a'))

  // ---- (四) 输出上限：turn/end 入口 ----
  const evHandler = handlers.getAll('session/event').find(f => String(f).includes('handleTurnEndSwitch'))
  ok('㊶ 插件在 session/event 上注册了 turn/end 处理', typeof evHandler === 'function',
    `listeners=${handlers.getAll('session/event').length}`)
  const capG = await degGroup([
    { provider: 'p', model: 'cp-a', priority: 1 },
    { provider: 'p', model: 'cp-b', priority: 2 },
    { provider: 'p', model: 'cp-c', priority: 3 },
  ])
  const capAgent = addDegAgent('deg-cap', 'cp-a')
  await bindDeg('deg-cap', capG)
  evHandler(capAgent.session, { type: 'turn/end', data: { turn: 124, reason: { kind: 'max-tokens' } } })
  await new Promise(resolve => setTimeout(resolve, 0))
  ok('㊶ 输出撞上限的一轮收尾时换到组内下一个模型', switchOf('deg-cap') === 'cp-b', `→ ${switchOf('deg-cap')}`)
  ok('㊶ 输出上限的处置记进 failureLog（turn-end-max-tokens）',
    (await degStatus()).failureLog.some(f => f.model === 'cp-a' && f.outcome === 'turn-end-max-tokens'))
  ok('㊶ 输出上限同样不写当日失败，只记短冷却',
    !(await degStatus()).failed.some(f => f.model === 'cp-a')
    && (await degStatus()).temporaryFailures.some(t => t.model === 'cp-a'))

  // ---- (五) 同一个 turn 已由请求失败路径处置过，turn/end 不重复路由 ----
  // 先让该轮走请求失败路径（会记 errorTurns 并切到 cp-b），再用同一个 turn 触发 turn/end。
  const dupAgent = addDegAgent('deg-dup', 'cp-a')
  await bindDeg('deg-dup', capG)
  await errHandler(
    { agent: dupAgent, turn: 125, step: 1, provider: 'p', failure: { code: 'SERVER', message: '上游 500' } },
    () => Promise.resolve(undefined),
  )
  await new Promise(resolve => setTimeout(resolve, 0))
  const selOf = (id) => appended.filter(a => a.id === id && a.type === 'model/selection').length
  const selBefore = selOf('deg-dup')
  ok('㊶ 请求失败路径已经把该轮换过模型（对照基准）', selBefore > 0, `selections=${selBefore}`)
  evHandler(dupAgent.session, { type: 'turn/end', data: { turn: 125, reason: { kind: 'max-tokens' } } })
  await new Promise(resolve => setTimeout(resolve, 0))
  ok('㊶ 已经被请求失败路径处置过的同一轮，turn/end 不再切第二次',
    selOf('deg-dup') === selBefore, `before=${selBefore} after=${selOf('deg-dup')}`)

  // ---- (六) 开关关掉后，turn/end 不换模型 ----
  const offG = await degGroup([
    { provider: 'p', model: 'of-a', priority: 1 },
    { provider: 'p', model: 'of-b', priority: 2 },
  ])
  const offAgent = addDegAgent('deg-off', 'of-a')
  await bindDeg('deg-off', offG)
  await api('POST', '/settings', { ofmSwitchOnTurnEnd: false })
  evHandler(offAgent.session, { type: 'turn/end', data: { turn: 126, reason: { kind: 'max-tokens' } } })
  await new Promise(resolve => setTimeout(resolve, 0))
  const beforeOff = switchOf('deg-off')
  ok('㊶ 开关关掉后，输出上限收尾不再自动换模型',
    switchOf('deg-off') === beforeOff, `before=${beforeOff} after=${switchOf('deg-off')}`)
  await api('POST', '/settings', { ofmSwitchOnTurnEnd: null })

  // ---- (七) /status 与设置接口 ----
  const degStatusBody = (await api('GET', '/status')).body
  ok('㊶ /status 暴露会话收尾换模型的开关与冷却时长',
    degStatusBody.ofmSwitchOnTurnEnd === true && degStatusBody.ofmDegenerateCooldownMs === 600000,
    JSON.stringify({ ofmSwitchOnTurnEnd: degStatusBody.ofmSwitchOnTurnEnd, ofmDegenerateCooldownMs: degStatusBody.ofmDegenerateCooldownMs }))
  ok('㊶ 传 false 时 /status 立刻报 false（不必重启宿主）',
    (await api('POST', '/settings', { ofmSwitchOnTurnEnd: false })).body.ok === true
    && (await api('GET', '/status')).body.ofmSwitchOnTurnEnd === false)
  ok('㊶ 传 null 回到「跟随 config」（这里 config 出厂为开）',
    (await api('POST', '/settings', { ofmSwitchOnTurnEnd: null })).body.ok === true
    && (await api('GET', '/status')).body.ofmSwitchOnTurnEnd === true)
  ok('㊶ 非法值被挡下（400），不会把开关写成半开半关',
    (await api('POST', '/settings', { ofmSwitchOnTurnEnd: 'yes' })).status === 400)
  await api('POST', '/settings', { ofmSwitchOnTurnEnd: null })

  // ---- (八) 界面接线 ----
  ok('㊶ 设置页有「会话没跑完就换模型」开关，读 /status.ofmSwitchOnTurnEnd 并写回 settings',
    clientText.includes('var switchOnTurnEnd = !!(status && status.ofmSwitchOnTurnEnd)')
    && clientText.includes("apiSend(API + '/settings', 'POST', { ofmSwitchOnTurnEnd: !switchOnTurnEnd })")
    && clientText.includes('会话没跑完就换模型'))

  // ---- (八b) 失败模型的自动自愈开关：出厂关、可开、非法值挡下、null 回落 config ----
  // 自愈巡检会自己推翻「当日失败」并往上游发探测，所以默认关掉、交给用户处置。
  const heal0 = (await api('GET', '/status')).body
  ok('自愈开关 出厂默认关闭（config 没写 ofmFailedSelfHeal）',
    heal0.failedSelfHeal === false && heal0.configFailedSelfHeal === false && heal0.selfHeal?.enabled === false,
    JSON.stringify({ failedSelfHeal: heal0.failedSelfHeal, enabled: heal0.selfHeal?.enabled }))
  ok('自愈开关 传 true 立刻生效（不必重启宿主）',
    (await api('POST', '/settings', { failedSelfHeal: true })).body.ok === true
    && (await api('GET', '/status')).body.failedSelfHeal === true
    && (await api('GET', '/status')).body.selfHeal?.enabled === true)
  ok('自愈开关 传 null 回到「跟随 config」（出厂为关）',
    (await api('POST', '/settings', { failedSelfHeal: null })).body.ok === true
    && (await api('GET', '/status')).body.failedSelfHeal === false)
  ok('自愈开关 非法值被挡下（400），不会把开关写成半开半关',
    (await api('POST', '/settings', { failedSelfHeal: 'yes' })).status === 400)
  ok('自愈开关 关闭时巡检不发探测（runSelfHealRound 先判开关再探）',
    hostText.includes('if (!failedSelfHeal) return 0'))
  ok('自愈开关 设置页有「失败模型自动自愈」开关，读 /status.failedSelfHeal 并写回 settings',
    clientText.includes('var failedSelfHeal = !!(status && status.failedSelfHeal)')
    && clientText.includes("apiSend(API + '/settings', 'POST', { failedSelfHeal: !failedSelfHeal })")
    && clientText.includes('失败模型自动自愈'))

  // ---- (九) 中断会话：不是用户按停止 → 换模型续跑 ----
  // 宿主 cancel(cause) 把原因放在信号 reason 上：user/parent/disposed 是人的或生命周期的
  // 决定，不该被自动换模型覆盖；hook（别家插件掐断）等其余原因算外部打断，要换模型。
  const intG = await degGroup([
    { provider: 'p', model: 'in-a', priority: 1 },
    { provider: 'p', model: 'in-b', priority: 2 },
  ])
  const intAgent = addDegAgent('deg-int', 'in-a')
  await bindDeg('deg-int', intG)
  await errHandler(
    { agent: intAgent, turn: 127, step: 1, provider: 'p', signal: { aborted: true, reason: { kind: 'hook', reason: 'compaction' } }, failure: { code: 'ABORTED', message: 'the run was aborted' } },
    () => Promise.resolve(undefined),
  )
  ok('㊶ 被别处掐断（cancel 原因是 hook）时换到组内下一个模型',
    switchOf('deg-int') === 'in-b', `→ ${switchOf('deg-int')}`)
  ok('㊶ 中断类不写当日失败（这一轮没跑完，不是模型坏）',
    !(await degStatus()).failed.some(f => f.model === 'in-a'))
  ok('㊶ 中断类记一段短冷却，到期自动回到候选',
    (await degStatus()).temporaryFailures.some(t => t.model === 'in-a' && t.until > Date.now()))
  ok('㊶ 中断类的处置结果记为 interrupted-switched',
    (await degStatus()).failureLog.some(f => f.model === 'in-a' && f.outcome === 'interrupted-switched'))

  // ---- (十) 中断会话：用户按停止 → 留在原模型 ----
  const stopG = await degGroup([
    { provider: 'p', model: 'st-a', priority: 1 },
    { provider: 'p', model: 'st-b', priority: 2 },
  ])
  const stopAgent = addDegAgent('deg-stop', 'st-a')
  await bindDeg('deg-stop', stopG)
  await errHandler(
    { agent: stopAgent, turn: 128, step: 1, provider: 'p', signal: { aborted: true, reason: { kind: 'user' } }, failure: { code: 'ABORTED', message: 'the run was aborted' } },
    () => Promise.resolve(undefined),
  )
  ok('㊶ 用户按停止时不换模型（人的决定不该被覆盖）',
    switchOf('deg-stop') === 'st-a', `→ ${switchOf('deg-stop')}`)
  ok('㊶ 用户按停止记为 user-stop',
    (await degStatus()).failureLog.some(f => f.model === 'st-a' && f.outcome === 'user-stop'))

  // ---- (十一) 走 turn/end 的 aborted：同样按取消原因区分 ----
  const abG = await degGroup([
    { provider: 'p', model: 'ab-a', priority: 1 },
    { provider: 'p', model: 'ab-b', priority: 2 },
  ])
  const abAgent = addDegAgent('deg-abort', 'ab-a')
  await bindDeg('deg-abort', abG)
  evHandler(abAgent.session, { type: 'turn/end', data: { turn: 129, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'plugin cancel' } } } })
  await new Promise(resolve => setTimeout(resolve, 0))
  ok('㊶ turn/end 的 aborted（非用户原因）也换模型',
    switchOf('deg-abort') === 'ab-b', `→ ${switchOf('deg-abort')}`)
  ok('㊶ turn/end 的中断记为 turn-end-interrupted',
    (await degStatus()).failureLog.some(f => f.model === 'ab-a' && f.outcome === 'turn-end-interrupted'))
  const abStopG = await degGroup([
    { provider: 'p', model: 'as-a', priority: 1 },
    { provider: 'p', model: 'as-b', priority: 2 },
  ])
  const abStopAgent = addDegAgent('deg-abort-stop', 'as-a')
  await bindDeg('deg-abort-stop', abStopG)
  evHandler(abStopAgent.session, { type: 'turn/end', data: { turn: 130, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await new Promise(resolve => setTimeout(resolve, 0))
  ok('㊶ turn/end 的 aborted（用户按停止）不换模型',
    switchOf('deg-abort-stop') === 'as-a', `→ ${switchOf('deg-abort-stop')}`)

  // ---- (十二) 读不出取消原因时保守放过 ----
  const ukG = await degGroup([
    { provider: 'p', model: 'uk-a', priority: 1 },
    { provider: 'p', model: 'uk-b', priority: 2 },
  ])
  const ukAgent = addDegAgent('deg-unknown', 'uk-a')
  await bindDeg('deg-unknown', ukG)
  await errHandler(
    { agent: ukAgent, turn: 131, step: 1, provider: 'p', signal: { aborted: true }, failure: { code: 'ABORTED', message: 'the run was aborted' } },
    () => Promise.resolve(undefined),
  )
  ok('㊶ 中断但读不出原因时按「用户停止」保守处理，不与停止对着干',
    switchOf('deg-unknown') === 'uk-a', `→ ${switchOf('deg-unknown')}`)
}

// ── ㊽ 记账身份按插件前缀分开：两条同名路由各记各的 ──────────────────────────
//
// 用户报的现场：caa-minimax/MiniMax-M3.1-Flash 与 ofm-minimax/MiniMax-M3.1-Flash 是
// 两个插件注册的两条路由（dsh-providers-hub 的 MinimaxAuth 池 / dsh-our-free-model 的
// channel-pack 池，两批账号、两套额度），旧版记账时把前缀剥成裸名，于是任一条 402 都会
// 把两条一起判成当日失败，看板也只剩一行。这里把三个方向都钉住：
//   (1) 带前缀条目失败只挡它自己；
//   (2) 裸名条目（没有前缀、指哪条路由要靠解析）仍认同名路由的失败，不退回死循环；
//   (3) 看板给两条路由各出一行，各自的样本互不串味。
{
  llmStub = { listProviders: () => [{ id: 'ofm-mm' }, { id: 'caa-mm' }] }
  const mkGroup = (id, models) => api('POST', '/groups', { id, name: id.toUpperCase(), models })
  await mkGroup('gmm', [
    { provider: 'caa-mm', model: 'mm1', priority: 1 },
    { provider: 'ofm-mm', model: 'mm1', priority: 2 },
  ])
  const mmAgent = makeAgent('mm-1', {}, 'mm1')
  agents.push(mmAgent)
  await api('POST', '/session-group', { sessionId: 'mm-1', groupId: 'gmm', mode: 'route' })
  await api('POST', '/failed/reset', {})

  // (1) caa-mm 失败：只写它自己那条记录
  mmAgent.status = 'running'
  await errHandler(
    { agent: mmAgent, turn: 201, provider: 'caa-mm', failure: { code: 'QUOTA_EXCEEDED', message: 'minimax: HTTP 402 — insufficient_balance_error', status: 402 } },
    () => Promise.resolve(undefined),
  )
  mmAgent.status = 'idle'
  const mmFailed1 = (await api('GET', '/status')).body.failed.filter(f => f.model === 'mm1')
  ok('㊽ caa-mm 的失败只记在 caa-mm 名下（不牵连 ofm-mm 那条路由）',
    mmFailed1.length === 1 && mmFailed1[0].key === 'caa-mm/mm1',
    JSON.stringify(mmFailed1.map(f => f.key)))
  ok('㊽ 另一条同名路由仍然参与路由（条目是带前缀的，只认自己那条记录）',
    (await api('GET', '/status')).body.groups.find(g => g.id === 'gmm').models
      .find(m => m.provider === 'ofm-mm').failed !== true)

  // (2) 裸名条目仍被同名路由的失败挡住：否则失败后立刻又被选中，形成死循环
  await mkGroup('gmm-bare', [{ provider: 'mm', model: 'mm2', priority: 1 }])
  const bareAgent = makeAgent('mm-bare', {}, 'mm2')
  agents.push(bareAgent)
  await api('POST', '/session-group', { sessionId: 'mm-bare', groupId: 'gmm-bare', mode: 'route' })
  bareAgent.status = 'running'
  await errHandler(
    { agent: bareAgent, turn: 202, provider: 'ofm-mm', failure: { code: 'QUOTA_EXCEEDED', message: 'minimax: HTTP 402', status: 402 } },
    () => Promise.resolve(undefined),
  )
  bareAgent.status = 'idle'
  const bareRowOf = async () => (await api('GET', '/status')).body.groups
    .find(g => g.id === 'gmm-bare').models.find(m => m.provider === 'mm' && m.model === 'mm2')
  ok('㊽ 记账落在实际出错的那条路由上（裸名条目失败，记 ofm-mm 而不是裸 mm）',
    (await api('GET', '/status')).body.failed.some(f => f.key === 'ofm-mm/mm2'),
    JSON.stringify((await api('GET', '/status')).body.failed.map(f => f.key)))
  ok('㊽ 裸名条目认同名路由的失败（避免「失败后立刻又被选中」的死循环）',
    (await bareRowOf())?.failed === true, JSON.stringify(await bareRowOf()))

  // (2b) 反向与隔离：任一条失败都不牵连另一条，恢复其中一条也不放行另一条。
  // 这是用户那句「只要有其中一个失败了两个就一起失败了」的正反两面。
  await mkGroup('gmm-iso', [
    { provider: 'caa-mm', model: 'mm9', priority: 1 },
    { provider: 'ofm-mm', model: 'mm9', priority: 2 },
  ])
  const isoRowOf = async (provider) => (await api('GET', '/status')).body.groups
    .find(g => g.id === 'gmm-iso').models.find(m => m.provider === provider && m.model === 'mm9')
  const isoAgent = makeAgent('mm-iso', {}, 'mm9')
  agents.push(isoAgent)
  await api('POST', '/session-group', { sessionId: 'mm-iso', groupId: 'gmm-iso', mode: 'route' })
  isoAgent.status = 'running'
  await errHandler(
    { agent: isoAgent, turn: 211, provider: 'ofm-mm', failure: { code: 'QUOTA_EXCEEDED', message: 'minimax: HTTP 402 — insufficient_balance_error', status: 402 } },
    () => Promise.resolve(undefined),
  )
  isoAgent.status = 'idle'
  ok('㊽ ofm-mm 失败时 caa-mm 不受牵连（反向：谁坏挡谁）',
    (await isoRowOf('ofm-mm'))?.failed === true && (await isoRowOf('caa-mm'))?.failed !== true,
    JSON.stringify({ ofm: (await isoRowOf('ofm-mm'))?.failed, caa: (await isoRowOf('caa-mm'))?.failed }))
  const isoRec = (await api('GET', '/status')).body.failed.filter(f => f.model === 'mm9')
  ok('㊽ 失败记录的 key 与 provider 同源（都是「供应商 + 模型名」的具体路由身份）',
    isoRec.length === 1 && isoRec[0].key === 'ofm-mm/mm9' && isoRec[0].provider === 'ofm-mm',
    JSON.stringify(isoRec.map(f => ({ key: f.key, provider: f.provider }))))
  await api('POST', '/failed/reset', { provider: 'caa-mm', model: 'mm9' })
  ok('㊽ 恢复其中一条不会顺手放行另一条',
    (await isoRowOf('ofm-mm'))?.failed === true,
    JSON.stringify((await api('GET', '/status')).body.failed.map(f => f.key)))
  await api('POST', '/failed/reset', { provider: 'ofm-mm', model: 'mm9' })
  ok('㊽ 恢复自己那条之后它才回到候选',
    (await isoRowOf('ofm-mm'))?.failed !== true
    && (await api('GET', '/status')).body.failed.every(f => f.model !== 'mm9'))

  // (3) 看板：两条同名路由各一行，样本各归各的
  const mmStream = async (provider) => {
    const s = await streamHandler({ provider, model: 'mm3', messages: [] }, () => fakeStream())
    for await (const _c of s) { /* 消费完整个流，触发采样 */ }
  }
  await mkGroup('gmm-metric', [
    { provider: 'caa-mm', model: 'mm3', priority: 1 },
    { provider: 'ofm-mm', model: 'mm3', priority: 2 },
  ])
  await mmStream('caa-mm')
  await mmStream('caa-mm')
  await mmStream('ofm-mm')
  const mmRows = (await api('GET', '/metrics')).body.rows.filter(r => r.model === 'mm3')
  ok('㊽ 看板给两条同名路由各出一行（不再并成一行）',
    mmRows.length === 2, 'rows=' + JSON.stringify(mmRows.map(r => r.provider)))
  ok('㊽ 每行的样本只算自己那条路由的（2 次 / 1 次，不串味）',
    mmRows.find(r => r.provider === 'caa-mm')?.samples === 2
    && mmRows.find(r => r.provider === 'ofm-mm')?.samples === 1,
    JSON.stringify(mmRows.map(r => r.provider + '=' + r.samples)))

  // 并发上限是**用户手写**的按模型配置，旧版一律记裸名（线上那份就有
  // `minimax/MiniMax-M3.1-Flash: 15`）。升级后不能因为解析顺序只落到一条路由、
  // 让另一条静默回到默认值——用户配的是「这个模型」，不是某条链路。
  // 所以这里直接往文件里塞一条裸名旧键，再按「升级后首次启动」重挂一次读 /status。
  const concPath = join(dir, 'model-concurrency.json')
  const concBefore = existsSync(concPath) ? JSON.parse(readFileSync(concPath, 'utf8')) : {}
  writeFileSync(concPath, JSON.stringify({ ...concBefore, 'mm/mm3': 7 }), 'utf8')
  const statusAfterRestart = await (async () => {
    const c = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
    let handler = null
    c.get = baseGet
    c.on = ctx.on
    c.inject = (_n, cb) => cb({
      webServer: { register(spec) { handler = spec.handler; return () => {} } },
      effect() {}, interval() { return () => {} },
    })
    applyTwice(c, { dataDir: dir })
    const res = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
    const req = new EventEmitter()
    req.method = 'GET'; req.url = '/api/model-failover/status'
    handler(req, res)
    req.emit('end')
    return JSON.parse((await waitBody(res)) || '{}')
  })()
  const concOf = (p) => (statusAfterRestart.groups ?? [])
    .find(g => g.id === 'gmm-metric')?.models?.find(m => m.provider === p)?.concurrency
  ok('㊽ 按裸名配的并发上限对同名两条路由同时生效（用户配的是「这个模型」）',
    concOf('caa-mm') === 7 && concOf('ofm-mm') === 7,
    JSON.stringify({ caa: concOf('caa-mm'), ofm: concOf('ofm-mm') }))
  writeFileSync(concPath, JSON.stringify(concBefore), 'utf8')

  await api('DELETE', '/groups/gmm')
  await api('DELETE', '/groups/gmm-bare')
  await api('DELETE', '/groups/gmm-iso')
  await api('DELETE', '/groups/gmm-metric')
  await api('POST', '/failed/reset', {})
  llmStub = undefined
}

// ── ㊽b 界面侧同一套规则：带前缀的失败查询不得落到同名路由上 ───────────────────
//
// Host 的 isFailed 只认自己那条路由，但浏览器半曾经一律按裸名兜底：caa-minimax 失败后，
// ofm-minimax 在模型选择器里也显示「当日失败」、点也点不动——用户看到的就是「其中一个
// 失败，两个一起失败」。这里把 client.js 里那几个纯函数原样取出来求值，钉住行为，
// 免得以后再被「顺手加一条兜底」改回去。
{
  function extractFn(text, name) {
    const at = text.indexOf('function ' + name + '(')
    if (at < 0) throw new Error('client.js 里找不到 ' + name)
    let depth = 0
    let i = text.indexOf('{', at)
    for (; i < text.length; i++) {
      if (text[i] === '{') depth++
      else if (text[i] === '}' && --depth === 0) return text.slice(at, i + 1)
    }
    throw new Error('client.js 里 ' + name + ' 的大括号不配对')
  }
  const prefixesDecl = /var PROVIDER_PREFIXES = \[[^\]]*\]/.exec(clientText)
  if (prefixesDecl === null) throw new Error('client.js 里找不到 PROVIDER_PREFIXES')
  const clientHelpers = new Function([
    prefixesDecl[0],
    extractFn(clientText, 'keyOf'),
    extractFn(clientText, 'providerPrefixOf'),
    extractFn(clientText, 'bareProviderOf'),
    // 模型名归一化：failedIndexOf 依赖它（与 Host 的 route-key.mjs 同一套规则），
    // 这里一并取出来求值——少取一个，㊽b 的几条断言会在运行时抛「未定义」。
    extractFn(clientText, 'normalizeModelKey'),
    extractFn(clientText, 'failedIndexOf'),
    // 并发上限的读数口径（见下面的 ⑬b）：合法值、字符过滤、以及「按 Host 算好的
    // 索引回显」这一整套，都用同一批纯函数求值钉住。
    'var CONC_CONFLICT = {}',
    extractFn(clientText, 'providerSame'),
    extractFn(clientText, 'providerIdentityKey'),
    extractFn(clientText, 'validConc'),
    extractFn(clientText, 'concDigits'),
    extractFn(clientText, 'concIndexOfStatus'),
    extractFn(clientText, 'explicitConcOfStatus'),
    extractFn(clientText, 'explicitConcAt'),
    // 模型页签也要走 concStateOf（同一把尺子），而它需要先按「哪一条条目」找到现场。
    extractFn(clientText, 'concEntryOf'),
    extractFn(clientText, 'concStateOf'),
    'return { providerPrefixOf: providerPrefixOf, bareProviderOf: bareProviderOf, failedIndexOf: failedIndexOf, explicitConcAt: explicitConcAt, concEntryOf: concEntryOf, concStateOf: concStateOf, validConc: validConc, concDigits: concDigits }',
  ].join('\n'))()

  const mm = 'MiniMax-M3.1-Flash'
  const caaOnly = clientHelpers.failedIndexOf([
    { key: 'caa-minimax/' + mm, provider: 'caa-minimax', model: mm, code: 'QUOTA_EXCEEDED' },
  ])
  ok('㊽b 界面：caa-minimax 失败时 ofm-minimax 不再跟着显示成当日失败',
    caaOnly('ofm-minimax', mm) === null)
  ok('㊽b 界面：真正失败的那条自己仍然显示为当日失败',
    caaOnly('caa-minimax', mm) !== null)
  ok('㊽b 界面：裸名条目仍认同名路由的失败（与 Host 同一套，防失败死循环）',
    caaOnly('minimax', mm) !== null)
  const both = clientHelpers.failedIndexOf([
    { key: 'caa-minimax/' + mm, provider: 'caa-minimax', model: mm, code: 'A' },
    { key: 'ofm-minimax/' + mm, provider: 'ofm-minimax', model: mm, code: 'B' },
  ])
  ok('㊽b 界面：两条都失败时各读各的记录（不互相顶替）',
    both('caa-minimax', mm)?.code === 'A' && both('ofm-minimax', mm)?.code === 'B',
    JSON.stringify({ caa: both('caa-minimax', mm)?.code, ofm: both('ofm-minimax', mm)?.code }))
  ok('㊽b 界面：模型名不同就不命中（键是「供应商 + 模型名」，两半缺一不可）',
    caaOnly('ofm-minimax', 'MiniMax-M3.1-Other') === null)
  ok('㊽b 界面：源码里留着那条守卫（带前缀的查询不回落到裸名索引）',
    clientText.includes("if (providerPrefixOf(prov) !== '') return null"))

  // ── ⑬b 并发上限的读数口径：写进去的数字必须立刻在同一格回显出来 ─────────────
  //
  // 用户报的三件事（打不进去、每敲一键就改一次配置、数字自己跳回去）里，最后一件是
  // 读键口径不一致造成的：Host 按「路由身份 + 归一化模型名」写（rowKeyOf），界面按
  // 「原文 provider/原文 model」读，于是同一个模型读出两套数字，新写的那个看不见。
  // 线上 model-concurrency.json 里就躺着这样的两对：
  //   my-open-router/deepseek/deepseek-v4.1-flash-1017 = 20（旧写法）
  //   my-open-router/deepseekdeepseekv41flash1017       = 5 （新写法）
  const liveConc = {
    groups: [{ id: 'gc', models: [
      { provider: 'my-open-router', model: 'deepseek/deepseek-v4.1-flash-1017', concurrencyExplicit: 5, concurrency: 5, inflight: 3 },
    ] }],
    modelConcurrency: {
      'my-open-router/deepseek/deepseek-v4.1-flash-1017': 20,
      'my-open-router/deepseekdeepseekv41flash1017': 5,
    },
  }
  ok('⑬b 界面：输入 5 之后回显 5（Host 算好的显式值优先，不会跳回旧写法的 20）',
    clientHelpers.explicitConcAt(liveConc, 'my-open-router', 'deepseek/deepseek-v4.1-flash-1017') === 5,
    String(clientHelpers.explicitConcAt(liveConc, 'my-open-router', 'deepseek/deepseek-v4.1-flash-1017')))
  ok('⑬b 界面：同一个模型的另一种写法读到同一个数（归一化后的键才对得上）',
    clientHelpers.explicitConcAt(liveConc, 'my-open-router', 'deepseekdeepseekv41flash1017') === 5,
    String(clientHelpers.explicitConcAt(liveConc, 'my-open-router', 'deepseekdeepseekv41flash1017')))
  // 旧 Host 上「扫得到但不生效」的那种旧写法：entry.concurrency 是 Host 自己算出的生效
  // 上限（5 = 默认值），而扫表扫出来 1。把它画进输入框，就重演了用户报的「输入 5、
  // 回头又跳回 20」——那个数根本不生效。以 Host 的生效值为准，判成「没配」。
  ok('⑬b 界面：旧 Host 上扫到的值与生效值对不上时，不把那个数画进输入框',
    clientHelpers.concStateOf(
      { provider: 'caa-modelscope', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', concurrency: 5, inflight: 0 },
      { modelConcurrency: { 'modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1017': 1 } },
    ).explicit === null,
    JSON.stringify(clientHelpers.concStateOf(
      { provider: 'caa-modelscope', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', concurrency: 5, inflight: 0 },
      { modelConcurrency: { 'modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1017': 1 } },
    )))
  ok('⑬b 界面：旧 Host 上扫到的值就是生效值时照常显示（不是一律隐藏）',
    clientHelpers.concStateOf(
      { provider: 'caa-modelscope', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', concurrency: 3, inflight: 0 },
      { modelConcurrency: { 'modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1017': 3 } },
    ).explicit === 3)

  ok('⑬b 界面：Host 明确回 null 时就是「没配」，不再去旧键里翻出一个数字',
    clientHelpers.concStateOf(
      { provider: 'my-open-router', model: 'deepseek/deepseek-v4.1-flash-1017', concurrencyExplicit: null, concurrency: null, inflight: 0 },
      liveConc,
    ).explicit === null)
  ok('⑬b 界面：同名两条路由各读各的上限（caa- 与 ofm- 不互相顶替）',
    clientHelpers.explicitConcAt(
      { groups: [{ id: 'g', models: [
        { provider: 'caa-minimax', model: mm, concurrencyExplicit: 8 },
        { provider: 'ofm-minimax', model: mm, concurrencyExplicit: 2 },
      ] }] },
      'ofm-minimax', mm,
    ) === 2)
  // 旧 Host（没有 concurrencyExplicit）：兜底扫描必须**先严格身份、再放宽**。线上那份表
  // 里同一模型常躺着「裸名写法」与「带前缀写法」两条，放宽那一趟按插入顺序取第一条，
  // 于是界面读到的是被淘汰的旧值——清除覆盖之后输入框又跳回数字就是这么来的。
  const legacyConc = {
    modelConcurrency: {
      ['minimax/' + mm]: 20, // 旧写法 / 裸名（先插入）
      ['caa-minimax/' + mm]: 5, // 当前写入口落下的键
    },
  }
  ok('⑬b 界面：旧 Host 上优先按严格渠道身份读（不被先插入的裸名旧写法顶掉）',
    clientHelpers.explicitConcAt(legacyConc, 'caa-minimax', mm) === 5,
    String(clientHelpers.explicitConcAt(legacyConc, 'caa-minimax', mm)))
  // 同一个渠道下同时躺着「原文写法」与「归一化写法」两条时，读**归一化**那条：
  // 写入口落的就是它，Host 算生效值用的也是它。线上 my-open-router 的 20 / 5 正是这种
  // 情形，谁真生效就以谁为准，否则输入框永远显示被淘汰的那个数。
  const dupConc = {
    modelConcurrency: {
      'my-open-router/deepseek/deepseek-v4.1-flash-1017': 20, // 旧界面写的原文键（先插入）
      'my-open-router/deepseekdeepseekv41flash1017': 5, // 现写入口的归一化键
    },
  }
  ok('⑬b 界面：同一渠道下优先读归一化写法那条键（真生效的那个数）',
    clientHelpers.explicitConcAt(dupConc, 'my-open-router', 'deepseek/deepseek-v4.1-flash-1017') === 5,
    String(clientHelpers.explicitConcAt(dupConc, 'my-open-router', 'deepseek/deepseek-v4.1-flash-1017')))
  // 模型页签没有现成的分组条目，它得先按「哪个条目说的是这个模型」找现场，再走同一把
  // 尺子。线上就有这种分歧：caa-modelscope 的生效上限是 5（跟随默认），表里却躺着旧写法
  // 的 1；模型页签若自己查表就会显示 1，而看板显示空——用户眼里就是「输入框里有异常数字」。
  const tabStatus = {
    groups: [{
      id: 'gm',
      models: [{ provider: 'caa-modelscope', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', concurrencyExplicit: null, concurrency: 5, inflight: 0 }],
    }],
    modelConcurrency: { 'modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1017': 1 },
  }
  const tabModel = 'deepseek-ai/DeepSeek-V4.1-Flash-1017'
  ok('⑬b 界面：模型页签与看板读同一个数（扫到但没生效的旧写法不画进输入框）',
    clientHelpers.concStateOf(
      clientHelpers.concEntryOf(tabStatus, 'caa-modelscope', tabModel) ?? { provider: 'caa-modelscope', model: tabModel },
      tabStatus,
    ).explicit === null)
  ok('⑬b 界面：模型页签按裸名写的目录项也能找到对应条目（裸名别名只认同一个裸渠道名）',
    clientHelpers.concEntryOf(tabStatus, 'modelscope', tabModel)?.provider === 'caa-modelscope')
  ok('⑬b 界面：别的渠道的同名模型不会命中这一条（严格身份优先）',
    clientHelpers.concEntryOf(tabStatus, 'ofm-modelscope', tabModel) === null)
  ok('⑬b 界面：切过来之后，只剩旧写法时仍然读得到（不做一刀切）',
    clientHelpers.explicitConcAt(
      { modelConcurrency: { 'my-open-router/deepseek/deepseek-v4.1-flash-1017': 20 } },
      'my-open-router', 'deepseek/deepseek-v4.1-flash-1017',
    ) === 20)
  ok('⑬b 界面：旧 Host 上只有裸名写法可读时才放宽匹配（不是一片空白）',
    clientHelpers.explicitConcAt(legacyConc, 'ofm-minimax', mm) === 20,
    String(clientHelpers.explicitConcAt(legacyConc, 'ofm-minimax', mm)))

  ok('⑬b 界面：分组条目写裸名时仍读到带前缀那条的上限（Host 那边同一把钥匙）',
    clientHelpers.explicitConcAt(
      { groups: [{ id: 'g', models: [{ provider: 'ofm-qoder', model: 'qfmodel', concurrencyExplicit: 7 }] }] },
      'qoder', 'QFModel',
    ) === 7)
  ok('⑬b 界面：同名两条路由上限不同时，裸名查询不猜（宁可显示跟随默认）',
    clientHelpers.explicitConcAt(
      { groups: [{ id: 'g', models: [
        { provider: 'caa-minimax', model: mm, concurrencyExplicit: 8 },
        { provider: 'ofm-minimax', model: mm, concurrencyExplicit: 2 },
      ] }] },
      'minimax', mm,
    ) === null)
  ok('⑬b 界面：2.5 不当成 2 —— 非法值不提交（旧版 Math.floor 会静默取整）',
    clientHelpers.validConc('2.5') === null && clientHelpers.validConc('25') === 25)
  ok('⑬b 界面：空 / 0 表示「跟随默认」，1..999 之外一律拒绝',
    clientHelpers.validConc('') === null && clientHelpers.validConc('0') === null
    && clientHelpers.validConc('1') === 1 && clientHelpers.validConc('999') === 999
    && clientHelpers.validConc('1000') === null && clientHelpers.validConc('-3') === null)
  ok('⑬b 界面：输入框只收数字（粘贴 1a2b 得到 12，负号与小数点都不进草稿）',
    clientHelpers.concDigits('1a2b') === '12' && clientHelpers.concDigits('-5') === '5'
    && clientHelpers.concDigits('2.5') === '25')
  ok('⑬b 界面：源码里没有「每敲一键就提交」的路径',
    clientText.includes('function concDraftSet(') && clientText.includes('function commitConcurrency(')
    && !clientText.includes('onChange: function (ev) { commitConcurrency(')
    && !clientText.includes('onChange: function (ev) { commitGroupConcurrency('))
  ok('⑬b 界面：并发输入框是 type=text + inputMode=numeric（不是带箭头的 number 框）',
    (clientText.split("inputMode: 'numeric'").length - 1) >= 4)
}

// ── ⑬e 并发上限的写入口：同一个模型的历史写法必须一起清掉 ─────────────────────
//
// 旧版按「原文模型名」落键、新版按「归一化模型名」落键，线上那份表里同一个模型因此
// 躺着两条（my-open-router 的 20 与 5）。只写新的那条不够：读端 routeKeyOf 最后一层
// 会逐键归一化比对，于是「清除覆盖」删掉新键后，旧键立刻又被读回来——用户点了「跟随
// 默认」，输入框跳回旧数字。这里连同「裸名别名」一起验：它是同名两条路由共读的那一份，
// 清除时必须真删，否则「跟随默认」当场被别名读回。
{
  const concPath = join(dir, 'model-concurrency.json')
  const concBefore = existsSync(concPath) ? JSON.parse(readFileSync(concPath, 'utf8')) : {}
  await api('POST', '/groups', { id: 'gprune', name: 'GPrune', models: [
    { provider: 'caa-pp', model: 'prune-m', priority: 1 },
    { provider: 'ofm-pp', model: 'prune-m', priority: 2 },
  ] })
  writeFileSync(concPath, JSON.stringify({
    ...concBefore,
    'caa-pp/prune-m': 3, // 旧写法：原文模型名
    'caa-pp/prunem': 3, // 新写法：归一化模型名
    'pp/prunem': 9, // 用户手写的裸名别名（同名两条路由共读）
  }), 'utf8')
  let pruneHandler = null
  {
    const c = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
    c.get = baseGet
    c.on = ctx.on
    c.inject = (_n, cb) => cb({
      webServer: { register(spec) { pruneHandler = spec.handler; return () => {} } },
      effect() {}, interval() { return () => {} },
    })
    applyTwice(c, { dataDir: dir })
  }
  const pruneCall = async (body) => {
    const req = new EventEmitter()
    req.method = 'POST'
    req.url = '/api/model-failover/model-concurrency'
    const res = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
    pruneHandler(req, res)
    req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
    return { status: res.statusCode, body: JSON.parse((await waitBody(res)) || 'null') }
  }
  const concNow = () => JSON.parse(readFileSync(concPath, 'utf8'))
  await pruneCall({ provider: 'caa-pp', model: 'prune-m', concurrency: 5 })
  const afterSet = concNow()
  ok('⑬e 写入时清掉同一路由上旧写法的键（否则清除后会被它读回来）',
    afterSet['caa-pp/prunem'] === 5 && afterSet['caa-pp/prune-m'] === undefined,
    JSON.stringify(afterSet))
  ok('⑬e 写入**不**动裸名别名（那是另一条同名路由也在读的共同别名）',
    afterSet['pp/prunem'] === 9, JSON.stringify(afterSet))
  const cleared = await pruneCall({ provider: 'caa-pp', model: 'prune-m', concurrency: null })
  const afterClear = concNow()
  ok('⑬e 清除覆盖后表里真的没有这个模型的任何写法（含裸名别名）',
    cleared.body?.ok === true && afterClear['caa-pp/prunem'] === undefined
    && afterClear['caa-pp/prune-m'] === undefined && afterClear['pp/prunem'] === undefined,
    JSON.stringify({ status: cleared.status, body: cleared.body, file: afterClear }))
  ok('⑬e 清除后的回执写的是「没配」（concurrency 为 null），不是旧数字',
    cleared.body?.concurrency === null, JSON.stringify(cleared.body))
  writeFileSync(concPath, JSON.stringify(concBefore), 'utf8')
  await api('DELETE', '/groups/gprune')
}

// ── ⑬f 读端：同一个模型的「另一种写法」怎么算，以及哪些旧键**不**该复活 ────────
//
// 线上这份表里同一个模型常躺着两条键：旧版按原文模型名落的（`ofm-loomy/deepseek-v4.1-flash-1017`）
// 与新版按归一化模型名落的（`ofm-loomy/deepseekv41flash1017`）。读端必须与写端同一把钥匙，
// 否则「输入 5、回头跳回 20」（用户 m00188 的原话）。
//
// 但「同一把钥匙」不等于「无限制地认旧写法」。试过把逐键归一化比对那一层放开给带前缀的
// 调用方，真实数据模拟下来是三条早已失效的旧键当场复活成真上限（caa-modelscope 从跟随默认
// 5 变成 1、ofm-loomy 变 3、caa-qodercn 变 1）——升级时悄悄改用户配置，比读不到更糟。
// 所以这里钉住的是**最终语义**：带前缀的查询只认路由身份 + 归一化模型名，旧写法由写入口
// 的 prune 在一次编辑后清掉；裸渠道名的查询仍然认得自己的旧写法（那是用户当年真配过的）。
{
  const concPath = join(dir, 'model-concurrency.json')
  const concBefore = existsSync(concPath) ? JSON.parse(readFileSync(concPath, 'utf8')) : {}
  const scanStatusOf = async () => {
    const req = new EventEmitter()
    req.method = 'GET'
    req.url = '/api/model-failover/status'
    const res = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
    scanHandler(req, res)
    req.emit('end')
    return JSON.parse((await waitBody(res)) || 'null')
  }
  const scanRowsOf = async () => {
    const req = new EventEmitter()
    req.method = 'GET'
    req.url = '/api/model-failover/metrics'
    const res = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
    scanHandler(req, res)
    req.emit('end')
    return JSON.parse((await waitBody(res)) || 'null')
  }
  let scanHandler = null
  // 表在挂载时读进内存：换一份表就得重挂，否则验的是上一份。
  const remount = () => {
    const c = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
    c.get = baseGet
    c.on = ctx.on
    c.inject = (_n, cb) => cb({
      webServer: { register(spec) { scanHandler = spec.handler; return () => {} } },
      effect() {}, interval() { return () => {} },
    })
    applyTwice(c, { dataDir: dir })
  }

  await api('POST', '/groups', { id: 'gscan', name: 'GScan', models: [
    { provider: 'ofm-loomy', model: 'deepseek-v4.1-flash-1017', priority: 1 },
    { provider: 'ct-loomy', model: 'deepseek-v4.1-flash-1017', priority: 2 },
    { provider: 'loomy', model: 'deepseek-v4.1-flash-1017', priority: 3 },
  ] })
  writeFileSync(concPath, JSON.stringify({
    ...concBefore,
    'ofm-loomy/deepseek-v4.1-flash-1017': 3, // 旧写法：原文模型名
  }), 'utf8')
  remount()
  const oldStatus = await scanStatusOf()
  const oldList = (oldStatus?.groups ?? []).flatMap(g => (g.models ?? []))
  const oldTarget = oldList.find(m => m.provider === 'ofm-loomy' && m.model === 'deepseek-v4.1-flash-1017')
  const oldOther = oldList.find(m => m.provider === 'ct-loomy' && m.model === 'deepseek-v4.1-flash-1017')
  ok('⑬f 带前缀的查询不再认「原文模型名」的旧键（不用升级时的隐形改配置换一个好看的读数）',
    oldTarget !== undefined && oldTarget.concurrencyExplicit === null
    && oldTarget.concurrency === null,
    JSON.stringify({ entry: oldTarget && { c: oldTarget.concurrency, ce: oldTarget.concurrencyExplicit } }))
  ok('⑬f 同名另一条路由也不会去读它（严格路由身份，不跨渠道串值）',
    oldOther !== undefined && oldOther.concurrencyExplicit === null,
    JSON.stringify({ entry: oldOther && { c: oldOther.concurrency, ce: oldOther.concurrencyExplicit } }))
  const oldRows = (await scanRowsOf())?.rows ?? []
  const oldRow = oldRows.find(r => r.provider === 'ofm-loomy' && r.model === 'deepseek-v4.1-flash-1017')
  ok('⑬f 看板同一行也走同一把钥匙（输入框回显与生效值同源，不会各说各话）',
    oldRow !== undefined && oldRow.concurrencyExplicit === null
    && oldRow.concurrency === null,
    JSON.stringify({ row: oldRow && { c: oldRow.concurrency, ce: oldRow.concurrencyExplicit } }))

  // 归一化写法的键（新 Host 的写入口就落这种）必须读到——这是「输入 5 就回显 5」那一半。
  writeFileSync(concPath, JSON.stringify({
    ...concBefore,
    'ofm-loomy/deepseekv41flash1017': 6,
  }), 'utf8')
  remount()
  const normTarget = ((await scanStatusOf())?.groups ?? []).flatMap(g => (g.models ?? []))
    .find(m => m.provider === 'ofm-loomy' && m.model === 'deepseek-v4.1-flash-1017')
  ok('⑬f 归一化模型名的键读到（写端落哪把钥匙，读端就认哪把）',
    normTarget?.concurrencyExplicit === 6 && normTarget?.concurrency === 6,
    JSON.stringify({ entry: normTarget && { c: normTarget.concurrency, ce: normTarget.concurrencyExplicit } }))

  // 裸渠道名 + 原文模型名（用户当年按配置里那个裸渠道名配的）仍然生效。这条不能丢：
  // 线上裸名分组（my-open-router、dsh-opencode-go…）全是这种写法，一律不认等于把用户
  // 配过的上限全清成默认。
  writeFileSync(concPath, JSON.stringify({
    ...concBefore,
    'loomy/deepseek-v4.1-flash-1017': 4,
  }), 'utf8')
  remount()
  const bareList = ((await scanStatusOf())?.groups ?? []).flatMap(g => (g.models ?? []))
  const bareTarget = bareList.find(m => m.provider === 'loomy' && m.model === 'deepseek-v4.1-flash-1017')
  const prefixedSame = bareList.find(m => m.provider === 'ofm-loomy' && m.model === 'deepseek-v4.1-flash-1017')
  ok('⑬f 裸渠道名 + 原文模型名的旧键对**裸名**的那条路由仍然生效（用户当年就是这么配的）',
    bareTarget?.concurrencyExplicit === 4 && bareTarget?.concurrency === 4,
    JSON.stringify({ entry: bareTarget && { c: bareTarget.concurrency, ce: bareTarget.concurrencyExplicit } }))
  ok('⑬f 而带前缀的那条不去借用它（loomy 与 ofm-loomy 是两条路由，不互相顶替）',
    prefixedSame?.concurrencyExplicit === null,
    JSON.stringify({ entry: prefixedSame && { c: prefixedSame.concurrency, ce: prefixedSame.concurrencyExplicit } }))

  // 跨渠道撞名：deepseek-account 与 caa-minimax 的模型名归一化后可能一样
  // （DeepSeek-Flash ↔ deepseek-flash），但它们是两个渠道、两批账号。裸名别名的放宽
  // 只该在**同一个裸渠道名**之间生效，否则别人设的上限会悄悄套到这条路由头上。
  await api('POST', '/groups', { id: 'gcross', name: 'GCross', models: [
    { provider: 'caa-minimax', model: 'DeepSeek-Flash', priority: 1 },
    { provider: 'deepseek-account', model: 'deepseek-flash', priority: 2 },
  ] })
  writeFileSync(concPath, JSON.stringify({
    ...concBefore,
    'deepseek-account/deepseek-flash': 50,
  }), 'utf8')
  remount()
  const crossList = ((await scanStatusOf())?.groups ?? []).flatMap(g => (g.models ?? []))
  const crossMinimax = crossList.find(m => m.provider === 'caa-minimax' && m.model === 'DeepSeek-Flash')
  const crossAccount = crossList.find(m => m.provider === 'deepseek-account' && m.model === 'deepseek-flash')
  ok('⑬f 别的渠道的同名模型不会把上限借过来（裸名别名只认同一个裸渠道名）',
    crossMinimax?.concurrencyExplicit === null && crossAccount?.concurrencyExplicit === 50,
    JSON.stringify({ minimax: crossMinimax?.concurrencyExplicit, account: crossAccount?.concurrencyExplicit }))
  writeFileSync(concPath, JSON.stringify(concBefore), 'utf8')
  await api('DELETE', '/groups/gcross')
  await api('DELETE', '/groups/gscan')
}

// ── ㊾ 临时失败：渠道插件说「账号均在限流中，将于 X 解禁」时按临时失败处理 ──────────
//
// 真实报文（dsh-providers-hub 的 throwIfAllAccountsRateLimited，code 是 QUOTA_EXCEEDED、
// 没有 429 状态码）：
//   MiniMax Code (中国版)：模型 MiniMax-M3.1-Flash 的可用账号均在限流中，
//   最近一个将于 2026/12/1 16:31:27 解禁。可改用其它 provider / 模型，或等待解禁后再试。
// 旧版只看错误码与状态码 → 判成额度耗尽 → 写成当日失败，模型被停用到日界（用户看到的
// 就是「临时错误被当成永久失败」）。报文里那个绝对时刻才是真正的恢复依据。
{
  await api('POST', '/failed/reset', {})
  const tmpAgent = makeAgent('tmp-1', {}, 'mm1')
  agents.push(tmpAgent)
  await api('POST', '/session-group', { sessionId: 'tmp-1', groupId: 'g2', mode: 'route' })
  useModel('tmp-1', 'm2')
  // 解禁时刻用「此刻 + 90 分钟」的北京时间：固定字符串会随机器时钟过期，那时插件把
  // 已经过去的时刻夹到「现在 + 1s」是对的，用例就会变成验一件别的事。
  const unlockAt = Math.floor((Date.now() + 90 * 60_000) / 1000) * 1000
  const bj = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(unlockAt)).reduce((bag, p) => {
    if (p.type !== 'literal') bag[p.type] = p.value
    return bag
  }, {})
  const unlockText = 'MiniMax Code (中国版)：模型 MiniMax-M3.1-Flash 的可用账号均在限流中，'
    + `最近一个将于 ${bj.year}/${Number(bj.month)}/${Number(bj.day)} ${bj.hour}:${bj.minute}:${bj.second} 解禁。`
    + '可改用其它 provider / 模型，或等待解禁后再试（无需重新登录）。'
  tmpAgent.status = 'running'
  await errHandler(
    { agent: tmpAgent, turn: 210, provider: 'p', failure: { code: 'QUOTA_EXCEEDED', message: unlockText } },
    () => Promise.resolve(undefined),
  )
  tmpAgent.status = 'idle'
  const tmpStatus = (await api('GET', '/status')).body
  const tmpEntry = (tmpStatus.temporaryFailures || []).find(e => e.provider === 'p' && e.model === 'm2')
  // 「将于 … 解禁」里的时刻按**北京时间**解释，与机器时区无关。
  const wantUnlock = unlockAt
  ok('㊾ 「账号均在限流中…将于 X 解禁」记成临时失败，不写当日失败',
    !tmpStatus.failed.some(f => f.provider === 'p' && f.model === 'm2') && !!tmpEntry,
    JSON.stringify({ failed: tmpStatus.failed.filter(f => f.model === 'm2'), temp: tmpStatus.temporaryFailures }))
  ok('㊾ 到期时刻取自报文里的解禁时刻（按北京时间解释）',
    !!tmpEntry && Math.abs(tmpEntry.until - wantUnlock) < 1500,
    tmpEntry && `until=${new Date(tmpEntry.until).toISOString()} want=${new Date(wantUnlock).toISOString()}`)
  ok('㊾ 临时失败期间换到组内其它模型（等解禁，不是停用到日界）',
    (await runPreStep('tmp-1')) === 'm1')
  await api('POST', '/failed/reset', {})
}

// ── ㊾ 账号池「全部限流」的两种报文都不写当日失败 ──────────────────────────────
//
// 渠道插件把每个账号都判成限流时抛的是 QUOTA_EXCEEDED、状态码没有 429，文案有两种：
// 带解禁时刻的（dsh-providers-hub 的 throwIfAllAccountsRateLimited）与只说「都受限」的
// （modelscope 的「所有账号对该模型均受限（…(rate_limit)）」）。两种都是等一会儿就好，
// 落到当日失败等于凭一条限流报文把模型停用到日界。
{
  await api('POST', '/failed/reset', {})
  const poolAgent = makeAgent('pool-1', {}, 'm1')
  agents.push(poolAgent)
  await api('POST', '/session-group', { sessionId: 'pool-1', groupId: 'g2', mode: 'route' })
  useModel('pool-1', 'm2')
  poolAgent.status = 'running'
  await errHandler(
    { agent: poolAgent, turn: 220, provider: 'p',
      failure: { code: 'QUOTA_EXCEEDED', message: 'modelscope: 所有账号对该模型均受限（modelscope-c0b0393c(rate_limit)）' } },
    () => Promise.resolve(undefined),
  )
  poolAgent.status = 'idle'
  const poolStatus = (await api('GET', '/status')).body
  const poolEntry = (poolStatus.temporaryFailures || []).find(e => e.provider === 'p' && e.model === 'm2')
  ok('㊾ 只说「所有账号均受限」、不带解禁时刻，也记成临时失败而不是当日失败',
    !poolStatus.failed.some(f => f.provider === 'p' && f.model === 'm2') && !!poolEntry,
    JSON.stringify({ failed: poolStatus.failed.filter(f => f.model === 'm2'), temp: poolStatus.temporaryFailures }))
  ok('㊾ 没有解禁时刻时用普通限流的保守退避（不套 24 小时上限）',
    !!poolEntry && poolEntry.until - poolEntry.at <= 60 * 60_000 + 5_000,
    poolEntry && `wait=${Math.round((poolEntry.until - poolEntry.at) / 1000)}s`)
  ok('㊾ 临时失败期间照样换到组内其它模型',
    (await runPreStep('pool-1')) === 'm1')
  await api('POST', '/failed/reset', {})
}

// ── ㊾ 升级迁移：历史当日失败里「其实是限流」的那几条当场改判 ──────────────────
//
// 判据修好之后新失败不会再记错，但**已经落盘**的当日失败仍会挡住模型一整天。升级当场
// 就该把它们转成临时失败并写回 failed.json；真额度耗尽（余额不足）与请求被拒原样保留。
{
  const bjDay = (shiftMs) => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(Date.now() - shiftMs))
  // 日界线是北京时间 8:00：当天的键 = 把时刻往回拨 8 小时后取日期。
  const today = bjDay(8 * 60 * 60_000)
  const failedPath = join(dir, 'failed.json')
  writeFileSync(failedPath, JSON.stringify([
    { key: 'p/mig-tmp', day: today, count: 3, provider: 'p', model: 'mig-tmp',
      code: 'QUOTA_EXCEEDED',
      reason: 'Qoder (中国版)：模型 dfmodel 的可用账号均在限流中，最近一个将于 2099/1/1 00:00:00 解禁。'
        + '可改用其它 provider / 模型，或等待解禁后再试（无需重新登录）。', at: Date.now() - 60_000 },
    { key: 'p/mig-pool', day: today, count: 1, provider: 'p', model: 'mig-pool',
      code: 'QUOTA_EXCEEDED', reason: 'modelscope: 所有账号对该模型均受限（x(rate_limit)）', at: Date.now() - 30_000 },
    { key: 'p/mig-real', day: today, count: 2, provider: 'p', model: 'mig-real',
      code: 'QUOTA_EXCEEDED', reason: 'minimax: HTTP 402 — insufficient_balance_error', at: Date.now() - 10_000 },
  ]), 'utf8')
  await api('POST', '/groups', { id: 'gmig2', name: 'GMIG2', models: [
    { provider: 'p', model: 'mig-tmp', priority: 1 },
    { provider: 'p', model: 'mig-pool', priority: 2 },
    { provider: 'p', model: 'mig-real', priority: 3 },
  ] })
  // 重新挂一次插件＝升级后首次启动：迁移就发生在这一步。
  const remount = () => {
    const c = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx)
    let handler = null
    c.get = baseGet
    c.on = ctx.on
    c.inject = (_n, cb) => cb({
      webServer: { register(spec) { handler = spec.handler; return () => {} } },
      effect() {}, interval() { return () => {} },
    })
    applyTwice(c, { dataDir: dir })
    return handler
  }
  const readStatusWith = async (handler) => {
    const res = { statusCode: 0, body: '', setHeader() {}, end(s) { this.body = s } }
    const req = new EventEmitter()
    req.method = 'GET'; req.url = '/api/model-failover/status'
    handler(req, res)
    req.emit('end')
    return JSON.parse((await waitBody(res)) || '{}')
  }
  const migHandler = remount()
  const afterMig = await readStatusWith(migHandler)
  const tempKeys = (afterMig.temporaryFailures || []).map(e => e.model)
  const failedKeys = (afterMig.failed || []).map(f => f.model)
  ok('㊾ 历史限流类当日失败在启动时改判为临时失败（两种话术都认）',
    tempKeys.includes('mig-tmp') && tempKeys.includes('mig-pool') && !failedKeys.includes('mig-tmp') && !failedKeys.includes('mig-pool'),
    JSON.stringify({ temp: tempKeys, failed: failedKeys }))
  ok('㊾ 真额度耗尽（余额不足）不被迁移，仍留在当日失败里',
    failedKeys.includes('mig-real') && !tempKeys.includes('mig-real'),
    JSON.stringify({ temp: tempKeys, failed: failedKeys }))
  ok('㊾ 迁移结果写回 failed.json（下次启动没有可迁的，幂等）', (() => {
    const saved = JSON.parse(readFileSync(failedPath, 'utf8'))
    return saved.length === 1 && saved[0].model === 'mig-real'
  })(), JSON.stringify(JSON.parse(readFileSync(failedPath, 'utf8')).map(f => f.model)))
  // 迁移过的条目已经从 failed.json 里删掉，再启动一次没有可迁的——临时失败表是内存态，
  // 重启后本来就从空开始；这里要钉的是「不会重复迁移、也不会把删掉的条目又读回来」。
  const again = await readStatusWith(remount())
  ok('㊾ 再启动一次没有可迁的（迁移幂等，不会重复累加）',
    (again.temporaryFailures || []).length === 0
    && (again.failed || []).map(f => f.model).join() === 'mig-real',
    JSON.stringify({ temp: (again.temporaryFailures || []).map(e => e.model), failed: (again.failed || []).map(f => f.model) }))
  await api('DELETE', '/groups/gmig2')
  await api('POST', '/failed/reset', {})
  writeFileSync(failedPath, '[]', 'utf8')
}

// ── Ⓐ 并发已满的模型不参与路由：换就直接换到占得到槽位的那个 ──────────────
//
// 用户报的现场：「并发满的模型还会被路由，然后报错再路由其他的」。根因有两层：
//   1. 挑选时读占用的键与闸门记账的键不是同一个——闸门按**注册表 id**（ofm-qoder）
//      记账，分组条目写的却是裸名（qoder），直接用 failKey(裸名) 读到的是一个永远为 0
//      的桶，满模型在挑选时看起来是空的；
//   2. 就算读对了，「整组都满」时也会把满的那个当兜底换过去，换过去立刻再报一次并发满。
// 这一段把两条都钉住：裸名条目背后的路由被占满时，失败路由与新一轮健康检查都必须
// 绕开它；一个空闲的都没有时才等槽位，而不是切到满模型上再报一次错。
{
  llmStub = { listProviders: () => [{ id: 'ofm-full' }] }  // 裸名 full → 实际路由 ofm-full
  await api('POST', '/groups', { id: 'gslot', name: 'GSLOT', models: [
    { provider: 'cur', model: 'm0', priority: 1 },    // 当前模型，由它失败来触发路由
    { provider: 'full', model: 'm1', priority: 2 },   // 裸名条目，实际路由是 ofm-full
    { provider: 'free', model: 'm2', priority: 3 },   // 空闲
  ] })
  await api('POST', '/model-concurrency', { provider: 'full', model: 'm1', concurrency: 1 })
  await api('POST', '/model-concurrency', { provider: 'free', model: 'm2', concurrency: 1 })
  const rowOf = async (model) => (await api('GET', '/status')).body.groups
    .find(g => g.id === 'gslot')?.models?.find(m => m.model === model)
  const holdFull = Promise.withResolvers()
  const iterFull = await streamHandler({ provider: 'ofm-full', model: 'm1', messages: [] }, () => fakeStream(holdFull.promise))
  const drainFull = (async () => { for await (const _c of iterFull) { /* 占住 1/1 */ } })()
  await new Promise(r => setTimeout(r, 40))
  ok('Ⓐ 先把裸名条目背后的那条路由占满（1/1）', (await rowOf('m1'))?.inflight === 1,
    JSON.stringify(await rowOf('m1')))

  // (1) 失败路由：组内优先级更高的 m1 满着，必须直接换到空闲的 m2
  const a = makeAgent('slot-1', {}, 'm0')
  agents.push(a)
  await api('POST', '/session-group', { sessionId: 'slot-1', groupId: 'gslot', mode: 'route' })
  a.status = 'running'
  const startedAt = Date.now()
  await errHandler({ agent: a, turn: 1, provider: 'cur', failure: { code: 'TIMEOUT', message: '首字超时' } },
    () => Promise.resolve(undefined))
  const elapsedMs = Date.now() - startedAt
  a.status = 'idle'
  const log = await lastLogFor('slot-1')
  ok('Ⓐ 失败后直接换到占得到槽位的模型（不选并发已满的那个）',
    log?.outcome === 'switched' && switchOf('slot-1') === 'm2',
    JSON.stringify({ outcome: log?.outcome, model: switchOf('slot-1') }))
  ok('Ⓐ 没有在满模型上白报一次错、也没有白等', elapsedMs < 1000, `elapsedMs=${elapsedMs}`)
  for (const fn of handlers.getAll('agent/status')) fn({ agent: a, status: 'idle' })
  await Promise.resolve()

  // (2) 新一轮健康检查：当前模型此刻占不到槽位 → 开轮就直接换走，不等闸门判失败
  const b = makeAgent('slot-new', {}, 'm1')
  agents.push(b)
  await api('POST', '/session-group', { sessionId: 'slot-new', groupId: 'gslot', mode: 'route' })
  b.model.select({ provider: 'ofm-full', model: 'm1' })  // 让 current() 报出注册表 id（绑组时可能已挑过一次）
  b.status = 'running'
  for (const fn of handlers.getAll('agent/status')) fn({ agent: b, status: 'running' })
  await new Promise(r => setTimeout(r, 60))
  ok('Ⓐ 新一轮开始时当前模型并发已满 → 直接换到有空闲槽位的模型',
    switchOf('slot-new') === 'm2', `→ ${switchOf('slot-new')}`)
  b.status = 'idle'
  for (const fn of handlers.getAll('agent/status')) fn({ agent: b, status: 'idle' })
  await Promise.resolve()

  // (3) 一个空闲的都没有：等槽位，而不是切到满模型上再报一次错
  const holdFree = Promise.withResolvers()
  const iterFree = await streamHandler({ provider: 'free', model: 'm2', messages: [] }, () => fakeStream(holdFree.promise))
  const drainFree = (async () => { for await (const _c of iterFree) { /* 占住 1/1 */ } })()
  await new Promise(r => setTimeout(r, 40))
  const c = makeAgent('slot-wait', {}, 'm0')
  agents.push(c)
  await api('POST', '/session-group', { sessionId: 'slot-wait', groupId: 'gslot', mode: 'route' })
  c.status = 'running'
  const waiting = errHandler({ agent: c, turn: 1, provider: 'cur', failure: { code: 'TIMEOUT', message: '首字超时' } },
    () => Promise.resolve(undefined))
  await new Promise(r => setTimeout(r, 80))
  const waitRows = (await api('GET', '/metrics')).body.rows
    .filter(r => (r.provider === 'ofm-full' || r.provider === 'full' || r.provider === 'free') && (r.model === 'm1' || r.model === 'm2'))
  const waitingRows = waitRows
  ok('Ⓐ 组内一个空闲的都没有时不切到满模型上，转成等槽位',
    waitingRows.reduce((sum, r) => sum + (r.queued ?? 0), 0) >= 1 && switchOf('slot-wait') === null,
    JSON.stringify({ rows: waitingRows.map(r => ({ p: r.provider, m: r.model, i: r.inflight, q: r.queued })), model: switchOf('slot-wait') }))
  holdFree.resolve()
  holdFull.resolve()
  await waiting
  await Promise.all([drainFull, drainFree])
  c.status = 'idle'
  ok('Ⓐ 等到槽位就切过去（不是判死、也不是切到满模型上）',
    (await lastLogFor('slot-wait'))?.outcome === 'switched' && switchOf('slot-wait') !== null,
    JSON.stringify({ outcome: (await lastLogFor('slot-wait'))?.outcome, model: switchOf('slot-wait') }))
  for (const fn of handlers.getAll('agent/status')) fn({ agent: c, status: 'idle' })
  await Promise.resolve()

  await api('POST', '/model-concurrency', { provider: 'full', model: 'm1', concurrency: null })
  await api('POST', '/model-concurrency', { provider: 'free', model: 'm2', concurrency: null })
  await api('POST', '/capacity/reset', {})
  await api('POST', '/failed/reset', {})
  await api('DELETE', '/groups/gslot')
  llmStub = undefined
}

// ── 选 同优先级模式与权重（同层内怎么选，跨层仍按 priority）──────────────────
// 模式只在同 priority 的层内生效；并发上限是按模型的全局配置，分组条目只回传生效值。

// (1) 建组：mode 与 weight 落库，并随 /status 回传
const wGroup = (await api('POST', '/groups', {
  name: 'zz-weight-mode',
  mode: 'roundrobin',
  models: [
    { provider: 'pw', model: 'a', priority: 1, weight: 3 },
    { provider: 'pw', model: 'b', priority: 1, weight: 1 },
    { provider: 'pw', model: 'c', priority: 1, weight: 1 },
    { provider: 'pw', model: 'd', priority: 2, weight: 5 },
  ],
})).body
const wId = wGroup.group.id
const wStatus = (await api('GET', '/status')).body.groups.find(g => g.id === wId)
ok('选 建组带 mode 与 weight 都能落库并回传',
  wStatus?.mode === 'roundrobin'
  && JSON.stringify(wStatus.models.map(m => m.weight)) === '[3,1,1,5]',
  JSON.stringify({ mode: wStatus?.mode, weights: wStatus?.models?.map(m => m.weight) }))
// 非法 weight（0 / 负数 / 小数）规整为 1；非法 mode 不落库（/status 回 null）
const badW = (await api('POST', '/groups', {
  name: 'zz-weight-bad', mode: 'nope',
  models: [
    { provider: 'pw', model: 'x', priority: 1, weight: 0 },
    { provider: 'pw', model: 'y', priority: 1, weight: -3 },
    { provider: 'pw', model: 'z', priority: 1, weight: 2.5 },
  ],
})).body
const badWStatus = (await api('GET', '/status')).body.groups.find(g => g.id === badW.group.id)
ok('选 非法 weight（0/负数/小数）全部规整为 1',
  JSON.stringify(badWStatus.models.map(m => m.weight)) === '[1,1,1]',
  JSON.stringify(badWStatus.models.map(m => m.weight)))
ok('选 非法 mode 不落库，/status 回传 null（运行时按顺序）',
  badWStatus.mode === null, JSON.stringify(badWStatus.mode))

// (2) 同层挑选：POST /session-group(route) 立即挑一个「现在占得到槽位」的候选，
//     走的正是 scanCandidates 这条首轮路由路径。
//     顺序模式：同层永远取登记序第一个
const seqGroup = (await api('POST', '/groups', {
  name: 'zz-seq-mode', mode: 'sequence',
  models: [
    { provider: 'pw', model: 's1', priority: 1 },
    { provider: 'pw', model: 's2', priority: 1 },
    { provider: 'pw', model: 's3', priority: 1 },
  ],
})).body.group
const seqPick = (sid) => api('POST', '/session-group', { sessionId: sid, groupId: seqGroup.id, mode: 'route' }).then(r => r.body.model?.model)
ok('选 顺序模式：同层每次取登记序第一个',
  (await seqPick('w-seq-1')) === 's1' && (await seqPick('w-seq-2')) === 's1'
  && (await seqPick('w-seq-3')) === 's1' && (await seqPick('w-seq-4')) === 's1')

//     轮询模式：游标按登记序前进，挑完推到下一位，取完回到开头
const rrGroup = (await api('POST', '/groups', {
  name: 'zz-rr-mode', mode: 'roundrobin',
  models: [
    { provider: 'pw', model: 'r1', priority: 1 },
    { provider: 'pw', model: 'r2', priority: 1 },
    { provider: 'pw', model: 'r3', priority: 1 },
  ],
})).body.group
const rrPick = (sid) => api('POST', '/session-group', { sessionId: sid, groupId: rrGroup.id, mode: 'route' }).then(r => r.body.model?.model)
const rrSeq = [await rrPick('w-rr-1'), await rrPick('w-rr-2'), await rrPick('w-rr-3'), await rrPick('w-rr-4')]
ok('选 轮询模式：同层按登记序轮转 r1→r2→r3→r1',
  JSON.stringify(rrSeq) === '["r1","r2","r3","r1"]', JSON.stringify(rrSeq))

//     加权模式：Math.random 决定份额。固定随机值逐点验证归属。
//     权重 a=3,b=1,c=1（合计 5）：random∈[0,.6)→a，[.6,.8)→b，[.8,1)→c
const realRandom = Math.random
const wtGroup = (await api('POST', '/groups', {
  name: 'zz-wt-mode', mode: 'weighted',
  models: [
    { provider: 'pw', model: 'a', priority: 1, weight: 3 },
    { provider: 'pw', model: 'b', priority: 1, weight: 1 },
    { provider: 'pw', model: 'c', priority: 1, weight: 1 },
  ],
})).body.group
const wtPick = (sid, r) => { Math.random = () => r; return api('POST', '/session-group', { sessionId: sid, groupId: wtGroup.id, mode: 'route' }).then(x => x.body.model?.model) }
const wtSeen = [await wtPick('w-wt-1', 0), await wtPick('w-wt-2', 0.59), await wtPick('w-wt-3', 0.6),
  await wtPick('w-wt-4', 0.79), await wtPick('w-wt-5', 0.8), await wtPick('w-wt-6', 0.99)]
Math.random = realRandom
ok('选 加权模式：随机值按权重份额归属（3:1:1）',
  JSON.stringify(wtSeen) === '["a","a","b","b","c","c"]', JSON.stringify(wtSeen))

// (3) 跨层仍然按 priority：模式不破坏层间次序
const tierGroup = (await api('POST', '/groups', {
  name: 'zz-tier-mode', mode: 'roundrobin',
  models: [
    { provider: 'pw', model: 't2', priority: 2 },
    { provider: 'pw', model: 't1', priority: 1 },
    { provider: 'pw', model: 't2b', priority: 2 },
  ],
})).body.group
const tierPick = (sid) => api('POST', '/session-group', { sessionId: sid, groupId: tierGroup.id, mode: 'route' }).then(r => r.body.model?.model)
ok('选 跨层仍按 priority：priority 更小的层先被选，模式不破坏层间次序',
  (await tierPick('w-tier-1')) === 't1' && (await tierPick('w-tier-2')) === 't1'
  && (await tierPick('w-tier-3')) === 't1' && (await tierPick('w-tier-4')) === 't1')

// (4) PUT /groups 保存权重与模式；并发上限不随分组条目走
const putResp = await api('PUT', '/groups', {
  id: wId,
  models: wStatus.models.map(m => (m.model === 'a' ? { ...m, weight: 7 } : m)),
  mode: 'weighted',
})
const putW = putResp.body.group
ok('选 PUT 保存权重与模式：回体即新值',
  putW.models.find(m => m.model === 'a').weight === 7 && putW.mode === 'weighted',
  JSON.stringify({ mode: putW.mode, w: putW.models.find(m => m.model === 'a').weight }))
// 分组条目不存并发：在条目上塞 concurrency 也会被 normalizeModels 丢掉
const concPut = (await api('PUT', '/groups', {
  id: wId,
  models: [
    { provider: 'pw', model: 'a', priority: 1, weight: 3, concurrency: 9 },
    { provider: 'pw', model: 'b', priority: 1, weight: 1 },
  ],
})).body.group
ok('选 分组条目不保存并发（并发是按模型的全局配置）',
  concPut.models.every(m => m.concurrency === undefined), JSON.stringify(concPut.models))
// 并发按模型设置后，分组条目的 concurrency 字段是生效值，不是条目字段
await api('POST', '/model-concurrency', { provider: 'pw', model: 'a', concurrency: 2 })
const wAfterConc = (await api('GET', '/status')).body.groups.find(g => g.id === wId)
ok('选 分组条目回传按模型配置的生效并发与权重',
  wAfterConc.models.find(m => m.model === 'a').concurrency === 2
  && wAfterConc.models.find(m => m.model === 'a').weight === 3,
  JSON.stringify({ concurrency: wAfterConc.models.find(m => m.model === 'a').concurrency, weight: wAfterConc.models.find(m => m.model === 'a').weight }))
await api('POST', '/model-concurrency', { provider: 'pw', model: 'a', concurrency: null })

// 页签上就地改选择模式：只发 mode，Host 的 PUT 不得因此清空模型清单
const modeOnly = (await api('PUT', '/groups', { id: wId, mode: 'roundrobin' })).body.group
ok('选 只改模式不清空模型清单（PUT 缺省 models 时不动条目）',
  modeOnly.mode === 'roundrobin' && modeOnly.models.length === 2
  && modeOnly.models.every(m => m.weight !== undefined),
  JSON.stringify({ mode: modeOnly.mode, models: modeOnly.models.map(m => m.model + ':' + m.weight) }))
// 再改回加权：模式与权重都还在（权重不随模式切换丢失）
const backToWeighted = (await api('PUT', '/groups', { id: wId, mode: 'weighted' })).body.group
ok('选 模式切走再切回，权重原样保留',
  backToWeighted.mode === 'weighted' && backToWeighted.models.find(m => m.model === 'a').weight === 3,
  JSON.stringify(backToWeighted.models.map(m => m.model + ':' + m.weight)))
// 界面接线：分组页眉是一个能直接改模式的下拉，而不是只读标签
ok('选 分组页眉可直接改选择模式（不必开编辑弹窗）',
  clientText.includes("'正在改「' + g.name + '」的选择模式…'")
  && clientText.includes("apiSend(API + '/groups', 'PUT', { id: g.id, mode: mode })")
  && clientText.includes("e('option', { key: 'roundrobin', value: 'roundrobin' }, '轮询')")
  && clientText.includes('style: S.groupModeSel')
  && !clientText.includes('S.pill, S.pillMode) }, modeLabel(g.mode)'))

// 收尾：清掉本段的临时分组
for (const id of [wId, badW.group.id, seqGroup.id, rrGroup.id, wtGroup.id, tierGroup.id]) {
  await api('DELETE', '/groups/' + encodeURIComponent(id))
}
ok('选 本段临时分组已清掉',
  (await api('GET', '/status')).body.groups.every(g => !['zz-weight-mode','zz-weight-bad','zz-seq-mode','zz-rr-mode','zz-wt-mode','zz-tier-mode'].includes(g.name)))

// ── 搜 弹窗左栏的提供商搜索 ────────────────────────────────────────────────
//
// 提供商多了以后，左栏那一列只能靠滚动去找。这里给左栏（桌面）与胶囊条（手机）
// 各加一个搜索框：按显示名或 provider id 匹配。三个纯函数原样取出来求值，钉住
// 「匹配名 / 匹配 id / 不命中」「搜索到空名单时当前选中项怎么算」这几件事。
{
  function extractFn(text, name) {
    const at = text.indexOf('function ' + name + '(')
    if (at < 0) throw new Error('client.js 里找不到 ' + name)
    let depth = 0
    let i = text.indexOf('{', at)
    for (; i < text.length; i++) {
      if (text[i] === '{') depth++
      else if (text[i] === '}' && --depth === 0) return text.slice(at, i + 1)
    }
    throw new Error('client.js 里 ' + name + ' 的大括号不配对')
  }
  const clientSearch = new Function([
    'var providerQuery = ""',
    'var provider = null',
    'function providerName(group) {',
    '  return group.id === "deepseek-account" ? "DeepSeek 账号" : (group.name || group.id)',
    '}',
    extractFn(clientText, 'providerMatches'),
    extractFn(clientText, 'activeProviderId'),
    'return { providerMatches: providerMatches, activeProviderId: activeProviderId }',
  ].join('\n'))()

  const deepseek = { id: 'deepseek-account', name: 'DeepSeek 账号' }
  const qoder = { id: 'ofm-qoder', name: 'Qoder' }
  ok('搜 界面：提供商搜索按显示名命中（显示的是「DeepSeek 账号」这类友好名）',
    clientSearch.providerMatches(deepseek, 'deepseek 账')
    && clientSearch.providerMatches(deepseek, 'deepseek')
    && !clientSearch.providerMatches(qoder, 'deepseek'))
  ok('搜 界面：提供商搜索按 provider id 命中（用户心里记的常是 id 而不是显示名）',
    clientSearch.providerMatches(qoder, 'ofm-qoder')
    && clientSearch.providerMatches(qoder, 'qoder')
    && !clientSearch.providerMatches(deepseek, 'qoder'))
  ok('搜 界面：搜索词为空时不过滤（所有提供商都在）',
    clientSearch.providerMatches(qoder, ''))
  ok('搜 界面：选中的提供商被筛掉时，当前显示项落到第一个命中的',
    clientSearch.activeProviderId([qoder]) === 'ofm-qoder'
    && clientSearch.activeProviderId([]) === undefined)
  // 接线：左栏与全屏胶囊条都要有那个输入框，且共用同一个状态
  ok('搜 界面：左栏（桌面）与胶囊条（手机）各有一个提供商搜索框，共用一份状态',
    clientText.includes("placeholder: '搜索提供商…'")
    && clientText.includes('providerSearchBox(S.leftSearch)')
    && clientText.includes('providerSearchBox(S.fsProviderSearch)')
    && clientText.includes("var pqPair = React.useState(''); var providerQuery = pqPair[0]")
    // 左栏那份清单走的是过滤后的名单，不是原名单
    && clientText.includes("e('div', { style: S.leftList },")
    && clientText.includes('providerList.map(function (g) {')
    && clientText.includes("e('div', { style: S.chips }, providerList.map(function (g) {")
    // 打开/关闭浮层时两个搜索框一起清空（三条打开/关闭路径各清一次）
    && clientText.includes('function openDashboard() {\n        setOpen(true)\n        setQuery(\'\')\n        setProviderQuery(\'\')')
    && clientText.includes('function closeOverlay() {\n        setOpen(false)\n        setQuery(\'\')\n        setProviderQuery(\'\')')
    && clientText.includes('function openModelPicker() {\n        setOpen(true)\n        setQuery(\'\')\n        setProviderQuery(\'\')'))
}

// ── egress 账本不变量故障（egress_invariant_fault）─────────────────────────
//
// bili 的 500：账本里的一行在这一轮出站视图里整个元素不见了，且不属于它允许的六种
// 消失原因。它拒的是这一份**会话视图**而不是模型——模型、账号、上游都没坏。所以处置
// 只有一件：换模型。绝不把它标成错误模型（不写当日失败、不记临时失败），也不让内层
// 按原样重试（同一份字节只会再撞同一本账本）。
{
  const eigGroup = async (models) => (await api('POST', '/groups', {
    name: 'zz-egress-invariant-' + Math.random().toString(36).slice(2, 8),
    models,
  })).body.group.id
  const eigStatus = async () => (await api('GET', '/status')).body
  const addEigAgent = (id, model) => {
    const a = makeAgent(id, {}, model)
    agents.push(a)
    // 真实时序：request-error 运行在失败步骤收尾阶段，驱动器仍在跑（status=running）。
    a.status = 'running'
    return a
  }

  // ---- (一) 机器码被改写成 SERVER，只有报文里的 type 能认出 ----
  const eigG = await eigGroup([
    { provider: 'p', model: 'ei-a', priority: 1 },
    { provider: 'p', model: 'ei-b', priority: 2 },
  ])
  const eigAgent = addEigAgent('egress-inv-1', 'ei-a')
  await api('POST', '/session-group', { sessionId: 'egress-inv-1', groupId: eigG, mode: 'route' })
  let eigInnerCalled = false
  const eigAction = await errHandler(
    {
      agent: eigAgent, turn: 201, step: 1, provider: 'p',
      failure: {
        code: 'SERVER',
        message: '500: {"message":"ledger row rid 6 (msgid e002d60f-8eef-4106-a85b-074d5573a3a6) disappeared from the view with its whole element — not covered by a fold, not a reanchor, not a fork/branch, not flanked by a fold carrier, not a hidden compress exchange, not a kernel summary carrier (the client deleted history it was told to keep)","type":"egress_invariant_fault"}',
      },
    },
    () => { eigInnerCalled = true; return Promise.resolve({ kind: 'retry' }) },
  )
  ok('egress 不变量故障：只换模型（切到组内下一个）',
    switchOf('egress-inv-1') === 'ei-b', `→ ${switchOf('egress-inv-1')}`)
  ok('egress 不变量故障：不写当日失败（模型没坏，不该被标成错误模型）',
    !(await eigStatus()).failed.some(f => f.model === 'ei-a'))
  ok('egress 不变量故障：不记临时失败（只换模型，不打任何冷却）',
    !(await eigStatus()).temporaryFailures.some(t => t.model === 'ei-a'))
  ok('egress 不变量故障：不让内层按原样重试（同一份字节只会再撞同一本账本）',
    eigInnerCalled === false && eigAction === undefined,
    `innerCalled=${eigInnerCalled} action=${JSON.stringify(eigAction)}`)
  ok('egress 不变量故障：处置记进 failureLog（switched）',
    (await eigStatus()).failureLog.some(f => f.model === 'ei-a' && f.outcome === 'switched'))

  // ---- (二) 机器码直接给 EGRESS_INVARIANT_FAULT 也认 ----
  const eig2G = await eigGroup([
    { provider: 'p', model: 'ej-a', priority: 1 },
    { provider: 'p', model: 'ej-b', priority: 2 },
  ])
  const eig2Agent = addEigAgent('egress-inv-2', 'ej-a')
  await api('POST', '/session-group', { sessionId: 'egress-inv-2', groupId: eig2G, mode: 'route' })
  await errHandler(
    { agent: eig2Agent, turn: 202, step: 1, provider: 'p', failure: { code: 'EGRESS_INVARIANT_FAULT', message: 'bili egress invariant' } },
    () => Promise.resolve(undefined),
  )
  ok('egress 不变量故障：机器码命中时同样只换模型、不标失败',
    switchOf('egress-inv-2') === 'ej-b'
    && !(await eigStatus()).failed.some(f => f.model === 'ej-a'),
    `→ ${switchOf('egress-inv-2')}`)

  // ---- (三) 对照：同样的 500、不带这个 type，仍按真失败写当日失败 ----
  const eig3G = await eigGroup([
    { provider: 'p', model: 'ek-a', priority: 1 },
    { provider: 'p', model: 'ek-b', priority: 2 },
  ])
  const eig3Agent = addEigAgent('egress-inv-3', 'ek-a')
  await api('POST', '/session-group', { sessionId: 'egress-inv-3', groupId: eig3G, mode: 'route' })
  await errHandler(
    { agent: eig3Agent, turn: 203, step: 1, provider: 'p', failure: { code: 'SERVER', message: '500: {"message":"上游内部错误","type":"server_error"}' } },
    () => Promise.resolve(undefined),
  )
  ok('对照：普通 500 仍写当日失败（豁免只给 egress_invariant_fault，不是普遍放宽）',
    (await eigStatus()).failed.some(f => f.model === 'ek-a'))

  // ---- (四) 子代理会话：沿 parentSession 继承分组，同样只换模型、不标失败 ----
  // 子代理不能经 sessionController.selectModel（宿主对 origin==='subagent' 硬拒绝），
  // 换模型只能走 agent.model.select()；分组绑定沿父会话继承。这条新路径与真失败共用
  // routeAfterModelFailure，所以子代理必须与普通会话表现一致。
  const subParentId = 'egress-inv-parent'
  const subG = await eigGroup([
    { provider: 'p', model: 'es-a', priority: 1 },
    { provider: 'p', model: 'es-b', priority: 2 },
  ])
  await api('POST', '/session-group', { sessionId: subParentId, groupId: subG, mode: 'route' })
  const subAgent = makeAgent('egress-inv-sub', { origin: 'subagent', parentSession: subParentId }, 'es-a')
  agents.push(subAgent)
  subAgent.status = 'running'
  const subInfo = await sessionInfo('egress-inv-sub')
  ok('子代理：这条会话确实沿父会话继承分组（不是自己的绑定）',
    subInfo.effectiveBinding?.groupId === subG && subInfo.effectiveBinding?.inherited === true,
    JSON.stringify(subInfo.effectiveBinding))
  let subInnerCalled = false
  const subAction = await errHandler(
    {
      agent: subAgent, turn: 204, step: 1, provider: 'p',
      failure: {
        code: 'SERVER',
        message: '500: {"message":"ledger row rid 6 (msgid e002d60f-8eef-4106-a85b-074d5573a3a6) disappeared from the view with its whole element","type":"egress_invariant_fault"}',
      },
    },
    () => { subInnerCalled = true; return Promise.resolve({ kind: 'retry' }) },
  )
  ok('子代理：egress 不变量故障同样只换模型（切到继承分组里的下一个）',
    switchOf('egress-inv-sub') === 'es-b', `→ ${switchOf('egress-inv-sub')}`)
  ok('子代理：egress 不变量故障不写当日失败、不记临时失败',
    !(await eigStatus()).failed.some(f => f.model === 'es-a')
    && !(await eigStatus()).temporaryFailures.some(t => t.model === 'es-a'))
  ok('子代理：内层重试同样被短路（不拿同一份字节再撞账本）',
    subInnerCalled === false && subAction === undefined,
    `innerCalled=${subInnerCalled} action=${JSON.stringify(subAction)}`)
  ok('子代理：换模型走的是 agent.model.select()（durable model/selection）',
    appended.some(a => a.id === 'egress-inv-sub' && a.type === 'model/selection'))
  subAgent.status = 'idle'
  for (const fn of handlers.getAll('agent/status')) fn({ agent: subAgent, status: 'idle' })
  await Promise.resolve()
  ok('子代理：切换后照常排队续跑（本轮收尾后由下一轮用新模型继续）',
    followups.some(f => f.id === 'egress-inv-sub'))
}


// ── egress_identity 400：进程内清账并重试一次（不依赖多实例池）────────────────
// 用户报告：多实例池关闭时，bili 自己的 lane（例如 18794）在 fold-reconcile drift 后报
// `egress_identity — content-derived id ... re-minted over ledger row`，客户端按同 body
// 重试就是死循环。这里用假 bili 实例验证 host 会清账本并让本轮最多重试一次。
{
  const resetHits = []
  const egressServer = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/__bili/egress/reset') {
        let sessionId = ''
        try { sessionId = String(JSON.parse(body)?.sessionId ?? '') } catch { /* 记空串 */ }
        resetHits.push(sessionId)
        // 共享库多进程下常见：账本删了（hadLog=true），但响应实例没有加载该会话（sessionLoaded=false）。
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, hadLog: true, sessionLoaded: false }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise((resolve) => egressServer.listen(0, '127.0.0.1', resolve))
  const egressPort = egressServer.address().port
  const previousEgressPorts = process.env.BILI_EGRESS_PORTS
  process.env.BILI_EGRESS_PORTS = String(egressPort)
  // 离线自检前半段把 globalThis.fetch 换成了 codearts 桩；这里要真正打到本地假 bili 实例。
  const testSavedFetch = globalThis.fetch
  globalThis.fetch = realFetch
  try {
    const recGroup = (await api('POST', '/groups', {
      name: 'zz-egress-identity-' + Math.random().toString(36).slice(2, 8),
      models: [
        { provider: 'p', model: 'er-a', priority: 1 },
        { provider: 'p', model: 'er-b', priority: 2 },
      ],
    })).body.group.id
    const recAgent = makeAgent('egress-rec-1', {}, 'er-a')
    agents.push(recAgent)
    recAgent.status = 'running'
    await api('POST', '/session-group', { sessionId: 'egress-rec-1', groupId: recGroup, mode: 'route' })
    // route 绑定本身会把会话切到组内首个可用模型（er-a）；记录它，后面只验失败处理没再切。
    const selectionsOf = (sid) => appended.filter(a => a.id === sid && a.type === 'model/selection').length
    const recSelectionsBefore = selectionsOf('egress-rec-1')
    const recFailure = {
      code: 'EGRESS_IDENTITY',
      message: 'session-egress-rec-1: egress_identity — content-derived id h_new re-minted over ledger row row-1 (identical content, new hash id) — the request lost its envelope ids and the session is about to re-base under hash ids (400 → reanchor; bytes were not recorded)',
    }
    let recInner = 0
    const recAction = await errHandler(
      { agent: recAgent, turn: 301, step: 1, provider: 'p', failure: recFailure },
      () => { recInner += 1; return Promise.resolve({ kind: 'retry' }) },
    )
    const recStatus = (await api('GET', '/status')).body
    ok('egress 身份冲突：先清会话账本并返回一次 retry',
      recAction?.kind === 'retry' && resetHits.includes('egress-rec-1'),
      `action=${JSON.stringify(recAction)} resets=${JSON.stringify(resetHits)}`)
    ok('egress 身份冲突：不换模型、不写当日失败（模型没坏）',
      selectionsOf('egress-rec-1') === recSelectionsBefore
      && recAgent.model.current()?.model === 'er-a'
      && !recStatus.failed.some(f => f.model === 'er-a')
      && !recStatus.temporaryFailures.some(t => t.model === 'er-a'),
      `selections=${recSelectionsBefore}->${selectionsOf('egress-rec-1')} current=${recAgent.model.current()?.model} failed=${JSON.stringify(recStatus.failed)} temp=${JSON.stringify(recStatus.temporaryFailures)}`)
    ok('egress 身份冲突：不让内层按原样重试（本轮只由插件重试一次）', recInner === 0, `inner=${recInner}`)
    ok('egress 身份冲突：诊断记为 egress-identity-recovered',
      recStatus.failureLog.some(f => f.sessionId === 'egress-rec-1' && f.outcome === 'egress-identity-recovered'))

    const hitsBeforeSecond = resetHits.length
    const recSecond = await errHandler(
      { agent: recAgent, turn: 301, step: 1, provider: 'p', failure: recFailure },
      () => { recInner += 1; return Promise.resolve({ kind: 'retry' }) },
    )
    const recStatus2 = (await api('GET', '/status')).body
    ok('egress 身份冲突：同一轮第二次不再清账、也不再 retry（收尾让用户重发）',
      recSecond === undefined && resetHits.length === hitsBeforeSecond,
      `second=${JSON.stringify(recSecond)} resets=${hitsBeforeSecond}->${resetHits.length}`)
    ok('egress 身份冲突：同轮二次仍不换模型，诊断记 egress-identity',
      selectionsOf('egress-rec-1') === recSelectionsBefore
      && recAgent.model.current()?.model === 'er-a'
      && recStatus2.failureLog.some(f => f.sessionId === 'egress-rec-1' && f.outcome === 'egress-identity'
        && String(f.detail ?? '').includes('重试仍冲突')))

    const aeAgent = makeAgent('egress-ae-1', {}, 'er-a')
    agents.push(aeAgent)
    aeAgent.status = 'running'
    await agentErrorHandler({
      agent: aeAgent, turn: 302, step: 1,
      error: llmErr('EGRESS_IDENTITY', 'egress_identity — content-derived id h_new re-minted over ledger row row-1'),
    })
    const aeStatus = (await api('GET', '/status')).body
    ok('egress 身份冲突：agent/error 入口也清账本、不路由不标失败',
      resetHits.includes('egress-ae-1')
      && switchOf('egress-ae-1') === null
      && aeStatus.failureLog.some(f => f.sessionId === 'egress-ae-1' && f.outcome === 'egress-identity-recovered')
      && !aeStatus.failed.some(f => f.model === 'er-a'),
      `resets=${JSON.stringify(resetHits)} switch=${switchOf('egress-ae-1')}`)
  } finally {
    globalThis.fetch = testSavedFetch
    if (previousEgressPorts === undefined) delete process.env.BILI_EGRESS_PORTS
    else process.env.BILI_EGRESS_PORTS = previousEgressPorts
    await new Promise((resolve) => egressServer.close(resolve))
  }
}
/* ㊻ 新宿主（DSH 0.4.0-alpha.1 起）agent/request-finish 兼容路径
 *
 * 0.4.0-alpha.1 移除了 agent/request-error，改为每次请求尝试结束都派发
 * agent/request-finish（含成功、工具调用、max-tokens）。只有 reason.kind 为
 * error/aborted 才是失败；其余结束原因必须原样 next() 放行，不能在成功请求上
 * 返回 retry。 */
const finishHandler = handlers.one('agent/request-finish')
ok('㊻ 旧宿主 agent/request-error 与新宿主 agent/request-finish 两个入口都已注册',
  typeof errHandler === 'function' && typeof finishHandler === 'function',
  `legacy=${typeof errHandler} finish=${typeof finishHandler}`)

{
  const rand = () => Math.random().toString(36).slice(2, 8)
  const makeFinishAgent = async (sid, prefix) => {
    const groupId = (await api('POST', '/groups', {
      name: `zz-request-finish-${prefix}-${rand()}`,
      models: [
        { provider: 'p', model: `${prefix}-a`, priority: 1 },
        { provider: 'p', model: `${prefix}-b`, priority: 2 },
      ],
    })).body.group.id
    const agent = makeAgent(sid, {}, `${prefix}-a`)
    agents.push(agent)
    await api('POST', '/session-group', { sessionId: sid, groupId, mode: 'route' })
    useModel(sid, `${prefix}-a`)
    agent.status = 'running'
    return agent
  }
  const finishPayload = (agent, provider, model, reason, extra = {}) => ({
    agent,
    turn: 1,
    step: 1,
    attemptId: `${agent.session.id}-attempt-1`,
    config: { provider, model },
    reason,
    signal: new AbortController().signal,
    startTime: 0,
    endTime: 1,
    ...extra,
  })

  // ① 成功结束（stop）：不得拦截、不得返回 retry、不得记账/切换
  const stopAgent = await makeFinishAgent('rf-stop', 'rfs')
  let stopNext = 0
  const stopAction = await finishHandler(
    finishPayload(stopAgent, 'p', 'rfs-a', { kind: 'stop' }),
    () => { stopNext += 1; return Promise.resolve(undefined) },
  )
  const stopStatus = (await api('GET', '/status')).body
  ok('㊻ 成功结束（stop）原样 next 放行：不切模型、不写失败记录',
    stopNext === 1 && stopAction === undefined
    && switchOf('rf-stop') === 'rfs-a'
    && !stopStatus.failed.some(f => f.model === 'rfs-a')
    && !stopStatus.failureLog.some(f => f.sessionId === 'rf-stop'),
    `next=${stopNext} action=${JSON.stringify(stopAction)} current=${switchOf('rf-stop')}`)

  // ② 非失败结束原因（max-tokens）：内层 retry 原样透传，插件不抢成失败切换
  let maxTokensNext = 0
  const innerRetry = { kind: 'retry' }
  const maxTokensAction = await finishHandler(
    finishPayload(stopAgent, 'p', 'rfs-a', { kind: 'max-tokens', maxTokens: 128 }),
    () => { maxTokensNext += 1; return Promise.resolve(innerRetry) },
  )
  ok('㊻ max-tokens 等非失败结束原因不进入失败处置（内层 retry 原样透传）',
    maxTokensNext === 1 && maxTokensAction === innerRetry && switchOf('rf-stop') === 'rfs-a')

  // ③ error：provider 取 config.provider、失败取 reason.failure，走换模型 + 续跑
  // 请求头里故意写一个别的 provider：插件必须优先取事件 config.provider。
  const originalHeader = stopAgent.session.requestHeader
  stopAgent.session.requestHeader = () => ({ config: { provider: 'stale-provider', model: 'rfs-a' } })
  let errorNext = 0
  const errorAction = await finishHandler(
    finishPayload(stopAgent, 'p', 'rfs-a', {
      kind: 'error',
      failure: { code: 'QUOTA_EXCEEDED', message: '余额不足', status: 403 },
    }),
    () => { errorNext += 1; return Promise.resolve(undefined) },
  )
  stopAgent.session.requestHeader = originalHeader
  ok('㊻ error 失败走失败切换：返回 undefined（不 retry），切到组内下一个',
    errorNext === 1 && errorAction === undefined && switchOf('rf-stop') === 'rfs-b',
    `next=${errorNext} action=${JSON.stringify(errorAction)} current=${switchOf('rf-stop')}`)
  ok('㊻ 失败当下不投递续跑（驱动器还在跑，排队会被搁浅）',
    !followups.some(f => f.id === 'rf-stop'))
  stopAgent.status = 'idle'
  for (const fn of handlers.getAll('agent/status')) fn({ agent: stopAgent, status: 'idle' })
  await Promise.resolve()
  ok('㊻ 本轮收尾（idle）后一个微任务内完成续跑投递',
    followups.some(f => f.id === 'rf-stop' && f.message?.source?.kind === 'model-failover'))
  const errorStatus = (await api('GET', '/status')).body
  ok('㊻ 失败取自 reason.failure、provider 取自 config.provider（不被滞后的请求头带偏）',
    errorStatus.failed.some(f => f.provider === 'p' && f.model === 'rfs-a' && f.code === 'QUOTA_EXCEEDED')
    && errorStatus.failureLog.some(f => f.sessionId === 'rf-stop' && f.outcome === 'switched'),
    JSON.stringify(errorStatus.failed.filter(f => f.model === 'rfs-a')))

  // ④ aborted + 用户按停止：不换模型、不记账、不续跑
  const abortAgent = await makeFinishAgent('rf-abort', 'rfa')
  const ac = new AbortController()
  ac.abort({ kind: 'user' })
  const abortAction = await finishHandler(
    finishPayload(abortAgent, 'p', 'rfa-a', {
      kind: 'aborted',
      failure: { code: 'ABORTED', message: 'aborted by user' },
    }, { signal: ac.signal }),
    () => Promise.resolve(undefined),
  )
  const abortStatus = (await api('GET', '/status')).body
  ok('㊻ aborted + 用户停止：不换模型、不写失败、不续跑',
    abortAction === undefined && switchOf('rf-abort') === 'rfa-a'
    && !abortStatus.failed.some(f => f.model === 'rfa-a')
    && !followups.some(f => f.id === 'rf-abort'))

  // ⑤ 内层重试先表态：error 时把 retry 原样交回宿主，插件不抢着换模型
  const retryAgent = await makeFinishAgent('rf-retry', 'rfr')
  let retryNext = 0
  const passthrough = { kind: 'retry', beforeResend: () => Promise.resolve() }
  const retryAction = await finishHandler(
    finishPayload(retryAgent, 'p', 'rfr-a', {
      kind: 'error',
      failure: { code: 'RATE_LIMIT', message: 'too many requests', status: 429 },
    }),
    () => { retryNext += 1; return Promise.resolve(passthrough) },
  )
  const retryStatus = (await api('GET', '/status')).body
  ok('㊻ 失败时尊重内层 retry（原样返回动作，不换模型、不记失败）',
    retryNext === 1 && retryAction === passthrough && switchOf('rf-retry') === 'rfr-a'
    && !retryStatus.failed.some(f => f.model === 'rfr-a'),
    `next=${retryNext} action=${JSON.stringify(retryAction)} current=${switchOf('rf-retry')}`)
}

const failed = checks.filter(c => !c.pass).length
console.log(`\n${checks.length - failed}/${checks.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
