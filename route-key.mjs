/**
 * 路由识别 key：**provider + model** 组成的复合身份。
 *
 * ## 为什么要有这个模块
 *
 * 记账（当日失败、临时失败、并发闸门、容量冷却、速度采样、模型行去重）全都靠
 * 「这个模型」这一个概念。把「模型」当成只有模型名是不够的：
 *
 *  1. **同一个模型名可以同时挂在多条路由上。** `deepseek-v4.1-flash` 既可能是
 *     `ofm-trae`（Our Free Model 的 TRAE 账号池），也可能是 `ct-trae`
 *     （dsh-connect-trae 自己那套账号），还可能是 `ct-trae-cn` / `ct-trae-global`
 *     （国内版与国际版，双供应商并行）。它们**模型是同一个，账号池、额度、限流
 *     状态全不一样**。任一侧失败绝不能牵连另一侧——这正是「一个失败，两个一起失败」
 *     那一类问题的根源。
 *
 *  2. **同一个物理模型在不同渠道上的写法不一样。** TRAE 上游叫
 *     `DeepSeek-V4.1-Flash`，工作台里写 `deepseek-v4.1-flash`；CodeArts 写
 *     `deepseek-v4.1-flash-1017`，loomy 也写 `deepseek-v4.1-flash-1017`；
 *     raccoon 写 `sn-deepseek-v4-1-flash-1017`。分组条目、失败记录、界面按钮、
 *     用户手输的名字各用各的写法，同一个模型因此被记成好几条互不相认的失败记录：
 *     一条挡住了模型，另一条界面上还显示「正常」。
 *
 * 于是识别 key 必须是**两段**：**provider 段**保留插件前缀（区分不同插件注册的
 * 同名路由），**model 段**做归一化（大小写、连字符/点号、`-1017` 这类后缀）。
 *
 * ## 归一化的边界（重要）
 *
 * 归一化**只在同一个 provider 内部**做，**绝不跨 provider 合并**：
 *
 *   `ofm-trae/deepseek-v4.1-flash` ≠ `ct-trae/deepseek-v4.1-flash`
 *
 * 这是硬约束。`caa-minimax` 与 `ofm-minimax` 连着两批账号、两套额度；把它们的
 * 失败合到一处，等于凭一条 402 把两条链路一起停用。
 *
 * `model` 段去掉的是**书写差异**，不是**模型差异**：`deepseek-v4.1-flash` 与
 * `deepseek-v4.1-flash-1017` 是**不同**的模型（后者是带日期的快照版本），归一化
 * 后仍然不同。只有纯大小写与分隔符差异才被合并。
 *
 * 本模块是纯函数集合：无副作用、不读 ctx、不碰文件，因此可以单独离线自检。
 *
 * @module model-failover-manager/route-key
 */

import {
  PROVIDER_PREFIXES,
  providerIdentity,
  bareProvider,
  canonicalProvider,
  providerEquals,
} from './provider-prefix.mjs'

export { PROVIDER_PREFIXES, providerIdentity, bareProvider, canonicalProvider, providerEquals }

/**
 * 模型名的**书写归一化**：把大小写、分隔符差异抹平。
 *
 * 只做两件事：
 *  · 转小写（`DeepSeek-V4.1-Flash` ≡ `deepseek-v4.1-flash`）；
 *  · 去掉所有非字母数字字符（`.`/`-`/`_`/`/`/空格 都当作同一个分隔符处理，
 *    于是 `deepseek-v4.1-flash` ≡ `deepseek-v4-1-flash` ≡ `deepseekv41flash`）。
 *
 * 刻意**不**做的事：
 *  · 不去掉 `-1017`、`-1017` 这类版本后缀——那是不同的模型快照；
 *  · 不去掉 `sn-` / `deepseek-ai/` 这类**渠道前缀**——`sn-deepseek-v4-1-flash-1017`
 *    （raccoon）与 `deepseek-v4.1-flash-1017`（loomy）确实是不同的模型；
 *  · 不做「语义近似」的合并（`MiniMax-M3.1-Flash` 与 `MiniMax-M3.1-Flash-Preview`
 *    不是同一个模型）。
 *
 * @param {unknown} model - 模型 id（任意写法）。
 * @returns {string} 归一化后的模型名；空输入返回空串。
 */
export function normalizeModel(model) {
  return String(model ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/**
 * 路由识别 key：`provider段/model段`。
 *
 * provider 段用 canonicalProvider（保留插件前缀），model 段用 normalizeModel。
 * 于是：
 *
 *   routeKey('ofm-trae', 'deepseek-v4.1-flash')
 *     === routeKey('ofm-trae', 'DeepSeek-V4.1-Flash')
 *
 * 但：
 *
 *   routeKey('ofm-trae', 'deepseek-v4.1-flash')
 *     !== routeKey('ct-trae',  'deepseek-v4.1-flash')
 *
 * @param {unknown} provider - provider id（任意写法：裸名或带前缀）。
 * @param {unknown} model - 模型 id（任意写法）。
 * @returns {string} 复合识别 key。
 */
export function routeKey(provider, model) {
  return `${canonicalProvider(provider)}/${normalizeModel(model)}`
}

/**
 * 裸名形式的复合 key：`裸provider段/model段`。
 *
 * 用途与 failKey / routeKeyOf 的分工相同：用户配置、groups.json、界面里写的一直
 * 是裸 id，而注册表侧是带前缀的 id。读表时先试精确键（带前缀），再回落到这一层
 * （裸名），且裸名层**只归「裸名此刻解析到的那条路由」**——同一个历史不能算给
 * 两条路由。
 *
 * @param {unknown} provider - provider id（任意写法）。
 * @param {unknown} model - 模型 id（任意写法）。
 * @returns {string} 裸名形式的复合 key。
 */
export function bareRouteKey(provider, model) {
  return `${bareProvider(provider)}/${normalizeModel(model)}`
}

/**
 * 两个 provider id 是否指同一个**路由身份**。
 *
 * 与 providerEquals 的关键区别：**裸名不与带前缀互认**。
 *
 *  · providerEquals('trae', 'ofm-trae') 为 true —— 这是「用户写裸名也能配上」的需要，
 *    用于界面筛选、用户手写配置的兜底。
 *  · routeIdentityEquals('trae', 'ofm-trae') 为 **false** —— 裸名「不确定指哪条路由」，
 *    它不是某一条路由的身份。
 *
 * 为什么需要严格版：记账表（失败、临时失败、并发、容量冷却）的键是**具体某一条路由**。
 * 若用 providerEquals 去比对键，裸名键与任意前缀键都会被认成同一条，于是
 * `ofm-trae` 的失败会挡住 `ct-trae` —— 两条不同账号池、不同额度的链路被一条失败
 * 记录拴在一起（「其中一个失败，两个一起失败」）。
 *
 * 只有**两侧都是裸名**时才可能等价（那时它们本就指同一个「不确定的名字」）。
 *
 * @param {unknown} a - 一侧的 provider id。
 * @param {unknown} b - 另一侧的 provider id。
 * @returns {boolean} 指同一条具体路由则为 true。
 */
export function routeIdentityEquals(a, b) {
  const ca = canonicalProvider(a)
  const cb = canonicalProvider(b)
  if (ca === cb) return true
  // 只要有一侧带了前缀，就必须严格相等——它们是两条不同的路由。
  if (providerIdentity(a).prefix !== '' || providerIdentity(b).prefix !== '') return false
  return ca === cb
}

/**
 * 两个「provider + model」是否指同一个模型路由。
 *
 * 规则（与 providerEquals 同一套 provider 侧语义，model 侧改为归一化比较）：
 *  · provider 侧：裸名相同，且（前缀相同 或 任一侧没有前缀）；
 *  · model 侧：归一化后相同。
 *
 * `routeEquals('ofm-trae', 'deepseek-v4.1-flash', 'trae', 'DeepSeek-V4.1-Flash')` → true
 * `routeEquals('ofm-trae', 'deepseek-v4.1-flash', 'ct-trae', 'deepseek-v4.1-flash')` → false
 *
 * @param {unknown} providerA - 一侧的 provider id。
 * @param {unknown} modelA - 一侧的 model id。
 * @param {unknown} providerB - 另一侧的 provider id。
 * @param {unknown} modelB - 另一侧的 model id。
 * @returns {boolean} 指向同一个模型路由则为 true。
 */
export function routeEquals(providerA, modelA, providerB, modelB) {
  if (!providerEquals(providerA, providerB)) return false
  return normalizeModel(modelA) === normalizeModel(modelB)
}

/**
 * 一条失败/临时失败记录是否属于「provider/model 指的那条路由」。
 *
 * 与 routeEquals 同源，但**记录里存的是归一化后的 model 段**——历史记录里存的
 * 可能是旧格式（未归一化的原始模型名），所以这里两种写法都认。
 *
 * provider 侧的规则保持不变：带前缀的调用方只认自己那条路由，裸名调用方才按同名
 * 兜底（它指哪条路由要等 liveProviderIdOf 才定得下来）。
 *
 * @param {{provider?: unknown, model?: unknown}|null|undefined} record - 记录。
 * @param {unknown} provider - 查询方给的 provider（任意写法）。
 * @param {unknown} model - 查询方给的 model（任意写法）。
 * @returns {boolean} 这条记录是否属于该路由。
 */
export function routeRecordMatches(record, provider, model) {
  if (record === null || record === undefined) return false
  const want = normalizeModel(model)
  const got = normalizeModel(record.model)
  if (got !== want) return false
  const recProvider = canonicalProvider(record.provider)
  const wantProvider = canonicalProvider(provider)
  if (recProvider === wantProvider) return true
  // 只有「查询方没指名具体路由」才按同名兜底；带前缀的查询只认自己那条。
  if (wantProvider !== bareProvider(provider)) return false
  return bareProvider(record.provider) === bareProvider(provider)
}

/**
 * 分组条目匹配：请求体里的 (provider, model) 到底指哪几条分组条目。
 *
 * ## 为什么不直接用 providerEquals
 *
 * providerEquals 把「裸名」当成**任意前缀的别名**（`trae` ≡ `ofm-trae` ≡ `ct-trae`）。
 * 这对**读**是对的（用户手写裸名要能配上），对**写**是灾难：界面上点一次
 * 「禁用 ofm-trae」，按宽松口径会连带把 ct-trae、caa-trae 一起钳住——三条不同
 * 账号池、不同额度的链路被一次点击拴死，解开还得逐条点回去。这就是用户报的
 * 「一个不可用，几个一起不可用」这类问题的根。
 *
 * 于是这里把匹配分成三级，**且不跨前缀**：
 *
 *  · `exact` —— 严格路由身份（routeIdentityEquals）：前缀必须相同，或两侧都无前缀。
 *    这是「就是这一条路由」，写操作只认它。
 *  · `bare` —— providerEquals 成立但严格身份不成立，只可能是「一侧是裸名」。
 *    裸名本身不确定指哪条路由，所以**只有恰好一条候选时**才能当解用：
 *    老配置里写的就是裸 `trae`，界面此刻传 `ofm-trae`，两者必须能对上。
 *  · 两条以上候选 = 真歧义，调用方必须拒绝并列出候选，绝不能默默全改。
 *
 * 判定顺序见 {@link resolveGroupEntryMatch}：exact 优先，其次「唯一的 bare」。
 *
 * @param {Array<{provider?: unknown, model?: unknown}>} entries - 候选条目（各分组的 models 摊平）。
 * @param {unknown} provider - 请求里的 provider（任意写法：裸名或带前缀）。
 * @param {unknown} model - 请求里的 model（任意写法）。
 * @returns {{exact: Array<object>, bare: Array<object>}} 严格命中与裸名兜底候选。
 */
export function matchGroupEntries(entries, provider, model) {
  const list = Array.isArray(entries) ? entries : []
  const want = normalizeModel(model)
  /** @type {Array<object>} */
  const exact = []
  /** @type {Array<object>} */
  const bare = []
  for (const entry of list) {
    if (entry === null || entry === undefined) continue
    if (normalizeModel(entry.model) !== want) continue
    if (routeIdentityEquals(entry.provider, provider)) exact.push(entry)
    // providerEquals 成立而严格身份不成立：只有「一侧是裸名」这一种可能，
    // 那正是需要调用方自己判断的歧义情形。
    else if (providerEquals(entry.provider, provider)) bare.push(entry)
  }
  return { exact, bare }
}

/**
 * 把 {@link matchGroupEntries} 的两级结果收敛成一个决议：**到底该改哪些条目**。
 *
 * 三分支，与界面/接口的三种回应一一对应：
 *
 *  1. `ok` —— 有严格命中（exact）。只改这些，**永远不碰别的路由**。
 *     exact 可以是多条：分组里同一路由登记了两次属于重复登记，用户的意思必然是这条路由。
 *  2. `ambiguous` —— 没有严格命中，但裸名能兜住 2 条以上。真歧义，**拒绝猜测**：
 *     界面该带着前缀重来，或让用户从 candidates 里选一条。
 *  3. `none` —— 什么都没命中（404），或兜住恰好 1 条（老配置写裸名、界面传前缀，
 *     反过来也一样）→ 当唯一解改它。
 *
 * 为什么「唯一的 bare」要放行：分组条目写裸 `trae` 是历史写法，而界面此刻可能传
 * `ofm-trae`（因为注册表里就是这么叫）。若不放行，用户点「禁用」会得到 409，
 * 而他明明只有这一条 `trae` 路由在线——那是把一个真实的修复变成新的坏体验。
 * 判定依据是**候选数量**，不是「哪一侧没前缀」：只有 1 条时没有任何猜测余地。
 *
 * @param {Array<{provider?: unknown, model?: unknown}>} entries - 候选条目。
 * @param {unknown} provider - 请求里的 provider。
 * @param {unknown} model - 请求里的 model。
 * @returns {{status: 'ok'|'ambiguous'|'none', targets: Array<object>, candidates: Array<{provider: string, model: string, disabled: boolean}>}}
 *   status 为 ok/none 时 targets 是应当改写的条目（可能为空）；
 *   ambiguous 时 targets 为空、candidates 是并列候选（按路由身份去重）。
 */
export function resolveGroupEntryMatch(entries, provider, model) {
  const { exact, bare } = matchGroupEntries(entries, provider, model)
  if (exact.length > 0) return { status: 'ok', targets: exact, candidates: [] }
  if (bare.length === 1) return { status: 'ok', targets: bare, candidates: [] }
  if (bare.length === 0) return { status: 'none', targets: [], candidates: [] }
  // 2 条以上：按路由身份去重后回报（同一条路由可能在多个分组里各登记一次，
  // 那不是歧义——把它压成一个候选，界面才能给出「选哪条路由」而不是「选哪一行」）。
  const candidates = []
  const seen = new Set()
  for (const m of bare) {
    const id = canonicalProvider(m.provider)
    if (seen.has(id)) continue
    seen.add(id)
    candidates.push({ provider: id, model: String(m.model ?? ''), disabled: m.disabled === true })
  }
  // 去重后只剩 1 条路由 = 没有歧义（同一路由在多个分组重复登记）。
  if (candidates.length === 1) return { status: 'ok', targets: bare, candidates: [] }
  return { status: 'ambiguous', targets: [], candidates }
}
