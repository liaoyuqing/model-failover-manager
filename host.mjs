/**
 * model-failover-manager — Host 端插件。（分组路由 + 故障兜底 + 并发闸门 + 数据看板）
 *
 * 宿主半只有一个文件 host.mjs；版本号记在 HOST_VERSION 常量与 cordis.patch.yml 的
 * 注释里，不再靠文件名区分。
 *
 * 绑定模式（每会话一个绑定，二选一）：
 * - route（分组路由）：绑定即把会话模型切到组内优先级最高的可用模型。
 * - failover（故障兜底）：会话继续用当前手动选择的模型。
 * 两种模式下，某模型在所有重试耗尽后彻底失败时，都会把会话模型切到组内下一个可用模型，
 * 并在下一轮自动续跑。
 *
 * ## 模型选择的唯一通道：agent.model.select()
 *
 * 新版宿主在**步骤准备（pre-step）**时就把本步的 selection（provider/model/effort）
 * 固定下来，整个步骤（含所有重试）只用它。`agent/request` 已废弃，**不允许**再改
 * provider/model，也不允许增删改 reasoningEffort——改了宿主直接抛
 * `agent/request proposed "..." after step preparation fixed "..."`，整轮崩溃。
 *
 * 因此本插件：
 * - 绝不注册 agent/request。切换模型只调 `agent.model.select()`：它写一条 durable
 *   model/selection 事件，从**下一个步骤**起生效。
 * - 路由健康检查挂在 `agent/status` 的 running 边沿——驱动器刚启动、尚未进入
 *   pre-step，此时 `select()` 写入的正是本轮第一步要读的 selection。
 * - 失败切换挂在请求失败事件：旧宿主是 `agent/request-error`，DSH 0.4.0-alpha.1 起
 *   换成了 `agent/request-finish` 的 error/aborted 分支（两个都注册，只有当前宿主会
 *   触发）。`await next()` 让内层重试策略先表态，
 *   都放弃后才接手。此时当前步骤的 selection 已冻结、改不动，所以选好新模型后
 *   **排队一条续跑消息**（followup），让失败的一轮结束、下一轮带着新模型接着跑。
 *   followup 必须**推迟到微任务**再投递：它会同步唤醒驱动器并在同一个调用栈里
 *   再发一次 `agent/status(running)`。若直接在 idle 边沿的回调里同步调用，那次
 *   running 边沿就发生在外层 idle dispatch **还没走完**的时候；排在后面的监听器
 *   （api/session-controller）随后才转发这次 idle，GUI 收到的最后一条是「空闲」，
 *   会话明明在跑却显示空闲，直到刷新重新拉取 list 基线才恢复。
 *
 * 子代理（智能体团队）：
 * - 宿主 createAgent 已把父会话请求头的 provider/model/effort 复制成子代理的
 *   AgentOptions（packages/subagent/subagent/src/child-agent.ts 的
 *   parentAgentOptionsForDelegation），「默认继承路由」是宿主原生行为，本插件
 *   **不写任何选择**去覆盖它：子代理既不被塞默认分组，也不被拽回组内第一名。
 * - 分组绑定沿 session.header.parentSession 继承（见 effectiveBinding）。
 * - 子代理会话里的换模型/换分组同样走 agent.model.select()，不需要
 *   sessionController.selectModel（它对 origin==='subagent' 一律硬拒绝），
 *   也不需要 agent/request 覆写。
 *
 * Our Free Model 同模型换账号（accountPool）：
 * 由 Our Free Model 注册的模型失败时，若同模型还有别的账号可用，先换账号重试，
 * 这发生在分组路由之前——换的是同一个 provider/model 背后的凭据，不换会话模型，
 * selection 没变，因此返回 { kind: 'retry' } 是安全的。
 * 没有 Our Free Model 插件时 ctx.get('accountPool') 为 undefined，静默跳过。
 * 池是按 provider 字符串存账号的持久表，渠道退役后账号仍留在表里，因此「池里
 * 有这个 provider 的账号」不等于「这个 provider 归 Our Free Model 管」；
 * config.ofmHandoffExcludeProviders（默认 codearts）排除这类 provider。
 *
 * billion-context 压缩旁路（compactionGuard）：
 * billion-context（bili）的原生通道只改写**它认得的模型端点**——/chat/completions、
 * /v1/messages、/completions、/responses、/conversations、Gemini 的 /models/<name>:<method>。
 * qoder / qodercn 的推理走 WASM 加密的
 * POST /algo/api/v2/service/pro/sse/agent_chat_generation?Encode=1，正文由 WASM 加密、
 * Authorization 是 WASM 生成的 COSY 签名，bili 既认不出这个路径、也解析不了密文。
 * 于是这类 provider 的请求**永远**绕过压缩代理，而 bili 一旦生效就会关掉宿主自带的
 * compaction-basic——两件事叠加的后果是：这些会话**没有任何上下文压缩**，历史只涨
 * 不降，bili 的压缩工具也不在请求里，最终在上下文上限处硬失败。
 *
 * 本插件不试图替 bili 压缩（没有 qoder 的加密器，做不到），而是按 codearts 那套
 * 「先分辨成因、再决定动作」的做法处理：
 * - config.uncompressedProviders（默认 ['qoder','qodercn']）声明这类 provider；
 * - config.compactionGuard（默认 true）在 bili 压缩生效时把它们**降为兜底候选**：
 *   分组里有压缩代理看得见的模型时优先用那些，全组都不可压缩时才退回它们
 *   （不至于让只配了 qoder 的分组变成无模型可用）；
 * - 失败时把结论写进 /status.compressionGuard，并给一行可执行的「修法」。
 *
 * 豆包 /chat/completion（单数）与 trae 的 SOLO wire 属于同一类「端点不在白名单」：
 * 正文是明文，只是路径名对不上，所以真正的解法是把请求改道成 bili 认得的协议跑一趟
 * （见 doubao-compress-shim.mjs / trae-compress-shim.mjs），而不是认命降级。
 */
import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
// CodeArts 凭据镜像：把 dsh-codearts 轮换中的 AK/SK 持续写进 billion-context 重签用的 ref
// （见 codearts-resign-bridge.mjs 顶部）。原先是一个独立插件，并入本插件后由这里挂载。
import { startCodeartsResignBridge, normalizeIntervalSeconds } from './codearts-resign-bridge.mjs'
// provider id 的六前缀换算（ofm- / ca- / cw- / ct- / cq- / caa-，见 provider-prefix.mjs 顶部）。
// 前缀由 llm 门面加在**真实注册表**侧，本插件只做「裸 id ↔ 注册表 id」的换算。
// canonicalProvider 是记账键的身份（见 failKey）：它保留前缀，让「两个插件同裸名」分开记账。
// channelBare 只在认领算法内部用，宿主半不引。
import {
  PROVIDER_PREFIXES,
  providerIdentity,
  bareProvider,
  canonicalProvider,
  providerEquals,
  claimFreeChannels,
} from './provider-prefix.mjs'
// 路由识别 key：**provider + model** 组成的复合身份（见 route-key.mjs 顶部）。
//  · model 段做归一化（大小写/分隔符），于是 `DeepSeek-V4.1-Flash` 与
//    `deepseek-v4.1-flash` 认得出是同一个模型；
//  · provider 段保留插件前缀，于是 `ofm-trae` 与 `ct-trae` 是两条路由、分开记账。
// 记账（失败键、并发、容量冷却、速度采样）统一走这里，见 failKey。
import {
  normalizeModel,
  routeKey,
  bareRouteKey,
  routeEquals,
  routeRecordMatches,
  routeIdentityEquals,
  resolveGroupEntryMatch,
} from './route-key.mjs'
// qoder 家族的「压缩形态」判定（见 qoder-route-kind.mjs 顶部）：
//  · native-loopback（@dmh2002/dsh-connect-qoder）的请求是明文 OpenAI 发到它自己的
//    127.0.0.1 loopback，bili 的端点白名单只认路径后缀、不看主机名，所以它**天然**被
//    压缩——守卫不能把它当成「压缩旁路」，更不该把它降级；
//  · shim-patched（channel-pack / providers-hub 的 WASM 加密器）只有本插件的 qoder
//    压缩 shim 接管后才有压缩；
//  · encrypted 仍未接管时才是真正的旁路。
import { QODER_FAMILY, qoderRouteKindOf } from './qoder-route-kind.mjs'
// connect-qoder 的图片预算运行时补丁（见 qoder-image-budget.mjs 顶部）：它的自建 profile
// 缺 requestImageBudgetCount，导致 maxImageBytes 算成 NaN，贴图时报
// 「Image request maxImageBytes must be a positive integer.」。
import { startQoderImageBudgetFix } from './qoder-image-budget.mjs'
// 采样落盘的写盘线程（见 metrics-writer.mjs 顶部）：本插件唯一值得搬出主线程的活。
import { startMetricsWriter } from './metrics-writer.mjs'
// bili 附着入口路由（见 bili-router.mjs 顶部）：只依赖 node 内置模块，静态导入不会拖垮宿主。
// 必须静态导入——它要在 bili 的插件完成附着校验**之前**同步绑好端口并宣告
// BILLION_CONTEXT_ATTACH，动态 import 的那一拍就可能来不及。
import { detectBiliInstall, DEFAULT_HOME_MAX_BYTES } from './bili-router.mjs'
// bili egress 账本找回：按当前实例清掉冲突会话的账本，见 bili-egress-recovery.mjs 顶部。
import { resetBiliEgress } from './bili-egress-recovery.mjs'
// 路由本体跑在独立线程里（见 bili-router-thread.mjs 顶部）：同一个进程内换线程，
// 静态导入同样成立，而每请求那一跳不再和宿主的事件循环抢时间。
import { startBiliRouterThread } from './bili-router-thread.mjs'
// 明文进 bili、密文出上游的 shim（见 qoder-compress-shim.mjs 顶部）。
// 用带构建号的动态 import：改 shim 后重载插件即可换上新代码（ESM 按 URL 缓存），
// 而监听端口与 prototype 补丁由 shim 的 globalThis 槽跨重载保持。
const QODER_SHIM_MODULE = './qoder-compress-shim.mjs'
/** shim 构建号：每次改动 qoder-compress-shim.mjs 就把它 +1，否则 ESM 仍用缓存的旧模块。 */
const QODER_SHIM_BUILD = '68'
/** shim 只换得掉这两家的加密端点（QoderEncryptedInfer#prepareInfer 的使用者）。 */
const QODER_SHIM_PROVIDERS = new Set(['qoder', 'qodercn'])
// qoder 家族的完整裸名集合（含 connect-qoder 的 qoder-global）：用于「是不是 qoder 系」
// 的身份判断、free-channels 认领与压缩守卫。压缩 shim 只接管其中的 channel-pack 那份
// 加密器，所以「是不是 qoder 系」与「shim 能不能接管」是两件事，不能混用同一个集合。
const QODER_IDENTITY_PROVIDERS = new Set(['qoder', 'qodercn', 'qoder-global'])
// trae 压缩 shim（见 trae-compress-shim.mjs 顶部）：TRAE 走 SOLO wire，bili 的端点白名单
// 里没有它，请求被 DIRECT 直发、一次也不压缩。shim 把 body 折成 OpenAI 先经 bili 压缩，
// 收到压缩结果再还原 SOLO 发上游，回程把 OpenAI SSE 重建为 SOLO 事件交给 adapter。
const TRAE_SHIM_MODULE = './trae-compress-shim.mjs'
/** 构建号：改动 trae-compress-shim.mjs 后必须 +1，否则 ESM 缓存仍用旧模块。 */
const TRAE_SHIM_BUILD = '3'
/** 接管的渠道（裸 id）；前缀由 llm 门面加在注册表侧，shim 自己剥前缀。 */
const TRAE_SHIM_PROVIDERS = new Set(['trae', 'trae-enterprise', 'trae-global'])
// 豆包压缩 shim（见 doubao-compress-shim.mjs 顶部）：豆包对话端点 /chat/completion 是单数，
// 不在 bili 的端点白名单里，于是整段历史被 DIRECT 直发、一次也不压缩（bili 生效又会关掉
// 宿主的 compaction-basic），超长提示直撞上游参数校验 → 710020202。shim 把拍平正文还原成
// OpenAI messages 经 bili 压缩，再用压缩结果回填原始豆包 body 直发上游；回程把上游原文
// 交回 adapter（bili 的返回腿会丢掉豆包的 event: 行，所以不走它的回程）。
const DOUBAO_SHIM_MODULE = './doubao-compress-shim.mjs'
/** 构建号：改动 doubao-compress-shim.mjs 后必须 +1，否则 ESM 缓存仍用旧模块。 */
const DOUBAO_SHIM_BUILD = '5'
/** 接管的渠道（裸 id）。 */
const DOUBAO_SHIM_PROVIDERS = new Set(['doubao'])
// Anthropic 协议兼容层（见 minimax-compress-shim.mjs 顶部）：bili 按端点把 wire 分成
// anthropic（/v1/messages）与 openai（/chat/completions），而折叠状态按 wire 记账——会话
// 只要在两种 wire 之间来回切，已提交的折叠就被整体作废（wire 变了、id 重盖、ref ledger
// 换代），那一轮整段历史原样发给上游 → 2013。这一层按**端点**接管所有 Anthropic Messages
// 请求（minimax 只是第一个用户），折成 OpenAI 送进 bili，压缩后还原成 Anthropic 绕开 bili
// 直发上游；回程把上游原文流式交回 adapter。
const MINIMAX_SHIM_MODULE = './minimax-compress-shim.mjs'
/** 构建号：改动 minimax-compress-shim.mjs 后必须 +1，否则 ESM 缓存仍用旧模块。 */
const MINIMAX_SHIM_BUILD = '4'
/** 旧配置里的「只接管 minimax」名单（新版默认接管全部渠道，按端点判定）。 */
const MINIMAX_SHIM_PROVIDERS = new Set(['minimax'])
// 局域网网关（见 lan-gateway.mjs）：把路由分组以 OpenAI 兼容接口开放给局域网。
// 和两个 shim 一样用带构建号的动态 import：改网关后重载插件就能换上新代码。
const LAN_GATEWAY_MODULE = './lan-gateway.mjs'
/** 构建号：改动 lan-gateway.mjs 后必须 +1，否则 ESM 缓存仍用旧模块。 */
const LAN_GATEWAY_BUILD = '11'
// 分组前端（见 group-front.mjs 顶部）：让 bili 眼里的 origin 与 model 恒定——
// 绑定分组的会话把请求发到这个回环端点，model 填组 id，分组内部换模型对 bili 不可见。
const GROUP_FRONT_MODULE = './group-front.mjs'
/** 构建号：改动 group-front.mjs 后必须 +1，否则 ESM 缓存仍用旧模块。 */
const GROUP_FRONT_BUILD = '2'
// 指向前端的那条注册表路由（见 group-front-adapter.mjs 顶部）。
const GROUP_FRONT_ADAPTER_MODULE = './group-front-adapter.mjs'
/** 构建号：改动 group-front-adapter.mjs 后必须 +1，否则 ESM 缓存仍用旧模块。 */
const GROUP_FRONT_ADAPTER_BUILD = '7'
/** 分组前端默认端口（只绑回环）。 */
const GROUP_FRONT_PORT_DEFAULT = 47051
/**
 * 分组前端在注册表里的 provider id（与 group-front-adapter.mjs 的 GROUP_FRONT_PROVIDER 同值）。
 *
 * 单独放一份常量而不是从适配器模块 import：适配器是带构建号的动态 import（装不上只告警），
 * 而失败入口必须能在任何时候认出「这次失败是外层那一层」，不能依赖一个可能没加载的模块。
 */
const GROUP_FRONT_PROVIDER_ID = 'mfm-group-front'

/** bili 多实例池（见 bili-pool-host.mjs）：同样用动态 import，避免插件装不上时拖垮整个宿主。 */
const BILI_POOL_HOST_MODULE = './bili-pool-host.mjs'

export const name = 'model-failover-manager'
export const inject = ['timer']

const DATA_DIR_DEFAULT = 'model-failover-manager'
const API_PATH = '/api/model-failover'

/**
 * 当前宿主文件名，取自 import.meta.url。
 *
 * 早期为了绕开 ESM 模块按路径缓存（同文件名改内容会命中旧模块）而反复升版本号
 * 文件名；本 profile 没有装 hmr 插件，插件只在启动时导入一次，重启必然重新
 * import，那个顾虑不成立。宿主半现在固定叫 host.mjs。/status 仍回传实际加载的
 * 文件名，排障时一眼就能确认新代码到底生效没有。
 */
const PLUGIN_FILE = (() => {
  try { return new URL(import.meta.url).pathname.split('/').pop() ?? null } catch { return null }
})()
/**
 * 代码版本，仅用于日志与 `/status` 对账，不参与任何逻辑。
 *
 * 改功能时手工改这一行：没换文件名以后，「跑的是哪版」只能靠它回答。
 */
const HOST_VERSION = 'v170' // 本次：请求失败入口同时兼容旧宿主 agent/request-error 与新宿主 agent/request-finish（DSH 0.4.0-alpha.1 起后者取代前者，每次尝试结束都会派发，非失败必须原样 next 放行）；mounted 日志补上入口说明。上一次：并发上限的读端与写端终于同一把钥匙。写端会顺手清掉同一路由的历史写法（同一模型同时躺着「原文键」与「归一化键」时，读端会翻回旧值），清除时连裸名别名一起清（否则「跟随默认」当场被别名读回）；读端的「按归一化模型名逐键比对」一层改成**两趟**（先严格路由身份，再裸名别名，趟序固定，不再按 Map 插入顺序返回被淘汰的那条旧写法）；带前缀的查询仍停在严格身份那一级——把早已失效的「原文模型名」旧键认回来等于升级时悄悄改用户配置，真要清理走写入口的 prune。/status 与 /metrics 的每个条目/行新增 concurrencyExplicit（Host 按写入口那把钥匙算出的显式上限，null = 没配），界面读数以它为准。上一次：「在跑的请求正常收尾就自愈」**出厂改为开**，并加了设置页开关（`settings.inflightSuccessSelfHeal`，null = 跟随 config 的 `inflightSuccessSelfHeal`，出厂 true；POST /settings 改完立刻生效，流收尾时实时读）。它不花任何额外上游请求，只是把「已经在跑的那条流正常收尾」这个现成证据用上；不想让插件自己放行失败记录的，写 config false 或在设置页关掉。/status 回传生效值与出厂值。上一次：新增「在跑的请求正常收尾就自愈」模式 `config.inflightSuccessSelfHeal`（出厂关）：模型被记成当日失败后，同一条路由上**正在跑的**请求只要正常跑完（别的会话的在飞请求、摘要/标题等辅助调用、局域网转发那条腿、测速），就立刻放行它的当日失败——不出任何额外请求，只认已经在跑的那条流正常收尾（收到过 finish 且不是 error/aborted；被调用方提前掐断的不算）。只清当日失败这一张表，按路由身份匹配；临时失败与并发冷却不动（本来就到点自恢复）。/status 回传 inflightSuccessSelfHeal。上一次：软有效期的**出厂值改成 0（无软有效期）**——`config.softFailTtlMs` 不写时，非额度耗尽的失败（含手动标记）一律挡到日界，不再 30 分钟后自动回到候选；配正数（如 1800000）才按到期自动放行。失败记录只由日界线、手动「恢复」、会话成功一轮清掉（后台探测自愈另有开关 failedSelfHeal，出厂也关着）。上一次：「当日失败」的软有效期可配——`config.softFailTtlMs`（0..86400000 的整数，缺省 30 分钟）；配 0 = 无软有效期，非额度耗尽的失败（含手动标记）一律挡到日界（`until` 落 null），已记下的带到期时刻的记录也按一直挡住算（isFailureRecordLive），不必改写 failed.json；非法值回退出厂值并告警。/status 回传生效值 softFailTtlMs。上一次：分组前端接管时**外层失败不再记账、不再换模型**（原先 provider 取事件里的 mfm-group-front、model 取 overrides 里的真实模型，落进失败表的是 `mfm-group-front/<真实模型>`，不对应任何真实路由，失败页里却每个模型都有一条，实测 390/30/30/7 次；换模型也是假的——组里没有这个 provider，挑到的真实候选只改了 overrides，实际请求仍由前端自己挑，于是每轮换一个模型名落账）。外层改为只结束本轮，并按连续失败次数决定要不要排队续跑（上限 2 次，避免前端一直坏时无限空转）。局域网网关与前端共用的 lanNoteFailure 补上「限流/节流」分支（原先限流落到 markFailed，被写成当日失败）。候选循环新增 stopsRotation：账号级 hold（bili 按 host+凭据记、报文不带 model）时第一次撞上就停，不再把最多 8 个候选各记一笔。上一次：「当日失败」的自动自愈（后台探测巡检）默认关闭，并加了开关 settings.failedSelfHeal（null = 跟随 config 的 ofmFailedSelfHeal，出厂 false）。关闭时巡检只做过期记录清扫、不发任何探测；手动「立即探测并放行」不受影响。上一次：bili 池不再随插件重载永久消失：停池改成**先同步收路由线程、再停 lane**（旧版先 await 池再 await 路由，而卸载路径又是 void 不等待，新挂载于是绑不上端口，5 条 lane 被杀光后再没人拉起，真机 2026-12-11 09:32）；绑定失败时**无条件**撤回 BILLION_CONTEXT_ATTACH（旧版 restoreAttachEnv 依赖「本挂载写过」才动作，旧挂载留下的死宣告会被当成原值还回去，bili 因此拒绝派生兜底实例，模型流量整片直连）；附着宣告的归属改记在模块级，跨挂载也能认领并清掉上一任留下的那条；路由线程绑定失败重试 3 次（刚放掉的端口有几百毫秒 EADDRINUSE 窗口）；池开着但路由/池没起来时每 30s 自愈重试（带退避）。上一次：禁用/启用接口改成**单条路由**语义：分组里同名多路由（ofm-trae / ct-trae / caa-trae 连着三批账号）时，裸名请求不再一次钳死全部，而是回 409 并列出候选，由界面把话说清楚（见 /groups/model-disabled 与 route-key.mjs 的 resolveGroupEntryMatch）。这是用户报的「ofm-TRAE 的 DeepSeek-V4.1-Flash 被禁用」的直接成因。上一次：TRAE 的 bili 压缩兼容加固（端口被占时换端口继续压缩、listen 失败不清定时器、端口腾出后自动恢复监听）。再上一次：识别 key 改为「provider + model」复合身份（见 route-key.mjs）：provider 段保留插件前缀（ofm-trae 与 ct-trae 是两条路由、分开记账），model 段做书写归一化；失败表的旧 key 在启动时迁移；新增「本机链路故障」分类与当日失败自愈巡检；禁用/启用接口按归一化后的模型名匹配
/**
 * 模型端点注定绕过 billion-context 压缩代理的 provider（见文件头「压缩旁路」）。
 *
 * qoder / qodercn 用的是 WASM 加密端点，bili 的模型端点白名单里没有它，
 * bili 也不能解析密文正文；这两条链路在 DSH 的原生通道里拿不到任何压缩。
 */
const DEFAULT_UNCOMPRESSED_PROVIDERS = ['qoder', 'qodercn']
/**
 * 局域网转发时，system 提示必须挂成**用户轮**而不是 system 消息的 provider（裸 id）。
 *
 * channel-pack 的 QoderAdapter 只把 `options.system` 转成 payload 顶层的
 * `systemText`，而实测那个字段的上游根本不读：同样的文字放进一条独立的 user
 * 消息就立刻生效。其余渠道都认 messages 里的 system 行，所以只对这几家特判。
 */
const DEFAULT_SYSTEM_AS_USER_PROVIDERS = ['qoder', 'qodercn']
/**
 * CodeArts 凭据镜像的候选 ref 兜底名单。
 *
 * bili 遍历 `jet-hub/state.json` 里 provider=codearts 的 credentialRef 去挑凭据；
 * 账号顺序变动或某条记录被临时停用时这些 ref 就查不到，用这里的名单补齐落点。
 * 只影响「镜像到哪几把 key」，不影响「镜像谁」—— 账号始终来自 dsh-codearts 的账号库。
 */
const DEFAULT_CODEARTS_RESIGN_FALLBACK_REFS = ['CODEARTS_ACCOUNT_FFEFCE9A', 'CODEARTS_ACCOUNT_8B3F0C8E']
/**
 * billion-context 用它宣告「bili 现在就是唯一的压缩器」。
 *
 * bili-compaction-gate 读同一个全局量来决定是否把宿主的 compaction-basic 关掉；
 * 本插件读它比去问 bili 的 HTTP 状态更可靠（不依赖端口、鉴权与网络）。
 */
const BILI_COMPACTION_VERDICT_KEY = '__BILI_DSH_COMPACTION_VERDICT__'
/**
 * 「免费渠道」页签里排第一的那张卡。
 *
 * 只改**展示顺序**：FREE_CHANNELS 的数组顺序同时决定认领顺序与裸 id 的解析优先级
 * （provider-prefix.mjs 的 PROVIDER_PREFIXES），把它整体挪走会让裸 qoder 从 ofm-qoder
 * 改解析到 caa-qoder、已有分组里的模型也可能换到另一条线。所以优先展示的那张卡单独指定，
 * 其余卡片按 FREE_CHANNELS 原顺序跟在后面。
 *
 * 指向不存在的 id 时不报错也不丢卡：describeFreeChannels 只把它当「没有优先项」处理。
 */
const FREE_CHANNEL_LEAD_ID = 'codearts-auth'
/**
 * 免费渠道推荐：装上就能多几条免费模型的插件。
 *
 * 这里只放不随文案漂移的事实（包名、安装 spec、代表它的 provider 正则）。介绍文案与
 * GitHub 地址在 client.js 的 FREE_CHANNEL_COPY（加渠道要两边一起改）；provider 是否在线
 * 由 llm 注册表现场查询，「装没装」由 pluginManager.listBundles() 现场查询——这两件都不写死。
 *
 * 数组顺序决定**认领顺序**与裸 id 的解析优先级（见 provider-prefix.mjs 的 PROVIDER_PREFIXES），
 * 不决定卡片顺序：聚合渠道永远最后认领，且彼此按本数组顺序先后认领，所以 Our Free Model 先拿，
 * Providers Hub 只拿剩下的；裸 qoder 也优先解析成 ofm-qoder。
 * 卡片顺序另由 FREE_CHANNEL_LEAD_ID 决定（见该常量）。
 */
const FREE_CHANNELS = [
  {
    id: 'our-free-model',
    pkg: 'dsh-our-free-model',
    // 走 npm 包名而不是 GitHub 源：GitHub 版更新（2.7.3）但 tarball 有 83MB，pnpm
    // 每次安装 profile 都会重新拉一遍（codeload 不支持 Range），GitHub 慢的时候
    // 整个插件市场的更新都会被拖过 15 分钟上限。npm 版 peer 范围与 provider id 一致。
    spec: 'dsh-our-free-model',
    // 该插件的 provider 前缀：门面在真实注册表侧把它的裸 id 拼成 ofm-qoder 这种。
    // 未打门面的部署里它仍是裸 id，两种视图都要认领（见 provider-prefix.mjs）。
    prefix: 'ofm-',
    // 聚合渠道：按渠道各注册一个 provider（qoder、trae、cline…），裸名逐个点名；新增渠道时
    // 这里要一起加，否则界面只显示一部分已接入渠道。被专用连接器认领走的同名 id 不再重复列出。
    aggregator: true,
    providers: /^(qoder|qodercn|trae|cline|lobster|loomy|raccoon|minimax|zcode|gemini|eac|our-free)/i,
  },
  { id: 'codearts', pkg: 'dsh-codearts', spec: 'dsh-codearts', prefix: 'ca-', providers: /^codearts/i },
  { id: 'workbuddy', pkg: 'dsh-connect-workbuddy', spec: 'dsh-connect-workbuddy', prefix: 'cw-', providers: /^workbuddy/i },
  // trae / qoder 与 Our Free Model 内置的同名渠道撞号（聚合渠道也接 Trae、Qoder 账号）。
  // 谁认领由 describeFreeChannels 按「专用连接器装没装」现场决定，这里只声明各自的正则。
  { id: 'trae', pkg: 'dsh-connect-trae', spec: 'dsh-connect-trae', prefix: 'ct-', providers: /^(trae|trae-enterprise|trae-global)$/i },
  { id: 'qoder', pkg: '@dmh2002/dsh-connect-qoder', spec: '@dmh2002/dsh-connect-qoder', prefix: 'cq-', providers: /^(qoder|qoder-global)$/i },
  // 第二个聚合渠道（Providers Hub：市场名 dsh-providers-hub，上游 iJetLi/dsh-providers-hub）。
  // 0.2.0-rc.11 起从 dsh-codearts-auth 改名，npm 上两个包名同发同版本，各自 tarball 里
  // cordis.patch.yml 的 name 都等于自己的包名；pkg/spec 跟随市场写新名，旧名只留
  // legacyPkg 做「已装检测」——老 profile 里装的是旧名，不认它就会显示未安装，
  // 一键安装还会再装一份（同一个 codearts-auth 条目，两份包同时加载）。
  // 正则只列不和别人撞号的裸渠道 id —— codearts 与 workbuddy 各有专用卡片（写了会重复计数）；
  // qoder/trae/cline/minimax/lobster… 已被 Our Free Model 的正则先命中（它排在本卡前面），写了也拿不到；
  // aggregate 是聚合路由、jet-hub-auto 是自动路由，两者都不是「某个渠道在线」的事实。
  // 本卡前缀下的 id（caa-codearts 那种）按前缀直接归属，正则不必再列 codearts。
  {
    id: 'codearts-auth',
    pkg: 'dsh-providers-hub',
    legacyPkg: 'dsh-codearts-auth',
    spec: 'dsh-providers-hub',
    prefix: 'caa-',
    aggregator: true,
    providers: /^(buddy|opencode|officeace|accio|astudio|autoclaw|autoclawintl|modelscope|qiniu|codely|magicrew)$/i,
  },
]

/**
 * 「免费渠道」页签的卡片顺序：优先项在前，其余保持 FREE_CHANNELS 原顺序。
 *
 * 单独成函数是因为展示顺序与认领顺序要分开：认领走 FREE_CHANNELS 原数组（见
 * claimFreeChannels 的 claimOrder），只有这里允许把某张卡提前。优先项缺失时原样返回
 * 原数组，不会少一张卡、也不会多一张。
 *
 * @param {typeof FREE_CHANNELS} channels - 推荐表。
 * @param {string} leadId - 排第一的渠道 id；空串或不存在时按原顺序。
 * @returns {typeof FREE_CHANNELS} 展示顺序的推荐表。
 */
function freeChannelCards(channels, leadId = FREE_CHANNEL_LEAD_ID) {
  const lead = channels.find(c => c.id === leadId)
  if (!lead) return channels
  return [lead, ...channels.filter(c => c !== lead)]
}

/**
 * 记账键：**provider 段 + model 段** 组成的复合识别 key（见 route-key.mjs 顶部）。
 *
 * provider 段**保留插件前缀**（canonicalProvider）：
 *
 * 为什么不能剥前缀：同一个裸名会被两个插件各注册一条真实路由——caa-minimax 属
 * dsh-providers-hub 的 MinimaxAuth 池，ofm-minimax 属 dsh-our-free-model 的 channel-pack
 * 池，两批不同账号、不同额度。旧版把前缀剥掉后它们共用 `minimax/…` 一个键，于是任一条
 * 402 会把两条一起判成当日失败，看板也只剩一行——用户看不出「到底哪条坏了」。
 * TRAE 同理：`ofm-trae`（Our Free Model 的账号池）与 `ct-trae`（dsh-connect-trae 自己
 * 那套账号）是两条路由、两个额度池。
 *
 * model 段**做归一化**（normalizeModel）：
 *
 * 为什么不能原样存：同一个物理模型在各处的写法不一样——TRAE 上游叫
 * `DeepSeek-V4.1-Flash`，工作台里写 `deepseek-v4.1-flash`，CodeArts/loomy 写
 * `deepseek-v4.1-flash-1017`。原样存的话，同一个模型会被记成好几条互不相认的失败
 * 记录：一条挡住了模型，另一条在界面上还显示「正常」，用户的「恢复」按钮又只清得掉
 * 其中一条。
 *
 * 裸 id 也不会被丢掉：它是「不确定指哪条路由」的写法，读表时按 providerEquals 兜一圈
 * （见 routeKeyOf），所以 groups.json 里那条裸 qoder 照样被 ofm-qoder 的失败挡住，不会
 * 退回「失败后立刻又被选中」的死循环。写永远用 failKey（写入方知道是哪条路由失败的），
 * 读用 routeKeyOf。
 */
function failKey(provider, model) {
  const id = canonicalProvider(provider)
  // 记下见过的路由身份：resolveRouteId 用它回答「这个裸名底下有哪些路由」，
  // 从而决定裸名桶里的历史样本归谁（见 ownsBareBucket）。
  if (id) knownRouteIds.add(id)
  return `${id}/${normalizeModel(model)}`
}

/**
 * 本插件在记账时见过的全部路由身份（带前缀的注册表 id，以及没打门面的裸 id）。
 *
 * 只增不减：它回答的是「这个名字底下有哪些路由」，路由从注册表消失不代表它的历史
 * 样本该被别的路由认领。
 * @type {Set<string>}
 */
const knownRouteIds = new Set()

/**
 * 把一个 provider 写法解析成它**实际指向的那条路由**身份。
 *
 * 三级：注册表解析（`qoder` → `ofm-qoder`，最权威，与真正打出去的那条一致）→ 本插件
 * 已知的唯一同裸名身份（注册表取不到时的兜底）→ 原样（`myopencode-go` 这种本来就是
 * 裸 id 的插件）。
 *
 * 裸名**同时**对应多条路由时不做猜测：返回裸名本身。此时它没有自己的桶，看板据此
 * 各出一行、各记各的数据——猜错等于把一条链路的数据接到另一条上。
 *
 * @param {unknown} id - 任意写法的 provider id。
 * @returns {string} 路由身份。
 */
function resolveRouteId(id) {
  const raw = String(id ?? '')
  if (!raw) return raw
  const canonical = canonicalProvider(raw)
  if (canonical !== bareProvider(raw)) return canonical
  const live = canonicalProvider(liveRouteOf(raw))
  if (live !== canonical) return live
  let seen = null
  for (const known of knownRouteIds) {
    const c = canonicalProvider(known)
    if (c === canonical || bareProvider(c) !== canonical) continue
    if (seen === null) seen = c
    else if (seen !== c) return canonical
  }
  return seen ?? canonical
}

/**
 * 这条路由是不是「它自己那个裸名此刻解析到的那条」。
 *
 * 用途只有一个：决定它能不能读**裸名桶**。旧版记账键一律剥成裸名，同名的两条路由
 * （caa-minimax 与 ofm-minimax）的样本因此混在 `minimax/…` 一个桶里。这个桶是**历史
 * 遗留**、来源不纯，只能归一条路由，否则同一批样本会被算两次。
 *
 * 归谁：归裸名此刻解析到的那条（resolveRouteId）。旧版记账时裸名指的也正是它——写
 * `minimax` 的条目就路由到这条——所以这条归属既确定又不撒谎。另一条路由从自己的
 * 新样本开始，看板上两行从此各记各的。
 *
 * @param {unknown} provider - provider id（任意写法）。
 * @returns {boolean} 裸名桶是否归这条路由。
 */
function ownsBareBucket(provider) {
  const bare = bareProvider(provider)
  return resolveRouteId(bare) === canonicalProvider(provider)
}

/**
 * 裸 provider id → 它此刻实际指向的那条路由身份。
 *
 * 模块层默认为恒等（没有 llm 服务时裸名就是路由）；apply() 里换成
 * `canonicalProvider(liveProviderIdOf(id))`，于是 `qoder` 会解析到 `ofm-qoder`。
 * 用模块级挂钩而不是把这个函数塞进闭包，是因为 routeKeyOf / ownsBareBucket
 * 在 apply 之外、也在 applyFirst 的早期就被用到（failKey 在加载期就会调）。
 *
 * @param {string} id - provider id。
 * @returns {string} 它指向的路由身份。
 */
let liveRouteOf = (id) => canonicalProvider(id)

/**
 * 读表键：表以 failKey 为键，而调用方手里的 provider 可能是**另一种写法**。
 *
 * 解析顺序（每一级都是「同一条路由的另一种写法」，绝不跨路由）：
 *  1. 精确键 `身份/model`；
 *  2. 裸 id 的行：先看它此刻解析到的那条路由（liveRouteOf）有没有桶——`qoder` 会先看
 *     `ofm-qoder/…`，这就是 groups.json 里写裸名还能读到真实数据的原因；
 *  3. 裸名遗留桶：旧版记账键一律剥成裸名，那条历史归「裸名此刻解析到的那条路由」
 *     （见 ownsBareBucket）——同一份历史不能算给两条路由。
 *
 * 带前缀的输入不会走到 3/4：caa-minimax 读不到 ofm-minimax 的任何记录，反之亦然。
 *
 * @param {Map<string, unknown>|Set<string>|null|undefined} map 以 failKey 为键的表或集合。
 * @param {unknown} provider - 任意写法的 provider id。
 * @param {string} model - model id。
 * @param {boolean} [allowBareAlias] - 为 true 时把「裸名键」当作这条路由的配置兜底
 *   （只有 modelConcurrency 这类**用户手写**的表需要：旧版按裸名配过的上限仍要生效）。
 * @returns {string} 该读的键；都没有记录时返回精确键，调用方照常按「没有」处理。
 */
function routeKeyOf(map, provider, model, allowBareAlias) {
  const exact = failKey(provider, model)
  if (map === null || map === undefined || typeof map.has !== 'function') return exact
  if (map.has(exact)) return exact
  const bare = bareProvider(provider)
  const bareKey = bareRouteKey(provider, model)
  // 用户手写的表（并发上限）：裸名键是同名所有路由的**共同别名**。
  // 记账表没有这个口子——那里的裸名桶是历史遗留、来源不纯，只归一条路由（见
  // ownsBareBucket）。这两件事必须分开判：一条 8 是用户给「minimax 这个模型」写的
  // 上限，升级后不该因为解析顺序落到其中一条、让另一条静默回到默认值。
  if (allowBareAlias === true && bareKey !== exact && map.has(bareKey)) return bareKey
  // 裸名桶只归「裸名解析到的那条路由」——历史遗留桶不能同时算给两条路由。
  // 这一级对**带前缀**的调用方同样有效：旧版记账一律剥成裸名，于是 ofm-trae 的历史停在
  // `trae/…` 这个桶里；升级后条目写 ofm-trae、精确键查不到，必须回来认领这份历史，
  // 否则看板上的老模型集体变成「一次都没跑过」（metrics.json 里明明躺着样本）。
  const mayClaimBare = bareKey !== exact && map.has(bareKey) && ownsBareBucket(provider)
  if (mayClaimBare) return bareKey
  if (canonicalProvider(provider) !== bare) return exact
  // 裸 id：先问「它此刻解析到哪条路由」——这比按名字猜准得多。
  const resolvedKey = `${resolveRouteId(provider)}/${normalizeModel(model)}`
  if (resolvedKey !== exact && map.has(resolvedKey)) return resolvedKey
  // 最后一层：按 model 段归一化后逐键比对，认出「同一模型的不同写法」。
  // provider 侧用**严格路由身份**（routeIdentityEquals）而不是 providerEquals：
  // 后者认为裸名与任意前缀等价，于是 `ct-trae` 会读到 `ofm-trae` 的记录——两条不同
  // 账号池、不同额度的路由被一条失败记录拴在一起（「其中一个失败，两个一起失败」）。
  // 严格版只认「同一前缀的同裸名」与「两侧都是裸名」。
  //
  // 这一层只对**裸 id** 的调用方跑。带前缀的查询停在上面那一级是刻意的：旧版界面按
  // 原文模型名落下的键（`ofm-loomy/deepseek-v4.1-flash-1017`）在 Host 这边从来没生效
  // 过，升级时把它认回来等于给这些模型悄悄套上一个很久以前配的数字（线上 caa-modelscope
  // 会从「跟随默认 5」变成 1）。真要清理，走写入口的 prune：用户改一次就只留下新的那把键。
  //
  // 两趟而不是一趟：先认严格路由身份（同一前缀的同裸名、或两侧都是裸名），再（仅
  // allowBareAlias）认用户手写的裸名别名。趟序固定，结果就不依赖 Map 的插入顺序——
  // 一趟宽松匹配时会撞上「先插入的裸名旧写法」，读到的正是被淘汰的那个数。
  const wantModel = normalizeModel(model)
  let bareAliasHit = null
  for (const key of map.keys()) {
    const cut = key.indexOf('/')
    if (cut <= 0) continue
    if (normalizeModel(key.slice(cut + 1)) !== wantModel) continue
    const keyProv = key.slice(0, cut)
    if (routeIdentityEquals(keyProv, provider)) return key
    if (bareAliasHit === null && allowBareAlias === true
      && providerIdentity(keyProv).prefix === '' && providerIdentity(keyProv).bare === bare) bareAliasHit = key
  }
  if (bareAliasHit !== null) return bareAliasHit
  return exact
}

/**
 * 一条失败类记录是否属于「provider/model 指的那条路由」。
 *
 * 记账键永远是**供应商 + 模型名**（见 failKey），而且供应商必须是**具体那一条路由**
 * 的身份：caa-minimax 与 ofm-minimax 是两个插件注册的两条路由，连着两批账号、两套
 * 额度。任一侧失败绝不能牵连另一侧——这正是用户报的「其中一个失败，两个一起失败」。
 *
 * 所以命中只有两条，且都要求 model 相同：
 *
 *  1. **同一身份**：两侧的 canonicalProvider 相等（带前缀时就是严格相等，
 *     caa-minimax ≠ ofm-minimax）。
 *  2. **调用方写的是裸名**（minimax，没指名哪条路由）时按裸名兜底——它指哪条路由
 *     要等 liveProviderIdOf 才定得下来，只认裸名键会让失败的路由立刻又被选中、
 *     再次失败，形成死循环。裸名条目认所有同名路由，是**故意的保守**。
 *
 * 带前缀的调用方**不会**命中裸名记录，也绝不会命中别的前缀：一个好好的模型因为
 * 邻居失败而整天不参与路由，是没有道理的。isFailed / resetFailed / clearKeysOf
 * 三处必须共用这一条判据，否则「界面显示失败但路由照样能选」或反过来。
 *
 * @param {{provider?: unknown, model?: unknown}|null|undefined} record - 失败/临时失败记录。
 * @param {unknown} provider - 查询方给的 provider（任意写法）。
 * @param {string} model - 查询方给的 model。
 * @returns {boolean} 这条记录是否属于该路由。
 */
function failureRecordMatches(record, provider, model) {
  if (record === null || record === undefined) return false
  // model 段按归一化比对（见 route-key.mjs）：`DeepSeek-V4.1-Flash` 与
  // `deepseek-v4.1-flash` 是同一个模型，命中同一条记录。历史记录里存的可能是
  // 未归一化的原始写法，两边都归一化后自然对上。
  if (normalizeModel(record.model) !== normalizeModel(model)) return false
  const want = canonicalProvider(provider)
  if (canonicalProvider(record.provider) === want) return true
  // 带前缀的调用方**只**认自己那条路由：caa-minimax 的失败绝不影响 ofm-minimax，
  // ct-trae 的失败绝不影响 ofm-trae——它们是两批账号、两套额度。
  if (providerIdentity(provider).prefix !== '') return false
  // 裸名调用方：解析成它**此刻指向的那条具体路由**（liveProviderIdOf → 注册表
  // 里的真实 id），只认那条路由的记录。
  //
  // 为什么不能「认所有同名路由」：那会让 ofm-trae 的一条失败把 ct-trae 一起挡住
  // ——两条链路连着不同账号池、不同额度，却因为模型名相同被拴在一起（用户报的
  // 「其中一个失败，两个一起失败」）。
  //
  // 解析不出具体路由时（注册表里没有它、历史上也不唯一）才退回到保守做法：
  // 认所有同名路由——那时「失败后立刻又被选中」的死循环比误伤更糟。
  const resolved = resolveRouteId(provider)
  if (resolved !== want) {
    if (canonicalProvider(record.provider) === resolved) return true
    // 历史记录里存的是裸名：它指的就是解析到的那条路由。
    if (providerIdentity(record.provider).prefix === ''
      && bareProvider(record.provider) === bareProvider(provider)) return true
    return false
  }
  return bareProvider(record.provider) === bareProvider(provider)
}

/**
 * 清掉一条路由在表里的所有记录：同一路由的各种写法（带前缀 / 裸名别名）一起清。
 *
 * 判据是 {@link failureRecordMatches}，与 isFailed 完全同一套：带前缀的写法只清自己
 * 那条（caa-minimax 的记录不会被 ofm-minimax 的「恢复」清掉），裸名写法才连带清同名
 * 路由。用于「用户点恢复」「本轮成功」这类**不该关心具体写成哪种 id** 的清理动作。
 *
 * @param {Map<string, unknown>|null|undefined} map 以 failKey 为键的表。
 * @param {unknown} provider - 任意写法的 provider id。
 * @param {string} model - model id。
 * @returns {number} 清掉的条数。
 */
function clearKeysOf(map, provider, model) {
  if (map === null || map === undefined || typeof map.keys !== 'function') return 0
  let cleared = 0
  for (const key of [...map.keys()]) {
    const cut = key.indexOf('/')
    if (cut <= 0) continue
    const record = { provider: key.slice(0, cut), model: key.slice(cut + 1) }
    if (!failureRecordMatches(record, provider, model)) continue
    map.delete(key)
    cleared += 1
  }
  return cleared
}

/*
 * provider id 的两种视图（换算全部在 provider-prefix.mjs，这里只调用不重算）：
 *
 *  · 真实注册表 id：六个免费渠道插件各有一个前缀（dsh-our-free-model 的 ofm-、
 *    dsh-codearts 的 ca-、dsh-connect-workbuddy 的 cw-、dsh-connect-trae 的 ct-、
 *    @dmh2002/dsh-connect-qoder 的 cq-、dsh-providers-hub（旧名 dsh-codearts-auth）的 caa-），前缀由 llm 门面
 *    加在真实注册表侧，所以宿主看到的是 ofm-qoder / caa-codearts 这种。
 *  · 裸 id：没打门面的插件仍然是裸 id（qoder、trae…），用户配置、groups.json、
 *    分组条目、界面与失败表也一直是裸 id。
 *
 * 选哪个函数的规矩：
 *  · 记账（失败键、并发、容量冷却、速度采样）→ failKey（canonicalProvider 保留前缀，
 *    两个插件的同名路由分开记）；读以 failKey 为键的表 → routeKeyOf（裸条目兜底）；
 *  · 「这个 id 是不是某个渠道」的比较 → providerEquals（裸 id 与自己的前缀等价，
 *    不同插件的前缀互不等价）；
 *  · 下发给 llm / agent.model.select 的真实 id → liveProviderIdOf；
 *  · 展示给用户的渠道名 → bareProvider。
 */
/**
 * 北京时间（Asia/Shanghai，UTC+8）的日期部件；可传偏移后的时刻。
 *
 * 插件所有“当日/截止日/时段”口径统一走这里，**与宿主机器的时区、TZ、LANG
 * 环境变量无关**：以前用 `new Date().toISOString().slice(0,10)`（UTC）与
 * `getFullYear/getHours`（机器本地），二者在东八区晚 20:00 后会分叉——UTC 已
 * 是次日，导致“当日失败”的模型在早上 8 点前失效、上午 8 点前失败又只活 1 小时。
 *
 * 用 Intl 的 formatToParts 而非 `new Date().getHours()`：显式指定 timeZone 才
 * 能保证换机器/改时区后仍是北京时间；`hourCycle:'h23'` 避免 ICU 输出 24 点。
 */
function beijingParts(atMs) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  })
  const out = {}
  for (const p of fmt.formatToParts(atMs === undefined ? new Date() : new Date(atMs))) {
    if (p.type !== 'literal' && p.type !== 'timeZoneName' && p.type !== 'dayPeriod') out[p.type] = Number(p.value)
  }
  return out
}
/** 北京时间的 YYYY-MM-DD */
function beijingDayKey() {
  const p = beijingParts()
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}
/** 北京时间的当前小时 0..23 */
function beijingHour() { return beijingParts().hour }

/**
 * 北京时间的星期几：0=周日 … 6=周六（与 `Date#getDay` 同口径）。
 *
 * 用 `Date.UTC` 反查而不是 `getDay()`：后者读的是机器本地日历日，机器不在
 * UTC+8 时会在北京时间的凌晨/深夜错一天，与「所有时间口径都按北京时间」冲突。
 *
 * @param {number} [atMs] - 要换算的时刻；缺省为当前。
 * @returns {number} 0..6 的星期序数。
 */
function beijingWeekday(atMs) {
  const p = beijingParts(atMs)
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()
}

/**
 * 「当日失败」的日界线小时（北京时间），默认 8 点。
 *
 * 为什么挪到早上 8 点而不是零点：上游额度多按 UTC+8 自然日在 00:00 结算，
 * 深夜失败（额度耗尽、账号全受限）在零点一过就被放行，但那时用户已经睡了
 * ——放行毫无意义，只是让模型在凌晨低谷里被反复重试。挪到 8 点后，一个使
 * 用夜里的失败会一直挡到早上，正好交给用户醒来时决定换谁。
 *
 * 这不是「让惩罚时长恒定」：无论日界线在 8 点还是 0 点，失败时刻距下次重置
 * 都从几分钟到近 24 小时不等（8 点口径下 08:01 失败挡 23.98h、次日 07:54
 * 失败只挡 0.1h）。
 *
 * 改这个值只需改 cordis.yml，Loader 会带新 config 重新 apply，无需重启。
 */
const DEFAULT_FAIL_RESET_HOUR = 8
/**
 * 日界线的分钟部分，默认 0 分。
 *
 * 日界线只用「整点」时，想把重置挪到 09:30 就做不到；而失败往往集中在某个
 * 时段（例如上游额度在 09:00 前后结算完），分钟精度的差别就是「挡到 9 点」
 * 与「挡到 9:30」的差别。缺省 0 分与旧行为完全一致。
 */
const DEFAULT_FAIL_RESET_MINUTE = 0

/**
 * 「当日失败」的**软有效期出厂值**（毫秒）：一条失败记录最多把模型挡这么久。
 *
 * ## 出厂值是 0：无软有效期
 *
 * 0 表示「当日失败」一律挡到**日界**（与额度耗尽同一口径，`until` 落 null）——插件不会
 * 自己推翻「这个模型今天失败了」这个结论。失败记录只由三件事清掉：日界线、用户手动
 * 「恢复」、会话成功跑完一轮（`agent/turn-stopping`）。后台探测自愈是另一个开关
 * （`failedSelfHeal`，出厂也关着），与这里无关。
 *
 * ## 为什么还留一个可配的正数
 *
 * 「当日失败」是运行时结论：某一轮这个模型真的失败了，先把它挡在路由之外，免得同一轮里
 * 反复选中它、反复烧上游。但它有个**死结**——模型一旦被记成失败就不再参与路由，于是它
 * **再也没有机会成功一轮**，而「成功一轮」恰恰是清除记录的正常途径。上游额度、账号池、
 * 本机链路都可能在**分钟级**恢复（额度刷新、限流解禁、账号冷却结束、本机进程重启），所以
 * 想要「挡一会儿就自动放行」的用户可以用 `config.softFailTtlMs` 配一个正数（例如 30 分钟
 * = `1800000`），到期自动回到候选；它与自愈巡检互补，不是重复。
 *
 * 额度耗尽这类**需要人工介入**的失败（余额、积分、订阅）不受它约束：它们的 `until` 恒为
 * null，照旧挡住到日界，等用户换号或充值。
 */
const SOFT_FAIL_TTL_MS = 0

/**
 * 表达「本机链路/中间层挂了」的机器码。
 *
 * 与 REQUEST_REJECTED_CODES 并列的第三类失败：模型没坏、请求也没坏，是本机到
 * 账号池之间的那一段路断了（压缩旁路没起来、上游连接被拒、socket 半开）。
 * 处置见 {@link isLocalInfraFailure}。
 *
 * 放在模块层（而不是 apply 闭包里）：启动时的历史失败迁移会用到它，那段代码在
 * 闭包里这些常量初始化**之前**就跑（TDZ）。
 */
const INFRA_FAILURE_CODES = new Set([
  'NETWORK',
  'TRANSPORT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'FETCH_FAILED',
  'LOCAL_INFRA',
])

/**
 * 不走 Our Free Model 同模型换号的 provider，默认只有 codearts。
 *
 * 为什么需要名单：Our Free Model 的账号池是**按 provider 字符串**存账号的持久
 * 表（channel-pack 的 state.json），某个渠道从该插件退役后，它的账号条目仍留
 * 在表里。只看「池里有这个 provider 的账号」就当作它的模型，会把别的插件的
 * 失败误判成「换号重试」：冷却一个本次请求根本没用到的账号，并且挡掉了本该
 * 发生的分组路由。
 *
 * codearts 就是这种情形：供应商由 dsh-codearts 提供，账号也由它自己的账号池
 * （.codearts-accounts.json）管理；Our Free Model 2.5.9 已没有该渠道，但池里
 * 留着历史账号，于是 429 soft_rate 被当成换号处理（failureLog 的
 * outcome=account-handoff）。
 *
 * 为什么用配置而不是「查该 provider 是否由 Our Free Model 注册」：池没有暴露
 * provider 归属的接口，渠道清单又随 Our Free Model 版本变化，写死一份「它的
 * 渠道」名单同样会过期。想把某个 provider 交回换号流程，把它从这份名单里去掉
 * 即可；空数组表示不排除任何 provider。
 */
const DEFAULT_OFM_HANDOFF_EXCLUDE_PROVIDERS = ['codearts']
/**
 * dsh-our-free-model 的 provider 前缀（与 FREE_CHANNELS 里那条一致）。
 *
 * 换号是它自己的能力，只对它自己的命名空间成立：裸 id（未打门面）或 ofm- 前缀。
 * ca-codearts / caa-codearts 这类别的插件注册的路由即使裸名同名，也不能进它的池。
 */
const OFM_PROVIDER_PREFIX = 'ofm-'

/**
 * 「当日」= 北京时间以日界线（当天第几分钟）为起点的日期。
 *
 * 实现：先把时刻往回拨 `boundaryMinutes` 分钟，再按北京时间取日期。Asia/Shanghai
 * 无夏令时，拨固定分钟数不会跨 DST 跳变，因此结果恰是「日界线平移后的日期」；
 * 用 `Date.UTC` 拼时间戳会引入本机时区误差，故不这么做。
 * 失败标记、当日计数、`/status` 的当日过滤都用它。
 *
 * @param {number} boundaryMinutes - 日界线在当天的第几分钟（0..1439）。
 * @returns {string} 平移后的北京时间日期 `YYYY-MM-DD`。
 */
function failDayKey(boundaryMinutes) {
  const p = beijingParts(Date.now() - boundaryMinutes * 60_000)
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}
/**
 * 日界线的小时视图：分钟数 → 北京时间整点（0..23）。
 * @param {number} boundaryMinutes - 日界线在当天的第几分钟。
 * @returns {number} 0..23 的小时。
 */
function resetHourOf(boundaryMinutes) { return Math.floor(boundaryMinutes / 60) }

/* ============ 切换记录：只进会话 UI，不进上下文 ============ */
//
// 每次切换写一条 plugin record（`plugin:model-failover/switch`）。它是带
// `ignorable: true` 的**非 surface** 事件：落日志、随 fork/resume 保留、宿主照常经
// session/event 转发给浏览器，但永远不会进 model-visible surface —— 既不占上下文，
// 也不会被投影成任何消息。会话里那张卡片由 client.js 注册的 conversation node
// definition 渲染（ui-chat 的 unknown fallback 只认 append-surface 事件，不注册就没有）。
//
// `appendPluginRecord` 从 `@deepseek-ai/dsh-session-store` 导出，而插件目录不在宿主的
// node_modules 解析链上，所以按候选路径动态 import，并用 `session instanceof mod.Session`
// 确认拿到的是**宿主正在用的那一份模块实例**：两份实例各有各的私有字段品牌，跨实例
// 调用 `session.#appendRecord` 会直接抛 TypeError。都匹配不上就不写记录——只丢 UI
// 卡片，切换本身照常。
const SWITCH_RECORD_TYPE = 'plugin:model-failover/switch'
/** 命中宿主实例后的 appendPluginRecord；null 表示已确认找不到。 */
let switchRecordAppender = null
/** 找不到宿主实例的次数：前几次允许重试（会话可能还没就绪），之后不再试。 */
let switchRecordMisses = 0
/** 只警告一次，别每次切换刷日志。 */
let switchRecordWarned = false
const SWITCH_RECORD_MAX_MISSES = 3

/**
 * 找到宿主正在用的 session-store 模块实例里的 appendPluginRecord。
 *
 * @param {object} session - 该会话的 Session 实例（用来比对模块实例）。
 * @returns {Promise<((session: object, type: string, data: object) => unknown) | null>} 写入函数；找不到返回 null。
 */
async function resolveSwitchRecordAppender(session) {
  if (switchRecordAppender !== null) return switchRecordAppender
  if (switchRecordMisses >= SWITCH_RECORD_MAX_MISSES) return null
  const bases = [import.meta.url]
  for (const candidate of [join(process.cwd(), 'noop.js'), process.argv[1]]) {
    if (typeof candidate !== 'string' || candidate === '') continue
    try { bases.push(pathToFileURL(candidate).href) } catch { /* 非法路径：跳过这一处 */ }
  }
  const packageDirs = []
  for (const base of bases) {
    try {
      packageDirs.push(dirname(createRequire(base).resolve('@deepseek-ai/dsh-session-store/package.json')))
    } catch { /* 这一处解析不到不代表别处没有 */ }
  }
  const dshHome = process.env['DSH_HOME']
  if (typeof dshHome === 'string' && dshHome !== '') {
    for (const profile of ['web', 'desktop', 'headless']) {
      const dir = join(dshHome, 'profiles', profile, 'node_modules', '@deepseek-ai', 'dsh-session-store')
      if (existsSync(dir)) packageDirs.push(dir)
    }
  }
  for (const dir of packageDirs) {
    // lib 是产物面、src 是源码面（`pnpm dsh` 走 tsx 时宿主加载的是 src），两份都试。
    for (const entry of ['lib/index.js', 'src/index.ts']) {
      const file = join(dir, entry)
      if (!existsSync(file)) continue
      let mod
      try { mod = await import(pathToFileURL(file).href) } catch { continue }
      const append = mod?.appendPluginRecord
      const SessionClass = mod?.Session
      if (typeof append !== 'function' || typeof SessionClass !== 'function') continue
      // 不是宿主用的那一份实例：私有字段品牌对不上，调用只会抛错。
      if (!(session instanceof SessionClass)) continue
      switchRecordAppender = append
      return append
    }
  }
  switchRecordMisses += 1
  return null
}

/**
 * 本插件写进 `BILLION_CONTEXT_ATTACH` 的值，以及接管之前的原值。
 *
 * 必须记在**模块级**（跨挂载），不能记在 `apply()` 里：插件被重载时，旧挂载的
 * `void stopBiliPoolNow()` 是不等待的，它可能还没跑到「还原环境变量」那一步，新挂载
 * 就已经在同一个端口上起路由了。新挂载若把那条**已经没人听**的宣告当成「原值」收下，
 * 绑定失败时又原样还回去，bili 就会一直守着一个死 origin——而它对「显式附着目标不可达」
 * 的处理是**不再派生兜底实例**，模型流量于是整片直连/不压缩。真机 2026-12-11 09:33
 * 就是这个形状：5 条 lane 在 09:32:56 被旧挂载停掉，路由再没起来。
 *
 * `null` 表示当前不持有任何宣告。
 */
let ownedAttachValue = null
/** @type {string|undefined} 接管之前环境里的原值；undefined = 原本没有这个变量。 */
let ownedAttachPrevious = null

export function apply(ctx, config = {}) {
  // cordis core 4.0.0-rc.12（dsh 0.2.2-rc.3）把 ctx.root 实例属性改成了
  // ctx[Context.root] = ctx[Symbol.for('cordis.root')]。仓库外插件仍用旧写法时
  // 会抛 "cannot get property \"root\" without inject" —— 本次正是它打断了
  // llm 前缀门面，四个免费渠道整批 pending、零 provider。这里恢复一个只读
  // 别名作为兼容垫片：context.ts 的 extend() 用 Object.create 原型继承，root
  // 实例上的属性对所有子 context（含 isolate realm）可见；reflect.ts 的 Proxy
  // 对普通字符串属性走 Reflect.has(target, ...) 命中它。rc.2 及更早本来就有
  // root，守卫会跳过，跨版本幂等。
  // 注意：这不是修根因。门面自身已改用 ctx[Context.root]；此垫片只用于兜住
  // 尚未适配的第三方插件（例如 dsh-mnemon 的同款报错）。
  try {
    const rootCtx = ctx[Symbol.for('cordis.root')]
    if (rootCtx && !('root' in rootCtx)) {
      Object.defineProperty(rootCtx, 'root', { get: () => rootCtx, configurable: true })
    }
  } catch (error) {
    try { ctx.logger.warn('[model-failover] 恢复 ctx.root 兼容别名失败', error) } catch {}
  }
  const dataDir = typeof config.dataDir === 'string' && config.dataDir.trim()
    ? config.dataDir
    : join(process.env['DSH_HOME'] || join(homedir(), '.dsh'), DATA_DIR_DEFAULT)
  try { mkdirSync(dataDir, { recursive: true }) } catch {}

  // 「当日失败」日界线（北京时间）：缺省 8 点整。非法值回退默认值——
  // 这个值只影响重置时刻，配错不该让插件起不来。
  //
  // 出厂值分两半：`failResetHour`（0..23 整点）与 `failResetMinute`（0..59 分，
  // 缺省 0）。拆成两个键而不是一个 "HH:MM" 字符串，是为了让旧配置里的
  // `failResetHour: 9` 原样继续有效，不需要迁移。
  const failResetHourRaw = config.failResetHour
  const configFailResetHour = (typeof failResetHourRaw === 'number' && Number.isInteger(failResetHourRaw) && failResetHourRaw >= 0 && failResetHourRaw <= 23)
    ? failResetHourRaw
    : DEFAULT_FAIL_RESET_HOUR
  if (failResetHourRaw !== undefined && configFailResetHour === DEFAULT_FAIL_RESET_HOUR && failResetHourRaw !== DEFAULT_FAIL_RESET_HOUR) {
    ctx.logger.warn(`[model-failover] config.failResetHour=${JSON.stringify(failResetHourRaw)} 非法（需 0..23 整数），回退 ${DEFAULT_FAIL_RESET_HOUR}`)
  }
  const failResetMinuteRaw = config.failResetMinute
  const configFailResetMinute = (typeof failResetMinuteRaw === 'number' && Number.isInteger(failResetMinuteRaw) && failResetMinuteRaw >= 0 && failResetMinuteRaw <= 59)
    ? failResetMinuteRaw
    : DEFAULT_FAIL_RESET_MINUTE
  if (failResetMinuteRaw !== undefined && configFailResetMinute === DEFAULT_FAIL_RESET_MINUTE && failResetMinuteRaw !== DEFAULT_FAIL_RESET_MINUTE) {
    ctx.logger.warn(`[model-failover] config.failResetMinute=${JSON.stringify(failResetMinuteRaw)} 非法（需 0..59 整数），回退 ${DEFAULT_FAIL_RESET_MINUTE}`)
  }
  /**
   * 生效的日界线：设置页改过就用存下的（settings.failResetAt），否则跟随 config。
   * 存 `{hour, minute}` 而不是分钟数：界面输入的就是时/分，落盘后一眼可读。
   * @type {{hour: number, minute: number}}
   */
  let failResetAt = { hour: configFailResetHour, minute: configFailResetMinute }
  // 不走 Our Free Model 换号的 provider（见 DEFAULT_OFM_HANDOFF_EXCLUDE_PROVIDERS）。
  // 非法值回退默认名单：名单只决定「先换号还是先换模型」，配错不该让插件起不来，
  // 但也不能因为一个手写的错值把 codearts 重新卷回换号流程。
  const ofmExcludeRaw = config.ofmHandoffExcludeProviders
  const ofmExcludeValid = Array.isArray(ofmExcludeRaw) && ofmExcludeRaw.every(v => typeof v === 'string' && v.trim())
  const ofmExcludeList = ofmExcludeValid ? ofmExcludeRaw.map(v => v.trim()) : DEFAULT_OFM_HANDOFF_EXCLUDE_PROVIDERS
  if (ofmExcludeRaw !== undefined && !ofmExcludeValid) {
    ctx.logger.warn(`[model-failover] config.ofmHandoffExcludeProviders=${JSON.stringify(ofmExcludeRaw)} 非法（需字符串数组），回退 ${JSON.stringify(DEFAULT_OFM_HANDOFF_EXCLUDE_PROVIDERS)}`)
  }
  const ofmHandoffExcludedProviders = new Set(ofmExcludeList)
  /** 每个被排除的 provider 只提示一次，避免每次失败都刷一行日志 */
  const ofmHandoffExcludedWarned = new Set()

  // 账号换号总开关（见 handoffToFreeModelAccount）。
  //
  // **默认关**：换号要读渠道插件的账号池、按渠道写池级冷却标记，是跨插件的兼容
  // 路径——渠道插件自己在运行时就会换号（WorkBuddy 报「积分已耗尽，已改用池中另
  // 一个账号回答」时，本插件从头到尾没参与），两条路径同时动手只会互相抵消：本插件
  // 把刚失败的账号写进冷却，渠道插件那边本来还能用的号也被挡掉一整天。
  // 关掉后失败直接交给分组路由换模型，处置单一、可预测。
  // 打开（ofmAccountHandoff: true）即恢复旧行为，池与积分的读取逻辑仍原样保留。
  //
  // 这里只是**出厂值**：设置页上的开关存在 settings.json 的 ofmAccountHandoff，
  // null 表示没覆盖过、跟随 config。生效值在 settings 读盘后算。
  const configAccountHandoff = config.ofmAccountHandoff === true
  /** 生效值：settings.json 里的覆盖优先，null/缺省时等于 configAccountHandoff（见下方读盘后那一段） */
  let ofmAccountHandoff = configAccountHandoff

  // 会话没跑完就收尾时也换模型（见 handleTurnEnd）。
  //
  // 覆盖的不是「模型坏了」，而是「这一轮没结果」：输出撞上 token 上限被截断、
  // 思考陷入病态重复被中止、上游把这一轮中断。这些时候模型本身没错，原地重试
  // （llm-error-retry 对病态重复配的是 5s×5）只会再烧一遍同样的思考，用户的
  // 体感是「会话停了，得自己敲继续」。所以让分组路由换一个模型把话说完。
  //
  // 用户按停止不走这条路：那是人的决定，自动换模型续跑等于否决它（见 handleTurnEnd）。
  // 出厂值只在这里；设置页的开关存 settings.json 的 ofmSwitchOnTurnEnd，null = 跟随 config。
  const configSwitchOnTurnEnd = config.ofmSwitchOnTurnEnd !== false
  /** 生效值：settings.json 里的覆盖优先，null/缺省时等于 configSwitchOnTurnEnd */
  let ofmSwitchOnTurnEnd = configSwitchOnTurnEnd

  // 「当日失败」的**自动自愈**（后台探测巡检）总开关。
  //
  // 巡检会主动往上游发最小探测请求，探通就把失败记录清掉、模型立刻回到路由候选。
  // 这对「上游早就恢复」的模型是好事，但代价是插件会**自己推翻「当日失败」这个结论**，
  // 而且每次探测都在打上游（额度、账号池冷却、限流都可能被它搅动）。
  //
  // 出厂默认**关闭**：失败记录怎么清由用户说了算——手动「恢复」、「立即探测并放行」、
  // 或等日界/软有效期。设置页的开关存 settings.json 的 failedSelfHeal，
  // null = 跟随 config 的出厂值（ofmFailedSelfHeal）。
  const configFailedSelfHeal = config.ofmFailedSelfHeal === true
  /** 生效值：settings.json 里的覆盖优先，null/缺省时等于 configFailedSelfHeal */
  let failedSelfHeal = configFailedSelfHeal

  // 「当日失败」的**软有效期**：非额度耗尽的失败（含手动标记）挡住模型多久后自动回到候选。
  //
  // 出厂 **0 = 无软有效期**（SOFT_FAIL_TTL_MS）：失败一律挡到日界，插件不会自己推翻
  // 「这个模型今天失败了」的结论。`config.softFailTtlMs` 可调：
  //  · 缺省 / **0** = 无软有效期：一律挡到日界，与额度耗尽同一口径（`until` 落 null），
  //    已经记下的那些带到期时刻的记录也按「一直挡住」算（见 isFailureRecordLive）；
  //  · 1..86400000 = 该毫秒数到期后自动回到候选（例如 1800000 = 30 分钟）。
  // 非法值（负数、小数、非数字、超出上限）回退出厂值并告警——配错不该让插件起不来。
  const softFailTtlRaw = config.softFailTtlMs
  const softFailTtlMs = (typeof softFailTtlRaw === 'number' && Number.isInteger(softFailTtlRaw)
    && softFailTtlRaw >= 0 && softFailTtlRaw <= 86_400_000)
    ? softFailTtlRaw
    : SOFT_FAIL_TTL_MS
  if (softFailTtlRaw !== undefined && softFailTtlMs !== softFailTtlRaw) {
    ctx.logger.warn(`[model-failover] config.softFailTtlMs=${JSON.stringify(softFailTtlRaw)} 非法（需 0..86400000 的整数），回退 ${SOFT_FAIL_TTL_MS}`)
  }

  // 「在跑的请求正常收尾就自愈」模式（`config.inflightSuccessSelfHeal`，出厂**开**）。
  //
  // 模型被记成「当日失败」之后，如果有**同一条路由上正在跑的请求正常跑完了**（别的会话的
  // 在飞请求、摘要/标题这类辅助调用、局域网转发的那条腿、测速），那就是现成的证据：
  // 模型此刻是好的，那条记录不该继续挡着它。于是立刻放行，不必等日界、不必手动恢复、
  // 也不必发探测请求。
  //
  // 与另两条自愈路径的区别：
  //  · `agent/turn-stopping`：会话自己成功跑完一轮才清，只覆盖该会话用的那个模型；
  //  · `failedSelfHeal`（探测巡检）：主动往上游发最小请求，探通才放行，出厂关着；
  //  · 这里：不出任何额外请求，只认**已经在跑**的那条流正常收尾。
  // 出厂开：它不花任何额外上游请求，只是把「已经在跑的请求跑通了」这个现成证据用上；
  // 不想让插件自己放行失败记录的，写 `inflightSuccessSelfHeal: false` 或在设置页关掉。
  const configInflightSuccessSelfHeal = config.inflightSuccessSelfHeal !== false
  /** 生效值：settings.json 里的覆盖优先，null/缺省时等于 configInflightSuccessSelfHeal */
  let inflightSuccessSelfHeal = configInflightSuccessSelfHeal
  // 退化的模型冷却多久（毫秒）：病态重复、撞输出上限的模型在这段时间里不参与路由。
  // 不是当日失败——它们换个提示词还能用，停用到日界太重（撞一次长回答就废一天）。
  // 0 表示只换走、不冷却（下一轮可能又选回它）。
  const ofmDegenerateCooldownRaw = config.ofmDegenerateCooldownMs
  const ofmDegenerateCooldownMs = (typeof ofmDegenerateCooldownRaw === 'number' && Number.isInteger(ofmDegenerateCooldownRaw)
    && ofmDegenerateCooldownRaw >= 0 && ofmDegenerateCooldownRaw <= 86_400_000)
    ? ofmDegenerateCooldownRaw
    : 600_000
  if (ofmDegenerateCooldownRaw !== undefined && ofmDegenerateCooldownMs !== ofmDegenerateCooldownRaw) {
    ctx.logger.warn(`[model-failover] config.ofmDegenerateCooldownMs=${JSON.stringify(ofmDegenerateCooldownRaw)} 非法（需 0..86400000 的整数），回退 600000`)
  }
  // 换号时读渠道积分（见 handoffToFreeModelAccount 的积分段）。只在换号开着时才
  // 有意义；换号本身关了，这里的取值不影响任何路径。默认开。
  const ofmCreditSkip = config.ofmCreditSkip !== false
  // 查一次积分的超时。渠道包是逐账号顺序打上游的（见 pack.js 的 collectCreditBalances），
  // 账号多的渠道会到秒级；8s 足够覆盖实测的 minimax（5 账号 791ms），又不至于把
  // 一次换号拖成用户可感的等待。
  const ofmCreditProbeTimeoutRaw = config.ofmCreditProbeTimeoutMs
  const ofmCreditProbeTimeoutMs = (typeof ofmCreditProbeTimeoutRaw === 'number' && Number.isInteger(ofmCreditProbeTimeoutRaw)
    && ofmCreditProbeTimeoutRaw >= 1000 && ofmCreditProbeTimeoutRaw <= 60_000)
    ? ofmCreditProbeTimeoutRaw
    : 8000
  if (ofmCreditProbeTimeoutRaw !== undefined && ofmCreditProbeTimeoutMs !== ofmCreditProbeTimeoutRaw) {
    ctx.logger.warn(`[model-failover] config.ofmCreditProbeTimeoutMs=${JSON.stringify(ofmCreditProbeTimeoutRaw)} 非法（需 1000..60000 的整数），回退 8000`)
  }
  // 积分缓存时长：一次失败换号可能连着触发几次判定，缓存挡住重复打上游。
  // 0 表示每次都重新查（排查用）。
  const ofmCreditCacheRaw = config.ofmCreditCacheMs
  const ofmCreditCacheMs = (typeof ofmCreditCacheRaw === 'number' && Number.isInteger(ofmCreditCacheRaw)
    && ofmCreditCacheRaw >= 0 && ofmCreditCacheRaw <= 600_000)
    ? ofmCreditCacheRaw
    : 60_000
  if (ofmCreditCacheRaw !== undefined && ofmCreditCacheMs !== ofmCreditCacheRaw) {
    ctx.logger.warn(`[model-failover] config.ofmCreditCacheMs=${JSON.stringify(ofmCreditCacheRaw)} 非法（需 0..600000 的整数），回退 60000`)
  }

  // 绕过压缩代理的 provider（见文件头「压缩旁路」）。非法值回退默认名单：
  // 它只决定「谁被降为兜底候选」，配错不该让插件起不来。
  const uncompressedRaw = config.uncompressedProviders
  const uncompressedValid = Array.isArray(uncompressedRaw) && uncompressedRaw.every(v => typeof v === 'string' && v.trim())
  const uncompressedList = uncompressedValid ? uncompressedRaw.map(v => v.trim()) : DEFAULT_UNCOMPRESSED_PROVIDERS
  if (uncompressedRaw !== undefined && !uncompressedValid) {
    ctx.logger.warn(`[model-failover] config.uncompressedProviders=${JSON.stringify(uncompressedRaw)} 非法（需字符串数组），回退 ${JSON.stringify(DEFAULT_UNCOMPRESSED_PROVIDERS)}`)
  }
  const uncompressedProviders = new Set(uncompressedList)

  /**
   * 把裸 provider id 解析成「llm 注册表此刻真正在用的 id」。
   *
   * 为什么需要它：六个免费渠道插件各有一个前缀（ofm- / ca- / cw- / ct- / cq- / caa-），
   * 由 llm 门面加在真实注册表侧，所以宿主 llm 上叫 ofm-qoder / caa-codearts 这种；
   * 而用户配置、groups.json、界面上一直是裸 id。写进 agent.model.select() 的必须是
   * 注册表认识的那个 id，否则宿主在 prepareCall 阶段报 NO_ADAPTER。
   *
   * 解析顺序：
   *  1. 入参本身就在注册表里 → 原样用（已经是真实 id，或这个插件没打门面）；
   *  2. 它的裸名在注册表里 → 用裸 id（该渠道不是经门面注册的，本来就该用裸 id）；
   *  3. 按 PROVIDER_PREFIXES 顺序试 `前缀 + 裸名`，第一个命中的即真实 id。顺序就是
   *     免费渠道卡片顺序，所以 ofm-qoder 与 caa-qoder 同时在线时裸 'qoder' 解析到
   *     ofm-qoder（Our Free Model 排第一张卡）；
   *  4. 都不命中 → 原样返回，让宿主自己报「没有 adapter」。
   *
   * 取不到 llm 服务或它没有 listProviders 时同样原样返回入参：那条路径本来就会自己
   * 报「llm 不可用」，不该在这里制造第二种失败。
   *
   * @param {unknown} provider 裸 id 或已经是真实 id 的 provider。
   * @returns {string} 注册表里此刻在用的 provider id。
   */
  function liveProviderIdOf(provider) {
    const raw = String(provider ?? '')
    if (!raw) return raw
    const bare = bareProvider(raw)
    let ids
    try {
      const llm = ctx.get('llm')
      if (!llm || typeof llm.listProviders !== 'function') return raw
      ids = new Set((llm.listProviders() ?? []).map(p => String(p?.id ?? '')).filter(Boolean))
    } catch {
      return raw
    }
    if (ids.has(raw)) return raw
    if (ids.has(bare)) return bare
    for (const prefix of PROVIDER_PREFIXES) {
      const candidate = prefix + bare
      if (ids.has(candidate)) return candidate
    }
    return raw
  }

  // 让 routeKeyOf 能问「这个裸 id 此刻解析到哪条路由」：它要读到的桶与路由实际打出去的
  // 那条一致，否则看板一行读到的样本属于另一条链路。
  liveRouteOf = (id) => canonicalProvider(liveProviderIdOf(id))

  /**
   * 看板行 / 模型清单的去重键：**同一条路由**的各种写法合成一行，不同路由各一行。
   *
   * 与 failKey 的区别只在裸名条目上：`{provider:'qoder'}` 与 `{provider:'ofm-qoder'}`
   * 指的是同一条路由（裸 id 由 liveProviderIdOf 解析到门面注册的那条），必须并成一行，
   * 否则同一批样本会被算两次；而 caa-minimax 与 ofm-minimax 是两条路由，必须分开。
   *
   * 解析不出前缀时（没装门面、注册表里就是裸名）原样返回，等价于 failKey。
   *
   * @param {unknown} provider - 分组条目里的 provider 原文。
   * @param {string} model - model id。
   * @returns {string} 这一行的身份键。
   */
  function rowKeyOf(provider, model) {
    const resolved = String(provider ?? '') === '' ? '' : resolveRouteId(provider)
    // model 段归一化：与 failKey 同一口径，否则同一个物理模型因写法不同在看板上出
    // 两行（其中一行显示「正常」、另一行显示「当日失败」），并发上限也写不进同一把锁。
    return `${resolved}/${normalizeModel(model)}`
  }

  /** 压缩旁路守卫：关掉后这些 provider 仍按原优先级参与路由 */
  const compactionGuardRaw = config.compactionGuard
  const compactionGuard = typeof compactionGuardRaw === 'boolean' ? compactionGuardRaw : true
  if (compactionGuardRaw !== undefined && typeof compactionGuardRaw !== 'boolean') {
    ctx.logger.warn(`[model-failover] config.compactionGuard=${JSON.stringify(compactionGuardRaw)} 非法（需布尔值），回退 true`)
  }
  /** 每个被降级的 provider 只提示一次，避免每次挑选候选都刷日志 */
  const uncompressedWarned = new Set()

  // qoder 压缩 shim：把 WASM 加密请求换成明文 OpenAI 请求，先经 bili 压缩，
  // 再由本机转发层重新加密发往上游（见 qoder-compress-shim.mjs）。默认关闭：
  // 它依赖 dsh-providers-hub（旧名 dsh-codearts-auth）的内部模块，装不上时只告警、不影响其它功能。
  const qoderShimRaw = config.qoderShim
  const qoderShimEnabled = typeof qoderShimRaw === 'boolean' ? qoderShimRaw : false
  if (qoderShimRaw !== undefined && typeof qoderShimRaw !== 'boolean') {
    ctx.logger.warn(`[model-failover] config.qoderShim=${JSON.stringify(qoderShimRaw)} 非法（需布尔值），回退 false`)
  }
  const qoderShimPortRaw = config.qoderShimPort
  const qoderShimPort = Number.isInteger(qoderShimPortRaw) && qoderShimPortRaw > 0 && qoderShimPortRaw < 65536 ? qoderShimPortRaw : 47001
  if (qoderShimPortRaw !== undefined && qoderShimPort !== qoderShimPortRaw) {
    ctx.logger.warn(`[model-failover] config.qoderShimPort=${JSON.stringify(qoderShimPortRaw)} 非法（需 1..65535 整数），回退 47001`)
  }
  const qoderShimWasmPath = typeof config.qoderShimWasmPath === 'string' && config.qoderShimWasmPath.trim() ? config.qoderShimWasmPath.trim() : undefined

  // 局域网网关：把路由分组以 OpenAI 兼容接口开放给局域网（见 lan-gateway.mjs）。
  // 出厂关闭：它把模型能力暴露到本机之外，属于用户显式打开的功能。
  const lanGatewayRaw = config.lanGateway
  const lanGatewayConfigEnabled = typeof lanGatewayRaw === 'boolean' ? lanGatewayRaw : false
  if (lanGatewayRaw !== undefined && typeof lanGatewayRaw !== 'boolean') {
    ctx.logger.warn(`[model-failover] config.lanGateway=${JSON.stringify(lanGatewayRaw)} 非法（需布尔值），回退 false`)
  }
  // 端口默认 47021：与 qoder shim（47001）、trae shim（47011）同段且不冲突。
  const lanPortRaw = config.lanGatewayPort
  const lanGatewayConfigPort = Number.isInteger(lanPortRaw) && lanPortRaw > 0 && lanPortRaw < 65536 ? lanPortRaw : 47021
  if (lanPortRaw !== undefined && lanGatewayConfigPort !== lanPortRaw) {
    ctx.logger.warn(`[model-failover] config.lanGatewayPort=${JSON.stringify(lanPortRaw)} 非法（需 1..65535 整数），回退 47021`)
  }
  // 局域网网关的 CORS：默认 null = 一个 CORS 头都不回，浏览器里任意网页读不到响应。
  // 只有用户显式写出允许来源（或 '*' 明确要求对公网网页开放）时才回 CORS 头。
  const lanCorsRaw = config.lanCorsOrigin
  const lanCorsOrigin = typeof lanCorsRaw === 'string' && lanCorsRaw.trim() ? lanCorsRaw.trim() : null
  if (lanCorsRaw !== undefined && lanCorsRaw !== null && (typeof lanCorsRaw !== 'string' || !lanCorsRaw.trim())) {
    ctx.logger.warn(`[model-failover] config.lanCorsOrigin=${JSON.stringify(lanCorsRaw)} 非法（需非空字符串，例如 http://localhost:3000），已按「不发 CORS 头」处理`)
  }
  // 网关发 system 提示时，哪些 provider 只认用户轮（见 DEFAULT_SYSTEM_AS_USER_PROVIDERS）。
  // 写裸 id：候选在注册表里叫 ofm-qoder / cq-qoder，判据会先剥前缀再比。
  const systemAsUserRaw = config.lanSystemAsUserProviders
  const systemAsUserValid = Array.isArray(systemAsUserRaw) && systemAsUserRaw.every(v => typeof v === 'string' && v.trim())
  const systemAsUserList = systemAsUserValid ? systemAsUserRaw.map(v => v.trim()) : DEFAULT_SYSTEM_AS_USER_PROVIDERS
  if (systemAsUserRaw !== undefined && !systemAsUserValid) {
    ctx.logger.warn(`[model-failover] config.lanSystemAsUserProviders=${JSON.stringify(systemAsUserRaw)} 非法（需字符串数组），回退 ${JSON.stringify(DEFAULT_SYSTEM_AS_USER_PROVIDERS)}`)
  }
  const systemAsUserProviders = new Set(systemAsUserList)

  // trae 压缩 shim：默认**开启**（装不上时只告警，TRAE 照常直发、功能不降级）。
  // 与 qoder shim 不同，它不依赖任何第三方内部模块，只需要 llm 注册表里有一个活 adapter。
  const traeShimRaw = config.traeShim
  const traeShimEnabled = typeof traeShimRaw === 'boolean' ? traeShimRaw : true
  if (traeShimRaw !== undefined && typeof traeShimRaw !== 'boolean') {
    ctx.logger.warn(`[model-failover] config.traeShim=${JSON.stringify(traeShimRaw)} 非法（需布尔值），回退 true`)
  }
  const traeShimPortRaw = config.traeShimPort
  const traeShimPort = Number.isInteger(traeShimPortRaw) && traeShimPortRaw > 0 && traeShimPortRaw < 65536 ? traeShimPortRaw : 47011
  if (traeShimPortRaw !== undefined && traeShimPort !== traeShimPortRaw) {
    ctx.logger.warn(`[model-failover] config.traeShimPort=${JSON.stringify(traeShimPortRaw)} 非法（需 1..65535 整数），回退 47011`)
  }

  // 豆包压缩 shim：默认**开启**（与 trae 同理，装不上只告警，豆包照常直发）。
  // 只依赖 llm 注册表里一个活 adapter，不碰任何第三方内部模块。
  const doubaoShimRaw = config.doubaoShim
  const doubaoShimEnabled = typeof doubaoShimRaw === 'boolean' ? doubaoShimRaw : true
  if (doubaoShimRaw !== undefined && typeof doubaoShimRaw !== 'boolean') {
    ctx.logger.warn(`[model-failover] config.doubaoShim=${JSON.stringify(doubaoShimRaw)} 非法（需布尔值），回退 true`)
  }
  const doubaoShimPortRaw = config.doubaoShimPort
  const doubaoShimPort = Number.isInteger(doubaoShimPortRaw) && doubaoShimPortRaw > 0 && doubaoShimPortRaw < 65536 ? doubaoShimPortRaw : 47031
  if (doubaoShimPortRaw !== undefined && doubaoShimPort !== doubaoShimPortRaw) {
    ctx.logger.warn(`[model-failover] config.doubaoShimPort=${JSON.stringify(doubaoShimPortRaw)} 非法（需 1..65535 整数），回退 47031`)
  }

  // Anthropic 协议兼容层：默认**开启**（装不上只告警，请求照常直发）。
  // 只依赖 llm 注册表里 adapter 的取 fetcher 接缝，不碰任何第三方内部模块。
  // 旧键 minimaxShim* 继续认（这一层最早是为 minimax 写的）。
  const anthropicShimRaw = config.anthropicShim !== undefined ? config.anthropicShim : config.minimaxShim
  const minimaxShimEnabled = typeof anthropicShimRaw === 'boolean' ? anthropicShimRaw : true
  if (anthropicShimRaw !== undefined && typeof anthropicShimRaw !== 'boolean') {
    ctx.logger.warn(`[model-failover] config.anthropicShim=${JSON.stringify(anthropicShimRaw)} 非法（需布尔值），回退 true`)
  }
  const anthropicShimPortRaw = config.anthropicShimPort !== undefined ? config.anthropicShimPort : config.minimaxShimPort
  const minimaxShimPort = Number.isInteger(anthropicShimPortRaw) && anthropicShimPortRaw > 0 && anthropicShimPortRaw < 65536 ? anthropicShimPortRaw : 47041
  if (anthropicShimPortRaw !== undefined && minimaxShimPort !== anthropicShimPortRaw) {
    ctx.logger.warn(`[model-failover] config.anthropicShimPort=${JSON.stringify(anthropicShimPortRaw)} 非法（需 1..65535 整数），回退 47041`)
  }
  // 上行腿复用 adapter 自己的 fetcher（渠道代理 / 隔离连接池 / 国际站 307 都在那一层），
  // 所以**默认不再按域名收窄**：Anthropic Messages 出现在哪个站都折成 OpenAI——这正是
  // 「所有模型在 bili 侧都是 openai wire」的前提。`anthropicShimStrictHosts: true` 才退回
  // 旧行为（只接管 hosts 名单内的直连站），给「某个站只能用 node:https 直发」的部署留退路。
  const anthropicShimStrictHostsRaw = config.anthropicShimStrictHosts !== undefined
    ? config.anthropicShimStrictHosts
    : config.minimaxShimStrictHosts
  const anthropicShimStrictHosts = anthropicShimStrictHostsRaw === true
  if (anthropicShimStrictHostsRaw !== undefined && typeof anthropicShimStrictHostsRaw !== 'boolean') {
    ctx.logger.warn(`[model-failover] config.anthropicShimStrictHosts=${JSON.stringify(anthropicShimStrictHostsRaw)} 非法（需布尔值），回退 false`)
  }
  const anthropicShimHostsRaw = config.anthropicShimHosts !== undefined ? config.anthropicShimHosts : config.minimaxShimHosts
  const minimaxShimHosts = Array.isArray(anthropicShimHostsRaw)
    ? anthropicShimHostsRaw.filter((host) => typeof host === 'string' && host.trim() !== '').map((host) => host.trim().toLowerCase())
    : []
  // 接管范围：默认**全部**渠道（判据在端点上）。要收窄就写裸 id 列表。
  const anthropicShimProviders = Array.isArray(config.anthropicShimProviders)
    ? config.anthropicShimProviders.filter((id) => typeof id === 'string' && id.trim() !== '')
    : []

  // bili 多实例池（见 bili-pool-host.mjs / bili-router.mjs）：把 bili 的压缩代理拆成 N 个进程，
  // 由本插件在自己的端口上做会话粘性分发。
  //
  // 分流点是 bili 的**附着入口**：bili 的模型调用与工具/控制面都发往它 attach 的那个 origin
  // （`register.base`），而这个 origin 可以用环境变量 `BILLION_CONTEXT_ATTACH` 指定。
  // 本插件在自己的端口上起一个会话感知路由，把这个变量指向它，于是两类流量一起被分流——
  // 不抢 bili 的 lane 端口，也不改写 `globalThis.fetch`（控制面根本不走那条链）。
  //
  // 出厂**关闭**：它会替换掉宿主已经自带的那条压缩链路，属于换实现而不是加开关，
  // 必须由用户显式打开，并接受「首次对话丢掉旧前缀缓存、整段重发」的代价。
  //
  // 页缓存上限给 1 GiB：每个实例各开一份，6 个实例就是 6 份，再大就不是「调优」而是
  // 抢内存了。真要更大该先确认机器内存，而不是放宽这个界。
  const MAX_PAGE_CACHE_KIB = 1_048_576
  const biliPoolRaw = config.biliPool
  const biliPoolEnabled = typeof biliPoolRaw === 'boolean' ? biliPoolRaw : false
  if (biliPoolRaw !== undefined && typeof biliPoolRaw !== 'boolean') {
    ctx.logger.warn(`[model-failover] config.biliPool=${JSON.stringify(biliPoolRaw)} 非法（需布尔值），回退 false`)
  }
  // 存储拓扑：true（出厂）= 所有实例共用一个本地 index.db（关池不丢会话）；
  // false = 每个 lane 独立 BILI_SESSIONS_DIR，隔离写锁但关池后 lane 会话对默认实例不可见。
  const biliPoolSharedStoreRaw = config.biliPoolSharedStore
  const biliPoolSharedStore = typeof biliPoolSharedStoreRaw === 'boolean' ? biliPoolSharedStoreRaw : true
  if (biliPoolSharedStoreRaw !== undefined && typeof biliPoolSharedStoreRaw !== 'boolean') {
    ctx.logger.warn(`[model-failover] config.biliPoolSharedStore=${JSON.stringify(biliPoolSharedStoreRaw)} 非法（需布尔值），回退 true`)
  }
  const biliPoolLanesRaw = config.biliPoolLanes
  const biliPoolLanes = Number.isInteger(biliPoolLanesRaw) && biliPoolLanesRaw >= 1 && biliPoolLanesRaw <= 16 ? biliPoolLanesRaw : 2
  if (biliPoolLanesRaw !== undefined && biliPoolLanes !== biliPoolLanesRaw) {
    ctx.logger.warn(`[model-failover] config.biliPoolLanes=${JSON.stringify(biliPoolLanesRaw)} 非法（需 1..16 整数），回退 2`)
  }
  const biliPoolBasePortRaw = config.biliPoolBasePort
  const biliPoolBasePort = Number.isInteger(biliPoolBasePortRaw) && biliPoolBasePortRaw > 0 && biliPoolBasePortRaw < 65536 ? biliPoolBasePortRaw : 18800
  if (biliPoolBasePortRaw !== undefined && biliPoolBasePort !== biliPoolBasePortRaw) {
    ctx.logger.warn(`[model-failover] config.biliPoolBasePort=${JSON.stringify(biliPoolBasePortRaw)} 非法（需 1..65535 整数），回退 18800`)
  }
  // 18793 是 bili 自己的 dsh lane 端口；它是路由的「默认实例」，改它等于让宿主找不到代理。
  const biliPoolLanePortRaw = config.biliPoolLanePort
  const biliPoolLanePort = Number.isInteger(biliPoolLanePortRaw) && biliPoolLanePortRaw > 0 && biliPoolLanePortRaw < 65536 ? biliPoolLanePortRaw : 18793
  if (biliPoolLanePortRaw !== undefined && biliPoolLanePort !== biliPoolLanePortRaw) {
    ctx.logger.warn(`[model-failover] config.biliPoolLanePort=${JSON.stringify(biliPoolLanePortRaw)} 非法（需 1..65535 整数），回退 18793`)
  }
  // 本插件自己的路由端口：bili 被宣告附着到这里。必须与 bili 的 lane 端口、lane 端口段都不同。
  const biliPoolRouterPortRaw = config.biliPoolRouterPort
  const biliPoolRouterPort = Number.isInteger(biliPoolRouterPortRaw) && biliPoolRouterPortRaw > 0 && biliPoolRouterPortRaw < 65536 ? biliPoolRouterPortRaw : 18999
  if (biliPoolRouterPortRaw !== undefined && biliPoolRouterPort !== biliPoolRouterPortRaw) {
    ctx.logger.warn(`[model-failover] config.biliPoolRouterPort=${JSON.stringify(biliPoolRouterPortRaw)} 非法（需 1..65535 整数），回退 18999`)
  }
  // 首次见到的会话，多大的请求体才允许分到空实例上长大。超过它（或体积未知）一律留在
  // 默认实例：把一条已经很大的会话搬去空库，那台要把整段历史重折一遍，真机上 4.2M token
  // 的会话折到 12/32 轮都不收敛，那一轮永远回不来。
  const biliPoolHomeMaxBytesRaw = config.biliPoolHomeMaxBytes
  const biliPoolHomeMaxBytes = Number.isInteger(biliPoolHomeMaxBytesRaw) && biliPoolHomeMaxBytesRaw > 0 ? biliPoolHomeMaxBytesRaw : DEFAULT_HOME_MAX_BYTES
  if (biliPoolHomeMaxBytesRaw !== undefined && biliPoolHomeMaxBytes !== biliPoolHomeMaxBytesRaw) {
    ctx.logger.warn(`[model-failover] config.biliPoolHomeMaxBytes=${JSON.stringify(biliPoolHomeMaxBytesRaw)} 非法（需正整数），回退 ${DEFAULT_HOME_MAX_BYTES}`)
  }
  // 状态根：每个 lane 一个子目录，池清单 pool.json 与粘性表 sticky.json 也在这里。
  // 共享库模式下 lane 的 sessions 子目录不再使用（旧库留档）；隔离模式才在各 lane 子目录下
  // 建独立 index.db，此时它不会再和宿主自带的那个库抢写。
  const biliPoolStateDir = typeof config.biliPoolStateDir === 'string' && config.biliPoolStateDir.trim()
    ? config.biliPoolStateDir.trim()
    : join(process.env['DSH_HOME'] || join(homedir(), '.dsh'), 'bili-state')
  const biliPoolHealthMsRaw = config.biliPoolHealthMs
  const biliPoolHealthMs = Number.isInteger(biliPoolHealthMsRaw) && biliPoolHealthMsRaw >= 1000 ? biliPoolHealthMsRaw : 5000
  if (biliPoolHealthMsRaw !== undefined && biliPoolHealthMs !== biliPoolHealthMsRaw) {
    ctx.logger.warn(`[model-failover] config.biliPoolHealthMs=${JSON.stringify(biliPoolHealthMsRaw)} 非法（需 ≥1000 整数），回退 5000`)
  }
  // lane 进程实际执行的入口：默认指向宿主 profile 里安装的那份 bili。
  const biliPoolScript = typeof config.biliPoolScript === 'string' && config.biliPoolScript.trim()
    ? config.biliPoolScript.trim()
    : join(process.env['DSH_HOME'] || join(homedir(), '.dsh'), 'profiles', 'web', 'node_modules', 'billion-context', 'dist', 'index.js')
  // 每个实例 index.db 的 SQLite 页缓存（KiB）。0 = 不动，沿用 SQLite 出厂的 2 MB。
  // bili 没有这个配置项，只能由本插件在 spawn lane 时用 --import 预加载补丁设到它自己的连接上。
  const biliPoolPageCacheKibRaw = config.biliPoolPageCacheKib
  const biliPoolPageCacheKib = Number.isInteger(biliPoolPageCacheKibRaw) && biliPoolPageCacheKibRaw >= 0 && biliPoolPageCacheKibRaw <= MAX_PAGE_CACHE_KIB
    ? biliPoolPageCacheKibRaw
    : 0
  if (biliPoolPageCacheKibRaw !== undefined && biliPoolPageCacheKib !== biliPoolPageCacheKibRaw) {
    ctx.logger.warn(`[model-failover] config.biliPoolPageCacheKib=${JSON.stringify(biliPoolPageCacheKibRaw)} 非法（需 0..${MAX_PAGE_CACHE_KIB} 整数），回退 0（不调整）`)
  }

  // CodeArts 凭据镜像（见 codearts-resign-bridge.mjs）：dsh-codearts 的 AK/SK 随刷新轮换，
  // 而 billion-context 改写请求体后必须用「入站 AK 对应的那份」凭据重签，否则 403
  // signed_request_requires_resign → 账号被连带 disable。默认开启：它只在装了 CodeArts
  // 且配了 bili 的部署里做写入，其它部署读不到账号库就静默跳过。
  const resignBridgeRaw = config.codeartsResignBridge
  const codeartsResignBridgeEnabled = typeof resignBridgeRaw === 'boolean' ? resignBridgeRaw : true
  if (resignBridgeRaw !== undefined && typeof resignBridgeRaw !== 'boolean') {
    ctx.logger.warn(`[model-failover] config.codeartsResignBridge=${JSON.stringify(resignBridgeRaw)} 非法（需布尔值），回退 true`)
  }
  const resignIntervalRaw = config.codeartsResignBridgeIntervalSeconds
  const codeartsResignIntervalSeconds = normalizeIntervalSeconds(resignIntervalRaw)
  if (resignIntervalRaw !== undefined && resignIntervalRaw !== codeartsResignIntervalSeconds) {
    ctx.logger.warn(`[model-failover] config.codeartsResignBridgeIntervalSeconds=${JSON.stringify(resignIntervalRaw)} 非法（需 >=10 的整数秒），回退 ${codeartsResignIntervalSeconds}`)
  }
  const resignFallbackRaw = config.codeartsResignBridgeFallbackRefs
  const resignFallbackValid = Array.isArray(resignFallbackRaw) && resignFallbackRaw.every(v => typeof v === 'string' && v.trim())
  const codeartsResignFallbackRefs = resignFallbackValid ? resignFallbackRaw.map(v => v.trim()) : DEFAULT_CODEARTS_RESIGN_FALLBACK_REFS
  if (resignFallbackRaw !== undefined && !resignFallbackValid) {
    ctx.logger.warn(`[model-failover] config.codeartsResignBridgeFallbackRefs=${JSON.stringify(resignFallbackRaw)} 非法（需字符串数组），回退默认名单`)
  }

  // 默认并发上限：模型没有单独配置并发时用它；0 = 不限。
  // 默认不限是刻意的——绝大多数 provider 自己会排队，凭据池也有自己的上限；
  // 强制给个数字反而会让用户在不知情的情况下被限速。
  // 单个模型的覆盖存在 $DSH_HOME/model-failover-manager/model-concurrency.json。
  //
  // config 里的是**出厂值**：界面上的「默认并发」存在 settings.json 的
  // defaultConcurrency 键，用户改过就以界面为准（见下面 settings 加载处）；
  // 界面里留空 = 清掉那条覆盖，回落到这里的 config 值。
  const configDefaultConcurrencyRaw = config.defaultConcurrency
  const configDefaultConcurrency = Number.isInteger(configDefaultConcurrencyRaw) && configDefaultConcurrencyRaw >= 0 ? configDefaultConcurrencyRaw : 0
  if (configDefaultConcurrencyRaw !== undefined && configDefaultConcurrency !== configDefaultConcurrencyRaw) {
    ctx.logger.warn(`[model-failover] config.defaultConcurrency=${JSON.stringify(configDefaultConcurrencyRaw)} 非法（需 >=0 的整数，0 为不限），回退 0`)
  }
  /** 生效的默认并发上限：随 settings.defaultConcurrency 变化，未覆盖时等于 config 的出厂值 */
  let defaultConcurrency = configDefaultConcurrency

  // 「整组模型都满」时等槽位释放的上限。
  //
  // 模型自己的槽满了并不会等：闸门立刻把这次调用判成 CAPACITY_TIMEOUT，让失败路径按
  // 「临时换组内其它模型」接手（见 acquireSlot）。只有路由把整组都挑了一遍、连兜底候选
  // 都满时，才退化成等槽位——那一刻没有可换的目标，等待是唯一能推进的动作。
  // 0 = 无限等（只用于确认上游一定会放行的部署）。
  //
  // 为什么必须有上限：闸门挂在 llm/stream，那里改不了 provider/model（selection 在
  // pre-step 已冻结），所以它能做的只有「报错让路由接手」和「等」。无限等会让用户看到
  // 界面卡住却没有任何切换，正是这个插件要消除的体验。
  const concurrencyQueueTimeoutRaw = config.concurrencyQueueTimeoutMs
  const concurrencyQueueTimeoutMs = Number.isInteger(concurrencyQueueTimeoutRaw) && concurrencyQueueTimeoutRaw >= 0
    ? concurrencyQueueTimeoutRaw
    : 180_000
  if (concurrencyQueueTimeoutRaw !== undefined && concurrencyQueueTimeoutMs !== concurrencyQueueTimeoutRaw) {
    ctx.logger.warn(`[model-failover] config.concurrencyQueueTimeoutMs=${JSON.stringify(concurrencyQueueTimeoutRaw)} 非法（需 >=0 的整数，0 为不限），回退 180000`)
  }

  // 并发临时切换的回切保护：换到别的模型后，至少待这么久才允许因为「原模型空闲了」切回去。
  // 没有这个下限时，两个模型交替占满会让会话每轮都来回切一次。0 = 当轮即可回切。
  const capacitySwitchRevertRaw = config.capacitySwitchRevertMs
  const capacitySwitchRevertMs = Number.isInteger(capacitySwitchRevertRaw) && capacitySwitchRevertRaw >= 0
    ? capacitySwitchRevertRaw
    : 30_000
  if (capacitySwitchRevertRaw !== undefined && capacitySwitchRevertMs !== capacitySwitchRevertRaw) {
    ctx.logger.warn(`[model-failover] config.capacitySwitchRevertMs=${JSON.stringify(capacitySwitchRevertRaw)} 非法（需 >=0 的整数），回退 30000`)
  }

  // 宿主自带的模型切换提示（`[model changed: …]`，packages/core/agent/src/model-selection.ts
  // 的 installModelSelection）：每次路由变化时在 pre-step prepend 一条 user 消息进本步请求。
  // 切换详情已经由 plugin record 在会话 UI 里显示，所以默认把它从请求里滤掉，让
  // 「切换模型」这件事完全不进上下文。config.keepHostSwitchNotice=true 恢复宿主原样。
  const keepHostSwitchNotice = config.keepHostSwitchNotice === true

  // 空白会话（还没有任何消息）不写切换记录：新建会话一出现就冒一张「接管路由」卡片只是噪音。
  // 记录仍然只进 UI、不进上下文；config.recordFreshSessionSwitch=true 恢复（空白会话也记）。
  const recordFreshSessionSwitch = config.recordFreshSessionSwitch === true

  // 「接管路由」（kind=adopt）默认不写：它只在会话第一次被插件接管时出现，不是一次真实切换。
  // config.recordAdoptSwitch=true 恢复，把接管也记成卡片。
  const recordAdoptSwitch = config.recordAdoptSwitch === true

  /** 生效日界线在当天的第几分钟（0..1439）；设置页改完立刻按新值算。 */
  const resetBoundaryMinutes = () => failResetAt.hour * 60 + failResetAt.minute
  /** 「当日」键：以生效日界线为准、按北京时间取日期 */
  const todayKey = () => failDayKey(resetBoundaryMinutes())

  const groupsFile = join(dataDir, 'groups.json')
  const failedFile = join(dataDir, 'failed.json')
  const settingsFile = join(dataDir, 'settings.json')
  const bindingsFile = join(dataDir, 'session-bindings.json')
  const modelConcurrencyFile = join(dataDir, 'model-concurrency.json')
  /**
   * 局域网网关的访问令牌。存成独立文件而不是 settings.json：settings 会被界面整体
   * 回写，令牌混在里面既容易被误删，也会在于日志/导出里泄露。
   */
  const lanTokenFile = join(dataDir, 'lan-token.txt')

  /**
   * 按模型的并发上限覆盖：`"provider/model" -> 正整数`。
   *
   * 并发是模型的属性，不是「某个分组里的一句话」：同一个模型出现在多个分组
   * （甚至多个会话绑不同分组）时，它连的是同一个上游账号池，上限必须统一。
   * 所以这张表独立于 groups 持久化，路由条目不参与它的判定。
   *
   * 没有键 = 跟随 `config.defaultConcurrency`（默认 0，不限）。
   */
  let modelConcurrency = new Map()

  /**
   * 并发表的键：**路由身份 + 模型**，与失败表、速度采样、并发闸门完全同一口径。
   *
   * 为什么必须统一：分组条目可能写裸名（`qoder`），宿主 llm 注册表里却是带前缀的
   * id（`ofm-qoder`）。两边各建一张表就会让看板永远显示 inflight=0、并发上限形同虚设。
   * 统一到 failKey 之后，同一个模型只有一份上限；**不同路由的同名模型各有一份**——
   * caa-minimax 与 ofm-minimax 连的是两批账号，共用一个上限会互相卡住。
   */
  function modelConcKey(provider, model) { return failKey(provider, model) }

  /**
   * 表键归一化：**原样保留**。
   *
   * 旧版会把 `ofm-qoder/qfmodel` 并到 `qoder/qfmodel`（当时记账键剥了前缀）。现在
   * 键就是路由身份，带前缀的键是明确的（`ofm-qoder`），裸名键也仍然可读（routeKeyOf
   * 在裸名唯一对应一条路由时兜底）——所以不需要合并，也不能合并：caa-minimax 的上限
   * 与 ofm-minimax 的上限是两件事。
   *
   * 保留这个函数是为了有一个统一的落键点（读表时统一走这里，将来要加规范化只改一处）。
   *
   * @param {string} rawKey - 表里的原始键。
   * @returns {string} 落键。
   */
  const concKeyOf = (rawKey) => String(rawKey ?? '')

  function saveModelConcurrency() {
    writeJson(modelConcurrencyFile, Object.fromEntries(modelConcurrency))
  }

  try {
    const saved = readJson(modelConcurrencyFile, {})
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [rawKey, v] of Object.entries(saved)) {
        if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) continue
        const key = concKeyOf(rawKey)
        if (!key) continue
        // 键原样保留：裸名键与带前缀键可能是两条不同路由的配置，合并会把其中一条的
        // 上限套到另一条头上（用户按裸名配过 8，两条 minimax 路由就成了同一个池）。
        modelConcurrency.set(key, v)
      }
    }
  } catch (e) { ctx.logger.warn(`[model-failover] 读取按模型并发配置失败：${e?.message || e}`) }

  /**
   * 会话级「本插件已接管」的生效模型：sessionId -> { provider, model, effort? }。
   *
   * 只在两处写入：绑定 route 分组时、失败切换时。
   * 用户手动选择模型会让本插件交还控制权（见 session/event 监听），
   * 因此这里存在即代表“本插件当前负责这个会话的模型”。
   *
   * 不落盘：它是运行时接管状态。重启后由持久化的绑定重新接管即可，
   * 落盘反而可能把用户后来手选的模型锁死。
   */
  const overrides = new Map()
  /**
   * sessionId -> { provider, model, effort? }：该会话最近一次 model/selection 事件里的模型。
   *
   * 包括用户手选的（那时 overrides 会被删掉）和本插件自己切的。用来回答
   * 「这个会话此刻打算用哪个模型」——sessionController 的选择不落在 agent.options
   * 上（packages/api/session-controller/src/agent.ts 的 selectForNextRequest 只写
   * 会话事件 + 自己的 selection 映射），所以每轮重路由必须自己记一份。
   */
  const lastPicked = new Map()
  /** sessionId -> { groupId, mode: 'failover' | 'route' }；落盘，重启后继续生效 */
  const sessionBindings = new Map()
  /** sessionId -> turn（该轮出现过彻底失败，成功轮才允许重置失败状态） */
  const errorTurns = new Map()
  /**
   * Our Free Model 换号冷却时长。
   *
   * 失败后给该账号+模型写一个冷却标记，适配器下次选号就会跳过它。
   * 时长要覆盖同一次 agent-loop 里可能连续发生的几次重跑；太短会在重跑前
   * 就过期又选回同一个账号，太长会让用户想用回原账号时要等。60s 是折中。
   */
  const FREE_MODEL_ACCOUNT_COOLDOWN_MS = 60_000
  /** 0 积分账号的跳过时长上限：再远也不越过一整天，日界线当天就会重算。 */
  const ZERO_CREDIT_MAX_MS = 24 * 3600_000

  /**
   * 积分为 0 的账号该被跳过到什么时候：当日日界线（生效的 `failResetAt`）。
   *
   * 为什么用日界线而不是固定的 N 小时：渠道额度按自然日结算，用户看到的是
   * 「今天这个号没积分了」。写成一个跨日界线还活着的标记，会在额度已经恢复后
   * 继续挡着它；而只跳一小会儿，下一轮选号又会选回同一个空号，白烧一次上游。
   * 复用「当日失败」的日界线，两者到期时刻就天然对齐。
   *
   * 下限 60s 防止日界线刚过时算出一个几乎立刻到期的标记（那等于没跳）；
   * 上限兜住「日界线配置成很久以后」这种异常。
   *
   * @param {number} nowMs - 当前时刻。
   * @returns {number} 跳过标记的到期时刻。
   */
  function zeroCreditSkipUntil(nowMs = Date.now()) {
    const minutes = resetBoundaryMinutes()
    const p = beijingParts(nowMs - minutes * 60_000)
    // 北京时间午夜（= UTC+8 当日 00:00）加一天，再挪到日界线时刻（含分钟）。
    const nextDayMidnightUtc = Date.UTC(p.year, p.month - 1, p.day) + 24 * 3600_000
    const boundary = nextDayMidnightUtc - 8 * 3600_000 + minutes * 60_000
    return Math.min(Math.max(boundary, nowMs + 60_000), nowMs + ZERO_CREDIT_MAX_MS)
  }

  function readJson(path, fallback) {
    try { if (!existsSync(path)) return fallback; return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
  }
  function writeJson(path, data) { writeFileSync(path, JSON.stringify(data, null, 2), 'utf8') }

  /** 生成一枚新令牌：32 字节随机数的十六进制，肉眼看得出长度、复制后不必转义。 */
  function newLanToken() { return randomBytes(32).toString('hex') }

  /**
   * 读令牌，没有就现生成一枚并落盘（0600）。
   *
   * 「升级后自动可用」靠的就是这一步：老部署的 settings.json 里 lanEnabled 已经是
   * true，升级前没有令牌文件，这里补一枚，界面刷新即可看到并复制，用户不必先关再开。
   *
   * @returns {string} 令牌；写盘失败返回刚生成的值（本次进程内仍可用）。
   */
  function ensureLanToken() {
    try {
      const existing = readFileSync(lanTokenFile, 'utf8').trim()
      if (existing !== '') return existing
    } catch {} // 文件不存在 = 首次启用，走下面的生成路径
    const token = newLanToken()
    try {
      writeFileSync(lanTokenFile, token + '\n', { encoding: 'utf8', mode: 0o600 })
    } catch (err) {
      ctx.logger.warn('[model-failover] 局域网访问令牌写盘失败（本次进程内仍生效，重启会换新的）：' + String(err && err.message ? err.message : err))
    }
    ctx.logger.info('[model-failover] 局域网转发：已生成新的访问令牌（界面的「局域网」页签可复制）')
    return token
  }

  /**
   * 重置令牌并立刻让在跑的网关认新值（旧令牌立即失效）。
   * @returns {string} 新令牌。
   */
  function resetLanToken() {
    const token = newLanToken()
    try {
      writeFileSync(lanTokenFile, token + '\n', { encoding: 'utf8', mode: 0o600 })
    } catch (err) {
      ctx.logger.warn('[model-failover] 局域网访问令牌写盘失败：' + String(err && err.message ? err.message : err))
    }
    lanToken = token
    return token
  }

  /** @type {{ id: string; name: string; enabled: boolean; models: { provider: string; model: string; priority: number; effort?: string }[] }[]} */
  let groups = readJson(groupsFile, [])

  // 迁移：把旧版时间闸门折算成「一组 = 多个时段 + 生效星期 + 模式 + 启用开关」的 gates，
  // 并抹掉所有旧字段（含已取消的「生效区间」）。之后磁盘与接口只认 gates。
  //   · v141 的 { from, to, weekdays, enabled } → 该组的 windows 收成一段；
  //   · 更早的多段 windows + 共享 weekdays → 收进**同一组**的多段 windows；
  //   · 单时段 { from, to } → 一组一段；
  //   · 没配任何时间字段的条目不写 gates，保持原样。
  ;(() => {
    const hourOk = (v) => Number.isInteger(v) && v >= 0 && v <= 23
    const windowOf = (raw) => {
      if (!raw || typeof raw !== 'object') return null
      const from = Number(raw.from); const to = Number(raw.to)
      return hourOk(from) && hourOk(to) ? { from, to } : null
    }
    /** 任一代闸门 → { windows, weekdays, mode, enabled }；没有合法时段时返回 null */
    const gateOf = (raw) => {
      if (!raw || typeof raw !== 'object') return null
      const list = Array.isArray(raw.windows)
        ? raw.windows
        : ((raw.from !== undefined || raw.to !== undefined) ? [{ from: raw.from, to: raw.to }] : [])
      const wins = list.map(windowOf).filter(w => w !== null)
      if (wins.length === 0) return null
      const wd = weekdaysOf(raw.weekdays)
      return {
        windows: wins,
        weekdays: (wd !== null && wd.length > 0) ? wd : null,
        mode: raw.mode === 'deny' ? 'deny' : 'allow',
        enabled: raw.enabled !== false,
      }
    }
    let changed = false
    for (const g of groups) {
      for (const m of g.models || []) {
        const hasLegacyTime = ('windows' in m) || ('from' in m) || ('to' in m) || ('weekdays' in m)
        if (Array.isArray(m.gates) || hasLegacyTime) {
          // 旧形态先折成一组：多段 windows 收进同一组的 windows，共享 weekdays。
          const source = Array.isArray(m.gates) ? m.gates : (() => {
            const wins = (Array.isArray(m.windows) ? m.windows : ((m.from !== undefined || m.to !== undefined) ? [m] : []))
              .map(windowOf).filter(w => w !== null)
            return wins.length > 0 ? [{ windows: wins, weekdays: m.weekdays, mode: 'allow', enabled: true }] : []
          })()
          const next = source.map(gateOf).filter(x => x !== null)
          if (next.length === 0) {
            if ('gates' in m) { delete m.gates; changed = true }
          } else if (JSON.stringify(m.gates) !== JSON.stringify(next)) {
            m.gates = next
            changed = true
          }
        }
        for (const dead of ['windows', 'from', 'to', 'weekdays', 'activeFrom', 'activeUntil', 'until']) {
          if (!(dead in m)) continue
          delete m[dead]
          changed = true
        }
      }
    }
    if (changed) writeJson(groupsFile, groups)
  })()

  // 迁移：分组条目上的 concurrency 搬到按模型的全局表。
  // 旧版本把并发存在分组条目上，同一模型出现在多个分组时口径会漂移；
  // 新版本以模型为准。已有配置原样保留，只在全局表还没有该模型时才写入。
  ;(() => {
    let groupsChanged = false
    let concChanged = false
    for (const g of groups) {
      for (const m of g.models || []) {
        if (!('concurrency' in m)) continue
        const n = Number(m.concurrency)
        const key = modelConcKey(m.provider, m.model)
        if (Number.isInteger(n) && n > 0 && !modelConcurrency.has(key)) {
          modelConcurrency.set(key, n)
          concChanged = true
        }
        delete m.concurrency
        groupsChanged = true
      }
    }
    if (concChanged) saveModelConcurrency()
    if (groupsChanged) writeJson(groupsFile, groups)
  })()
  /** @type {{ key: string; day: string; count: number; provider: string; model: string }[]} */
  let failedList = readJson(failedFile, [])
  // 迁移：把失败记录的 key 归一到新格式（provider 段 + 归一化后的 model 段）。
  //
  // 升级前的 key 是未归一化的旧格式（`ofm-trae/deepseek-v4.1-flash`），新格式是
  // `ofm-trae/deepseekv41flash`。两者指的是同一个模型，却逐字对不上：同一次失败
  // 会被记成两条独立记录（失败次数分成两半、「恢复」只清得掉一条），界面上同一
  // 个模型也可能出现两行。
  //
  // 迁移只改 key，**不合并记录**：两条旧记录（同一模型、不同写法）各自保留自己的
  // 计数——它们本来就是两次失败。合并会让「失败 N 次」这个数字失真。
  ;(() => {
    if (!Array.isArray(failedList) || failedList.length === 0) return
    let changed = 0
    for (const f of failedList) {
      if (!f || typeof f !== 'object') continue
      const provider = canonicalProvider(f.provider)
      const key = `${provider}/${normalizeModel(f.model)}`
      if (f.key === key && f.provider === provider) continue
      f.key = key
      f.provider = provider
      changed++
    }
    if (changed > 0) saveFailed()
  })()
  // dialogMode：模型选择用左右分区弹窗（true）还是紧凑下拉（false）。
  // 出厂为 true：模型多的时候只有弹窗装得下提供商分栏与「路由分组 / 数据看板 /
  // 失败模型」页签，下拉一屏只够列十几个模型。用户在设置里关掉后写进
  // settings.json，此后以存下的值为准，不再回落到这里的出厂值。
  //
  // metricsSort：数据看板上次使用的排序（{ key, dir } 或 null = 默认序）。
  // 存在 settings.json 里而不是浏览器 localStorage：同一台宿主的多个浏览器
  // 与刷新后的页面都看到同一份排序，换机器也不会各记一套。
  //
  // resignBridgeEnabled / resignBridgeIntervalSeconds：设置页上的「CodeArts 凭据镜像」。
  // null = 跟随 config 的出厂值（默认开启、10 秒），用户改过就以存下的值为准。
  let settings = Object.assign({
    dialogMode: true, metricsSort: null, defaultConcurrency: null,
    resignBridgeEnabled: null, resignBridgeIntervalSeconds: null,
    // 局域网网关的总开关与端口：null = 跟随 config 的出厂值（默认关闭 / 47021）。
    // 存界面上改过的值，与 CodeArts 凭据镜像同一套「null 表示没覆盖」的语义。
    lanEnabled: null, lanPort: null,
    // 分组前端：null = 跟随 config 的出厂值（默认关闭 / 47051）。界面改完立刻启停、不必重启宿主。
    groupFront: null, groupFrontPort: null,
    // 会话接管：null = 跟随 config（groupFrontRoute）。只影响绑定分组且 route 模式的会话。
    groupFrontRoute: null,
    // bili 多实例池：null = 跟随 config 的出厂值（默认关闭 / 2 个实例 / 18800 起）。
    // 与局域网网关同一套语义：设置页改过就以存下的值为准，改完立刻重建池、不必重启宿主。
    biliPool: null, biliPoolLanes: null, biliPoolBasePort: null, biliPoolLanePort: null,
    biliPoolStateDir: null, biliPoolHealthMs: null, biliPoolRouterPort: null, biliPoolHomeMaxBytes: null,
    biliPoolPageCacheKib: null, biliPoolSharedStore: null,
    // 账号换号开关：null = 跟随 config 的出厂值（默认关闭），改过就以存下的值为准。
    ofmAccountHandoff: null,
    ofmSwitchOnTurnEnd: null,
    // 「当日失败」自动自愈（后台探测巡检）的开关：null = 跟随 config 的出厂值（默认关闭），
    // 改过就以存下的值为准。与上面两个开关同一套「null 表示没覆盖」的语义。
    failedSelfHeal: null,
    // 「在跑的请求正常收尾就自愈」的开关：null = 跟随 config 的出厂值（默认开），
    // 改过就以存下的值为准。与上面两个开关同一套「null 表示没覆盖」的语义。
    inflightSuccessSelfHeal: null,
    // 「当日失败」日界线的界面覆盖：{ hour, minute } 或 null（= 跟随 config 的
    // failResetHour / failResetMinute）。存对象而不是分钟数，是因为界面输入的就是
    // 时/分，落盘后一眼可读，也不用在两边各写一份换算。
    failResetAt: null,
  }, readJson(settingsFile, {}))

  // 账号换号的生效值：设置页改过就用存下的，否则跟随 config。
  // 每次失败都实时读这个变量（而不是读 settings），所以改完立刻生效、不必重启。
  if (typeof settings.ofmAccountHandoff === 'boolean') {
    ofmAccountHandoff = settings.ofmAccountHandoff
  } else if (settings.ofmAccountHandoff !== null) {
    ctx.logger.warn(`[model-failover] settings.ofmAccountHandoff=${JSON.stringify(settings.ofmAccountHandoff)} 非法（需布尔值或 null），按未覆盖处理，跟随 config 的 ${configAccountHandoff}`)
    settings.ofmAccountHandoff = null
  }

  // 会话没跑完就换模型的生效值：同上，设置页改过就用存下的，否则跟随 config。
  if (typeof settings.ofmSwitchOnTurnEnd === 'boolean') {
    ofmSwitchOnTurnEnd = settings.ofmSwitchOnTurnEnd
  } else if (settings.ofmSwitchOnTurnEnd !== null) {
    ctx.logger.warn(`[model-failover] settings.ofmSwitchOnTurnEnd=${JSON.stringify(settings.ofmSwitchOnTurnEnd)} 非法（需布尔值或 null），按未覆盖处理，跟随 config 的 ${configSwitchOnTurnEnd}`)
    settings.ofmSwitchOnTurnEnd = null
  }

  // 自动自愈的生效值：同上，设置页改过就用存下的，否则跟随 config（出厂关闭）。
  // 巡检每轮都重读这个变量，所以改完立刻生效、不必重启宿主。
  if (typeof settings.failedSelfHeal === 'boolean') {
    failedSelfHeal = settings.failedSelfHeal
  } else if (settings.failedSelfHeal !== null) {
    ctx.logger.warn(`[model-failover] settings.failedSelfHeal=${JSON.stringify(settings.failedSelfHeal)} 非法（需布尔值或 null），按未覆盖处理，跟随 config 的 ${configFailedSelfHeal}`)
    settings.failedSelfHeal = null
  }

  // 「在跑的请求正常收尾就自愈」的生效值：同上，设置页改过就用存下的，否则跟随 config（出厂开）。
  // 每次流收尾都实时读这个变量（而不是读 settings），所以改完立刻生效、不必重启宿主。
  if (typeof settings.inflightSuccessSelfHeal === 'boolean') {
    inflightSuccessSelfHeal = settings.inflightSuccessSelfHeal
  } else if (settings.inflightSuccessSelfHeal !== null) {
    ctx.logger.warn(`[model-failover] settings.inflightSuccessSelfHeal=${JSON.stringify(settings.inflightSuccessSelfHeal)} 非法（需布尔值或 null），按未覆盖处理，跟随 config 的 ${configInflightSuccessSelfHeal}`)
    settings.inflightSuccessSelfHeal = null
  }

  /**
   * bili 池的生效设置：设置页改过就用存下的，否则跟随 config 的出厂值。
   *
   * 每次启停/读状态都重新算一遍，所以设置页里改完立刻生效，不必重启宿主。
   * 非法值一律当成「没覆盖」而不是报错：池的旋钮不该让插件起不来。
   *
   * @returns {{enabled: boolean, lanes: number, basePort: number, lanePort: number, routerPort: number, homeMaxBytes: number, healthMs: number, stateDir: string, script: string, pageCacheKib: number, sharedStore: boolean}}
   *   生效的池参数。
   */
  function biliPoolEffective() {
    const pickBool = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
    const pickInt = (value, fallback, min, max) =>
      (Number.isInteger(value) && value >= min && value <= max ? value : fallback)
    return {
      enabled: pickBool(settings.biliPool, biliPoolEnabled),
      sharedStore: pickBool(settings.biliPoolSharedStore, biliPoolSharedStore),
      lanes: pickInt(settings.biliPoolLanes, biliPoolLanes, 1, 16),
      basePort: pickInt(settings.biliPoolBasePort, biliPoolBasePort, 1, 65535),
      lanePort: pickInt(settings.biliPoolLanePort, biliPoolLanePort, 1, 65535),
      routerPort: pickInt(settings.biliPoolRouterPort, biliPoolRouterPort, 1, 65535),
      homeMaxBytes: pickInt(settings.biliPoolHomeMaxBytes, biliPoolHomeMaxBytes, 1, Number.MAX_SAFE_INTEGER),
      healthMs: pickInt(settings.biliPoolHealthMs, biliPoolHealthMs, 1000, 60000),
      pageCacheKib: pickInt(settings.biliPoolPageCacheKib, biliPoolPageCacheKib, 0, MAX_PAGE_CACHE_KIB),
      stateDir: typeof settings.biliPoolStateDir === 'string' && settings.biliPoolStateDir.trim()
        ? settings.biliPoolStateDir.trim()
        : biliPoolStateDir,
      script: biliPoolScript,
    }
  }

  /**
   * 校验并规整一个日界线值。
   *
   * 落盘的是用户在界面里填的时刻，坏值不该让插件起不来：认不出就当成「没覆盖」，
   * 回落到 config 的出厂值，界面重新显示出厂时刻，用户再填一次就好。
   *
   * @param {unknown} raw - settings.json 或请求体里的原始值。
   * @returns {{hour: number, minute: number}|null} 规整后的时刻，或 null 表示无效。
   */
  function normalizeFailResetAt(raw) {
    if (raw === null || raw === undefined) return null
    if (typeof raw !== 'object' || Array.isArray(raw)) return null
    const hour = raw.hour
    const minute = raw.minute
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null
    return { hour, minute }
  }
  {
    const saved = normalizeFailResetAt(settings.failResetAt)
    if (saved !== null) {
      settings.failResetAt = saved
      failResetAt = saved
      ctx.logger.info(`[model-failover] 「当日失败」日界线：北京时间 ${saved.hour}:${String(saved.minute).padStart(2, '0')}（界面覆盖）`)
    } else if (settings.failResetAt !== null) {
      ctx.logger.warn(`[model-failover] settings.failResetAt=${JSON.stringify(settings.failResetAt)} 非法（需 {hour:0..23, minute:0..59} 或 null），按未覆盖处理，跟随 config 的 ${configFailResetHour}:${String(configFailResetMinute).padStart(2, '0')}`)
      settings.failResetAt = null
    }
  }

  /**
   * 看板排序列的合法键。与 client.js 的 metricsSortValue 一一对应；
   * 加列时两边一起改，否则旧值会因为「认不出」被静默丢掉。
   */
  const METRICS_SORT_KEYS = new Set(['model', 'rate', 'ttft', 'tps', 'tokens', 'conc', 'status'])

  /**
   * 校验并规整一个看板排序值。
   *
   * 落盘的是用户上次点表头的结果，坏值不该让插件起不来：认不出的键或方向一律
   * 当成「没有排序」（null），页面回到默认序，用户再点一次就好。
   *
   * @param {unknown} raw - settings.json 或请求体里的原始值。
   * @returns {{key: string, dir: 'asc'|'desc'}|null} 规整后的排序，或 null。
   */
  function normalizeMetricsSort(raw) {
    if (raw === null || raw === undefined) return null
    if (typeof raw !== 'object' || Array.isArray(raw)) return null
    const key = typeof raw.key === 'string' ? raw.key : ''
    if (!METRICS_SORT_KEYS.has(key)) return null
    return { key, dir: raw.dir === 'desc' ? 'desc' : 'asc' }
  }

  settings.metricsSort = normalizeMetricsSort(settings.metricsSort)

  /**
   * 界面上的「默认并发」：settings.defaultConcurrency 是**用户覆盖值**，
   * null 表示没覆盖过、跟随 config 的出厂值。0 是合法值（不限），所以不能用
   * truthy 判断区分「没设」和「设成不限」。
   *
   * 坏值不该让插件起不来：认不出就当成没覆盖，记一条告警并清掉。
   */
  if (Number.isInteger(settings.defaultConcurrency) && settings.defaultConcurrency >= 0) {
    defaultConcurrency = settings.defaultConcurrency
  } else if (settings.defaultConcurrency !== null) {
    ctx.logger.warn(`[model-failover] settings.defaultConcurrency=${JSON.stringify(settings.defaultConcurrency)} 非法（需 >=0 的整数或 null），按未覆盖处理，跟随 config 的 ${configDefaultConcurrency}`)
    settings.defaultConcurrency = null
  }
  let disposed = false
  // 压缩 shim 的句柄：声明在这里，因为「压缩旁路守卫」的路由判断要读它（见 qoderShimCovers）
  let qoderShimHandle = null
  /** trae 压缩 shim 的句柄（见 trae-compress-shim.mjs） */
  let traeShimHandle = null
  /** 启动失败原因，随 /status.traeShim 回传 */
  let traeShimStartError = null
  /** 豆包压缩 shim 的句柄（见 doubao-compress-shim.mjs） */
  let doubaoShimHandle = null
  /** 启动失败原因，随 /status.doubaoShim 回传 */
  let doubaoShimStartError = null
  /** minimax 压缩 shim 的句柄（见 minimax-compress-shim.mjs） */
  let minimaxShimHandle = null
  /** 启动失败原因，随 /status.minimaxShim 回传 */
  let minimaxShimStartError = null
  /** 一次性诊断：shim 装载时 llm 注册表长什么样 */
  let shimRegistryProbe = null
  /** shim 启动异常（详情进 /status，方便不翻日志） */
  let shimStartError = null
  /** connect-qoder 图片预算运行时补丁的句柄（见 qoder-image-budget.mjs） */
  let qoderImageBudgetHandle = null

  /* ==================== 并发闸门与速度采样 ==================== */
  //
  // 两个诉求合成一套数据：① 路由里的模型要能配并发数（`concurrency` 字段）；
  // ② 数据看板要能看首字延迟和 token 输出速度。
  //
  // 并发闸门挂在 `llm/stream`（waterfall，宿主每次模型调用都会经过）：
  // 占位按**会话**算，不按单条流算：会话从进入 running 就占住它这一轮的模型，
  // 直到这一轮结束回到 idle 才释放。会话在两步之间跑工具、等子代理、等用户回话时，
  // `llm/stream` 上并没有流，但那一格仍然属于它——否则它一喘息，别的会话就会挤进来，
  // 等它回来时发现自己被「并发已满」赶到了备用模型上。
  //
  // 占不到位时**立刻**把这次调用判成 CAPACITY_TIMEOUT，交给失败路径临时换到组内其它
  // 模型：闸门自己改不了 provider/model（selection 在 pre-step 已冻结），报错是它唯一
  // 能推动切换的动作。整组都满、一个可换目标都没有时才转为等槽位。
  //
  // 速度采样同样在 `llm/stream` 里做，但只用流上的时间戳与事件算：
  //  · 首字延迟（TTFT）= 第一个 text/reasoning/tool-call delta 到达的时刻 - 请求发出时刻
  //  · 输出速度 = 输出 token 数 /（流结束 - 首字），单位 token/s
  // 这里只做**可观测量**的统计，不解析模型内容，也不写会话日志（模型不可见）。

  /**
   * 测速请求的身份：{@link guardedStream} 据此把它们与真实会话调用区分开。
   *
   * 为什么需要：测速自己发的是最小请求，但它**也必须进采样**（用户要看的就是
   * 「这个模型此刻第一字多久、多快」）。可是闸门会对占不到槽的调用一律判
   * CAPACITY_TIMEOUT——一个正在被会话打满的模型，测速会当场失败，用户看到的
   * 就是「测速失败 CAPACITY_TIMEOUT」，而这恰恰是他最想确认的那个模型。
   * 所以测速的调用只在**超出并发上限时**放行（照常计数、照常记样本），
   * 不改成失败、也不写并发冷却。
   */
  const speedTestCallOptions = new WeakSet()

  /**
   * 自愈探测用的调用登记表：让 guardedStream 知道这一条是「自愈探测」。
   *
   * 与测速探测**分开登记**，因为两者的处置不同：
   *  · 测速要计入看板统计（用户想看它的速度），所以记采样；
   *  · 自愈探测只为「它是不是还坏着」，它的失败与成功都不该进看板——否则用户的
   *    成功率会被探测拉低，「进行中」里会凭空多出一个占位。
   *
   * 所以自愈探测**不进** speedTestCallOptions（那会绕过并发上限并计入 inflight），
   * 而是走自己的一张表：闸门照常按上限判断（探测不该占用户的槽位，也因此可能
   * 拿不到槽位——那种情况就当探不通，不写失败记录）。
   */
  const selfHealCallOptions = new WeakSet()

  /**
   * provider/model -> 正在占用中的并发数。
   *
   * 计数单位是**占位**，不是「正在跑的流」：一个 running 会话算一格（见
   * {@link holdSessionSlot}），不经会话的逐次请求（测速、局域网转发、摘要这类辅助
   * 调用）各算一格（见 {@link acquireSlot}）。看板上的「当前进行中」问的就是这个数。
   */
  const inflightByModel = new Map()

  /**
   * sessionId -> 这个会话此刻占住的那一格。
   *
   * 为什么要按会话占位：一次模型调用结束不等于这一轮结束。会话在两步之间跑工具、
   * 等子代理、等用户回话时，`llm/stream` 上一条流都没有，那一格如果跟着流一起还回去，
   * 别的会话就会在这段间隙里把它抢走；等它回来发下一步，闸门只看到「并发已满」，
   * 于是把它换到一个本来不需要的备用模型上——这才是「跑工具时被别的会话抢占」。
   *
   * 所以占位从该会话这一轮的第一笔请求开始，一直留到它回到 idle（或会话消失）。
   * 同一轮里的第二步、第三步是**重入**：同一个 key 不再重复计数，也不会被判满。
   */
  const sessionHolds = new Map()

  /** 等槽位释放的订阅者（只有「整组都满」那条路会用到），按 provider/model 分组保证 FIFO */
  const waitingByModel = new Map()

  /**
   * 该模型生效的并发上限。
   *
   * 以 `modelConcurrency` 里按模型记的覆盖为准（见该表的注释：并发是模型属性，
   * 不随分组变化），没有覆盖时回退 `config.defaultConcurrency`（默认 0 = 不限）。
   *
   * @param {string} provider - provider id。
   * @param {string} model - model id。
   * @returns {number} 上限；0 表示不限。
   */
  /**
   * 用户为这个模型**写死**的那个上限；null = 没配，跟随 defaultConcurrency。
   *
   * 与 concurrencyLimitOf 读同一把钥匙（routeKeyOf + allowBareAlias），区别只是
   * 不并入默认值。界面需要区分这两件事：输入框里写的是「覆盖值」，框外的读数写的
   * 是「生效值」；混用会让留空的框显示成一个用户没敲过的数字。
   *
   * @param {string} provider - provider id（任意写法）。
   * @param {string} model - model id（任意写法）。
   * @returns {number|null} 显式上限；未配置为 null。
   */
  function explicitConcurrencyOf(provider, model) {
    const v = modelConcurrency.get(routeKeyOf(modelConcurrency, provider, model, true))
    return Number.isInteger(v) && v > 0 ? v : null
  }

  /**
   * 收拾同一个模型被写过多次、写法不同的历史键。
   *
   * 旧版按「原文模型名」落键、新版按「归一化模型名」落键，于是线上那份表里同一个
   * 模型躺着两条：
   *
   *   my-open-router/deepseek/deepseek-v4.1-flash-1017 = 20  （旧：原文模型名）
   *   my-open-router/deepseekdeepseekv41flash1017      = 5   （新：归一化模型名）
   *
   * 写新值时精确键先命中，看起来一切正常；但**清除覆盖**删掉的只是新键，routeKeyOf
   * 的最后一层（逐键归一化比对）立刻把那条 20 又翻回来——用户点了「跟随默认」，输入
   * 框却跳回 20。反过来，「输入 5 又跳回 20」也是同一件事：读端读到任意一条旧写法，
   * 显示的就不是刚写进去的那个数。两半都必须清掉。
   *
   * 规则：
   *  · 写入：只删**严格同一条路由**（canonicalProvider 相等）上同名模型的其它写法。
   *    裸名键是同名所有路由的共同别名（见 routeKeyOf 的 allowBareAlias），写入时删
   *    它等于顺手抹掉另一条路由的上限；
   *  · 清除：连**裸名键**一起删（includeBareAliases），那正是读端又读到数字的那个键。
   *    它本来就是「这个模型」唯一一份配置、两条路由共读，谁清都该真的清掉，否则
   *    「跟随默认」当场被别名读回来，看起来像清除无效。
   *
   * @param {string} keep - 刚刚写入的那把键（不动它；清除时传空串）。
   * @param {string} provider - 请求里的 provider（任意写法）。
   * @param {string} model - 请求里的 model（任意写法）。
   * @param {boolean} includeBareAliases - 是否连裸名键一起删（清除时传 true）。
   * @returns {string[]} 被删掉的键。
   */
  function pruneModelConcurrencyHistory(keep, provider, model, includeBareAliases) {
    const wantModel = normalizeModel(model)
    const wantProvider = canonicalProvider(resolveRouteId(provider))
    const removed = []
    for (const other of [...modelConcurrency.keys()]) {
      if (other === keep) continue
      const cut = other.indexOf('/')
      if (cut <= 0) continue
      if (normalizeModel(other.slice(cut + 1)) !== wantModel) continue
      const provOfKey = other.slice(0, cut)
      const sameRoute = canonicalProvider(provOfKey) === wantProvider
      const bareAlias = includeBareAliases === true
        && providerIdentity(provOfKey).prefix === ''
        && provOfKey !== wantProvider
      if (!sameRoute && !bareAlias) continue
      modelConcurrency.delete(other)
      removed.push(other)
    }
    return removed
  }

  function concurrencyLimitOf(provider, model) {
    // routeKeyOf 而不是 failKey：用户可能按裸名配过（旧版记账键一律是裸名），
    // 那条覆盖仍要落到这条路由上；带前缀的写法则只读自己的键。
    // allowBareAlias：这张表是**用户手写**的（旧版按裸名配过 minimax 的上限），
    // 那条值要在升级后继续生效，否则用户的配置会静默失效。
    return modelConcurrency.get(routeKeyOf(modelConcurrency, provider, model, true)) ?? defaultConcurrency
  }

  /**
   * 实时速度的字符→token 换算：1 token ≈ 4 字符。
   *
   * 实时读数拿不到真实 token 数——适配器把 `usage` 放在流的末尾，看到它的时候
   * 请求已经结束了。所以只有在跑的这段时间里按字符估；请求一结束，看板就改用
   * 流末尾那份精确 usage 算出来的历史值。估到一位小数已经够用，这个数本来
   * 就是给人看「这条链路现在跑得多快」，不参与任何计费。
   */
  const CHARS_PER_TOKEN = 4

  /** 排队等槽位超时后交给路由的失败码；不在宿主的默认可重试码表里，因此不会原地重试 */
  const CAPACITY_TIMEOUT_CODE = 'CAPACITY_TIMEOUT'

  /**
   * 占一格并发，返回释放函数。
   *
   * @param {string} key - `provider/model`。
   * @returns {() => void} 释放函数；重复调用安全，并会唤醒一个等槽位的人。
   */
  function takeOccupancy(key) {
    inflightByModel.set(key, (inflightByModel.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const now = (inflightByModel.get(key) ?? 1) - 1
      if (now <= 0) inflightByModel.delete(key)
      else inflightByModel.set(key, now)
      wakeOneWaiter(key)
    }
  }

  /**
   * 唤醒一个等槽位的人（只有「整组都满」那条路会挂在这里）。
   *
   * 唤醒只告诉他「有人释放了」，槽位可能立刻被别的请求抢走，所以他要自己再看一次。
   *
   * @param {string} key - `provider/model`。
   * @returns {void}
   */
  function wakeOneWaiter(key) {
    const waiters = waitingByModel.get(key)
    if (waiters === undefined || waiters.length === 0) return
    const next = waiters.shift()
    if (waiters.length === 0) waitingByModel.delete(key)
    next()
  }

  /**
   * 该路由此刻被占了几格。
   *
   * @param {string} key - `provider/model`。
   * @param {string} [exceptSessionId] - 不计入的会话：它自己那一格不该挡住它自己。
   * @returns {number} 占用格数。
   */
  function occupiedOf(key, exceptSessionId) {
    const total = inflightByModel.get(key) ?? 0
    if (exceptSessionId === undefined) return total
    const held = sessionHolds.get(exceptSessionId)
    return held !== undefined && held.key === key ? Math.max(0, total - 1) : total
  }

  /**
   * 占一格并发；满了**立刻**失败，不排队。
   *
   * 为什么不在闸门里等：闸门挂在 `llm/stream`，那里改不了 provider/model（selection 在
   * pre-step 已冻结），闸门唯一能推动切换的动作就是把这次调用判成失败，让宿主走
   * agent/request-error → 本插件的分组路由接手。旁边往往就有空闲模型，让用户盯着一个
   * 不动的会话等槽位，正是这个插件要消除的体验。
   *
   * 「整组模型都满、路由无处可换」不在这里等，由 routeAfterModelFailure 用
   * `awaitSlotFree` 接手——只有那里才知道「一个可换的目标都没有」。
   *
   * 无论 `limit` 是多少都会计数 `inflightByModel`：`limit` 只决定满了之后放行还是判失败，
   * 不决定要不要统计。看板要给「没配上限」的模型显示当前并发数，靠的就是这条计数。
   *
   * @param {string} key - `provider/model`。
   * @param {number} limit - 上限，0 = 不限（永远占得到，但仍占一格计数）。
   * @param {boolean} [force] - 满了也占（只给测速用，见 speedTestCallOptions）；
   *   这次调用会照常计数，只是不判失败，因此上限可能短暂被超出。
   * @param {string} [exceptSessionId] - 不计入的会话（它自己已经占着这一格）。
   * @returns {() => void} 释放函数；重复调用安全。
   * @throws 槽位已满时抛 `{ code: CAPACITY_TIMEOUT_CODE }`。
   */
  function acquireSlot(key, limit, force, exceptSessionId) {
    // 不限上限（limit=0）：照常计数。计数与上限是两件事——看板的「当前进行中」问的是
    // 「此刻有几格被占着」，没配上限的模型一样在占，提前返回空释放会让这些行永远显示 0。
    if (limit <= 0) return takeOccupancy(key)
    const inflight = occupiedOf(key, exceptSessionId)
    if (inflight < limit || force === true) return takeOccupancy(key)
    // 满了：不占格、不入队，直接把这次调用判成失败，让分组路由换组内其它模型。
    const err = new Error(`${key} 的并发已满（${inflight}/${limit}），立刻换组内其它模型`)
    err.code = CAPACITY_TIMEOUT_CODE
    throw err
  }

  /**
   * 让会话占住这条路由的那一格（本轮第一笔请求时调用）。
   *
   * 会话原来占的是别的 key（上一轮换了模型，或本轮换了模型）时，新的一格占稳之后
   * 才还掉旧的：占不到就让这次调用按「并发已满」失败，由路由把这个会话换到别处去。
   *
   * @param {string} sessionId - 会话 id。
   * @param {string} key - 该会话这一轮要占的 `provider/model`。
   * @param {{provider: string, model: string}} route - 记账用的路由身份，只进日志。
   * @param {number} limit - 上限，0 = 不限。
   * @returns {void}
   * @throws 槽位已满时抛 `{ code: CAPACITY_TIMEOUT_CODE }`。
   */
  function holdSessionSlot(sessionId, key, route, limit) {
    const previous = sessionHolds.get(sessionId)
    if (previous !== undefined && previous.key === key) return
    const release = acquireSlot(key, limit, false, sessionId)
    sessionHolds.set(sessionId, { key, provider: route.provider, model: route.model, since: Date.now(), release })
    if (previous !== undefined) previous.release()
  }

  /**
   * 还掉一个会话的占位。
   *
   * @param {string} sessionId - 会话 id。
   * @param {string} [why] - 释放原因，只进日志。
   * @returns {boolean} 确实还掉了一格则为 true。
   */
  function releaseSessionHold(sessionId, why) {
    const held = sessionHolds.get(sessionId)
    if (held === undefined) return false
    sessionHolds.delete(sessionId)
    held.release()
    if (why !== undefined) ctx.logger.info(`[model-failover] 会话 ${sessionId} 释放 ${held.provider}/${held.model} 的并发占位（${why}）`)
    return true
  }

  /**
   * 丢掉「会话已经不在跑」的占位。
   *
   * 正常释放走 `agent/status` 的 idle 边沿与 `agent/disposed`。但驱动器在异常分支上
   * 未必回到 idle，插件也可能在会话运行中途被卸载重载；占位一旦漏掉，那个模型的这一格
   * 就再也空不出来。所以每次取用前都对一遍「这个会话还活着、并且还在 running 吗」。
   *
   * 读不到 agents 服务、或 agent 没有报出运行态时**不动**任何占位：那都是「读不到」，
   * 不是「已经空闲」。宁可留一个待回收的格子，也不能误放掉正在跑的会话的那一格。
   *
   * @returns {void}
   */
  function reapStaleHolds() {
    if (sessionHolds.size === 0) return
    let agentsService
    try { agentsService = ctx.get('agents') } catch { return }
    if (!agentsService || typeof agentsService.get !== 'function') return
    for (const sessionId of [...sessionHolds.keys()]) {
      let agent
      try { agent = agentsService.get(sessionId) } catch { continue }
      if (agent === null || agent === undefined) {
        releaseSessionHold(sessionId, '会话已不在注册表')
        continue
      }
      if (typeof agent.status !== 'string' || agent.status === 'running') continue
      releaseSessionHold(sessionId, '会话已空闲')
    }
  }

  /**
   * 这次调用算不算**会话自己这一轮**的请求（决定按会话占位还是各占一格）。
   *
   * 宿主的约定是「普通对话请求不带 purpose，辅助调用带」（见 GenerateOptions.purpose），
   * 摘要、标题、测速、局域网转发都属于后者：它们绝不能去动会话本轮的占位——那会让
   * 会话在跑工具期间丢掉原本属于自己的那一格。
   *
   * @param {{sessionId?: unknown, purpose?: unknown}} options - 本次调用参数。
   * @returns {string|null} 会话 id；不属于会话本轮请求时为 null。
   */
  function turnSessionIdOf(options) {
    if (options?.purpose !== undefined) return null
    return callerSessionIdOf(options)
  }

  /**
   * 这次调用是哪个会话发起的（不看 purpose）；无会话的调用（测速、局域网转发）为 null。
   *
   * @param {{sessionId?: unknown}} options - 本次调用参数。
   * @returns {string|null} 会话 id；不从会话发起时为 null。
   */
  function callerSessionIdOf(options) {
    const raw = options?.sessionId
    return typeof raw === 'string' && raw !== '' ? raw : null
  }

  /**
   * 这次辅助调用能不能**搭**在该会话已有的占位上（不再另占一格）。
   *
   * 摘要、标题这类调用确实属于某个会话，并且绝大多数就打在会话自己当前的模型上。
   * 若让它们各占一格，配了 `limit: 1` 的模型上会话一跑起来就没法压缩——闸门只会
   * 看到「并发已满」。所以同会话、同路由的辅助调用直接透传；打在别的路由上才另占一格。
   *
   * @param {string} sessionId - 发起该调用的会话。
   * @param {string} key - 本次要用的 `provider/model`。
   * @returns {boolean} 可以搭现有占位时为 true。
   */
  function ridesOnSessionHold(sessionId, key) {
    const held = sessionHolds.get(sessionId)
    return held !== undefined && held.key === key
  }

  /**
   * 该模型此刻有没有空槽位（不排队就占得到），**不补收**漏掉的占位。
   *
   * 读占用必须走 `routeKeyOf(inflightByModel, …)`：闸门是按**注册表 id**（ofm-qoder 这种）
   * 记的账，分组条目写的却是裸名（qoder）。直接用 `failKey(裸名)` 读的是一个永远为 0 的桶，
   * 于是「并发已满的模型」在挑选时看起来是空的——这正是「满的模型还被路由一次、报错再换」
   * 的来源。`hasFreeSlot` 与 `pickCandidate` 必须共用这一口径。
   *
   * 「并发冷却中」也算没有：冷却记录说的是「它刚刚满了」，路由不该把一个刚报满的模型
   * 当空闲模型用。
   *
   * @param {string} provider - provider id（任意写法）。
   * @param {string} model - model id。
   * @param {string} [exceptSessionId] - 不计入的会话：它自己那一格不算「被占」。
   * @returns {boolean} 现在就能占到槽位则为 true。
   */
  function hasFreeSlotNow(provider, model, exceptSessionId) {
    if (capacityCooldownOf(provider, model) !== null) return false
    const limit = concurrencyLimitOf(provider, model)
    if (limit <= 0) return true
    return occupiedOf(routeKeyOf(inflightByModel, provider, model), exceptSessionId) < limit
  }

  /**
   * 同 {@link hasFreeSlotNow}，但先补收一次漏掉的占位（会话异常退出留下的那种）。
   *
   * @param {string} provider - provider id（任意写法）。
   * @param {string} model - model id。
   * @param {string} [exceptSessionId] - 不计入的会话：它自己那一格不算「被占」。
   * @returns {boolean} 现在就能占到槽位则为 true。
   */
  function hasFreeSlot(provider, model, exceptSessionId) {
    reapStaleHolds()
    return hasFreeSlotNow(provider, model, exceptSessionId)
  }

  /**
   * 等某个模型的槽位释放——只用在「整组模型都满、无处可换」这一条路上。
   *
   * 模型自己的槽满了不会在这里等（闸门立刻失败，交给路由换模型）；只有路由把整组都挑
   * 了一遍、连兜底候选都满时，等待才是唯一能推进的动作——不等就只剩把这一轮判失败。
   *
   * @param {string} key - `provider/model`。
   * @param {number} limit - 该模型的上限；0 = 不限（永远有空位）。
   * @param {number} timeoutMs - 最多等多久；0 = 无限等。
   * @param {string} [exceptSessionId] - 不计入的会话：它自己那一格不算「被占」。
   * @returns {Promise<boolean>} true = 现在就有空位或等到了；false = 超时。
   */
  async function awaitSlotFree(key, limit, timeoutMs, exceptSessionId) {
    if (limit <= 0) return true
    if (occupiedOf(key, exceptSessionId) < limit) return true
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : null
    for (;;) {
      const remaining = deadline === null ? null : deadline - Date.now()
      if (remaining !== null && remaining <= 0) return false
      const woken = await new Promise((resolve) => {
        const waiters = waitingByModel.get(key) ?? []
        // settle 保证「唤醒 / 超时」只有第一个生效，且都把自己从队列摘掉。
        let settled = false
        let timer = null
        const detach = () => {
          const rest = (waitingByModel.get(key) ?? []).filter(w => w !== wake)
          if (rest.length === 0) waitingByModel.delete(key)
          else waitingByModel.set(key, rest)
        }
        const finish = (value) => {
          if (settled) return
          settled = true
          detach()
          if (timer !== null) clearTimeout(timer)
          resolve(value)
        }
        const wake = () => finish(true)
        waiters.push(wake)
        waitingByModel.set(key, waiters)
        if (remaining !== null) timer = setTimeout(() => finish(false), remaining)
      })
      if (!woken) return false
      // 唤醒只说明有人释放了，槽位可能已被同组别的请求抢走，所以要重新看一次。
      if (occupiedOf(key, exceptSessionId) < limit) return true
    }
  }

  /* ---- 并发冷却：临时把某个模型挡在路由之外，到期自动恢复 ---- */
  //
  // 与 failedList（当日失败）刻意分开：并发打满是**暂时的**，账号池几十秒后就放行，
  // 写进当日失败会让这个模型一整天不参与路由。这里只记一个到期时刻：
  //  · routable() 期间不选它（等价于「临时换到组内其它模型」）；
  //  · 到期后它自动回到候选，无需用户点「恢复」。
  // 每条记录还带上「因为什么」与「谁把它换走的」，看板与失败页可直接展示。
  /** modelKey -> { until: number, at: number, reason: string } */
  const capacityCooldowns = new Map()

  /** 并发冷却时长：默认 30s，够覆盖一次账号池放行；`config.capacityCooldownMs` 可调。 */
  const capacityCooldownMsRaw = config.capacityCooldownMs
  const capacityCooldownMs = Number.isInteger(capacityCooldownMsRaw) && capacityCooldownMsRaw >= 0
    ? capacityCooldownMsRaw
    : 30_000
  if (capacityCooldownMsRaw !== undefined && capacityCooldownMs !== capacityCooldownMsRaw) {
    ctx.logger.warn(`[model-failover] config.capacityCooldownMs=${JSON.stringify(capacityCooldownMsRaw)} 非法（需 >=0 的整数），回退 30000`)
  }

  /**
   * 该模型此刻是否因并发被临时挡在路由之外。
   * @param {string} provider - provider id。
   * @param {string} model - model id。
   * @returns {{until: number, at: number, reason: string}|null} 冷却记录；未冷却为 null。
   */
  function capacityCooldownOf(provider, model) {
    if (capacityCooldownMs <= 0) return null
    const key = routeKeyOf(capacityCooldowns, provider, model)
    const entry = capacityCooldowns.get(key)
    if (!entry) return null
    if (Date.now() >= entry.until) { capacityCooldowns.delete(key); return null }
    return entry
  }

  /**
   * 记一次并发冷却：该模型从现在起 `capacityCooldownMs` 内不参与路由挑选。
   *
   * @param {string} provider - provider id。
   * @param {string} model - model id。
   * @param {string} reason - 人类可读原因（账号池 capped / 排队超时 …）。
   * @returns {void}
   */
  function markCapacity(provider, model, reason) {
    if (capacityCooldownMs <= 0) return
    const now = Date.now()
    capacityCooldowns.set(failKey(provider, model), {
      until: now + capacityCooldownMs,
      at: now,
      reason: String(reason).slice(0, 200),
    })
  }

  /**
   * 这个失败是不是「并发/容量」类，而不是模型真的坏了。
   *
   * 两类都算：闸门自己的排队超时，以及 codearts 账号池全部打满时那句 429 soft_rate
   * （「当前没有可用账号」其实是并发满，账号本身没坏）。
   *
   * @param {{code?: string, status?: number, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {boolean} 命中则为 true。
   */
  function isCapacityFailure(failure) {
    if (!failure) return false
    if (String(failure.code ?? '') === CAPACITY_TIMEOUT_CODE) return true
    const message = String(failure.message ?? '')
    if (/当前没有可用账号/.test(message)) return true
    return false
  }

  /**
   * billion-context 的 429 限流闸门回绝（#4204）的状态码。
   *
   * 上游连续 429 后 bili 不再放大重试，改为在**本机**把请求挡下，零 egress：
   *  · `bili_throttle_hold`（429）：`… is holding outbound sends until <ISO> (~Ns, exponential backoff) …`
   *  · `bili_throttle_terminal`（424）：连续次数打满，`… resend manually once the provider recovers
   *    (a background probe keeps checking at most every Ns)`。
   */
  /** 额度耗尽类失败的机器码：渠道包把各家上游的 402/额度码统一收敛成这些名字。 */
  const QUOTA_EXHAUSTED_CODE = /QUOTA|INSUFFICIENT_?BALANCE|INSUFFICIENT_?CREDITS/i
  /**
   * 额度耗尽类失败的上游文案。
   *
   * 覆盖面来自渠道包各自的判定（pack.js 的 isQuotaError / isLoomyQuotaError /
   * isZcodeQuotaExhausted / TRAE 的 QUOTA_EXCEEDED_MARKERS）：中文侧是「积分不足」
   * 「余额不足」「额度已用尽」，英文侧是 insufficient points/balance/credits 与
   * quota exceeded。它们都指向同一件事：**这个账号的钱用完了**，不是打得太猛。
   */
  const QUOTA_EXHAUSTED_TEXT = /积分不足|积分已用尽|余额不足|余额已用尽|额度(?:已)?用尽|额度不足|insufficient[_\s-]*(?:points|balance|credits|quota|funds)|quota[_\s-]*(?:exceed|exhaust)|exceeded the quota/i
  /** 明确写着「限流」的报文：与额度耗尽冲突时以它为准（见 isQuotaExhaustedFailure）。 */
  const RATE_LIMIT_TEXT = /rate[_\s-]*limit|too many requests|均在限流中|限流中|throttl/i
  /**
   * 渠道插件「整池都没得用」的固定话术：账号池把每个可用账号都判成了限流。
   *
   * 它说的是**此刻**（等解禁就恢复），不是「这个模型今天坏了」。有的报文顺带给解禁时刻
   * （见 unlockTimeOf），有的只给一句「所有账号均受限」——两种都是临时失败。
   */
  const ACCOUNTS_ALL_LIMITED_TEXT = /可用账号均在限流中|账号均在限流中|所有账号对该模型均受限|accounts?\s+(?:are\s+)?(?:all\s+)?rate[\s_-]*limited/i

  /**
   * 这个失败是不是「账号额度/积分用完了」。
   *
   * 与限流分开判的理由：两者的恢复方式相反。限流是等一会儿自己就好，换账号拿到的
   * 是同一条 hold（bili 按账号+主机记，见 rateLimitHoldOf）；额度耗尽则是这个账号
   * 短期内都不会好，换账号**正是**有效处置，而等下去毫无意义。
   *
   * 所以它必须压过限流判定：上游给额度耗尽配 429 是常见的（不少网关把 402 复用成
   * 429），只看状态码会把「该换号」误判成「该退避」。反向则不能压：报文明确写着
   * rate limit / too many requests 时按限流处理——有的渠道额度充足也照样限流。
   *
   * @param {{code?: string, status?: number, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {boolean} 命中则为 true。
   */
  function isQuotaExhaustedFailure(failure) {
    if (!failure) return false
    const message = String(failure.message ?? '')
    if (RATE_LIMIT_TEXT.test(message)) return false
    if (Number(failure.status) === 402) return true
    if (QUOTA_EXHAUSTED_CODE.test(String(failure.code ?? ''))) return true
    return QUOTA_EXHAUSTED_TEXT.test(message)
  }

  const BILI_THROTTLE_HOLD_CODES = new Set(['bili_throttle_hold', 'bili_throttle_terminal'])
  /** 临时失败的时限下限/上限：解析出的时刻越界时夹进这个区间。 */
  const TEMPORARY_FAILURE_MIN_MS = 1_000
  const TEMPORARY_FAILURE_MAX_MS = 60 * 60_000
  /** 账号池明说「将于 X 解禁」时的上限：那个时刻是权威的，只防解析出离谱的年份。 */
  const TEMPORARY_FAILURE_MAX_UNLOCK_MS = 24 * 60 * 60_000
  /** terminal 分支不写到期时刻，只承诺「最多每 N 秒探一次」，取这个默认值。 */
  const BILI_THROTTLE_PROBE_MS = 30_000
  /** 上游没给恢复时刻的普通限流：给一个保守的退避时长，到期自动回到候选。 */
  const RATE_LIMIT_DEFAULT_MS = 60_000

  /**
   * 这次失败是不是**定时恢复**的临时错误（限流/节流），是的话返回它的到期时刻。
   *
   * 这类失败的成因是「此刻打得太猛」，上游自己会在一段时间后放行，与「模型坏了」
   * 的处置完全不同，三处必须一致：
   *  · 不写当日失败——凭一条限流报文把模型停用到下一个日界是错的；
   *  · 不换账号重试——bili 的闸门按「账号+主机」记，同渠道换号拿到的是同一条 hold；
   *  · 换到组内其它模型并续跑——本函数返回到期时刻，路由据此把该模型排除出候选，
   *    到期自动恢复（`temporaryFailureOf` 到期即删）。
   *
   * 判据收六路，任一命中即算：
   *  · 宿主给出的 `providerRetryAfterMs`（上游 `Retry-After` 解析出的毫秒数）——最准；
   *  · HTTP 状态码 429（限流）/ 424（bili 限流闸门的终态）；
   *  · 机器码里的限流/节流字样，与 `isRateLimitLike` 同一套判据（RATE/LIMIT/THROTTLE），
   *    保证「插件认作限流的失败」一定走临时失败这条路；
   *  · bili 闸门自己的两个码与那两句报文（最明确的证据，保留原判据）；
   *  · 渠道插件的账号池话术「可用账号均在限流中 / 所有账号对该模型均受限」——它把每个
   *    账号都判成限流了，却抛 `QUOTA_EXCEEDED`、状态码也没有 429；
   *  · 同一句话带解禁时刻（`将于 2026/12/1 16:31:27 解禁`），这时那个时刻就是到期时间。
   *
   * 文案不作为唯一判据：适配器会把 bili 的响应压成自己的 `RATE_LIMIT`/`429`，
   * `bili_throttle_*` 往往传不到插件这一层。
   *
   * 时刻优先取上游自己给的 `providerRetryAfterMs`，其次取 bili 报文里的绝对时间
   * （`until 2026-11-23T22:01:49.355Z`），再取相对秒数（`~591s` / `every 30s`），
   * 都没有则按 bili 终态用探测周期、其余限流用保守退避时长兜底。
   *
   * @param {{code?: string, status?: number, message?: string, providerRetryAfterMs?: number}|undefined} failure - 宿主给出的失败事实。
   * @returns {{until: number, reason: string}|null} 到期时刻与原文；不是定时恢复类失败则为 null。
   */
  function rateLimitHoldOf(failure) {
    if (!failure) return null
    // 额度耗尽的报文有时也带 429（网关把 402 复用成 429）。那属于「换号能解决」，
    // 按限流处理会把只有换号有效的一类失败变成干等，见 isQuotaExhaustedFailure。
    if (isQuotaExhaustedFailure(failure)) return null
    const message = String(failure.message ?? '')
    const code = String(failure.code ?? '')
    const biliByCode = BILI_THROTTLE_HOLD_CODES.has(code)
    const biliByText = /bili is holding outbound sends until\s+\S+/i.test(message)
      || /bili stops amplifying after\s+\d+\s+consecutive rate limits/i.test(message)
    // 与 isRateLimitLike 同一套判据（状态码 429 或机器码里的 RATE/LIMIT/THROTTLE），
    // 外加 bili 终态的 424：插件认作限流的失败必须走临时失败，不能落到当日失败。
    const byRateLimit = isRateLimitLike(failure) || Number(failure.status) === 424
    const retryAfter = Number(failure.providerRetryAfterMs)
    const byRetryAfter = Number.isFinite(retryAfter) && retryAfter > 0
    // 「可用账号均在限流中，最近一个将于 <时刻> 解禁」：渠道插件在**自己这边**就把账号
    // 全判成限流了，抛出来的码却是 QUOTA_EXCEEDED（额度耗尽），状态码也没有 429。
    // 只看码会把它当「模型今天不能用了」——可报文里写着精确的解禁时刻，那正是上游在说
    // 「等一会儿」。所以文案里有解禁时刻也算一路判据，并且直接拿那个时刻当到期时间。
    const unlockedAt = unlockTimeOf(message)
    // 渠道插件的账号池自己说「可用账号全被判成限流」：同样是「等一会儿」，只是不一定
    // 附带解禁时刻（modelscope 那条只写「所有账号对该模型均受限（…rate_limit）」）。
    // 不带时刻时用普通限流的保守退避，绝不落到当日失败。
    const byAccountPool = ACCOUNTS_ALL_LIMITED_TEXT.test(message)
    if (!biliByCode && !biliByText && !byRateLimit && !byRetryAfter && !byAccountPool && unlockedAt === null) return null

    const now = Date.now()
    let until = null
    // 上游自己给的恢复时刻最准，优先用它。
    if (byRetryAfter) until = now + retryAfter
    if (until === null) {
      const absolute = /holding outbound sends until\s+(\S+)/i.exec(message)
      if (absolute !== null) {
        const parsed = Date.parse(absolute[1].replace(/[),.;]+$/, ''))
        if (Number.isFinite(parsed)) until = parsed
      }
    }
    if (until === null) {
      const relative = /~(\d+)s\b/.exec(message) ?? /every\s+(\d+)s\b/i.exec(message)
      const seconds = relative === null ? NaN : Number(relative[1])
      if (Number.isFinite(seconds) && seconds >= 0) until = now + seconds * 1000
    }
    // 渠道插件给的解禁时刻是绝对时间，优先用它：那是这条链路真正会恢复的时刻。
    if (unlockedAt !== null) until = unlockedAt
    if (until === null) until = now + (biliByCode || biliByText ? BILI_THROTTLE_PROBE_MS : RATE_LIMIT_DEFAULT_MS)
    // 账号池给出的解禁时刻可能远在几小时之后（「最近一个将于次日 00:00 解禁」）。上限按
    // 1 小时夹会把这种「确实要等很久」的失败改成每小时重试一次，白烧上游；所以带解禁
    // 时刻的走 24 小时上限，其余（bili 闸门、普通限流）仍按 1 小时。
    const maxMs = unlockedAt === null ? TEMPORARY_FAILURE_MAX_MS : TEMPORARY_FAILURE_MAX_UNLOCK_MS
    const clamped = Math.min(Math.max(until, now + TEMPORARY_FAILURE_MIN_MS), now + maxMs)
    return { until: clamped, reason: message.trim().slice(0, 400) }
  }

  /**
   * 这次限流是不是**账号/主机级**的——同账号的其它模型拿到的也是同一条 hold。
   *
   * bili 的闸门按 `host + 凭据指纹` 记（`holdKey`），只有报文里带 `for model "X"` 时才是
   * 模型级（见 billion-context 的 makeReject）。账号级的 hold 期间继续换候选，每个候选都会
   * 撞同一条 429、各记一笔，于是「一个模型限流」变成「全组都记了一条限流」。所以前端/网关
   * 的候选循环应当在第一次撞上账号级 hold 时就停（见 lanRuntime.stopsRotation）。
   *
   * 只认 bili 自己的那两句报文：渠道插件的「可用账号均在限流中」说的是**这个模型**的账号
   * 全受限，换个模型可能立刻可用，不能据此停掉整个候选循环。
   *
   * @param {{code?: string, status?: number, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {boolean} 是账号级 hold 则为 true。
   */
  function isAccountWideHold(failure) {
    if (!failure) return false
    if (rateLimitHoldOf(failure) === null) return false
    const message = String(failure.message ?? '')
    const biliHold = BILI_THROTTLE_HOLD_CODES.has(String(failure.code ?? ''))
      || /bili is holding outbound sends until/i.test(message)
      || /bili stops amplifying after\s+\d+\s+consecutive rate limits/i.test(message)
    if (!biliHold) return false
    return !/ for model "/i.test(message)
  }

  /**
   * 临时失败：带到期时刻的「失败」，到期自动从失败列表里恢复。
   *
   * 与 failedList（当日失败，按北京时间的日界重置）刻意分开，因为两者的**原因寿命**
   * 完全不同：当日失败是「这个模型今天不能用」，要人工恢复或等日界；这里的失败是
   * 「上游说你限流了，N 秒后再来」——上游自己会恢复，把它写成当日失败等于凭一条
   * 限流报文停用模型一整天。
   *
   * 单独成表还有一个必须的理由：bili 的限流闸门是按**账号+主机**记的（`holdKey`），
   * 换到同渠道另一个账号拿到的还是同一条 hold，所以「换号重试」在这一类失败上无效，
   * 只能临时退避再回来。
   *
   * modelKey -> { until, at, code, reason, provider, model }
   */
  const temporaryFailures = new Map()

  /**
   * 该模型此刻是否处于临时失败中。
   *
   * 到期即删：这就是「到时间自动从失败列表恢复」，不需要定时器扫全表，
   * 也不需要用户点恢复。
   *
   * @param {string} provider - provider id（裸名）。
   * @param {string} model - model id。
   * @returns {{until: number, at: number, code: string|null, reason: string, provider: string, model: string}|null} 未到期则返回记录。
   */
  function temporaryFailureOf(provider, model) {
    // 不带 allowBareAlias：这张表只在内存里、只按路由身份写（见 markTemporaryFailure），
    // 没有「用户手写裸名」这回事；裸名别名会让 caa-minimax 读到 ofm-minimax 的那条。
    const key = routeKeyOf(temporaryFailures, provider, model)
    const entry = temporaryFailures.get(key)
    if (entry === undefined) return null
    if (Date.now() >= entry.until) { temporaryFailures.delete(key); return null }
    return entry
  }

  /**
   * 记一次临时失败。
   *
   * @param {string} provider - provider id（裸名）。
   * @param {string} model - model id。
   * @param {{until: number, reason: string}} hold - `rateLimitHoldOf` 的结果。
   * @param {string|null} code - 上游给的错误码，仅用于展示。
   * @returns {void}
   */
  function markTemporaryFailure(provider, model, hold, code) {
    temporaryFailures.set(failKey(provider, model), {
      until: hold.until,
      at: Date.now(),
      code: code === null || code === undefined ? null : String(code).slice(0, 32),
      reason: hold.reason,
      provider,
      model,
    })
  }

  /**
   * 清掉该模型的临时失败（成功轮与手动恢复都要清）。
   *
   * @param {string} provider - provider id。
   * @param {string} model - model id。
   * @returns {boolean} 是否真的清掉了一条。
   */
  function clearTemporaryFailure(provider, model) {
    // clearKeysOf：成功轮上报的 id 与记下那条可能写法不同（ofm-qoder 与裸 qoder），
    // 只按 failKey 删会漏掉自己刚写的那一条。caa-minimax 的记录不会被 ofm-minimax 清掉。
    return clearKeysOf(temporaryFailures, provider, model) > 0
  }

  /** 全部临时失败（已过期的先剔掉），供 /status 与失败页展示。 */
  function listTemporaryFailures() {
    const now = Date.now()
    const live = []
    for (const [key, entry] of temporaryFailures) {
      if (now >= entry.until) { temporaryFailures.delete(key); continue }
      live.push(entry)
    }
    return live
  }

  /**
   * 把历史 failed.json 里「其实是限流」的当日失败改成临时失败。
   *
   * 旧判据只看码与状态：渠道插件抛的 `QUOTA_EXCEEDED` 配「可用账号均在限流中…将于 X
   * 解禁」，状态码没有 429，于是被写进当日失败、停用到下一个日界。判据修好之后新失败
   * 不会再这样记，但**已经落盘的那几条**仍会挡住模型一整天——升级当场就该放行。
   *
   * 只动今天这一批，且只动 rateLimitHoldOf 认得的；其余（真额度耗尽、请求被拒）原样
   * 保留。幂等：迁过的条目从 failedList 里删掉，下次启动没有可迁的。
   */
  ;(() => {
    if (!Array.isArray(failedList) || failedList.length === 0) return
    const d = todayKey()
    const keep = []
    const now = Date.now()
    let migrated = 0
    for (const f of failedList) {
      if (!f || f.day !== d || !f.provider || !f.model) { keep.push(f); continue }
      const hold = rateLimitHoldOf({ code: f.code ?? '', message: f.reason ?? '' })
      if (hold === null) { keep.push(f); continue }
      // 旧记录里的 provider 是裸名（旧版记账一律剥前缀），换成它此刻真正指向的那条路由：
      // 路由与看板随后都按带前缀的 id 查，留在裸名下就成了查不到的死记录。
      const provider = liveProviderIdOf(f.provider)
      const key = failKey(provider, f.model)
      const prev = temporaryFailures.get(key)
      // 已有更晚的临时失败就不缩短它。
      if (prev === undefined || prev.until < hold.until) {
        temporaryFailures.set(key, {
          until: hold.until,
          at: f.at ?? now,
          code: f.code === null || f.code === undefined ? null : String(f.code).slice(0, 32),
          reason: hold.reason,
          provider,
          model: f.model,
        })
      }
      migrated += 1
    }
    if (migrated === 0) return
    failedList = keep
    saveFailed()
    ctx.logger.info(`[model-failover] 把 ${migrated} 条历史当日失败改判为临时失败（限流类，到期自动恢复）`)
  })()

  /**
   * 上游用来表达「这条请求本身有问题」的机器码。
   *
   * 各家名字不一样：宿主会给出 CONTEXT_WINDOW_EXCEEDED / INVALID_ARGS，而上游可能
   * 直接把自己的码透传上来（例如 loomy 的 INVALID_REQUEST 配 400 与「内容太长了，
   * 请精简输入或开启新对话」）。它们指向同一件事，处置也必须是同一件：换模型——
   * 而不是换账号重试（同一个上限），也不是把模型停用一整天（换个请求它还能用）。
   */
  const REQUEST_REJECTED_CODES = new Set([
    'CONTEXT_WINDOW_EXCEEDED',
    'INVALID_ARGS',
    'INVALID_REQUEST',
    'CONTEXT_LENGTH_EXCEEDED',
    'MAX_TOKENS_EXCEEDED',
    'CONTENT_TOO_LONG',
  ])

  /**
   * 本机链路故障的默认退避时长（毫秒）。
   *
   * 比退化类（ofmDegenerateCooldownMs，默认 600s）短得多：本机链路恢复通常是
   * 秒级的（进程重启、端口恢复），没必要为一个健康模型挡掉十分钟。
   */
  const INFRA_FAILURE_COOLDOWN_MS = 60_000

  /**
   * 这个失败是不是「这条请求本身有问题」，换账号/原地重试都不会改变结果。
   *
   * 典型是上游按参数拒绝：输入超过模型上下文上限、请求体不合法、模型不支持该模态。
   * 这类失败的唯一有效处置是**换一个模型**（更大的上下文窗口、支持该模态的模型），
   * 所以本插件必须把它交给分组路由，并且跳过「换账号重试」——同一个模型换个账号，
   * 上限还是那个上限，重试只会白等。
   *
   * 判据取机器码与上游文案两条，任一命中即算：
   *  · 宿主规范化码与上游参数类码：见 REQUEST_REJECTED_CODES；
   *  · 上游文案：context/length 超限、prompt is too long、input too long、
   *    中文的「超过模型上限」与「内容太长了，请精简输入或开启新对话」，
   *    以及 adapter 把 400 归成 `client` 时附带的那句「按参数拒绝」。
   *
   * 判据要收在「这条请求超限/不合法」上：普通 400（请求体写坏、上游网关拒绝）
   * 仍按当日失败处理，否则一个真坏掉的模型会被无限换着重试。
   *
   * @param {{code?: string, status?: number, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {boolean} 命中则为 true。
   */
  function isRequestRejectedFailure(failure) {
    if (!failure) return false
    const code = String(failure.code ?? '').toUpperCase()
    if (REQUEST_REJECTED_CODES.has(code)) return true
    const message = String(failure.message ?? '')
    if (/prompt is too long|input (?:is )?too long|context[ _-](?:length|window)/i.test(message)) return true
    if (/maximum context length|exceed(?:s|ed|ing)? .{0,20}(?:context|token)/i.test(message)) return true
    // 「本次输入加上历史对话超过了模型上限」这类只有中文的上游文案
    if (/超过(?:了)?模型(?:的)?上限|输入.{0,6}超.{0,4}上限/.test(message)) return true
    // 上游把上下文超限说成「内容太长了」：换号与原地重试都无效，只能换窗口更大的模型
    if (/内容太[长多]|对话.{0,8}太[长多]|请精简(?:输入|上下文)|开启新对话/.test(message)) return true
    // 被上游按参数拒绝：与网络/账号/额度无关，换号无效
    if (/被上游按参数拒绝|该请求被上游(?:按参数)?拒绝/.test(message)) return true
    return false
  }

  /**
   * 这个失败是不是「本机链路/中间层挂了」——模型本身一点问题都没有。
   *
   * 典型场景：本机的压缩旁路（bili 路由）进程没起来或崩了，渠道插件于是报
   * 「所有账号均不可用（bili router: no instance answered / connect ECONNREFUSED
   * 127.0.0.1:18793）」；或者上游连接被拒、socket 半开、fetch 失败。
   *
   * 为什么必须单独分一类：这些报文里写着「所有账号均不可用」，字面上像「模型挂了」，
   * 但**账号池是好的，是本机到账号池之间的那一段路断了**。按「真失败」处理就会写
   * 当日失败，把一个完全健康的模型停用到下一个日界——实测里这一类误伤过
   * ofm-trae、caa-minimax、dsh-opencode-go、myopencode-go、cw-workbuddy 五个模型
   * 92 次。
   *
   * 处置：与「请求被拒」同一套——**不写当日失败**，只换模型续跑（换个模型仍走同一条
   * 本机链路，但至少这一轮不会白等）；并打一段**短冷却**（默认 60s），让链路恢复
   * 后自动回到候选。它不该被当成「这个模型坏了」。
   *
   * 判据（文案 + 机器码两条）：
   *  · 机器码：NETWORK / TRANSPORT / ECONNREFUSED / ECONNRESET / EPIPE / FETCH_FAILED；
   *  · 文案：连接被拒 / 连接被重置 / fetch failed / socket hang up / no instance answered /
   *    所有账号均不可用 / 本机 / 127.0.0.1 之类。
   *
   * 注意排除：上游额度耗尽（quota / 余额 / 积分）**不是**本机问题，仍走真失败；
   * 「所有账号均不可用」只在文案明确指向本机链路（bili router / no instance /
   * ECONNREFUSED）时才算，否则渠道插件的「账号都被限流了」会被误伤。
   *
   * @param {{code?: string, status?: number, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {boolean} 命中则为 true。
   */
  function isLocalInfraFailure(failure) {
    if (!failure) return false
    const code = String(failure.code ?? '').toUpperCase()
    if (INFRA_FAILURE_CODES.has(code)) return true
    const message = String(failure.message ?? '')
    if (!message) return false
    // 明确指向本机链路的措辞：bili 路由没实例、连不上 127.0.0.1、socket 断了。
    if (/no instance answered|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|fetch failed/i.test(message)) return true
    if (/bili router/i.test(message) && /(?:no instance|ECONNREFUSED|拒绝连接|连接失败)/i.test(message)) return true
    if (/所有账号均不可用/.test(message) && /(?:127\.0\.0\.1|localhost|bili|router|ECONNREFUSED|no instance)/i.test(message)) return true
    // 「连接被拒绝 / 连接被重置 / 无法连接上游」这类网络层措辞。
    if (/(?:连接|connect).{0,8}(?:被拒绝|被重置|重置|失败|超时)/i.test(message)) return true
    if (/本机(?:的)?(?:链路|代理|路由|中间层)/.test(message)) return true
    return false
  }

  /** 思考陷入病态重复时适配器给的机器码（dsh-providers-hub 的 sse loop guard）。 */
  const REASONING_LOOP_CODE = 'REASONING_LOOP'

  /**
   * bili 拒绝一轮请求时自报的错误类型：egress 账本里已有一行同样内容、但 id 是另一套
   * （`egress_identity`）。它拒的是「这一份信封」而不是模型：本轮字节根本没记进账本，
   * 也没走到上游生成，所以既不该换账号、也不该换模型、更不该排队续跑。
   *
   * @param {{code?: string, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {boolean} 命中则为 true。
   */
  function isEgressIdentityFailure(failure) {
    if (!failure) return false
    if (String(failure.code ?? '').toUpperCase() === 'EGRESS_IDENTITY') return true
    return /egress_identity/.test(String(failure.message ?? ''))
  }

  /** 同一会话本轮是否已经清过账本并重试，防止 400 循环把一轮拖死。 */
  const egressRecoveryAt = new Map()
  const EGRESS_RECOVERY_COOLDOWN_MS = 30_000

  /**
   * egress_identity 的现场恢复：清掉该会话在 bili 实例上的 egress 账本。
   *
   * 同一会话同一轮只允许恢复一次；重试后仍撞上同样的 400 就收尾，交给用户重发。
   * 多实例池关闭时错误来自 bili 自己的 lane（例如 18794），不再依赖池启用的日志看护。
   *
   * @param {any} agent Failing agent.
   * @param {string} id Conversation id.
   * @param {number|undefined} turn Current turn number.
   * @param {string} provider Effective provider id.
   * @param {string} model Current model name.
   * @param {any} failure Failure object.
   * @returns {Promise<'retried'|'already-retried'|'failed'>} What the caller should do.
   */
  async function recoverEgressIdentity(agent, id, turn, provider, model, failure) {
    const now = Date.now()
    const key = turn ?? -1
    const prev = egressRecoveryAt.get(id)
    if (prev !== undefined && prev.turn === key && now - prev.at < EGRESS_RECOVERY_COOLDOWN_MS) {
      return 'already-retried'
    }
    if (egressRecoveryAt.size > 256) egressRecoveryAt.clear()
    egressRecoveryAt.set(id, { turn: key, at: now })
    let result
    try {
      result = await resetBiliEgress(id)
    } catch (error) {
      result = { ok: false, attempts: 0, error: String(error?.message ?? error) }
    }
    if (result?.ok === true) {
      const detail = `reset ${result.port ?? '?'}${result.hadLog ? ' hadLog' : result.sessionLoaded ? ' sessionLoaded' : ''}`
      noteFailure(agent, provider, failure, 'egress-identity-recovered', { model, detail })
      ctx.logger.warn(`[model-failover] ${provider}/${model} 被 bili 以 egress_identity 拒绝：已清会话 ${id} 的 egress 账本（${detail}），本轮重试一次`)
      return 'retried'
    }
    noteFailure(agent, provider, failure, 'egress-identity', {
      model,
      detail: result?.error ?? `reset 尝试 ${result?.attempts ?? 0} 次未成功`,
    })
    ctx.logger.warn(`[model-failover] ${provider}/${model} 被 bili 以 egress_identity 拒绝：未能清掉会话 ${id} 的 egress 账本（尝试 ${result?.attempts ?? 0} 次），本轮收尾`)
    return 'failed'
  }

  /**
   * bili 的 egress 账本不变量故障（`egress_invariant_fault`，500）：账本里的一行在这一轮
   * 出站视图里整个元素不见了，且不属于 bili 允许的六种消失原因（折叠覆盖、reanchor、
   * fork/branch、折叠载体相邻、隐藏的压缩交换、kernel 摘要载体）。
   *
   * 它拒的是**这一份会话视图**，不是模型：模型、账号、上游全都好好的，坏的是本机 bili
   * 账本与这一轮报文的对应关系。所以处置只有一件——**换模型续跑**，并且**绝不**把它写成
   * 当日失败或临时失败：那会把一个完全健康的模型标成错误模型。
   *
   * 判据收在 bili 自报的类型串上：宿主给的是
   * `500: {"message":"ledger row rid N (msgid …) disappeared from the view …","type":"egress_invariant_fault"}`，
   * 机器码各家会改写，文案里的 type 才是带不走的证据。
   *
   * @param {{code?: string, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {boolean} 命中则为 true。
   */
  function isEgressInvariantFailure(failure) {
    if (!failure) return false
    if (String(failure.code ?? '').toUpperCase() === 'EGRESS_INVARIANT_FAULT') return true
    return /egress_invariant_fault/.test(String(failure.message ?? ''))
  }
  /**
   * 病态重复的文案判据。
   *
   * 机器码认本插件自己人那条路，文案认「机器码丢了」那条路：适配器可能被再包一层
   * （AggregateError / 别家路由的门面），failure.code 在中途被改写成 UNKNOWN，而报文
   * 里那句「病态重复」是它带不走的证据。故两条都收。
   *
   * @param {{code?: string, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {boolean} 命中则为 true。
   */
  function isReasoningLoopFailure(failure) {
    if (!failure) return false
    if (String(failure.code ?? '').toUpperCase() === REASONING_LOOP_CODE) return true
    return /病态重复|思考(?:陷入|.{0,6})重复|repetitive reasoning|degenerat(?:e|ion) loop/i.test(String(failure.message ?? ''))
  }

  /** 一轮被输出上限截断时合成的失败码：走的是与病态重复同一套处置（见 isDegenerateFailure）。 */
  const TURN_END_MAX_TOKENS_CODE = 'MAX_TOKENS_END'

  /**
   * 这个失败是不是**退化类**：思考陷入病态重复，或这一轮被输出上限截断。
   *
   * 两类的共同点是「模型没坏，只是这一条路走不通」：病态重复是这一段思考在空转，
   * 输出上限是这个模型的窗口装不下这一轮的回答。原地重试都只会再烧一遍同样的思考，
   * 所以处置必须是**换模型**，且与「真失败」分开记账——不写当日失败，只记一个带
   * 到期时刻的临时失败（见 routeAfterModelFailure 的 degenerate 分支）。
   *
   * @param {{code?: string, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {boolean} 命中则为 true。
   */
  function isDegenerateFailure(failure) {
    if (!failure) return false
    return isReasoningLoopFailure(failure)
      || String(failure.code ?? '').toUpperCase() === TURN_END_MAX_TOKENS_CODE
  }

  /**
   * 这个失败是不是**取消**（用户按停止、或上游掐断这一轮的流）。
   *
   * 取消与失败的处置相反：用户按停止是人的决定，自动换模型续跑等于否决它，
   * 所以那一路必须放行、不路由；只有上游自己掐断（信号没有因停止而 abort）才算
   * 「会话被中断」，需要换模型把话说完。
   *
   * @param {{code?: string, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {boolean} 命中则为 true。
   */
  function isAbortFailure(failure) {
    if (!failure) return false
    if (String(failure.code ?? '').toUpperCase() === 'ABORTED') return true
    return /abort|被中断|掐断/i.test(String(failure.message ?? ''))
  }

  /**
   * 读出这一轮取消的**原因**（宿主 cancel(cause) 放在信号 reason 上的那个对象）。
   *
   * 中断必须分两种：用户按停止（以及父会话收子代理、插件卸载）是人的/生命周期的
   * 决定，自动换模型续跑等于否决它；其余（别家插件在自己的 hook 里掐断、账户被登出后
   * 宿主自己 cancel）算「这一轮被外面打断」，需要换模型把话说完。
   *
   * @param {{aborted?: boolean, reason?: unknown}|undefined} signal - 本轮或本步的 AbortSignal。
   * @returns {{kind: string, reason: string|null}|null} 取消原因；没中止或读不出时为 null。
   */
  function cancelCauseOf(signal) {
    try {
      if (signal?.aborted !== true) return null
      const raw = signal.reason
      if (raw === null || typeof raw !== 'object') return null
      const kind = typeof raw.kind === 'string' ? raw.kind : null
      if (kind === null) return null
      return { kind, reason: typeof raw.reason === 'string' ? raw.reason : null }
    } catch { /* 读不到取消原因不是错误，按保守分支处理 */ }
    return null
  }

  /**
   * 这个取消原因是不是「人的决定」——不该被自动换模型覆盖。
   *
   * user 是用户按停止，parent 是父会话收掉子代理，disposed 是插件卸载/进程收尾。
   * 其余原因（典型是别家插件在自己的 hook 里 cancel）算外部打断，可以路由。
   *
   * @param {{kind?: string}|null|undefined} cause - cancelCauseOf 的结果，或 turn/end 的 reason。
   * @returns {boolean} 是人的决定则为 true。
   */
  function isUserStopCause(cause) {
    const kind = cause && typeof cause.kind === 'string' ? cause.kind : null
    return kind === 'user' || kind === 'parent' || kind === 'disposed'
  }

  /**
   * 这一轮的取消是不是用户（或生命周期）的决定。
   *
   * 读不出原因时按「是」处理：信号确实被 abort 了却没有可辨认的原因，宁可放过一次
   * 自动换模型，也不要与用户按下的停止对着干。
   *
   * @param {{aborted?: boolean, reason?: unknown}|undefined} signal - 本轮或本步的 AbortSignal。
   * @returns {boolean} 不该自动换模型则为 true。
   */
  function isUserStopSignal(signal) {
    if (signal?.aborted !== true) return false
    const cause = cancelCauseOf(signal)
    if (cause === null) return true
    return isUserStopCause(cause)
  }

  /* ---- 临时换模型：谁被换走过、从哪个模型换走 ---- */
  //
  // sessionId -> { provider, model, at }：记录会话**原先用的**模型。并发恢复后由
  // rerouteForNewTurn 按 capacitySwitchRevertMs 的保护期切回去，让「临时切换」真的
  // 是临时的，而不是换走就再也回不来。
  const capacitySwitches = new Map()

  /**
   * 本轮里因「请求被拒」被跳过的模型：sessionId -> Set<`provider/model`>。
   *
   * 请求被拒（输入超限/参数不合法）不属于模型坏掉，所以**不写当日失败**；但没有这份
   * 名单，下一条续跑会按优先级又选回同一个模型，再烧一次上游请求——用户看到的就是
   * 「报错了，又回到同一个模型，再报同样的错」。切到新模型的那一轮会清空。
   *
   * 只在内存里：它描述的是「这一轮试过谁」，重启后重新开始筛选是正确行为。
   */
  const rejectedBySession = new Map()


  /**
   * 速度采样缓冲：provider/model -> 启动以来的全部调用样本（按时间先后）。
   *
   * **不设条数上限**。上限会让「最近 200 条」悄悄变成统计口径：窗口筛得早一点、
   * 或者模型一天跑上万次，看板上的成功率和 token 合计就只是最后一段的和，而不是
   * 所选区间的和。单条样本几十字节，按条数砍掉的是用户要看的历史。
   */
  const speedSamples = new Map()

  /**
   * {@link speedStatsOf} 的结果缓存：缓存键 -> 汇总值。
   *
   * 键里带着桶长度，所以新样本一到就必然换 key；桶只追加、不修改，同一长度的结果
   * 永远相同，缓存因此不会给出过期读数。
   */
  const statsCache = new Map()

  /** 缓存的条数上限（见 speedStatsOf 末尾的清空策略） */
  const STATS_CACHE_MAX = 512

  /**
   * 旧采样文件：一整份 JSON（`key -> 样本数组`），每次落盘整体覆写。
   *
   * 迁移成 {@link metricsLogFile} 之后不再写入，只留作一次性迁移源（可手动删除）。
   */
  const metricsFile = join(dataDir, 'metrics.json')

  /**
   * 采样日志，追加式，一行一条 JSON：
   *
   *  · 首行是快照 `{"v":3,"snapshot":true,"samples":{...}}`（迁移时由写盘线程把旧
   *    `metrics.json` 的字节直接包进去，不解析、不重新序列化）；
   *  · 其后每行一次观测 `{"k":"provider/model","s":{...}}`。
   *
   * 为什么不是「整份覆写」：旧写法每次落盘都要把全部样本 stringify 一遍，而样本不设
   * 上限——文件长到 65 MB 后，每 1.5 秒就有一次几百毫秒的主线程停顿，正是「发消息
   * 有时卡很久」里属于插件的那一部分。追加式每次只序列化一条（几十字节），看板读的
   * 仍是内存里的全量样本，统计口径一点没变。
   */
  const metricsLogFile = join(dataDir, 'metrics.jsonl')

  /**
   * 正在跑的请求：`provider/model` -> 这批请求的实时读数。
   *
   * 为什么不像 speedSamples 那样等流结束再记：多并发总速度问的是「此刻这个模型
   * 一共在吐多少 token/s」，只有在跑的时候才有意义。等结束再算，看板上的数就变成
   * 上一批请求的墓碑——进行中的个数已经是 0，速度却还挂在那儿。
   *
   * 每个值都是可变对象：流每吐一个 delta 就有人原地改它，读接口只做求和。
   * 不进 metrics.json——重启后没有任何流在跑，这份表本来就该是空的。
   */
  const liveRequests = new Map()

  /**
   * 一次调用的实时读数。`text` 记这次调用吐出的字符数（含 reasoning 与工具参数
   * 增量），两个时间戳决定它属于哪个采样区间。
   */
  const liveOf = (key) => {
    let list = liveRequests.get(key)
    if (list === undefined) { list = []; liveRequests.set(key, list) }
    return list
  }

  /** 落盘防抖：只在退路（写盘线程起不来）上还有用 */
  let metricsFlushTimer = null
  const METRICS_FLUSH_DELAY_MS = 1500

  /**
   * 写盘线程句柄；null 表示线程起不来，退回「整份覆写」的老路。
   * @type {{append: (key: string, sample: object) => void, stop: () => void}|null}
   */
  let metricsWriter = null

  /**
   * 退路：把全部样本整份覆写进 `metrics.json`。
   *
   * 只在线程起不来、或线程被外部环境禁掉时才会走这里——它的问题正是这次改造要
   * 修的那个（每次落盘 stringify 全量样本）。留着是因为「看板历史」不能因为一个
   * 线程起不来就彻底不落盘。
   *
   * @returns {void}
   */
  function flushMetrics() {
    if (metricsFlushTimer !== null) { clearTimeout(metricsFlushTimer); metricsFlushTimer = null }
    try {
      /** @type {Record<string, any[]>} */
      const out = {}
      for (const [key, list] of speedSamples) out[key] = list
      // 样本不设上限，这份文件会一直长；不缩进，省掉每行两个空格
      writeFileSync(metricsFile, JSON.stringify(out), 'utf8')
    } catch { /* 采样落盘失败只影响看板历史，绝不影响主流程 */ }
  }

  function scheduleMetricsFlush() {
    if (metricsFlushTimer !== null) return
    metricsFlushTimer = setTimeout(flushMetrics, METRICS_FLUSH_DELAY_MS)
    // 别让一次挂起的落盘把进程钉住
    if (typeof metricsFlushTimer?.unref === 'function') metricsFlushTimer.unref()
  }

  /**
   * 采样桶的键是 `failKey`（带插件前缀的渠道身份 + 模型），与失败表、并发闸门、看板行
   * 同一口径。**桶不跨路由合并**：caa-minimax 与 ofm-minimax 是两批账号、两条链路，
   * 合成一个桶会让看板把两条路由的首字延迟与速度混在一起，也看不出哪条在退化。
   *
   * 历史数据因此只做**去重**、不做合并：同一个键重复出现时并成一条（按 at 升序），
   * 不同键各自留在自己的桶里。裸名桶（旧版记账键一律是裸名）原样保留，由 routeKeyOf
   * 的裸名兜底读到——所以升级不会让历史样本从看板上消失。
   *
   * 唯一的例外是同一条路由的**写法差异**：旧版把 ofm-qoder 记成 `ofm-qoder/…`，
   * 新版也是 `ofm-qoder/…`，键不变；而裸名与带前缀是两个不同身份，不能并。
   *
   * @param {string} rawKey - 磁盘上的桶键。
   * @returns {string} 桶键（原样；保留函数是为了有一个统一的落键点）。
   */
  const sampleKeyOf = (rawKey) => String(rawKey ?? '')

  /**
   * 读回磁盘上的历史样本，返回 `桶键 -> 样本数组`。
   *
   * 优先读追加式日志；日志不存在（首次升级、或文件被删）才读旧的整份 JSON。
   * **两者不叠加**：迁移后日志的首行快照就是旧文件的全部内容，再加一遍等于把历史
   * 样本翻倍，看板的分位数与总量都会失真。
   *
   * 日志里半截的行（进程被杀、磁盘写满）直接跳过：一条样本没了是小事，整个历史读不
   * 出来才是大事。
   *
   * @returns {Record<string, any[]>} 桶键 -> 样本数组。
   */
  function readSampleHistory() {
    if (!existsSync(metricsLogFile)) return readJson(metricsFile, null) ?? {}
    /** @type {Record<string, any[]>} */
    const out = {}
    const push = (key, sample) => {
      if (typeof key !== 'string' || key === '') return
      if (!sample || typeof sample.at !== 'number') return
      const list = out[key] ?? (out[key] = [])
      list.push(sample)
    }
    const text = readFileSync(metricsLogFile, 'utf8')
    for (const line of text.split('\n')) {
      if (line === '') continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (row && row.snapshot === true && row.samples && typeof row.samples === 'object') {
        for (const [key, list] of Object.entries(row.samples)) {
          if (!Array.isArray(list)) continue
          for (const sample of list) push(key, sample)
        }
        continue
      }
      if (row && typeof row.k === 'string') push(row.k, row.s)
    }
    return out
  }

  // 启动时读回历史样本；样本字段随版本增补（如 inTokens），
  // 老样本缺字段时按 null 处理——不拿 0 冒充，否则看板会把「没记」显示成「用了 0」。
  try {
    const saved = readSampleHistory()
    if (saved && typeof saved === 'object') {
      for (const [rawKey, list] of Object.entries(saved)) {
        if (!Array.isArray(list)) continue
        const key = sampleKeyOf(rawKey)
        if (!key) continue
        const clean = list.filter(s => s && typeof s.at === 'number')
        if (clean.length === 0) continue
        // 老样本没有 probe 字段：按 false 处理（缺字段 ≠ 测速），不拿它冒充样本来源。
        const normalized = clean.map(s => (s.probe === true ? { ...s, probe: true } : s))
        const existing = speedSamples.get(key)
        if (existing === undefined) {
          speedSamples.set(key, normalized)
          continue
        }
        // 同一个键在磁盘上重复出现（手工改过、或并发写入）：按时间先后重排，看板的
        // 「最近一次失败」「首字分位数」都按 at 取，顺序错了就会读到更早的样本。
        const merged = [...existing, ...normalized].sort((a, b) => a.at - b.at)
        speedSamples.set(key, merged)
      }
    }
  } catch { /* 损坏的采样文件当作没有历史，不让插件起不来 */ }

  // 历史读完再起写盘线程：线程启动时会看日志在不在，不在就把旧文件迁移过去——
  // 迁移的字节拷贝在线程里做，不占主线程的首屏。
  metricsWriter = startMetricsWriter({ logFile: metricsLogFile, legacyFile: metricsFile, logger: ctx.logger })

  /**
   * 从失败事实里取出能给人看的文案。
   *
   * 上游的 `failure.message` 未必是字符串：宿主把非 Error 的抛出值归一化成
   * `HarnessError(String(value), 'UNKNOWN')`，于是 message 可能就是字符串
   * `"[object Object]"`。把它原样显示在看板上等于什么都没说，所以只接受
   * 真正的文本；非字符串的 message 一律当成没有文案，只留错误码。
   *
   * @param {{message?: unknown}|undefined} failure - 宿主给出的失败事实。
   * @returns {string|null} 可读文案（截断到 400 字），没有则 null。
   */
  function failureTextOf(failure) {
    const message = failure?.message
    if (typeof message !== 'string') return null
    const text = message.trim()
    if (text === '' || text === '[object Object]') return null
    return text.slice(0, 400)
  }

  /**
   * 记一条速度样本。
   *
   * 只追加、不裁剪：样本是看板统计的原始数据，条数上限会把「所选区间」偷换成
   * 「最近 N 条」。内存占用按调用次数线性增长，单条几十字节，正常量级可忽略。
   *
   * @param {string} key - `provider/model`（渠道裸 id，见 failKey）。
   * @param {{ttftMs: number|null, inTokens: number|null, outTokens: number|null, cacheReadTokens: number|null, cacheWriteTokens: number|null, speedTps: number|null, waitMs: number, ok: boolean, errorCode: string|null, errorMessage: string|null, at: number, probe?: boolean}} sample - 一次调用的观测值；`probe: true` 标记「这条是测速打出来的」。
   * @returns {void}
   */
  function recordSpeedSample(key, sample) {
    const list = speedSamples.get(key) ?? []
    list.push(sample)
    speedSamples.set(key, list)
    // 正常路径只投递一行增量给写盘线程；线程起不来时才退回全量覆写。
    if (metricsWriter !== null) metricsWriter.append(key, sample)
    else scheduleMetricsFlush()
  }

  /**
   * 汇总某模型的看板数据：成功率、首字延迟、输出速度、排队等待的分位数，以及 token 用量。
   * @param {string} key - `provider/model`。
   * @param {{since?: number, until?: number}} [window] - 采样时间窗（毫秒时间戳，两端包含）；
   *   省略则统计全部样本。日期筛选由这里做，而不是交给界面：分位数与合计都要按
   *   「所选区间」算。缓冲区不设条数上限，所以这里的统计就是全量历史。
   * @returns {{samples: number, okSamples: number, probeSamples: number, ttftP50: number|null, ttftP90: number|null, tpsP50: number|null, tpsP90: number|null, waitP50: number|null, inTokens: number, outTokens: number, cacheReadTokens: number, cacheWriteTokens: number, tokenSamples: number, lifetimeInTokens: number, lifetimeOutTokens: number, lifetimeCacheReadTokens: number, lifetimeCacheWriteTokens: number, lifetimeTokenSamples: number, lastAt: number|null, lastErrorCode: string|null, lastErrorMessage: string|null}} 汇总值。
   */
  function speedStatsOf(key, window) {
    const all = speedSamples.get(key) ?? []
    // 看板每 3 秒轮询一次，而一个模型的样本可能有上万条：不缓存的话每次轮询都要把
    // 全部样本重排几遍算分位数，接口会从毫秒级涨到秒级（实测 9MB 采样、50 行表格时
    // 一次 /metrics 要 2 秒以上）。缓存键是「桶身份 + 桶长度 + 窗口」——桶只追加，
    // 长度变了就必然有新样本，窗口变了结果本来就不同，其余情况同一份输入。
    const cacheKey = `${key}\u0000${all.length}\u0000${window === undefined ? '*' : `${window.since ?? ''}:${window.until ?? ''}`}`
    const cached = statsCache.get(cacheKey)
    if (cached !== undefined) return cached
    const list = window === undefined
      ? all
      : all.filter(s => (window.since === undefined || s.at >= window.since)
        && (window.until === undefined || s.at <= window.until))
    const numbers = (pick) => list.map(pick).filter(v => typeof v === 'number')
    const ttfts = numbers(s => s.ttftMs)
    const tpss = numbers(s => s.speedTps)
    const waits = numbers(s => s.waitMs)
    // token 用量按区间求和：适配器没报 usage 的调用不计入（老样本也没有该字段），
    // 所以另外给出「有多少条样本带 token 数」，界面据此说明覆盖范围。
    const inTok = numbers(s => s.inTokens)
    const outTok = numbers(s => s.outTokens)
    const cacheRead = numbers(s => s.cacheReadTokens)
    const cacheWrite = numbers(s => s.cacheWriteTokens)
    // tokenSamples 计入任一 token 字段，避免「只报了缓存命中」的调用被算作没用量
    const tokenSamples = list.filter(s =>
      typeof s.inTokens === 'number' || typeof s.outTokens === 'number'
        || typeof s.cacheReadTokens === 'number' || typeof s.cacheWriteTokens === 'number').length
    // 历史（全量）token 用量：不随日期筛选变化。看板上它是大字主值——用户要的是
    // 「这个模型一共用掉多少 token」，区间内用量只作副行参考。分母用全部样本，
    // 所以这里单独再算一遍，不能复用区间内的聚合。
    const lifetimeIn = all.map(s => s.inTokens).filter(v => typeof v === 'number').reduce((a, b) => a + b, 0)
    const lifetimeOut = all.map(s => s.outTokens).filter(v => typeof v === 'number').reduce((a, b) => a + b, 0)
    const lifetimeCacheRead = all.map(s => s.cacheReadTokens).filter(v => typeof v === 'number').reduce((a, b) => a + b, 0)
    const lifetimeCacheWrite = all.map(s => s.cacheWriteTokens).filter(v => typeof v === 'number').reduce((a, b) => a + b, 0)
    const lifetimeTokenSamples = all.filter(s =>
      typeof s.inTokens === 'number' || typeof s.outTokens === 'number'
        || typeof s.cacheReadTokens === 'number' || typeof s.cacheWriteTokens === 'number').length
    const pick = (arr, q) => {
      if (arr.length === 0) return null
      const sorted = [...arr].sort((a, b) => a - b)
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)))
      return Math.round(sorted[idx] * 10) / 10
    }
    let lastErrorCode = null
    let lastErrorMessage = null
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].ok !== true && list[i].errorCode) {
        lastErrorCode = list[i].errorCode
        // 文案也跟着最近一次失败走：只有码没有文案时，鼠标放上去也看不到
        // 「上游到底说了什么」。
        lastErrorMessage = typeof list[i].errorMessage === 'string' && list[i].errorMessage !== ''
          ? list[i].errorMessage
          : null
        break
      }
    }
    const stats = {
      samples: list.length,
      okSamples: list.filter(s => s.ok === true).length,
      // 区间内由「测速」打出来的样本数：界面要说明历史列里有多少是本次实测，
      // 而不是真实会话流量——两者混在一起看，用户会以为这个模型平时就在跑。
      probeSamples: list.filter(s => s.probe === true).length,
      ttftP50: pick(ttfts, 0.5),
      ttftP90: pick(ttfts, 0.9),
      tpsP50: pick(tpss, 0.5),
      tpsP90: pick(tpss, 0.9),
      waitP50: pick(waits, 0.5),
      inTokens: inTok.reduce((a, b) => a + b, 0),
      outTokens: outTok.reduce((a, b) => a + b, 0),
      // 缓存命中的输入量（billed input 的组成部分），与区间内的 inTokens 并排给出，
      // 界面才能把「实际烧掉的输入」算全，而不是只显示未命中缓存的那部分。
      cacheReadTokens: cacheRead.reduce((a, b) => a + b, 0),
      cacheWriteTokens: cacheWrite.reduce((a, b) => a + b, 0),
      tokenSamples,
      lifetimeInTokens: lifetimeIn,
      lifetimeOutTokens: lifetimeOut,
      lifetimeCacheReadTokens: lifetimeCacheRead,
      lifetimeCacheWriteTokens: lifetimeCacheWrite,
      lifetimeTokenSamples,
      lastAt: list.length === 0 ? null : list[list.length - 1].at,
      lastErrorCode,
      lastErrorMessage,
    }
    // 缓存上限：窗口是 (since, until) 组合，用户来回切日期会积累；超过就整体清空，
    // 而不是做 LRU——这份缓存的全部价值就是「同一份输入的第二次读」，清空的代价是
    // 一轮重算，小于维护淘汰顺序的复杂度。
    if (statsCache.size >= STATS_CACHE_MAX) statsCache.clear()
    statsCache.set(cacheKey, stats)
    return stats
  }

  /**
   * 包一层 `llm/stream`：并发闸门 + 速度采样。
   *
   * 只在 `next()` 产出的流上做统计；自己**绝不**改写 chunk，也不缓存正文。
   * 唯一的例外是槽位已满：此时**不调用** next()，直接吐一个 `finish(error)`，把这次
   * 调用判成 CAPACITY_TIMEOUT 失败——宿主随后会走 agent/request-error，本插件在那里
   * 按「临时换到组内其它模型」接手。这是 llm/stream 里唯一能推动切换的方式：
   * selection 在 pre-step 已经冻结，闸门自己改不了 provider/model。
   *
   * 占位分三种，按这次调用是谁发的（见 {@link turnSessionIdOf}）：
   *  · 会话本轮自己的请求 → 占位**不随流结束释放**，一直留到该会话回到 idle
   *    （见 {@link holdSessionSlot}）。同一轮的第二、三步是重入，不重复计数；
   *  · 该会话的辅助调用（摘要/标题）打在同一条路由上 → 搭现成的那一格（见 ridesOnSessionHold）；
   *  · 其余无会话或打到别的路由上的调用（测速、局域网转发…）→ 各占一格，流结束即还。
   *
   * @param {import('@deepseek-ai/dsh-llm').GenerateOptions} options - 本次调用参数。
   * @param {() => AsyncIterable<any>} next - 下游适配器的流。
   * @returns {AsyncIterable<any>} 原样透传的 chunk 流。
   */
  async function* guardedStream(options, next) {
    // 键用**注册表 id**（打了门面就是 ofm-qoder 这种），与失败表、看板行同一口径：看板按
    // 分组条目的 failKey 取键，条目写裸名时由 routeKeyOf 兜到这条路由的桶上；若这里先
    // 剥成裸名，caa-minimax 与 ofm-minimax 的并发数会被并成一个数——正是要把它们分开的
    // 那个问题。裸名条目（没打门面）本来就等于注册表 id，两种写法都能对上。
    const provider = String(options?.provider ?? '')
    const model = String(options?.model ?? '')
    const key = failKey(provider, model)
    const limit = concurrencyLimitOf(provider, model)
    // 测速的最小请求：满了也放行（照常计数、照常记样本），见 speedTestCallOptions
    const probe = speedTestCallOptions.has(options)
    // 自愈探测：只问「它是不是还坏着」，不记样本、不绕过并发上限（见 probeSelfHeal）。
    const selfHeal = selfHealCallOptions.has(options)
    // 会话本轮请求：占位挂到会话上，不随这条流结束还回去。
    const sessionId = turnSessionIdOf(options)
    // 辅助调用（摘要/标题…）打在本会话已占住的那条路由上时搭现成的格子，不再另占。
    const caller = sessionId === null ? callerSessionIdOf(options) : null
    const rides = caller !== null && !probe && ridesOnSessionHold(caller, key)
    const startedAt = Date.now()
    let release = null
    try {
      // 会话本轮请求按会话占位（重入，同一轮里第二、三步不再计数）；其余各占一格。
      if (sessionId !== null) holdSessionSlot(sessionId, key, { provider, model }, limit)
      else if (!rides) release = acquireSlot(key, limit, probe)
    } catch (err) {
      // 到这里只可能是「槽位已满」：不占槽、不生成，记一次失败样本，再把这次调用判成
      // CAPACITY_TIMEOUT——宿主会走 agent/request-error，本插件在那里换模型。
      if (err?.code !== CAPACITY_TIMEOUT_CODE) throw err
      recordSpeedSample(key, {
        ttftMs: null, inTokens: null, outTokens: null, speedTps: null,
        cacheReadTokens: null, cacheWriteTokens: null,
        waitMs: Date.now() - startedAt, ok: false, errorCode: CAPACITY_TIMEOUT_CODE, errorMessage: null,
        ...(probe ? { probe: true } : {}), at: Date.now(),
      })
      yield { type: 'finish', reason: { kind: 'error', failure: { message: err.message, code: CAPACITY_TIMEOUT_CODE } } }
      return
    }
    const waitMs = Date.now() - startedAt
    const generatingStart = Date.now()
    // 实时读数：这条流每吐一个增量就原地更新，看板据此算「多并发总速度」。
    // 与下面结束时的 recordSpeedSample 是两件事——那份是历史样本，这份是此刻。
    const live = { chars: 0, firstByteAt: null }
    liveOf(key).push(live)
    let firstTokenAt = null
    let usageOut = null
    let usageIn = null
    let usageCacheRead = null
    let usageCacheWrite = null
    let failureCode = null
    let failureMessage = null
    let settledOk = false
    try {
      for await (const chunk of next()) {
        if (chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta' || chunk?.type === 'tool-call-delta') {
          // 第一段增量是「开始出字」的时刻，之后的字符数都从这一刻起算速率
          if (live.firstByteAt === null) live.firstByteAt = Date.now()
          if (chunk.type === 'text-delta') live.chars += chunk.text.length
          else if (chunk.type === 'reasoning-delta') live.chars += chunk.text.length
          else live.chars += typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta.length : 0
          if (firstTokenAt === null) firstTokenAt = Date.now()
        }
        // 一次调用可能吐多条 usage（增量或最后一次汇总），取最后一条为准
        if (chunk?.type === 'usage' && typeof chunk.usage?.outputTokens === 'number') usageOut = chunk.usage.outputTokens
        if (chunk?.type === 'usage' && typeof chunk.usage?.inputTokens === 'number') usageIn = chunk.usage.inputTokens
        // 缓存命中的 token 是**输入**的一部分：DSH 的 usage 把它们拆成
        // cacheReadTokens / cacheWriteTokens 单独报（billed input = 三者之和，
        // 见 packages/llm/llm/src/types.ts 的 TokenUsage 注释）。只看 inputTokens
        // 会把命中缓存的那部分整段丢掉，看板的大字因此低估输入量。
        if (chunk?.type === 'usage' && typeof chunk.usage?.cacheReadTokens === 'number') usageCacheRead = chunk.usage.cacheReadTokens
        if (chunk?.type === 'usage' && typeof chunk.usage?.cacheWriteTokens === 'number') usageCacheWrite = chunk.usage.cacheWriteTokens
        if (chunk?.type === 'finish') {
          const kind = chunk.reason?.kind
          settledOk = kind !== 'error' && kind !== 'aborted'
          if (!settledOk && chunk.reason?.failure?.code) failureCode = String(chunk.reason.failure.code)
          // 完整报错文案：错误码只说「哪一类错」，排查要靠文案（上游说了什么、
          // 请求被哪一环拒了）。截断到 400 字，与当日失败记录同口径。
          if (!settledOk) failureMessage = failureTextOf(chunk.reason?.failure)
        }
        yield chunk
      }
    } finally {
      // 只有「各占一格」的调用在这里还；会话本轮的占位由 agent/status 的 idle 边沿
      // 与 agent/disposed 释放——它要一直留到这一轮真正结束（见 holdSessionSlot）。
      release?.()
      // 从在跑清单里摘掉：实时速度问的是「此刻」，这条流已经不在此刻了。
      // 不管正常结束、失败还是取消都摘——否则调用方能一直看到一个不动的数。
      const liveList = liveRequests.get(key)
      if (liveList !== undefined) {
        const idx = liveList.indexOf(live)
        if (idx >= 0) liveList.splice(idx, 1)
        if (liveList.length === 0) liveRequests.delete(key)
      }
      const endedAt = Date.now()
      // 输出 token 只认适配器报的 usage：没有 usage 时宁可在看板上留空，
      // 也不拿字符数估算冒充精确值。
      const ttftMs = firstTokenAt === null ? null : firstTokenAt - generatingStart
      const generatingMs = firstTokenAt === null ? 0 : endedAt - firstTokenAt
      const speedTps = usageOut !== null && generatingMs > 0
        ? Math.round((usageOut / (generatingMs / 1000)) * 10) / 10
        : null
      // 自愈探测**不记样本**：它只为「模型是不是还坏着」，成功与失败都不该进看板
      // ——否则用户的成功率会被探测拉低，看板上凭空多出一堆「失败」。
      if (!selfHeal) {
        recordSpeedSample(key, {
          ttftMs,
          inTokens: usageIn,
          outTokens: usageOut,
          cacheReadTokens: usageCacheRead,
          cacheWriteTokens: usageCacheWrite,
          speedTps,
          waitMs,
          ok: settledOk,
          errorCode: settledOk ? null : (failureCode ?? 'STREAM_ABORTED'),
          errorMessage: settledOk ? null : failureMessage,
          // 测速样本单独标记：看板要能说「历史列里有 N 次是测速打出来的」，
          // 否则用户会以为是真实会话流量。
          ...(probe ? { probe: true } : {}),
          at: endedAt,
        })
      }
      // 「在跑的请求正常收尾就自愈」（config.inflightSuccessSelfHeal）：这条流在这条路由上
      // 正常跑完了（收到过 finish、不是 error/aborted），模型此刻就是好的，那条「当日失败」
      // 不该继续挡着它。自愈探测自己的成功不算——那条路径（failedSelfHeal）本来就会放行。
      if (inflightSuccessSelfHeal && settledOk && !selfHeal) {
        try { healFailureOnInflightSuccess(provider, model) } catch (e) {
          ctx.logger.warn(`[model-failover] 在跑请求自愈 ${provider}/${model} 时出错：${e?.message || e}`)
        }
      }
    }
  }

  function saveGroups() { writeJson(groupsFile, groups) }
  function saveFailed() { writeJson(failedFile, failedList) }
  function saveSettings() { writeJson(settingsFile, settings) }

  /**
   * 默认分组：新会话（startup / clear）自动沿用，免得每个新会话都重选一次。
   * 存 { groupId, mode } 或 { groupId: null }（显式选择「不绑定」）。
   * 与 sessionBindings 分开：后者是「某个会话当前绑了什么」，这里是「新建会话默认用什么」。
   */
  let defaultBinding = null
  const defaultFile = join(dataDir, 'default-binding.json')

  try {
    const saved = readJson(defaultFile, null)
    if (saved === null) {
      // 没有记录 = 用户从未选过，保持「不接管」，不给新会话硬塞一个分组
    } else if (!saved.groupId) {
      defaultBinding = { groupId: null }
    } else if (groups.some(g => g.id === saved.groupId)) {
      // 分组已被删除则丢弃默认值，避免新会话绑到空分组
      defaultBinding = { groupId: saved.groupId, mode: saved.mode === 'route' ? 'route' : 'failover' }
    }
  } catch (e) { ctx.logger.warn(`[model-failover] 读取默认分组失败：${e?.message || e}`) }

  function saveDefault() { writeJson(defaultFile, defaultBinding) }

  // 启动即恢复绑定：用户重启 DSH 后分组依旧生效，体验与模型选择一致
  try {
    const saved = readJson(bindingsFile, [])
    if (Array.isArray(saved)) {
      for (const b of saved) {
        const id = b && typeof b.sessionId === 'string' ? b.sessionId : ''
        if (!id || typeof b.groupId !== 'string') continue
        // 分组可能已被删除；丢弃失效绑定，不把会话卡在空分组上
        if (!groups.some(g => g.id === b.groupId)) continue
        sessionBindings.set(id, { groupId: b.groupId, mode: b.mode === 'route' ? 'route' : 'failover', explicit: b.explicit === true })
      }
      if (sessionBindings.size > 0) ctx.logger.info(`[model-failover] 已从 ${bindingsFile} 恢复 ${sessionBindings.size} 个会话分组绑定`)
    }
  } catch (e) { ctx.logger.warn(`[model-failover] 读取会话分组绑定失败：${e?.message || e}`) }

  function saveBindings() {
    const rows = [...sessionBindings].map(([sessionId, b]) => ({
      sessionId, groupId: b.groupId, mode: b.mode, ...(b.explicit === true ? { explicit: true } : {}),
    }))
    writeJson(bindingsFile, rows)
  }

  /**
   * 该条目今天是否已被判为失败。
   *
   * 判据是 {@link failureRecordMatches}，与 resetFailed / clearKeysOf 同一套：
   * 带前缀的条目只认自己那条路由（caa-minimax 失败**不影响** ofm-minimax——两条路由
   * 连的是两批账号，一个 402 不能把另一条也停用到日界）；裸名条目解析成它此刻指向的
   * 那条具体路由，只认那条的记录（解析不出来才退回到认所有同名路由——那时
   * 「失败后立刻又被选中」的死循环比误伤更糟）。
   *
   * **到期即失效**（`until` 字段，见 {@link isFailureRecordLive}）：一条失败记录
   * 最多把模型挡住 `config.softFailTtlMs`（缺省 {@link SOFT_FAIL_TTL_MS} = 0，即无软有效期、
   * 一律挡到日界），不必死等日界。上游额度、账号池、本机
   * 链路都可能早就恢复了，模型却因为一条旧记录整天不参与路由——那是「模型明明能用
   * 却一直失败」的根因。
   *
   * @param {string} provider - provider id（任意写法）。
   * @param {string} model - model id。
   * @returns {boolean} 今天是否失败过。
   */
  function isFailed(provider, model) {
    const d = todayKey()
    return failedList.some(f => f.day === d && failureRecordMatches(f, provider, model) && isFailureRecordLive(f))
  }

  /**
   * 一条失败记录此刻是否还「有效」（还在挡住这个模型）。
   *
   * 三种情况：
   *  · 没有 `until` 字段（升级前的旧记录）→ 按旧语义一直有效到日界；
   *  · `until` 是 null → 额度耗尽这类**要人工介入**的失败，挡住到日界；
   *  · `until` 是数字 → 到期即失效，模型自动回到候选。
   *
   * 软有效期为 0（`config.softFailTtlMs` 缺省即 0，无软有效期）时，第三种也按「一直挡住」
   * 算：这样改配置之前已经记下、带着到期时刻的记录不必改写 failed.json，也跟着挡到日界。
   *
   * @param {{until?: number|null}|null|undefined} record - 失败记录。
   * @returns {boolean} 还在挡住则为 true。
   */
  function isFailureRecordLive(record) {
    if (record === null || record === undefined) return false
    const until = record.until
    if (until === undefined || until === null) return true
    if (softFailTtlMs <= 0) return true
    return Date.now() < until
  }

  /**
   * 记一次当日失败。
   *
   * 落库的 provider **一定是具体路由身份**（canonicalProvider）：裸名只是调用方的一种
   * 写法，写进表里会让这条记录同时指向同名的所有路由，把「到底是哪条链路坏了」抹掉。
   * key 与 provider 因此永远同源，界面按 key 比、按 provider 显示都对得上。
   *
   * @param {string} provider - provider id（任意写法）。
   * @param {string} model - model id。
   * @param {{code?: string, message?: string}|undefined} failure - 宿主给出的失败事实。
   * @returns {void}
   */
  function markFailed(provider, model, failure) {
    // 落库的 provider 必须是**具体那条路由**的身份：裸名先解析成注册表里的真实 id
    // （resolveRouteId → liveProviderIdOf）。裸名是「不确定指哪条路由」的写法，
    // 把它落进表里会让这条记录同时指向同名的所有路由——把「到底是哪条链路坏了」
    // 抹掉，而其中一条可能完全健康。
    //
    // 解析不出来时（注册表里没有它、历史上也不唯一）保持裸名原样，并靠
    // failureRecordMatches 的保守兜底处理。
    const routeId = resolveRouteId(provider)
    const k = failKey(routeId, model); const d = todayKey()
    // 按**同一套匹配判据**找已有记录（failureRecordMatches），而不是按 key 逐字比。
    // 原因：升级前落盘的记录 key 是未归一化的旧格式（`ofm-trae/deepseek-v4.1-flash`），
    // 升级后的 key 是归一化格式（`ofm-trae/deepseekv41flash`）。逐字比会认不出旧记录，
    // 于是同一个模型被记成两条独立记录：失败次数分成两半，「恢复」也只清得掉一条，
    // 另一条继续把模型挡在路由之外。
    const idx = failedList.findIndex(f => f.day === d && failureRecordMatches(f, routeId, model))
    const now = Date.now()
    const code = failure?.code ? String(failure.code).slice(0, 32) : null
    const reason = failureTextOf(failure)
    // 到期时刻：额度耗尽这类**要人工介入**的失败挡住到日界（until=null）；其余
    // 失败给一个**软有效期**（config.softFailTtlMs，缺省 SOFT_FAIL_TTL_MS=0 即无软有效期），
    // 到期自动回到候选。软有效期为 0 时一律挡到日界，与额度耗尽同一口径。
    // 见 isFailureRecordLive 与 README 的「当日失败的自愈」一节。
    const until = isQuotaExhaustedFailure(failure) || softFailTtlMs <= 0 ? null : now + softFailTtlMs
    if (idx >= 0) {
      const cur = failedList[idx]
      cur.count = (cur.count || 1) + 1
      // 只更新原因本身；count 与上次失败时间分开记，便于看“最近一次”与累计次数
      if (code) cur.code = code
      if (reason) cur.reason = reason
      cur.at = now
      // 重新失败就把软有效期往后延：模型确实又坏了一次。
      cur.until = until
      // 顺手把 key 与 model 归一到新格式：旧记录不该永远停在旧写法上。
      cur.key = k
      cur.model = model
    } else {
      failedList.push({ key: k, day: d, count: 1, provider: routeId, model, code, reason, at: now, until })
    }
    failedList = failedList.filter(f => f.day === d)
    saveFailed()
  }

  /**
   * 恢复一条路由的当日失败。
   *
   * 与 isFailed 同一判据：成功轮上报的可能是注册表 id（ofm-qoder），界面来的可能是裸名。
   * 带前缀的调用只放行自己那条，所以清 caa-minimax 不会顺手放行 ofm-minimax——这正是
   * 「一个恢复，另一个也被放行」的翻版。
   *
   * @param {string} provider - provider id（任意写法）。
   * @param {string} model - model id。
   * @returns {void}
   */
  function resetFailed(provider, model) {
    failedList = failedList.filter(f => !(f.day === todayKey() && failureRecordMatches(f, provider, model)))
    saveFailed()
  }

  function resetAllFailed() {
    const d = todayKey(); failedList = failedList.filter(f => f.day !== d); saveFailed()
  }

  /**
   * 「在跑的请求正常收尾就自愈」：这条路由上刚有一条流正常跑完，放行它的当日失败。
   *
   * 只动**当日失败**这一张表，判据与 isFailed / resetFailed 完全同一套（按路由身份，
   * caa-minimax 的一条成功不会顺手放行 ofm-minimax）。临时失败（上游限流退避）与并发冷却
   * 不在这里清：它们本来就带到期时刻，到点自己恢复。
   *
   * 调用点在 guardedStream 的收尾处，只有「流里确实收到过 finish、且不是 error/aborted」
   * 才算正常收尾；被调用方提前掐断的流不算。
   *
   * @param {string} provider - 这条流实际用的 provider（注册表 id）。
   * @param {string} model - 这条流实际用的模型。
   * @returns {boolean} 是否真的清掉了一条失败记录。
   */
  function healFailureOnInflightSuccess(provider, model) {
    if (!provider || !model) return false
    if (!isFailed(provider, model)) return false
    resetFailed(provider, model)
    ctx.logger.info(`[model-failover] ${provider}/${model} 有一条在跑的请求正常收尾，已放行它的当日失败（config.inflightSuccessSelfHeal）`)
    return true
  }

  /** 组内模型按 priority 升序（同优先级保持登记顺序） */
  function sortedModels(groupId) {
    const g = groups.find(x => x.id === groupId)
    if (!g) return []
    return g.models
      .map((m, i) => ({ ...m, _i: i }))
      .toSorted((a, b) => (a.priority ?? 99) - (b.priority ?? 99) || a._i - b._i)
  }

  function candidateOf(m) {
    return { provider: m.provider, model: m.model, ...(m.effort ? { effort: m.effort } : {}) }
  }

  /**
   * 扫一遍候选条目，拆成「现在占得到槽位」与「此刻排不上」两份。
   *
   * 为什么必须拆开而不是只回一个候选：失败路由要的是**直接换到一个真能用的模型**，
   * 换到排不上的模型只会让这一轮再报一次并发满、再被路由一次；只有「一个空闲的都没有」
   * 时才该退到等槽位，而那需要知道「还有谁只是暂时排不上」。
   *
   * 占用口径统一走 {@link hasFreeSlotNow}（`routeKeyOf(inflightByModel, …)` + 冷却 + 上限），
   * 与闸门、看板同一套键——分组条目写裸名、闸门按注册表 id 记账，两边必须对得上。
   *
   * 挑选分两步：先按 priority 分**层**（数字越小越先），层内再按分组的模式
   * （{@link groupModeOf}）挑——顺序 / 轮询 / 加权。模式只影响同层内部，
   * 跨层仍然按 priority 走，这样「主模型先试、备用兜底」的次序不会因为换了模式而消失。
   *
   * @param {Array<{provider: string, model: string, effort?: string}>} models - 已排好序的候选条目。
   * @param {string} [sessionId] - 正在挑选的会话：它自己占着的那一格不算「已被占」，
   *   否则一个 `limit: 1` 的模型会因为「这个会话自己在用」而被自己排除掉。
   * @returns {{free: {provider: string, model: string, effort?: string}|null, busy: {provider: string, model: string, effort?: string}|null}}
   *   free = 现在就能用的最佳候选（优先压缩代理看得见的 provider）；busy = 第一个此刻排不上的候选。
   */
  function scanCandidates(models, sessionId, opts) {
    const groupId = opts && opts.groupId
    const mode = groupModeOf(groupId)
    // 挑选前先补收漏掉的占位：会话异常退出、没走过 idle 边沿时，它那一格若不复核就永远「满」。
    reapStaleHolds()
    let busy = null
    // 按 priority 分**层**：层的先后由 priority 决定，层内再按分组的模式挑
    // （顺序 / 轮询 / 加权）。模式只影响同层内部，跨层仍按 priority 走，
    // 这样「主模型先试、备用兜底」的次序不会因为换了模式而消失。
    const tiers = []
    let cur = null
    for (const m of models) {
      if (!routable(m)) continue
      const p = m.priority ?? 99
      if (cur === null || cur.priority !== p) { cur = { priority: p, members: [] }; tiers.push(cur) }
      cur.members.push(m)
    }
    // 每层先按「此刻占得到槽位」分开；busy 记整个列表里第一个排不上的候选。
    const layered = tiers.map(function (tier) {
      const slotFree = []
      for (const m of tier.members) {
        if (!hasFreeSlotNow(m.provider, m.model, sessionId)) {
          if (busy === null) busy = candidateOf(m)
          continue
        }
        slotFree.push(m)
      }
      // 占得到槽位、但压缩代理看不见的 provider：只在没有更好的候选时用。直接把它们判成
      // 「不可路由」会把只配了这类 provider 的分组锁死在无模型可用；降级 + 兜底更安全，
      // 想主动用它们的用户把 config.compactionGuard 关掉即可恢复原优先级。
      //
      // anyCompressionGapOf = 配置声明的旁路（uncompressedProviders）∪ **协议注定的旁路**
      // （TRAE 的 SOLO wire 不在 bili 白名单里，只有 shim 改道才有压缩）。后者尤其重要：
      // shim 没接管时 TRAE 完全没有压缩，上下文会一路涨到上游报上下文超限（实测
      // 1,026,719 token vs 200K 窗口），这种路由不该排在前面。
      return {
        nonGap: slotFree.filter(m => !anyCompressionGapOf(m.provider)),
        gap: slotFree.filter(m => anyCompressionGapOf(m.provider)),
      }
    })
    // 轮询游标按分组的**登记序号**（_i）记：被 exclude / 本轮跳过过滤后的子集，
    // 依然按同一个序号循环，不会因为筛选一变动就指错人。
    const cursor = (mode === 'roundrobin' && groupId) ? (rrCursor.get(groupId) ?? 0) : null
    // 先在「压缩代理看得见」的候选里按模式挑（与旧逻辑同一条优先序）；
    // 整组都没有时，才退到 gap 里的同层候选。
    let picked = null
    for (const layer of layered) {
      if (layer.nonGap.length === 0) continue
      const p = tierPick(layer.nonGap, mode, cursor)
      if (p && p.candidate) { picked = p; break }
    }
    if (!picked) {
      for (const layer of layered) {
        if (layer.gap.length === 0) continue
        const p = tierPick(layer.gap, mode, cursor)
        if (p && p.candidate) { picked = p; break }
      }
    }
    if (picked && mode === 'roundrobin' && groupId && picked.cursor !== null) {
      rrCursor.set(groupId, picked.cursor)
    }
    // busy 在 free 命中时不会被用（调用方只取 free），所以这里对整个列表取第一个
    // 排不上的候选，与「整组都满」时的读法一致。
    return { free: picked ? candidateOf(picked.candidate) : null, busy }
  }

  /**
   * 一条候选的路由权重：正整数才认，其余（不设 / 非法）按 1，即等权。
   *
   * @param {object} m - 分组里的模型条目。
   * @returns {number} 权重，最小为 1。
   */
  function weightOf(m) {
    const w = Number(m && m.weight)
    return Number.isInteger(w) && w > 0 ? w : 1
  }

  /**
   * 同层（同 priority）里按分组模式挑一个候选。
   *
   *  - 顺序 sequence：登记顺序里最靠前的可用者（升级前的行为，也是缺省）；
   *  - 轮询 roundrobin：从游标起循环挑一个可用的，挑完把游标推到下一位；
   *  - 加权 weighted：该层可用者按权重加权随机，没设权重的按 1。
   *
   * @param {Array} slotFree - 这一层里此刻占得到槽位的候选。
   * @param {string} mode - 分组的选择模式。
   * @param {number|null} cursor - 轮询游标（该分组登记顺序里的下标）。
   * @returns {{candidate: object|null, cursor: number|null}}
   */
  function tierPick(slotFree, mode, cursor) {
    const n = slotFree.length
    if (n === 0) return { candidate: null, cursor: null }
    if (mode === 'weighted') return { candidate: pickWeighted(slotFree), cursor: null }
    if (mode === 'roundrobin') {
      const ordered = slotFree.slice().sort((a, b) => (a._i ?? 0) - (b._i ?? 0))
      const start = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0
      let at = -1
      for (let k = 0; k < ordered.length; k++) {
        if ((ordered[k]._i ?? 0) >= start) { at = k; break }
      }
      if (at === -1) at = 0
      const pick = ordered[at]
      // 游标推到下一条；它可能落在别的层，由下一次的 >= 判断兜住。
      return { candidate: pick, cursor: (pick._i ?? 0) + 1 }
    }
    return { candidate: slotFree[0], cursor: null }
  }

  /** 同层加权随机：权重缺省 / 非法按 1；合计为 0 时退回登记顺序的第一个。 */
  function pickWeighted(slotFree) {
    let total = 0
    for (const m of slotFree) total += weightOf(m)
    if (total <= 0) return slotFree[0]
    let r = Math.random() * total
    for (const m of slotFree) {
      r -= weightOf(m)
      if (r < 0) return m
    }
    return slotFree[slotFree.length - 1]
  }

  /**
   * 分组的同优先级选择模式：只认三种，缺省与非法都按「顺序」。
   *
   * @param {string} [groupId] - 分组 id。
   * @returns {'sequence'|'roundrobin'|'weighted'}
   */
  function groupModeOf(groupId) {
    const g = groups.find(x => x.id === groupId)
    const m = g && g.mode
    return (m === 'roundrobin' || m === 'weighted') ? m : 'sequence'
  }

  /**
   * 分组的轮询游标：groupId -> 下一条要试的登记序号。只对 roundrobin 模式有意义。
   *
   * 不落盘：它是当前会话轮流分配的现场状态，重启后从头轮起即可，
   * 记下来反而会让老分组继续绕着一个过期的序号打转。
   */
  const rrCursor = new Map()

  /**
   * 从候选条目里挑一个：优先现在就能用的；一个都没有时才退回「此刻排不上」的那个。
   *
   * 为什么不直接把排不上的判成「不可路由」：分组可能整组都满，那等于把用户锁在
   * 无模型可用的状态。失败路由不走这条兜底（它用 {@link pickNextScan} 直接要 free），
   * 兜底只留给「新建会话接管 / 局域网转发 / 界面预览」这类没有失败可报的场景。
   *
   * @param {Array<{provider: string, model: string, effort?: string}>} models - 已排好序的候选条目。
   * @param {string} [sessionId] - 正在挑选的会话：它自己占着的那一格不算「已被占」。
   * @returns {{provider: string, model: string, effort?: string}|null} 选中的候选。
   */
  function pickCandidate(models, sessionId, opts) {
    const { free, busy } = scanCandidates(models, sessionId, opts)
    return free ?? busy
  }

  /**
   * 一个模型当前活跃请求的合计速度（token/s）。
   *
   * 口径是「活跃并发区间内的合计」：把此刻还在跑、并且已经吐出过增量的请求放进
   * **同一段**时间里看——区间起点取它们中间最早吐首字的那一刻，终点是读取时刻。
   * 区间内的总输出字符 ÷ 区间时长，就是这个模型这段时间的合计速度。
   *
   * 为什么不是「各请求自己的速率相加」：同一次并发的几个请求起始时刻不同，各自
   * 除以自己的时长会把刚起步的请求算得虚高、把跑了很久的请求算成它的历史平均，
   * 加起来的数既不是此刻的吞吐，也不随并发口径可比。用同一个区间作分母，读数是
   * 「这段时间这台模型一共产出多快」：几个请求一起跑时自然大于单个请求，也随
   * 请求结束自然回落。
   *
   * 只算已经产出过增量的请求：还在等首字的请求既不贡献字符，也不该把区间起点
   * 拉前——否则它的等待时长会把整段读数稀释掉。
   *
   * 字符到 token 的换算按 1 token ≈ CHARS_PER_TOKEN 个字符估——实时读数拿不到
   * 真实 token 数（usage 在流末尾才到），宁可用一个公开的粗估，也不把字符数
   * 当成 token 数报出去。
   *
   * @param {string} key - `provider/model`。
   * @param {number} now - 读取时刻（毫秒）。
   * @returns {number|null} 总速度（tok/s，保留一位小数）；没有在跑的请求时为 null。
   */
  function liveSpeedOf(key, now) {
    const list = liveRequests.get(key)
    if (list === undefined || list.length === 0) return null
    let chars = 0
    let from = null
    for (const live of list) {
      if (live.chars <= 0 || live.firstByteAt === null) continue
      chars += live.chars
      if (from === null || live.firstByteAt < from) from = live.firstByteAt
    }
    if (chars <= 0 || from === null) return null
    const spanMs = now - from
    if (spanMs <= 0) return null
    return Math.round((chars / CHARS_PER_TOKEN / (spanMs / 1000)) * 10) / 10
  }

  /**
   * 该条目此刻是否参与路由：未失败 + 未禁用 + （时间闸门判定通过）。
   *
   * 时间闸门是**多组**的，每组 = 多个每日时段 + 生效星期 + 模式 + 启用开关：
   *  1. `gates[i].windows[]`：该组的每日时段，0..23 的整点、两端包含；
   *     from > to 表示跨午夜（如 22–6 = 22:00 到次日 6:59）。
   *  2. `gates[i].weekdays`：**该组在哪些星期生效**（0=周日 … 6=周六）。
   *     空 = 该组每天生效；非空 = 只有列出的星期该组才参与判定。
   *  3. `gates[i].mode`：`allow` = 只有落在这组时段内才可路由（白名单）；
   *     `deny` = 落在该组任一时段内就不参与路由（黑名单）。
   *  4. `gates[i].enabled`：false 时该组整体不参与判定（等于没配这一组）。
   *
   * 判定顺序：先看黑名单，任何一组命中即不可用；再看白名单，今天有白名单组
   * 生效时，必须落在其中某一组的时段里。所有组都没配 = 全天可用；白名单组的
   * 星期都不含今天时，等价于今天没有白名单限制——所以「没勾」不等于「不可用」。
   *
   * 所有时间口径按**北京时间**解释（见 beijingWeekday / beijingHour）。
   *
   * 只在“挑选”时过滤：正在使用的模型出窗后不主动切走，等它失败时
   * 自然会被排除出候选——避免到点就抖动换模型。
   */
  function routable(m) {
    if (m.disabled === true) return false
    if (isFailed(m.provider, m.model)) return false
    // 临时失败（bili 限流闸门等）：到期就自动恢复，不用等到日界，也不用人工点恢复。
    if (temporaryFailureOf(m.provider, m.model) !== null) return false
    const gates = (Array.isArray(m.gates) ? m.gates : []).filter(g => g.enabled !== false)
    if (gates.length === 0) return true
    const today = beijingWeekday()
    const h = beijingHour()
    // 该组今天生效吗：没配星期 = 每天生效；配了就只看列出的日期。
    const appliesToday = (g) => {
      const days = Array.isArray(g.weekdays) ? g.weekdays : []
      return days.length === 0 || days.includes(today)
    }
    // 此刻是否落在该组的任一时段里：两端包含，from>to 为跨午夜（如 22–6）。
    const inWindow = (g) => (Array.isArray(g.windows) ? g.windows : []).some(w => {
      const from = Number(w.from); const to = Number(w.to)
      if (!Number.isInteger(from) || !Number.isInteger(to)) return false
      return from <= to ? (h >= from && h <= to) : (h >= from || h <= to)
    })
    const todayGates = gates.filter(appliesToday)
    // 黑名单优先：命中即不可用，后面不再看白名单。
    if (todayGates.some(g => g.mode === 'deny' && inWindow(g))) return false
    const allow = todayGates.filter(g => g.mode !== 'deny')
    if (allow.length > 0 && !allow.some(inWindow)) return false
    return true
  }

  /** 组内第一个可路由模型（未失败、在窗内、未过期；优先压缩代理看得见的） */
  function firstAvailableInGroup(groupId, sessionId) {
    return pickCandidate(sortedModels(groupId), sessionId, { groupId })
  }

  /** 组内第一个**现在占得到槽位**的模型；整组都排不上时返回 null（调用方自己决定等不等） */
  function firstFreeInGroup(groupId, sessionId) {
    return scanCandidates(sortedModels(groupId), sessionId, { groupId }).free
  }

  /** 组内该 provider/model 的条目；不在组内或组不存在时返回 null */
  function groupMember(groupId, provider, model) {
    if (!provider || !model) return null
    const entry = groups.find(g => g.id === groupId)
    if (!entry) return null
    // 必须用 providerEquals：currentModelOf() 优先给 agent.model.current() 的 provider，
    // 那是注册表 id（ofm-qoder），而分组条目存的是裸 'qoder'。用 === 会查出 null，
    // 于是 routable() 的时间闸门与禁用检查被整段跳过（出了时段也不换模型）。
    return (entry.models || []).find(m => providerEquals(m.provider, provider) && m.model === model) ?? null
  }

  /**
   * 会话此刻打算用的模型（下一次 pre-step 会读到的那个）。
   *
   * 首选 `agent.model.current()`：那是宿主的权威来源——它把 durable 的
   * model/selection 投影（pending ?? lastUsed）与 AgentOptions 合在一起，
   * 重启后依然正确。旧版只能读 agent.options 加一份本插件内存里的
   * lastPicked，重启就丢。
   *
   * 后两级是本插件自己的覆盖与最近一次选择事件，作为 agent.model 不可用时的兜底。
   */
  function currentModelOf(agent, id) {
    try {
      const live = agent?.model?.current?.()
      if (live?.provider && live?.model) return { provider: live.provider, model: live.model }
    } catch { /* agent.model 不可用时退回下面几级 */ }
    const held = overrides.get(id)
    if (held) return { provider: held.provider, model: held.model }
    const picked = lastPicked.get(id)
    if (picked) return { provider: picked.provider, model: picked.model }
    if (agent.options?.provider && agent.options?.model) {
      return { provider: agent.options.provider, model: agent.options.model }
    }
    return null
  }

  /**
   * 组内除 exclude 外的候选扫描结果（按优先级顺序；优先压缩代理看得见的）。
   *
   * @param {string} groupId - 分组 id。
   * @param {{provider: string, model: string}} exclude - 刚失败的那个模型。
   * @param {Set<string>|undefined} alsoSkip - 本轮已因「请求被拒」跳过的路由键。
   * @param {string} [sessionId] - 正在挑选的会话，它自己占的那一格不算「已满」。
   * @returns {{free: object|null, busy: object|null}} 见 scanCandidates。
   */
  function nextInGroupScan(groupId, exclude, alsoSkip, sessionId) {
    return scanCandidates(sortedModels(groupId).filter((m) => {
      // providerEquals：exclude 可能是注册表 id（ofm-qoder），分组里是裸 'qoder'
      if (providerEquals(m.provider, exclude.provider) && m.model === exclude.model) return false
      // alsoSkip：本轮已因「请求被拒」跳过的模型（它们没被标记当日失败，只能靠这里排除）
      // alsoSkip 里存的是本轮因「请求被拒」跳过的路由键；条目写成裸名时要能对上那条路由。
      if (alsoSkip !== undefined && alsoSkip.has(routeKeyOf(alsoSkip, m.provider, m.model))) return false
      return true
    }), sessionId, { groupId })
  }

  /** 组内除 exclude 外的下一个可路由模型（按优先级顺序；优先压缩代理看得见的） */
  function nextInGroup(groupId, exclude, alsoSkip, sessionId) {
    const { free, busy } = nextInGroupScan(groupId, exclude, alsoSkip, sessionId)
    return free ?? busy
  }

  /**
   * 失败后选下一个模型的扫描结果：绑定了分组就在组内选，否则按「同组、优先级不高于当前」兜底。
   *
   * @param {{id: string}|undefined} group - 会话绑定的启用分组；undefined 表示未绑定。
   * @param {{provider: string, model: string}} exclude - 刚失败的那个模型。
   * @param {Set<string>|undefined} alsoSkip - 本轮已因请求被拒跳过的 `provider/model`。
   * @param {string} [sessionId] - 正在挑选的会话，它自己占的那一格不算「已满」。
   * @returns {{free: object|null, busy: object|null}} 现在就能用的目标 / 只是此刻排不上的目标。
   */
  function pickNextScan(group, exclude, alsoSkip, sessionId) {
    if (group !== undefined) return nextInGroupScan(group.id, exclude, alsoSkip, sessionId)
    return findFailoverScan(exclude.provider, exclude.model, sessionId, alsoSkip)
  }

  /**
   * 同 pickNextScan，但在「一个空闲的都没有」时退回那个只是排不上的候选。
   * 失败路由不用它——换到排不上的模型只会让这一轮再报一次并发满。
   *
   * @param {{id: string}|undefined} group - 会话绑定的启用分组；undefined 表示未绑定。
   * @param {{provider: string, model: string}} exclude - 刚失败的那个模型。
   * @param {Set<string>|undefined} alsoSkip - 本轮已因请求被拒跳过的 `provider/model`。
   * @param {string} [sessionId] - 正在挑选的会话，它自己占的那一格不算「已满」。
   * @returns {{provider: string, model: string, effort?: string}|null} 选中的目标。
   */
  function pickNext(group, exclude, alsoSkip, sessionId) {
    const { free, busy } = pickNextScan(group, exclude, alsoSkip, sessionId)
    return free ?? busy
  }

  /**
   * 无会话绑定时，从当前模型所属分组里找替代模型的扫描结果。
   *
   * 两轮扫描，都是为了「报错就一定要有去处」：
   *  1. 先找**优先级不差于当前模型**的候选（`priority` 数字越小越优先）；
   *  2. 一个都挑不出来时放宽到整组——宁可降级，也不要因为「更优的候选恰好都在
   *     当日失败/时段外/已过期」而原地不动，那正是「报错了却不自动路由」。
   *
   * 同一个模型可能同时属于多个分组，所以第一轮不因「某个分组挑不出候选」就收手：
   * 「第一处命中即返回」的旧行为让排在前面那个分组成了隐形上限。
   *
   * free 一旦命中就立刻返回；busy 记第一个遇到的，供调用方在「整组都排不上」时等槽位。
   *
   * @param {string} currentProvider - 当前模型 provider。
   * @param {string} currentModel - 当前模型 id。
   * @param {string} [sessionId] - 正在挑选的会话，它自己占的那一格不算「已满」。
   * @param {Set<string>} [alsoSkip] - 本轮已因请求被拒跳过的路由键（与组内挑选同一口径）。
   * @returns {{free: object|null, busy: object|null}} 见 scanCandidates。
   */
  function findFailoverScan(currentProvider, currentModel, sessionId, alsoSkip) {
    // 三处比较都用 providerEquals：当前模型可能来自注册表（ofm-qoder），分组里是裸 id
    const isSelf = (cand) => providerEquals(cand.provider, currentProvider) && cand.model === currentModel
    const holdsCurrent = (group) => group.models.some(m => providerEquals(m.provider, currentProvider) && m.model === currentModel)
    // 也在这里过滤：只在结果上做一次后置判断，会把「第一个候选恰好被拒」当成整组都没候选。
    const skipped = (cand) => alsoSkip !== undefined && alsoSkip.has(routeKeyOf(alsoSkip, cand.provider, cand.model))
    let busy = null
    for (const group of groups) {
      if (!group.enabled || !holdsCurrent(group)) continue
      const self = group.models.find(m => providerEquals(m.provider, currentProvider) && m.model === currentModel)
      const limit = self?.priority ?? 99
      const scan = scanCandidates(sortedModels(group.id).filter((cand) => !isSelf(cand) && !skipped(cand) && (cand.priority ?? 99) <= limit), sessionId, { groupId: group.id })
      if (scan.free) return { free: scan.free, busy: null }
      if (busy === null) busy = scan.busy
    }
    for (const group of groups) {
      if (!group.enabled || !holdsCurrent(group)) continue
      const scan = scanCandidates(sortedModels(group.id).filter((cand) => !isSelf(cand) && !skipped(cand)), sessionId, { groupId: group.id })
      if (scan.free) return { free: scan.free, busy: null }
      if (busy === null) busy = scan.busy
    }
    return { free: null, busy }
  }

  /**
   * 同 findFailoverScan，但在「一个空闲的都没有」时退回那个只是排不上的候选。
   *
   * @param {string} currentProvider - 当前模型 provider。
   * @param {string} currentModel - 当前模型 id。
   * @param {string} [sessionId] - 正在挑选的会话，它自己占的那一格不算「已满」。
   * @param {Set<string>} [alsoSkip] - 本轮已因请求被拒跳过的路由键。
   * @returns {{provider: string, model: string, effort?: string}|null} 选中的目标。
   */
  function findFailover(currentProvider, currentModel, sessionId, alsoSkip) {
    const { free, busy } = findFailoverScan(currentProvider, currentModel, sessionId, alsoSkip)
    return free ?? busy
  }

  function getAllModels() {
    const seen = new Set(); const out = []
    for (const g of groups) {
      if (!g.enabled) continue
      for (const m of g.models) {
        const k = rowKeyOf(m.provider, m.model)
        if (seen.has(k)) continue
        seen.add(k)
        out.push({
          provider: m.provider, model: m.model, priority: m.priority ?? 99, effort: m.effort ?? null,
          failed: isFailed(m.provider, m.model),
          // 临时失败（bili 限流闸门等）：界面据此显示「N 秒后自动恢复」，与当日失败分开
          temporaryFailureUntil: temporaryFailureOf(m.provider, m.model)?.until ?? null,
        })
      }
    }
    return out
  }

  /** 按会话 id 取活着的 session（用 agents 注册表；取不到就返回 undefined）。 */
  function sessionOf(sessionId) {
    try {
      const agentsService = ctx.get('agents')
      const agent = agentsService?.get?.(sessionId)
      return agent?.session
    } catch { return undefined }
  }

  /** 按会话 id 取活着的 Agent（带 session 才算活着）；取不到返回 undefined。 */
  function liveAgentOf(sessionId) {
    try {
      const agentsService = ctx.get('agents')
      const agent = agentsService?.get?.(sessionId)
      return agent && agent.session ? agent : undefined
    } catch { return undefined }
  }

  /** 子代理会话：origin === 'subagent'（fork 出来的会话也带 parentSession，但不是这个 origin） */
  function isSubagentSession(session) {
    return session?.header?.origin === 'subagent'
  }

  /**
   * 会话的有效绑定：普通会话只看自己；子代理沿 parentSession 继承父会话的。
   *
   * 子代理**忽略自己那条绑定**。它多半是历史 bug 写上去的：宿主给子代理派发的
   * agent/created 来源同样是 'startup'，旧版 applyDefaultBinding 因此给每个子
   * 代理都写了一条「默认分组」，把整条继承链挡在深度 0——子代理一律跑默认组，
   * 永远到不了父会话。
   *
   * 向上查找按 id 查绑定表，不要求父会话此刻还活着：子代理的父会话结束后，绑定
   * 表里那条记录仍是权威值；顺着 live session 一层层走反而会中途断掉。
   *
   * 只在子代理上向上走。fork 出来的分支会话也带 parentSession，但那是用户主动
   * 开的新对话，仍按普通会话处理（有自己绑定用自己，没有就是没有）。
   */
  function effectiveBinding(session) {
    const id = String(session.id)
    if (!isSubagentSession(session)) {
      const own = sessionBindings.get(id)
      return own ? { binding: own, viaSessionId: id, inherited: false } : undefined
    }
    // 用户显式为子代理选过分组（explicit）就用它自己那条；历史 bug 自动写上的
    // 默认分组没有该标记，继续忽略并继承父会话——否则子代理又被钉死。
    const own = sessionBindings.get(id)
    if (own?.explicit === true) return { binding: own, viaSessionId: id, inherited: false }
    let cur = session
    const seen = new Set([id])
    for (let depth = 0; depth < 16; depth++) {
      const parentId = cur?.header?.parentSession
      if (parentId === undefined) break
      const pid = String(parentId)
      if (seen.has(pid)) break
      seen.add(pid)
      const parentBinding = sessionBindings.get(pid)
      if (parentBinding) return { binding: parentBinding, viaSessionId: pid, inherited: true }
      cur = sessionOf(parentId)
    }
    return undefined
  }

  /**
   * 新建会话（startup / clear）套用默认分组。
   *
   * 只在这两种来源上生效：resume（重开旧会话）与 compact 保持原样——
   * 它们代表「回到既有会话」，不该被默认值改写用户以前的选择。
   *
   * 子代理必须排除：宿主给子代理派发的 agent/created 来源同样是 'startup'
   * （packages/core/agent-loop/src/index.ts 的 createAgent 硬编码），若不排除，
   * 每个子代理都会被写上一条「默认分组」绑定，既挡住它继承父会话的分组，
   * 又把它钉死在默认组里第一个可路由的模型上。
   */
  async function applyDefaultBinding(session, source) {
    if (isSubagentSession(session)) return
    if (!defaultBinding || !defaultBinding.groupId) return
    if (source !== 'startup' && source !== 'clear') return
    const id = String(session.id)
    if (sessionBindings.has(id)) return // 该会话已有自己的绑定，尊重它
    if (!groups.some(g => g.id === defaultBinding.groupId && g.enabled)) return
    const mode = defaultBinding.mode === 'route' ? 'route' : 'failover'
    sessionBindings.set(id, { groupId: defaultBinding.groupId, mode })
    saveBindings()
    ctx.logger.info(`[model-failover] 新会话 ${id} 套用默认分组 ${defaultBinding.groupId}（${mode}）`)
    if (mode === 'route') await adoptRoute(session)
  }

  /**
   * 让绑定为 route 的会话立即被本插件接管。
   * 重启后 overrides 是空的，靠这条在会话创建时补上接管，
   * 免得用户重启后要等到下一次请求才看到分组生效。
   *
   * 只接管到**现在占得到槽位**的模型：接管到一个此刻排不上的模型，等于让这个会话的
   * 第一轮当场报一次并发满再被路由走——「满的模型还被路由一次」正是要消除的。整组都
   * 排不上时干脆不接管，让会话留在宿主给它的模型上（闸门与失败路由照常接手）。
   *
   * 子代理不接管：它的模型选项由宿主在创建时从父会话的 requestHeader 继承而来
   * （packages/subagent/subagent/src/child-agent.ts 的 resolveChildAgentOptions），
   * 这里再挑一次会把它从父会话当前实际生效的模型上拽走。
   */
  async function adoptRoute(session) {
    if (isSubagentSession(session)) return
    const own = sessionBindings.get(String(session.id))
    if (!own || own.mode !== 'route') return
    if (overrides.has(String(session.id))) return
    const agent = findAgent(ctx, session.id)
    if (!agent?.session) return
    const pick = firstFreeInGroup(own.groupId, String(session.id))
    if (!pick) {
      ctx.logger.info(`[model-failover] 会话 ${session.id} 暂不接管：分组 ${own.groupId} 内此刻没有空闲槽位（保持宿主给的模型）`)
      return
    }
    await applyActiveModel(agent, pick, { kind: 'adopt' })
  }

  /**
   * 会话级模型切换的唯一入口：`agent.model.select()`。
   *
   * 宿主在 pre-step 读 `agent.model.current()` 固定本步 selection，`agent/request`
   * 已废弃且**改 provider/model 会直接抛错让整轮崩掉**。所以切换只有一条路：
   * 写一条 durable model/selection（select 内部完成），从下一个步骤生效。
   *
   * 子代理同样走这里。sessionController.selectModel 对 origin==='subagent'
   * 一律硬拒绝（packages/api/session-controller/src/agent.ts 的
   * hasApiSessionSubagentOwner，文案 "owned by subagent routing"），
   * 而 agent.model 是 Agent 自己的，没有那个限制。
   *
   * @param {any} agent - 该会话的 Agent。
   * @param {{provider: string, model: string, effort?: string}} target - 要切到的模型。
   * @param {{kind?: string, reason?: {code?: string|null, message?: string}|null, turn?: number|null}} [info] - 写进切换记录（只进 UI）的分类与原因。
   * @returns {Promise<boolean>} 是否已写入（用于失败日志的 switched/switch-failed）
   */
  /**
   * 分组前端接管：绑定分组且 route 模式的会话，下发给宿主的 selection 换成
   * 「mfm-group-front + 分组路由别名」——bili 看到的就是恒定 origin + 恒定 model。
   *
   * 只在**三者同时成立**时接管：前端开着（groupFront）、路由已注册、
   * 且显式打开 config.groupFrontRoute（默认关：适配器尚未真机验证）。
   * failover 模式、手动选择、没绑分组的会话一律原样走真实候选。
   *
   * @param {any} agent - 该会话的 Agent。
   * @param {{provider: string, model: string, effort?: string}} target - 原本要切到的候选。
   * @returns {{provider: string, model: string}|null} 前端目标；不接管时为 null。
   */
  function frontTargetFor(agent, target) {
    if (!groupFrontRouteEffective()) return null
    if (!groupFrontEffective().enabled || groupFrontAdapter === null) return null
    let resolved
    try { resolved = effectiveBinding(agent.session) } catch { return null }
    const binding = resolved?.binding
    if (!binding || binding.mode !== 'route' || typeof binding.groupId !== 'string') return null
    const group = groups.find(g => g.id === binding.groupId)
    if (group === undefined || group.enabled === false) return null
    return { provider: GROUP_FRONT_PROVIDER_ID, model: lanAliasOf(group) }
  }

  async function applyActiveModel(agent, target, info) {
    const id = String(agent.session.id)
    const model = agent?.model
    if (typeof model?.select !== 'function') {
      ctx.logger.warn(`[model-failover] 会话 ${id} 的 agent.model 不可用，无法切换模型`)
      return false
    }
    // 切换前的模型要在 select 之前读：写完就只剩新模型了。
    const from = currentModelOf(agent, id)
    // 空 effort 必须**删掉**该键：铺 reasoningEffort: undefined 会被 session 的
    // JSON 守卫拒绝；而沿用上一个模型的 effort 可能不被目标模型支持
    // （prepareCall 抛 UNSUPPORTED_REASONING_EFFORT）。
    // 写进 selection 的必须是注册表此刻认识的 id（打了门面就是 ofm-qoder 这种），
    // 否则宿主在 prepareCall 阶段报 NO_ADAPTER；而 overrides 记的是裸 id，
    // 因为 /status、日志、分组配置用的都是裸 id，混用会让同一次切换出现两种 id。
    // 前端接管时只发 provider + model：effort 交给前端按真实候选决定（前端适配器不透传它）。
    const front = frontTargetFor(agent, target)
    const selection = front === null
      ? { provider: liveProviderIdOf(target.provider), model: target.model }
      : { provider: front.provider, model: front.model }
    if (front === null && target.effort) selection.reasoningEffort = target.effort
    try {
      model.select(selection)
    } catch (e) {
      ctx.logger.warn(`[model-failover] 切换 ${target.provider}/${target.model} 失败: ${e?.message || e}`)
      return false
    }
    // overrides 存**路由身份**（保留前缀）：/status 的 activeModels 要能看出会话此刻用的
    // 是 caa-minimax 还是 ofm-minimax，否则两条同名路由在界面上永远分不开。
    overrides.set(id, { ...target, provider: canonicalProvider(target.provider) })
    // 同模型重选不写记录：没有「切换」可言，写了只是噪音。
    if (!(from && providerEquals(from.provider, target.provider) && from.model === target.model)) {
      recordModelSwitch(agent, from, {
        provider: canonicalProvider(target.provider),
        model: target.model,
        effort: target.effort ?? null,
      }, info ?? {})
    }
    ctx.logger.info(`[model-failover] ${isSubagentSession(agent.session) ? '子代理' : '会话'} ${id} 切换至 ${target.provider}/${target.model}${target.effort ? ' (effort=' + target.effort + ')' : ''}`)
    return true
  }

  /**
   * 把一次切换写成只进会话 UI 的 plugin record（`plugin:model-failover/switch`）。
   *
   * 写失败只影响 UI 卡片：切换本身已经落地（model.select 已提交），绝不能因为记不上
   * 记录就让调用方以为切换失败。
   *
   * @param {any} agent - 该会话的 Agent。
   * @param {{provider: string, model: string}|null} from - 切换前的模型；读不到时为 null。
   * @param {{provider: string, model: string, effort?: string|null}} to - 切换后的模型。
   * @param {{kind?: string, reason?: {code?: string|null, message?: string}|null, turn?: number|null}} info - 分类与原因。
   * @returns {void} 无返回值。
   */
  /**
   * 会话是否还没有任何消息（新建出来的空白会话）。
   *
   * 读的是会话实时投影（`deriveMessages()`，与 agent-loop 组请求用的是同一个面）；
   * 读不到就退回日志长度 `session.seq === 0`。判断失败时按「不是空白会话」处理——
   * 宁可多写一条记录，也不吞掉一次真实切换。
   *
   * @param {any} session - 该会话的 Session。
   * @returns {boolean} 是否尚未产生任何消息。
   */
  function sessionIsFresh(session) {
    // 首选活动面：`surface.nodes` 是「会产生消息的事件」序列，空白会话是 0 条。
    // 它不读消息内容，新建会话里立刻读也不会像 deriveMessages 那样在会话未就绪时抛错。
    try {
      const nodes = session?.surface?.nodes
      if (nodes !== undefined && typeof nodes.length === 'number') return nodes.length === 0
    } catch { /* 活动面读不到，再看消息投影 */ }
    try {
      if (typeof session?.deriveMessages === 'function') {
        const messages = session.deriveMessages()
        if (Array.isArray(messages)) {
          // 只看对话内容：还没有 user/assistant 消息就算空白（system 投影不算）。
          return messages.every((m) => m?.role !== 'user' && m?.role !== 'assistant')
        }
      }
    } catch { /* 两面都读不到就按「不是空白会话」处理：宁可多记，不吞真实切换 */ }
    return false
  }

  function recordModelSwitch(agent, from, to, info) {
    const session = agent?.session
    if (!session) return
    const kind = typeof info?.kind === 'string' ? info.kind : 'route'
    // 「接管路由」是会话第一次被插件接管时写的，不是用户看得见的一次切换：
    // 新会话一建出来就冒一张卡片只是噪音，默认不写。config.recordAdoptSwitch=true 恢复。
    if (kind === 'adopt' && recordAdoptSwitch !== true) return
    // 空白会话（还没有任何消息）同样不记。
    if (!recordFreshSessionSwitch && sessionIsFresh(session)) return
    const reason = info?.reason
    const payload = {
      v: 1,
      at: Date.now(),
      kind: typeof info?.kind === 'string' ? info.kind : 'route',
      from: from ? { provider: String(from.provider), model: String(from.model) } : null,
      to: { provider: String(to.provider), model: String(to.model), effort: to.effort ?? null },
      reason: reason ? {
        code: reason.code == null ? null : String(reason.code),
        message: String(reason.message ?? '').slice(0, 300),
      } : null,
      turn: Number.isInteger(info?.turn) ? info.turn : null,
    }
    resolveSwitchRecordAppender(session).then((append) => {
      if (append === null) {
        if (switchRecordWarned) return
        switchRecordWarned = true
        ctx.logger.warn('[model-failover] 找不到宿主正在用的 session-store 模块实例，切换记录写不进会话（会话里不显示切换卡片，切换本身不受影响）')
        return
      }
      try {
        append(session, SWITCH_RECORD_TYPE, payload)
      } catch (e) {
        ctx.logger.debug?.(`[model-failover] 写切换记录失败：${e?.message || e}`)
      }
    }).catch(() => { /* 解析失败按「写不了记录」处理，不影响切换 */ })
  }

  /**
   * 去掉宿主 pre-step prepend 的模型切换提示，让它不进上下文。
   *
   * 宿主那条监听在 agent 的 setup 阶段以 `{ prepend: true }` 注册；这里在 `agent/created`
   * 里再 prepend 一次，cordis 的 prepend 是 unshift，所以本监听在**最外层**：先 `next()`
   * 让宿主把提示插进 `decision.messages`，再把它滤掉。此时消息还没被 append，
   * 滤掉即不入日志、不进请求。
   *
   * 监听注册在 agent 自己的 ctx 上，随 agent 销毁自动卸载。
   *
   * @param {any} agent - 该会话的 Agent。
   * @returns {void} 无返回值。
   */
  function installHostNoticeFilter(agent) {
    if (keepHostSwitchNotice) return
    const agentCtx = agent?.ctx
    if (typeof agentCtx?.on !== 'function') return
    try {
      agentCtx.on('agent/pre-step', async (_payload, next) => {
        const decision = await next()
        if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
        const kept = decision.messages.filter(m => !(
          m?.source?.kind === 'model-selection' && m?.source?.form === 'notice'
        ))
        return kept.length === decision.messages.length ? decision : { ...decision, messages: kept }
      }, { prepend: true })
    } catch (e) {
      ctx.logger.warn(`[model-failover] 安装宿主切换提示过滤器失败（宿主提示仍会进上下文）：${e?.message || e}`)
    }
  }

  /**
   * 失败切换后的续跑消息：让失败的一轮收尾，下一轮带着新 select 的模型继续。
   *
   * 为什么必须换轮而不是同一步 retry：宿主在 pre-step 就把本步 selection 冻结，
   * agent/request 已废弃、改模型直接抛错。所以只能结束本轮，让下一轮重新 pre-step。
   *
   * 正文照旧写明「谁失败/被打断、现在换到谁」：这条消息是**唯一**能告诉模型切换
   * 细节的通道（宿主自带的 `[model changed: …]` 提示已被 installHostNoticeFilter
   * 滤掉，plugin record 只进 UI）。删掉这些细节模型就不知道上一轮为什么断、
   * 也不利于跨 provider 时调整行为。
   *
   * source 用 `model-failover` 这个自有 kind（MessageSourceMap 是可合并扩展的，
   * 消费方对未知 kind 会自然落空），而不是伪装成 `user`——用户没发过这句话。
   * @param {string} fromProvider - 失败请求实际用的 provider。
   * @param {string} fromModel - 失败请求实际用的 model。
   * @param {{provider: string, model: string}} target - 即将生效的新模型。
   * @param {string} [kind] - 失败性质：`interrupted` 表示被打断，其余按彻底失败措辞。
   * @returns {{id: string, role: 'user', content: {type: 'text', text: string}[], source: object}}
   */
  function createContinuationMessage(fromProvider, fromModel, target, kind = 'failed') {
    return {
      id: randomUUID(),
      role: 'user',
      content: [{
        type: 'text',
        text: (kind === 'interrupted'
          ? `[model-failover] This turn on ${fromProvider}/${fromModel} was interrupted before it finished. `
          : `[model-failover] ${fromProvider}/${fromModel} failed and every retry was exhausted. `)
          + `The session continues on ${target.provider}/${target.model}. `
          + 'Continue the interrupted work from the current session state; do not repeat completed steps.',
      }],
      source: {
        kind: 'model-failover',
        form: 'notice',
        summary: `${fromProvider}/${fromModel} → ${target.provider}/${target.model}`.slice(0, 120),
      },
    }
  }

  /* ============ 会话创建：默认分组 + 持久化绑定在会话一出现时就生效 ============ */
  const disposeCreated = ctx.on('agent/created', async ({ agent, source }) => {
    if (disposed || !agent?.session) return
    installHostNoticeFilter(agent)
    try {
      await applyDefaultBinding(agent.session, source)
      await adoptRoute(agent.session)
    } catch (e) {
      ctx.logger.warn(`[model-failover] 会话 ${agent.session.id} 接管分组失败：${e?.message || e}`)
    }
  })

  // 会话消失（子代理跑完、会话被关掉）时，它可能还没走过 idle 边沿：那一格必须在这里还，
  // 否则它占过的模型会一直空不出来，直到 reapStaleHolds 在下次读取时补上。
  const disposeAgentGone = ctx.on('agent/disposed', ({ agent }) => {
    if (!agent?.session) return
    releaseSessionHold(String(agent.session.id), '会话已销毁')
  })

  /* ============ 状态序列诊断（排障用，环形缓冲） ============ */
  //
  // 「会话在跑，GUI 却显示空闲」这类问题的判定点是**事件到达顺序**，而不是任一
  // 时刻的状态值：agent/status 与转发给 GUI 的 api-session/status 都在同一调用栈里
  // 同步发出，一旦有人在 agent/status 回调里同步唤醒驱动器，两个边沿就会嵌套，
  // 读侧看到的最后一条可能是过期的那条。这里把两条事件的到达顺序按序号记下来，
  // 经 GET /api/model-failover/debug/status-log 取回，用于事后核对。
  const STATUS_LOG_LIMIT = 200
  const statusLog = []
  let statusSeq = 0

  /**
   * 记录一条状态事件。
   * @param {string} kind - 'agent/status' 或 'api-session/status'。
   * @param {string} sessionId - 会话 id。
   * @param {boolean|null} running - 该事件表达的运行态；null 表示不适用。
   * @param {Record<string, unknown>} [extra] - 附加字段（如嵌套深度）。
   */
  function logStatus(kind, sessionId, running, extra) {
    statusSeq += 1
    const entry = { seq: statusSeq, at: Date.now(), kind, sessionId, running }
    if (extra) Object.assign(entry, extra)
    statusLog.push(entry)
    if (statusLog.length > STATUS_LOG_LIMIT) statusLog.splice(0, statusLog.length - STATUS_LOG_LIMIT)
    return statusSeq
  }

  /**
   * 按调用顺序列出 `agent/status` 的监听器与归属插件。
   *
   * Cordis 分发按注册顺序逐条同步调用，所以这里的下标就是实际执行顺序。
   * 只读探测 `ctx.events._hooks`：该字段是 vendor 内部结构，取不到时返回 null 而不报错。
   * @returns {Array<{ index: number, owner: string, prepend: boolean }>|null} 监听器顺序；探测失败为 null。
   */
  function describeStatusListeners() {
    try {
      const hooks = ctx.events?._hooks?.['agent/status']
      if (!Array.isArray(hooks)) return null
      return hooks.map((hook, index) => ({
        index,
        owner: hook?.ctx?.fiber?.name ?? null,
        prepend: hook?.prepend === true,
      }))
    } catch {
      return null
    }
  }

  // GUI 转发侧：把宿主真正发给客户端的顺序也记下来，才能判断读侧最后收到什么。
  const disposeApiStatus = ctx.on('api-session/status', (sessionId, running) => {
    if (disposed) return
    logStatus('api-session/status', String(sessionId), running === true)
  })

  /* ============ 并发闸门 + 速度采样：挂在 llm/stream 上 ============ */
  //
  // waterfall 语义：必须 `next()` 才能拿到下游适配器的流；这里不改写任何 chunk，
  // 只在外层计时、并在流结束后释放并发槽。
  const disposeLlmStream = ctx.on('llm/stream', (options, next) => guardedStream(options, next))

  /* ============ 每轮开始：在 pre-step 冻结 selection 之前重新路由 ============ */
  //
  // 时机是这里全部的关键。宿主 preStep 的第一步就是 `this.model.current()`
  // 取本步 selection，整个步骤（含全部重试）都用它；`agent/request` 已废弃，
  // 在那里改 provider/model 会被宿主直接判错并让整轮崩掉。所以切换必须发生在
  // preStep **之前**。
  //
  // `agent/status` 的 running 边沿正是那个窗口：wakeDriver 同步 setPhase(running)
  // → emit agent/status → kick() → turn() → preStep。因此在这里 select() 写入的
  // selection 就是本轮第一步要读的值。
  //
  // 判定内容与旧版一致：每次发消息都看一次「这个会话此刻要用的模型还能不能用」——
  //  · 仍可用 → 保留，什么都不做（不覆盖用户手选的模型，也不无脑把 route 会话
  //    拽回组内第一名——绑定时已经切过一次，这里只做健康检查）；
  //  · 不可用 → 换到组内此刻第一个可用模型。三种形态都算：被标记当日失败、
  //    超出北京时间时段、过了截止日；不在分组里的模型只有「失败」一种判据。
  //
  // 子代理在这里**不做任何选择**：宿主的 createAgent 已把父会话请求头里的
  // provider/model/effort 复制成子代理的 AgentOptions（默认继承路由），
  // 再插一手只会把它从父会话当前实际生效的模型上拽走。只有它继承了分组、
  // 且当前模型此刻确实不可路由时才换（见健康检查里的 sameRoute 分支）。
  const disposeStatus = ctx.on('agent/status', ({ agent, status }) => {
    if (disposed || !agent?.session) return
    const sessionId = String(agent.session.id)
    logStatus('agent/status', sessionId, status === 'running')
    if (status === 'idle') {
      // 这一轮结束了：会话本轮占的那一格这才还回去。不能提前到流结束——两步之间
      // 跑工具、等子代理时没有流，但这一轮仍然在用这个模型（见 holdSessionSlot）。
      releaseSessionHold(sessionId, '本轮结束')
      // 失败切换后等的就是这个时刻：驱动器已经收尾，followup 才会开新一轮。
      // 必须是异步投递，不能在本回调里直接 followup——理由见文件头。
      scheduleContinuation(sessionId)
      return
    }
    if (status !== 'running') return
    void rerouteForNewTurn(agent).catch((e) => {
      ctx.logger.warn(`[model-failover] 会话 ${agent?.session?.id} 重新路由失败：${e?.message || e}`)
    })
  })

  /**
   * 新一輪开始时对该会话做一次路由健康检查；只在当前模型不可用时切换。
   *
   * 三种情况：
   *  1. 常规健康检查——当前模型被标记当日失败 / 出了时段 / 过了截止日 → 换组内下一个；
   *  2. 并发已满——当前模型此刻占不到槽位 → 直接换到组内一个占得到槽位的模型，
   *     而不是留在原地等闸门把这一轮判成并发失败再路由（那正是用户看到的
   *     「满的模型还被路由一次、报错再换」）；
   *  3. 并发回切——上次是因为并发满被临时换走的，等原模型空闲且过了保护期就换回去。
   *     「临时切换」必须真的临时：没有这一步，用户会因为一次瞬时并发永远停在备用模型上。
   *
   * 换的目标同样只在**占得到槽位**的候选里挑；整组都满时保持原样，由失败路由去等槽位。
   *
   * @param {any} agent - 即将进入 pre-step 的 Agent。
   */
  async function rerouteForNewTurn(agent) {
    const id = String(agent.session.id)
    const binding = effectiveBinding(agent.session)
    if (!binding) return
    const group = groups.find(g => g.id === binding.binding.groupId && g.enabled)
    if (!group) return
    const cur = currentModelOf(agent, id)
    // 槽位用不补收的读法：这一轮刚开始，会话自己那一格由 exceptSessionId 排除，
    // 而补收（reapStaleHolds）在这里读 agent.status 有可能把刚起来的这一轮误判成空闲。
    const slotBusy = cur !== null && !hasFreeSlotNow(cur.provider, cur.model, id)
    if (cur) {
      const member = groupMember(group.id, cur.provider, cur.model)
      // 并发冷却中的模型不算「可用」：这正是「触发到并发时临时切换到组内其它模型」。
      const capacityBlocked = capacityCooldownOf(cur.provider, cur.model) !== null
      // 临时失败（bili 限流闸门）同样不算可用：它会到点自动放行，那时才切回来。
      const temporarilyFailed = temporaryFailureOf(cur.provider, cur.model) !== null
      const usable = !capacityBlocked && !temporarilyFailed && !slotBusy
        && (member ? routable(member) : !isFailed(cur.provider, cur.model))
      if (usable) {
        await revertCapacitySwitchIfDue(agent, id, group, cur)
        return
      }
    } else if (binding.binding.mode !== 'route') {
      // 读不到当前模型（理论上只在异常路径）：路由模式交给分组，兜底模式不插手
      return
    }
    const pick = firstFreeInGroup(group.id, id)
    if (!pick) return
    const ok = await applyActiveModel(agent, pick, { kind: 'route' })
    if (!ok) return
    const why = cur && slotBusy
      ? `${cur.provider}/${cur.model} 并发已满（此刻占不到槽位）`
      : cur && capacityCooldownOf(cur.provider, cur.model) !== null
        ? `${cur.provider}/${cur.model} 并发已满（临时冷却中）`
        : `${cur.provider}/${cur.model} 此刻不可用`
    ctx.logger.info(`[model-failover] 会话 ${id} 新一轮检查：${cur ? why : '当前模型未知'} → ${pick.provider}/${pick.model}`)
  }

  /**
   * 如果这个会话上次是被并发临时换走的，且原模型此刻空闲、保护期已过，就切回去。
   *
   * 保护期的意义：两个模型交替打满时，没有它会让会话每轮来回抖一次。
   * 只在「原模型仍在同一分组内且可路由」时回切——分组被改过或原模型已失败就不勉强。
   *
   * @param {any} agent - 该会话的 Agent。
   * @param {string} id - 会话 id。
   * @param {{id: string}} group - 会话当前的绑定分组。
   * @param {{provider: string, model: string}} cur - 该会话此刻用的模型。
   * @returns {Promise<void>} 无返回值；回切失败只记诊断，不影响本轮。
   */
  async function revertCapacitySwitchIfDue(agent, id, group, cur) {
    const prev = capacitySwitches.get(id)
    if (!prev) return
    // 已经不在备用模型上了（用户手选 / 又被换过）→ 这条记录过期，清掉。
    // providerEquals：cur.provider 可能是注册表 id，capacitySwitches 里记的是裸名
    if (providerEquals(prev.provider, cur.provider) && prev.model === cur.model) return
    if (Date.now() - prev.at < capacitySwitchRevertMs) return
    capacitySwitches.delete(id)
    if (capacityCooldownOf(prev.provider, prev.model) !== null) return
    const target = groupMember(group.id, prev.provider, prev.model)
    if (!target || !routable(target)) return
    if (!hasFreeSlot(prev.provider, prev.model, id)) return
    const ok = await applyActiveModel(agent, candidateOf(target), { kind: 'capacity-revert' })
    if (ok) ctx.logger.info(`[model-failover] 会话 ${id} 并发已恢复，切回 ${prev.provider}/${prev.model}`)
  }

  /* ============ 子代理继承：默认什么都不做，只在继承的分组里当前模型不可用时才换 ============ */
  //
  // 「默认继承路由」= 本插件对子代理**不写任何选择**，因为宿主已经做了：
  // createAgent 把父会话请求头的 provider/model/effort 复制成子代理的 AgentOptions
  // （packages/subagent/subagent/src/child-agent.ts 的
  // parentAgentOptionsForDelegation），子代理天然跑父会话当前实际在用的模型。
  //
  // 上面两处已经把这个前提做对了：
  //  · applyDefaultBinding 对 origin==='subagent' 直接 return —— 子代理不会被塞
  //    一条「默认分组」绑定（旧 bug：宿主给子代理派发的 agent/created 来源同样是
  //    'startup'，于是每个子代理都被写上默认分组，既挡住继承又把自己钉死在组内第一名）。
  //  · adoptRoute 同样跳过子代理 —— 不在创建时把它从父会话的模型上拽走。
  //
  // rerouteForNewTurn 对子代理只做健康检查：它继承来的模型若在组内仍可路由就保留
  // （所以父会话切到组内第 3 个时，子代理不会又被打回第 1 个）；只有它此刻
  // 不可路由（失败/过时段/过截止日）时才按组内优先级换一个。

  /* ============ 用户手动选择模型 → 交还控制权，避免覆盖用户意图 ============ */

  /**
   * 一轮以「输出撞上 token 上限」收尾时换模型。
   *
   * 为什么必须挂在 turn/end 上：max-tokens 不是失败，宿主不会派发 agent/request-error，
   * 单看 finish 无从判断「这一轮到底有没有说完」；turn/end 的 reason 是唯一的权威信号。
   * 换模型走与失败同一套处置（退化类：不写当日失败，只记一段短冷却），并在本轮收尾后
   * 排队一条续跑，让会话在新模型上把没说完的话说完。
   *
   * 另外接一类：这一轮以 aborted 收尾、但取消原因不是用户/父会话/卸载（典型是别家插件
   *
   * @param {any} session - 收尾的会话。
   * @param {{data: {turn: number, reason: {kind: string}}}|undefined} event - turn/end 事件。
   * @returns {void}
   */
  function handleTurnEndSwitch(session, event) {
    const d = event?.data
    if (!d || typeof d.turn !== 'number') return
    const kind = d.reason?.kind
    if (kind !== 'max-tokens' && kind !== 'aborted') return
    // 中断只在「不是人的决定」时才换模型：用户按停止、父会话收子代理、插件卸载都不算。
    if (kind === 'aborted' && isUserStopCause(d.reason.reason)) return
    const id = String(session.id)
    // 已经由请求失败路径处置过（aborted/error 都会先走 agent/request-error）：
    // 那条路径已经记了 errorTurns，这里再切一次就会连跳两个模型。
    if (errorTurns.get(id) === d.turn) return
    // 已经有待续跑：这条轮次的收尾已被别处接住，不重复排。
    if (pendingContinuations.has(id)) return
    const agent = liveAgentOf(id)
    if (!agent || !agent.session) return
    const cur = currentModelOf(agent, id)
    if (!cur?.provider || !cur?.model) return
    const failure = kind === 'max-tokens'
      ? { code: TURN_END_MAX_TOKENS_CODE, message: 'the turn ended because the model hit its output token ceiling' }
      : { code: 'ABORTED', message: 'the turn was interrupted before it finished (cancel cause: ' + (d.reason.reason?.kind ?? 'unknown') + ').' }
    noteFailure(agent, cur.provider, failure, kind === 'max-tokens' ? 'turn-end-max-tokens' : 'turn-end-interrupted', { model: cur.model })
    ctx.logger.warn(kind === 'max-tokens'
      ? `[model-failover] ${cur.provider}/${cur.model} 输出撞上限收尾，换模型（不写当日失败）`
      : `[model-failover] ${cur.provider}/${cur.model} 本轮被外部中断，换模型续跑（不写当日失败）`)
    void routeAfterModelFailure(agent, cur.provider, cur.model, failure, d.turn, null)
  }

  const disposeSessionEvent = ctx.on('session/event', (session, event) => {
    if (disposed) return
    if (event.type === 'turn/end') {
      // 会话没跑完就收尾的两类（输出上限 / 外部中断）：见 handleTurnEndSwitch。
      if (!ofmSwitchOnTurnEnd) return
      handleTurnEndSwitch(session, event)
      return
    }
    if (event.type !== 'model/selection') return
    const d = event.data
    if (!d?.provider || !d?.model) return
    const id = String(session.id)
    lastPicked.set(id, { provider: d.provider, model: d.model, ...(d.reasoningEffort ? { effort: d.reasoningEffort } : {}) })
    const cur = overrides.get(id)
    // 与自己刚写入的一致 → 是本插件的切换，保留覆盖；否则是用户手选，交还控制权。
    // overrides 里存的是裸 id，selection 事件带的是注册表 id（ofm-qoder 这种），
    // 用 === 会让每次自动切换都被当成「用户手选」，接管状态立刻丢——所以走 providerEquals。
    if (cur && providerEquals(cur.provider, d.provider) && cur.model === d.model) return
    overrides.delete(id)
  })

  /* ============ Our Free Model：同模型换账号优先于分组路由 ============ */
  //
  // accountPool 由 dsh-our-free-model 的渠道包注册（pack.js: ctx.provide('accountPool', pool)），
  // 未安装该插件时 ctx.get 返回 undefined，整段静默跳过。
  //
  // 账号级失败（402 额度、5xx、超时等）只要该模型还有别的可用账号，就先换账号
  // 重试一轮。账号总数是天然的循环上界。
  //
  // 限流/节流这类**定时恢复**的失败不在此列：它们该换模型续跑，换号拿到的是同一条
  // hold，见 `rateLimitHoldOf` 与调用点的分支。
  // 只写入池的「冷却标记」这一件事：把刚失败的账号+模型写一个短冷却，
  // 适配器下次选号就会跳过它。绝不改凭据、绝不动账号本身的其他字段。
  //
  // 为什么必须写冷却标记而不是用排除集合：见 handoffToFreeModelAccount 顶部的排障结论。
  //

  /**
   * Our Free Model 的模型失败后，让「该模型的下一次选号」跳过刚失败的账号。
   *
   * 关键机制（排障结论，2026-10-08）：换号**必须**落成池级冷却标记
   * （`updateModelRateLimit`），否则等于没换。
   *
   * 适配器的选号入口 `pickBuddyCredential`（pack.js）每次调用都新建一个
   * 空的 `tried` 集合，只看 `listAccountsByProvider(...).filter(a => a.enabled)`
   * 再按 `modelRateLimits[modelId]` 是否过期过滤。旧实现用一个**本插件私有**
   * 的 `handed` 集合调 `getAvailableAccount`，拿到账号后返回 `{kind:'retry'}`；
   * 但适配器重跑时**看不到**那个集合，重新选号仍按池默认排序拿回刚失败的
   * 账号（非限流失败不留标记，它仍排最前）——日志里"改由账号 X 重试"是假的，
   * 账号从未真正换过。
   *
   * 现在直接把刚失败的账号写一个短冷却标记，适配器下次选号就会跳过它，
   * 选到下一个账号。标记由池的 `sweepExpiredRateLimits` 到期清理，无需回滚。
   *
   * @returns {Promise<string|null>} 交回的账号 id；null 表示交给分组路由。
   */
  async function handoffToFreeModelAccount(provider, model, failure) {
    // 账号换号默认关闭（config.ofmAccountHandoff，见 apply 里那段说明）：渠道插件
    // 自己在运行时就会换号，本插件再按渠道写池级冷却只会把两边都挡掉。关着时这条
    // 路径整体不参与，失败直接交给分组路由换模型。
    if (!ofmAccountHandoff) return null
    // 换号是 dsh-our-free-model 的能力，只对它自己的渠道成立：裸 id（未打门面）或
    // ofm- 前缀。别的插件前缀下的路由一律不换号——ca-codearts 的账号由 dsh-codearts
    // 管、caa-codearts 由 dsh-providers-hub 管，池里就算留着同名历史账号，冷却的也是
    // 本次没用到的账号，还挡掉了本该发生的分组路由。
    const ident = providerIdentity(provider)
    if (ident.prefix !== '' && ident.prefix !== OFM_PROVIDER_PREFIX) return null
    // 名单里的 provider 由别的插件提供（默认 codearts 由 dsh-codearts 提供），同上：
    // 池里的历史账号不能让它们走换号。名单与告警去重都按裸名，裸 id 与 ca- 系路由
    // 都要能被这条排除命中。
    const bareForHandoff = ident.bare
    if (ofmHandoffExcludedProviders.has(bareForHandoff)) {
      if (!ofmHandoffExcludedWarned.has(bareForHandoff)) {
        ofmHandoffExcludedWarned.add(bareForHandoff)
        ctx.logger.info(`[model-failover] ${provider} 不在 Our Free Model 换号范围（config.ofmHandoffExcludeProviders），失败直接走分组路由`)
      }
      return null
    }
    const pool = ctx.get('accountPool')
    if (!pool) return null

    let allAccounts
    try {
      // 账号池按裸 provider id 存账号（渠道包写 state.json 时用的就是裸名）。
      allAccounts = pool.listAccountsByProvider(bareForHandoff)
    } catch (e) {
      ctx.logger.warn(`[model-failover] 读取 ${provider} 账号列表失败：${e?.message || e}`)
      return null
    }
    // 该模型当前可用的账号数（停用、以及已对该模型限流的都不算）
    const now = Date.now()
    const usableAccounts = allAccounts.filter(a => {
      if (a.enabled === false) return false
      const resetAt = a.modelRateLimits && a.modelRateLimits[model]
      return !resetAt || now >= resetAt
    })
    // 只有一个可用账号时没有「换号」可言，不必浪费一轮重试
    if (usableAccounts.length < 2) return null

    // 上游报的是「积分不足/余额不足」时，0 积分账号换过去也只会再失败一次，先把它们
    // 按当日日界线跳过。只在报出额度耗尽时才读积分：渠道包是逐账号顺序打上游的，
    // 平时没必要为了选号付这个代价。
    //
    // 只认「可用账号里积分为 0 的」：渠道包返回的是该渠道全部账号（含停用、含已对本
    // 模型冷却的），拿它和可用账号数直接比较会把「停用的 0 积分账号」误判成「可用账号
    // 全都没钱」，从而跳过换号、白丢一次本可成功的重试。
    const usableIds = new Set(usableAccounts.map(a => a.id))
    const zeroCredit = (ofmCreditSkip && isQuotaExhaustedFailure(failure))
      ? new Set([...await zeroCreditAccountIds(bareForHandoff)].filter(id => usableIds.has(id)))
      : new Set()
    if (zeroCredit.size > 0) {
      // 可用的账号全都没钱，换号没有任何意义，直接交给分组路由换模型。
      if (zeroCredit.size >= usableAccounts.length) {
        ctx.logger.info(`[model-failover] ${provider}/${model} 上报积分不足，且该模型 ${usableAccounts.length} 个可用账号积分均为 0，改走分组路由换模型`)
        return null
      }
      const until = zeroCreditSkipUntil(now)
      const markedIds = []
      for (const accountId of zeroCredit) {
        const entry = usableAccounts.find(a => a.id === accountId)
        // 已经有更靠后的标记（例如上一次已经跳过）就不再重写：池只接受更长的时限。
        const existing = entry?.modelRateLimits?.[model]
        if (typeof existing === 'number' && existing >= until) continue
        try {
          await pool.updateModelRateLimit(accountId, model, until)
          markedIds.push(accountId)
        } catch (e) {
          ctx.logger.warn(`[model-failover] 跳过 0 积分账号 ${accountId} 失败：${e?.message || e}`)
        }
      }
      if (markedIds.length > 0) {
        ctx.logger.info(`[model-failover] ${provider}/${model} 上报积分不足，积分为 0 的账号 ${markedIds.join('、')} 已跳过到 ${new Date(until).toLocaleString('zh-CN')}（当日日界线），继续按失败换号`)
      }
    }

    // 池当前会选中的账号：`getAvailableAccount` 按存储顺序返回第一个
    // 「enabled + 该模型无未过期冷却标记 + 凭据能解析」的账号。刚失败的账号
    // 凭据刚用过必可解析，若失败类别未留冷却标记，返回的就是它（适配器刚
    // 选的也是它）。因此这里冷却它 = 冷却刚失败的账号。
    let next
    try {
      next = await pool.getAvailableAccount(bareForHandoff, model)
    } catch (e) {
      ctx.logger.warn(`[model-failover] 获取 ${provider} 的可用账号失败：${e?.message || e}`)
      return null
    }
    if (!next || !next.entry?.id) return null

    // 限流/节流类失败不会走到这里：`rateLimitHoldOf` 已经把它们判为定时恢复的临时失败，
    // 调用方直接跳过换号、走分组路由换模型。所以到达这里的失败都是「这个账号此刻不可用
    // 但换个账号也许能行」的一类，给刚失败的账号写一个短冷却标记，让适配器下次选号跳过它。
    try {
      await pool.updateModelRateLimit(next.entry.id, model, now + FREE_MODEL_ACCOUNT_COOLDOWN_MS)
    } catch (e) {
      ctx.logger.warn(`[model-failover] 写入 ${provider} 账号 ${next.entry.id} 冷却标记失败：${e?.message || e}`)
      return null
    }
    ctx.logger.info(`[model-failover] ${provider}/${model} 失败，已冷却账号 ${next.entry.id} ${Math.round(FREE_MODEL_ACCOUNT_COOLDOWN_MS / 1000)}s，换号重试（该模型 ${usableAccounts.length}/${allAccounts.length} 个账号可用）`)
    return next.entry.id
  }

  /* ============ dsh-codearts：签名被中间层拒绝时的诊断 ============ */
  //
  // 症状：dsh-codearts 回 429 soft_rate「codearts 当前没有可用账号（全部被禁用
  // 或冷却中），请稍后重试」，但账号与积分都正常。
  //
  // 这不是账号问题，而是**上游拒绝**披了这层外衣。实测链路（session
  // 6de50bf5，2026-10-25）：
  //   1. dsh-codearts 发送 CodeArts APIG SDK-HMAC-SHA256 签名的请求；
  //   2. billion-context 的本地代理（bili）判定「签名覆盖请求体，任何改写
  //      （上下文压缩）都会让上游 401 APIG.0301」，而它**没有重签凭据**，
  //      于是直接拒绝转发，回 403 signed_request_requires_resign /
  //      bili_resign_unavailable；
  //   3. dsh-codearts 的 classify() 把 403 归为 session_dead，对两个账号都
  //      pool.disable()；池随之挑不出号；
  //   4. 下一次请求 pool.pick() 返回 undefined，一个上游请求都不发，回那句 429。
  //
  // 所以那句 429 的真实含义是「池里挑不出号」，成因有两种，处置完全不同：
  //   A. 账号被签名的中间层拒过（status 里有 bili_resign_unavailable 细节）
  //      → 重启本插件救不了，必须给 bili 重签凭据或让该链路免压缩；
  //   B. 其它原因（上游偶发 401/403、凭据解析失败）
  //      → 重启承载 dsh-codearts 的 Loader 条目即可重建池。
  // 本节按状态接口里的细节分辨这两种，并在日志与 /status 里给出可执行的下一步。

  /** provider id：dsh-codearts 自己导出的 CODEARTS_PROVIDER */
  const CODEARTS_PROVIDER_ID = 'codearts'
  /**
   * dsh-codearts 的 provider 前缀（与 FREE_CHANNELS 里那条一致）。
   *
   * 只认裸 id 与 ca-：caa-codearts 是 dsh-providers-hub 注册的另一条路由，
   * providerEquals 会把「一侧无前缀」也算等价，这里不能用它判归属。
   */
  const CODEARTS_PROVIDER_PREFIX = 'ca-'
  /**
   * dsh-codearts 的 Loader 条目名（＝包名）。
   *
   * 不能写成 includes('dsh-codearts')：Providers Hub 的旧包名 dsh-codearts-auth 以它开头（新名
   * dsh-providers-hub 不会），老 profile 里装的是旧名，两个条目同时在跑时会把它的实例当成
   * codearts 重启，真正的池仍是死的。
   */
  const CODEARTS_PLUGIN_NAME = 'dsh-codearts'
  /**
   * Loader 条目名是不是承载 dsh-codearts 的那个。
   *
   * @param {unknown} raw entry.options.name
   * @returns {boolean} 精确等于包名（允许前后有目录/URL 前缀）时为 true
   */
  function isCodeartsPluginEntryName(raw) {
    const s = String(raw ?? '')
    if (s === '') return false
    const tail = s.replace(/[?#].*$/, '').split('/').filter(Boolean).pop() ?? ''
    return tail === CODEARTS_PLUGIN_NAME
  }
  /**
   * 「池里挑不出号」的那句固定文案。
   *
   * 只有这一句才说明「一个上游请求都没发出去」；其它 codearts 错误是真实的模型级
   * 失败，必须继续走分组路由。
   */
  const CODEARTS_POOL_EMPTY = /codearts\s*当前没有可用账号（全部被禁用或冷却中）/
  /**
   * 「bili 拒绝转发签名请求」的标记。
   *
   * 为什么不能只靠池状态里的 slot.detail 判断：dsh-codearts 的 `classify()` 把这类
   * 403/400 归成 `client`（不是 `session_dead`），账号因此**不会**被 disable，slots
   * 全部停在 `ok` 且没有 detail —— 只看 slots 就永远看不出「是签名中间层拒收」。
   * 失败文案里的这两个标记是 dsh-codearts 自己写进去的原文，最可靠。
   */
  const CODEARTS_RESIGN_REFUSAL = /signed_request_requires_resign|bili_resign_unavailable|本地代理\s*billion-context\s*拦下了这条签名请求/
  /** 两次自救之间的最短间隔：重启是重操作，且失败会重复触发 */
  const CODEARTS_REVIVE_COOLDOWN_MS = 30_000
  /** 重启后等 dsh-codearts 适配器重新注册的上限；它的 apply 会走一次模型发现 */
  const CODEARTS_READY_TIMEOUT_MS = 20_000
  let lastCodeartsReviveAt = 0
  /** 最近一次 codearts 自救的结论，随 /status 回传 */
  let lastCodeartsDiagnosis = null
  /** 上一次「Jet Hub 闸门自愈」的时刻：同一形态只救一次，避免和用户的主动关闭反复拉锯 */
  let lastGateHealAt = 0
  /** 闸门自愈的最短间隔（重开供应商是一次写盘 + 广播，失败会重复触发） */
  const CODEARTS_GATE_HEAL_COOLDOWN_MS = 60_000
  /** 本机宿主的 /api 端口：与 MFM 自己的 API 同源，改端口时两边一起改 */
  const LOCAL_API_ORIGIN = 'http://127.0.0.1:3080'
  /** Jet Hub 的 RPC 端点（Providers Hub 的 jet-hub-rpc.js 里导出的 JET_HUB_API_PATH） */
  const JET_HUB_API_PATH = '/api/jet-hub'
  /** 浏览器会话 cookie 的签名密钥在凭据库里的键（packages/client/connection/src/browser-auth.ts） */
  const BROWSER_SESSION_KEY = 'client-connection/browser-session'

  /**
   * 造一枚合法的浏览器会话 cookie，用于调本机 /api。
   *
   * ## 为什么要自己造
   *
   * `/api` 与 `/api/jet-hub` 都要浏览器会话认证（未认证一律 401 "unauthorized"，
   * 见 packages/client/connection/src/rpc-host.ts 的 admit()）。但会话 cookie 不是服务端
   * 内存里的 session，而是**自包含的 HMAC 令牌**：`v1.<base64url(payload)>.<base64url(sig)>`，
   * 签名密钥就存在本机凭据库（`records["client-connection/browser-session"].payload.secret`）。
   * 所以插件能自己签发一枚，无需人工登录、也无需重启。
   *
   * 载荷里的 `authority` 必须与请求的 Host 完全一致（本机就是 `127.0.0.1:3080`），
   * cookie 名是 `dsh-auth-` + base64url(sha256(authority))。
   *
   * @returns {Promise<string|null>} `name=value`；取不到密钥（凭据服务或记录缺失）时为 null。
   */
  async function mintLocalSessionCookie() {
    let svc
    try { svc = ctx.get('credentials') } catch { return null }
    if (!svc || typeof svc.readRecord !== 'function') return null
    let record
    try { record = await svc.readRecord(BROWSER_SESSION_KEY) } catch { return null }
    const payload = record && typeof record === 'object' ? record.payload : undefined
    const secretB64 = payload && typeof payload === 'object' ? payload.secret : undefined
    if (typeof secretB64 !== 'string' || secretB64 === '') return null
    let secret
    try { secret = Buffer.from(secretB64, 'base64url') } catch { return null }
    if (secret.byteLength !== 32) return null
    const b64url = (buf) => Buffer.from(buf).toString('base64')
      .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    const authority = new URL(LOCAL_API_ORIGIN).host
    const now = Date.now()
    const body = b64url(Buffer.from(JSON.stringify({
      version: 1,
      authority,
      issuedAt: now,
      expiresAt: now + 600_000,
    }), 'utf8'))
    const sig = b64url(createHmac('sha256', secret).update(body).digest())
    return `dsh-auth-${b64url(createHash('sha256').update(authority).digest())}=v1.${body}.${sig}`
  }

  /**
   * 调一次 Jet Hub RPC。
   *
   * @param {string} method - RPC 方法名（如 `provider.setEnabled`）。
   * @param {object} payload - 方法入参。
   * @returns {Promise<object|null>} `result.value`；拿不到会话（无密钥）或 RPC 报错时为 null。
   */
  async function callJetHubRpc(method, payload) {
    const cookie = await mintLocalSessionCookie()
    if (cookie === null) return null
    const res = await fetch(`${LOCAL_API_ORIGIN}${JET_HUB_API_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, accept: 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: `mfm-${method}-${Date.now()}`,
        method: 'jet-hub',
        payload: { method, payload },
      }),
    })
    if (!res.ok) return null
    const body = await res.json()
    const result = body && typeof body === 'object' ? body.result : undefined
    return result && result.ok === true ? (result.value ?? {}) : null
  }

  /* ---- 渠道账号积分：只在报出额度耗尽时才读 ---- */
  /** dsh-our-free-model 的 RPC 端点（pack.js 的 CHANNEL_PACK_API_PATH） */
  const CHANNEL_PACK_API_PATH = '/api/channel-pack'
  /** 该端点认的 RPC 方法名（pack.js 的 CHANNEL_PACK_ENDPOINT） */
  const CHANNEL_PACK_ENDPOINT = 'channel-pack'

  /**
   * 积分读取缓存：裸 provider -> { at, accounts }。
   *
   * `accounts` 为 null 表示这次没读成（凭据服务不可用、RPC 报错、超时），与「读到
   * 0 积分」是两件事，必须分开：查询失败时绝不能把账号当成空号跳过，否则一次网络
   * 抖动就会让所有账号被当成没钱。
   */
  const creditBalanceCache = new Map()
  /** 每个 provider 只提示一次「读不到积分」，避免每轮失败都刷一行日志 */
  const creditProbeWarned = new Set()

  /**
   * 读某个渠道全部账号的积分。
   *
   * 走 `/api/channel-pack` 的 `credits.balances`：账号池服务本身**不暴露积分**
   * （AccountPool 只有账号元数据与限流标记），积分只有渠道包这个 RPC 能给。
   * 该端点对每个账号单独打一次上游，且是**顺序**查的（渠道包刻意避开并发风控），
   * 所以结果必须缓存，不能每次失败都现查。
   *
   * 单个账号查询失败时渠道包返回 `balance: null` 加一条 error 文案，这里映射成
   * `total: null`（未知），只有真正读到数字的账号才参与「是否 0 积分」的判断。
   *
   * @param {string} bareProvider - 裸 provider id（渠道包按裸名存账号）。
   * @returns {Promise<Array<{accountId: string, total: number|null}>|null>} 账号积分；读不到时为 null。
   */
  async function readCreditBalances(bareProvider) {
    const cached = creditBalanceCache.get(bareProvider)
    if (cached && Date.now() - cached.at < ofmCreditCacheMs) return cached.accounts

    const fail = (reason) => {
      creditBalanceCache.set(bareProvider, { at: Date.now(), accounts: null })
      if (!creditProbeWarned.has(bareProvider)) {
        creditProbeWarned.add(bareProvider)
        ctx.logger.warn(`[model-failover] 读不到 ${bareProvider} 的账号积分（${reason}），换号时不按积分过滤`)
      }
      return null
    }

    const cookie = await mintLocalSessionCookie()
    if (cookie === null) return fail('取不到浏览器会话密钥（credentials 服务不可用）')

    let body
    try {
      const res = await fetch(`${LOCAL_API_ORIGIN}${CHANNEL_PACK_API_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, accept: 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: `mfm-credits-${Date.now()}`,
          method: CHANNEL_PACK_ENDPOINT,
          payload: { method: 'credits.balances', payload: { provider: bareProvider, force: true } },
        }),
        signal: AbortSignal.timeout(ofmCreditProbeTimeoutMs),
      })
      if (!res.ok) return fail(`HTTP ${res.status}`)
      body = await res.json()
    } catch (e) {
      return fail(e?.message || String(e))
    }

    const result = body && typeof body === 'object' ? body.result : undefined
    if (!result || result.ok !== true) {
      // 不支持的渠道（buddy、codearts 等）走这里：它们没有积分概念，按「读不到」处理。
      const error = result && typeof result === 'object' ? result.error : undefined
      return fail(error?.code ? `${error.code}${error.message ? ': ' + error.message : ''}` : 'RPC 未返回结果')
    }
    const rows = result.value && Array.isArray(result.value.accounts) ? result.value.accounts : []
    const accounts = rows.map(row => {
      const total = Number(row?.balance?.total)
      // 查询失败（balance 为 null）与「读到 0」必须分开，未知一律 null。
      const known = row?.balance != null && row?.error === undefined && Number.isFinite(total)
      return { accountId: String(row?.accountId ?? ''), total: known ? total : null }
    })
    creditBalanceCache.set(bareProvider, { at: Date.now(), accounts })
    return accounts
  }

  /**
   * 该渠道里积分为 0 的账号 id。
   *
   * 读不到积分时返回空集合：调用方会退化成「按失败冷却换号」的原有行为，而不是
   * 把一批账号当空号跳过。
   *
   * @param {string} bareProvider - 裸 provider id。
   * @returns {Promise<Set<string>>} 0 积分账号 id。
   */
  async function zeroCreditAccountIds(bareProvider) {
    const rows = await readCreditBalances(bareProvider)
    if (rows === null) return new Set()
    return new Set(rows.filter(row => row.total !== null && row.total <= 0).map(row => row.accountId))
  }

  /**
   * 经 Jet Hub RPC 重新打开 codearts 供应商。
   *
   * 打开方向由 Providers Hub 自己收口（jet-hub-rpc.js 的 provider.setEnabled）：
   * 一次清空模型黑名单与 `providerClosed` 意图、启用全部账号并广播目录变更。
   * 插件不自己拼这几步，避免与它「先关模型再停账号」的顺序约定分叉。
   *
   * @returns {Promise<boolean>} 是否确认已打开。
   */
  async function openCodeartsProviderViaJetHub() {
    const value = await callJetHubRpc('provider.setEnabled', { provider: CODEARTS_PROVIDER_ID, enabled: true })
    if (value === null) return false
    return value.enabled === true
  }

  /**
   * Jet Hub 的闸门把 bili 的候选 ref 关死了，就把它打开。
   *
   * ## 为什么必须由失败路径触发，而不是在镜像轮询里自动救
   *
   * 关掉 codearts 供应商是**用户的显式决定**（Jet Hub 左侧那个开关）。镜像轮询每 10 秒
   * 跑一次，若在那里自愈，用户点「关闭」后不到 10 秒就会被插件强行打开 —— 等于插件
   * 不认用户的意图。只有在**真实请求已经被 bili 拒掉**之后才救，语义才是「这条链路现在
   * 真的坏了，而修它的代价是重开一个你已经关掉的渠道」。
   *
   * ## 用什么救
   *
   * 走 Jet Hub RPC（`provider.setEnabled`），不碰 `jet-hub/state.json` 文件：那个文件是
   * 运行中进程的**内存快照整体回写**目标，外部改它会被下一次保存静默覆盖（实测过一次：
   * 手改磁盘后宿主一落盘就回到关闭态）。RPC 同时写内存与磁盘，且在打开方向会一并清掉
   * `providerClosed`、模型黑名单与账号停用位。
   *
   * @param {object} gate - {@link inspectGate} 的现场。
   * @returns {Promise<'healed'|'skipped'|'failed'>} 处置结论。
   */
  async function healCodeartsGate(gate) {
    if (gate === null || gate === undefined) return 'skipped'
    // 只有当「有账号、但 bili 一个 ref 都枚举不到」时才需要动供应商开关。
    if (gate.accountsTotal === 0 || gate.seeableRefs > 0) return 'skipped'
    const now = Date.now()
    if (now - lastGateHealAt < CODEARTS_GATE_HEAL_COOLDOWN_MS) return 'skipped'
    lastGateHealAt = now
    let opened
    try {
      opened = await openCodeartsProviderViaJetHub()
    } catch (e) {
      ctx.logger.warn(`[model-failover] codearts 闸门自愈失败：${String((e && e.message) || e)}（请在 Jet Hub 里手动打开 codearts 供应商）`)
      return 'failed'
    }
    if (opened !== true) {
      ctx.logger.warn('[model-failover] codearts 闸门关闭，但走不通 Jet Hub RPC，无法自愈（请在 Jet Hub 里手动打开 codearts 供应商）')
      return 'failed'
    }
    ctx.logger.warn(
      `[model-failover] codearts 闸门已自愈：经 Jet Hub RPC 重新打开了 codearts 供应商`
      + `——bili 的重签候选 ref 从 0 恢复到 ${gate.staleRefs} 个，CodeArts 请求不会再被本地拒收。`,
    )
    // 镜像侧缓存失效并立刻重同步：账号重新启用后 payload 可能没变，不失效这一轮会被跳过。
    if (resignBridgeHandle !== null && typeof resignBridgeHandle.resyncNow === 'function') {
      void resignBridgeHandle.resyncNow().catch(() => { /* 下一拍同步会重试 */ })
    }
    return 'healed'
  }

  /**
   * 这个 provider 是不是 codearts。
   *
   * 只看 provider 名，不匹配错误文案：真实成因（签名中间层、401、429）各不相同，
   * 但都落在同一个 provider 上。
   */
  function isCodeartsFailure(provider, failure) {
    // provider 可能是注册表 id（ca-codearts）；两侧都按裸名比，否则整段自救逻辑不触发。
    // 但归属必须看前缀：providerEquals 认为「任一侧无前缀」即等价，会把 caa-codearts
    // （dsh-providers-hub 的路由）也算成 codearts 池故障，去重启一个无关的实例。
    const isCodeartsRoute = (id) => {
      const ident = providerIdentity(id)
      if (ident.bare !== CODEARTS_PROVIDER_ID) return false
      return ident.prefix === '' || ident.prefix === CODEARTS_PROVIDER_PREFIX
    }
    return isCodeartsRoute(provider) || isCodeartsRoute(failure?.provider)
  }

  /**
   * 问 dsh-codearts 的状态接口：池里每个账号现在是什么状态、为什么。
   *
   * 只在确认为 codearts 失败后调用，用于把「429 没有可用账号」翻译成真正的原因。
   *
   * @param {{message?: string, code?: string}|undefined} failure - 本次失败的事实；只用来补「签名被拒」的证据。
   * @returns {Promise<{reachable: boolean, slots: Array<{id: string, state: string, detail?: string}>, blockedBySignature: boolean}>}
   */
  async function readCodeartsPoolState(failure) {
    const out = { reachable: false, slots: [], blockedBySignature: false }
    // 失败文案本身就是最直接的证据，且不依赖状态接口是否可达。
    out.blockedBySignature = CODEARTS_RESIGN_REFUSAL.test(`${failure?.message ?? ''} ${failure?.code ?? ''}`)
    try {
      // 本机 /api 一律要鉴权：不带浏览器会话 cookie 时这个接口固定回 401，于是
      // slots 恒空、blockedBySignature 恒假 —— A0（闸门自愈）与 A（签名拒绝诊断）
      // 两条分支永远不会触发，B 分支又因 slots 恒空而每次失败都去重启账号池。
      const cookie = await mintLocalSessionCookie()
      const headers = { accept: 'application/json' }
      if (cookie !== null) headers.cookie = cookie
      const res = await fetch('http://127.0.0.1:3080/api/codearts/status', { headers })
      if (!res.ok) return out
      const body = await res.json()
      out.reachable = true
      out.slots = Array.isArray(body?.usage?.slots) ? body.usage.slots : []
      // 两条证据取并集：slot.detail 是账号被停用时的记录，失败文案是每次失败都有的原文。
      out.blockedBySignature = out.blockedBySignature
        || out.slots.some(s => CODEARTS_RESIGN_REFUSAL.test(String(s?.detail ?? '')))
    } catch { /* 状态接口不可达时按未知处理 */ }
    return out
  }

  /**
   * 重启承载 dsh-codearts 的 Loader 条目，让它的账号池回到干净状态。
   *
   * 为什么走 Loader 条目而不是直接改它的池：池实例在 apply() 闭包里，既没有导出
   * 也没有服务；唯一能让「disabled 已被置位」的池消失的办法就是让那个插件实例
   * 重新创建。entry.fiber.restart() 是「卸载 + 用同一份配置重新加载」，不写配置。
   *
   * @returns {Promise<boolean>} 是否真的重启并等到了适配器回来
   */
  async function reviveCodeartsPool() {
    const now = Date.now()
    if (now - lastCodeartsReviveAt < CODEARTS_REVIVE_COOLDOWN_MS) return false
    let loader
    try { loader = ctx.get('loader') } catch { /* 下面统一处理 */ }
    if (!loader || typeof loader.entries !== 'function') {
      ctx.logger.warn('[model-failover] 取不到 loader 服务，无法重建 codearts 账号池（请重启宿主）')
      return false
    }
    let target
    try {
      for (const entry of loader.entries()) {
        // 精确匹配包名：includes('dsh-codearts') 会把 Providers Hub 的旧包名 dsh-codearts-auth
        // 也算进来（新名不会），老 profile 里装旧名时两个条目同时在跑就会重启错误的实例。
        if (!isCodeartsPluginEntryName(entry?.options?.name)) continue
        if (!entry.fiber || entry.fiber.uid === null) continue
        target = entry
        break
      }
    } catch (e) {
      ctx.logger.warn(`[model-failover] 枚举 loader 条目失败：${e?.message || e}`)
      return false
    }
    if (!target) {
      ctx.logger.warn('[model-failover] 没找到运行中的 dsh-codearts 条目，无法重建账号池')
      return false
    }
    lastCodeartsReviveAt = now
    try {
      await target.fiber.restart()
    } catch (e) {
      ctx.logger.warn(`[model-failover] 重启 dsh-codearts 失败：${e?.message || e}（请重启宿主）`)
      return false
    }
    // 重新 apply 后适配器才重新注册（它的 apply 里是 shim.ready.then(...) 异步挂载）
    return await waitForCodeartsProvider()
  }

  /**
   * 等 dsh-codearts 的 provider 重新出现在 llm 注册表里。
   *
   * @returns {Promise<boolean>} 超时前是否看到该 provider
   */
  async function waitForCodeartsProvider() {
    const deadline = Date.now() + CODEARTS_READY_TIMEOUT_MS
    for (;;) {
      try {
        const llm = ctx.get('llm')
        const providers = llm?.listProviders?.() ?? []
        if (providers.some(p => providerEquals(p?.id, CODEARTS_PROVIDER_ID))) return true
      } catch { /* 重启窗口内服务可能短暂不可读，继续等 */ }
      if (Date.now() >= deadline) return false
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  }

  /**
   * 只读诊断：codearts 目前的池状态与自救可行性（`/status` 的 `codeartsSelfHeal`）。
   *
   * @returns {Promise<object>} 现场快照，供界面与排障读取
   */
  async function describeCodeartsSelfHeal() {
    const state = await readCodeartsPoolState()
    const remaining = CODEARTS_REVIVE_COOLDOWN_MS - (Date.now() - lastCodeartsReviveAt)
    let loaderAvailable = false
    let entryId = null
    try {
      const loader = ctx.get('loader')
      if (loader && typeof loader.entries === 'function') {
        loaderAvailable = true
        for (const entry of loader.entries()) {
          if (!isCodeartsPluginEntryName(entry?.options?.name)) continue
          if (!entry.fiber || entry.fiber.uid === null) continue
          entryId = String(entry.options?.id ?? '')
          break
        }
      }
    } catch { /* 保持默认值 */ }
    return {
      loaderAvailable,
      entryId,
      cooldownRemainingMs: remaining > 0 ? remaining : 0,
      poolReachable: state.reachable,
      // bili（billion-context 的本地代理）在没拿到重签凭据时会拒绝转发带 body
      // 签名的请求；这是「池里挑不出号」最常见的成因，且重启救不了。
      blockedBySignature: state.blockedBySignature,
      slots: state.slots.map(s => ({ id: s.id, state: s.state, detail: s.detail ? String(s.detail).slice(0, 200) : undefined })),
      // Jet Hub 的闸门现场：候选 ref 为 0 时 bili 必然拒收，而凭据镜像照样健康 ——
      // 把它放在这里，看板一眼就能区分「凭据坏了」与「供应商被关了」。
      gate: resignBridgeHandle !== null && typeof resignBridgeHandle.inspectGate === 'function'
        ? await resignBridgeHandle.inspectGate().catch(() => null)
        : null,
      gateHealCooldownMs: Math.max(0, CODEARTS_GATE_HEAL_COOLDOWN_MS - (Date.now() - lastGateHealAt)),
      lastDiagnosis: lastCodeartsDiagnosis,
    }
  }

  /**
   * 免费渠道推荐现场：每个渠道装没装、装的哪版、此刻有哪些 provider 在线。
   *
   * 「装没装」只认 pluginManager.listBundles()：它读的是当前 profile 的依赖，
   * 与「模型列表里有没有它的模型」是两件事——有的包装了但没登录，provider 就不在。
   * 服务取不到时 installed 返回 null（界面显示「未检测」），而不是谎报「未安装」。
   *
   * @returns {Promise<{managerAvailable: boolean, channels: {id: string, pkg: string, spec: string, installed: boolean|null, installedAs: string|null, version: string|null, providers: string[]}[]}>} 现场快照
   */
  async function describeFreeChannels() {
    /** @type {Map<string, string>} */
    const installed = new Map()
    let managerAvailable = false
    try {
      const manager = ctx.get('pluginManager')
      if (manager && typeof manager.listBundles === 'function') {
        managerAvailable = true
        for (const bundle of (await manager.listBundles()) ?? []) {
          const name = String(bundle?.name ?? '')
          // installed 才是「当前 profile 依赖里声明了它」；目录里可装但没装的条目也会出现在
          // listBundles 里，只看名字会把「市场里有」误判成「已经装了」。
          if (name && bundle?.installed !== false) installed.set(name, String(bundle?.version ?? ''))
        }
      }
    } catch { /* 服务不可用时保持空表，界面按「未检测」展示 */ }
    /** @type {string[]} */
    let providerIds = []
    try {
      providerIds = (ctx.get('llm')?.listProviders?.() ?? []).map(p => String(p?.id ?? '')).filter(Boolean)
    } catch { /* 只读诊断：注册表读不到就当没有在线渠道 */ }
    // 认领算法本身在 provider-prefix.mjs 的 claimFreeChannels（纯函数，可离线单测）：
    //  · 同一个裸名可能被多个渠道认领（专用连接器与聚合渠道都接 trae / qoder）：
    //    撞号时专用连接器只在「自己装了 / 装没装未知 / 该 id 没被聚合渠道命中」时认领，
    //    没装就让给聚合渠道；不撞号的 id（codearts、workbuddy）装没装都照旧显示。
    //  · 认领顺序与展示顺序分开：聚合渠道无论排第几都最后认领。
    //  · 正则一律对本渠道前缀剥出来的裸名跑（channelBare）：门面态下注册表里是
    //    ofm-qoder / caa-codearts 这种，别的插件前缀下的 id 不掺和本渠道的归属。
    //  · 认领集合以**注册表原始 id** 为粒度，所以 ofm-qoder 与 caa-qoder 能同时列出；
    //    返回的也是原始 id（界面展示的是「此刻在线的哪条路由」）。
    // 「装没装」要认列表里的两个包名：Providers Hub 在 0.2.0-rc.11 从 dsh-codearts-auth
    // 改名，老 profile 里装的仍是旧名，只看 c.pkg 会把已装的报成未安装。
    const installedNameOf = (c) => {
      for (const name of [c.pkg, c.legacyPkg]) {
        if (typeof name === 'string' && name !== '' && installed.has(name)) return name
      }
      return null
    }
    const owned = claimFreeChannels({
      channels: FREE_CHANNELS,
      providerIds,
      // claimFreeChannels 只拿包名问「装了没」：映射回渠道后再查新旧两个包名。
      // 取不到插件管理服务时一律 null，退回按静态顺序认领（同前行为）。
      isInstalled: (pkg) => {
        if (!managerAvailable) return null
        const channel = FREE_CHANNELS.find(c => c.pkg === pkg || c.legacyPkg === pkg)
        return channel ? installedNameOf(channel) !== null : installed.has(pkg)
      },
    })
    const channels = freeChannelCards(FREE_CHANNELS).map((c) => {
      const installedAs = installedNameOf(c)
      return {
        id: c.id,
        pkg: c.pkg,
        spec: c.spec,
        installed: managerAvailable ? installedAs !== null : null,
        // 实际装着的那个包名：旧名装的 profile 也报真实版本，界面据此注明「旧包名」
        installedAs,
        version: installedAs === null ? null : installed.get(installedAs) ?? null,
        providers: owned.get(c.id) ?? [],
      }
    })
    // 显式诊断：装了却一条路由都没有，是「门面失效 / 插件 pending」的典型哑故障。
    // 之前现场就是四张卡片 installed:true 但 providers:[]，接口看起来一切正常，
    // 只能靠翻启动日志才发现。前端会轮询本接口，所以同一渠道只告警一次。
    const degradedChannels = channels
      .filter(c => c.installed === true && c.providers.length === 0)
      .map(c => c.id)
    if (degradedChannels.length > 0) {
      const warned = describeFreeChannels._degradedWarned ??= new Set()
      for (const id of degradedChannels) {
        if (warned.has(id)) continue
        warned.add(id)
        try {
          ctx.logger.warn('[model-failover] 渠道 ' + id
            + ' 已安装但没有任何在线 provider；检查 llm 前缀门面是否生效'
            + '（cordis 版本 / ctx.root / 门面 isolate 配置）')
        } catch {}
      }
    }
    return { managerAvailable, channels, degradedChannels }
  }

  /**
   * 从推荐表里安装一个渠道，走的是插件市场同一个引擎（pluginManager.installBundle）。
   *
   * 装包可能要执行安装脚本，那一步必须由用户批准；这里不代批，只把待批准项原样抛回界面，
   * 否则一键安装就成了「绕过审批执行构建脚本」的入口。
   *
   * @param {string} id - 推荐表的渠道 id。
   * @returns {Promise<{ok: boolean, message: string, pendingBuilds?: string[]}>} 安装结论（可直接展示）
   */
  async function installFreeChannel(id) {
    const channel = FREE_CHANNELS.find(c => c.id === id)
    if (!channel) return { ok: false, message: `推荐表里没有这个渠道：${id}` }
    let manager
    try { manager = ctx.get('pluginManager') } catch { /* 下面统一处理 */ }
    if (!manager || typeof manager.installBundle !== 'function') {
      return { ok: false, message: `当前宿主没有插件管理服务，无法一键安装；请手动安装 ${channel.spec}` }
    }
    // 新旧包名是同一个插件：老 profile 里已经装了旧名时再装新名，profile 里会多出一条
    // 同 id（codearts-auth）的 bundle，两个包同时加载。界面本来会把按钮藏掉，这里再兜一次。
    try {
      const present = new Set()
      for (const bundle of (await manager.listBundles?.()) ?? []) {
        if (bundle?.installed !== false && typeof bundle?.name === 'string') present.add(bundle.name)
      }
      const already = [channel.pkg, channel.legacyPkg].find(name => typeof name === 'string' && present.has(name))
      if (already !== undefined) return { ok: true, message: `已安装 ${already}（同一个插件的新旧包名），不再重复安装` }
    } catch { /* 读不到已装列表就交给 installBundle 自己判重 */ }
    let result
    try {
      result = await manager.installBundle(channel.spec)
    } catch (e) {
      return { ok: false, message: `安装 ${channel.pkg} 失败：${e?.message || e}` }
    }
    const pending = Array.isArray(result?.pendingBuilds) ? result.pendingBuilds.map(String) : []
    if (pending.length > 0) {
      return { ok: false, pendingBuilds: pending, message: `${channel.pkg} 需要先批准执行构建脚本：${pending.join('、')}` }
    }
    return { ok: true, message: `已安装 ${channel.pkg}；热加载完成后它的模型会出现在模型列表里。` }
  }

  /**
   * codearts 失败后的处置：先分辨成因，再决定能否自救。
   *
   * @param {string} provider - 失败请求用的 provider。
   * @param {string} model - 失败请求用的模型。
   * @param {{code?: string, status?: number, message?: string}} failure - 宿主给出的失败事实。
   * @returns {Promise<'retry'|'signature-blocked'|'revived'|'unrecoverable'>}
   */
  async function handleCodeartsFailure(provider, model, failure) {
    // 只接管「池里挑不出号」这一类：正常的模型级失败（额度用完、TPM 超限、模型下线）
    // 仍然要落给下面的分组路由，否则 codearts 就再也不会切模型了。
    const poolEmpty = CODEARTS_POOL_EMPTY.test(String(failure?.message ?? ''))
    const state = await readCodeartsPoolState(failure)
    const disabled = state.slots.filter(s => s.state === 'disabled').length
    const cooling = state.slots.filter(s => s.state === 'cooling').length
    // capped = 账号没坏，只是并发打满了（每个账号 active 已达 max）。它和 disabled/cooling
    // 有本质区别：**重启账号池不会多出一个号，只会把正在跑的请求全部打断**。所以 capped
    // 绝不能进重建分支，必须落到分组路由——这正是「模型报错却没有正确路由」的成因：
    // 旧判定只数 disabled/cooling，capped 全都不计，于是走完 B 段的所有条件都不成立，
    // 掉进最后的 'unknown' → 'unrecoverable'，外层据此直接 return action，一次都不切模型。
    const capped = state.slots.filter(s => s.state === 'capped').length
    if (!poolEmpty && !state.blockedBySignature) return 'fallthrough'
    // 池里一个能用的号都没有，但全部只是并发打满：换模型，别重启。
    if (capped > 0 && disabled === 0 && cooling === 0) {
      lastCodeartsDiagnosis = {
        at: Date.now(), kind: 'capped', disabled, cooling, capped,
        hint: `${capped} 个账号并发已满（active 达到 max），不是账号故障；重启账号池只会打断在跑的请求，因此改为切换到分组里的其它模型。`,
      }
      ctx.logger.warn(`[model-failover] ${provider}/${model} 的 429 是并发打满（${capped} 个账号 capped），不重启账号池，改走分组路由`)
      return 'fallthrough'
    }

    // A0. 先看 Jet Hub 的闸门：它关着的时候 bili 一个候选 ref 都枚举不到，
    //     表现与「没有重签凭据」**一模一样**（同样是 403 signed_request_requires_resign），
    //     但成因和修法完全不同 —— 凭据其实新鲜且已镜像，要开的是供应商开关。
    //     这条分支必须先于 A，否则每次都会把用户引去查凭据（实测踩过）。
    if (state.blockedBySignature) {
      const gate = resignBridgeHandle !== null && typeof resignBridgeHandle.inspectGate === 'function'
        ? await resignBridgeHandle.inspectGate().catch(() => null)
        : null
      const healed = await healCodeartsGate(gate)
      if (healed === 'healed') {
        lastCodeartsDiagnosis = {
          at: Date.now(), kind: 'gate-healed', disabled, cooling, gate,
          hint: 'Jet Hub 里 codearts 供应商被关闭，导致 bili 的重签候选 ref 为 0（凭据本身是好的）；'
            + '已重新打开该供应商并重同步凭据镜像。',
        }
        ctx.logger.warn(`[model-failover] ${provider}/${model} 的 403 不是凭据问题：Jet Hub 的 codearts 闸门关着（候选 ref 0 个），已自愈并重试`)
        return 'retry'
      }
      if (healed === 'failed') {
        lastCodeartsDiagnosis = {
          at: Date.now(), kind: 'gate-heal-failed', disabled, cooling, gate,
          hint: 'Jet Hub 里 codearts 供应商被关闭（bili 的重签候选 ref 为 0），但本插件取不到 providers-hub 的账号池，无法自愈；'
            + '请在 Jet Hub 里手动打开 codearts 供应商。',
        }
        ctx.logger.error(`[model-failover] ${provider}/${model} 失败：Jet Hub 的 codearts 闸门关着且无法自愈（请手动打开该供应商）`)
        return 'signature-blocked'
      }
    }

    // A. 签名中间层拒绝：重启没有任何用，账号凭据和池都是被「拒转发」连带污染的
    if (state.blockedBySignature) {
      lastCodeartsDiagnosis = {
        at: Date.now(), kind: 'signature-blocked', disabled, cooling,
        hint: 'billion-context 未拿到 CodeArts 重签凭据，拒绝转发带 body 签名的请求（403 signed_request_requires_resign）。'
          + '需要给它一个可用凭据（DSH credentials 里的 codearts 账号，或 config resign.sdk-hmac-sha256.credentialRef / BILI_CODEARTS_REF），'
          + '或让这条链路免压缩（resign.sdk-hmac-sha256.passthrough=true / BILI_RESIGN_PASSTHROUGH=1）。重启插件无效。',
      }
      ctx.logger.error(`[model-failover] ${provider}/${model} 失败不是账号问题：billion-context（bili）拒绝转发 CodeArts 签名请求（缺重签凭据），${disabled} 个账号因此被标成 disabled。`)
      ctx.logger.error('[model-failover] 修法：在 ~/.config/billion-context/billion-context.json 加 providers.<codearts 路由>.resign["sdk-hmac-sha256"] = { credentialRef | passthrough:true }，或设 BILI_CODEARTS_REF / BILI_RESIGN_PASSTHROUGH=1，然后重启 bili。')
      return 'signature-blocked'
    }

    // B. 池里确实没有可用号，但没有签名证据：重启条目重建池，成功后同一步重试
    if (disabled > 0 || cooling > 0 || state.slots.length === 0) {
      const revived = await reviveCodeartsPool()
      lastCodeartsDiagnosis = {
        at: Date.now(), kind: revived ? 'revived' : 'revive-failed', disabled, cooling, capped,
        hint: revived ? '已重启 dsh-codearts 重建账号池。' : '重启 dsh-codearts 未成功，请手动重启宿主。',
      }
      if (revived) return 'retry'
      return 'unrecoverable'
    }

    // C. 走到这里说明池里既没有停用/冷却、也挑不出号——不再当成「不可恢复」直接放弃，
    //    而是交给分组路由。旧版返回 'unrecoverable' 会让外层 return action，一次都不换模型，
    //    用户看到的就是「选了路由，但模型报错没有正确路由」。
    lastCodeartsDiagnosis = {
      at: Date.now(), kind: 'fallthrough-unknown', disabled, cooling, capped,
      hint: '池状态里没有停用/冷却/并发满的记录，无法自愈；已交给分组路由切换模型。',
    }
    return 'fallthrough'
  }

  /* ==================== 压缩旁路守卫（billion-context） ==================== */
  //
  // bili 在 DSH 里是**唯一的压缩器**：它一旦生效，bili-compaction-gate 就把宿主的
  // compaction-basic 置为 disabled。而 bili 的原生通道只改写它认得的模型端点，
  // qoder/qodercn 的 WASM 加密端点不在名单里——两件事叠加，这些会话既没有 bili 压缩、
  // 也没有宿主自带压缩，历史只涨不降，bili 的压缩工具也不在请求里。
  // 本插件没有 qoder 的加密器，替 bili 解析密文做不到；能做的是别让这种会话悄悄跑、
  // 别让路由把用户往没有压缩的链路上推，并把修法说清楚。

  /** bili 是否正作为唯一压缩器生效（与 bili-compaction-gate 读同一个全局量） */
  function biliCompactionActive() {
    try { return globalThis[BILI_COMPACTION_VERDICT_KEY] === 'active' } catch { return false }
  }

  /**
   * 该 provider 此刻是否存在「压缩旁路」：配置声明它绕过压缩代理，且 bili 确实在压缩。
   *
   * 两者缺一都不算：bili 没生效时宿主自带 compaction 还在跑，这些 provider 照常有压缩；
   * 守卫关掉时也不拦。
   *
   * @param {string} provider - provider id。
   * @returns {{provider: string}|null} 命中时给出描述，否则 null。
   */
  function compressionGapOf(provider) {
    if (!compactionGuard) return null
    // 名单是裸 id，注册表 id 可能带插件前缀（ofm-qoder）；返回的也统一成裸 id，
    // 免得上层拿它再比一遍名单时又对不上。
    const id = bareProvider(provider)
    if (!uncompressedProviders.has(id)) return null
    if (!biliCompactionActive()) return null
    // shim 已经把这家的请求改成明文 OpenAI 送进 bili，压缩照常发生，不再算旁路。
    // 两家 shim 覆盖的渠道不同（qoder/qodercn 与 trae 系），必须合起来判。
    if (shimCovers(id)) return null
    return { provider: id }
  }

  /**
   * **端点族表**：wire 不在 bili 端点白名单里的渠道，以及把它们改道成 OpenAI 的 shim。
   *
   * 为什么需要一张表：bili 的白名单（`MODEL_API_SUFFIX`）只认 `/messages`、
   * `/chat/completions`、`/completions`、`/responses`、`/conversations` 与
   * `models/*:generateContent`。**Gemini 与 Responses 是原生可压的**，不该登记在这里；
   * 真正拿不到压缩的只有这几种 wire：
   *
   *  · trae 系 —— SOLO wire（`/api/agent/v3/llm_utils_chat`），靠 trae-compress-shim；
   *  · 豆包 —— 单数 `/chat/completion`，靠 doubao-compress-shim；
   *  · accio —— `/api/adk/llm/generateContent`，**目前没有 shim**，恒旁路。
   *
   * qoder 系不在这里：它是「加密正文」问题而不是端点问题，判据在 `compressionGapOf`。
   *
   * @type {ReadonlyArray<{providers: Set<string>, covered: (id: string) => boolean, reason: string, fix: string}>}
   */
  const PROTOCOL_GAP_FAMILIES = [
    {
      providers: TRAE_SHIM_PROVIDERS,
      covered: (id) => shimCovers(id),
      reason: 'trae 压缩 shim 未接管：TRAE 的端点（SOLO wire）不在 billion-context 的白名单里，'
        + '没有 shim 改道就没有压缩，上下文会无限膨胀直到上游报上下文超限',
      fix: '让 trae 压缩 shim 正常接管（检查 127.0.0.1:47011 端口是否被占、/status.traeShim.effective 是否为 true），或把会话切到别的 provider',
    },
    {
      providers: DOUBAO_SHIM_PROVIDERS,
      covered: (id) => shimCovers(id),
      reason: '豆包压缩 shim 未接管：豆包对话端点是单数 /chat/completion，不在 billion-context 的白名单里，'
        + '没有 shim 改道就没有压缩，超长提示会直撞上游参数校验（710020202）',
      fix: '打开 config.doubaoShim 并确认 /status.doubaoShim.effective 为 true，或把会话切到别的 provider',
    },
    {
      providers: new Set(['accio']),
      covered: () => false,
      reason: 'accio 的端点（/api/adk/llm/generateContent）不在 billion-context 的端点白名单里，'
        + '目前没有对应 shim，这条路由拿不到压缩',
      fix: '把会话切到能压的 provider（Gemini / Responses / OpenAI 系都原生可压），或接受无压缩并调小上下文',
    },
  ]

  /**
   * 这个 provider 的端点**注定**拿不到 bili 压缩，且没有 shim 兜底。
   *
   * 与 {@link compressionGapOf} 的区别：那一条判的是「配置上声明为旁路」，只对
   * `uncompressedProviders` 名单里的 provider 生效；这一条判的是**协议本身**——
   * 端点族表里的 wire 不在 bili 白名单里，只能靠对应 shim 改道成 OpenAI
   * `/chat/completions` 才吃得到压缩。
   *
   * 为什么要在 shim 没接管时把它降级：shim 没接管 = 请求原样直发 = **完全没有压缩**。
   * 而 bili 一旦生效就会关掉宿主的 compaction-basic，于是历史只涨不降——实测 TRAE 的
   * 输入 token 冲到 1,026,719（该模型窗口 200K，超 5 倍），上游随后持续报 `code=4026`
   * （上下文超限），整条链路不可用。
   *
   * 所以「压缩没了」必须**看得见**：要么 shim 接上（`shimCovers` 为真），要么把这条
   * 路由降为分组里的兜底候选，让它不至于把整轮对话拖死。
   *
   * @param {string} provider - provider id（任意写法）。
   * @returns {{provider: string, reason: string, fix: string}|null} 是旁路则返回诊断，否则 null。
   */
  function protocolCompressionGapOf(provider) {
    const id = bareProvider(provider)
    const family = PROTOCOL_GAP_FAMILIES.find((row) => row.providers.has(id))
    if (family === undefined) return null
    // 没开压缩代理时谈不上旁路：bili 不在，宿主自己的 compaction-basic 还在用。
    if (!biliCompactionActive()) return null
    // shim 接上了就不是旁路：请求已被改道成 OpenAI，压缩照常发生。
    if (family.covered(id)) return null
    return { provider: id, reason: family.reason, fix: family.fix }
  }

  /**
   * 这个 provider 此刻是否拿不到压缩（协议注定旁路 ∪ 配置声明旁路）。
   *
   * @param {string} provider - provider id（任意写法）。
   * @returns {{provider: string, reason: string}|null} 是旁路则返回诊断，否则 null。
   */
  function anyCompressionGapOf(provider) {
    return protocolCompressionGapOf(provider) ?? compressionGapOf(provider)
  }

  /**
   * 压缩 shim 此刻是否接管了该 provider（见 qoder-compress-shim.mjs：它换掉
   * QoderEncryptedInfer#prepareInfer，把加密请求改成明文 OpenAI 先过 bili）。
   *
   * 判据是 shim 的 `effective`（真的接管了运行时在用的加密器），不是 `installed`
   * （只是把补丁挂上了）。磁盘上 dsh-providers-hub 那份 qoder-wasm.js 在本部署里不被
   * 加载，给它打补丁不改变任何请求；只有 pack.js 暴露的那份才算数。按 installed 判
   * 会让守卫在「补丁挂上了但一个请求都没经过它」时宣布正常，2026-10-26 就是这样静默
   * 失效的。
   *
   * 除了 effective，还要看这条路由**本身**的压缩形态（见 qoder-route-kind.mjs）：
   *  · native-loopback（connect-qoder 的明文 loopback）：bili 原生压缩，无需 shim，
   *    直接算「已覆盖」——它根本不该在旁路名单里被降级；
   *  · shim-patched：shim 已接管；
   *  · encrypted / unknown：没压缩，按旁路处理。
   *
   * @param {string} provider - provider id。
   * @returns {boolean} 已接管则为 true。
   */
  function qoderShimCovers(provider) {
    if (!QODER_IDENTITY_PROVIDERS.has(bareProvider(provider))) return false
    let registry = null
    try { registry = ctx.get('llm')?.adapters ?? null } catch { registry = null }
    // shim 是否 effective（channel-pack 加密器那份的接管证明）。
    let shimEffective = false
    if (qoderShimHandle !== null) {
      try { shimEffective = qoderShimHandle.status()?.effective === true } catch { shimEffective = false }
    }
    const kind = qoderRouteKindOf(provider, registry, () => shimEffective)
    // 明文 loopback 天然有 bili 压缩；其余形态只有真接管了才算覆盖。注册表里查不到
    // （unknown）时退回旧判据（effective），避免 shim 尚未起来时把所有 qoder 都误报成旁路。
    if (kind.kind === 'native-loopback') return true
    if (kind.kind === 'shim-patched') return true
    if (kind.kind === 'encrypted') return false
    return shimEffective
  }

  /**
   * trae 压缩 shim 此刻是否接管了该 provider（见 trae-compress-shim.mjs 顶部）。
   *
   * 与 qoder 的判据同形，但目标清单不同：trae 的接管清单是**注册表 id**
   *（ct-trae / ofm-trae 各一条），而名单是裸名，所以按裸名比 —— 前缀只影响
   * 「注册表里叫什么」，不影响「这是不是 trae 系」。
   *
   * @param {string} provider - provider id。
   * @returns {boolean} 已接管则为 true。
   */
  function traeShimCovers(provider) {
    if (!TRAE_SHIM_PROVIDERS.has(bareProvider(provider))) return false
    if (traeShimHandle === null) return false
    try {
      const st = traeShimHandle.status()
      if (st === null || st.effective !== true) return false
      // effective 是全量判据（至少接管了一条）；这里再要求本 provider 的任一条路由
      // 在 targets 里，否则「trae-global 没接管、trae 接管了」会被误判成全覆盖。
      const targets = Array.isArray(st.targets) ? st.targets : []
      const bare = bareProvider(provider)
      return targets.some(id => bareProvider(id) === bare)
    } catch {
      return false
    }
  }

  /**
   * 豆包压缩 shim 此刻是否接管了该 provider（见 doubao-compress-shim.mjs 顶部）。
   *
   * 与 trae 同形：effective 只是「至少接管了一条」，还得本 provider 的路由在 targets
   * 里才算覆盖 —— 豆包在注册表里有 caa-doubao 这类带前缀的 id，按裸名比。
   *
   * @param {string} provider - provider id。
   * @returns {boolean} 已接管则为 true。
   */
  function doubaoShimCovers(provider) {
    if (!DOUBAO_SHIM_PROVIDERS.has(bareProvider(provider))) return false
    if (doubaoShimHandle === null) return false
    try {
      const st = doubaoShimHandle.status()
      if (st === null || st.effective !== true) return false
      const targets = Array.isArray(st.targets) ? st.targets : []
      const bare = bareProvider(provider)
      return targets.some(id => bareProvider(id) === bare)
    } catch {
      return false
    }
  }

  /**
   * 任意压缩 shim 是否已把这家的请求改道成「明文先过 bili」。
   *
   * 三家 shim 的覆盖范围互不相交（qoder/qodercn、trae 系、豆包），合起来才对：
   * 只查 qoder shim 会让 trae 在 uncompressedProviders 里时永远被判成旁路，
   * 于是被降级到兜底候选 —— 而它其实一直有压缩。
   *
   * @param {string} provider - provider id。
   * @returns {boolean} 任一 shim 已接管则为 true。
   */
  function shimCovers(provider) {
    return qoderShimCovers(provider) || traeShimCovers(provider) || doubaoShimCovers(provider)
  }

  /** 最近一次压缩旁路的失败结论，随 /status 回传 */
  let lastCompressionDiagnosis = null

  /**
   * 压缩旁路失败留痕：只诊断，不改切换路径。
   *
   * 只留痕、不改路径：换到哪个模型仍由分组路由决定，而路由本身已经优先避开这类
   * provider（见 pickCandidate）；日志按 provider 只报第一次，避免每轮失败都刷屏。
   *
   * @param {string} provider - 失败请求用的 provider。
   * @param {string|null} model - 失败请求用的模型。
   * @param {{code?: string, message?: string}} failure - 宿主给出的失败事实。
   * @returns {object|null} 写入 /status 的诊断条目；未命中旁路时为 null。
   */
  function noteCompressionGap(provider, model, failure) {
    const gap = anyCompressionGapOf(provider)
    if (!gap) return null
    // 协议注定的旁路（TRAE）要与配置声明的旁路（qoder 的加密端点）分开说：
    // 前者的修法是「让 shim 接上」，后者是「换个 provider 或接受无压缩」。
    const protocolGap = gap.reason !== undefined
    if (!uncompressedWarned.has(gap.provider)) {
      uncompressedWarned.add(gap.provider)
      if (protocolGap) {
        ctx.logger.warn(`[model-failover] ${gap.provider} 的压缩 shim 未接管：${gap.reason}。已把 ${gap.provider} 降为分组里的兜底候选。`)
        ctx.logger.error(`[model-failover] ${gap.provider} 的请求又一次失败，而它的会话没有上下文压缩（上下文会一路涨到上游报上下文超限）。`)
        ctx.logger.error(`[model-failover] 修法：${gap.fix ?? '让对应压缩 shim 正常接管'}。`)
      } else {
        ctx.logger.warn(`[model-failover] ${gap.provider} 的模型端点不在 billion-context 的端点白名单里（WASM 加密端点），它的会话没有上下文压缩：已把 ${gap.provider} 降为分组里的兜底候选。`)
        ctx.logger.error(`[model-failover] ${gap.provider} 的请求又一次失败，而它的会话没有上下文压缩（bili 认不出它的加密端点）。`)
        ctx.logger.error('[model-failover] 修法：把会话切到压缩代理看得见的模型，或设 config.compactionGuard=false 接受无压缩；bili 解析不了该 provider 的密文正文，所以它拿不到 bili 压缩。')
      }
    }
    lastCompressionDiagnosis = {
      at: Date.now(),
      provider: gap.provider,
      model: model ?? null,
      code: failure?.code ? String(failure.code) : null,
      hint: protocolGap
        ? gap.reason + '。修法：① 看 /status.traeShim.effective 与 /status.traeShim.port（端口被占时 shim 会换端口并自动重试）；'
          + '② 把会话切到别的 provider；③ 设 config.compactionGuard=false 接受无压缩。'
        : `billion-context（bili）现在是唯一的压缩器，但它的端点白名单里没有 ${gap.provider} 的 WASM 加密端点（/algo/api/v2/...），请求被原样直发、不压缩。`
          + '修法（三选一）：① 把会话切到压缩代理看得见的模型（走 /chat/completions 或 /v1/messages 的 provider）；'
          + `② 继续用 ${gap.provider} 但接受没有压缩：config.compactionGuard=false；`
          + '③ 需要压缩时让该链路走 bili 的证书 MITM 车道（bili qoder），并确认它的协议被支持。',
    }
    return lastCompressionDiagnosis
  }

  /**
   * 只读诊断：压缩旁路守卫此刻的现场（`/status` 的 `compressionGuard`）。
   *
   * @returns {object} 守卫开关、bili 状态、被降级的模型与正跑在无压缩链路上的会话。
   */
  function describeCompressionGuard() {
    const downgradedModels = []
    for (const g of groups) {
      if (!g.enabled) continue
      for (const m of g.models) {
        const gap = anyCompressionGapOf(m.provider)
        if (!gap) continue
        downgradedModels.push({ groupId: g.id, provider: m.provider, model: m.model, reason: gap.reason ?? null })
      }
    }
    const degradedSessions = []
    for (const [sessionId, m] of overrides.entries()) {
      // 名单按裸名配（用户写的是渠道名）：这里统一裸化一次与它同形。
      // 展示给界面的 provider 保留前缀，两条同名路由才不会在诊断里混成一条。
      if (!anyCompressionGapOf(bareProvider(m.provider))) continue
      degradedSessions.push({ sessionId, provider: m.provider, model: m.model })
    }
    // 三家 shim 的覆盖名单合起来看：互不相交，各自一条产线。
    // qoder 用完整的家族集合（含 connect-qoder 的 qoder-global）：它虽然不需要 shim，
    // 但同样出现在 uncompressedProviders 里时要能被正确标注为「已覆盖（原生 loopback）」。
    const shimProviders = [...new Set([...QODER_IDENTITY_PROVIDERS, ...TRAE_SHIM_PROVIDERS, ...DOUBAO_SHIM_PROVIDERS])]
    // qoder 各路由此刻的压缩形态：native-loopback / shim-patched / encrypted / unknown。
    // 只看 shimCovered 分不清「靠 shim」和「靠 bili 原生」，这一项直接给结论。
    let registry = null
    try { registry = ctx.get('llm')?.adapters ?? null } catch { registry = null }
    let shimEffectiveNow = false
    if (qoderShimHandle !== null) {
      try { shimEffectiveNow = qoderShimHandle.status()?.effective === true } catch { shimEffectiveNow = false }
    }
    const qoderRoutes = []
    const seenQoder = new Set()
    try {
      const llm = ctx.get('llm')
      const ids = typeof llm?.listProviders === 'function' ? (llm.listProviders() ?? []).map(p => String(p?.id ?? '')) : []
      for (const id of ids) {
        if (!QODER_FAMILY.has(bareProvider(id)) || seenQoder.has(id)) continue
        seenQoder.add(id)
        const kind = qoderRouteKindOf(id, registry, () => shimEffectiveNow)
        qoderRoutes.push({ id, kind: kind.kind, baseUrl: kind.baseUrl })
      }
    } catch { /* listProviders 不可用时不报这条诊断 */ }
    return {
      enabled: compactionGuard,
      biliActive: biliCompactionActive(),
      uncompressedProviders: [...uncompressedProviders],
      // 已被压缩 shim 改道、因此不算旁路的 provider（此时路由不会再降级它们）
      shimCovered: shimProviders.filter((id) => uncompressedProviders.has(id) && shimCovers(id)),
      // shim 挂上了补丁但还没接管运行时（多半是注入口写进文件后宿主没重启）
      shimPending: shimProviders.filter((id) => uncompressedProviders.has(id) && !shimCovers(id)),
      // qoder 家族各路由的压缩形态（connect-qoder 应显示 native-loopback）
      qoderRoutes,
      downgradedModels: downgradedModels.slice(0, 50),
      degradedSessions,
      lastDiagnosis: lastCompressionDiagnosis,
      // **协议注定旁路**的 provider：端点 wire 不在 bili 白名单里，只有 shim 改道才有
      // 压缩。shim 没接管时它已经被降为兜底候选（见 pickCandidate 的 gap 桶），
      // 这一项让界面能说清「为什么它被降级」以及「压缩什么时候会回来」。
      // 按端点族表生成（trae / 豆包 / accio），不再只盯着 TRAE。
      protocolGaps: PROTOCOL_GAP_FAMILIES
        .flatMap((family) => [...family.providers])
        .filter((id) => protocolCompressionGapOf(id) !== null)
        .map((id) => {
          const gap = protocolCompressionGapOf(id)
          return { provider: id, reason: gap.reason, fix: gap.fix }
        }),
    }
  }

  /**
   * 从「最近一个将于 <时刻> 解禁」这类报文里取出解禁时刻。
   *
   * 渠道插件的账号池在全部账号都被限流时会抛一句带绝对时刻的说明（本地化文案，
   * 时刻形如 `2026/12/1 16:31:27`），可错误码是 QUOTA_EXCEEDED。这个时刻是上游给出的
   * **唯一**恢复依据，比任何默认退避都准，所以单独解析出来当到期时间。
   *
   * 只认这一句：其余含日期的报文（额度账期、公告）与「什么时候能再用」无关，
   * 误认会把模型退避到一个毫无根据的时刻。
   *
   * @param {string} message - 失败报文。
   * @returns {number|null} 解禁时刻（毫秒时间戳）；报文里没有则为 null。
   */
  function unlockTimeOf(message) {
    const m = /将于\s*(\d{4}[/-]\d{1,2}[/-]\d{1,2}[ T]\d{1,2}:\d{2}:\d{2})\s*解禁/.exec(String(message ?? ''))
      ?? /将于\s*(\d{4}[/-]\d{1,2}[/-]\d{1,2}\s+\d{1,2}:\d{2})\s*解禁/.exec(String(message ?? ''))
    if (m === null) return null
    // 「2026/12/1 16:31:27」是**北京时间**（渠道插件的界面文案都按东八区），但没带时区；
    // Date.parse 会按机器本地时区解释，换一台机器就差 8 小时。这里显式按 +08:00 拼。
    const parts = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(m[1].replace(/\s+/g, ' ').trim())
    if (parts === null) return null
    const [, y, mo, d, h, mi, s] = parts
    const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${mi}:${s ?? '00'}+08:00`
    const at = Date.parse(iso)
    return Number.isFinite(at) ? at : null
  }

  /** 限流类失败：状态码 429，或机器码里带 RATE/LIMIT/THROTTLE 字样 */
  function isRateLimitLike(failure) {
    if (!failure) return false
    if (failure.status === 429) return true
    const code = String(failure.code || '')
    return /RATE|LIMIT|THROTTLE/i.test(code)
  }

  /* ============ 失败处理诊断：记录最近若干条判定结果，供 /status 查看 ============ */
  // 排障用：某次失败到底走没走到本插件、为什么没切换，只看日志容易漏，这里留一份
  // 环形记录（最多 20 条）。outcome 取值：inner-retry / no-request-header /
  // provider-or-model-unknown / account-handoff / front-outer / no-target / switched / error:<msg>
  const failureLog = []
  function noteFailure(agent, provider, failure, outcome, extra) {
    try {
      failureLog.push({
        at: Date.now(),
        sessionId: agent?.session ? String(agent.session.id) : null,
        provider: provider ?? null,
        model: extra?.model ?? null,
        code: failure?.code ?? null,
        outcome,
        detail: extra?.detail ?? failureTextOf(failure)?.slice(0, 160) ?? null,
        // 该 provider 的请求不经过压缩代理（无上下文压缩），排障时一眼可见
        ...(extra?.uncompressed === true ? { uncompressed: true } : {}),
      })
      if (failureLog.length > 20) failureLog.shift()
    } catch { /* 诊断记录绝不影响主流程 */ }
  }

  /* ============ 失败后的共同处置：标记失败 → 换下一个模型 → 排队续跑 ============ */
  //
  // 两个入口共用这一段，语义必须一致：请求失败事件（旧宿主 agent/request-error；
  // 新宿主 agent/request-finish 的 error/aborted 分支——流已经开起来、随后以
  // error/aborted 结束）与 agent/error（请求还没起来就抛出，见文件后面的监听器）。
  // 一次失败被两条入口各处置一次，会话就会连跳两个模型。
  //
  // 调用方负责先解析出 provider/model，并处理「与本次请求有关」的分支：
  // codearts 账号池自愈、Our Free Model 的换账号重试。
  //
  // @param {any} agent - 失败的 Agent。
  // @param {string} provider - 这次失败实际用的 provider。
  // @param {string} model - 这次失败实际用的 model。
  // @param {any} failure - 结构化失败（{code, message}）。
  // @param {number|undefined} turn - 本轮序号；写进 errorTurns 供 turn-stopping 判别。
  // @param {object|null} compressionGap - noteCompressionGap 的结果，只用于诊断标注。
  // @param {{id: string, revision: number}|null} [goalRef] - 调用方在进入本函数前抓下的 goal ref；
  //   省略时在本函数内读。agent/error 那条入口必须在 await 之前抓（见下面的监听器）。
  // @returns {Promise<string>} 处置结果：switched / capacity-switched / rejected-switched / degenerate-switched / switch-failed / no-target / all-capacity。
  async function routeAfterModelFailure(agent, provider, model, failure, turn, compressionGap, goalRef = null) {
    const id = String(agent.session.id)
    // 并发/容量类失败：模型没坏，只是这一刻排不上。处置方式与「真失败」完全不同——
    // 绝不 markFailed（那会让它一整天不参与路由），只记一个短冷却，然后临时换到
    // 组内其它模型，原模型空闲后由 rerouteForNewTurn 切回来。
    //
    // 这条分支就是用户报的「触发到模型并发时，临时切换到路由中其他模型」。
    const capacityFailure = isCapacityFailure(failure)
    if (capacityFailure) {
      markCapacity(provider, model, failure?.message ?? CAPACITY_TIMEOUT_CODE)
      ctx.logger.warn(`[model-failover] ${provider}/${model} 并发已满（${failure?.code ?? 'unknown'}），临时冷却 ${Math.round(capacityCooldownMs / 1000)}s 并切换到组内其它模型`)
    }
    // 请求本身被拒（输入超过上下文上限、参数不合法、模态不支持…）：
    // 换账号没用、原地重试也没用，唯一有效的是换模型。
    const requestRejected = isRequestRejectedFailure(failure)
    if (requestRejected) {
      ctx.logger.warn(`[model-failover] ${provider}/${model} 的失败是请求被拒（${failure?.code ?? 'unknown'}），换号无意义，直接换模型`)
    }
    // bili 的 egress 账本不变量故障：模型、账号、上游都没坏，坏的是本机账本与这一轮报文的
    // 对应关系。处置只有**换模型**——不写当日失败、也不记临时失败，否则一个完全健康的
    // 模型会被标成错误模型。
    const egressInvariant = isEgressInvariantFailure(failure)
    if (egressInvariant) {
      ctx.logger.warn(`[model-failover] ${provider}/${model} 被 bili 以 egress_invariant_fault 拒绝（账本行在本轮视图里消失）：不标失败、不换号，只换模型续跑`)
    }
    // 本机链路故障（压缩旁路没起来 / 连接被拒 / socket 断了）：模型与账号池都好，
    // 坏的是本机到账号池之间的那一段路。这类失败**绝不能**写成当日失败——那会把
    // 一个完全健康的模型停用到下一个日界（实测误伤过 5 个模型 92 次）。
    // 处置：换模型续跑 + 一段短冷却，链路恢复后自动回到候选。
    const infraFailure = !requestRejected && isLocalInfraFailure(failure)
    if (infraFailure) {
      markTemporaryFailure(provider, model, {
        until: Date.now() + INFRA_FAILURE_COOLDOWN_MS,
        reason: failureTextOf(failure) ?? String(failure?.code ?? ''),
      }, failure?.code ?? 'LOCAL_INFRA')
      ctx.logger.warn(`[model-failover] ${provider}/${model} 本机链路故障（${failure?.code ?? 'unknown'}），${Math.round(INFRA_FAILURE_COOLDOWN_MS / 1000)}s 后自动恢复（不写当日失败，模型本身没问题），换到组内其它模型续跑`)
    }
    // 请求被拒不写当日失败：这个模型换个请求还能用，停用一整天是错的。
    // 但它必须参与「别的模型为何被跳过」的判断，所以只记 errorTurns 并继续切模型。
    //
    // 限流/节流这类**定时恢复**的失败同样不能写成当日失败：上游自己会在一段时间后
    // 放行（报文里常带 `holding outbound sends until <ISO>`，或宿主解析出的
    // `providerRetryAfterMs`）。写进当日失败等于凭一条 591 秒的限流把模型停用到下一个
    // 日界。改为「临时失败」：带到期时刻，到期自动回到候选（temporaryFailureOf 到期
    // 即删），期间不参与路由挑选，本轮则换到组内其它模型续跑。
    const throttleHold = rateLimitHoldOf(failure)
    if (throttleHold !== null) {
      markTemporaryFailure(provider, model, throttleHold, failure?.code ?? null)
      const waitSeconds = Math.max(1, Math.round((throttleHold.until - Date.now()) / 1000))
      ctx.logger.warn(`[model-failover] ${provider}/${model} 限流/节流临时失败 ${waitSeconds}s 后自动恢复（不写当日失败），换到组内其它模型续跑`)
    }
    // 退化类失败（思考陷入病态重复 / 这一轮被输出上限截断）：模型本身没坏，只是
    // 这条路走不通。处置是**换模型**，且与「真失败」分开记账：记一个带到期时刻的
    // 临时失败，到期自动回到候选；**不写当日失败**——换个提示词或换一轮它还能用，
    // 停用到下一个日界太重。ofmDegenerateCooldownMs 为 0 时只换走、不冷却。
    // 到这里说明内层已经没有重试意向了（llm-error-retry 的 reasoningLoop 注入用完、
    // 或规则预算耗尽），所以冷却与换模型的时机是对的。
    const degenerateFailure = isDegenerateFailure(failure)
    if (degenerateFailure) {
      if (ofmDegenerateCooldownMs > 0) {
        markTemporaryFailure(provider, model, {
          until: Date.now() + ofmDegenerateCooldownMs,
          reason: failureTextOf(failure) ?? String(failure?.code ?? ''),
        }, failure?.code ?? TURN_END_MAX_TOKENS_CODE)
        const waitSeconds = Math.max(1, Math.round(ofmDegenerateCooldownMs / 1000))
        ctx.logger.warn(`[model-failover] ${provider}/${model} 陷入重复/被截断（${failure?.code ?? 'unknown'}），临时冷却 ${waitSeconds}s 后自动恢复（不写当日失败），换到组内其它模型续跑`)
      } else {
        ctx.logger.warn(`[model-failover] ${provider}/${model} 陷入重复/被截断（${failure?.code ?? 'unknown'}），不写当日失败，换到组内其它模型续跑`)
      }
    }
    // 被打断（不是用户按停止）：别家插件在自己的 hook 里 cancel、账户被登出后宿主自己
    // cancel，都会让这一轮以 aborted 收尾。这不是模型坏掉，但这一轮确实没跑完——
    // 与退化类同一套处置：换模型续跑，只打一段临时冷却，不写当日失败。
    const interruptedFailure = !degenerateFailure && isAbortFailure(failure)
    if (interruptedFailure) {
      if (ofmDegenerateCooldownMs > 0) {
        markTemporaryFailure(provider, model, {
          until: Date.now() + ofmDegenerateCooldownMs,
          reason: failureTextOf(failure) ?? String(failure?.code ?? 'ABORTED'),
        }, failure?.code ?? 'ABORTED')
        const waitSeconds = Math.max(1, Math.round(ofmDegenerateCooldownMs / 1000))
        ctx.logger.warn(`[model-failover] ${provider}/${model} 本轮被打断（${failure?.code ?? 'unknown'}），临时冷却 ${waitSeconds}s 后自动恢复（不写当日失败），换到组内其它模型续跑`)
      } else {
        ctx.logger.warn(`[model-failover] ${provider}/${model} 本轮被打断（${failure?.code ?? 'unknown'}），不写当日失败，换到组内其它模型续跑`)
      }
    }
    if (!capacityFailure && !requestRejected && !infraFailure && throttleHold === null && !degenerateFailure && !interruptedFailure && !egressInvariant) {
      markFailed(provider, model, failure)
      ctx.logger.warn(`[model-failover] ${provider}/${model} 彻底失败（${failure?.code ?? 'unknown'}），已标记为当日失败`)
    }
    // 本轮的终局失败由这里处置完毕：agent/error 入口靠它认出同一次失败，不再重复路由。
    if (turn !== undefined) errorTurns.set(id, turn)
    // 这一轮里已经因为「请求被拒」被淘汰的模型：请求被拒不写当日失败（模型本身没坏），
    // 所以下一条续跑必须靠这份名单把它排除掉，否则同一个超限模型会被反复选中，
    // 每次都要白烧一次上游请求。切到新模型后清空，下一轮重新开始。
    if (requestRejected) {
      const tried = rejectedBySession.get(id) ?? new Set()
      tried.add(failKey(provider, model))
      rejectedBySession.set(id, tried)
    }
    const rejectedNow = rejectedBySession.get(id)

    // 绑定：先看自己，子代理沿 parentSession 继承父会话的分组
    const inherited = effectiveBinding(agent.session)
    const binding = inherited?.binding
    const group = binding ? groups.find(g => g.id === binding.groupId && g.enabled) : undefined
    // 只在**现在占得到槽位**的候选里换：换到一个此刻排不上的模型只会让这一轮再报一次
    // 并发满、再被路由一次（正是「并发满了还路由一次、报错再换」）。整组都排不上时
    // scan.busy 留着那个「只是暂时满」的候选，由下面等它的槽位。
    const scan = pickNextScan(group, { provider, model }, rejectedNow, id)
    let target = scan.free
    if (!target) {
      if (!scan.busy) {
        const why = binding
          ? (group ? '分组内无其它可路由模型（全部当日失败/不在时段/已过期/本轮已因请求被拒跳过/退化类冷却中）' : '绑定的分组已停用或不存在')
          : '该会话未绑定分组，且该模型不在任何启用分组内'
        ctx.logger.info(`[model-failover] ${provider}/${model} 失败后不切换：${why}`)
        noteFailure(agent, provider, failure, 'no-target', { model, detail: why, uncompressed: compressionGap !== null })
        return 'no-target'
      }
      // 组内此刻一个空槽都没有：换过去也是同一个满池，只会在两个模型之间来回抖。
      // 此时没有可换的目标，唯一能推进的动作是**等槽位释放**——等到就照常切过去续跑，
      // 等不到（超过 concurrencyQueueTimeoutMs）才把这一轮判失败。
      //
      // 这不等同于「排队」：模型自己满时闸门是立刻失败的（见 acquireSlot），只有
      // 「整组都满」这一条路才会等，因为那一刻除了等没有别的选择。
      target = scan.busy
      // 键必须与闸门同一口径（注册表 id 记账、分组条目可能是裸名），否则等的是一个
      // 永远为 0 的桶：立刻「等到」空位，然后切到一个仍然满着的模型上。
      const key = routeKeyOf(inflightByModel, target.provider, target.model)
      const limit = concurrencyLimitOf(target.provider, target.model)
      const budget = concurrencyQueueTimeoutMs > 0 ? `${Math.round(concurrencyQueueTimeoutMs / 1000)}s` : '不限'
      ctx.logger.warn(`[model-failover] ${provider}/${model} 失败，组内没有空闲槽位，等 ${target.provider}/${target.model} 释放（最多 ${budget}）`)
      const freed = await awaitSlotFree(key, limit, concurrencyQueueTimeoutMs, id)
      if (disposed || !freed) {
        const why = freed ? '插件已卸载，放弃这次切换' : `组内模型全部并发已满，等 ${budget} 仍没有槽位`
        ctx.logger.warn(`[model-failover] ${provider}/${model} ${why}`)
        noteFailure(agent, provider, failure, 'all-capacity', { model, detail: why })
        return 'all-capacity'
      }
      // 刚等到空位说明这个模型已经不满了，它当时记下的冷却对现在已过时；留着会让
      // 下一轮 rerouteForNewTurn 立刻又把它换走，等于白等。按 providerEquals 清，
      // 裸名与注册表 id 两种写法都要清掉。
      clearKeysOf(capacityCooldowns, target.provider, target.model)
    }
    if (inherited?.inherited) {
      ctx.logger.info(`[model-failover] 子代理 ${id} 按继承的分组 ${binding.groupId}（来自 ${inherited.viaSessionId}）切换`)
    }

    const ok = await applyActiveModel(agent, target, {
      kind: capacityFailure ? 'capacity'
        : requestRejected ? 'rejected'
          : degenerateFailure ? 'degenerate'
            : interruptedFailure ? 'interrupted'
              : 'failure',
      reason: {
        code: failure?.code ?? null,
        message: String(failure?.message ?? ''),
      },
      turn: Number.isInteger(turn) ? turn : null,
    })
    // 并发切换要记住「原来用的是什么」，rerouteForNewTurn 才能在执行期过后切回去。
    if (ok && capacityFailure) capacitySwitches.set(id, { provider, model, at: Date.now() })
    // 切成功就清空本轮的被拒名单：已经离开那个模型了，下一轮从干净的候选集开始。
    // 不清会让名单无限增长，也会在用户换分组/换模型后挡住本来可用的模型。
    if (ok) rejectedBySession.delete(id)
    const outcome = ok
      ? (capacityFailure ? 'capacity-switched' : requestRejected ? 'rejected-switched' : degenerateFailure ? 'degenerate-switched' : interruptedFailure ? 'interrupted-switched' : 'switched')
      : 'switch-failed'
    noteFailure(agent, provider, failure, outcome, {
      model, detail: `→ ${target.provider}/${target.model}${ok ? '' : '（切换失败）'}`,
      uncompressed: compressionGap !== null,
    })
    if (!ok) return 'switch-failed'
    // 已经 select 了新模型，但本步 selection 已冻结：等本轮收尾后排队续跑。
    // goalRef 有值时优先用它：调用方是在 await 之前抓的，那才是切换前的真实状态；
    // agent/error 那条入口与 goal-round-driver 在同一个 emit 里，晚读会读到已 disarm 的 goal。
    queueContinuation(agent, provider, model, target, goalRef ?? goalRevivalOf(agent), interruptedFailure ? 'interrupted' : 'failed')
    return outcome
  }

  /**
   * 把 `agent/error` 携带的错误收敛成 {code, message}；不是 LLM 层失败时返回 null。
   *
   * 只认 LLM 层的错误：工具执行失败、宿主自身的配置错误（no provider/model）不是
   * 模型链路问题，把它们标成「模型当日失败」是错的。取消（ABORTED）也不换——
   * 那是用户按了停止。
   *
   * @param {unknown} error - agent/error 的 payload.error（原样）。
   * @returns {{code: string, message: string}|null} 结构化失败；不该路由时为 null。
   */
  function llmFailureOf(error) {
    const message = typeof error?.message === 'string' ? error.message : ''
    const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : null
    const raw = error?.failure
    // 携带结构化 failure 的错误也是模型链路失败：适配器常在 LlmError 外面再包一层
    // （例如 AggregateError 里挂着原始 LlmError），只认 name 会把它们整类漏掉，
    // 用户看到的就是「模型报错但一次都没路由」。
    const carried = raw !== null && typeof raw === 'object' && typeof raw.code === 'string' ? raw : null
    // name 是 LlmError 自己设的；兜底再认一次 pi-ai 的原话，防止错误被包装过一层
    const isLlmError = error?.name === 'LlmError' && code !== null
    if (!isLlmError && carried === null && !/has no configured model/i.test(message)) return null
    if (code === 'ABORTED' || carried?.code === 'ABORTED') return null
    if (carried !== null) {
      return { code: carried.code, message: typeof carried.message === 'string' ? carried.message : message }
    }
    return { code: code ?? 'UNKNOWN', message }
  }

  /* ============ 所有重试耗尽后：标记失败 + 切换 + 同一轮续跑 ============ */
  //
  // 组合语义（prepend 到最外层 + 先 await next()）：
  // 1) 先让内层策略表态——内置 llm-retry 与 llm-error-retry 想重试就返回
  //    {kind:'retry'}，我们原样透传，绝不抢它们的重试机会；
  // 2) 轮到自己时才说明“所有重试已耗尽”：标记失败、按分组 select 下一个模型、
  //    排队一条续跑消息让下一轮用它继续。
  // prepend 的原因：llm-error-retry 命中规则且预算耗尽时会直接 return undefined
  // 而不调 next()（短路整条链），只有成为最外层才能兜住那种情况。
  //
  // 为什么不再返回 {kind:'retry'}：retry 仍在**同一步**重跑，而这一步的 selection
  // 在 pre-step 就冻结了（agent/request 已废弃，改它直接抛错）。所以必须让本轮
  // 收尾、由下一轮重新 pre-step 才能读到新 select 的模型。followup 排队一条
  // next-turn 消息正是这个作用，且它是 durable 的（agent/inbox/spliced）。
  /* ---- 分组前端接管：外层失败只收口，不记账、不换模型 ---- */
  //
  // 前端内部（lan-gateway 的候选循环）已经按**真实候选**记过账、换过模型了。外层这一层再走
  // routeAfterModelFailure 有两个坏处：
  //  · 记账身份是杂交的：provider 取事件里的 mfm-group-front，model 取 overrides 里的真实
  //    模型（见下面 agent/request-error 里 rawProvider / model 的取法），落进失败表的是
  //    `mfm-group-front/<真实模型>`——不对应任何真实路由，失败页里却每个模型都有一条。
  //  · 换模型是假的：组里没有 mfm-group-front 这个 provider，pickNextScan 一个都排除不掉，
  //    挑到真实候选后只改了 overrides，实际请求仍发给前端、由前端自己挑。
  // 所以外层只做两件事：结束这一轮；按连续失败次数决定要不要排队续跑（下一轮仍走前端，
  // 前端会跳过已经记过账的候选）。超过上限就不再续跑，避免前端一直坏时无限空转。
  /** sessionId -> 连续的外层失败次数（一轮正常收尾即归零，见 agent/turn-stopping） */
  const frontOuterFailures = new Map()
  /** 连续外层失败最多自动续跑几次；超过就不再排队，等用户重发。 */
  const FRONT_OUTER_MAX_CONTINUATIONS = 2

  /**
   * 这次失败是不是「分组前端接管」的那一层（外层）。
   *
   * 判据是**此刻的 selection** 指向 mfm-group-front，而不是失败事件里的 provider：
   * 事件可能不带 provider（agent/error 那条入口就只带 agent），带的时候也可能是
   * overrides 里的真实 provider——两种写法都要认成外层。
   *
   * @param {any} agent - 失败的 Agent。
   * @param {unknown} provider - 失败事件给出的 provider（可能为空）。
   * @returns {boolean} 是外层失败则为 true。
   */
  function isFrontTakeoverFailure(agent, provider) {
    if (!groupFrontRouteEffective()) return false
    if (!groupFrontEffective().enabled || groupFrontAdapter === null) return false
    if (canonicalProvider(String(provider ?? '')) === GROUP_FRONT_PROVIDER_ID) return true
    try {
      const live = agent?.model?.current?.()
      if (live?.provider && canonicalProvider(String(live.provider)) === GROUP_FRONT_PROVIDER_ID) return true
    } catch { /* 读不到实时 selection 时只按事件里的 provider 判 */ }
    return false
  }

  /**
   * 收口一次分组前端的外层失败：不记账、不换模型，只决定要不要排队续跑。
   *
   * @param {any} agent - 失败的 Agent。
   * @param {string} id - 会话 id。
   * @param {any} failure - 结构化失败。
   * @param {number|undefined} turn - 本轮序号；记进 errorTurns 免得另一条入口重复处置。
   * @param {{id: string, revision: number}|null} [goalRef] - 调用方在 await 之前抓下的 goal ref。
   * @returns {boolean} 是否排了续跑。
   */
  function handleFrontOuterFailure(agent, id, failure, turn, goalRef) {
    const n = (frontOuterFailures.get(id) ?? 0) + 1
    frontOuterFailures.set(id, n)
    if (turn !== undefined) errorTurns.set(id, turn)
    // 续跑消息里的 from/to：外层请求打的就是「前端 + 分组路由别名」，不是某个真实模型。
    let routeModel = ''
    try {
      const live = agent?.model?.current?.()
      if (live?.provider && canonicalProvider(String(live.provider)) === GROUP_FRONT_PROVIDER_ID) {
        routeModel = String(live.model ?? '')
      }
    } catch { /* 读不到就退回分组别名 */ }
    if (routeModel === '') {
      const binding = effectiveBinding(agent.session)?.binding
      const group = binding ? groups.find(g => g.id === binding.groupId) : undefined
      routeModel = group ? lanAliasOf(group) : ''
    }
    const target = { provider: GROUP_FRONT_PROVIDER_ID, model: routeModel }
    noteFailure(agent, GROUP_FRONT_PROVIDER_ID, failure, 'front-outer', {
      model: routeModel,
      detail: `外层失败第 ${n} 次：记账与换候选已由前端内部按真实候选完成，外层不记不换`,
    })
    if (n > FRONT_OUTER_MAX_CONTINUATIONS) {
      ctx.logger.warn(`[model-failover] 分组前端外层连续失败 ${n} 次（${failure?.code ?? 'unknown'}），不再自动续跑，等用户重发`)
      return false
    }
    ctx.logger.warn(`[model-failover] 分组前端外层失败（${failure?.code ?? 'unknown'}）：不记账、不换模型，本轮收尾后仍走前端续跑（第 ${n} 次）`)
    queueContinuation(agent, GROUP_FRONT_PROVIDER_ID, routeModel, target, goalRef ?? goalRevivalOf(agent), 'failed')
    return true
  }

  /**
   * 请求失败处置核心（与宿主版本无关）。
   *
   * 旧宿主（DSH < 0.4.0-alpha.1）由 `agent/request-error` 直接传入 provider/failure；
   * 新宿主（DSH >= 0.4.0-alpha.1）已移除该事件，改为每次请求尝试结束都派发
   * `agent/request-finish`，由下面的注册处把 `config.provider` 与 `reason.failure`
   * 归一化成同一组字段再调这里。两条宿主事件只会在各自版本上触发，不会重复处置。
   *
   * @param {{agent: any, turn: number, provider?: string, failure?: any, signal?: AbortSignal}} event - 归一化后的事件事实。
   * @param {() => Promise<any>} next - 内层（更靠近宿主）监听器的 waterfall next。
   * @returns {Promise<any>} 传给宿主的动作：{ kind: 'retry' } 或 undefined。
   */
  async function handleRequestFailure({ agent, turn, provider: eventProvider, failure, signal: eventSignal }, next) {
    // 内层先决定：任何重试策略表态重试，就尊重它（这才是“重试都完成之后”）
    //
    // 内层不表态时 next() 返回 undefined，这有两种含义，处置必须区分：
    //  · 内层确实处理完了、只是没有「重试」这个动作 → 轮到我们接手；
    //  · 内层**短路**了整条链（不调 next() 就返回）→ 我们根本不会被调用到。
    // 第二种是「配置了路由却报错不自动路由」最常见的成因：任何 prepend 在更外层、
    // 又不肯放行的监听器（典型是重试插件「预算耗尽就抛出去」）都会把本插件整条跳过。
    // 所以这里不靠「自己最外层」这个前提：本插件同时守着 agent/error 那条入口，
    // 那边对「同一个 turn 尚未处置过」的失败一定会补一次路由（见 disposeAgentError）。
    // 退化类失败（思考病态重复）也**先让内层表态**：llm-error-retry 会先往会话注入一条
    // 可配置的「换一种思路」提示再按规则重试，那一次重试是有意义的——模型拿到新提示后
    // 常常能自己跳出循环。它注入到自己的上限（reasoningLoop.maxNotices）后不再重试、
    // 主动 next()，那时才轮到这里换模型。所以这里不短路：短路等于让内层永远收不到这类
    // 失败，注入与重试配置全都静默失效（实测会话里 851 次 REASONING_LOOP、0 次
    // 「病态重复」策略重试，就是这个短路造成的）。
    // 内层没有重试意向（未配置注入且无对应规则）时，next() 立刻返回 undefined，本插件
    // 照旧当场换模型——只是多一层无副作用的调用。
    // 「输出打到 token 上限」（MAX_TOKENS_END）仍然短路：那是这一轮的窗口装不下这段回答，
    // 重试同一步必然再撞同一次上限，只有换模型才有意义。它由 turn/end 那条入口处置。
    //
    // bili 的 egress 身份冲突（egress_identity 400）同样短路：它拒的是这一份信封，
    // 本轮字节根本没进账本、也没有走到上游生成。让内层去重试，就是拿同一份字节按
    // 10 秒 × 20 次再撞二十遍；换账号是同一份信封，换模型也是同一份信封，排队续跑
    // 则是把同一次拒绝再排一遍。三种处置全无效，只把一次失败拖成几分钟的空白。
    const egressIdentity = isEgressIdentityFailure(failure)
    // egress 账本不变量故障同样短路内层重试：它拒的是这一份会话视图，内层按原样重试
    // 只会拿同一份字节再撞同一本账本。唯一有效的动作是换模型，所以不让内层表态。
    const egressInvariant = isEgressInvariantFailure(failure)
    const action = egressIdentity || egressInvariant
      ? undefined
      : (isDegenerateFailure(failure) && !isReasoningLoopFailure(failure) ? undefined : await next())
    if (action?.kind === 'retry') { noteFailure(agent, eventProvider, failure, 'inner-retry'); return action }
    if (disposed || !agent || !agent.session) return action

    const id = String(agent.session.id)
    // 本轮已经由本监听器处置（换了模型 / 决定不换）时，agent/error 会带着同一个 turn
    // 再来一次：那是 agent.ts 收尾时新建的 LlmError，不是新一次失败。记下 turn 就是
    // 为了让 agent/error 那条入口认出它并跳过，避免一次失败连跳两个模型。
    const endTurn = () => { errorTurns.set(id, turn); return action }
    // provider 优先取事件自带的（就是这次请求实际用的），model 只能从请求头取。
    // 原先两者都只读 requestHeader()，头缺失/滞后时会静默不处理——既不标记也不切换。
    let provider; let model; let rawProvider
    const active = overrides.get(id)
    try {
      const header = agent.session.requestHeader()
      // provider 用一个值、两种用法：**保留前缀**（caa-minimax / ofm-minimax 是两条
      // 路由，剥掉就分不开记账了，见 failKey）。前缀判定「归哪个插件管」也靠它：
      // ca- 是 dsh-codearts 的、caa- 是 Providers Hub 的、ofm- 是 Our Free Model 的。
      // isFailed / markFailed / 并发与采样都按这个带前缀的身份记账；没打门面的插件
      // 本来就是裸 id，此时它等于裸名。
      rawProvider = eventProvider ?? active?.provider ?? header?.config?.provider
      provider = canonicalProvider(rawProvider)
      model = active?.model ?? header?.config?.model
    } catch {
      noteFailure(agent, eventProvider, failure, 'no-request-header')
      // 不记 errorTurns：这条分支什么都没处置，同一个 turn 的 agent/error 入口还要再试一次
      // （它用 currentModelOf 反查，比请求头可靠）。记了就等于把唯一能路由它的入口挡掉。
      return action
    }
    if (!provider || !model) {
      noteFailure(agent, eventProvider, failure, 'provider-or-model-unknown')
      return action
    }

    // egress 身份冲突：不标模型失败、不换号、不换模型、不排队续跑。
    // 先清该会话的 bili egress 账本并原样重试一次；同一轮只允许一次，重试仍撞墙才收尾。
    // 多实例池关闭时错误来自 bili 自己的 lane，这条路径同样生效。
    if (egressIdentity) {
      const recovery = await recoverEgressIdentity(agent, id, turn, provider, model, failure)
      if (recovery === 'retried') return { kind: 'retry' }
      if (recovery === 'already-retried') {
        noteFailure(agent, provider, failure, 'egress-identity', { model, detail: '清账后重试仍冲突' })
        ctx.logger.warn(
          `[model-failover] ${provider}/${model} 被 bili 以 egress_identity 拒绝：清账重试后仍冲突，本轮收尾、让用户重发`,
        )
      }
      return endTurn()
    }

    // dsh-codearts 的失败要分开看：那句「429 没有可用账号」既可能是上游偶发 401/403
    // 把账号停用（重启条目即可），也可能是 billion-context 拒绝转发签名请求
    // （重启无效，必须给 bili 重签凭据）。必须在换号/标记失败之前处理——否则会把
    // 一次可自愈的池状态写成「模型当日失败」，或者对注定失败的链路反复重试。
    if (isCodeartsFailure(rawProvider, failure)) {
      const verdict = await handleCodeartsFailure(rawProvider, model, failure)
      noteFailure(agent, provider, failure, `codearts-${verdict}`, {
        model,
        detail: lastCodeartsDiagnosis?.hint ?? null,
      })
      // 只有「重建账号池成功」才值得同一步重试；selection 没变，retry 是安全的。
      if (verdict === 'retry') return { kind: 'retry' }
      // signature-blocked：bili 拒签与这个**模型**无关，换离 codearts 正是绕开它的唯一
      // 办法，所以仍然交给分组路由。旧版在这里 endTurn()，用户看到的就是「选了路由，
      // 但模型报错没有正确路由，会话直接停住」。修 bili 凭据仍是根治手段（诊断里写着），
      // 但路由不能因此被跳过。
      if (verdict === 'signature-blocked') {
        ctx.logger.warn(`[model-failover] ${provider}/${model} 被 bili 拒签，交给分组路由换离 codearts（根治办法见 failureLog 的 detail）`)
      } else if (verdict !== 'fallthrough') {
        // unrecoverable：重启账号池也没成功，且没有签名证据，重试与换模型都无意义。
        return endTurn()
      }
    }

    // 压缩旁路：bili 是唯一压缩器时，qoder 这类 provider 的会话没有任何压缩。
    // 这里只诊断、不截断流程——换到哪个模型交给下面的分组路由，而路由本身已经
    // 优先避开这类 provider（pickCandidate）；沿用着它们的会话才会走到这里。
    const compressionGap = noteCompressionGap(provider, model, failure)
    // 这两类失败各自的处置（markCapacity / markFailed 的豁免）已经收敛进
    // routeAfterModelFailure，这里只需要它们来决定要不要走换号分支。
    const capacityFailure = isCapacityFailure(failure)
    const requestRejected = isRequestRejectedFailure(failure)
    // 限流/节流这类**定时恢复**的失败不换号：限流是模型/渠道层面的，同渠道换号拿到的
    // 还是同一条 hold（bili 的 holdKey 就是「账号+主机」），换号只会白等一轮、还把另一个
    // 账号也记上一次失败。这类失败要的是换模型续跑，交给下面的分组路由。
    const throttleHold = rateLimitHoldOf(failure)
    // 退化类失败同样不换号：换的是同一份凭据，模型的重复思考或输出上限一模一样，
    // 换号只会白等一轮再撞同一次。交给分组路由换模型。
    const degenerateFailure = isDegenerateFailure(failure)
    // 中断类全由这里分流：判据是取消的**原因**，不是「信号 aborted」——信号被 abort
    // 只说明这一轮被打断了，打断它的是谁才决定该不该换模型（见 isUserStopSignal）。
    // 用户按停止、父会话收子代理、插件卸载留在原模型；其余原因与读不出原因之外的情形
    // 交给下面的 routeAfterModelFailure 换模型。退化类失败不在此列：那段思考空转与停止无关。
    if (!degenerateFailure && isAbortFailure(failure)) {
      // 开关关掉时这一类一律留在原模型（与 turn/end 的 max-tokens 同属「会话没跑完」）。
      if (!ofmSwitchOnTurnEnd) {
        noteFailure(agent, provider, failure, 'switch-off', { model })
        return endTurn()
      }
      if (isUserStopSignal(eventSignal)) {
        noteFailure(agent, provider, failure, 'user-stop', { model })
        return endTurn()
      }
    }

    // Our Free Model 的模型：非临时失败一律先试换账号重试。
    // 换的是同一 provider/model 背后的凭据，selection 没变，所以同一步 retry 安全。
    // 哪些 provider 算「Our Free Model 的」由 config.ofmHandoffExcludeProviders 判定：
    // 名单内（默认 codearts）直接落到下面的分组路由。
    //
    // 并发类失败不换号：账号池打满时换号拿到的还是同一个池，换模型才有意义。
    // 请求被拒也不换号：模型上限/参数问题与凭据无关，换号只会白等一轮。
    // 限流/节流也不换号：见上面的 throttleHold。
    // 换号本身默认关闭（config.ofmAccountHandoff）：这里先判开关，关着时一整段
    // 不参与，连判定日志都不写——失败一律走下面的分组路由。
    // egress 账本不变量故障也不换号：换的是同一份凭据，撞的是同一本账本。
    //
    // 分组前端接管的外层失败到此为止：记账与换候选已经由前端内部按真实候选做完了，外层
    // 再记一笔只会造出 `mfm-group-front/<真实模型>` 这种不对应任何路由的记录。放在这里
    // 是为了保住上面几条——用户按停止、egress 身份冲突仍然直接收尾，不续跑。
    if (isFrontTakeoverFailure(agent, rawProvider)) {
      handleFrontOuterFailure(agent, id, failure, turn, null)
      return endTurn()
    }
    const handedTo = (ofmAccountHandoff && !capacityFailure && !requestRejected && throttleHold === null && !degenerateFailure && !egressInvariant)
      ? await handoffToFreeModelAccount(rawProvider, model, failure)
      : null
    if (handedTo) {
      noteFailure(agent, provider, failure, 'account-handoff', { model, detail: '账号 ' + handedTo })
      return { kind: 'retry' }
    }

    // 标记失败 → 换下一个模型 → 排队续跑；与 agent/error 那条入口共用同一段。
    await routeAfterModelFailure(agent, provider, model, failure, turn, compressionGap)
    // 已经 select 了新模型（切换成功时），但本步 selection 已冻结：等本轮收尾后排队续跑。
    // 不返回 retry：让这一轮以错误收尾，续跑消息开下一轮。
    return endTurn()
  }

  // 旧宿主（DSH < 0.4.0-alpha.1）：失败时派发 agent/request-error（waterfall）。
  const disposeError = ctx.on('agent/request-error', (payload, next) => handleRequestFailure(payload, next), { prepend: true })

  // 新宿主（DSH >= 0.4.0-alpha.1）：agent/request-error 已移除，改为每次请求尝试结束都派发
  // agent/request-finish（含成功、工具调用、max-tokens）。只有 reason.kind 为 error/aborted
  // 才是失败，才进入上面的失败处置；其余结束原因必须原样 `next()` 放行——尤其绝不能在
  // 成功请求上返回 `{ kind: 'retry' }`，否则宿主会把正常回答丢弃并按原样重发，形成死循环。
  const disposeRequestFinish = ctx.on('agent/request-finish', (payload, next) => {
    const reason = payload?.reason
    if (reason?.kind !== 'error' && reason?.kind !== 'aborted') return next()
    const config = payload?.config
    return handleRequestFailure({
      agent: payload?.agent,
      turn: payload?.turn,
      provider: config?.provider,
      failure: reason.failure,
      signal: payload?.signal,
    }, next)
  }, { prepend: true })

  // 同一段处置的第二条入口：请求还没起来就抛出的失败（UNKNOWN_MODEL / INVALID_CONFIG /
  // stream 同步抛错 / 工具批处理失败）不会进请求失败事件——那条 waterfall 只在
  // live finish 是 error/aborted 时才触发——只在 agent/error 上可见。
  // 用户报的 `pi-ai provider "codearts" has no configured model "glm-5.3-flash"`
  // （prepareCall 同步抛，code UNKNOWN_MODEL）走的就是这一条：两条入口都接住，
  // 「所有报错都路由」才成立。
  //
  // 与 request-error 的区别（决定了这里只能从 agent 反查 provider/model）：
  // agent/error 不带 provider/model，payload 只有 { agent, turn, step, error }；
  // 而且它是 emit（fire-and-forget），不是在失败步骤里 await 的——所以这里的
  // routeAfterModelFailure 可能在 turn/end 之后才跑完，续跑要等 agent/status 变 idle
  // 才发得出去（scheduleContinuation 负责那次投递）。
  // prepend：goal-round-driver 也监听 agent/error，并在自己的监听器里同步 disarm 活跃 goal。
  // 必须抢在它前面，才能在任何 await 之前读到 armed 状态的 goal ref（goalRevivalOf 只认 armed），
  // 否则每一次「请求还没发出去」的切换都会把用户的目标留成「已暂停的目标」。
  const disposeAgentError = ctx.on('agent/error', async ({ agent, turn, error }) => {
    if (disposed || !agent || !agent.session) return
    // 第一个 await 之前就抓：同一个 emit 里 goal-round-driver 会把它 disarm 掉。
    const goalRef = goalRevivalOf(agent)
    // agent/error 上的错误种类很杂（工具失败、宿主内部错误…），只接模型链路的。
    const failure = llmFailureOf(error)
    if (!failure) return
    const id = String(agent.session.id)
    // 本轮的失败如果已经在 request-error 里处置过（errorTurns 记的是同一个 turn），
    // 这里再路由一次就会连跳两个模型：直接跳过。
    if (errorTurns.get(id) === turn) return
    // 从当前选用反查这次请求实际用的 provider/model：agent/error 不携带它们。
    const current = currentModelOf(agent, id)
    if (!current?.provider || !current?.model) {
      noteFailure(agent, current?.provider ?? 'unknown', failure, 'provider-or-model-unknown', { model: current?.model })
      return
    }
    ctx.logger.warn(`[model-failover] ${current.provider}/${current.model} 请求未能发出（${failure.code}：${failure.message}），按模型失败路由`)
    // 同一个 egress 身份冲突也可能从这里上来（请求没起来就抛）：换模型只会拿同一份字节
    // 再撞一次；这里 best-effort 清账本，用户重发即可，本轮不路由、不标模型失败。
    if (isEgressIdentityFailure(failure)) {
      let result
      try {
        result = await resetBiliEgress(id)
      } catch (error) {
        result = { ok: false, attempts: 0, error: String(error?.message ?? error) }
      }
      if (result?.ok === true) {
        const detail = `reset ${result.port ?? '?'}${result.hadLog ? ' hadLog' : result.sessionLoaded ? ' sessionLoaded' : ''}`
        noteFailure(agent, current.provider, failure, 'egress-identity-recovered', { model: current.model, detail })
        ctx.logger.warn(`[model-failover] ${current.provider}/${current.model} 被 bili 以 egress_identity 拒绝：已清会话 ${id} 的 egress 账本（${detail}），请重发本轮`)
      } else {
        noteFailure(agent, current.provider, failure, 'egress-identity', {
          model: current.model,
          detail: result?.error ?? `reset 尝试 ${result?.attempts ?? 0} 次未成功`,
        })
        ctx.logger.warn(`[model-failover] ${current.provider}/${current.model} 被 bili 以 egress_identity 拒绝：未能清掉会话 ${id} 的 egress 账本（尝试 ${result?.attempts ?? 0} 次）`)
      }
      return
    }
    // 分组前端接管的外层失败：与 request-error 那条入口同一套收口——不记账、不换模型，
    // 只按连续失败次数决定要不要续跑。goalRef 必须用上面在 await 之前抓下的那份。
    if (isFrontTakeoverFailure(agent, current.provider)) {
      handleFrontOuterFailure(agent, id, failure, turn, goalRef)
      return
    }
    const compressionGap = noteCompressionGap(current.provider, current.model, failure)
    await routeAfterModelFailure(agent, current.provider, current.model, failure, turn, compressionGap, goalRef)
  }, { prepend: true })

  /**
   * 读出该会话此刻的 goal（若有），供并发/失败切换后恢复它的自动续跑授权。
   *
   * 为什么需要记：goal-round-driver 监听 `agent/error`，**任何** agent 错误都会让它
   * `ctx.goals.disarm(agent)`；而本插件切换模型的代价正是「让本轮以错误收尾」，
   * 所以每次 failover 都会顺手把活跃 goal 的 activation 从 armed 改成 disarmed。
   * 界面把 active+disarmed 显示成「已暂停的目标」——用户看到的就是「重新路由时
   * 目标被暂停了」。这是本插件造成的副作用，必须在续跑时把它恢复。
   *
   * 只记 armed 的活跃 goal：paused/blocked/complete 是用户或模型自己的决定，
   * 本插件绝不越权复活。revision 一并记下，恢复时用它做 CAS，避免把期间被用户
   * 改过（edit/resume/complete）的目标按旧 ref 写回去。
   *
   * @param {any} agent - 即将收尾的 Agent。
   * @returns {{id: string, revision: number}|null} 需要恢复的 goal ref；没有则 null。
   */
  function goalRevivalOf(agent) {
    try {
      const goals = ctx.get('goals')
      const view = goals?.get?.(agent)
      if (!view || view.phase !== 'active' || view.activation !== 'armed') return null
      return { id: String(view.id), revision: Number(view.revision) }
    } catch { /* 未安装 goal 插件或服务不可读时静默跳过 */ }
    return null
  }

  /**
   * 把被 failover 顺手 disarmed 的 goal 重新 arm。
   *
   * `resume()` 对 active 且已 armed 的目标会抛 GOAL_INVALID_TRANSITION，因此先读
   * 现场：已经 armed 就什么都不做；只有 active+disarmed 才 resume。revision 不匹配
   * （期间被用户 edit / resume / complete 过）同样放弃——那是别人的决定，不该被
   * 一次模型切换覆盖。
   *
   * @param {any} agent - 该会话的 Agent。
   * @param {{id: string, revision: number}|null} ref - 切换前记下的 goal ref。
   * @returns {boolean} 是否真的恢复了自动续跑授权。
   */
  function reviveGoalAfterSwitch(agent, ref) {
    if (!ref) return false
    try {
      const goals = ctx.get('goals')
      if (!goals?.resume) return false
      const view = goals.get?.(agent)
      if (!view || String(view.id) !== ref.id) return false
      // 已经恢复（或被用户恢复）过了
      if (view.phase === 'active' && view.activation === 'armed') return false
      if (view.phase !== 'active') return false
      if (Number(view.revision) !== ref.revision) return false
      goals.resume(agent, { id: ref.id, revision: ref.revision })
      ctx.logger.info(`[model-failover] 会话 ${agent?.session?.id} 的 goal ${ref.id} 已随切换恢复自动续跑`)
      return true
    } catch (e) {
      // 恢复 goal 是附带的善意行为：失败只记日志，绝不能挡住续跑本身。
      ctx.logger.warn(`[model-failover] 恢复 goal 自动续跑失败：${e?.message || e}`)
      return false
    }
  }

  /**
   * 待续跑的会话：sessionId -> { provider, model, target }。
   *
   * 为什么不能直接 followup：agent/request-error 运行在失败步骤收尾阶段，此刻
   * 驱动器仍在跑；紧随其后的 turn 走 throwError → kick() 的 catch 退出，
   * 那里**不会**再处理 inbox（只有 wakeRequested 分支才会）。排队中的消息会被
   * 搁浅到下一次有人给它发消息为止——那就不是「自动续跑」了。
   *
   * 所以在 agent 回到 idle 后再投递，且要**再等一个微任务**：那时 followup 会正常
   * 通过 wakeDriver 开新一轮，新一轮的 pre-step 读到的正是我们刚 select 的模型，
   * 而这次唤醒产生的 running 边沿也不会嵌进 idle 的 dispatch 里。
   */
  const pendingContinuations = new Map()

  /**
   * 待续跑的兜底闹钟：sessionId -> timer。
   *
   * 正常路径是 `agent/status` 的 idle 边沿（见 scheduleContinuation）。但那条边沿不是
   * 保证：驱动器在 turn/end 之后走的是 throwError 分支时不会再回到 idle，插件也可能
   * 在这中间被卸载重载——消息就会永远躺在 pendingContinuations 里，用户看到的是
   * 「模型换了，然后就没有然后了」。兜底只看一件事：到点还挂着、且 agent 确实空闲，
   * 就补投一次；还在跑就不动它（那条边沿迟早会来，抢跑只会把消息排在运行中的轮次后面）。
   */
  const CONTINUATION_FAILSAFE_MS = 30_000
  const continuationTimers = new Map()

  /**
   * 给一次待续跑装上兜底闹钟（同一个会话只装一个）。
   *
   * 闹钟只负责「到点还没投递就再试一次」，不是一次性判定：投递失败（agent 还在跑、
   * followup 抛错）时消息必须**留在** pendingContinuations 里再挂一次闹钟，否则
   * 用户看到的就是「模型换了，然后就没有然后了」——那次续跑就此丢失。
   *
   * @param {string} sessionId - 待续跑的会话。
   * @returns {void}
   */
  function armContinuationFailsafe(sessionId) {
    if (continuationTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      continuationTimers.delete(sessionId)
      if (disposed) return
      const pending = pendingContinuations.get(sessionId)
      if (!pending) return
      if (pending.agent?.status !== 'idle') {
        // 还在跑：那条 idle 边沿迟早会来，重新挂上闹钟，别让这次续跑就此消失。
        armContinuationFailsafe(sessionId)
        return
      }
      ctx.logger.warn(`[model-failover] ${sessionId} 的续跑等了 ${CONTINUATION_FAILSAFE_MS / 1000}s 还没等到 idle 边沿，补投一次`)
      deliverContinuation(sessionId)
    }, CONTINUATION_FAILSAFE_MS)
    // 闹钟不该拖住进程退出
    if (typeof timer?.unref === 'function') timer.unref()
    continuationTimers.set(sessionId, timer)
  }

  /**
   * 撤掉兜底闹钟（已投递、或该续跑已被丢弃）。
   * @param {string} sessionId - 待续跑的会话。
   * @returns {void}
   */
  function clearContinuationFailsafe(sessionId) {
    const timer = continuationTimers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    continuationTimers.delete(sessionId)
  }

  /**
   * 记下一次待续跑，并在 agent 空闲时投递。
   * @param {any} agent - 失败的 Agent。
   * @param {string} fromProvider - 失败请求实际用的 provider。
   * @param {string} fromModel - 失败请求实际用的模型。
   * @param {{provider: string, model: string}} target - 已 select 的新模型。
   * @param {{id: string, revision: number}|null} goalRevival - 切换前被 disarm 的 goal（见 goalRevivalOf）。
   * @param {string} [kind] - 为什么换：「failed」（重试耗尽）或「interrupted」（本轮被打断）。
   */
  function queueContinuation(agent, fromProvider, fromModel, target, goalRevival = null, kind = 'failed') {
    const id = String(agent.session.id)
    pendingContinuations.set(id, { agent, fromProvider, fromModel, target, goalRevival, kind })
    armContinuationFailsafe(id)
    ctx.logger.info(`[model-failover] ${fromProvider}/${fromModel} → ${target.provider}/${target.model}，等待本轮收尾后自动续跑`)
    // 已经空闲（异常路径下可能直接是 idle）：立刻安排投递。
    if (agent.status === 'idle') scheduleContinuation(id)
  }

  /**
   * 把一次待续跑的投递推到微任务，等当前 agent/status dispatch 全部结束后再执行。
   *
   * `followup` 会在同一调用栈里同步走 wakeDriver → setPhase(running) →
   * emit agent/status(running)。如果在 agent/status(idle) 的回调里直接调用，
   * 这次 running 边沿就嵌在外层 idle dispatch 内部：排在后面的监听器
   * （api/session-controller）随后才把 idle 转发给 GUI，GUI 收到的最后一条是
   * 「空闲」，于是会话在跑却显示空闲，直到刷新重新拉 list 基线。
   * 推到微任务后，两个边沿按真实发生顺序串行发出，读侧不会再收到过期的那条。
   *
   * @param {string} sessionId - 待续跑的会话。
   */
  function scheduleContinuation(sessionId) {
    // 没有待续跑就什么都不做：idle 边沿每轮都会来一次，无条件记录会把日志淹掉。
    if (!pendingContinuations.has(sessionId)) return
    logStatus('continuation/scheduled', sessionId, null)
    queueMicrotask(() => {
      if (disposed) return
      deliverContinuation(sessionId)
    })
  }

  /**
   * 投递一条待续跑消息；只在 agent 空闲时执行。
   *
   * 投递失败（followup 抛错）时**保留**待续跑条目并重新挂上兜底闹钟：续跑消息是
   * 「模型换了之后让会话接着干」的唯一载体，丢掉它等于这次切换只剩半截（模型换了，
   * 会话却停在原地）。原来的实现是先 delete 再投递，followup 一抛错这条续跑就永久
   * 消失了——状态日志里只会看到 scheduled 而没有 delivered。
   *
   * @param {string} sessionId - 待续跑的会话。
   * @returns {void}
   */
  function deliverContinuation(sessionId) {
    const pending = pendingContinuations.get(sessionId)
    if (!pending) return
    if (disposed) {
      pendingContinuations.delete(sessionId)
      clearContinuationFailsafe(sessionId)
      // 卸载时丢掉也必须留痕：状态日志里只有 scheduled 没有 delivered，
      // 排查「模型换了却没续跑」时才看得出是断在这里。
      logStatus('continuation/dropped', sessionId, null)
      return
    }
    // 先恢复 goal 再投递：goal-round-driver 在 agent 回到 idle 时，如果发现本轮的
    // 预留消息还在队列里且 goal 仍 armed，会主动 pause 它。所以必须在 followup 之前
    // 把 activation 恢复回来，否则用户会看到目标被这次切换「暂停」。
    reviveGoalAfterSwitch(pending.agent, pending.goalRevival)
    try {
      pending.agent.followup(createContinuationMessage(pending.fromProvider, pending.fromModel, pending.target, pending.kind))
      pendingContinuations.delete(sessionId)
      clearContinuationFailsafe(sessionId)
      logStatus('continuation/delivered', sessionId, null)
      ctx.logger.info(`[model-failover] ${sessionId} 已排队续跑（${pending.target.provider}/${pending.target.model}）`)
    } catch (e) {
      // 投递失败：条目留在原地，兜底闹钟重新挂上，等下一个窗口再试。
      armContinuationFailsafe(sessionId)
      logStatus('continuation/failed', sessionId, null, { error: String(e?.message || e) })
      ctx.logger.warn(`[model-failover] ${sessionId} 排队续跑失败：${e?.message || e}；已保留待续跑，稍后重试`)
    }
  }

  /* ============ 一轮成功完成 → 重置该模型失败状态 ============ */
  const disposeStop = ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    if (disposed || !agent || !agent.session) return
    const id = String(agent.session.id)
    if (errorTurns.get(id) === turn) return
    // 分组前端的外层连续失败计数：一轮正常收尾就归零（见 handleFrontOuterFailure）。
    // 失败轮在上面那行已经 return，所以这里只会清掉「这一轮确实跑完了」的会话。
    frontOuterFailures.delete(id)
    let provider; let model
    const active = overrides.get(id)
    try {
      const header = agent.session.requestHeader()
      // 保留前缀：记账键是带前缀的路由身份（见 failKey），归一化会把 ofm-minimax 的
      // 成功算到 caa-minimax 头上——那正是要修的问题。
      provider = canonicalProvider(active?.provider ?? header?.config?.provider)
      model = active?.model ?? header?.config?.model
    } catch { return }
    if (!provider || !model) return
    // 临时失败只是「上游让你等一会儿」：本轮成功就说明它已经放行了，立刻清掉，
    // 不必等那个到期时刻。
    if (clearTemporaryFailure(provider, model)) {
      ctx.logger.info(`[model-failover] ${provider}/${model} 本轮成功，已清除临时失败`)
    }
    if (isFailed(provider, model)) {
      resetFailed(provider, model)
      ctx.logger.info(`[model-failover] ${provider}/${model} 本轮成功，已重置失败状态`)
    }
  })

  /* ==================== 一键测速 ==================== */
  //
  // 「一键测速」对选中的模型各发一次最小请求（一句 user 文本、maxTokens 很小），
  // 用真实往返测首字延迟与输出速度。为什么走 `ctx.llm.stream` 而不是自己拼 HTTP：
  // 只有走同一条链路，provider 适配器（鉴权、选号、并发闸门）与 `llm/stream` 上的
  // 采样才与真实会话一致，测出来的数才可比；否则测的是另一条路径。
  //
  // 不传 sessionId、也不传 purpose：llm-error-retry 只约束带 sessionId 的主请求，
  // 那套「首字 90s × 5 次」的重试不该覆盖测速——否则一个挂掉的模型会独占几分钟。
  // 超时由这里自己的 AbortController 控制，一个模型最多占 timeoutMs。
  //
  // 测速的请求**同样计入看板**：它走的就是 llm.stream，guardedStream 照常记一条
  // 样本（首字、速度、token、成败），只是打上 probe 标记，看板据此说明「历史列里
  // 有 N 次是测速打出来的」。这也是为什么测速不用自己拼 HTTP：另一条路径测出来的
  // 数会被记进另一个桶，看板上永远看不见。
  const SPEED_TEST_MIN_TIMEOUT_MS = 5_000
  const SPEED_TEST_MAX_TIMEOUT_MS = 120_000
  const SPEED_TEST_DEFAULT_TIMEOUT_MS = 45_000
  const SPEED_TEST_MAX_MODELS = 60
  const SPEED_TEST_MAX_PARALLEL = 6

  /**
   * 正在跑的测速任务，null 表示没有。
   *
   * 同一时刻只允许一个：并发打上游会把被测模型自己的账号池打满，测出来的首字
   * 延迟就全是排队时间，比不测更误导。
   */
  let speedTestJob = null

  /** 测速任务的对外快照（GET /speedtest 与启动响应共用）。 */
  function speedTestSnapshot() {
    if (!speedTestJob) return { running: false, startedAt: null, finishedAt: null, total: 0, done: 0, targets: [], results: [] }
    return {
      running: speedTestJob.finishedAt === null,
      startedAt: speedTestJob.startedAt,
      finishedAt: speedTestJob.finishedAt,
      total: speedTestJob.total,
      done: speedTestJob.done,
      // targets 是本次任务覆盖的模型清单：results 只含已经测完的，界面要标出
      // 「哪几行正在测」只能靠它；刷新页面后本地记不住，接上进度也靠它。
      targets: speedTestJob.targets,
      // 结果按目标顺序占位，未测的槽是 null：界面据 done/total 画进度条
      results: speedTestJob.results.filter(Boolean),
    }
  }

  /**
   * 把请求体解析成待测模型清单。
   *
   * 两种入口：给 groupId（测整组）或给 models（测界面上当前看到的那些行，
   * 通常就是「按当前排序 + 已排除无数据模型」的结果）。都走同一条去重路径。
   *
   * @param {{groupId?: string, models?: Array<{provider?: string, model?: string, effort?: string}>}} body - 请求体。
   * @returns {Array<{provider: string, model: string, effort?: string}>} 去重后的待测清单。
   */
  function resolveSpeedTestTargets(body) {
    const out = []
    const seen = new Set()
    const push = (provider, model, effort) => {
      const p = String(provider ?? '')
      const m = String(model ?? '')
      if (!p || !m) return
      const k = `${p}/${m}`
      if (seen.has(k)) return
      seen.add(k)
      out.push({ provider: p, model: m, ...(effort ? { effort: String(effort) } : {}) })
    }
    if (Array.isArray(body.models)) {
      for (const m of body.models) push(m?.provider, m?.model, m?.effort)
      return out.slice(0, SPEED_TEST_MAX_MODELS)
    }
    if (body.groupId) {
      const group = groups.find(g => g.id === body.groupId)
      if (!group) return []
      for (const m of group.models || []) {
        // 已禁用的模型不测：它在路由里根本不会被选中，测出来的数只会误导。
        if (m.disabled === true) continue
        push(m.provider, m.model, m.effort)
      }
      return out.slice(0, SPEED_TEST_MAX_MODELS)
    }
    return []
  }

  /**
   * 测一个模型：发一次最小请求，回填首字延迟、输出速度与用量。
   *
   * 采样不在这里记：调用走的就是 `llm.stream`，`guardedStream` 已经按同一套口径
   * 记了一条样本（首字/速度/token/成败，带 probe 标记），这里再记一遍会把计数翻倍。
   *
   * @param {{provider: string, model: string, effort?: string}} target - 待测模型。
   * @param {number} timeoutMs - 单模型超时。
   * @param {AbortSignal} outerSignal - 整个任务的取消信号。
   * @returns {Promise<object>} 一行测速结果。
   */
  async function probeModel(target, timeoutMs, outerSignal) {
    const base = { provider: target.provider, model: target.model, effort: target.effort ?? null }
    let llm
    try { llm = ctx.get('llm') } catch { /* 下面统一报错 */ }
    if (!llm || typeof llm.stream !== 'function') {
      return { ...base, route: null, ok: false, ttftMs: null, tps: null, inTokens: null, outTokens: null, cacheReadTokens: null, cacheWriteTokens: null, errorCode: 'NO_LLM_SERVICE', error: 'llm 服务不可用' }
    }
    const controller = new AbortController()
    const onOuterAbort = () => controller.abort()
    outerSignal.addEventListener('abort', onOuterAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), Math.max(SPEED_TEST_MIN_TIMEOUT_MS, timeoutMs))
    const startedAt = Date.now()
    let firstAt = null
    let usageIn = null
    let usageOut = null
    let usageCacheRead = null
    let usageCacheWrite = null
    let finish = null
    let thrown = null
    // 注册表此刻认识的 id（打了门面就是 ofm-qoder 这种）：写进 llm.stream 的必须是它，
    // 否则宿主在 prepareCall 阶段报 NO_ADAPTER，测出来的是「没装适配器」而不是速度。
    const route = liveProviderIdOf(target.provider)
    try {
      const options = {
        provider: route,
        model: target.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
        // 只要够触发一次首字与少量输出即可：测的是链路往返，不是回答质量。
        maxTokens: 24,
        signal: controller.signal,
        ...(target.effort ? { reasoningEffort: target.effort } : {}),
      }
      // 登记成「测速调用」：闸门据此允许它超出并发上限（照常计数、照常记样本），
      // 否则一个正被会话打满的模型会让测速当场 CAPACITY_TIMEOUT——而它恰恰是
      // 用户最想确认的那一个。登记按选项对象本身认，不依赖任何全局状态。
      speedTestCallOptions.add(options)
      for await (const chunk of llm.stream(options)) {
        if (firstAt === null
          && (chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta' || chunk?.type === 'tool-call-delta')) {
          firstAt = Date.now()
        }
        if (chunk?.type === 'usage') {
          if (typeof chunk.usage?.inputTokens === 'number') usageIn = chunk.usage.inputTokens
          if (typeof chunk.usage?.outputTokens === 'number') usageOut = chunk.usage.outputTokens
          if (typeof chunk.usage?.cacheReadTokens === 'number') usageCacheRead = chunk.usage.cacheReadTokens
          if (typeof chunk.usage?.cacheWriteTokens === 'number') usageCacheWrite = chunk.usage.cacheWriteTokens
        }
        if (chunk?.type === 'finish') finish = chunk.reason
      }
    } catch (e) {
      thrown = e
    } finally {
      clearTimeout(timer)
      outerSignal.removeEventListener('abort', onOuterAbort)
    }
    const endedAt = Date.now()
    const elapsedMs = endedAt - startedAt
    // 失败判定与看板口径一致：finish.kind 为 error/aborted 即失败，或用抛出来的异常。
    const failure = finish?.kind === 'error' || finish?.kind === 'aborted' ? finish.failure : null
    const errorCode = failure?.code
      ?? (thrown ? String(thrown.code ?? thrown.name ?? 'ERROR') : null)
      ?? (controller.signal.aborted ? 'TIMEOUT' : null)
    const ok = failure === null && thrown === null && !controller.signal.aborted
    const ttftMs = firstAt === null ? null : firstAt - startedAt
    const tps = usageOut !== null && firstAt !== null && endedAt > firstAt
      ? Math.round((usageOut / ((endedAt - firstAt) / 1000)) * 10) / 10
      : null
    return {
      ...base,
      // 这一行实际打到的是哪条注册表路由（分组里写的是裸 id，门面之后是 ofm-trae 这种）。
      // 界面据此区分「同一个渠道在不同插件下的两条路由」，排障时也不用去猜。
      route,
      ok,
      ttftMs,
      tps,
      inTokens: usageIn,
      outTokens: usageOut,
      cacheReadTokens: usageCacheRead,
      cacheWriteTokens: usageCacheWrite,
      elapsedMs,
      errorCode: ok ? null : (errorCode ?? 'ERROR'),
      error: ok ? null : (failureTextOf(failure) ?? String(thrown?.message ?? (controller.signal.aborted ? '测速超时' : '测速失败')).slice(0, 200)),
    }
  }

  /**
   * 启动一次测速：立刻返回任务快照，进度由界面轮询 GET /speedtest 拿。
   *
   * 为什么不等测完再返回：一个组几十个模型、每个最多几十秒，一次 HTTP 请求
   * 扛不住（浏览器与代理都会先超时），而且用户需要边测边看。
   *
   * @param {object} body - 请求体，见 {@link resolveSpeedTestTargets}，另含 timeoutMs / parallel。
   * @returns {{status: number, body: object}} HTTP 状态与响应体。
   */
  function runSpeedTest(body) {
    if (speedTestJob && speedTestJob.finishedAt === null) {
      return { status: 409, body: { ok: false, error: '测速正在进行中，等它跑完再点一次', ...speedTestSnapshot() } }
    }
    const targets = resolveSpeedTestTargets(body)
    if (targets.length === 0) {
      return { status: 400, body: { ok: false, error: '没有可测速的模型（分组为空、全被禁用，或没给模型清单）' } }
    }
    const timeoutRaw = Number(body.timeoutMs)
    const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? Math.min(SPEED_TEST_MAX_TIMEOUT_MS, Math.max(SPEED_TEST_MIN_TIMEOUT_MS, Math.round(timeoutRaw)))
      : SPEED_TEST_DEFAULT_TIMEOUT_MS
    const parallelRaw = Number(body.parallel)
    const parallel = Number.isFinite(parallelRaw) && parallelRaw > 0
      ? Math.min(SPEED_TEST_MAX_PARALLEL, Math.max(1, Math.round(parallelRaw)))
      : 2
    const job = {
      startedAt: Date.now(),
      finishedAt: null,
      total: targets.length,
      done: 0,
      // 目标清单先落进任务：单个模型测速与整组测速共用一份快照，界面只有拿到
      // 清单才知道该把哪几行标成「测速中」（results 是跑完一个才多一个）。
      targets: targets.map(t => ({ provider: t.provider, model: t.model })),
      results: new Array(targets.length).fill(null),
      cancel: new AbortController(),
    }
    speedTestJob = job
    ctx.logger.info(`[model-failover] 一键测速开始：${targets.length} 个模型，并发 ${parallel}，单模型超时 ${Math.round(timeoutMs / 1000)}s`)
    // 任务在后台跑：HTTP 响应立即返回，界面轮询进度。
    void (async () => {
      let cursor = 0
      const worker = async () => {
        for (;;) {
          const i = cursor++
          if (i >= targets.length) return
          if (job.cancel.signal.aborted) return
          try {
            job.results[i] = await probeModel(targets[i], timeoutMs, job.cancel.signal)
          } catch (e) {
            // 单个模型崩掉不该让整批停下：记一行失败，继续下一个。
            job.results[i] = {
              provider: targets[i].provider, model: targets[i].model, effort: targets[i].effort ?? null,
              ok: false, ttftMs: null, tps: null, inTokens: null, outTokens: null,
              errorCode: 'PROBE_CRASH', error: String(e?.message ?? e).slice(0, 200),
            }
          }
          job.done++
        }
      }
      try {
        await Promise.all(Array.from({ length: Math.min(parallel, targets.length) }, worker))
      } catch (e) {
        ctx.logger.warn(`[model-failover] 一键测速异常退出：${e?.message || e}`)
      } finally {
        job.finishedAt = Date.now()
        const okCount = job.results.filter(r => r && r.ok).length
        ctx.logger.info(`[model-failover] 一键测速结束：${okCount}/${job.total} 成功，用时 ${Math.round((job.finishedAt - job.startedAt) / 1000)}s`)
      }
    })()
    return { status: 200, body: { ok: true, ...speedTestSnapshot() } }
  }

  /* ==================== 当日失败的自愈 ==================== */
  //
  // ## 为什么需要它
  //
  // 「当日失败」是**运行时结论**：某一轮这个模型真的失败了，先把它挡在路由之外，
  // 免得同一轮里反复选中它、反复烧上游。
  //
  // 但它有个**死结**：模型一旦被记成失败，就不再参与路由（routable() 里
  // isFailed 为真即不可路由），于是它**再也没有机会成功一轮**——而「成功一轮」
  // 恰恰是清除失败记录的正常途径（见 agent/turn-stopping 那段）。
  //
  // 结果是：一条失败记录要一直挂到**下一个日界**才消失。上游早就恢复了、账号池早就
  // 解冻了、额度早就回来了，模型却一直被挡住——用户看到的正是「模型明明能用，却一直
  // 被禁用 / 一直失败」。这不是日界设计的问题，是**没有自愈回路**的问题。
  //
  // ## 自愈怎么做
  //
  // 后台巡检：对每条「当日失败」记录，隔一段时间发一次**最小探测请求**
  // （复用测速那套 probeModel，走的是真实的 llm.stream 链路）。探测成功就清掉这条
  // 失败记录，模型立刻回到候选。
  //
  // 几条纪律：
  //  · **只清失败记录，不动用户禁用。** `disabled` 是用户的决定，自愈无权推翻。
  //  · **不写新的失败记录。** 探测失败不加重它——否则巡检会把自己造成的失败
  //    再记一遍，越探越坏。
  //  · **限流退避。** 上游说「等 N 秒再来」就等 N 秒，不空转。
  //  · **一次只探一个。** 探测要打上游，并发探太多等于自己制造压力。
  //  · **不碰被禁用的模型。** 它不该被打扰（用户不想用它）。
  //
  // 自愈是**兜底**，不是唯一途径：会话成功一轮仍会立即清（那条路径更即时）。
  //
  // ## 开关
  //
  // 巡检默认**关闭**（`failedSelfHeal`，见 configFailedSelfHeal 那段）：它会自己推翻
  // 「当日失败」并往上游发探测，用户要的是失败记录由自己处置。开关关着时本节只做
  // 过期记录清扫，不发探测；手动「立即探测并放行」（POST /failed/self-heal）不受影响——
  // 那是用户的显式动作，不是自动自愈。

  /** 自愈巡检的最小间隔：同一模型两次探测之间至少隔这么久。 */
  const SELF_HEAL_MIN_INTERVAL_MS = 120_000
  /** 自愈巡检的整体节奏（毫秒）。 */
  const SELF_HEAL_INTERVAL_MS = 60_000
  /** 自愈探测的超时（毫秒）。 */
  const SELF_HEAL_PROBE_TIMEOUT_MS = 30_000
  /** 单次巡检最多探几个模型（避免一次巡检把上游打满）。 */
  const SELF_HEAL_MAX_PROBES = 1

  /** 上一次探测某个模型的时间：路由键 → 时间戳。 */
  const selfHealLastProbe = new Map()
  /** 自愈巡检定时器。 */
  let selfHealTimer = null
  /** 自愈巡检是否正在跑（避免上一轮没结束就叠一轮）。 */
  let selfHealRunning = false

  /**
   * 这条失败记录是不是该被自愈探一探。
   *
   * 判据：模型没被用户禁用、失败记录是今天的、距上次探测已超过最小间隔。
   *
   * @param {{provider?: string, model?: string}|null|undefined} record - 失败记录。
   * @returns {boolean} 该探则为 true。
   */
  function shouldSelfHeal(record) {
    if (!record || !record.provider || !record.model) return false
    const d = todayKey()
    if (record.day !== d) return false
    // 用户禁用优先：用户不想用这个模型，探它没有意义（还会白打上游）。
    //
    // 这里用**严格路由身份**（routeIdentityEquals）而不是 providerEquals：后者把裸名
    // 当成任意前缀的别名，于是「用户禁用了 ofm-trae」会被读成「trae 这个模型被禁用」，
    // 连带让 ct-trae 的失败记录也不再自愈——两条不同账号池的链路被同一个禁用标记拴住。
    // 禁用写的是**哪一条路由**就只作用于哪一条（见 /groups/model-disabled 的说明）。
    for (const g of groups) {
      for (const m of g.models || []) {
        if (m.disabled !== true) continue
        if (!routeIdentityEquals(m.provider, record.provider)) continue
        if (normalizeModel(m.model) !== normalizeModel(record.model)) continue
        return false
      }
    }
    const key = failKey(record.provider, record.model)
    const last = selfHealLastProbe.get(key)
    if (last !== undefined && Date.now() - last < SELF_HEAL_MIN_INTERVAL_MS) return false
    return true
  }

  /**
   * 跑一轮自愈巡检：挑至多一个该探的模型，探它，通了就清掉它的失败记录。
   *
   * @returns {Promise<number>} 本轮清掉的失败记录条数。
   */
  async function runSelfHealRound() {
    if (disposed) return 0
    // 顺手清扫过期记录：capacityCooldowns / temporaryFailures 的过期项原本只在
    // **被读到**时才删——没被读到的那些会一直留在 Map 里（内存泄漏，且一直占着
    // 「这条冷却还在」的语义）。这里每轮全表扫一遍，把过期的剔掉。
    pruneExpiredRecords()
    // 开关关着：**只做上面的清扫，不发任何探测**。定时器照常留着（清扫与自愈无关），
    // 所以关掉自愈不会连带停掉过期记录回收。
    if (!failedSelfHeal) return 0
    const d = todayKey()
    // 排序：先探快到期的（软有效期先到期的那条最需要被放行），再按失败时间早的。
    // 不用「失败次数少的先探」——失败次数多恰恰说明它反复坏过，先探它多半还是不通，
    // 白白占掉一轮探测机会。
    const candidates = failedList
      .filter(f => f.day === d && shouldSelfHeal(f))
      .sort((a, b) => (a.until ?? Number.MAX_SAFE_INTEGER) - (b.until ?? Number.MAX_SAFE_INTEGER)
        || (a.at ?? 0) - (b.at ?? 0))
    if (candidates.length === 0) return 0
    const target = candidates[0]
    const key = failKey(target.provider, target.model)
    selfHealLastProbe.set(key, Date.now())
    const recovered = await probeSelfHeal(target.provider, target.model)
    if (disposed) return 0
    if (!recovered) {
      // 探不通就**不动**它的失败记录：探测失败不加重它，也不延长它。
      ctx.logger.info(`[model-failover] 自愈探测 ${target.provider}/${target.model} 仍失败，保留当日失败记录`)
      return 0
    }
    // 通了：清掉这条失败记录，模型立刻回到候选。
    const provider = target.provider
    const model = target.model
    resetFailed(provider, model)
    clearTemporaryFailure(provider, model)
    ctx.logger.info(`[model-failover] 自愈探测 ${provider}/${model} 成功，已清除当日失败记录，模型重新参与路由`)
    return 1
  }

  /**
   * 探测一个模型是否还可用。
   *
   * 模型名有**多种写法**：失败记录里存的是失败当时的写法（可能是上游的
   * `DeepSeek-V4.1-Flash`），而上游此刻只认另一种（`deepseek-v4.1-flash`）。
   * 只用原样名去探，会得到「模型不存在」——自愈永远不成功，死锁没被打破。
   *
   * 所以这里按候选列表依次试：原样名 → 归一化名的常见写法变体。第一个能出字的
   * 就算恢复（顺便记住这个写法，下次直接用它）。
   *
   * @param {string} provider - provider id（失败记录里的路由身份）。
   * @param {string} model - model id（失败记录里的原样写法）。
   * @returns {Promise<boolean>} 探通则为 true。
   */
  async function probeSelfHeal(provider, model) {
    let llm
    try { llm = ctx.get('llm') } catch { return false }
    if (!llm || typeof llm.stream !== 'function') return false
    const route = liveProviderIdOf(provider)
    for (const candidate of modelNameCandidates(model)) {
      if (disposed) return false
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), SELF_HEAL_PROBE_TIMEOUT_MS)
      let ok = false
      try {
        const options = {
          provider: route,
          model: candidate,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
          maxTokens: 8,
          signal: controller.signal,
        }
        selfHealCallOptions.add(options)
        for await (const chunk of llm.stream(options)) {
          // 只要链路通、模型能出字就算恢复。
          if (chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta' || chunk?.type === 'tool-call-delta') {
            ok = true
            break
          }
        }
      } catch {
        ok = false
      } finally {
        clearTimeout(timer)
      }
      if (ok) {
        if (candidate !== model) {
          ctx.logger.info(`[model-failover] 自愈探测 ${provider}/${model} 改用写法「${candidate}」成功`)
        }
        return true
      }
    }
    return false
  }

  /**
   * 某个模型 id 的**候选写法**：原样名 + 归一化名的常见变体。
   *
   * 上游认哪个写法是它自己的事（TRAE 认小写、某些渠道认驼峰），插件只能挨个试。
   * 候选集刻意很小（最多 3 个）：挨个试意味着挨个打上游，试太多既慢又扰动账号池。
   *
   * @param {string} model - 原始写法。
   * @returns {string[]} 候选写法列表（去重、原样名在前）。
   */
  function modelNameCandidates(model) {
    const raw = String(model ?? '')
    const out = [raw]
    const push = (v) => { if (v && v !== raw && !out.includes(v)) out.push(v) }
    // 归一化名反推的常见写法：小写连字符、小写驼峰。
    const normalized = normalizeModel(raw)
    if (normalized !== '') {
      push(raw.toLowerCase())
      push(normalized)
      // `deepseek-v4.1-flash` → `deepseek-v4-1-flash`（点换连字符）
      push(raw.toLowerCase().replace(/\./g, '-'))
    }
    return out.slice(0, 3)
  }

  /**
   * 清扫已过期的临时失败与容量冷却。
   *
   * 这两张表原本只在**被读到**时才删过期项：一张几十个模型的表里，那些再也不被
   * 读到的过期记录会一直留着（内存缓慢增长，且「这条冷却还在」的语义一直挂着）。
   * 每分钟全表扫一遍就够了——表很小，扫起来几乎不花钱。
   *
   * @returns {number} 剔掉的条数。
   */
  function pruneExpiredRecords() {
    const now = Date.now()
    let removed = 0
    for (const [key, entry] of temporaryFailures) {
      if (now >= entry.until) { temporaryFailures.delete(key); removed++ }
    }
    for (const [key, entry] of capacityCooldowns) {
      if (now >= entry.until) { capacityCooldowns.delete(key); removed++ }
    }
    return removed
  }

  /**
   * 启动自愈巡检定时器。
   *
   * @returns {void}
   */
  function startSelfHeal() {
    if (selfHealTimer !== null) return
    selfHealTimer = setInterval(() => {
      if (disposed || selfHealRunning) return
      selfHealRunning = true
      void runSelfHealRound()
        .catch((e) => { ctx.logger.warn(`[model-failover] 自愈巡检失败：${e?.message ?? e}`) })
        .finally(() => { selfHealRunning = false })
    }, SELF_HEAL_INTERVAL_MS)
    // 定时器不该拖住进程退出。
    if (typeof selfHealTimer.unref === 'function') selfHealTimer.unref()
  }

  /* ==================== HTTP API ==================== */
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = []
    req.on('data', (chunk) => { size += chunk.length; if (size > 128 * 1024) { reject(new Error('body too large')); req.destroy(); return } chunks.push(chunk) })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
  function sendJson(res, status, body) {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  }

  /**
   * 分组上的局域网字段：别名（空白 = 用分组名）与该组的单独开关。
   *
   * 只处理请求体里出现过的键：PUT 只带 models 时不该把用户先前设的别名抹掉。
   * 别名必须唯一——网关按 model 字段找路由，两条路由同名就等于有一条永远打不到；
   * 因此重名时拒绝保存并回清楚原因，而不是悄悄覆盖。
   *
   * @param {object} group - 已存在的分组对象（就地修改）。
   * @param {object} body - 请求体。
   * @returns {void}
   */
  function applyLanFields(group, body) {
    if ('lanAlias' in body) {
      const alias = typeof body.lanAlias === 'string' ? body.lanAlias.trim() : ''
      if (alias) group.lanAlias = alias.slice(0, 120)
      else delete group.lanAlias
    }
    if ('lanEnabled' in body) {
      if (body.lanEnabled === true) group.lanEnabled = true
      else delete group.lanEnabled
    }
  }

  /**
   * 该分组的局域网别名是否与别的分组撞名（含「别名 vs 对方的别名或分组名」）。
   * @param {string} groupId - 正在保存的分组 id（新建时传空串）。
   * @param {string} name - 正在保存的分组名。
   * @param {string} alias - 正在保存的别名（空 = 用分组名）。
   * @returns {string|null} 撞上的那条路由名；不冲突为 null。
   */
  function lanAliasConflict(groupId, name, alias) {
    const mine = alias || String(name ?? '')
    if (!mine) return null
    for (const other of groups) {
      if (other.id === groupId) continue
      if (!lanGroupOpen(other)) continue
      const theirs = lanAliasOf(other)
      if (theirs === mine || String(other.name) === mine) return mine
    }
    return null
  }

  /**
   * 校验星期集合：0=周日 … 6=周六，去重升序。
   *
   * 非数组、含非整数、含越界值一律返回 null（调用方据此丢弃这一项而不是存半份）。
   * 空数组是合法值——它表示「不按星期筛」，与缺省同义。
   *
   * @param {unknown} raw - 原始值。
   * @returns {number[]|null} 规整后的星期数组，或 null。
   */
  function weekdaysOf(raw) {
    if (!Array.isArray(raw)) return null
    const out = []
    for (const v of raw) {
      const n = Number(v)
      if (!Number.isInteger(n) || n < 0 || n > 6) return null
      if (!out.includes(n)) out.push(n)
    }
    return out.sort((a, b) => a - b)
  }

  function normalizeModels(list) {
    return (list || []).map(m => {
     const entry = {
        provider: String(m.provider ?? m.providerId ?? ''),
        model: String(m.model ?? m.modelId ?? ''),
        priority: m.priority !== undefined && m.priority !== null && m.priority !== '' ? Number(m.priority) : 99,
        // 同优先级下的权重（分配份额）：正整数才认，缺省与非法都按 1。
        // 与 priority 是两回事——priority 管分层先后，weight 只管同层内部怎么分。
        weight: (Number.isInteger(Number(m.weight)) && Number(m.weight) > 0) ? Number(m.weight) : 1,
      }
      // 思考强度（reasoning effort）：空/未定义 = 跟随模型默认；否则存字符串 id
      if (m.effort !== undefined && m.effort !== null && m.effort !== '') entry.effort = String(m.effort)
      // 路由时间闸门：可配多组，每组 = 多个每日时段 + 生效星期 + 模式 + 启用开关。
      //   · 空 = 全天候参与；
      //   · mode 'allow' 只有落在时段内才可路由，'deny' 落在时段内不可路由；
      //   · 一组至少要有一个合法时段，否则整组丢弃（黑名单组没有时段会整天禁用）；
      //   · 星期是每组的作用域，判定全在 routable()，这里只做存值校验。
      // 旧形态（单时段 from/to、多段 windows + 共享 weekdays）折算成一组。
      // ⚠️ Number(null) === 0 且 Number.isInteger(0) 为真，直接把 /status 回传的
      // null 当小时用会把模型写成「只有 0 点可用」。必须先挡掉 null/undefined/''。
      const hourOf = (v) => {
        if (v === null || v === undefined || v === '') return null
        const n = Number(v)
        return Number.isInteger(n) && n >= 0 && n <= 23 ? n : null
      }
      const windowOf = (raw) => {
        if (!raw || typeof raw !== 'object') return null
        const from = hourOf(raw.from); const to = hourOf(raw.to)
        return from === null || to === null ? null : { from, to }
      }
      const rawGates = (() => {
        if (Array.isArray(m.gates)) return m.gates
        const wins = (Array.isArray(m.windows) ? m.windows : ((m.from !== undefined || m.to !== undefined) ? [m] : []))
          .map(windowOf).filter(w => w !== null)
        return wins.length > 0 ? [{ windows: wins, weekdays: m.weekdays, mode: 'allow' }] : []
      })()
      const gates = rawGates
        .map(g => {
          if (!g || typeof g !== 'object') return null
          // 每组可含多段：windows 是数组；旧的单时段 { from, to } 折成一段。
          const list = Array.isArray(g.windows)
            ? g.windows
            : ((g.from !== undefined || g.to !== undefined) ? [{ from: g.from, to: g.to }] : [])
          const wins = list.map(windowOf).filter(w => w !== null)
          if (wins.length === 0) return null
          const wd = weekdaysOf(g.weekdays)
          return {
            windows: wins.slice(0, 12),
            // 生效星期（0=周日 … 6=周六）。缺省与空数组都表示「每天生效」，
            // 所以空数组不存——存了也只是多一个恒真的判断，还会让界面摘要以为配过。
            weekdays: (wd !== null && wd.length > 0) ? wd : null,
            mode: g.mode === 'deny' ? 'deny' : 'allow',
            enabled: g.enabled !== false,
          }
        })
        .filter(g => g !== null)
      if (gates.length > 0) entry.gates = gates.slice(0, 12)
      // 注意：并发上限不在这里。它是模型的属性（见 modelConcurrency 表），
      // 由 POST /model-concurrency 单独维护；旧数据里残留的 entry.concurrency 会被丢弃。
      // 禁用：用户显式把这个模型挡在路由之外，与「当日失败」互不覆盖——
      // 失败是运行时结论（到点自动过期、成功一轮自动恢复），禁用是用户决定（只由用户解除）。
      if (m.disabled === true) entry.disabled = true
      return entry
    }).filter(m => m.provider && m.model)
  }

  const handleApi = async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const path = url.pathname.replace(/\/+$/, '') || '/'

    if (path === `${API_PATH}/status` && req.method === 'GET') {
      // 读之前先对一遍占位是否还活着：漏掉的占位只会在下一次读取时被补收。
      reapStaleHolds()
      sendJson(res, 200, {
        groups: groups.map(g => ({
          id: g.id, name: g.name, enabled: g.enabled,
          // 局域网路由名与每组的开放开关：别名缺省为 null（等于用分组名）
          lanAlias: typeof g.lanAlias === 'string' ? g.lanAlias : null,
          lanEnabled: g.lanEnabled === true,
          // 同优先级选择模式：顺序 / 轮询 / 加权。未设置时为 null（运行时按顺序）
          mode: (g.mode === 'roundrobin' || g.mode === 'weighted') ? g.mode : null,
          models: g.models.map(m => ({
            provider: m.provider, model: m.model, priority: m.priority ?? 99, weight: m.weight ?? 1, effort: m.effort ?? null,
            // 时间闸门：多组，每组 = 多个时段 / 生效星期 / 模式（白名单或黑名单）/ 启用开关
            gates: (Array.isArray(m.gates) ? m.gates : []).map(g => ({
              windows: (Array.isArray(g.windows) ? g.windows : []).map(w => ({ from: w.from, to: w.to })),
              weekdays: Array.isArray(g.weekdays) && g.weekdays.length > 0 ? g.weekdays : null,
              mode: g.mode === 'deny' ? 'deny' : 'allow',
              enabled: g.enabled !== false,
            })),
            disabled: m.disabled === true, failed: isFailed(m.provider, m.model),
            // 临时失败（bili 限流闸门等）：非 null 表示它此刻被上游要求退避，到期自动恢复
            temporaryFailure: (() => {
              const tf = temporaryFailureOf(m.provider, m.model)
              return tf === null ? null : { until: tf.until, code: tf.code, reason: tf.reason }
            })(),
            // 生效的并发上限（含 defaultConcurrency）；null = 不限。
            // 想区分「显式配置」与「跟随默认」，查顶层的 modelConcurrency。
            concurrency: (() => {
              const limit = concurrencyLimitOf(m.provider, m.model)
              return limit > 0 ? limit : null
            })(),
            // 用户写死的那个数（不含 defaultConcurrency）；null = 跟随默认。
            //
            // 界面回显输入框时**必须**用它，不能自己拿 `provider/原文模型名` 去顶层
            // modelConcurrency 里查：那张表的键是路由身份 + 归一化模型名（见 rowKeyOf），
            // 界面按原文查只会命中旧版留下的另一种写法，于是同一个模型读出两个数——
            // 用户报的「输入 5、配置也成了 5，回头又跳回 20」就是这个。
            concurrencyExplicit: explicitConcurrencyOf(m.provider, m.model),
            inflight: inflightByModel.get(routeKeyOf(inflightByModel, m.provider, m.model)) ?? 0,
            // 并发冷却现场：非 null 表示它此刻因并发被临时挡在路由之外，到期自动恢复
            capacityCooldown: (() => {
              const cd = capacityCooldownOf(m.provider, m.model)
              return cd === null ? null : { until: cd.until, reason: cd.reason }
            })(),
          })),
        })),
        // key 是这条记录的**路由身份**（带插件前缀）。provider 保留记账时的写法，两者在
        // 裸名条目上可能不同；界面要区分两条同名路由时按 key 比，别按 provider 猜。
        failed: failedList.filter(f => f.day === todayKey()).map(f => ({
          key: f.key, provider: f.provider, model: f.model, count: f.count,
          code: f.code ?? null, reason: f.reason ?? null, at: f.at ?? null,
          // until：这条失败记录还挡到什么时候。null = 额度耗尽那类要人工介入的失败，
          // 一直挡到日界；数字 = 到期自动回到候选（软有效期，见 isFailureRecordLive）。
          until: f.until === undefined ? null : (f.until ?? null),
          // live：此刻是否还在挡住。已过期的记录不再列进「当前不可用」。
          live: isFailureRecordLive(f),
        })),
        // 临时失败（bili 限流闸门等）：带到期时刻，到点自动从列表消失。与当日失败分开展示，
        // 因为「等 10 分钟」和「等明天」是两件完全不同的事，混在一张表里会误导处置。
        temporaryFailures: listTemporaryFailures().map(e => ({
          provider: e.provider, model: e.model, code: e.code, reason: e.reason, at: e.at, until: e.until,
        })),
        allModels: getAllModels(),
        sessionGroups: [...sessionBindings.entries()].map(([sessionId, b]) => ({ sessionId, groupId: b.groupId, mode: b.mode })),
        defaultBinding: defaultBinding ? { groupId: defaultBinding.groupId, mode: defaultBinding.groupId ? defaultBinding.mode : null } : null,
        activeModels: [...overrides.entries()].map(([sessionId, m]) => ({ sessionId, provider: m.provider, model: m.model, effort: m.effort ?? null })),
        settings,
        // 生效的「当日失败」日界线（北京时间）：界面按这两个字段显示与编辑。
        // 小时单独给一份是为了兼容只读 failResetHour 的旧客户端。
        failResetHour: failResetAt.hour,
        failResetMinute: failResetAt.minute,
        // config 里的出厂值：界面据此说明「当前是跟随 config 还是被改过」
        configFailResetHour,
        configFailResetMinute,
        // 账号换号总开关：false 时失败一律走分组路由换模型，池与积分完全不碰
        ofmAccountHandoff,
        // 会话没跑完就收尾时换模型（输出上限/病态重复等退化类）：开关 + 退化模型的冷却时长
        ofmSwitchOnTurnEnd,
        // 「当日失败」自动自愈（后台探测巡检）的生效开关与 config 出厂值
        failedSelfHeal,
        configFailedSelfHeal,
        // 软有效期的生效值（毫秒）：缺省 0 = 无软有效期，失败一律挡到日界
        softFailTtlMs,
        // 「在跑的请求正常收尾就自愈」模式的生效开关与 config 出厂值
        inflightSuccessSelfHeal,
        configInflightSuccessSelfHeal,
        ofmDegenerateCooldownMs,
        ofmHandoffExcludeProviders: [...ofmHandoffExcludedProviders],
        // 积分感知换号：开关、超时、缓存时长，以及最近一次读到的账号积分现场
        ofmCreditSkip,
        ofmCreditProbeTimeoutMs,
        ofmCreditCacheMs,
        creditBalances: [...creditBalanceCache.entries()].map(([provider, snap]) => ({
          provider, at: snap.at,
          accounts: snap.accounts === null ? null : snap.accounts.map(a => ({ accountId: a.accountId, total: a.total })),
        })),
        // 压缩旁路现场：bili 生效时哪些模型注定拿不到压缩、哪些会话正跑在这种链路上
        compressionGuard: describeCompressionGuard(),
        // 实际加载的宿主文件名（确认改完的代码有没有生效）
        pluginFile: PLUGIN_FILE,
        hostVersion: HOST_VERSION,
        // qoder 压缩 shim：截获 prepareInfer 的明文请求 + 经 bili 转发回来的压缩结果
        qoderShim: { ...describeQoderShim(), registryProbe: shimRegistryProbe, startError: shimStartError },
        // connect-qoder 图片预算补丁：哪些 qoder profile 补了 requestImageBudgetCount / maxImageBytes
        qoderImageBudget: qoderImageBudgetHandle === null ? { enabled: false } : qoderImageBudgetHandle.status(),
        // trae 压缩 shim：接管了哪些 adapter、压缩前后正文变化、回程重建情况
        traeShim: describeTraeShim(),
        // 豆包压缩 shim：接管、压缩比、回程原文是否取到
        doubaoShim: describeDoubaoShim(),
        // Anthropic 协议兼容层：接管了哪些 adapter、压缩是否真的发生、还原回退次数
        // （minimaxShim 是它的旧键，同一份现场）
        anthropicShim: describeMinimaxShim(),
        minimaxShim: describeMinimaxShim(),
        // CodeArts 凭据镜像：谁被镜像到哪几个 ref、上次成功/失败在什么时候
        resignBridge: describeResignBridge(),
        // 局域网转发：监听地址、可复制给客户端的 baseUrl、各路由累计与最近请求
        lanGateway: describeLanGateway(),
        // 分组前端：是否在监听、端口、启动失败原因
        groupFront: describeGroupFront(),
        // bili 多实例池：接管了哪个端口、几个 lane 活着、粘性表与分流计数
        biliPool: await describeBiliPool(),
        // codearts 自救是否具备执行条件：loader 可见 + 找得到运行中的条目。
        // 这两项缺一就先在这里暴露出来，而不是等真失败时才发现救不了。
        codeartsSelfHeal: await describeCodeartsSelfHeal(),
        failureLog: failureLog.slice(-10).reverse(),
        // 自愈巡检现场：跑了没有、上次探了哪个模型、上次探通没有。
        // 界面据此说明「失败记录会在探通后自动放行」，不必等日界。
        selfHeal: {
          // 生效值：开关关着时即使定时器还在（它只负责清扫过期记录）也算没开。
          enabled: failedSelfHeal && selfHealTimer !== null,
          intervalMs: SELF_HEAL_INTERVAL_MS,
          minIntervalMs: SELF_HEAL_MIN_INTERVAL_MS,
          pending: failedList.filter(f => f.day === todayKey() && shouldSelfHeal(f)).length,
          lastProbe: [...selfHealLastProbe.entries()].slice(-10).map(([key, at]) => ({ key, at })),
        },
        // 生效的默认并发上限（0 = 不限）；设置入口见 settings.defaultConcurrency
        defaultConcurrency,
        // config 里的出厂值：界面据此说明「当前是跟随 config 还是被改过」
        configDefaultConcurrency,
        // 按模型显式配置的并发上限（没配的模型不出现在这里，跟随 defaultConcurrency）
        modelConcurrency: Object.fromEntries(modelConcurrency),
        concurrencyQueueTimeoutMs,
        capacityCooldownMs,
        capacitySwitchRevertMs,
        // 因并发被临时换走的会话：provider/model 是**原模型**，看板与排障用
        capacitySwitches: [...capacitySwitches.entries()].map(([sessionId, s]) => ({
          sessionId, provider: s.provider, model: s.model, at: s.at,
        })),
        capacityCooldowns: [...capacityCooldowns.entries()]
          .filter(([, cd]) => cd.until > Date.now())
          .map(([key, cd]) => ({ key, until: cd.until, reason: cd.reason })),
      })
      return
    }

    /* ----- 免费渠道推荐：装了什么、要不要我装 ----- */
    if (path === `${API_PATH}/free-channels` && req.method === 'GET') {
      sendJson(res, 200, await describeFreeChannels())
      return
    }
    if (path === `${API_PATH}/free-channels/install` && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}')
      const outcome = await installFreeChannel(typeof body?.id === 'string' ? body.id : '')
      sendJson(res, outcome.ok ? 200 : 409, outcome)
      return
    }

    /* ----- 数据看板：各模型的首字延迟与输出速度 ----- */
    if (path === `${API_PATH}/metrics` && req.method === 'GET') {
      reapStaleHolds()
      // 日期筛选：`since` / `until` 为 YYYY-MM-DD（按北京时间整天，两端包含）。
      // 在北京时间上取自然日，与「当日失败」的日界线口径一致；筛选在这里做，
      // 因为缓冲区只有最近 N 条样本，界面拿不到被裁掉的更早数据。
      const parseDay = (raw, endOfDay) => {
        if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined
        // 北京时间 00:00:00 / 23:59:59.999 对应 UTC 前一天 16:00
        const start = Date.parse(`${raw}T00:00:00+08:00`)
        if (!Number.isFinite(start)) return undefined
        return endOfDay ? start + 86_400_000 - 1 : start
      }
      const since = parseDay(url.searchParams.get('since'), false)
      const until = parseDay(url.searchParams.get('until'), true)
      const window = since === undefined && until === undefined ? undefined : { since, until }
      // 只列出「分组里出现过的」模型，避免把宿主里几百个模型全塞给界面。
      //
      // 一行 = **一条路由 + 一个模型**，不是「一个分组成员」。同一条路由同一个模型
      // 出现在两个分组里（很常见：通用组 + DeepSeek 专项组）时，闸门、失败表、采样桶
      // 都只有一份，所以看板也只该有一行；分成两行会让同一批样本被算两次，看起来
      // 像是「两个模型各自跑了一半」。
      //
      // 反之，同名但不同插件的两条路由（caa-minimax 与 ofm-minimax）是两批账号、
      // 两条链路，**必须各占一行**——这正是用户报的那个「看板两个模型没分开」。
      // 去重键因此是 rowKeyOf：它把裸名条目解析成它实际指向的那条路由，再按路由身份去重。
      const rows = []
      /** failKey -> 该行所属的全部分组 {id, name}（按 groups 的先后顺序） */
      const rowGroups = new Map()
      // 同一时刻的读数喂给所有行：一屏里的「总速度」必须是同一瞬间快照，
      // 否则逐行取 now 会让先算的行比后算的行早几毫秒，同一份响应自相矛盾。
      const sampledAt = Date.now()
      for (const g of groups) {
        for (const m of g.models || []) {
          const key = rowKeyOf(m.provider, m.model)
          const own = rowGroups.get(key)
          if (own !== undefined) {
            // 已经有一行：只补记它还在哪些分组里（同一渠道同一模型的样本不分家）。
            // 同一分组里重复登记的同一条（历史数据）不重复计数。
            if (!own.some(x => x.id === g.id)) own.push({ id: g.id, name: g.name })
            continue
          }
          rowGroups.set(key, [{ id: g.id, name: g.name }])
          const stats = speedStatsOf(routeKeyOf(speedSamples, m.provider, m.model), window)
          const limit = concurrencyLimitOf(m.provider, m.model)
          const cooldown = capacityCooldownOf(m.provider, m.model)
          rows.push({
            provider: m.provider,
            model: m.model,
            // priority 与 groupName 一起给，界面才能按「分组 → 优先级」排序；
            // groupNames 是这一行所属的全部分组，界面显示它被哪些分组共用。
            priority: m.priority ?? 99,
            effort: m.effort ?? null,
            groupId: g.id,
            groupName: g.name,
            ...stats,
            // 活跃区间合计速度：该模型这批在跑请求（各自已吐出过增量）在同一区间里的
            // 总 token/s（见 liveSpeedOf）；没有请求在产出时为 null（空着比写 0 诚实——
            // 0 会被读成「在跑但卡住了」）。与上面的 tpsP50/tpsP90 是不同的量：那两条是
            // 已完成调用的历史分位数，这条跟着「进行中」涨落。
            aggregateTps: liveSpeedOf(routeKeyOf(liveRequests, m.provider, m.model), sampledAt),
            concurrency: limit > 0 ? limit : null,
            // 显式配置（不含默认值）：界面拿它在「并发」列回显输入框，与写入口同一把钥匙
            concurrencyExplicit: explicitConcurrencyOf(m.provider, m.model),
            inflight: inflightByModel.get(routeKeyOf(inflightByModel, m.provider, m.model)) ?? 0,
            // 等槽位中的请求数：闸门自己不再排队，这个数只在「整组都满、正在等这个
            // 模型的槽位释放」时才不为 0（见 routeAfterModelFailure 的那条等待）。
            queued: (waitingByModel.get(routeKeyOf(waitingByModel, m.provider, m.model)) ?? []).length,
            failed: isFailed(m.provider, m.model),
            disabled: m.disabled === true,
            // 临时失败到期时刻：界面据此显示「限流退避中，约 Ns 后自动恢复」
            temporaryUntil: temporaryFailureOf(m.provider, m.model)?.until ?? null,
            capacityUntil: cooldown === null ? null : cooldown.until,
            capacityReason: cooldown === null ? null : cooldown.reason,
            // 是否有会话正被从这个模型临时换走
            // providerEquals：capacitySwitches 里的 provider 可能带前缀，分组条目是裸名
            switchedAway: [...capacitySwitches.values()].some(s => providerEquals(s.provider, m.provider) && s.model === m.model),
          })
        }
      }
      // 收尾：把每行所属的全部分组摊平成 rowGroups 顺序的 groupNames，
      // 并把 groups 数组留给界面（它要显示「渠道+模型被哪些分组共用」）。
      for (const row of rows) {
        const list = rowGroups.get(rowKeyOf(row.provider, row.model)) ?? []
        row.groups = list
        row.groupNames = list.map(x => x.name)
      }
      sendJson(res, 200, {
        rows,
        // 与各行 aggregateTps 用的是同一个时刻，界面才能拿它做「几秒前」的基准
        sampledAt,
        // 采样不设条数上限：界面据 sampleLimit === null 说明「保留全部历史」
        sampleLimit: null,
        // 筛选回显：界面据此知道结果对应哪个区间，而不是只信本地状态
        window: { since: url.searchParams.get('since') || null, until: url.searchParams.get('until') || null },
        defaultConcurrency,
        concurrencyQueueTimeoutMs,
        capacityCooldownMs,
      })
      return
    }

    if (path === `${API_PATH}/debug/sessions` && req.method === 'GET') {
      const agentsService = ctx.get('agents')
      const live = agentsService?.list?.() ?? []
      sendJson(res, 200, {
        liveAgents: live.map(a => ({
          id: String(a.id),
          origin: a.session?.header?.origin ?? null,
          parentSession: a.session?.header?.parentSession ? String(a.session.header.parentSession) : null,
          provider: a.options?.provider ?? null,
          model: a.options?.model ?? null,
          override: overrides.has(String(a.id)) ? overrides.get(String(a.id)) : null,
          ownBinding: sessionBindings.get(String(a.id)) ?? null,
          effectiveBinding: (() => {
            const eff = effectiveBinding(a.session)
            return eff ? { groupId: eff.binding.groupId, mode: eff.binding.mode, viaSessionId: eff.viaSessionId, inherited: eff.inherited } : null
          })(),
          headerKeys: Object.keys(a.session?.header ?? {}),
        })),
        bindingsCount: sessionBindings.size,
        overridesCount: overrides.size,
      })
      return
    }

    if (path === `${API_PATH}/debug/status-log` && req.method === 'GET') {
      const limitRaw = Number(url.searchParams.get('limit'))
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, STATUS_LOG_LIMIT) : 80
      const sessionFilter = url.searchParams.get('sessionId')
      const rows = sessionFilter ? statusLog.filter(e => e.sessionId === sessionFilter) : statusLog
      sendJson(res, 200, {
        total: statusSeq,
        pendingContinuations: [...pendingContinuations.keys()],
        entries: rows.slice(-limit),
        listeners: describeStatusListeners(),
      })
      return
    }

    if (path === `${API_PATH}/settings` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (typeof body.dialogMode === 'boolean') settings.dialogMode = body.dialogMode
        // failResetAt：设置页与弹窗里的「失败整体重置时刻」。null = 清掉覆盖、回落
        // config 的出厂值。改完立刻生效：todayKey() 每次都按 failResetAt 现算，
        // 所以不必重启宿主，也不需要迁移已有的失败记录——旧记录按新的日界线重算
        // 「是不是今天」，落在旧日界里的自然过期。
        if ('failResetAt' in body) {
          const raw = body.failResetAt
          if (raw === null || raw === '') {
            settings.failResetAt = null
            failResetAt = { hour: configFailResetHour, minute: configFailResetMinute }
            ctx.logger.info(`[model-failover] 「当日失败」日界线改为跟随 config（${failResetAt.hour}:${String(failResetAt.minute).padStart(2, '0')}）`)
          } else {
            const normalized = normalizeFailResetAt(raw)
            if (normalized === null) {
              sendJson(res, 400, { ok: false, error: 'failResetAt 需为 {hour:0..23, minute:0..59}，或 null 表示跟随 config' })
              return
            }
            settings.failResetAt = normalized
            failResetAt = normalized
            ctx.logger.info(`[model-failover] 「当日失败」日界线设为北京时间 ${normalized.hour}:${String(normalized.minute).padStart(2, '0')}`)
          }
        }
        // metricsSort：看板表头排序的持久化。显式传 null 表示「回到默认序」，
        // 也是合法的保存动作，所以用 `in` 判断而不是 truthy 判断。
        if ('metricsSort' in body) settings.metricsSort = normalizeMetricsSort(body.metricsSort)
        // defaultConcurrency：界面上的「默认并发」。null / '' = 清掉覆盖，回落 config
        // 的出厂值；0 是合法值（不限），所以必须用 `in` 判断、单独校验，不能靠 truthy。
        if ('defaultConcurrency' in body) {
          const raw = body.defaultConcurrency
          if (raw === null || raw === '') {
            settings.defaultConcurrency = null
            defaultConcurrency = configDefaultConcurrency
            ctx.logger.info(`[model-failover] 默认并发改为跟随 config（${configDefaultConcurrency === 0 ? '不限' : configDefaultConcurrency}）`)
          } else {
            const n = Number(raw)
            if (!Number.isInteger(n) || n < 0 || n > 999) {
              sendJson(res, 400, { ok: false, error: 'defaultConcurrency 需为 0..999 的整数（0 = 不限），或 null / 留空表示跟随 config' })
              return
            }
            settings.defaultConcurrency = n
            defaultConcurrency = n
            ctx.logger.info(`[model-failover] 默认并发设为 ${n === 0 ? '不限' : n}`)
          }
        }
        // 账号换号：null = 跟随 config 的出厂值（默认关闭）。改完立刻生效——
        // 每次失败都会重读 ofmAccountHandoff，不需要重启宿主。
        if ('ofmAccountHandoff' in body) {
          const raw = body.ofmAccountHandoff
          if (raw === null) {
            settings.ofmAccountHandoff = null
            ofmAccountHandoff = configAccountHandoff
          } else if (typeof raw === 'boolean') {
            settings.ofmAccountHandoff = raw
            ofmAccountHandoff = raw
          } else {
            sendJson(res, 400, { ok: false, error: 'ofmAccountHandoff 需为布尔值，或 null 表示跟随 config' })
            return
          }
          ctx.logger.info(`[model-failover] 账号换号：${ofmAccountHandoff ? '开' : '关'}${settings.ofmAccountHandoff === null ? '（跟随 config）' : ''}`)
        }
        // 会话没跑完就换模型（退化类失败：输出撞上限、病态重复）：null = 跟随 config 的出厂值
        // （默认开）。改完立刻生效——每次收尾判定都重读这个变量。
        if ('ofmSwitchOnTurnEnd' in body) {
          const raw = body.ofmSwitchOnTurnEnd
          if (raw === null) {
            settings.ofmSwitchOnTurnEnd = null
            ofmSwitchOnTurnEnd = configSwitchOnTurnEnd
          } else if (typeof raw === 'boolean') {
            settings.ofmSwitchOnTurnEnd = raw
            ofmSwitchOnTurnEnd = raw
          } else {
            sendJson(res, 400, { ok: false, error: 'ofmSwitchOnTurnEnd 需为布尔值，或 null 表示跟随 config' })
            return
          }
          ctx.logger.info(`[model-failover] 会话收尾换模型：${ofmSwitchOnTurnEnd ? '开' : '关'}${settings.ofmSwitchOnTurnEnd === null ? '（跟随 config）' : ''}`)
        }
        // 「当日失败」自动自愈（后台探测巡检）：null = 跟随 config 的出厂值（默认关闭）。
        // 改完立刻生效——巡检每轮都重读 failedSelfHeal，不需要重启宿主。
        // 手动「立即探测并放行」不受这个开关影响：那是用户显式点出来的。
        if ('failedSelfHeal' in body) {
          const raw = body.failedSelfHeal
          if (raw === null) {
            settings.failedSelfHeal = null
            failedSelfHeal = configFailedSelfHeal
          } else if (typeof raw === 'boolean') {
            settings.failedSelfHeal = raw
            failedSelfHeal = raw
          } else {
            sendJson(res, 400, { ok: false, error: 'failedSelfHeal 需为布尔值，或 null 表示跟随 config' })
            return
          }
          ctx.logger.info(`[model-failover] 失败模型自动自愈：${failedSelfHeal ? '开' : '关'}${settings.failedSelfHeal === null ? '（跟随 config）' : ''}`)
        }
        // 「在跑的请求正常收尾就自愈」：null = 跟随 config 的出厂值（默认开）。
        // 改完立刻生效——流收尾时实时读 inflightSuccessSelfHeal，不需要重启宿主。
        if ('inflightSuccessSelfHeal' in body) {
          const raw = body.inflightSuccessSelfHeal
          if (raw === null) {
            settings.inflightSuccessSelfHeal = null
            inflightSuccessSelfHeal = configInflightSuccessSelfHeal
          } else if (typeof raw === 'boolean') {
            settings.inflightSuccessSelfHeal = raw
            inflightSuccessSelfHeal = raw
          } else {
            sendJson(res, 400, { ok: false, error: 'inflightSuccessSelfHeal 需为布尔值，或 null 表示跟随 config' })
            return
          }
          ctx.logger.info(`[model-failover] 在跑请求正常收尾即自愈：${inflightSuccessSelfHeal ? '开' : '关'}${settings.inflightSuccessSelfHeal === null ? '（跟随 config）' : ''}`)
        }
        // CodeArts 凭据镜像：开关与同步间隔。null = 跟随 config 的出厂值。
        // 改完立刻 reconfigure，不必重启宿主 —— 这是「AK 轮换窗口尽量短」的前提。
        let resignChanged = false
        if ('resignBridgeEnabled' in body) {
          const raw = body.resignBridgeEnabled
          if (raw === null) settings.resignBridgeEnabled = null
          else if (typeof raw === 'boolean') settings.resignBridgeEnabled = raw
          else { sendJson(res, 400, { ok: false, error: 'resignBridgeEnabled 需为布尔值，或 null 表示跟随 config' }); return }
          resignChanged = true
        }
        if ('resignBridgeIntervalSeconds' in body) {
          const raw = body.resignBridgeIntervalSeconds
          if (raw === null || raw === '') settings.resignBridgeIntervalSeconds = null
          else {
            const n = Number(raw)
            if (!Number.isInteger(n) || n < 10 || n > 3600) {
              sendJson(res, 400, { ok: false, error: 'resignBridgeIntervalSeconds 需为 10..3600 的整数秒，或 null / 留空表示跟随 config' })
              return
            }
            settings.resignBridgeIntervalSeconds = n
          }
          resignChanged = true
        }
        if (resignChanged && resignBridgeHandle !== null) {
          const eff = resignEffectiveSettings()
          const st = resignBridgeHandle.reconfigure({ enabled: eff.enabled, intervalSeconds: eff.intervalSeconds })
          ctx.logger.info(`[model-failover] codearts 凭据镜像：${st.enabled ? '开' : '关'}，每 ${st.intervalSeconds} 秒同步一次`)
        }
        saveSettings()
        sendJson(res, 200, { ok: true, settings })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    /* ----- 局域网转发：总开关、端口、立即重启 ----- */
    if (path === `${API_PATH}/lan-gateway` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        let changed = false
        if ('enabled' in body) {
          if (typeof body.enabled !== 'boolean') { sendJson(res, 400, { ok: false, error: 'enabled 需为布尔值' }); return }
          settings.lanEnabled = body.enabled
          changed = true
        }
        if ('port' in body) {
          const raw = body.port
          if (raw === null || raw === '') settings.lanPort = null
          else {
            const n = Number(raw)
            if (!Number.isInteger(n) || n < 1 || n > 65535) { sendJson(res, 400, { ok: false, error: 'port 需为 1..65535 的整数' }); return }
            settings.lanPort = n
          }
          changed = true
        }
        if (body.restart === true) changed = true
        if (!changed) { sendJson(res, 200, { ok: true, lanGateway: describeLanGateway() }); return }
        // 端口变了要换套接字；只是开关或强制重启则停下再按当前设置起——
        // 同一端口重启时网关内部会接管旧套接字，调用方看不到闪断。
        await stopLanGatewayNow()
        saveSettings()
        if (lanEffective().enabled) await startLanGatewayNow()
        sendJson(res, 200, { ok: true, lanGateway: describeLanGateway() })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    /* ----- 分组前端：总开关、端口、立即启停 ----- */
    if (path === `${API_PATH}/group-front` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        let changed = false
        if ('enabled' in body) {
          if (typeof body.enabled !== 'boolean') { sendJson(res, 400, { ok: false, error: 'enabled 需为布尔值' }); return }
          settings.groupFront = body.enabled
          changed = true
        }
        if ('port' in body) {
          const raw = body.port
          if (raw === null || raw === '') settings.groupFrontPort = null
          else {
            const n = Number(raw)
            if (!Number.isInteger(n) || n < 1 || n > 65535) { sendJson(res, 400, { ok: false, error: 'port 需为 1..65535 的整数' }); return }
            settings.groupFrontPort = n
          }
          changed = true
        }
        if ('route' in body) {
          if (typeof body.route !== 'boolean') { sendJson(res, 400, { ok: false, error: 'route 需为布尔值' }); return }
          settings.groupFrontRoute = body.route
          // 接管开关是每次选模型时现读的，不需要重启前端：只改它就立刻生效。
          saveSettings()
          if (!('enabled' in body) && !('port' in body) && body.restart !== true) {
            sendJson(res, 200, { ok: true, groupFront: describeGroupFront() }); return
          }
        }
        if (body.restart === true) changed = true
        if (!changed) { sendJson(res, 200, { ok: true, groupFront: describeGroupFront() }); return }
        // 端口变了要换套接字；只是开关则停下再按当前设置起——同一端口由模块内部接管，调用方看不到闪断。
        await stopGroupFrontNow()
        saveSettings()
        if (groupFrontEffective().enabled) await startGroupFrontNow()
        sendJson(res, 200, { ok: true, groupFront: describeGroupFront() })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    /* ----- 局域网转发：访问令牌（读取 / 重置） ----- */
    //
    // 令牌是局域网端口的唯一凭据，所以它单独一条路由、只走宿主鉴权（这个 API 前缀
    // 在 webServer 的鉴权之后）。GET 返回当前令牌供界面复制；POST 重置并让在跑的
    // 网关立刻认新值——旧令牌当场失效，不用重启插件。
    if (path === `${API_PATH}/lan-gateway/token` && req.method === 'GET') {
      sendJson(res, 200, { ok: true, token: lanTokenValue(), authRequired: true, corsOrigin: lanCorsOrigin, tokenFile: lanTokenFile })
      return
    }
    if (path === `${API_PATH}/lan-gateway/token` && req.method === 'POST') {
      try {
        const token = resetLanToken()
        // 正在监听时按新令牌热替换同一套接字：调用方看不到闪断，旧令牌立即 401。
        if (lanHandle !== null) await startLanGatewayNow()
        sendJson(res, 200, { ok: true, token, authRequired: true, corsOrigin: lanCorsOrigin, lanGateway: describeLanGateway() })
      } catch (e) { sendJson(res, 500, { ok: false, error: String(e) }) }
      return
    }
    /* ----- bili 多实例池：开关、实例数、端口、状态目录（改完立刻重建） ----- */
    //
    // 与局域网网关同一套写法：设置页写 settings.json（null = 跟随 config），
    // 然后停旧起新。重建而不是热改的理由见 restartBiliPoolNow。
    if (path === `${API_PATH}/bili-pool` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        let changed = false
        /** 统一的取值校验：null / 空串 = 跟随 config。 */
        const takeInt = (key, min, max, label) => {
          const raw = body[key]
          if (raw === null || raw === '') {
            settings[key] = null
            return true
          }
          const n = Number(raw)
          if (!Number.isInteger(n) || n < min || n > max) {
            sendJson(res, 400, { ok: false, error: `${key} 需为 ${min}..${max} 的整数，或 null / 留空表示跟随 config` })
            return false
          }
          settings[key] = n
          return true
        }
        if ('enabled' in body) {
          if (body.enabled !== null && typeof body.enabled !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'enabled 需为布尔值，或 null 表示跟随 config' })
            return
          }
          settings.biliPool = body.enabled
          changed = true
        }
        if ('sharedStore' in body) {
          if (body.sharedStore !== null && typeof body.sharedStore !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'sharedStore 需为布尔值，或 null 表示跟随 config' })
            return
          }
          settings.biliPoolSharedStore = body.sharedStore
          changed = true
        }
        if ('lanes' in body) {
          if (!takeInt('biliPoolLanes', 1, 16, '实例数')) return
          changed = true
        }
        if ('basePort' in body) {
          if (!takeInt('biliPoolBasePort', 1, 65535, '基准端口')) return
          changed = true
        }
        if ('lanePort' in body) {
          if (!takeInt('biliPoolLanePort', 1, 65535, 'lane 端口')) return
          changed = true
        }
        if ('routerPort' in body) {
          if (!takeInt('biliPoolRouterPort', 1, 65535, '路由端口')) return
          changed = true
        }
        if ('homeMaxBytes' in body) {
          if (!takeInt('biliPoolHomeMaxBytes', 1, Number.MAX_SAFE_INTEGER, '首见体积上限')) return
          changed = true
        }
        if ('healthMs' in body) {
          if (!takeInt('biliPoolHealthMs', 1000, 60000, '健康探测间隔')) return
          changed = true
        }
        if ('pageCacheKib' in body) {
          if (!takeInt('biliPoolPageCacheKib', 0, MAX_PAGE_CACHE_KIB, '页缓存 KiB')) return
          changed = true
        }
        if ('stateDir' in body) {
          const raw = body.stateDir
          if (raw === null || (typeof raw === 'string' && raw.trim() === '')) settings.biliPoolStateDir = null
          else if (typeof raw !== 'string') {
            sendJson(res, 400, { ok: false, error: 'stateDir 需为非空字符串，或 null 表示跟随 config' })
            return
          } else settings.biliPoolStateDir = raw.trim()
          changed = true
        }
        if (body.restart === true) changed = true
        if (!changed) { sendJson(res, 200, { ok: true, biliPool: await describeBiliPool() }); return }
        saveSettings()
        const next = await restartBiliPoolNow()
        const eff = biliPoolEffective()
        ctx.logger.info(`[model-failover] bili 池：${eff.enabled ? `开（${eff.lanes} 个实例，端口 ${eff.basePort}+，路由 ${eff.routerPort} → 默认实例 ${eff.lanePort}）` : '关'}`)
        sendJson(res, 200, { ok: true, biliPool: next })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    // 手动同步一次 CodeArts 凭据（设置页「立即同步」；排障时也用得上）
    if (path === `${API_PATH}/resign-bridge/sync` && req.method === 'POST') {
      if (resignBridgeHandle === null) { sendJson(res, 503, { ok: false, error: 'CodeArts 凭据镜像未挂载' }); return }
      try {
        const st = await resignBridgeHandle.syncNow()
        sendJson(res, 200, { ok: true, resignBridge: st })
      } catch (e) { sendJson(res, 500, { ok: false, error: String(e) }) }
      return
    }

    if (path === `${API_PATH}/groups` && req.method === 'GET') { sendJson(res, 200, { groups }); return }

    if (path === `${API_PATH}/groups` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        const models = normalizeModels(body.models)
        // 允许先建空分组：模型可稍后从模型列表的 ＋ 快捷加入
        if (!body.name) { sendJson(res, 400, { ok: false, error: 'name 必填' }); return }
        const clash = lanAliasConflict('', String(body.name), typeof body.lanAlias === 'string' ? body.lanAlias.trim() : '')
        if (clash !== null) { sendJson(res, 409, { ok: false, error: '局域网路由名「' + clash + '」已被另一个分组占用：同一名字只能对应一条路由' }); return }
        const group = { id: body.id || randomUUID(), name: String(body.name), enabled: body.enabled !== false, models }
        if (body.mode === 'roundrobin' || body.mode === 'weighted' || body.mode === 'sequence') group.mode = body.mode
        applyLanFields(group, body)
        groups.push(group); saveGroups(); sendJson(res, 200, { ok: true, group })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    if (path === `${API_PATH}/groups` && req.method === 'PUT') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (!body.id) { sendJson(res, 400, { ok: false, error: 'id 必填' }); return }
        const g = groups.find(x => x.id === body.id)
        if (!g) { sendJson(res, 404, { ok: false, error: '分组不存在' }); return }
        if (body.name !== undefined) g.name = String(body.name)
        if (body.enabled !== undefined) g.enabled = body.enabled !== false
        if (body.mode === 'roundrobin' || body.mode === 'weighted' || body.mode === 'sequence') g.mode = body.mode
        const nextAlias = typeof body.lanAlias === 'string' ? body.lanAlias.trim() : (typeof g.lanAlias === 'string' ? g.lanAlias : '')
        const clash = lanAliasConflict(g.id, String(g.name), nextAlias)
        if (clash !== null) { sendJson(res, 409, { ok: false, error: '局域网路由名「' + clash + '」已被另一个分组占用：同一名字只能对应一条路由' }); return }
        if (body.models !== undefined) g.models = normalizeModels(body.models)
        applyLanFields(g, body)
        saveGroups(); sendJson(res, 200, { ok: true, group: g })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    const dm = path.match(new RegExp(`^${API_PATH}/groups/([^/]+)$`))
    if (dm && req.method === 'DELETE') {
      const id = decodeURIComponent(dm[1])
      const idx = groups.findIndex(g => g.id === id)
      if (idx < 0) { sendJson(res, 404, { ok: false, error: '分组不存在' }); return }
      groups.splice(idx, 1); saveGroups()
      for (const [sid, b] of [...sessionBindings]) {
        if (b.groupId !== id) continue
        sessionBindings.delete(sid)
        overrides.delete(sid)
      }
      saveBindings()
      if (defaultBinding && defaultBinding.groupId === id) { defaultBinding = { groupId: null }; saveDefault() }
      sendJson(res, 200, { ok: true }); return
    }

    /* ----- 会话绑定分组（mode: 'failover' | 'route'） ----- */
    if (path === `${API_PATH}/session-group` && req.method === 'GET') {
      const sessionId = url.searchParams.get('sessionId')
      if (!sessionId) { sendJson(res, 400, { ok: false, error: 'sessionId 必填' }); return }
      const b = sessionBindings.get(sessionId)
      sendJson(res, 200, { sessionId, groupId: b?.groupId ?? null, mode: b?.mode ?? null })
      return
    }

    if (path === `${API_PATH}/session-group` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (!body.sessionId) { sendJson(res, 400, { ok: false, error: 'sessionId 必填' }); return }
        if (!body.groupId) {
          // 解绑即交还控制权：不再接管该会话的模型
          sessionBindings.delete(body.sessionId)
          overrides.delete(String(body.sessionId))
          saveBindings()
          // 用户在某个会话里做成的选择同时成为新会话的默认值
          // （解绑也是一次选择：之后新建的会话不再自动接管）
          if (body.asDefault !== false) { defaultBinding = { groupId: null }; saveDefault() }
          sendJson(res, 200, { ok: true, sessionId: body.sessionId, groupId: null })
          return
        }
        const group = groups.find(g => g.id === body.groupId)
        if (!group) { sendJson(res, 400, { ok: false, error: '分组不存在' }); return }
        const mode = body.mode === 'failover' ? 'failover' : 'route'
        const boundSession = (findAgent(ctx, body.sessionId) ?? {}).session
        const subagent = isSubagentSession(boundSession)
        // explicit：用户亲自给这个会话选的分组。子代理继承父会话分组是默认行为，
        // 只有带这个标记的绑定才盖过继承（见 effectiveBinding）。
        sessionBindings.set(body.sessionId, { groupId: body.groupId, mode, explicit: true })
        saveBindings()
        // 子代理不参与「新会话默认分组」：它的生效分组本来就是继承来的
        if (body.asDefault !== false && !subagent) { defaultBinding = { groupId: body.groupId, mode }; saveDefault() }
        let picked = null
        if (mode === 'route') {
          // 分组路由：立即把会话模型切到组内最高优先级的**现在占得到槽位**的模型。
          // 切到一个此刻排不上的模型等于让下一轮当场报一次并发满再被路由走；整组都排不上
          // 时不切，保持会话原来的模型（闸门与失败路由照常接手）。
          picked = firstFreeInGroup(body.groupId, String(body.sessionId))
          const agent = findAgent(ctx, body.sessionId)
          if (picked && agent?.session) await applyActiveModel(agent, picked, { kind: 'bind' })
          // overrides 存路由身份（保留前缀，与 /status 的分组条目同形）
          else if (picked) overrides.set(String(body.sessionId), { ...picked, provider: canonicalProvider(picked.provider) })
          else ctx.logger.warn(`[model-failover] 分组 ${body.groupId} 内此刻没有可用的模型（全部当日失败/不在时段/已禁用，或并发已满），暂不切换`)
        } else {
          // 故障兜底：不接管当前模型，交由用户手选
          overrides.delete(String(body.sessionId))
        }
        sendJson(res, 200, { ok: true, sessionId: body.sessionId, groupId: body.groupId, mode, model: picked })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    /* ----- 单个会话的有效分组与当前模型（含子代理继承结果） ----- */
    if (path === `${API_PATH}/session-info` && req.method === 'GET') {
      const sessionId = url.searchParams.get('sessionId')
      if (!sessionId) { sendJson(res, 400, { ok: false, error: 'sessionId 必填' }); return }
      const agent = findAgent(ctx, sessionId)
      const session = agent?.session
      const own = sessionBindings.get(sessionId) ?? null
      const eff = session ? effectiveBinding(session) : null
      sendJson(res, 200, {
        ok: true,
        sessionId,
        live: !!session,
        isSubagent: isSubagentSession(session),
        origin: session?.header?.origin ?? null,
        parentSession: session?.header?.parentSession ? String(session.header.parentSession) : null,
        ownBinding: own,
        effectiveBinding: eff
          ? { groupId: eff.binding.groupId, mode: eff.binding.mode, viaSessionId: eff.viaSessionId, inherited: eff.inherited }
          : null,
        override: overrides.get(sessionId) ?? null,
        currentModel: agent ? currentModelOf(agent, String(sessionId)) : null,
        agentModel: agent ? { provider: agent.options?.provider ?? null, model: agent.options?.model ?? null } : null,
      })
      return
    }

    /* ----- 直接为某个会话选定模型（子代理会话走不了 sessionController） ----- */
    if (path === `${API_PATH}/session-model` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (!body.sessionId || !body.provider || !body.model) {
          sendJson(res, 400, { ok: false, error: 'sessionId / provider / model 必填' }); return
        }
        const agent = findAgent(ctx, body.sessionId)
        if (!agent?.session) { sendJson(res, 409, { ok: false, error: '会话当前不活跃，无法直接设置模型' }); return }
        const target = { provider: String(body.provider), model: String(body.model) }
        if (body.reasoningEffort) target.effort = String(body.reasoningEffort)
        const ok = await applyActiveModel(agent, target, { kind: 'manual' })
        sendJson(res, 200, {
          ok,
          sessionId: body.sessionId,
          model: { provider: target.provider, model: target.model, effort: target.effort ?? null },
        })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    if (path === `${API_PATH}/default-group` && req.method === 'GET') {
      sendJson(res, 200, {
        defaultBinding: defaultBinding ? { groupId: defaultBinding.groupId, mode: defaultBinding.groupId ? defaultBinding.mode : null } : null,
      })
      return
    }

    if (path === `${API_PATH}/default-group` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (!body.groupId) {
          // 显式「新会话不使用分组」
          defaultBinding = { groupId: null }
        } else {
          const group = groups.find(g => g.id === body.groupId)
          if (!group) { sendJson(res, 400, { ok: false, error: '分组不存在' }); return }
          defaultBinding = { groupId: body.groupId, mode: body.mode === 'failover' ? 'failover' : 'route' }
        }
        saveDefault()
        sendJson(res, 200, { ok: true, defaultBinding })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    /* ----- 手动把某个模型标成当日失败（与自动失败同一份数据，走同一套恢复路径） ----- */
    if (path === `${API_PATH}/failed/mark` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (!body.provider || !body.model) { sendJson(res, 400, { ok: false, error: 'provider / model 必填' }); return }
        markFailed(String(body.provider), String(body.model), {
          code: 'MANUAL',
          message: '由用户在路由分组里手动标记为失败',
        })
        sendJson(res, 200, { ok: true, provider: body.provider, model: body.model })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    /* ----- 手动解除某个模型的并发冷却（并发已恢复但不想等冷却到期） ----- */
    if (path === `${API_PATH}/capacity/reset` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (body.provider && body.model) clearKeysOf(capacityCooldowns, String(body.provider), String(body.model))
        else capacityCooldowns.clear()
        sendJson(res, 200, { ok: true })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    /* ----- 禁用/启用某个模型参与路由（写进分组条目的 disabled 字段） ----- */
    /* ----- 按模型设置并发上限（对所有分组生效） ----- */
    if (path === `${API_PATH}/model-concurrency` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (!body.provider || !body.model) { sendJson(res, 400, { ok: false, error: 'provider / model 必填' }); return }
        // 写入键是这条**路由**的身份（routeKeyOf 在裸名歧义时退回精确键）：给 caa-minimax
        // 配 8 不该顺手改掉 ofm-minimax 的 8，也不该依赖「谁先写谁生效」。
        const key = rowKeyOf(body.provider, body.model)
        const raw = body.concurrency
        // 空 / 0 / null = 清除覆盖，回落到 config.defaultConcurrency
        const cleared = raw === undefined || raw === null || raw === '' || raw === 0 || raw === '0'
        if (!cleared) {
          const n = Number(raw)
          if (!Number.isInteger(n) || n < 1) {
            sendJson(res, 400, { ok: false, error: 'concurrency 需为正整数（或 0 / null 表示不限）' })
            return
          }
          modelConcurrency.set(key, n)
        } else {
          modelConcurrency.delete(key)
        }
        // 同一个模型的历史写法（旧版按原文模型名落键）一并收拾：不清掉的话，
        // 「清除覆盖」会被 routeKeyOf 的归一化兜底重新翻出那条旧值，输入框跳回旧数字。
        // 清除连裸名别名一起删——它正是读端又读到数字的那个键。
        const pruned = pruneModelConcurrencyHistory(cleared ? '' : key, body.provider, body.model, cleared)
        saveModelConcurrency()
        if (pruned.length > 0) {
          ctx.logger.info(`[model-failover] 并发上限：清理同一模型的历史写法 ${pruned.length} 条（${pruned.join('、')}）`)
        }
        const limit = concurrencyLimitOf(body.provider, body.model)
        sendJson(res, 200, {
          ok: true, provider: body.provider, model: body.model,
          // 该模型显式配置的值（清除后为 null）
          concurrency: modelConcurrency.get(key) ?? null,
          // 现在实际生效的上限（含 defaultConcurrency）；null = 不限
          effective: limit > 0 ? limit : null,
        })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    if (path === `${API_PATH}/groups/model-disabled` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (!body.provider || !body.model) { sendJson(res, 400, { ok: false, error: 'provider / model 必填' }); return }
        const want = body.disabled !== false
        // 命中范围必须与「记账」同一口径：**严格路由身份**，绝不跨前缀。
        //
        // 这里原先用 providerEquals，它把裸名当成任意前缀的别名（`trae` ≡ `ofm-trae`
        // ≡ `ct-trae` ≡ `caa-trae`）。于是在界面上点一次「禁用 ofm-trae」，会把同名的
        // 另外几条路由一起钳住——三条不同账号池、不同额度的链路被一次点击拴死，
        // 用户看到的就是「一个用不了，几个一起用不了」，而且解开时也得逐条点回去。
        // 这正是 route-key.mjs 顶部点名要避免的「一个失败，两个一起失败」。
        //
        // 收敛逻辑在 resolveGroupEntryMatch（纯函数，可单独自检）：
        //  · 有严格命中 → 只改那些，绝不碰别的路由；
        //  · 没有严格命中但裸名只兜住 1 条路由 → 当唯一解改它（老配置写裸名的情形）；
        //  · 裸名兜住 2 条以上 → **拒绝猜测**，409 + 候选，让界面带前缀重来。
        //    默默全改是最坏的选项：用户看不到自己连带关了哪几条。
        const entries = []
        for (const g of groups) for (const m of g.models || []) entries.push(m)
        const verdict = resolveGroupEntryMatch(entries, body.provider, body.model)
        if (verdict.status === 'none') { sendJson(res, 404, { ok: false, error: '该模型不在任何分组里' }); return }
        if (verdict.status === 'ambiguous') {
          sendJson(res, 409, {
            ok: false,
            error: `「${body.provider}」不指向具体路由，命中了 ${verdict.candidates.length} 条同名路由；请带插件前缀指定其中一条`,
            candidates: verdict.candidates,
          })
          return
        }
        for (const m of verdict.targets) {
          if (want) m.disabled = true
          else delete m.disabled
        }
        saveGroups()
        sendJson(res, 200, {
          ok: true, provider: body.provider, model: body.model, disabled: want,
          groups: verdict.targets.length,
          // 命中裸名兜底时把实际改的是哪条路由回报给界面，按钮状态才显示得准。
          targets: verdict.targets.map(m => ({ provider: canonicalProvider(m.provider), model: m.model })),
        })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    if (path === `${API_PATH}/failed/reset` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (body.provider && body.model) {
          resetFailed(body.provider, body.model)
          // 「立即重新参与路由」必须同时清临时失败，否则用户点了恢复、界面也显示成功，
          // 模型却还卡在 bili 限流的到期时刻里。
          clearTemporaryFailure(body.provider, body.model)
        } else {
          resetAllFailed()
          temporaryFailures.clear()
        }
        sendJson(res, 200, { ok: true })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    /* ----- 按看板当前排序重设分组内的路由优先级 ----- */
    //
    // 用户在看板上点了几次表头（比如按速度降序），看着这个顺序正好就是想要的路由
    // 顺序，于是希望「把优先级按这个顺序重排」。界面把排序后的 provider/model 数组
    // 按先后顺序原样送上来，这里只负责按起始序号依次写回 priority：
    //  - 只看该分组里**实际存在**的条目，不在分组里的名字被忽略（界面不该送，但坏了
    //    也不该整批失败）；
    //  - 跳过的条目保持原优先级不变——「没有数据的模型排除」由界面决定要不要送，
    //    Host 不替它判断有没有采样，避免两边口径不一致；
    //  - 整批一次写入、一次落盘：失败不会留下半套优先级。
    if (path === `${API_PATH}/groups/reorder-priority` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (!body.groupId) { sendJson(res, 400, { ok: false, error: 'groupId 必填' }); return }
        const group = groups.find(g => g.id === body.groupId)
        if (!group) { sendJson(res, 404, { ok: false, error: '分组不存在' }); return }
        const startRaw = body.start
        const start = Number(startRaw)
        // 起始序号：正整数；缺省 1。上限 999 与界面输入框一致（priority 只是排序键，
        // 但上界能挡住手改请求体写进来的天文数字）。
        if (startRaw !== undefined && startRaw !== null && startRaw !== ''
          && (!Number.isInteger(start) || start < 1 || start > 999)) {
          sendJson(res, 400, { ok: false, error: 'start 需为 1..999 的整数' }); return
        }
        const order = Array.isArray(body.order) ? body.order : []
        if (order.length === 0) { sendJson(res, 400, { ok: false, error: 'order 不能为空' }); return }
        const base = Number.isInteger(start) && start >= 1 ? start : 1
        const byKey = new Map()
        for (const m of group.models || []) byKey.set(`${m.provider}/${m.model}`, m)
        const applied = []
        let next = base
        const touched = new Set()
        for (const entry of order) {
          const provider = String(entry?.provider ?? '')
          const model = String(entry?.model ?? '')
          if (!provider || !model) continue
          const k = `${provider}/${model}`
          // 同一条目在 order 里出现两次时只认第一次，否则后面那次会把它顶到两位数
          if (touched.has(k)) continue
          const member = byKey.get(k)
          if (!member) continue
          touched.add(k)
          member.priority = Math.min(999, next)
          applied.push({ provider, model, priority: member.priority })
          next++
        }
        if (applied.length === 0) {
          sendJson(res, 400, { ok: false, error: 'order 里没有任何属于该分组的模型' }); return
        }
        saveGroups()
        ctx.logger.info(`[model-failover] 分组「${group.name}」按看板排序重设了 ${applied.length} 个模型的优先级（${base} 起）`)
        sendJson(res, 200, { ok: true, groupId: group.id, start: base, applied: applied.length, models: applied })
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    /* ----- 一键测速：对给的模型清单各打一次最小请求，测首字与速度 ----- */
    if (path === `${API_PATH}/speedtest` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        const result = await runSpeedTest(body)
        sendJson(res, result.status, result.body)
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    if (path === `${API_PATH}/speedtest` && req.method === 'GET') {
      sendJson(res, 200, speedTestSnapshot())
      return
    }

    /* ----- 自愈：立刻探测某个模型（或全部待探的），探通就放行 ----- */
    //
    // 后台巡检是兜底（最多每 2 分钟探一个），用户等不及时可以用这个立刻探一次。
    // 带 provider/model 时只探这一个；不带就探一轮（至多一个）。
    if (path === `${API_PATH}/failed/self-heal` && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        if (body.provider && body.model) {
          const provider = String(body.provider)
          const model = String(body.model)
          const key = failKey(provider, model)
          selfHealLastProbe.set(key, Date.now())
          const probe = await probeModel({ provider, model }, SELF_HEAL_PROBE_TIMEOUT_MS, new AbortController().signal)
          if (!probe.ok) {
            sendJson(res, 200, {
              ok: false, recovered: false,
              errorCode: probe.errorCode ?? null, error: probe.error ?? null,
              reason: '探测失败：模型仍不可用，失败记录保持不变',
            })
            return
          }
          resetFailed(provider, model)
          clearTemporaryFailure(provider, model)
          ctx.logger.info(`[model-failover] 手动自愈探测 ${provider}/${model} 成功，已放行`)
          sendJson(res, 200, { ok: true, recovered: true, provider, model })
        } else {
          const cleared = await runSelfHealRound()
          sendJson(res, 200, { ok: true, recovered: cleared > 0, cleared })
        }
      } catch (e) { sendJson(res, 400, { ok: false, error: String(e) }) }
      return
    }

    sendJson(res, 404, { ok: false, error: 'not found: ' + path })
  }

  /** 在已注册的 agent 中按会话 id 找一个（绑定分组时立即写选择用） */
  function findAgent(context, sessionId) {
    try {
      const agentsService = context.get('agents')
      const list = agentsService?.list?.() ?? []
      for (const item of list) {
        const candidate = item?.agent ?? item
        if (candidate && (String(candidate.id) === String(sessionId) || String(candidate.session?.id) === String(sessionId))) return candidate
      }
    } catch { /* agents 服务不可用时不阻塞绑定 */ }
    return undefined
  }

  /* ==================== 路由注册 ==================== */
  let routeDisposer = null
  function tryRegister(ws) {
    if (disposed) return false
    try { routeDisposer = ws.register({ kind: 'prefix', path: API_PATH, handler: handleApi }); return true } catch { return false }
  }

  ctx.inject(['webServer'], (scope) => {
    if (!tryRegister(scope.webServer)) {
      ctx.logger.warn('[model-failover] API 路由被占用，稍后重试')
      let retries = 0
      const stop = ctx.interval(() => {
        retries++
        if (tryRegister(scope.webServer)) { ctx.logger.info(`[model-failover] API 已挂载（重试 ${retries} 次）`); stop() }
        if (retries >= 50) { stop(); ctx.logger.error('[model-failover] API 路由放弃注册') }
      }, 200)
      scope.effect(() => stop, 'model-failover: route retry')
    }
  })

  /* ==================== qoder 图片预算补丁 ==================== */
  //
  // connect-qoder（@dmh2002/dsh-connect-qoder）用 pi-ai 承载 qoder / qoder-global，
  // 自建 profile 缺 requestImageBudgetCount ⇒ maxImageBytes 算成 NaN ⇒ 贴图报
  // 「Image request maxImageBytes must be a positive integer.」。这里在运行时给它补上
  // 两个字段（见 qoder-image-budget.mjs 顶部）。不改第三方包、不落盘，重启即还原。
  //
  // 认领靠 llm/adapters-updated 事件：connect-qoder 与本插件谁先 apply 没有保证，冷启动
  // 时注册表里可能还没有 qoder，adapter 一注册进来就补；定时器只是兜底。
  void (async () => {
    try {
      qoderImageBudgetHandle = startQoderImageBudgetFix({ ctx, logger: ctx.logger })
      const st = qoderImageBudgetHandle.status()
      if (st.patchedProfiles > 0) {
        ctx.logger.info(`[model-failover] connect-qoder 图片预算已修补 ${st.patchedProfiles} 个 profile（requestImageBudgetCount + maxImageBytes），贴图不应再报 maxImageBytes 错误`)
      }
    } catch (err) {
      ctx.logger.warn(`[model-failover] connect-qoder 图片预算补丁启动失败：${err && err.message ? err.message : String(err)}（贴图可能仍报 maxImageBytes 错误）`)
    }
  })()

  /* ==================== qoder 压缩 shim ==================== */
  //
  // 把 QoderEncryptedInfer#prepareInfer 换成「返回明文 OpenAI 请求，指向本机 shim」，
  // 于是这次请求的路径以 /chat/completions 结尾、又是会话内发起的，bili 的原生通道
  // 会照常压缩并转发回来；shim 收到压缩后的 messages，再调原始 prepareInfer 加密发上游。
  // 响应方向不翻译：上游 SSE 原样穿回 adapter。
  /** /status 用；shim 还没起来时也要能说明原因 */
  function describeQoderShim() {
    if (qoderShimHandle !== null) return { enabled: true, ...qoderShimHandle.status() }
    return { enabled: false, installed: false, port: qoderShimPort, reason: qoderShimEnabled ? '启动中或启动失败（见日志）' : 'config qoderShim=false' }
  }
  if (qoderShimEnabled) {
    void (async () => {
      try {
        const shimModule = await import(QODER_SHIM_MODULE + '?v=' + QODER_SHIM_BUILD)
        const llmSvc = ctx.get('llm')
        const reg = llmSvc === null || llmSvc === undefined ? null : llmSvc.adapters
        shimRegistryProbe = {
          llm: llmSvc === null || llmSvc === undefined ? 'none' : 'ok',
          registry: reg === null || reg === undefined ? 'none' : (typeof reg.get === 'function' ? 'map:' + reg.size : typeof reg),
          // 列出注册表里所有 qoder 系键（裸 qoder、ofm-qoder、caa-qoder…）：shim 要给每个活的打补丁
          keys: reg !== null && reg !== undefined && typeof reg.forEach === 'function' ? (() => { const out = []; reg.forEach((v, k) => out.push(String(k))); return out.filter((k) => bareProvider(k).includes('qoder')) })() : [],
        }
        qoderShimHandle = await shimModule.startQoderShim({ ctx, logger: ctx.logger, port: qoderShimPort, wasmPath: qoderShimWasmPath })
        const st = qoderShimHandle.status()
        if (st.installed && st.enabled) {
          ctx.logger.info(`[model-failover] qoder 压缩 shim 就绪：127.0.0.1:${st.port} 已接管 prepareInfer（明文经 bili 压缩后再加密发往上游）`)
        } else {
          ctx.logger.warn(`[model-failover] qoder 压缩 shim 未接管：${st.lastError ?? '未知原因'}（qoder 模型仍按未压缩直发）`)
        }
      } catch (err) {
        shimStartError = String(err && err.message ? err.message : err) + ' @ ' + String(err && err.stack ? err.stack : '').split(String.fromCharCode(10)).slice(1, 4).join(' | ')
        ctx.logger.warn(`[model-failover] qoder 压缩 shim 启动失败：${shimStartError}`)
      }
    })()
  }

  /* ==================== trae 压缩 shim ==================== */
  //
  // TRAE 的推理请求走 SOLO wire（/api/agent/v3/llm_utils_chat），bili 不认这个路径，
  // 于是它被 DIRECT 直发、拿不到任何压缩；而 bili 生效又会关掉宿主的 compaction-basic。
  // shim 把「协议差异」挪到压缩两端：上行折成 OpenAI 让 bili 压缩，回程把 OpenAI SSE
  // 重建为 SOLO 事件交给 adapter（实测 bili 的返回腿会丢弃 SOLO 的 event: 行）。
  /** /status 用；shim 还没起来时也要能说明原因 */
  function describeTraeShim() {
    if (traeShimHandle !== null) return { enabled: true, ...traeShimHandle.status() }
    return {
      enabled: false, installed: false, effective: false, port: traeShimPort,
      startError: traeShimStartError,
      reason: traeShimEnabled ? '启动中或启动失败（见日志）' : 'config traeShim=false',
    }
  }
  if (traeShimEnabled) {
    void (async () => {
      // 启动可能要重试：TRAE 的 adapter 是在本插件之后才注册进 llm 注册表的，而
      // shim 要在启动那一刻就扫一遍注册表才能接管它们。首启时扫不到是常态
      // （shim 内部有对账定时器兜底），但**端口被占**会让整个启动失败——
      // 那种情况下必须重试，否则压缩永久失效，TRAE 的上下文会无限膨胀
      // （实测输入冲到 1,026,719 token，上游持续报 code=4026）。
      const MAX_ATTEMPTS = 5
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        if (disposed) return
        try {
          const shimModule = await import(TRAE_SHIM_MODULE + '?v=' + TRAE_SHIM_BUILD)
          traeShimHandle = await shimModule.startTraeCompressShim({ ctx, logger: ctx.logger, port: traeShimPort })
          const st = traeShimHandle.status()
          if (st.effective === true) {
            ctx.logger.info(`[model-failover] trae 压缩 shim 就绪：127.0.0.1:${st.port} 已接管 ${(st.targets ?? []).join('/')}（明文经 bili 压缩后还原 SOLO 发往上游）`)
          } else {
            ctx.logger.warn(`[model-failover] trae 压缩 shim 未接管任何 adapter：${(st.notes ?? []).join('; ') || '未知原因'}（TRAE 请求仍按未压缩直发；shim 会继续对账接管）`)
          }
          return
        } catch (err) {
          traeShimStartError = String(err && err.message ? err.message : err)
          if (attempt >= MAX_ATTEMPTS) {
            ctx.logger.warn(`[model-failover] trae 压缩 shim 启动失败（重试 ${MAX_ATTEMPTS} 次仍不成功）：${traeShimStartError}`)
            return
          }
          ctx.logger.warn(`[model-failover] trae 压缩 shim 启动失败（第 ${attempt}/${MAX_ATTEMPTS} 次）：${traeShimStartError}；稍后重试`)
          // 退避后重试：端口冲突通常是旧实例还没退干净，给它一点时间。
          await new Promise(resolve => setTimeout(resolve, 2000 * attempt))
        }
      }
    })()
  }

  /* ==================== 豆包压缩 shim ==================== */
  //
  // 豆包的对话端点 /chat/completion 是单数，不在 bili 的白名单里（认的是 /chat/completions），
  // 于是整段历史被 DIRECT 直发、拿不到任何压缩；而 bili 生效又会关掉宿主的 compaction-basic，
  // 会话一长就直撞上游参数校验（710020202）。shim 把「协议差异」挪到压缩两端：上行把拍平
  // 正文还原成 OpenAI messages 让 bili 压缩，回程用压缩结果回填原始豆包 body 直发上游，
  // 再把上游原文交回 adapter。
  /** /status 用；shim 还没起来时也要能说明原因 */
  function describeDoubaoShim() {
    if (doubaoShimHandle !== null) return { enabled: true, ...doubaoShimHandle.status() }
    return {
      enabled: false, installed: false, effective: false, port: doubaoShimPort,
      startError: doubaoShimStartError,
      reason: doubaoShimEnabled ? '启动中或启动失败（见日志）' : 'config doubaoShim=false',
    }
  }
  if (doubaoShimEnabled) {
    void (async () => {
      try {
        const shimModule = await import(DOUBAO_SHIM_MODULE + '?v=' + DOUBAO_SHIM_BUILD)
        doubaoShimHandle = await shimModule.startDoubaoCompressShim({ ctx, logger: ctx.logger, port: doubaoShimPort })
        const st = doubaoShimHandle.status()
        if (st.effective === true) {
          ctx.logger.info(`[model-failover] 豆包压缩 shim 就绪：127.0.0.1:${st.port} 已接管 ${(st.targets ?? []).join('/')}（历史经 bili 压缩后回填豆包 body 直发上游）`)
        } else {
          ctx.logger.warn(`[model-failover] 豆包压缩 shim 未接管任何 adapter：${(st.notes ?? []).join('; ') || '未知原因'}（豆包请求仍按未压缩直发）`)
        }
      } catch (err) {
        doubaoShimStartError = String(err && err.message ? err.message : err)
        ctx.logger.warn(`[model-failover] 豆包压缩 shim 启动失败：${doubaoShimStartError}`)
      }
    })()
  }

  /** /status 用；shim 还没起来时也要能说明原因 */
  function describeMinimaxShim() {
    if (minimaxShimHandle !== null) return { enabled: true, ...minimaxShimHandle.status() }
    return {
      enabled: false, installed: false, effective: false, port: minimaxShimPort,
      startError: minimaxShimStartError,
      reason: minimaxShimEnabled ? '启动中或启动失败（见日志）' : 'config anthropicShim=false（旧键 minimaxShim）',
    }
  }
  if (minimaxShimEnabled) {
    void (async () => {
      try {
        const shimModule = await import(MINIMAX_SHIM_MODULE + '?v=' + MINIMAX_SHIM_BUILD)
        const startShim = typeof shimModule.startAnthropicWireShim === 'function'
          ? shimModule.startAnthropicWireShim
          : shimModule.startMinimaxCompressShim
        minimaxShimHandle = await startShim({
          ctx,
          logger: ctx.logger,
          port: minimaxShimPort,
          hosts: minimaxShimHosts,
          // 默认按端点接管（不看域名）：所有 Anthropic Messages 渠道统一折成 openai wire。
          allowAllHosts: !anthropicShimStrictHosts,
          providers: anthropicShimProviders,
        })
        const st = minimaxShimHandle.status()
        if (st.effective === true) {
          ctx.logger.info(`[model-failover] Anthropic 协议兼容层就绪：127.0.0.1:${st.port} 已接管 ${(st.targets ?? []).join('/')}（Anthropic Messages 请求按 openai wire 经 bili 压缩后还原直发上游）`)
        } else {
          ctx.logger.warn(`[model-failover] Anthropic 协议兼容层未接管任何 adapter：${(st.notes ?? []).join('; ') || '未知原因'}（请求仍按未压缩直发）`)
        }
      } catch (err) {
        minimaxShimStartError = String(err && err.message ? err.message : err)
        ctx.logger.warn(`[model-failover] minimax 压缩 shim 启动失败：${minimaxShimStartError}`)
      }
    })()
  }

  /* ==================== 局域网网关 ==================== */
  //
  // 把路由分组以 OpenAI 兼容接口开放给局域网（见 lan-gateway.mjs）。网关只做
  // HTTP/JSON/SSE 的翻译，路由规则、候选挑选、失败记账全部回到这里——于是局域网
  // 流量与界面里发起的请求共用同一份并发闸门（llm/stream 上的 guardedStream）、
  // 同一份采样与同一份「当日失败」。
  //
  // 打开粒度是「总开关 + 每组开关」：只在两侧都开着时，那个分组才作为一条路由
  // 出现在 /v1/models 并接受调用。
  let lanHandle = null
  /** 启动失败原因，随 /status.lanGateway 回传（界面据此说明为什么开不起来） */
  let lanStartError = null
  /** 访问令牌的内存副本；空串表示还没读过，用时按需从磁盘补（见 lanTokenValue）。 */
  let lanToken = ''

  /**
   * 网关用的令牌：第一次用到时才读盘/生成。
   *
   * 懒加载而不是在 apply 里立刻生成，是为了让「从没开过局域网转发」的部署不在磁盘上
   * 平白多一个令牌文件。
   *
   * @returns {string} 令牌（写盘失败时是仅本次进程有效的临时值）。
   */
  function lanTokenValue() {
    if (lanToken === '') lanToken = ensureLanToken()
    return lanToken
  }

  /**
   * 磁盘上有没有令牌，不生成。给 /status 用：只描述状态，不该因为被读一次就
   * 在从没开过局域网转发的机器上凭空造出一个令牌文件。
   * @returns {boolean} 已有可用令牌为 true。
   */
  function lanTokenConfigured() {
    if (lanToken !== '') return true
    try { return readFileSync(lanTokenFile, 'utf8').trim() !== '' } catch { return false }
  }

  /** 总开关与端口的生效值：settings 里覆盖过就用它，否则跟随 config 出厂值 */
  function lanEffective() {
    const enabled = typeof settings.lanEnabled === 'boolean' ? settings.lanEnabled : lanGatewayConfigEnabled
    const port = Number.isInteger(settings.lanPort) && settings.lanPort > 0 && settings.lanPort < 65536
      ? settings.lanPort
      : lanGatewayConfigPort
    return { enabled, port }
  }

  /** 路由名：分组别名优先，缺省用分组名。空白别名等于没设。 */
  function lanAliasOf(group) {
    const alias = typeof group.lanAlias === 'string' ? group.lanAlias.trim() : ''
    return alias || String(group.name)
  }

  /** 该分组此刻是否作为一条局域网路由对外开放 */
  function lanGroupOpen(group) {
    return group.enabled !== false && group.lanEnabled === true
  }

  /**
   * 按名字找回一条对外开放的路由。
   *
   * 别名与分组名都可能被改，而调用方手里的模型名不会跟着改，所以分组 id 也认：
   * 别名改过一次后，老脚本继续用 id 调用仍然打得到同一个分组。
   *
   * @param {string} name - 调用方传的 model 字段。
   * @returns {{id: string, name: string, groupId: string}|null} 路由；找不到为 null。
   */
  function lanResolveRoute(name) {
    const wanted = String(name ?? '').trim()
    if (!wanted) return null
    const open = groups.filter(lanGroupOpen)
    const group = open.find(g => lanAliasOf(g) === wanted) ?? open.find(g => String(g.name) === wanted) ?? open.find(g => g.id === wanted)
    if (group === undefined) return null
    return { id: lanAliasOf(group), name: lanAliasOf(group), groupId: group.id }
  }

  /**
   * /v1/models 与界面用的路由清单：只列此刻真的能调的那些。
   * @returns {{id: string, name: string, groupId: string, models: number}[]} 路由清单。
   */
  function lanDescribeRoutes() {
    return groups.filter(lanGroupOpen).map(g => ({
      id: lanAliasOf(g),
      name: lanAliasOf(g),
      groupId: g.id,
      models: (g.models || []).length,
    }))
  }

  /**
   * 局域网请求失败后的记账：与界面会话失败同一套口径。
   *
   * 四种处置互不相同，混用会让一个好模型整天不参与路由：
   *  · 并发/容量类 —— 模型没坏，只是这一刻排不上，记一段短冷却；
   *  · 请求被拒（上下文超限、参数不合法）—— 换模型有效，但模型本身没坏，不写当日失败；
   *  · 限流/节流 —— 上游自己会在一段时间后放行，记带到期时刻的临时失败（与
   *    `routeAfterModelFailure` 同一口径），绝不写当日失败；
   *  · 其它 —— 真失败，写当日失败，之后的路由挑选会跳过它。
   *
   * @param {{provider: string, model: string}} candidate - 刚失败的候选。
   * @param {{code?: string, message?: string}} failure - 失败事实。
   * @returns {void}
   */
  function lanNoteFailure(candidate, failure) {
    // provider 走 resolveRouteId：局域网转发的候选来自**分组条目原文**（用户写裸名
    // 就是裸名）。不解析的话，落库的是裸名记录，会被「认所有同名路由」的兜底命中，
    // 于是一条失败把同名的所有路由都挡住（ofm-trae 与 ct-trae 是两批账号、两套额度）。
    // 解析后与 lanRuntime.keyOf（用 failKey）同一口径。
    const provider = resolveRouteId(String(candidate.provider))
    const model = String(candidate.model)
    if (isCapacityFailure(failure)) {
      markCapacity(provider, model, failure?.message ?? CAPACITY_TIMEOUT_CODE)
      ctx.logger.warn(`[model-failover] 局域网转发：${provider}/${model} 并发已满（${failure?.code ?? 'unknown'}），临时冷却 ${Math.round(capacityCooldownMs / 1000)}s`)
      return
    }
    if (isRequestRejectedFailure(failure)) {
      ctx.logger.warn(`[model-failover] 局域网转发：${provider}/${model} 的失败是请求被拒（${failure?.code ?? 'unknown'}），不记当日失败，直接换模型`)
      return
    }
    // 本机链路故障：模型与账号池都好，坏的是本机这一段路。与会话侧同一套处置——
    // 不记当日失败，只记一段短冷却，链路恢复后自动回到候选。
    if (isLocalInfraFailure(failure)) {
      markTemporaryFailure(provider, model, {
        until: Date.now() + INFRA_FAILURE_COOLDOWN_MS,
        reason: failureTextOf(failure) ?? String(failure?.code ?? ''),
      }, failure?.code ?? 'LOCAL_INFRA')
      ctx.logger.warn(`[model-failover] 局域网转发：${provider}/${model} 本机链路故障（${failure?.code ?? 'unknown'}），${Math.round(INFRA_FAILURE_COOLDOWN_MS / 1000)}s 后自动恢复（不记当日失败）`)
      return
    }
    // bili 的 egress 账本不变量故障：坏的是本机账本与这一轮报文的对应关系，模型本身没坏。
    // 与会话侧同一套处置——不记当日失败，直接换模型。
    if (isEgressInvariantFailure(failure)) {
      ctx.logger.warn(`[model-failover] 局域网转发：${provider}/${model} 被 bili 以 egress_invariant_fault 拒绝，不记当日失败，直接换模型`)
      return
    }
    // 限流/节流：上游自己会在一段时间后放行（报文里常带 `holding outbound sends until <ISO>`
    // 或解禁时刻，宿主也可能给出 providerRetryAfterMs）。写进当日失败等于凭一条 591 秒的
    // 限流把模型停用到下一个日界；改为带到期时刻的临时失败，与会话侧（routeAfterModelFailure
    // 的 throttleHold 分支）完全同一口径。放在 egress 之后、markFailed 之前：限流判据里
    // 额度耗尽优先（isQuotaExhaustedFailure），真额度耗尽仍走下面的当日失败。
    const throttleHold = rateLimitHoldOf(failure)
    if (throttleHold !== null) {
      markTemporaryFailure(provider, model, throttleHold, failure?.code ?? null)
      const waitSeconds = Math.max(1, Math.round((throttleHold.until - Date.now()) / 1000))
      ctx.logger.warn(`[model-failover] 局域网转发：${provider}/${model} 限流/节流临时失败 ${waitSeconds}s 后自动恢复（不记当日失败）`)
      return
    }
    markFailed(provider, model, failure)
    ctx.logger.warn(`[model-failover] 局域网转发：${provider}/${model} 彻底失败（${failure?.code ?? 'unknown'}），已标记为当日失败`)
  }

  /** 网关要的回调集合：这里注入，模块自己不认识任何路由规则。 */
  const lanRuntime = {
    llm: () => ctx.get('llm') ?? null,
    attachments: () => ctx.get('attachments') ?? null,
    liveProviderIdOf,
    resolveRoute: lanResolveRoute,
    firstCandidate: (groupId) => pickCandidate(sortedModels(groupId), undefined, { groupId }),
    nextCandidate: (groupId, exclude, skipped) => nextInGroup(groupId, exclude, skipped),
    /** 该 provider 的 system 提示要不要挂成用户轮（qoder 系只认用户轮，见上面的名单）。 */
    systemAsUserTurn: (provider) => systemAsUserProviders.has(bareProvider(provider)),
    /** 已试过的候选集合用与记账同一口径的键，避免 provider 前缀写法不同时露过同一个模型。 */
    keyOf: (candidate) => failKey(candidate.provider, candidate.model),
    onFailure: lanNoteFailure,
    /**
     * 这次失败之后还要不要继续换候选：账号级 hold（bili 按 host+凭据记、报文不带 model）
     * 对同账号的所有模型都成立，继续换只会把每个候选各记一笔。第一次撞上就停。
     */
    stopsRotation: (failure) => isAccountWideHold(failure),
    describeRoutes: lanDescribeRoutes,
  }

  /** /status 用：网关此刻的监听状态、可复制地址、各路由累计与最近请求 */
  function describeLanGateway() {
    const eff = lanEffective()
    const base = {
      configured: eff,
      configEnabled: lanGatewayConfigEnabled,
      configPort: lanGatewayConfigPort,
      startError: lanStartError,
      // 鉴权与跨站的生效值：界面据此说明「必须带 Bearer 令牌」「默认不发 CORS 头」。
      // 令牌本身不在这里——它走 /lan-gateway/token，且要用户主动点「显示」。
      authRequired: true,
      corsOrigin: lanCorsOrigin,
      // 排障用：qoder 系为什么收到的是 user 轮、或为什么没收到，看这份生效名单。
      systemAsUserProviders: [...systemAsUserProviders],
    }
    if (lanHandle !== null) return { enabled: true, ...base, ...lanHandle.status() }
    return {
      enabled: false, running: false, listening: false, port: eff.port, bindHost: '0.0.0.0',
      addresses: [], baseUrl: null, routes: lanDescribeRoutes(), startedAt: null, lastError: null,
      tokenConfigured: lanTokenConfigured(),
      stats: { requests: 0, ok: 0, failed: 0, retried: 0, active: 0, recent: [], byRoute: [] },
      ...base,
      reason: eff.enabled ? '启动中或启动失败（见日志）' : '总开关未开启',
    }
  }

  /**
   * 按当前设置启动网关。同端口重启时模块内部会接管旧套接字，端口不会闪断。
   * @returns {Promise<void>} 启动完成或失败（失败只告警，不影响其它功能）。
   */
  async function startLanGatewayNow() {
    const eff = lanEffective()
    if (!eff.enabled) return
    try {
      const gatewayModule = await import(LAN_GATEWAY_MODULE + '?v=' + LAN_GATEWAY_BUILD)
      lanHandle = await gatewayModule.startLanGateway({
        port: eff.port,
        logger: ctx.logger,
        runtime: lanRuntime,
        // 令牌必填：网关拿不到就 401 一切请求，所以这里先保证有值。
        token: lanTokenValue(),
        corsOrigin: lanCorsOrigin,
      })
      lanStartError = null
      const st = lanHandle.status()
      const where = (st.addresses ?? []).length > 0 ? st.addresses.join(' ') : st.baseUrl
      ctx.logger.info(`[model-failover] 局域网转发已开启：${where}（${(st.routes ?? []).length} 条路由，model 字段填路由名）`)
    } catch (err) {
      lanStartError = String(err && err.message ? err.message : err)
      ctx.logger.warn(`[model-failover] 局域网转发启动失败（端口 ${eff.port}）：${lanStartError}`)
    }
  }

  /** 关掉网关。重复调用无害；关掉后端口立即可复用。 */
  async function stopLanGatewayNow() {
    if (lanHandle === null) return
    const handle = lanHandle
    lanHandle = null
    try { await handle.stop() } catch (err) {
      ctx.logger.warn(`[model-failover] 局域网转发停止时出错：${String(err && err.message ? err.message : err)}`)
    }
  }

  if (lanEffective().enabled) void startLanGatewayNow()
  /* ==================== bili 多实例池 ==================== */
  //
  // 把 bili 的压缩代理从"一个进程"变成"N 个进程，按会话分流"。
  // 开关有两个来源：config 的出厂值，与设置页写进 settings.json 的覆盖值（后者优先）。
  // 出厂关闭——它换掉的是宿主自带的那条压缩链路，不是加一个可选副作用。
  //
  // 分流点在 bili 的附着入口（见 bili-router.mjs）：本插件在自己的端口上起一个会话感知
  // 路由，再用 `BILLION_CONTEXT_ATTACH` 把 bili 的 attach origin 指过去。模型调用与
  // 工具/控制面都发往那个 origin，所以两类流量一起被分流；bili 自己的 lane 端口不被占用，
  // 它反而成了路由的"默认实例"。
  //
  // 顺序是硬要求：路由必须在 bili 完成附着校验**之前**就绑好端口并宣告，所以它同步创建，
  // lane 之后再异步拉起。lane 全灭时路由照样工作（一切交给默认实例）。
  let biliPoolHandle = null
  let biliPoolStartError = null
  /** 路由句柄；null = 没绑上（没装 bili / 端口被占 / 池关着）。 */
  let biliRouter = null
  /** 路由当前生效的参数；参数没变就不必重建路由（重建会让 bili 失去附着目标）。 */
  let biliRouterSig = null
  let biliRouterError = null
  /** 换了路由端口/默认实例端口之后，bili 要等宿主重启才会重新附着。 */
  let biliRouterNote = ''
  /** 最近一次 bili 安装检测结果（/status 直接回传，没装 bili 时界面要能看到原因）。 */
  let biliDetected = null
  /** bili egress 日志看护子进程；只要装了 bili 就常驻，不再依赖多实例池开关。 */
  let egressGuard = null

  /**
   * 起 bili egress 日志看护（单实例）。池关闭时 bili 自己的 lane 报错也由 host 侧
   * 的清账重试兜底，这个看护负责日志里出现的、没有走到请求失败钩子的那类 400。
   *
   * @returns {void}
   */
  function startBiliEgressGuard() {
    if (egressGuard !== null || process.env.BILI_EGRESS_GUARD === '0') return
    let detected = biliDetected
    if (detected === null) {
      try {
        detected = detectBiliInstall(biliPoolScript)
      } catch {
        detected = { installed: false }
      }
    }
    if (detected?.installed !== true) return
    try {
      const script = join(dirname(fileURLToPath(import.meta.url)), 'bili-egress-guard.mjs')
      const child = spawn(process.execPath, [script], {
        cwd: dirname(script),
        stdio: 'ignore',
        windowsHide: true,
      })
      child.on('error', (error) => {
        ctx.logger.warn(`[model-failover] bili egress 看护启动失败：${String(error?.message ?? error)}`)
      })
      child.unref()
      egressGuard = child
      ctx.logger.info(`[model-failover] bili egress 看护已启动（pid ${child.pid ?? '未知'}）`)
    } catch (error) {
      ctx.logger.warn(`[model-failover] bili egress 看护启动失败：${String(error?.message ?? error)}`)
    }
  }
  /**
   * 记下「本插件接管了附着宣告」，并把原值留给还原用。
   *
   * @param {string} value 写进 `BILLION_CONTEXT_ATTACH` 的 origin。
   * @returns {void}
   */
  function ownAttachEnv(value) {
    const previous = process.env['BILLION_CONTEXT_ATTACH']
    ownedAttachPrevious = previous
    ownedAttachValue = value
    process.env['BILLION_CONTEXT_ATTACH'] = value
  }

  /**
   * 把环境变量恢复成本插件接管之前的样子。重复调用无害。
   *
   * 只还原**本插件自己写过、且环境里现在还是那条**的宣告：别人后来改过就不动它。
   *
   * @returns {void}
   */
  function restoreAttachEnv() {
    if (ownedAttachValue === null) return
    if (process.env['BILLION_CONTEXT_ATTACH'] !== ownedAttachValue) {
      // 不是我们写的那条了（别人覆盖过）：留着不动，只放弃归属。
      ownedAttachValue = null
      ownedAttachPrevious = null
      return
    }
    if (ownedAttachPrevious === undefined) delete process.env['BILLION_CONTEXT_ATTACH']
    else process.env['BILLION_CONTEXT_ATTACH'] = ownedAttachPrevious
    ownedAttachValue = null
    ownedAttachPrevious = null
  }

  /**
   * 路由绑不上/已经没了时**无条件**撤回附着宣告。
   *
   * 留着一条指向没人听的 origin 比没有宣告糟糕得多：bili 会拒绝派生兜底实例，模型流量
   * 整片直连且不压缩（真机 09:33:12 起连续 `proxy respawn failed`）。这里不依赖「本挂载
   * 是否写过」——旧挂载留下的那条同样要收干净。
   *
   * @param {number} routerPort 本插件的路由端口。
   * @returns {boolean} 是否真的撤掉了一条。
   */
  function withdrawAttachEnv(routerPort) {
    const current = process.env['BILLION_CONTEXT_ATTACH']
    if (typeof current !== 'string' || current === '') return false
    if (ownedAttachValue !== null && current === ownedAttachValue) {
      restoreAttachEnv()
      return true
    }
    if (current === `http://127.0.0.1:${routerPort}`) {
      delete process.env['BILLION_CONTEXT_ATTACH']
      ownedAttachValue = null
      ownedAttachPrevious = null
      return true
    }
    return false
  }

  /**
   * 同步预置路由：检测 bili → 绑端口 → 宣告 attach。
   *
   * 同步是刻意的：bili 的附着校验在它自己的 bootstrap 之后（要发几次网络请求），
   * 而 `server.listen()` 在调用内就把套接字绑好。晚一拍就可能让 bili 校验时发现目标
   * 不可达——而它对「显式附着目标不可达」的处理是**不再派生第二个实例**，模型流量会一直失败。
   *
   * @param {object} [options] 可选项。
   * @param {number} [options.readyTimeoutMs] 等线程绑上端口的时限；自愈巡检要传短值，
   *   否则每次失败都把宿主事件循环钉住 10 秒。
   * @returns {void}
   */
  function prepareBiliRouter(options = {}) {
    const eff = biliPoolEffective()
    if (!eff.enabled) return
    biliDetected = detectBiliInstall(eff.script)
    if (!biliDetected.installed) {
      biliRouterError = biliDetected.reason
      return
    }
    // 上一次挂载可能没来得及还原环境变量（`void stopBiliPoolNow()` 不等待）。先把自己
    // 留下的那条收干净，否则它会被当成「原值」在绑定失败时原样还回去。
    if (ownedAttachValue !== null) restoreAttachEnv()
    const signature = `${eff.routerPort}|${eff.lanePort}|${eff.stateDir}|${eff.homeMaxBytes}|${eff.sharedStore}`
    if (biliRouter !== null && biliRouterSig === signature) return
    const portChanged = biliRouter !== null
    if (biliRouter !== null) {
      // 同步停：新的路由马上要在同一个端口上绑定，旧线程必须先把监听套接字放掉。
      biliRouter.stopSync()
      biliRouter = null
      biliRouterSig = null
    }
    try {
      const started = startBiliRouterThread({
        port: eff.routerPort,
        homePort: eff.lanePort,
        stateDir: eff.stateDir,
        homeMaxBytes: eff.homeMaxBytes,
        sharedStore: eff.sharedStore,
        // 设置页要显示会话名，而名字来自共享索引；设置页只读状态、不发流量，
        // 所以让 status() 在扫描过期时自己补一次。
        refreshOnStatus: true,
        ...(typeof options.readyTimeoutMs === 'number' ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
        log: (line) => ctx.logger.info(`[model-failover] bili 路由：${line}`),
        onBindError: (error) => {
          // 端口没拿到就必须立刻撤回宣告：让 bili 附着到一个不存在的 origin 会把模型流量打死，
          // 而它不会自己派生兜底实例。这里必须是无条件撤回——本挂载还没写过环境变量，
          // 旧挂载留下的那条同样要收掉。
          withdrawAttachEnv(eff.routerPort)
          biliRouterError = `路由端口 ${eff.routerPort} 绑定失败：${String(error && error.message ? error.message : error)}`
          ctx.logger.warn(`[model-failover] bili 路由不可用：${biliRouterError}`)
        },
      })
      // 线程句柄是同步等绑定之后才返回的，所以「没绑上」在这里就能判定。
      // 绝不能带着一个没在听的端口往下走：那会把附着目标宣告给一个死 origin。
      if (started.listening !== true) {
        biliRouter = null
        biliRouterSig = null
        if (withdrawAttachEnv(eff.routerPort)) {
          ctx.logger.warn(`[model-failover] bili 路由：已撤回指向 ${eff.routerPort} 的附着宣告（端口没在听）`)
        }
        if (biliRouterError === null) {
          biliRouterError = `路由端口 ${eff.routerPort} 没有绑上`
          ctx.logger.warn(`[model-failover] bili 路由不可用：${biliRouterError}`)
        }
        return
      }
      biliRouter = started
      ownAttachEnv(`http://127.0.0.1:${biliRouter.port}`)
      biliRouterSig = signature
      biliRouterError = null
      biliRouterNote = portChanged
        ? '路由端口或默认实例端口变了：bili 已经附着在旧入口上，要重启宿主才会重新附着'
        : ''
      if (biliRouterNote !== '') ctx.logger.warn(`[model-failover] bili 路由：${biliRouterNote}`)
    } catch (err) {
      biliRouter = null
      biliRouterSig = null
      withdrawAttachEnv(eff.routerPort)
      biliRouterError = String(err && err.message ? err.message : err)
      ctx.logger.warn(`[model-failover] bili 路由启动失败：${biliRouterError}`)
    }
  }

  async function startBiliPoolNow() {
    const eff = biliPoolEffective()
    if (!eff.enabled) return
    if (biliRouter === null) {
      // 池开着但路由没起来（没装 bili / 端口被占）：不起 lane，只把原因报给 /status。
      biliPoolStartError = biliRouterError ?? '路由未就绪'
      return
    }
    try {
      const poolModule = await import(BILI_POOL_HOST_MODULE)
      biliPoolHandle = await poolModule.startBiliPool({
        logger: ctx.logger,
        router: biliRouter,
        onFatal: (reason) => {
          // 池保不住它的承诺（默认实例起不来）：撤回附着宣告并收掉路由，
          // 让 bili 在下一轮校验里自己拉起单实例，而不是把模型流量挂在一个空 origin 上。
          ctx.logger.warn(`[model-failover] bili 路由撤回：${reason}`)
          void stopBiliPoolNow().then(() => { biliRouterError = reason })
        },
        options: {
          enabled: true,
          lanes: eff.lanes,
          basePort: eff.basePort,
          lanePort: eff.lanePort,
          stateDir: eff.stateDir,
          biliScript: biliDetected?.script ?? eff.script,
          healthIntervalMs: eff.healthMs,
          pageCacheKib: eff.pageCacheKib,
          sharedStore: eff.sharedStore,
        },
      })
      biliPoolStartError = null
    } catch (err) {
      biliPoolStartError = String(err && err.message ? err.message : err)
      ctx.logger.warn(`[model-failover] bili 池启动失败：${biliPoolStartError}`)
    }
  }

  /** 正在进行中的停/起次数：自愈巡检看到它就这一轮不插手。 */
  let biliPoolTransitions = 0

  /**
   * 关掉池：先收路由线程并撤回宣告，再停 lane。重复调用无害。
   *
   * 顺序和旧版**相反**，这是刻意的：卸载/重建时新挂载会立刻在同一个端口上起新路由，
   * 旧线程必须先把监听套接字放掉。旧版先 `await handle.stop()`（要跨线程往返撤分流）
   * 再 `await biliRouter.stop()`，而卸载路径又是 `void stopBiliPoolNow()` 不等待——
   * 新挂载的 `prepareBiliRouter()` 于是绑不上端口，池再也起不来（真机 09:32:56 杀光
   * 5 条 lane 之后就是这条）。`stopSync()` 用 `Atomics.wait` 等线程放掉套接字，调用返回
   * 时端口已经空了。
   *
   * @returns {Promise<void>} 池句柄收完。
   */
  async function stopBiliPoolNow() {
    biliPoolTransitions += 1
    try {
      if (biliRouter !== null) {
        const router = biliRouter
        biliRouter = null
        biliRouterSig = null
        try { router.stopSync() } catch (err) {
          ctx.logger.warn(`[model-failover] bili 路由停止时出错：${String(err && err.message ? err.message : err)}`)
        }
      }
      // 路由已经不在了，宣告必须当场撤回：留着它等于让 bili 守着一个没人听的 origin。
      restoreAttachEnv()
      if (biliPoolHandle !== null) {
        const handle = biliPoolHandle
        biliPoolHandle = null
        try { await handle.stop() } catch (err) {
          ctx.logger.warn(`[model-failover] bili 池停止时出错：${String(err && err.message ? err.message : err)}`)
        }
      }
      biliRouterNote = ''
    } finally {
      biliPoolTransitions -= 1
    }
  }

  /**
   * 按当前设置重建池：设置页改完立刻生效，不必重启宿主。
   *
   * 停旧起新而不是「热改」：实例数、端口、状态目录任何一项变化都要换进程树，
   * 重建是唯一能保证「新参数全量生效、旧进程不残留」的顺序。撤分流与停进程分开做，
   * 中间那一瞬的请求仍走 bili 自己的单实例，不会掉在半路。
   *
   * @returns {Promise<object>} 重建后的 /status.biliPool。
   */
  async function restartBiliPoolNow() {
    biliPoolTransitions += 1
    try {
      await stopBiliPoolNow()
      const eff = biliPoolEffective()
      if (eff.enabled) {
        prepareBiliRouter()
        await startBiliPoolNow()
      }
    } finally {
      biliPoolTransitions -= 1
    }
    return describeBiliPool()
  }

  /** /status 用：生效参数、配置出厂值、bili 安装检测、路由现场与 lane 健康。 */
  async function describeBiliPool() {
    const eff = biliPoolEffective()
    const base = {
      configured: biliPoolEnabled,
      effective: { ...eff, script: undefined },
      config: {
        enabled: biliPoolEnabled,
        sharedStore: biliPoolSharedStore,
        lanes: biliPoolLanes,
        basePort: biliPoolBasePort,
        lanePort: biliPoolLanePort,
        routerPort: biliPoolRouterPort,
        homeMaxBytes: biliPoolHomeMaxBytes,
        stateDir: biliPoolStateDir,
        healthMs: biliPoolHealthMs,
        pageCacheKib: biliPoolPageCacheKib,
      },
      overrides: {
        enabled: settings.biliPool !== null,
        sharedStore: settings.biliPoolSharedStore !== null,
        lanes: settings.biliPoolLanes !== null,
        basePort: settings.biliPoolBasePort !== null,
        lanePort: settings.biliPoolLanePort !== null,
        routerPort: settings.biliPoolRouterPort !== null,
        homeMaxBytes: settings.biliPoolHomeMaxBytes !== null,
        stateDir: settings.biliPoolStateDir !== null,
        healthMs: settings.biliPoolHealthMs !== null,
        pageCacheKib: settings.biliPoolPageCacheKib !== null,
      },
      lanePort: eff.lanePort,
      routerPort: eff.routerPort,
      stateDir: eff.stateDir,
      bili: biliDetected ?? detectBiliInstall(eff.script),
      router: biliRouter === null ? null : await biliRouter.status(),
      routerError: biliRouterError,
      note: biliRouterNote,
      startError: biliPoolStartError,
    }
    if (biliPoolHandle === null) {
      return {
        enabled: eff.enabled,
        attached: false,
        ...base,
        reason: eff.enabled
          ? (biliRouterError ?? biliPoolStartError ?? '启动中')
          : '总开关未开启（config.biliPool 或设置页）',
        lanes: [],
        healthy: [],
      }
    }
    try {
      // 顺序要紧：池自己的 status 里也带 enabled（表示句柄存在），
      // 生效开关必须以设置页/配置算出来的 eff.enabled 为准，所以它放在最后。
      return { ...base, ...(await biliPoolHandle.status()), enabled: eff.enabled }
    } catch (err) {
      return { enabled: eff.enabled, attached: false, ...base, reason: `读取池状态失败：${String(err && err.message ? err.message : err)}`, lanes: [], healthy: [] }
    }
  }

  /* ==================== bili 池自愈巡检 ==================== */
  //
  // 池开着但路由/池没起来时自己再试一次。旧版**没有**这条路径：路由线程一旦没绑上
  // （端口被占、插件重载竞态）或中途退出，`startBiliPoolNow` 就停在「路由未就绪」，
  // lane 一条都不会再拉起，界面上只剩一句红字——真机 2026-12-11 09:32 之后整整 6 分钟
  // 就是这个状态，只能重启宿主。
  const BILI_POOL_WATCHDOG_MS = 30_000
  /** 自愈时等路由线程绑端口的时限：巡检不该把宿主事件循环钉住 10 秒。 */
  const BILI_POOL_WATCHDOG_READY_MS = 2_000
  /** 连续失败后的退避，封顶 5 分钟：端口被别人占着时不该拿 spawn 当忙等。 */
  const BILI_POOL_WATCHDOG_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000]
  /** @type {NodeJS.Timeout|null} */
  let biliPoolWatchdogTimer = null
  let biliPoolWatchdogBusy = false
  let biliPoolWatchdogFailures = 0
  let biliPoolWatchdogNextAt = 0

  /**
   * 记一次自愈失败并安排下次重试。
   * @param {string} reason 为什么没成功。
   * @returns {void}
   */
  const scheduleBiliPoolRetry = (reason) => {
    const backoff = BILI_POOL_WATCHDOG_BACKOFF_MS[Math.min(biliPoolWatchdogFailures, BILI_POOL_WATCHDOG_BACKOFF_MS.length - 1)]
    biliPoolWatchdogFailures += 1
    biliPoolWatchdogNextAt = Date.now() + backoff
    ctx.logger.warn(
      `[model-failover] bili 池自愈未成功（${reason}）；${Math.round(backoff / 1000)}s 后再试（第 ${biliPoolWatchdogFailures} 次）`,
    )
  }

  /**
   * 一轮自愈：路由没了就整套重建，池没起来就只补池。
   * @returns {Promise<void>} 本轮结束。
   */
  const healBiliPool = async () => {
    if (disposed || biliPoolWatchdogBusy || biliPoolTransitions > 0) return
    if (Date.now() < biliPoolWatchdogNextAt) return
    const eff = biliPoolEffective()
    if (!eff.enabled) return
    // 没装 bili 就别空转：每轮都要重新探测安装。
    if (biliDetected !== null && biliDetected.installed === false) return
    const routerDead = biliRouter === null || biliRouter.listening === false
    const poolMissing = biliPoolHandle === null
    if (!routerDead && !poolMissing) {
      biliPoolWatchdogFailures = 0
      biliPoolWatchdogNextAt = 0
      return
    }
    biliPoolWatchdogBusy = true
    try {
      if (routerDead) {
        // 池句柄引用的是那个已经死了的路由线程：它既发布不出去，撤分流也会抛错，
        // 只能整套重建（lane 会被停掉再拉起，但此刻流量本来就已经断了）。
        ctx.logger.warn(
          `[model-failover] bili 池自愈：路由${biliRouter === null ? '没起来' : '线程已不在'}，重建路由与池`,
        )
        await stopBiliPoolNow()
        prepareBiliRouter({ readyTimeoutMs: BILI_POOL_WATCHDOG_READY_MS })
        if (biliRouter !== null) await startBiliPoolNow()
      } else {
        ctx.logger.warn('[model-failover] bili 池自愈：路由在听但池没起来，重新拉起池')
        await startBiliPoolNow()
      }
      if (biliRouter !== null && biliPoolHandle !== null) {
        biliPoolWatchdogFailures = 0
        biliPoolWatchdogNextAt = 0
        ctx.logger.info('[model-failover] bili 池自愈成功')
      } else {
        scheduleBiliPoolRetry(biliRouterError ?? biliPoolStartError ?? '路由或池仍未就绪')
      }
    } catch (err) {
      scheduleBiliPoolRetry(String(err && err.message ? err.message : err))
    } finally {
      biliPoolWatchdogBusy = false
    }
  }

  /** 启动自愈巡检（幂等）。 */
  function startBiliPoolWatchdog() {
    if (biliPoolWatchdogTimer !== null) return
    biliPoolWatchdogTimer = setInterval(() => { void healBiliPool() }, BILI_POOL_WATCHDOG_MS)
    if (typeof biliPoolWatchdogTimer?.unref === 'function') biliPoolWatchdogTimer.unref()
  }

  if (biliPoolEffective().enabled) {
    prepareBiliRouter()
    void startBiliPoolNow()
  }
  // 巡检与总开关无关地开着：设置页稍后把池打开时也该有自愈，关闭时它自己空转返回。
  startBiliPoolWatchdog()
  // 日志看护同样与池开关无关：池关闭时 bili 自己的 lane（例如 18794）报 egress_identity 也要有人清账本。
  startBiliEgressGuard()
  /* ==================== CodeArts 凭据镜像 ==================== */
  //
  // 把 dsh-codearts 账号库里的 AK/SK/token 持续写进 bili 重签用的 credentials ref。
  // 与 qoder shim 不同，这里没有「装不上就只告警」的分支：没有 credentials 服务或没有
  // 账号库时模块自己跳过并记录原因，/status.resignBridge 会把原因原样回传。
  /** 设置页改了开关/间隔就按新值重挂，不重启宿主。 */
  function resignEffectiveSettings() {
    return {
      enabled: typeof settings.resignBridgeEnabled === 'boolean' ? settings.resignBridgeEnabled : codeartsResignBridgeEnabled,
      intervalSeconds: Number.isInteger(settings.resignBridgeIntervalSeconds)
        ? settings.resignBridgeIntervalSeconds
        : codeartsResignIntervalSeconds,
    }
  }
  let resignBridgeHandle = null
  try {
    resignBridgeHandle = startCodeartsResignBridge({
      ctx,
      logger: ctx.logger,
      settings: resignEffectiveSettings(),
      fallbackRefs: codeartsResignFallbackRefs,
    })
  } catch (e) {
    ctx.logger.warn(`[model-failover] codearts 凭据镜像挂载失败：${String((e && e.message) || e)}`)
  }
  /** /status 用：镜像此刻的开关、间隔、落点与最近一次结果 */
  function describeResignBridge() {
    if (resignBridgeHandle !== null) return resignBridgeHandle.status()
    return {
      enabled: false, intervalSeconds: codeartsResignIntervalSeconds, fallbackRefs: codeartsResignFallbackRefs,
      lastSyncAt: null, lastWroteCount: 0, lastError: null, skipReason: '挂载失败（见日志）', mirroredRefs: [], accountCount: 0,
    }
  }

  // 挂载即体检：配置里本来就有的压缩旁路模型，不必等它失败一次才让人知道。
  //
  // bili 的原生通道可能在本插件之后才 apply（判定量是它 apply 时置位的），所以「此刻
  // 不算压缩」时再复查几拍——不把插件装载顺序误报成配置问题，也不无条件延迟。
  const noticeCompressionGaps = () => {
    const guard = describeCompressionGuard()
    if (!guard.enabled) return true
    if (!guard.biliActive) return false
    if (guard.downgradedModels.length === 0) return true
    const gapProviders = [...new Set(guard.downgradedModels.map(m => m.provider))]
    ctx.logger.warn(`[model-failover] billion-context 正在压缩，但配置里有 ${guard.downgradedModels.length} 个模型的端点它认不出、拿不到压缩（${gapProviders.join('/')}）：这些模型只作分组里的兜底候选。`)
    return true
  }
  if (!noticeCompressionGaps()) {
    void (async () => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 500))
        if (disposed) return
        if (noticeCompressionGaps()) return
      }
    })()
  }

  ctx.logger.info(`[model-failover-manager ${HOST_VERSION}] mounted from ${PLUGIN_FILE} (agent.model.select routing + request-finish/request-error compat + microtask auto continuation + compression guard + qoder compress shim + trae compress shim + codearts resign bridge + concurrency gate with temporary capacity switching + speed board + agent/error entry + continuation failsafe + routing time gates (multi-group windows / weekdays / allow-or-deny / enabled) + account handoff disabled by default + route key = provider+model with model-name normalization + failure self-heal probe (off by default, settings.failedSelfHeal)`)

  // 自愈巡检：模型被记成当日失败后就不再参与路由，于是它再也没机会「成功一轮」来自
  // 己清掉那条记录——没有这条巡检，失败记录只能等日界才消失，上游早就恢复的模型
  // 会被一直挡住。巡检发最小探测请求，探通就放行。
  startSelfHeal()

  /* ==================== 分组前端 ==================== */
  //
  // 默认关闭（config.groupFront !== true）：前端本身不改任何路由行为，只有会话
  // 真的被指到它上面才有意义。装不上只告警，行为回到今天。
  const groupFrontConfigEnabled = config.groupFront === true
  const groupFrontConfigPort = Number.isInteger(config.groupFrontPort) && config.groupFrontPort > 0 && config.groupFrontPort < 65536
    ? config.groupFrontPort
    : GROUP_FRONT_PORT_DEFAULT
  /** 分组前端句柄（卸载时停掉）。 */
  let groupFrontHandle = null
  /** 注册表路由的句柄（前端停掉时一并注销）。 */
  let groupFrontAdapter = null
  /** 目录条目（设置页 / 模型选择器靠它显示这个提供商；前端停掉时一并释放）。 */
  let groupFrontDirectory = null
  /** 启动失败原因，供 /status 与日志说明。 */
  let groupFrontStartError = null
  /**
   * 前端用的路由解析：与局域网网关的 lanResolveRoute 同一套匹配顺序（别名 → 分组名 → 组 id），
   * 但**不要求该分组已对局域网开放**——前端是本机自己的会话流量，与局域网开关无关。
   *
   * @param {string} name - 会话选中的 model 字段（分组在局域网里配的别名，缺省为分组名）。
   * @returns {{id: string, name: string, groupId: string}|null} 路由；找不到为 null。
   */
  function frontResolveRoute(name) {
    const wanted = String(name ?? '').trim()
    if (!wanted) return null
    const usable = groups.filter(g => g.enabled !== false)
    const group = usable.find(g => lanAliasOf(g) === wanted)
      ?? usable.find(g => String(g.name) === wanted)
      ?? usable.find(g => g.id === wanted)
    if (group === undefined) return null
    return { id: lanAliasOf(group), name: lanAliasOf(group), groupId: group.id }
  }

  /** 前端注入的回调：路由解析换成 frontResolveRoute，其余（候选、记账、llm）与局域网共用。 */
  const frontRuntime = { ...lanRuntime, resolveRoute: frontResolveRoute }

  /** 会话接管的生效值：settings 里覆盖过就用它，否则跟随 config（groupFrontRoute）。 */
  function groupFrontRouteEffective() {
    return typeof settings.groupFrontRoute === 'boolean' ? settings.groupFrontRoute : config.groupFrontRoute === true
  }

  /** 注册表路由的重试定时器（插件加载时 llm 服务可能还没挂上）。 */
  let groupFrontRegisterTimer = null

  /**
   * 尝试把 mfm-group-front 注册进 llm 注册表。
   * @returns {Promise<boolean>} 是否已注册。
   */
  async function registerGroupFrontRoute() {
    if (groupFrontHandle === null) return false
    if (groupFrontAdapter !== null) return true
    try {
      const adapterModule = await import(GROUP_FRONT_ADAPTER_MODULE + '?v=' + GROUP_FRONT_ADAPTER_BUILD)
      groupFrontAdapter = adapterModule.registerGroupFrontAdapter({
        ctx,
        baseUrl: `http://127.0.0.1:${groupFrontHandle.status().port}/v1`,
        listRoutes: () => groups.filter(g => g.enabled !== false).map(g => lanAliasOf(g)),
        logger: ctx.logger,
      })
    } catch (err) {
      groupFrontAdapter = null
      groupFrontStartError = String(err && err.message ? err.message : err)
      ctx.logger.warn(`[model-failover] 注册路由 mfm-group-front 失败：${groupFrontStartError}`)
      return false
    }
    if (groupFrontAdapter === null) return false
    groupFrontStartError = null
    ctx.logger.info('[model-failover] 已注册路由 mfm-group-front（会话选中它 + 分组路由别名即走前端）')
    // 目录条目：没有它，注册表里有路由但设置页与模型选择器看不到这个提供商。
    // displayName 必须非空（宿主要求，空串整批 INVALID_DIRECTORY）。失败只告警。
    try {
      const llm = ctx.get('llm')
      if (llm !== null && llm !== undefined && typeof llm.registerConfigurableProviders === 'function') {
        groupFrontDirectory = llm.registerConfigurableProviders([{ provider: GROUP_FRONT_PROVIDER_ID, displayName: '分组前端' }])
        ctx.logger.info('[model-failover] 已注册目录条目「分组前端」（模型选择器与设置页可见）')
      }
    } catch (err) {
      ctx.logger.warn(`[model-failover] 注册分组前端的目录条目失败（界面上可能看不到它）：${String(err && err.message ? err.message : err)}`)
    }
    return true
  }

  /** llm 服务可能晚于插件加载：没注册上就每 2 秒再试，最多 2 分钟。 */
  function armGroupFrontRegisterRetry() {
    if (groupFrontRegisterTimer !== null) return
    let tries = 0
    groupFrontRegisterTimer = setInterval(() => {
      tries += 1
      if (groupFrontHandle === null || tries > 60) {
        clearInterval(groupFrontRegisterTimer)
        groupFrontRegisterTimer = null
        return
      }
      void registerGroupFrontRoute().then((ok) => {
        if (!ok) return
        clearInterval(groupFrontRegisterTimer)
        groupFrontRegisterTimer = null
      })
    }, 2000)
  }

  /** 开关与端口的生效值：settings 里覆盖过就用它，否则跟随 config 出厂值。 */
  function groupFrontEffective() {
    const enabled = typeof settings.groupFront === 'boolean' ? settings.groupFront : groupFrontConfigEnabled
    const port = Number.isInteger(settings.groupFrontPort) && settings.groupFrontPort > 0 && settings.groupFrontPort < 65536
      ? settings.groupFrontPort
      : groupFrontConfigPort
    return { enabled, port }
  }

  /** /status 与界面用的现场：是否在监听、端口、启动失败原因。 */
  function describeGroupFront() {
    const eff = groupFrontEffective()
    const st = groupFrontHandle === null ? null : groupFrontHandle.status()
    return {
      enabled: eff.enabled,
      route: groupFrontRouteEffective(),
      registered: groupFrontAdapter !== null,
      port: st?.port ?? eff.port,
      running: st !== null && st.listening === true,
      startError: groupFrontStartError,
    }
  }

  /** 按当前设置启动；失败只告警（行为回到今天：会话仍直连各渠道）。 */
  async function startGroupFrontNow() {
    if (groupFrontHandle !== null) return
    try {
      const frontModule = await import(GROUP_FRONT_MODULE + '?v=' + GROUP_FRONT_BUILD)
      groupFrontHandle = await frontModule.startGroupFront({ port: groupFrontEffective().port, logger: ctx.logger, runtime: frontRuntime })
      groupFrontStartError = null
      ctx.logger.info(`[model-failover] 分组前端已就绪：127.0.0.1:${groupFrontHandle.status().port}（model 填组 id；分组内部换模型对 bili 不可见）`)
      // 注册表里那条指向前端的路由：会话选中它 + 路由别名，就走前端。
      // 插件加载时 llm 服务可能还没挂上：没注册上就定时重试。
      if (!(await registerGroupFrontRoute())) {
        ctx.logger.warn('[model-failover] 分组前端已起，但路由 mfm-group-front 暂时没注册上（llm 服务未就绪）：2 秒后重试')
        armGroupFrontRegisterRetry()
      }
    } catch (err) {
      groupFrontStartError = String(err && err.message ? err.message : err)
      ctx.logger.warn(`[model-failover] 分组前端未启动：${groupFrontStartError}（行为回到今天：会话仍直连各渠道）`)
    }
  }

  /** 停掉前端（幂等）。 */
  async function stopGroupFrontNow() {
    if (groupFrontRegisterTimer !== null) { clearInterval(groupFrontRegisterTimer); groupFrontRegisterTimer = null }
    const handle = groupFrontHandle
    groupFrontHandle = null
    const registration = groupFrontAdapter
    groupFrontAdapter = null
    const directory = groupFrontDirectory
    groupFrontDirectory = null
    if (directory !== null) { try { directory() } catch { /* 释放失败不该让设置页失败 */ } }
    if (registration !== null) { try { registration.dispose() } catch { /* 注销失败不该让设置页失败 */ } }
    if (handle === null) return
    try { await handle.stop() } catch { /* 关不掉也不该让设置页失败 */ }
  }

  if (groupFrontEffective().enabled) void startGroupFrontNow()

  /* ==================== 清理 ==================== */
  ctx.effect(() => () => {
    disposed = true
    disposeCreated()
    disposeAgentGone()
    disposeStatus()
    disposeApiStatus()
    disposeLlmStream()
    disposeSessionEvent()
    disposeError()
    disposeRequestFinish()
    disposeAgentError()
    disposeStop()
    // 自愈巡检定时器随插件一起结束：卸载后不该再往上游打探测请求。
    if (selfHealTimer !== null) { clearInterval(selfHealTimer); selfHealTimer = null }
    if (qoderShimHandle) qoderShimHandle.stop()
    if (qoderImageBudgetHandle) qoderImageBudgetHandle.stop()
    if (traeShimHandle) traeShimHandle.stop()
    if (doubaoShimHandle) doubaoShimHandle.stop()
    void stopLanGatewayNow()
    void stopGroupFrontNow()
    void stopBiliPoolNow()
    if (biliPoolWatchdogTimer !== null) { clearInterval(biliPoolWatchdogTimer); biliPoolWatchdogTimer = null }
    if (egressGuard !== null) {
      try { egressGuard.kill() } catch { /* 看护可能已自行退出 */ }
      egressGuard = null
    }
    if (resignBridgeHandle) resignBridgeHandle.stop()
    if (routeDisposer) routeDisposer()
    // 兜底闹钟随插件一起结束：卸载后既没人投递，也不该再留定时器
    for (const timer of continuationTimers.values()) clearTimeout(timer)
    continuationTimers.clear()
    // 卸载即收尾落盘：线程路径每条样本都是当场写下去的，这里只需结束线程；
    // 退路路径仍有 1.5s 的待写窗口，必须刷新一次。
    if (metricsWriter !== null) { metricsWriter.stop(); metricsWriter = null }
    else flushMetrics()
  }, 'model-failover-manager: unmount')
}
