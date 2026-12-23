# model-failover-manager

DSH 插件：把 composer 的模型选择位换成带「路由分组」的选择弹窗，并在模型彻底失败后自动切换到组内下一个可用模型。依赖 [dsh-llm-error-retry](https://github.com/liaoyuqing/dsh-llm-error-retry)，并在弹窗里内嵌它的「错误重试」页签——一次安装即可用。

**免费模型**：免费渠道页签一键安装六个渠道插件，把华为云 CodeArts、腾讯 CodeBuddy、阿里 Qoder（通义灵码）、字节 TRAE、MiniMax Code、智谱 ZCode、Gemini Code Assist、Cline、魔搭 ModelScope、有道 LobsterAI 等 23 个平台的免费额度模型接进模型列表。**模型路由**把多个免费平台的模型编进同一个分组：某个平台积分用完或请求失败时，自动切到组内下一个可用模型并继续本轮，会话不再中断。也**支持局域网转发**：把分组以 OpenAI 兼容接口开放给同网段其它程序，切换仍在服务端静默完成。

> 界面里叫「模型故障转移」。设置入口：**设置 → 模型故障转移**。

![模型页签：左侧供应商列表，右侧模型清单，顶部是路由分组、绑定模式与新会话默认](docs/preview-model-selection.png)

弹窗七个页签，按排障时的动线排列：

| 页签 | 做什么 |
| --- | --- |
| **模型** | 左栏供应商、右栏模型，点 ＋ 加进分组（已在组内的那条再点一次即剔除）；顶部选路由分组、绑定模式与「新会话默认」。左栏顶部有**搜索框**（手机上在胶囊条上方），按供应商名或 id 筛 |
| **路由分组** | 每组一份有序模型清单（数字越小越先试），可配多组时间闸门（每组多段时段、生效星期、仅此时段可路由或时段内禁用、启用开关），就地用 ↑ ↓ 调优先级、✕ 移出分组，分组数据行内可直接改优先级、权重与并发上限并显示当前并发，逐个开关失败/禁用 |
| **数据看板** | 每个模型的首字延迟、输出速度、token 用量、并发现场、成功率；可一键测速、按当前排序重设优先级 |
| **失败模型** | 当日彻底失败的模型与最近一次失败原因，逐个或一键全部恢复 |
| **错误重试** | 内嵌 `dsh-llm-error-retry` 自己的配置页，保存即生效 |
| **免费渠道** | Providers Hub / Our Free Model / CodeArts / WorkBuddy / Trae / Qoder 六个能直接补免费模型的插件，带 GitHub 地址与一键安装（Providers Hub 排第一张，其余按 Our Free Model、CodeArts、WorkBuddy、Trae、Qoder 的顺序） |
| **局域网** | 把分组以 OpenAI 兼容接口（`/v1/models`、`/v1/chat/completions`、`/v1/responses`）开放给同一局域网内的其它程序；总开关 + 每组单独开关，`model` 字段填路由名 |

## 界面

![路由分组页签：每组一份有序模型清单，每个模型带失败与禁用开关](docs/preview-routing-groups.png)

![数据看板页签：首字延迟、输出速度、token 用量、并发与状态，可按当前排序重设优先级](docs/preview-dashboard.png)

![失败模型页签：当日彻底失败的模型与最近一次失败原因](docs/preview-failed-models.png)

![错误重试页签：内嵌 dsh-llm-error-retry 自己的配置页，顶部一条只读状态栏](docs/preview-error-retry.png)

![免费渠道页签：每张卡片带 GitHub 地址、复制链接与一键安装](docs/preview-free-channels.png)

---

## 它做什么

- **接管模型选择位**：以 `priority: -1` 注册 `conversation.input.model`，遮蔽内置选择器。
  - 「弹窗模式」为左右分区弹窗（左：供应商，右：模型），右侧含「模型」「路由分组」「数据看板」「失败模型」「错误重试」「免费渠道」「局域网」七个页签；「错误重试」整块留给重试插件自己渲染的配置页，「免费渠道」整块放推荐卡片（两者都让出左栏）。**新装默认开启**。
  - 关掉后是紧凑下拉，一屏只列十几个模型，没有分栏与页签。
  - 左栏可以**搜供应商**：顶部一个搜索框，按显示名或 provider id 筛（显示的是「DeepSeek 账号」这类友好名，搜「deepseek」或「DeepSeek 账」都认）。命中第一条按回车直接跳过去；搜空了会告诉你「没有匹配的提供商」。手机上左栏收成顶部一排胶囊，搜索框放在胶囊条上方，同一个搜索词两处共用。
  - 触发区显示 **供应商 · 模型名 · 思考强度**；已绑定分组时另有一个分组徽标。供应商名右边有一个**看板按钮**（三根柱子的图标），点一下直接打开弹框并停在「数据看板」页签——不用先进模型页再找页签。弹窗模式关着时也一样能开（看板页签只存在于分区弹框里），但不会改掉你「弹窗模式」这个设置。
- **路由分组**：可建多个分组，每组是一份有序模型列表（`priority` 决定尝试顺序）。页签顶部是「N 个分组」与「＋ 新建分组」，下面每个分组一张卡片：标题行是分组名、`N 个模型`、当前选择模式（点开就是下拉，换完立刻生效，不必开「编辑」），命中「本会话已绑定」时另有徽标，右侧放「绑定到本会话 / 解除绑定」与「编辑」。卡里每个模型一行——左边序号与名称（副行写 `供应商/模型 · 强度`，配了时间闸门的另加一枚 ⏱ 时段标签），中间三个指标（**优先级 / 权重 / 并发**，权重框只在加权模式下出现）加「进行中 N/Y」，右边是 **↑ ↓**（把它上移/下移一位，只交换这两个条目的 `priority`，其它模型的数字保持原样）、**失败/恢复**、**禁用/启用**、**✕**（移出本分组，删掉这一条，别的分组与时间闸门都不受影响；要加回来去「模型」页签）。优先级、权重、并发都是失焦即存；中间状态区还会用小标签标出「并发满 Ns」「限流 Ns」（带倒计时，跟着指标走）。时间闸门独占该模型行的第二行、摘要按整行宽的 80% 排，**行尾靠右**放「当日失败」「已禁用」两个标签——整行压暗（失败/禁用）后仍要一眼看到：**行首一枚 ⏱ 图标**（与弹窗里那个入口同一个字形），后面是可换行的摘要，长摘要整句读完（它原来拼在「供应商/模型」后面，编辑弹窗比页签窄，一长就只剩省略号）。整块都是灰字、无边框、无底色——摘要里已经写着「仅 …」「禁用 …」，再上色比模型名还抢眼；没配闸门的行这一格显示「全天候」，点一下就能加时段。**点图标或摘要都直接弹出该模型的时间闸门配置页**（不再先打开「编辑分组」再套一层），改完关掉即已保存。点「编辑」打开的弹窗分三段：分组名称 + 同优先级选择模式（下面一行说明这个模式怎么挑）、「路由模型」列表（可勾「按供应商分组」、多页分页，每行同样能改优先级/权重/并发并看进行中，另有强度下拉与 ⏱ 时间闸门）、「添加模型」搜索列表（点一下即加入）。
  - **同优先级选择模式**：`priority` 相同的模型属于**同一层**，层与层之间仍按数字小的先选；层内怎么挑由分组的模式决定——**顺序**（按登记次序取第一个）、**轮询**（同层轮流，每轮推进一个游标）、**加权**（按各模型权重做随机）。模式只影响同层内部，不改变层与层的先后。分组页眉的下拉与「编辑」弹窗改的是同一个字段，改完即存。
  - **权重**：每个模型一个正整数（缺省 1），只在**加权**模式下参与分配，权重越大越容易被选中；界面上权重输入框也只在加权模式下显示（切回加权会重新出现，配置不丢）。留空、0、负数或小数都按 1。
  - **并发**：路由分组页签的模型行直接显示「进行中 N」并可就地设置该模型的**全局**上限（对所有分组统一生效，见「并发与临时切换」一节）；「编辑」弹窗里的模型行同样能改。
  - 每个模型可配**多组时间闸门**，一组 = 一组时段 + 一个生效星期 + 一个模式。各组独立判定，**命中任意一组即可**。
  - 时段：一组可放**多段**（`windows`），命中任意一段就算命中；两端包含（`from` 与 `to` 都算在时段内），`from > to` 表示跨午夜（如 22 → 6）。
  - 模式决定「命中之后怎么办」：`仅此时段可路由`（白名单，落在这组时段里才参与路由）或 `时段内禁用`（黑名单，落在这组时段里就不参与路由）。两种方向不能混在一组里，要同时表达就配两组。
  - 生效星期：该组只在勾上的星期判定（0=周日 … 6=周六），没勾的日期该组不参与；一个都不勾 = 该组每天生效。所以「没勾」表示没有配置，绝不表示不可用。
  - 启用开关：停用后该组不参与判定，等同没配这一组；所有组都停用或一组都没配 = 全天候参与。
  - 星期是**每组的作用域**，不是全局第二道筛选：只有当天被该组勾上、或该组没配星期时，该组才参与判定。⏱ 按钮打开的就是这些闸门的设置弹框，行摘要会把已配置的内容写成一句话（例如「仅 9–12、14–18 · 周一、周三」「禁用 22–6(跨)」「停用：仅 1–2」「9–18」）。
- **两种绑定模式**
  - `route`：用绑定分组里的模型（会实际改变会话当前模型）。
  - `failover`：保持会话当前模型，只有它彻底失败后才兜底切到组内下一个。
- **失败后自动续跑**：监听请求失败事件（旧宿主为 `agent/request-error`；DSH 0.4.0-alpha.1 起该事件被 `agent/request-finish` 取代，只取其中的 error/aborted 结束原因。两个事件都注册，实际只会触发当前宿主对应的那个），以 prepend 注册并先 `await next()`，因此**一定是在所有重试策略都表态放弃之后**才接手。接手后标记失败、切换到组内下一个可用模型，并自动续跑，不用你重发。
  - 两条入口都接：请求失败事件（旧 `agent/request-error` / 新 `agent/request-finish` 的 error/aborted：流开起来后以 error/aborted 结束）与 `agent/error`（请求还没发出就抛，例如 `UNKNOWN_MODEL`、适配器同步报错）。任一条处置过的轮次，另一条按 `turn` 认出并跳过，不会一次失败连跳两个模型——所以本插件不依赖「自己恰好是最外层」这个前提，内层重试插件即使短路了整条瀑布链，失败仍会从 `agent/error` 那条入口被路由出去。新宿主上 `agent/request-finish` 对每次尝试结束都会派发（含成功、工具调用、max-tokens），插件只处理 `reason.kind` 为 `error`/`aborted` 的失败，其余结束原因原样 `next()` 放行，绝不在成功请求上返回 `retry`。
  - 续跑不是「同一轮内重试」：新版 dsh 在**步骤准备（pre-step）**时就把本步用于请求的 `provider/model/effort` 固定下来，`agent/request` 已废弃，在那里改模型会让宿主直接报错并让整轮崩掉。所以失败后切换走 `agent.model.select()`（写一条 durable `model/selection`，从下一个步骤生效），并在该会话回到 `idle` 后补一条续跑消息开下一轮。
- **每轮健康检查**：每次发消息（驱动器刚启动、尚未进入 `pre-step` 的窗口）都判定一次「这个会话此刻要用的模型现在还能不能用」——仍可用就保留（不覆盖你手选的模型），只有它此刻在分组内不可用（被标记当日失败、此刻不在任何启用的闸门内）才切到组内下一个可用模型；当前模型压根不在分组里时不插手。判据都是「此刻」的，时间闸门随时间变化、失败标记会被重置或过期。
- **子代理继承路由（默认行为）**：「子代理跑什么模型」由宿主在创建时决定——它把父会话请求头里的 `provider/model/effort` 复制成子代理的 AgentOptions。本插件**不写任何选择去覆盖它**，所以子代理天然继承父会话当前实际在用的模型（父会话切到组内第 2 个，子代理也跑第 2 个，不会被拽回第 1 个）。分组绑定同样沿 `session.header.parentSession` 向上继承；只有继承来的模型此刻不可路由（已失败、被禁用、此刻不在任何启用的闸门内）时才按组内优先级换一个。
- **子代理可单独选模型/分组**：子代理会话的资源位里同样能换模型、绑分组，选中即只作用于该子代理（走 `agent.model.select()`，不经宿主对子代理一律拒绝的 `sessionController.selectModel`）；它的分组选择不参与「新会话默认分组」。
- **默认分组**：新会话（startup/clear）自动沿用上次的选择（分组 + 模式）；`resume` / `compact` 不动，尊重旧会话既有选择。
- **在分组里直接停用模型**：路由分组页签里每个模型块都带两个开关——「失败」把它标记为当日失败（与自动失败共用同一份记录：日界线到期、会话成功一轮、或点「恢复」都会解除，`code=MANUAL`），「禁用」则把它**持久**挡在所有分组之外（写进分组条目的 `disabled` 字段，不随日期恢复，只由你手动「启用」解除）。两者互不覆盖：`routable()` 先判禁用再判失败。
- **会话没跑完就收尾也换模型**（`ofmSwitchOnTurnEnd`，默认开）：病态重复（模型陷进复读，机器码 `REASONING_LOOP`，也会认「病态重复 / 思考陷入重复」这类文案）、输出打到 token 上限（`turn/end` 的 `max-tokens` 收尾）、以及**非用户主动**的中断（`ABORTED`），都算「这一轮没跑完」，按与失败相同的路径切到组内下一个模型并续跑。病态重复会**先让内层表态**：装了 llm-error-retry 且开着 `reasoningLoop` 时，它先注入一条「换一种思路」的提示并按规则重试一次，用完注入上限才轮到这里换模型；输出上限仍然直接换模型（重试同一步必然再撞同一上限）。中断按取消原因区分：`user`（你按的停止）、`parent`（父会话收子代理）、`disposed`（插件卸载）留在原模型收尾，其余原因——别家插件在自己的 hook 里掐断、账号被登出后宿主自己 cancel——才换模型；原因读不出来时按「是用户停止」处理。三类都只给该模型打 `ofmDegenerateCooldownMs`（默认 10 分钟）的临时冷却——不记当日失败、不算积分耗尽，避免一次复读就把模型挡掉一整天。
- **失败模型记录**：按「使用日」记录失败模型（北京时间，日界线默认早上 8:00，可用 `failResetHour` / `failResetMinute` 或界面上的「失败整体重置时刻」改成任意时:分），同时保存失败原因（错误码 + 最近一次错误信息）。在弹窗的「失败模型」页签里可展开查看原因，也可逐个或一键全部恢复，或当场改重置时刻。到日界线自动过期；会话成功完成一轮也会立即恢复对应模型。所有时间口径固定按北京时间计算，与宿主机时区无关。
- **压缩旁路守卫（`compactionGuard`）**：`billion-context` 生效时，`qoder` / `qodercn` 这类走 WASM 加密端点的 provider 拿不到任何上下文压缩；插件把这类 provider 降为分组里的兜底候选，并在 `/status` 里标出被降级的模型与此刻正跑在无压缩链路上的会话。见「与 billion-context 的配合」一节。
- **会话里的切换卡片**：每次换模型（失败切换、并发已满切走、绑定分组、手动指定）都在会话里留一行灰字卡片，写明从谁换到谁、为什么换、什么时刻。它是**只进 UI、不进上下文**的：切换这件事不占模型的 token，也不会被模型读成一条指令。宿主自带的 `[model changed: …]` 提示默认被滤掉（`keepHostSwitchNotice`），换模型的细节由本插件自己写的续跑消息告诉模型（那条才是模型唯一能读到的切换说明）。「接管路由」与空白会话默认不记（`recordAdoptSwitch` / `recordFreshSessionSwitch`）。
- **交还控制权**：你手选模型、解绑分组或删除分组后，插件即不再接管该会话的模型。
- **换账号只对 Our Free Model 的模型生效**：少数历史上的渠道退役后账号还留在该插件的池里，因此「池里有这个 provider 的账号」不等于「这个 provider 归它管」。`codearts`（由 `dsh-codearts` 提供、账号由它自己的池管理）默认不在换号范围内，失败直接走分组路由，见 `ofmHandoffExcludeProviders`。

## 与 Our Free Model 的配合

**换账号默认关闭**（`ofmAccountHandoff`，可在 设置 → 模型故障转移 里打开）。默认关掉的缘由是它属于跨插件的兼容路径：渠道插件自己在运行时就会换号（例如 WorkBuddy 报「积分已耗尽，已改用池中另一个账号回答」时，本插件从头到尾没参与），两条路径同时动手只会互相抵消——本插件写下的池级冷却会把渠道插件本来还能用的账号一起挡掉。关掉后失败一律交给分组路由换模型，处置单一、可预测。

打开（或 config 的 `ofmAccountHandoff: true`）后，若失败的模型属于 `dsh-our-free-model` 提供的渠道，插件会**先尝试换账号**，而不是直接换模型：

- 只要该模型还有别的可用账号，就换账号重试一轮；账号试完仍失败才交给分组路由换模型。限流/节流类失败除外（见下一节）。
- 换号通过给账号写一个**池级冷却标记**实现，让该渠道适配器下次选号时跳过刚失败的账号。
- **积分感知**（`ofmCreditSkip`，默认开）：上游报出「积分不足 / 余额不足 / 额度已用尽」（机器码 `QUOTA_EXCEEDED`、HTTP 402，或文案命中）时，插件先读一次该渠道的账号积分，把**积分为 0 的账号跳过到当日日界线**（与「当日失败」同一口径，见 `failResetHour`），只给积分正常的账号写短冷却。读不到积分（渠道不提供余额查询、超时、凭据读不出）一律按「积分未知」处理，退回纯失败换号——**查询失败绝不当成 0 积分**，否则会把凭据临时失效的账号整天挡在路由之外。
- **账号积分从哪来**：`accountPool` 服务本身不暴露积分（只有账号元数据与限流标记），所以走 `dsh-our-free-model` 自己的 `POST /api/channel-pack` RPC（`credits.balances`），用自签的浏览器会话 cookie 认证——与 Jet Hub 诊断链路同一套机制。该接口**逐账号顺序打上游**（30 个账号 ≈ 30 次请求），因此只在报出额度类失败时才查一次，结果按渠道缓存 `ofmCreditCacheMs`（默认 60s），并带 `ofmCreditProbeTimeoutMs`（默认 8s）超时。
- 该渠道**全部**可用账号积分都是 0 时不做无意义换号：不写任何跳过标记（否则渠道直接选不出号，看起来像账号池坏了），直接交给分组路由换模型。
- 只把**可用账号**里 0 积分的那些跳过：渠道包的余额接口按渠道返回**全部**账号（含已停用、已对当前模型冷却的），它们本来就不参与选号，若把停用账号的 0 积分也算进「可用账号全都没钱」，就会平白放弃一次本可成功的换号。
- 插件**不读取也不修改**该渠道的凭据；只通过它注册的 `accountPool` 服务调用 `getAvailableAccount` / `updateModelRateLimit` / `listAccountsByProvider`。
- 未安装该插件时，这段逻辑静默跳过。
- 「属于哪个插件」由 `ofmHandoffExcludeProviders` 决定，而不是由池里有没有账号决定：池是按 provider 字符串存的持久表，渠道退役后账号条目仍在，只看账号会把别的插件提供的模型也卷进换号流程（例如 `codearts` 的 429 被当成换号，冷却一个本次没用到的账号，还挡掉了本该发生的分组路由）。默认排除 `codearts`。

### 六个免费渠道插件的 provider 前缀

「免费渠道」页签里的六个插件都会往宿主 llm 注册 provider，其中好几个用**同名 id**：`qoder`、`qodercn`、`trae`、`cline`、`loomy`、`raccoon`、`minimax`、`zcode`、`gemini`、`codearts`、`workbuddy` …。宿主的 `llm` 注册表对同一个 provider 只允许一个 adapter（`packages/llm/llm/src/index.ts` 的 `prepareRoutes` 会抛 `DUPLICATE_ADAPTER`，且整组 all-or-nothing），后注册的一方要么撞错，要么被 `registerAdapterIdempotent` 静默吞掉——两条路都表现为「装了但模型没出现」。

方案是**每个插件一个 provider 前缀**，用插件名各单词的首字母：

| 插件 | 前缀 | 真实注册表里的 id |
| --- | --- | --- |
| `dsh-our-free-model` | `ofm-` | `ofm-qoder`、`ofm-trae` … |
| `dsh-codearts` | `ca-` | `ca-codearts` |
| `dsh-connect-workbuddy` | `cw-` | `cw-workbuddy` |
| `dsh-connect-trae` | `ct-` | `ct-trae` |
| `@dmh2002/dsh-connect-qoder` | `cq-` | `cq-qoder` |
| `dsh-providers-hub`（Providers Hub；旧名 `dsh-codearts-auth`） | `caa-` | `caa-codearts`、`caa-buddy` … |

- **前缀加在真实注册表侧**，由 llm 门面在 cordis 的 `isolate` realm 内 `provide llm` 时拼上。插件自身代码一行都不改：它内部那些硬编码的裸 id 表照旧，门面对它呈现裸 id，对真实注册表呈现带前缀的 id。
- **id 和显示名一起加前缀**：门面把 `providerInfo` 的 name 与设置页目录的 `displayName` 一并翻成 `ca-CodeArts` / `ofm-Qoder` 这种形态（幂等：已带本前缀的名字原样返回，套两层门面不会变成 `ca-ca-CodeArts`）。只加 id 不加名字，界面里会出现并排的两个 "CodeArts"——模型选择器拿 `group.provider.name` 当分组标题，设置页拿 `entry.displayName` 当行标题，两处都只看名字。
- **界面里 provider 会显示成 `ca-CodeArts` 这种**（模型页签、看板、日志都是注册表 id 与注册表名），而**分组文件、配置、失败表里始终是裸 id**（`codearts`）——两者由本插件换算。
- **目录注册的 `replace` 也要翻译**：渠道插件会在设置变更时用 `directory.replace(…)` 重发整张目录（`dsh-connect-workbuddy` 的 `syncRegionRegistration` 就是），门面在返回的 handle 上包了一层 translate，否则一次设置变更就会用裸 id 把带前缀的那份覆盖掉。
- **未打门面的插件仍是裸 id**。只有部分插件装了门面时，注册表里会同时存在裸 `trae` 与 `ofm-qoder` 这种混合视图，本插件两种都认。
- 未打门面时的命名冲突依旧存在（那是部署问题，不是本插件能绕开的）：见下面「门面部署」两行。

### 门面部署（写在 `$DSH_HOME/cordis.patch.yml`）

每个渠道一行门面条目（在自己的 realm 里 provide llm）+ 该渠道 Loader 条目的一行 `isolate`（把它关进同一个 realm）。前五个渠道各 2 行，`codearts-auth`（Providers Hub）那条要多隔离 11 个服务名（见本节末），合计 22 行。home 层最后应用，能覆盖 profile 与插件自带的 patch：

门面文件随本插件分发，位置是包内的 `compat/model-failover-provider-prefix/llm-prefix-facade.mjs`。

```yaml
# 每个渠道：一行门面（自己的 realm）+ 一行 isolate（把自己的条目关进同一个 realm）
- insert:
    - id: mfm-prefix-ofm
      name: ./plugins/model-failover-manager/compat/model-failover-provider-prefix/llm-prefix-facade.mjs
      isolate:
        llm: mfm-ofm
      config:
        prefix: ofm-
- id: our-free-model
  isolate:
    llm: mfm-ofm
- insert:
    - id: mfm-prefix-ca
      name: ./plugins/model-failover-manager/compat/model-failover-provider-prefix/llm-prefix-facade.mjs
      isolate:
        llm: mfm-ca
      config:
        prefix: ca-
- id: llm-codearts
  isolate:
    llm: mfm-ca
- insert:
    - id: mfm-prefix-cw
      name: ./plugins/model-failover-manager/compat/model-failover-provider-prefix/llm-prefix-facade.mjs
      isolate:
        llm: mfm-cw
      config:
        prefix: cw-
- id: dsh-connect-workbuddy
  isolate:
    llm: mfm-cw
- insert:
    - id: mfm-prefix-ct
      name: ./plugins/model-failover-manager/compat/model-failover-provider-prefix/llm-prefix-facade.mjs
      isolate:
        llm: mfm-ct
      config:
        prefix: ct-
- id: trae
  isolate:
    llm: mfm-ct
- insert:
    - id: mfm-prefix-cq
      name: ./plugins/model-failover-manager/compat/model-failover-provider-prefix/llm-prefix-facade.mjs
      isolate:
        llm: mfm-cq
      config:
        prefix: cq-
- id: qoder
  isolate:
    llm: mfm-cq
- insert:
    - id: mfm-prefix-caa
      name: ./plugins/model-failover-manager/compat/model-failover-provider-prefix/llm-prefix-facade.mjs
      isolate:
        llm: mfm-caa
      config:
        prefix: caa-
- id: codearts-auth
  isolate:
    llm: mfm-caa
    # 以下 11 个必须一起隔离，原因见本节下一条
    lobsteraiAuth: mfm-caa
    qoderAuth: mfm-caa
    qodercnAuth: mfm-caa
    traeAuth: mfm-caa
    clineAuth: mfm-caa
    loomyAuth: mfm-caa
    raccoonAuth: mfm-caa
    minimaxAuth: mfm-caa
    zcodeAuth: mfm-caa
    geminiAuth: mfm-caa
    accountPool: mfm-caa
```

- **每个渠道的两行必须同时存在，label 必须一致。** 只加门面 = 多一个空 realm；只 isolate 不给门面 = 该插件拿不到 `llm`，模型全部消失。
- **这些是 Loader 条目的 `id`，不是包名。** 本机当前实际值：`our-free-model`（dsh-our-free-model）、`llm-codearts`（dsh-codearts）、`dsh-connect-workbuddy`（dsh-connect-workbuddy）、`codearts-auth`（dsh-providers-hub，旧名 dsh-codearts-auth）；`trae` / `qoder` 两行要等对应连接器装上后才存在。改包名（`dsh-providers-hub`）不影响这一行；`id` 一旦改掉或写错，`isolate` 就落在了别的条目上——宿主只出一条 warning，插件照样启动，但那个渠道的模型会全部消失。
- **每个渠道用自己的 label**（`mfm-ofm`、`mfm-ca` …），不要与别的插件共用。
- **渠道插件本身必须真的在跑，这行 isolate 才有意义。** Loader 只创建 profile 的 `dsh.profile.bundles` 列表里那些包带来的条目；没列进去的包，它自带的 `cordis.patch.yml` 连 compose 都不参与，`- id: <条目>` 就成了一条打空的 warning（宿主只 warn 不报错）。所以启用 `dsh-providers-hub`（Providers Hub，旧名 dsh-codearts-auth）要改**两处**：profile 的 `package.json` 里 `dsh.profile.bundles` 加上它，再把 profile `cordis.patch.yml` 里的 `- id: codearts-auth` + `disabled: true` 去掉。两处必须同批改。
- ⚠️ **门面条目必须放在没有 `dsh.client` 声明的独立包目录里。** `client-modules` 按**包名**归并 bundle：门面文件所在的包一旦在 `package.json` 里声明了 `dsh.client.platform`，就会被算成「同名包的另一个 client bundle」，与真正带 client 的那个包互相覆盖，**宿主直接启动失败**——这是上次把 DSH 搞崩的直接原因。所以那个包的 `package.json` 只有 `private` + `type: module` + `main`/`exports`，不含任何 `dsh` 字段。
- ⚠️ **`dsh-providers-hub`（旧名 `dsh-codearts-auth`）还要额外隔离 11 个 cordis 服务名，否则会连带打死 Our Free Model 的渠道。** 这两家不只撞 provider 名，还撞 **cordis 服务名**：两边都用 `super(ctx, \`${product.id}Auth\`)` 各自注册 `lobsteraiAuth`、`qoderAuth`、`qodercnAuth`、`traeAuth`、`clineAuth`、`loomyAuth`、`raccoonAuth`、`minimaxAuth`、`zcodeAuth`、`geminiAuth` 和 `accountPool` 这 11 个。cordis 的 `provide` 对同名服务直接抛 `service "<name>" has been registered at <...>`（`vendor/cordis/src/reflect.ts:302-305`），谁先装载谁占名；后装的一方在自己 `apply` 的第一句就抛，整个聚合包（channels pack）的 apply 中断 ⇒ 它的十条渠道 adapter 一条都不会注册 ⇒ 那个插件在模型页签里彻底消失。实测就是「装了 Providers Hub，Our Free Model 的 qoder/trae/cline … 全不见」。把上面那 11 个服务名连同 `llm` 一起塞进 `codearts-auth` 条目自己的 realm，两边就能并存（已实测同屏共存：`ofm-*` 11 条 + `caa-*` 27 条）。**这 11 个名字来自两家当前版本的实现，任一方升级后需要重新核对**（对法：`grep -n "super(ctx" dsh-providers-hub/lib/*-auth.js`（装旧包名时看同名目录）与 OFM `vendor/channel-pack/pack.js` 里各家 `id` 的 `Auth` 后缀）。
- 本插件对两种视图都做了归一，全部换算集中在 `provider-prefix.mjs`：`bareProvider()` 剥前缀（归属于哪个渠道、压缩旁路守卫、免费渠道认领按裸 id 判），`canonicalProvider()` 保留前缀（失败计数、并发、容量冷却、速度采样、看板行按**路由身份**记账，同名不同插件的两条路由分开算），，`providerEquals()` 做渠道等价（裸 id 与自己的前缀等价、不同插件的前缀互不等价），`liveProviderIdOf()` 在真正下发给 `llm` 时换回注册表此刻认识的 id（按 `ofm- → ca- → cw- → ct- → cq- → caa-` 的顺序试，即 `PROVIDER_PREFIXES` 的顺序——它跟的是推荐表数组，与「免费渠道」页签里谁排第一张无关）。**装卸门面不需要改用户数据。**
- 怎么确认生效：`/api/model-failover/free-channels` 里每张卡片认领到的都是带自己前缀的 id，`/status.allModels` 里仍是裸 id；模型页签与设置页的提供商行显示的是 `ca-CodeArts` 这种带前缀的名字（读 `llm.listProviders()` 的 `name` 与 `llm.listConfigurableProviders()` 的 `displayName`）。改了门面代码要**重启 DSH** 才生效——模块只在启动时 import 一次。

## 与 dsh-codearts 的配合

`dsh-codearts` 有一个已知的失败模式，本插件会兜住：**报「429 没有可用账号」，但账号和积分都正常**。

它的 `chatCompletions` 里，`pool.pick()` 从第一次就返回 `undefined` 时一个上游请求都不会发出去，直接回这句 429 —— 真实含义是「本地池挑不出号」。而它的账号池只有 `coolUntil`（冷却，成功或到期可清）和 `disabled`（停用，**没有任何清除路径**）；`disabled` 由 `session_dead` 写入，而它的 `classify()` 把 HTTP 401 和 403 都判成 `session_dead` —— 上游偶发一次 403（临时凭证临期、并发上限、权益校验）就让该号永久停用，两个号都撞上后池彻底变空，此后每次请求都是这句 429，直到重启宿主。

本插件的处置：识别这句固定文案 → 重启承载 `dsh-codearts` 的 Loader 条目（`entry.fiber.restart()`，让它重新 apply、重建账号池；不写配置、不改 cordis.yml、不重启整个宿主）→ 等它的 provider 重新注册回 `llm` 注册表 → 同一步重试（selection 没变，retry 安全）。30 秒冷却防抖；自救失败时不把模型标成「当日失败」，也不切模型，只记一条诊断。

### CodeArts 凭据镜像（原 `dsh-codearts-resign-bridge` 已并入）

`billion-context`（bili）改写请求体之前必须用**当前账号**的 AK/SK 重算签名，而它只按入站请求里的 AK 去 `credentials` 的 ref 里挑匹配的那份。CodeArts 的 AK/SK 随刷新轮换，静态 ref 里的副本很快过期，于是签名对不上 → 403 `signed_request_requires_resign` → 该账号被标 `disabled` → 最终又冒成「429 没有可用账号」。这一层原先是独立插件 `dsh-codearts-resign-bridge` 的活，现在由本插件直接做，**那个插件可以卸掉**（装两个不会跑两份，但也没必要）。

- **候选 ref 从哪来**：`$DSH_HOME/jet-hub/state.json` 里 provider 为 `codearts` 且未禁用的记录，按出现顺序取 `credentialRef`；不足时用 `codeartsResignBridgeFallbackRefs` 补齐。这里只读状态文件，不碰任何凭据内容。
- **写什么**：每 `codeartsResignBridgeIntervalSeconds`（下限 10 秒）读 `$DSH_HOME/.codearts-accounts.json`（`dsh-codearts` 自己的账号库，唯一持有可刷新凭据的一方），把每个**未过期**账号写成 bili 认识的 `access_key_id` / `secret_access_key` / `security_token` / `expires_at`，各自写进对应的 ref。多账号必须分别镜像：bili 会按 AK 挑匹配的那份，只镜像一个号时另一个号的请求只能拿到错误凭据重签而 401。
- **没变化就不写**：内容与上一轮相同就跳过写入，所以稳定的账号不会每 10 秒刷一次磁盘，只有 CodeArts 侧轮换那次才落盘。
- **缺东西时不硬来**：没有 `credentials` 服务（`dsh-credentials` 未装载）或没有可用账号时不动手，只把原因写进现场（`skipReason`），日志压成「首次一次 + 之后每 10 次一次」。
- **怎么调**：设置页有「CodeArts 凭据镜像」开关、间隔输入框与「立即同步」；`POST /resign-bridge/sync` 也能量外触发一轮。间隔越短，轮换后「用旧 AK 签出来的请求被上游判 401」的窗口越小——10 秒是可设的最小值。

#### 闸门：镜像健康 ≠ bili 能用

bili 的候选 ref **完全由 `jet-hub/state.json` 决定**：它只读这个文件，并跳过 `enabled === false` 的记录。于是存在一个很隐蔽的失败形态——**用户在 Jet Hub 里关掉 codearts 供应商**（一次动作同时写账号 `enabled:false`、`providerClosed.codearts:true` 和模型黑名单），候选清单随之清空，bili 在转发前直接回 403 `signed_request_requires_resign`。

坑在于：这一层有 `fallbackRefs` 兜底，镜像**永远会成功**——`mirroredRefs`、`accountCount`、`lastError` 全都健康，而 bili 一个 ref 都枚举不到。用户看到的是一句「本地代理拦下了这条签名请求」，照提示去查凭据只会白忙（凭据其实新鲜且已镜像）。

所以本插件把闸门**单独读出来**，而不是靠镜像成功去推断：

- **看得到**：`/status.resignBridge.gate` 与 `/status.codeartsSelfHeal.gate` 回 `{closed, accountsTotal, accountsDisabled, seeableRefs, staleRefs}`。`seeableRefs` 就是 bili 真正枚举得到的数量，**为 0 即必然拒收**。闸门开合变化时打一条 warn/info，同一形态只报一次。
- **自愈只在真失败后触发**：关掉供应商是用户的显式决定，若在 10 秒一轮的镜像里自动打开，等于插件不认用户的意图。只有**真实请求已经被 bili 拒掉**（403 `signed_request_requires_resign` 且闸门见 `seeableRefs === 0`）才自愈：经 Jet Hub RPC `provider.setEnabled` 重新打开该供应商（同时清掉 `providerClosed`、模型黑名单与账号停用位），再重同步一轮凭据镜像，然后同一步重试。自愈有 60 秒冷却，避免和用户反复拉锯。
- **走 RPC，不碰文件**：`jet-hub/state.json` 是运行中进程的**内存快照整体回写**目标，外部改它会被下一次保存静默覆盖（实测过一次：手改磁盘后宿主一落盘就回到关闭态）。RPC 同时写内存与磁盘。认证用自签的浏览器会话 cookie——`/api` 的 cookie 是 HMAC 自包含令牌，密钥就在本机凭据库，插件能自己签，不需要人工登录或重启。

## 与 dsh-llm-error-retry 的配合

「所有重试耗尽后才换模型」里的重试由 [dsh-llm-error-retry](https://github.com/liaoyuqing/dsh-llm-error-retry) 负责，本插件不重写它的规则引擎：

- **一次安装两件**：`package.json` 的 `dependencies` 声明了它，装本插件时会一并装上；本插件的 `cordis.patch.yml` 又同时插入它的 Loader 行。两件都做是因为它虽然声明了 `dsh.bundle`，但作为**传递依赖**不会被自动选中——profile 只给直接依赖里声明 bundle 的包自动加行，所以缺了那一行就是「装上了但没生效」。
- **配置在同一个弹窗里**：弹窗的「错误重试」页签直接内嵌它的配置页（同源 `/llm-error-retry`，用 `iframe` 而不是重写一份编辑器）。规则表、首字超时、`Retry-After` 上限、最大续写这些的编辑与保存都在它自己的页面里完成，保存即生效（写 `$DSH_HOME/llm-error-retry/rules.json`）；本插件只探测它有没有挂载，没挂载时给出安装提示和「重新探测」。分开写一份表单会变成同一份规则两套说法，校验、生效时机、落盘位置都会各说各话。
- **重复安装不会跑两份**：两条安装路径（本插件带进来的、以及单独装它的）插入的 Loader 行都用同一个 `id: llm-error-retry`。Loader 的条目按 `id` 存放，同 `id` 的多行只合成一个条目（后出现的那行生效），所以两个插件都在的 profile 里仍然只有一个重试实例——一次失败不会被两条重试链各重试一遍。行里的 `name` 写裸包名 `dsh-llm-error-retry`，由 profile 的 `node_modules` 解析，与哪种路径装进来的无关。
- **它在路由前面**：重试先跑完才轮到本插件换模型（见「失败切换的判定过程」），所以给 `400` 这类「换个模型才有意义」的错误配规则会拖慢切换——在「错误重试」页签里放宽或删掉那条规则即可。
- **数据各管各的**：本插件写 `$DSH_HOME/model-failover-manager/`，重试规则与等待状态在 `$DSH_HOME/llm-error-retry/`。

## 免费渠道推荐

弹窗的「免费渠道」页签列六个「装上一登录就多几条免费模型」的插件，顺序固定、Providers Hub 排第一张，其后依次是 Our Free Model（六条里唯一不登录、不填 Key 就能用的）、CodeArts、WorkBuddy、Trae、Qoder；每个卡片带一句定位、两条事实、GitHub 地址（一键复制）与安装状态。卡片顺序由 `FREE_CHANNEL_LEAD_ID` 单独指定，与认领顺序（`FREE_CHANNELS` 数组顺序）分开——后者还决定裸 provider id 解析到哪条路由。

| 渠道 | 包 | 提供什么 |
| --- | --- | --- |
| Providers Hub | `dsh-providers-hub` | 一个插件接入二十多家免费渠道的账号（华为云 CodeArts、腾讯 CodeBuddy、有道 LobsterAI、Qoder、TRAE、Cline、MiniMax、智谱 ZCode、Gemini、Accio、讯飞 AStudio 等），登录一次就在模型列表里多出该渠道的模型；带多账号池、静默续期与本地 OpenAI 兼容网关 |
| Our Free Model | `dsh-our-free-model` | 不登录、不填 API Key 的免费通道，含 DeepSeek V4.1 Flash、Kimi K3 等；2.0 起接入 LobsterAI、Qoder、TRAE、Cline、Loomy、Raccoon、MiniMax、ZCode、Gemini 等账号渠道 |
| CodeArts | `dsh-codearts` | 华为云 CodeArts 账号自带的模型额度，内置 OAuth2 登录（PKCE + DPoP） |
| WorkBuddy | `dsh-connect-workbuddy` | 本机已登录的 WorkBuddy 账号（国内版 / 国际版），按上游目录读每个模型的积分倍率，支持多账号换号与每日签到 |
| Trae | `dsh-connect-trae` | 本机已登录的 Trae 账号，国内版 / 企业版 / 国际版各注册一个 provider；附每日签到与积分读数，企业版默认关闭 |
| Qoder | `@dmh2002/dsh-connect-qoder` | Qoder（通义灵码）账号额度，只需一个 PAT（`pt-` 开头），支持多账号池、每日签到与自动换号；国内版 `qoder` 与国际版 `qoder-global` 可同时启用 |

六个插件合计覆盖 **23 个第三方平台** —— 去重后的并集，一个平台只算一次。下面 23 行就是全部；第三列说明它由哪几张卡片提供（Qoder 三张卡片都能接，这里也只占一行）：

| # | 平台 | 由哪些卡片提供 |
| --- | --- | --- |
| 1 | Qoder（通义灵码） | Our Free Model、Qoder、Providers Hub |
| 2 | TRAE（字节） | Our Free Model、Trae、Providers Hub |
| 3 | 华为云 CodeArts | CodeArts、Providers Hub |
| 4 | WorkBuddy | WorkBuddy、Providers Hub |
| 5 | Cline | Our Free Model、Providers Hub |
| 6 | 有道 LobsterAI | Our Free Model、Providers Hub |
| 7 | 讯飞 Loomy | Our Free Model、Providers Hub |
| 8 | 商汤 Raccoon | Our Free Model、Providers Hub |
| 9 | MiniMax Code | Our Free Model、Providers Hub |
| 10 | 智谱 ZCode | Our Free Model、Providers Hub |
| 11 | Gemini Code Assist | Our Free Model、Providers Hub |
| 12 | 腾讯 CodeBuddy | Providers Hub |
| 13 | OpenCode | Providers Hub |
| 14 | OfficeAce | Providers Hub |
| 15 | 阿里 Accio | Providers Hub |
| 16 | 讯飞 AStudio | Providers Hub |
| 17 | AutoClaw（智谱） | Providers Hub |
| 18 | 魔搭 ModelScope | Providers Hub |
| 19 | 七牛云 Qiniu | Providers Hub |
| 20 | Codely（Unity） | Providers Hub |
| 21 | MonkeyCode | Providers Hub |
| 22 | 百智云 | Providers Hub |
| 23 | 超级麦吉 MagiCrew | Providers Hub |

「40 多条路由」是同一批渠道的另一种数法：路由按注册表 provider id 数，同一平台的国内版 / 国际版 / 企业版各占一条（Our Free Model 1 + 10、CodeArts 1、WorkBuddy 2、Trae 3、Qoder 2、Providers Hub 28 = 47 条），去重后仍落在 23 个平台上。一个平台被两个插件同时提供是常态：专用连接器装了那些 id 就归它，没装则留给聚合渠道，同一时刻只算一处。

其中**只有 Our Free Model 内置的匿名通道免登录**；其余五条都要求你已有对应平台的账号（或本机已登录它的桌面客户端），插件只是把那份额度接进 DSH。桌面端另有 EAC 协付渠道。

装完之后它们提供的模型就和别的模型一样出现在「模型」页签里，可以排进路由分组——本插件的失败切换与「与 Our Free Model 的配合」里的换号逻辑对它们同样生效。

**一键安装走插件市场的同一个引擎。** 按钮调的是宿主的 `pluginManager.installBundle(spec)`，也就是插件市场（`dshmarket`）和执行 `dsh plugin add` 时用的那条路径，本插件不自己跑 `pnpm`、不自己改 profile 清单。三条边界：

- **不代批构建脚本。** 装包需要执行安装/构建脚本时，宿主返回待批准项；页签只把这件事原样显示出来（`pendingBuilds`），批准与否由你在插件管理里决定。
- **状态是现场的。** 「已安装 / 未安装」读 `pluginManager.listBundles()` 里该 profile 的依赖，**在线渠道**读 `llm` 注册表现场算——装了但没登录时，卡片会显示「已安装」而「在线渠道」为空，这两个本来就该分开看。
- **推荐表是固定的六条。** 候选写死在宿主半的 `FREE_CHANNELS`（包名、安装 spec、provider 匹配），介绍文案与 GitHub 地址写在 `client.js` 的 `FREE_CHANNEL_COPY`。加一条要两边同时改；宿主不认识的新 id 不会出现在页签里。

Trae 与 Qoder 这两条是**专用连接器**，与 Our Free Model 内置的同名渠道（它也接 Trae、Qoder 账号）撞号。归属按现场状态定：专用连接器**装了**就由它认领这些 provider id（`ct-trae` / `cq-qoder` 这种带自己前缀的，或未打门面时的裸 `trae` / `qoder`），没装则留给聚合渠道——所以只装 Our Free Model 时，那些 id 仍会算在它那一张卡片上，不会凭空消失，也不会两张卡片重复计数。

认领按**注册表原始 id** 计数（不是按裸名去重）：打了门面后 `ofm-qoder` 与 `caa-qoder` 是两条不同的在线路由，会同时出现在各自的卡片上；同一张卡片里 `ofm-qoder` 与裸 `qoder` 并存也照列。判定归属时先用渠道自己的前缀剥裸名（`channelBare`），**别的插件前缀下的 id 不参与本渠道的归属**——所以 `caa-codearts` 归 Providers Hub，不会被算成 `dsh-codearts` 的那张卡片。

Providers Hub 是**第二个聚合渠道**，认领顺序是专用连接器（`codearts` / `workbuddy` / `trae` / `qoder`）在前，然后聚合渠道按推荐表顺序认领——Our Free Model 先、Providers Hub 后，所以 Our Free Model 仍拿大头，Providers Hub 只拿没人认领的那些。它自己的 provider 正则不含 `codearts` 与 `workbuddy`，这两个裸名因此仍只算在各自的专用卡片上：装没装 Providers Hub 都不影响那两张卡上的「在线渠道」。而**它自己前缀下的 id（`caa-codearts`、`caa-buddy`…）无论正则怎么写都归它**——前缀本身就是归属声明，不需要靠在正则里再列一遍。

Providers Hub 的安装 spec 用插件市场里这条的包名 `dsh-providers-hub`（GitHub 地址指向上游 `iJetLi/dsh-providers-hub` 仓库；市场页给的安装命令是 GitHub 源，这里走 npm 同名包，pnpm 装 profile 时更快、也能锁版本）。该包 0.2.0-rc.11 起从 `dsh-codearts-auth` 改名，npm 上两个包名同发同版本、各自 tarball 的 `cordis.patch.yml` 都写自己的包名，所以两种都装得上；宿主除 `pkg` 外还记了 `legacyPkg`，老 profile 里装的是旧名也照样报「已安装」，不会提示你再装一份。

已知不足：这一页只负责「装上」，登录、扫码、账号池这些各自的引导在它们自己的界面上。`Our Free Model` 的安装 spec 走 npm 包名——npm 上的版本比 GitHub 主干旧一些，但 GitHub 源要拉 83MB 的仓库 tarball，而且 pnpm 每次安装 profile 都会重拉一遍，GitHub 慢的时候整个插件市场的更新都会被拖过上限，所以这里不用它。想装最新 GitHub 版本就手动 `dsh plugin add github:Ebony-Vinyl/dsh-our-free-model`，但要清楚这个代价。

## 与 billion-context 的配合

`billion-context`（bili）在 DSH 里是**唯一的上下文压缩器**：它一生效，`bili-compaction-gate` 就把宿主自带的 `compaction-basic` 置为 `disabled`。而 bili 的原生通道只改写它认得的模型端点——`/chat/completions`、`/v1/messages`、`/completions`、`/responses`、`/conversations` 与 Gemini 的 `/models/<name>:<method>`，其它 POST 原样直发、不压缩。

`qoder` / `qodercn` 的推理走 WASM 加密端点 `POST /algo/api/v2/service/pro/sse/agent_chat_generation?Encode=1`：正文由 WASM 加密，`Authorization` 是 WASM 生成的 `COSY.<payload>.<sig>` 签名，bili 既认不出这个路径，也没有它的密文编解码器。两件事叠加的后果是：这些会话既没有 bili 压缩，也没有宿主自带压缩，历史只涨不降，bili 的压缩工具也不在请求里，最终在上下文上限处硬失败。

这是硬约束，不是本插件要绕开的缺陷：压缩的前提是读出明文正文，而解密与签名都由 qoder 的 WASM 持有，bili 那条链路上没有谁代劳。插件不解密，而是**把请求改道**（见下节）。万一 shim 不可用——配置里关掉了、`dsh-providers-hub` 不在、或者 bili 没启用——守卫负责「别让它悄悄发生、别把路由往这条链路上推、把修法说清楚」：

1. **路由降级**：分组里只要有压缩代理看得见的模型，`pickCandidate` 就优先选它们；名单内的 provider 只在全组都不可压缩时才作为兜底被选中。既不把用户往无压缩链路上推，也不让只配了 qoder 的分组变成「无模型可用」。
2. **失败留痕**：名单内 provider 的请求失败时，仍按原流程标记当日失败并切换，同时把结论写进 `/status.compressionGuard.lastDiagnosis`（带一行可执行的修法），并给 `failureLog` 的对应条目挂 `uncompressed: true`，排障时一眼看出这次失败发生在没有压缩的链路上。
   - 这类失败重试没有意义、换模型才有意义；换到哪个由分组路由决定，诊断不改变切换路径。
3. **判定 bili 是否在压缩**：只读全局量 `__BILI_DSH_COMPACTION_VERDICT__`，值为 `'active'` 才算在压缩。它由 bili 在 dsh-native 的 `apply(ctx)` 里、`plan.mode !== 'off'` 时无条件置位——只要 bili 原生通道启用就是 `active`，不需要压缩代理真的连上，也不依赖端口、鉴权与网络；`bili-compaction-gate` 读的是同一个量，两边判定不会分叉。bili 没启用时宿主自带压缩还在跑，这些 provider 照常有压缩。

「压缩旁路」要四个条件同时成立：`compactionGuard` 开着、provider 在 `uncompressedProviders` 名单里、bili 此刻在压缩，**并且** shim 没有接管它。前三条缺一条都不算；qoder 这一格有两种「覆盖」方式：shim 装上之后 channel-pack 那份加密器的请求已经以明文进 bili；而 `@dmh2002/dsh-connect-qoder` 本来就把明文 OpenAI 发到自己的 loopback（`native-loopback`），bili 不看主机名照样压缩。两种都让该 provider 退出这份名单、路由也不再被降级；只有 `encrypted`（加密器在跑但 shim 没接管到运行时那份）才算真旁路。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `compactionGuard` | `true` | 总开关。关掉后名单内的 provider 恢复原优先级参与路由，失败也不再打压缩旁路诊断 |
| `uncompressedProviders` | `["qoder", "qodercn"]` | 声明哪些 provider 的端点注定绕过 bili 压缩。**写裸 id**（`qoder`，不是 `ofm-qoder`）—— 守卫判据会先把注册表 id 剥成裸名。写成 `[]` 表示一个都不声明，效果等同于关掉守卫 |

### 压缩链路对「带前缀的 provider」是透明的

六个渠道各打一个门面之后，注册表里是 `ca-codearts`、`ofm-qoder`、`ct-trae` 这种 id，而压缩链路的每一环都是按**裸名**写的。所以每一环都必须先归一，否则加前缀会悄悄打挂压缩：

| 环节 | 归一方式 |
| --- | --- |
| 压缩旁路守卫 `compressionGapOf` | 先 `bareProvider(provider)` 再查 `uncompressedProviders`，返回的也是裸名 |
| qoder shim 覆盖判定 `qoderShimCovers` | 先按 `QODER_IDENTITY_PROVIDERS`（`qoder` / `qodercn` / `qoder-global`）剥裸名，再按 `qoder-route-kind.mjs` 判这条路由的压缩形态：`native-loopback`（connect-qoder 的明文 loopback，bili 原生压缩）与 `shim-patched` 都算已覆盖，`encrypted` / `unknown` 不算 |
| trae shim 覆盖判定 `traeShimCovers` | 同上；并额外要求该 provider 的**某一条注册表路由**出现在 `status.targets` 里（`trae-global` 没接管、`trae` 接管了时不能被当成全覆盖） |
| 豆包 shim 覆盖判定 `doubaoShimCovers` | 同 trae；豆包在注册表里也是 `caa-doubao` 这类带前缀 id，按裸名比 |
| shim 认领 adapter（三家） | `collectShimRegistrations` / `collectAdapters` 按裸名分组、**同裸名的多条活路由逐条全收**（`ofm-qoder` 与 `caa-qoder` 各有一份加密器拷贝，只收一条会有另一条静默直发） |
| trae shim 接管判据 `isTraeShimProvider` | `TRAE_SHIM_PROVIDERS.has(bareProvider(id))` |
| 豆包 shim 接管判据 `isDoubaoShimProvider` | `DOUBAO_SHIM_PROVIDERS.has(bareProvider(id))` |
| codearts 自救 `isCodeartsFailure` | `providerIdentity(id)` 取 `{prefix, bare}`：裸名必须是 `codearts` 且前缀为 `''` 或 `ca-`——**刻意排除 `caa-`**，那是 Providers Hub 的路由，重启 dsh-codearts 救不了它 |

只有一处**不能**加前缀：`$DSH_HOME/jet-hub/state.json` 里账号的 `provider` 字段必须留裸 `codearts`。bili 的 `codeartsRefCandidates()` 按字面量 `provider === "codearts"` 枚举重签凭据，写成 `ca-codearts` 会让重签臂失明、压缩直接退回「拒绝转发」（400/403）。这是 Jet Hub 账户库的命名，与 DSH 的 llm 注册表 id 是两套东西。

### qoder 压缩 shim

上面的「路由降级」只是避让；真正的解法是把 qoder 的请求改成 bili 认识的协议跑一趟：**明文进 bili，压缩完再还原成 qoder 的加密 wire**。落地成两段：

1. **换掉请求**：`QoderEncryptedInfer#prepareInfer` 被替换，不再返回 WASM 加密请求，而是返回一个明文 OpenAI 请求指向本机 shim（`http://127.0.0.1:47001/qoder/<rid>/chat/completions`）。路径以 `/chat/completions` 结尾，正是 bili 原生通道认得的那几种之一；`rid` 放在路径段而不是查询串，因为中继层可能改写或剥离查询串。
2. **压缩后还原**：这次 `fetch` 发生在会话回合内，bili 会带上会话归属、把 `messages` 压缩，再转发回 shim。shim 用压缩后的 `messages` 重建 qoder 的 `ask`（`history` 本来就是 OpenAI 形状，映射几乎是恒等变换，系统消息、工具定义、采样参数原样带回），调用**原始** `prepareInfer` 重新加密，用 `node:https` 直连 qoder，再把上游的包装 SSE 拆成裸 OpenAI 帧穿回 adapter。凭据不需要复制——shim 复用的正是被截获的那个 WASM 上下文（`this`）。**bili 对请求的其它改写也一律听它的**：工具表以它为准（它注入的 ACP 压缩工具就靠这个让模型认识契约；它返回空数组表示这轮不给工具，就删掉而不是把原表发回去）、输出预算以 `max_completion_tokens` 优先（它会按窗口夹紧）、`reasoning_effort` 原样回填。

**响应方向为什么要拆包**：qoder 的响应是 OpenAI 形状的 SSE 外面包了一层信封（`data:{"headers":…,"body":"<真正的 JSON>"}`），adapter 自己有 `unwrapQoderEnvelopeStream` 会拆，但 bili 读的是**同一份字节**、只认裸 OpenAI 帧。包装帧里既没有 `choices` 也没有 `finish_reason`，bili 到 EOF 都等不到终止事件，判「流被截断」，于是丢掉本地的 reply 记录并塞一条 in-band error 给客户端。所以 shim 逐帧拆信封、丢掉 `firstTokenDuration`/`serverDuration` 这类计时心跳、把信封内的错误摊平成 `{code,message,type:'model_error'}`，并按 `\n\n` 分帧（**只给 `\n` 会让 bili 把多帧并成一段解不出来**，这正是「stream truncated」的真因）。拆完之后两种解析器都满意：bili 看到标准帧（含 `data: [DONE]`），adapter 的 unwrap 对裸帧原样放行。非 `text/event-stream` 的响应（错误回包）原样穿回，不拆。

#### 补丁打在哪个加密器上

这是整件事最容易踩空的地方：**运行时真正在用的 `QoderEncryptedInfer` 不是 `dsh-providers-hub`（旧名 `dsh-codearts-auth`）里的那份**。`dsh-our-free-model` 把整个 qoder adapter 与 WASM 桥**内联打包**进自己的 `vendor/channel-pack/pack.js` 并在那里注册 `qoder` / `qodercn` —— 它是模块局部变量，不导出、也不在任何可遍历的对象图上（Cordis 的访问守卫还会挡住对 adapter 对象图的读取）。给独立包打补丁后，真实请求照发加密端点，而计数一直是 0。

所以 shim 按三条线索找目标，命中几条打几条：

| 线索 | 何时命中 |
| --- | --- |
| `globalThis.__mfQoderEncryptor` | `pack.js` 里带注入口（本插件会补这一行） |
| 磁盘上 `dsh-providers-hub/lib/qoder-wasm.js`（旧包名目录同理） | 有些装机方式下 qoder 不由 `dsh-our-free-model` 接管 |

⚠️ 注意同一文件的两个 URL 变体（Windows 盘符大小写 `file:///D:/` 与 `file:///d:/`）在 Node 的 ESM 缓存里是**两个不同的模块实例**，各有一份类。shim 会逐个 import 并全部打补丁，所以 `/status.qoderShim.targets` 里通常能看到两条 `wasm:` 加一条 `pack:`。

**注入口会被升级覆盖**：`dsh-our-free-model` 的自更新会用官方发布包整份替换 `pack.js`，那一行随之消失。所以 shim 每次装载都核对一次，缺失时自动补回，结果写在 `/status.qoderShim.hookRepair`；补的是别人的包，因此只在**确实缺失且能唯一定位类定义末尾**时动手，定位不唯一就只报告不动文件。

三个配置项：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `qoderShim` | `true`（本仓库的 patch 里显式写 `true`） | 总开关。关掉后回到「路由降级 + 诊断」的老行为 |
| `qoderShimPort` | `47001` | shim 监听端口，只绑 `127.0.0.1` |
| `qoderShimWasmPath` | 自动探测 | 显式指定 `qoder-wasm.js` 的绝对路径；默认在 `$DSH_HOME/profiles/*/node_modules/dsh-providers-hub/lib/`（旧包名同名目录也算）下找 |

装不上（模块缺失、导出对不上、端口占用）只告警并自动退回直发，不会阻断插件启动；原因写在 `/status.qoderShim.lastError` 里。

#### 「装上了」和「真的接管了」是两件事

`installed` 只说补丁挂到了某个原型上；真正决定 qoder 有没有压缩的是 `effective`——**补丁挂到了运行时此刻在用的那份加密器**。这两个值分开，是因为踩过一次很难查的坑：

`dsh-our-free-model` 挂 `pack.js` 用的是 `ctx.inject(['credentials','commands','llm'])` 的 scoped fiber，**比本插件 apply 更晚**。shim 早期只在启动时读一次 `globalThis.__mfQoderEncryptor`，读到空就永久放弃，于是 `installed:true`、`hookRepair.state:'ok'`、守卫也认为 qoder 已被覆盖，而实际一个请求都没改道——状态全绿、压缩为零。现在改成**持续认领**：读不到就每 1.5 秒再读（最多约 10 分钟，`unref` 定时器，不挡进程退出），认领到就现场打补丁、把 `effective` 置 `true` 并记 `adoptedAt`。`/status.qoderShim.adoptTicks` 是已经重试过多少拍。

因此：

| 字段 | 含义 |
| --- | --- |
| `effective` | shim 是否已经接管运行时在用的加密器。**守卫与路由只看这个** |
| `liveSeen` | 此刻实时读 `globalThis.__mfQoderEncryptor` 有没有值（`effective` 是认领那一刻的快照） |
| `hookRepair.state` | `ok` 已在 / `repaired` 刚补回（下次宿主启动生效）/ `stale` 钩子在但不指向这个类 / `skipped` 定位不到不敢动 / `failed` 写不进去 / `pending-restart` 文件里有、当前进程还没执行到 |

`pending-restart` 就是上面那个坑的显式化：文件侧完好、进程侧还没拿到类。它不是"正常"，只是"再等一会儿或重启就会好"。

两处细节值得知道：

- **shim 自己也能热更新**：监听端口与 prototype 补丁放在进程级 `globalThis` 槽里，宿主用带构建号的动态 `import` 装载模块。改完 shim 代码后重载插件，同端口再装一次只更换「请求处理实现」，服务器与既有 keep-alive 连接都不重建，因此不会打断进行中的请求。
- **`rid` 不会用完即删**：adapter 遇到 409 `duplicate_request`、或排队（`model_queued`）之后会原样重发同一个请求，那时 `rid` 必须还能命中，否则重发会变成 410。条目只按 TTL（120 秒）与容量（256 条）淘汰。

#### 怎么确认它真的在压缩

压缩不是每轮都发生，bili 有两个前提，实测确认过：

1. **这条请求得进 bili 的 main 车道**。bili 把 `max_tokens` 在 `(0, 200]` 且没有 request agent 的请求判为 side request（`SIDE_REQUEST_MAX_TOKENS=200`），side 车道 **bypass 压缩**、超过窗口直接 413。正常对话的 `max_tokens` 远大于 200，所以真实会话不受影响；写探针时要把 `maxTokens` 设到 201 以上，否则会看到"body 逐字节不变"的假象。
2. **得跨过触发线**。默认 `nudge.maxContextLimitPct = 0.75`：正文用量越过模型窗口的 75% 才开始压。实测同一会话内 60 轮 × 6000 字符，前 40 轮 `folded` 不动，第 50 轮起开始压（正文 360266 → 250945，净减 109321 字符）。

取证只看两个字段，不要看 `compacted`：

- `/status.qoderShim.folded`：正文真的变短的次数。
- `/status.qoderShim.lastExchange.contentShrank` 与 `beforeContent` / `afterContent`：最近一次往返的正文净长度对照。

`compacted` 会把 bili 往 system 里注入前言也算作"变了"，所以它涨了不等于压了。这也是 `folded` 单独存在的理由。

**别只看 `lastExchange` 下结论。** adapter 的重试循环会让一次调用打出好几次往返，`lastExchange` 只留最后一条，被后面那次覆盖掉的往往才是大请求。诊断时看 `recentExchanges`（最近 6 次往返的规模与结果）：`folded` 为 0 而 `recentExchanges` 里全是 `shrank: true`，说明压缩在发生、只是最后一次是小请求。

一次实测（`qodercn/dfmodel`，60 轮 × 20000 字符的合成请求）：

```
recentExchanges[].{beforeCount:66, afterCount:67, beforeContent:390286, afterContent:271485, shrank:true}
lastExchange.diff[1] = {kind:"shrunk", role:"user", beforeLen:6003, afterLen:4108, delta:-1895}
```

条数没变、正文少了 30%，逐条看是每条消息被换成了带 `<acp tokens="1.5K">m0000N</acp>` 表头的摘要块——这就是 bili 的压缩。

### 在 `/status` 里看

`/status` 的 `compressionGuard` 是守卫此刻的现场（只读）：

```json
"compressionGuard": {
  "enabled": true,
  "biliActive": true,
  "uncompressedProviders": ["qoder", "qodercn"],
  "shimCovered": ["qoder", "qodercn"],
  "qoderRoutes": [{ "id": "qoder", "kind": "native-loopback", "baseUrl": "http://127.0.0.1:51234/v1" }],
  "downgradedModels": [{ "groupId": "g-1", "provider": "qoder", "model": "..." }],
  "degradedSessions": [{ "sessionId": "...", "provider": "qoder", "model": "..." }],
  "lastDiagnosis": { "at": 1730000000000, "provider": "qoder", "model": "...", "code": "CONTEXT_LENGTH_EXCEEDED", "hint": "billion-context（bili）现在是唯一的压缩器，但…" }
}
```

- `enabled` / `biliActive`：守卫开没开、bili 此刻是不是唯一压缩器。任一为 `false`，下面两份名单都说明不了「此刻真的拿不到压缩」。
- `uncompressedProviders`：生效中的名单。
- `shimCovered`：名单里已被压缩 shim 改道的 provider。它们不再计入 `downgradedModels` / `degradedSessions`——请求已经以明文进 bili，压缩照常。
- `qoderRoutes`：qoder 家族每条在线路由此刻的压缩形态（`id` / `kind` / `baseUrl`）。`kind` 见「connect-qoder」一节：`native-loopback` 就是 connect-qoder 那种靠 bili 原生压缩的明文 loopback，它虽在 `uncompressedProviders` 名单里却算已覆盖、不降级。
- `downgradedModels`：所有启用分组里会被降为兜底的条目，最多 50 条。不剔除当日失败、或此刻不在任何启用闸门内的条目——它们本来也不参与路由。
- `degradedSessions`：本插件已接管、且生效模型落在名单里的会话，也就是此刻正跑在无压缩链路上的那些。
- `lastDiagnosis`：最近一次压缩旁路失败的结论（`at` 是毫秒时间戳）；一次都没发生过时为 `null`。

`/status.qoderShim` 是 shim 此刻的现场：

```json
"qoderShim": {
  "enabled": true, "installed": true, "effective": true, "liveSeen": true,
  "port": 47001, "wasmPath": "…/dsh-providers-hub/lib/qoder-wasm.js",
  "targets": ["wasm:…qoder-wasm.js", "wasm:…qoder-wasm.js", "pack:__mfQoderEncryptor"],
  "intercepted": 12, "forwarded": 12, "compacted": 12, "folded": 4, "fallback": 0,
  "adoptTicks": 0, "adoptedAt": "2026-10-27T11:05:12.000Z",
  "hookRepair": { "state": "ok", "detail": "注入口已在",
                  "copies": [{ "scope": "plugins", "state": "ok" },
                             { "scope": "profile:web", "state": "ok" }] },
  "portals": 2, "seenRequests": 12,
  "recentExchanges": [
    { "beforeCount": 66, "afterCount": 67, "beforeContent": 390286, "afterContent": 271485, "shrank": true }
  ],
  "lastExchange": {
    "beforeCount": 1045, "afterCount": 302,
    "beforeContent": 1209786, "afterContent": 337396,
    "contentShrank": true, "changed": true, "diff": [ … ]
  },
  "lastError": null, "lastAt": 1730000000000
}
```

- `intercepted` / `forwarded`：被截下来改道的次数、成功重新加密并发出上游的次数。两者相差说明有请求在还原阶段失败，看 `fallback` 与 `lastError`。
- `compacted`：回来的 `messages` 与发出去的不一样（含 bili 注入系统提示）的次数。
- `folded`：**其中正文真的变短**的次数。这是「上下文被压下来了」的证据；只看 `compacted` 会被 bili 注入的提示词误导，它也会让 `messages` 变。
- `lastExchange`：最近一次往返的对照，`beforeContent` / `afterContent` 是正文净长度（只算 `content`，不算 JSON 字段名与工具定义），`diff` 逐条列出哪几条消息被改、长了还是短了。
- `recentExchanges`：最近 6 次往返的规模与结果。`lastExchange` 只留最后一条，而 adapter 的一次调用会因重试打出多次往返，最后那条常常不是大请求——判断「到底压没压」要看这里有没有 `shrank: true` 的大样本。
- `fallback`：退回直发的次数（`ask` 形状不合法、重新加密失败、`rid` 过期等），配 `lastError` 看原因。
- `installed` / `effective` / `liveSeen`：补丁挂上没有 / 有没有接管到运行时那份 / 此刻实时读有没有值。判压缩只看 `effective`。
- `adoptTicks` / `adoptedAt`：等待认领重试了多少拍、什么时候认领到的。`ticks` 长时间在涨而 `effective` 仍为 `false`，说明 `pack.js` 里的注入口没被这个进程执行到。
- `targets`：实际打了补丁的目标。出现 `pack:__mfQoderEncryptor` 才说明接管了运行时真正在跑的那份加密器。
- `hookRepair`：`pack.js` 注入口的检查结果，`copies` 逐份列出（`plugins` 与 `profile:<name>` 是两份不同文件，宿主读的是后者）。`repaired` 表示刚补回（下一次宿主启动生效），`pending-restart` 表示文件里有、进程还没执行到。
- `portals` / `seenRequests`：在 adapter 的 `fetchImpl` 上装的观测点数量与经过它的请求数。它只用来确认「请求到底走向 shim 还是直连加密端点」，不参与压缩。

### connect-qoder：明文 loopback，无需 shim；但要补图片预算

`@dmh2002/dsh-connect-qoder`（免费渠道页签里那张 Qoder 卡，注册裸 id `qoder` / `qoder-global`）和上面那些 WASM 加密渠道**不是一回事**：它是 pi-ai 适配器，请求是**明文 OpenAI**，发到它自己进程内的 loopback shim（`http://127.0.0.1:<port>/v1/chat/completions`），再由那个 shim 加密发上游。bili 的 `isModelApiUrl` 只认路径后缀 `/chat/completions`、**不看主机名**（`hoplessForLoopback` 也只去 proxy hop，不跳过压缩），所以这条 loopback 请求天然会被 bili 压缩后回投——它**不需要本插件的 qoder 压缩 shim**，也不该被当成旁路降级。

`qoder-route-kind.mjs` 负责把这件事判清楚，`/status.compressionGuard` 的 `qoderRoutes` 逐条给出形态：

| 形态 | 含义 | 守卫怎么算 |
| --- | --- | --- |
| `native-loopback` | connect-qoder 这类明文 loopback（adapter 的 baseUrl 是 `127.0.0.1` / `localhost`） | 已覆盖（bili 原生压缩），不降级 |
| `shim-patched` | 有 `prepareInfer` 的 WASM 加密器，且已被 qoder 压缩 shim 接管 | 已覆盖 |
| `encrypted` | 有 `prepareInfer` 但 shim 没接管到运行时那份 | 旁路（降级 + 诊断） |
| `unknown` | 注册表里找不到这条路由、或结构不认识 | 保守按未覆盖 |

判定先按**精确 id** 取注册表条目（多前缀下不会被同裸名的另一条抢走），再退回按裸名扫第一条活 adapter。

#### 图片预算运行时补丁（`qoder-image-budget.mjs`）

connect-qoder 自建的 resolved profile 只填了旧字段 `requestImageMaxBytes`，缺 DSH 0.2.3 起 `resolveImageRequestBudget` 要读的 `requestImageBudgetCount`：

```
allocatedBytes = floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3 = NaN
maxImageBytes  = min(NaN, maxImageBytes ?? catalogBytes ?? 1 MiB)             = NaN
```

NaN 一路传到 `attachment-local/src/request-image.ts` 的 `checkedInteger`（NaN 会穿过后面的 `< 1` 判断），贴图就报 **`Image request maxImageBytes must be a positive integer.`** —— 和上下文压缩无关。

本插件在**运行时**给那个 profile 对象补两个键，不改第三方包、不改任何磁盘文件（补丁只落在内存里，重启宿主即消失；注意是就地改写，停用插件不会把已补的字段抹掉，要恢复得重启）：

- `requestImageBudgetCount = 14`：14 是让 20 MiB 的均分份额仍高于 1 MiB 的除数（`floor(20971520/14/4)*3 = 1_123_473`；15 只剩 1_048_575、差 1 字节，20 只有 786_432）。
- `maxImageBytes = 1 MiB`：旧字段名在新宿主 resolved profile 上的落点，同时给出，cap 稳定落在 1 MiB。

`startQoderImageBudgetFix` 与 shim 一样**可重试认领**（connect-qoder 与本插件谁先 apply 没有保证）：主路径是订阅 `llm/adapters-updated`，adapter 一注册进来就补，不用等；`unref` 定时器（1.5s）作兜底，事件没挂上或 adapter 被重建时仍能补上。现场看 `/status.qoderImageBudget`（`patchedProfiles` / `patchedAdapters` / `budgets` / `eventHooked` / `lastError`）。

### trae 压缩 shim

TRAE 的推理请求走自己的 SOLO wire：`POST /api/agent/v3/llm_utils_chat`，body 是 SOLO JSON（`content` 是 `[{type:"text"}]`、assistant 的 `tool_calls` 用 `function_call`、`tools.parameters` 是 JSON 字符串、`model` 与 `config_name` 双字段），响应是 SOLO 自定义 SSE（`event: output` / `token_usage` / `done`）。bili 只改写它认得的协议路径（`/chat/completions`、`/v1/messages` …），这个路径不在白名单里 ⇒ 请求被 DIRECT 直发、一次也不压缩；而 bili 一旦生效又会关掉宿主自带的 `compaction-basic`，于是 TRAE 会话等于完全没有压缩，历史只涨不降。

处理办法与 qoder 同形，但**没有加密要解**，难的只是协议差异被搬到了压缩的两端：

1. **接管**：给活着的 TRAE adapter 包一层实例属性 `fetchImpl`（adapter 的 `send()` 最终就是 `this.fetchImpl(url, init)`，这是唯一不需要拿到内部类的接缝）。接管条件写得很窄——只有「URL 以 `/api/agent/v3/llm_utils_chat` 结尾 **且** method 为 POST」才进改造；拉模型目录、刷新凭据那些请求原样透传。
2. **折成 OpenAI 送进 bili**：把 SOLO body 折成 OpenAI body（`config_name` / `function` / `model_auto_selection` 之类 SOLO 专属字段先摘掉，否则 bili 按 OpenAI 语义读会误判上下文），改指本机 shim `http://127.0.0.1:47011/trae/<rid>/chat/completions`。路径以 `/chat/completions` 结尾、又是会话内发起的 POST，bili 的原生 fetch 链就会把它改写进代理并压缩。
3. **压缩后还原 SOLO**：shim 拿到的是**已经被压过**的 OpenAI body，以**原始 SOLO body 为底**还原（只覆盖 `messages` / `tools` / 采样字段，保住 `config_name`、`function` 通道与 Max 模式那几项），再用**原始请求头**直发上游——刻意绕开 bili，免得它按 OpenAI 协议把 SOLO 请求再改写一次。
4. **回程重建成 SOLO SSE**：实测 bili 的返回腿只透传 OpenAI `data:` 帧，SOLO 的 `event:` 行会被整段丢弃。所以 shim 把上游 SOLO SSE 转成 OpenAI SSE 写回，包装器拿到响应后再**本地**把 OpenAI SSE 重建为 SOLO 事件交给 adapter —— adapter 看到的永远是自己认识的那套事件。

**任何一步失败都退回原始行为**：转换失败、body 不是字符串、上游非 SSE —— 一律把原始 `fetchImpl` 的响应原样交给 adapter。回环请求本身抛错时**不吞**，原样抛回 adapter 的 `TRANSPORT` 分支（那里本来就有重试与换号）。

**端口被占不再等于「压缩永久失效」**。这一条改过，原因是它造成过一次真实故障：2026-12-09 的宿主启动时 `127.0.0.1:47011` 已被占（日志：`trae 压缩 shim 启动失败：listen EADDRINUSE`），于是

- shim 整体启动失败 → **一条 `接管` 日志都没有** → 它从未接管任何 adapter；
- 而原实现在 listen 失败的分支里调 `stop()`，`stop()` 会 `clearInterval` 清掉对账定时器 —— 于是那句「会继续重试」是**空话**；
- 结果是 TRAE 全程**没有任何压缩**：`metrics.jsonl` 里 `ofm-trae` 的 20,208 个成功样本 `cacheReadTokens` **一个都没有**，输入 token 的 p90 是 122,851、峰值 1,026,719（该模型窗口 200K，超 5 倍），上游随后持续报 `code=4026`（上下文超限）。

现在的处置是三条：

1. **换端口继续**：首选端口被占就往后试（`portCandidates`，同段连号，最多 4 个），换端口后**重建 impl**（它的 origin 是按首选端口算的，不重建就会把请求发到没人在听的端口上，表现为连接被拒而不是「没有压缩」）。压缩因此继续生效。
2. **定时器不再随失败而死**：listen 失败时**不**调 `stop()`，只还原包装，并把状态槽立起来（槽里有 `rebind` 与 `retryListen`）。定时器下一轮会再扫注册表、再试一次监听。
3. **端口腾出来后自动恢复**：`retryListen` 在定时器里被调用，端口空出来就重新监听并立刻对账接管。

宿主侧还有一层兜底：启动失败会**重试 5 次**（退避 2s×n），因为端口冲突通常是旧实例还没退干净。

**没接管时的保护**：TRAE 的端点不在 bili 白名单里，所以「shim 没接管」= **完全没有压缩**。这时插件会把 TRAE **降为分组里的兜底候选**（`/status.compressionGuard.protocolGaps` 列出原因），而不是让它排在前面把整轮对话拖死——`compaction-basic` 被 bili 关掉后，历史只涨不降，直到上游报上下文超限。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `traeShim` | `true` | 总开关。关掉后 TRAE 回到「DIRECT 直发、没有压缩」 |
| `traeShimPort` | `47011` | shim 首选监听端口，只绑 `127.0.0.1`；被占时自动往后试（`47012`、`47013`…），实际端口看 `/status.traeShim.port` |

与 qoder shim 的差别值得知道：

- **它不依赖任何第三方内部模块**，只需要 llm 注册表里有一个活 adapter，所以默认开启；qoder 的要打 `pack.js` 注入口，默认值才保守。
- **它的接管清单是三个裸 id**：`trae`、`trae-enterprise`、`trae-global`。装上门面之后注册表里是 `ct-trae` / `ofm-trae` 这种带前缀的 id，判据先 `bareProvider()` 剥前缀，再要求**该 provider 的某一条注册表路由**出现在 `/status.traeShim.targets` 里——「`trae` 接管了、`trae-global` 没接管」不能被当成全覆盖。
- **它按 adapter 实例记包装**（`WeakMap`）。adapter 被它自己的 fiber 重启换掉后，旧实例会被回收，新的那份由 10 秒一轮的对账定时器重新认领（`rebindTicks` 是已重试的拍数）。

取证只看一个字段：`/status.traeShim.folded`（正文真的变短的次数）。`compacted` 会把 bili 注入系统提示也算成「变了」，涨了不等于压了；`intercepted` 只说明请求被改道，不说明压缩真的发生。`lastExchange` 给最近一次往返的 `beforeCount` / `afterCount` / `beforeContentChars` / `afterContentChars` / `contentShrank` 与逐条 `diff`；`returnLeg` 分开记「bili 回了几帧 OpenAI」（`openAiFrames`）、「我们重建出几帧 SOLO」（`soloFrames`）、「重建失败/空重建」（`rebuildErrors` / `emptyRebuilds`）——回程出问题时，看这三者就能分清是 bili 没回还是回了没转出来。

**压缩有没有真的生效，看 `cacheReadTokens` 更直接**：`metrics.jsonl` 里每条采样都带它。实测 `ofm-trae` 压缩失效期间是 **0/20208**，而天然走 `/v1/messages` 的 minimax 是 **11738/11761**（见下节）。

### Anthropic 协议兼容层（跨 wire 切换把折叠状态作废）

bili 按端点把 wire 分成两族：`/v1/messages` ⇒ **anthropic wire**，`/chat/completions` ⇒ **openai wire**，而**折叠状态是按 wire 记账的**。minimax 是这套环境里最典型的 Anthropic 协议用户（`/mavis/api/v1/llm/v1/messages`），**任何**走 Anthropic Messages 的渠道都有同一个问题，所以这一层按**端点**接管，不按渠道名。

问题出在**会话中途跨 wire 换模型**。本插件把一条已经跑了很多轮的会话从 deepseek 切到 minimax 时，`bili.log` 里是这么一条链：

```
[lane-switch] wire changed openai -> anthropic (switch #1)
[dsh-client] msgid envelope stamped on full-resend … (2799 ids, anthropic wire)
[msgid] aligned kept=0 appends=2799 vanished=0(compressed=0)
[acp-gen-boundary] ref ledger belongs to a previous generation — ACP compression state rebased
```

已提交的折叠被**整体作废**，那一轮把整段历史原样发给上游：真机 2026-12-10 是 `inbound=10.1MiB, outbound=9.1MiB`、`outbound ~2,087,660 tokens vs window 1,000,000`，minimax 回 `invalid params, context window exceeds limit (2013)`；切回 openai 模型压缩立刻恢复——这正是「同一会话用 minimax 不压缩、换别的模型就压缩」的成因。

shim 的做法是**把协议差异挪到压缩的两端**，让会话在 bili 侧永远是 openai wire：

1. **接管**：包住 adapter 取 fetcher 的接缝，按优先级试 `fetcherFor(accountId)` → `options.fetchImpl` → `options.fetchFor(accountId)`（三种都没有的适配器不碰，原因写进 `/status`）。接管条件只看**端点**：URL 的 pathname 以 `/v1/messages` 或 `/messages` 结尾且 method 为 POST——**按域名收窄默认关闭**（`anthropicShimStrictHosts` 才退回旧行为），所以 huoshan(`ark.cn-beijing.volces.com/api/plan`)、baizhi、国际站这些 Anthropic-wire 渠道也一并折成 OpenAI；拉目录、刷新凭据、签到、`count_tokens` 一律透传。
2. **折成 OpenAI 进 bili**：把 Anthropic body 折成 OpenAI body，用**全局 `fetch`**（bili 的 dsh-native 补丁就挂在它上面）请求本机 `http://127.0.0.1:47041/minimax/<rid>/chat/completions`。路径以 `/chat/completions` 结尾、又是会话内发起的 POST，bili 会改写进代理并压缩。
3. **压缩后还原 Anthropic**：shim 拿到**已压缩**的 OpenAI body，以**原始 Anthropic body 为底**还原，再用**原始请求头**直发上游（**优先复用 adapter 自己的 fetcher**：渠道代理、按 `(channel, accountId)` 的隔离连接池、国际站的 `X-Forwarded-For` 都在那一层；只有拿不到 fetcher 时才回落 `node:https`）——**刻意绕开 bili**，否则它会按 anthropic wire 再改写一次，等于把刚修好的 wire 又切回去。还原时逐条守住 Anthropic 的硬约束（`tool_result` 紧跟它的 `tool_use`、孤儿块两边都删、不出现连续同角色、首条必须是 user），守不住就**整轮改用原始 body 直发**（那一轮不压缩，但绝不发一个会被 400 的序列）。**除 `messages` / `system` 外，bili 对请求的其它改写也必须听它的**：`tools`（ACP 通道会往工具表里增删/改写，模型靠它认识压缩工具的契约；丢了模型就会照着系统提示猜，实测反复提交被 `no net shrink` 拒收的折叠）、`max_tokens`（bili 会按窗口夹紧）、采样参数与 `tool_choice`。同名工具以原始对象为底还原，保住 OpenAI 形状里没有的字段（如 `cache_control`）。
4. **回程不走 bili**：bili 的返回腿只透传 OpenAI `data:` 帧，Anthropic 的 `event:` 行会被整段丢弃。所以 shim 逐帧把上游 SSE 折成 OpenAI chunk 写回（**必须逐帧流式**，攒完整段会让 bili 的 first-byte 看门狗与 adapter 的首字超时整轮收不到字节），同时把上游**逐字节原文**留在进程内；包装器拿到响应后把那份原文**流式**交回 adapter——压缩只作用于上行，下行零损耗。

5. **会话身份与窗口**：bili 靠请求头认会话（`x-session-id` / `x-bili-plugin-conversation`），而 adapter 的出站头里**没有任何会话标识**——一条匿名回环请求会给同一个对话建**第二条** bili 会话，账本各折各的。所以 shim 包住 `stream()`/`send()`，通过 `AsyncLocalStorage` 把 `sessionId` 播种到 `next()` 里（生成器体是在 `next()` 那一刻建立异步上下文的，创建时播种无效），回环请求带上 `x-session-id`。同时按同一份上下文里的模型 spec 取真实窗口，节流 POST 到 bili 的 `/__bili/plugin/runtime-info`（`{agent:'dsh',model,contextWindow,maxOutput,conversationId}`）——目录里没有的型号（`MiniMax-M3.1-Flash` 就不在 Providers Hub 的兜底目录里）靠它拿到真窗口，否则 bili 只能按 1M 的匿名默认估。

**任何一步失败都退回原始行为**：折不成 OpenAI、shim 没起来、回环请求失败、还原不合法——一律按原始请求直发；上游的非 2xx 与流内错误原样穿回，绝不改写成别的码。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `anthropicShim` | `true` | 总开关。关掉后回到「按 anthropic wire 直发」，会话中途跨 wire 换模型仍会丢折叠（旧键 `minimaxShim` 继续认） |
| `anthropicShimPort` | `47041` | shim 监听端口，只绑 `127.0.0.1`（避开局域网网关 47021、豆包 47031、trae 47011；旧键 `minimaxShimPort`） |
| `anthropicShimHosts` | `[]` | `anthropicShimStrictHosts: true` 时才生效的站点名单（旧键 `minimaxShimHosts`） |
| `anthropicShimStrictHosts` | `false` | 打开后按域名收窄：只接管 `anthropicShimHosts` 里的站点。只在「某个站只能用 `node:https` 直发」这种部署里才需要（旧键 `minimaxShimStrictHosts`） |
| `anthropicShimProviders` | `[]`（= 全部） | 收窄接管范围用的裸 id 列表。默认接管**全部**渠道——判据在端点上，不在渠道名上 |

✅ **为什么不再按域名收窄**：shim 的上行腿现在**复用 adapter 自己的 fetcher**（`channelFetch` 的隔离传输），渠道代理、国际站的出口 IP、`307 → agent.minimaxi.com` 这些部署条件都跟着 adapter 走，而不是跟着 shim 的 `node:https` 走。于是「哪些站能接管」不再是问题，判据只剩端点：**任何** Anthropic Messages 请求都折成 openai wire 进 bili。`redirect` 语义也原样透传——minimax 国际站要 `manual` 自己判 307（georoute），shim 就不会替它跟随；其它渠道默认跟随，跟随跨 origin 时**保留原始请求头**（原生 fetch 跟随会剥掉 `Authorization`）。

取证看 `/status.anthropicShim`（旧键 `minimaxShim` 是同一份）：`folded`（正文真的变短的次数）、`rebuildFallback`（还原不合法、改用原始 body 的次数）、`returnLeg.restored`（取回了几份上游原文）、`lastExchange`（最近一次往返的条数与正文字符数前后对比）、`allowAllHosts`（是否按端点全接管）、`runtimeInfoSent` / `runtimeInfoFailed`（窗口上报成功/失败次数）、`legFetcherFailures`（渠道 fetcher 没拿到响应头、回落 `node:https` 的次数）、`targets` / `notes`（接管了哪些 adapter、哪些没接管及原因）。`compacted` 会被 bili 注入的提示词误导，涨了不等于压了。

反过来，**路径不在白名单里的协议**才是另一类需要 shim 的：TRAE 的 SOLO wire（`/api/agent/v3/llm_utils_chat`）、豆包的 `/chat/completion`（单数）、qoder 的 WASM 加密端点——这三家各有各的原因，各有自己的 shim。accio 的 `/api/adk/llm/generateContent` 也在白名单外且**没有** shim，`/status.compressionGuard.protocolGaps` 会把它列出来（带 `fix` 建议）。

**Gemini 与 OpenAI Responses 不需要折**：bili 的端点白名单本来就含 `models/*:generateContent`、`v1internal:*` 与 `/responses`，`detectWireFormat` 也把 `contents` / `input` 认成完整的一等 wire（google / responses），四族都能进 core。所以这一层只管 Anthropic Messages —— 多折一次反而会把 responses 的 `instructions`、`reasoning` 项折丢。

### 豆包压缩 shim

豆包（Providers Hub 的 `doubao` 渠道）的推理请求 POST 到 `/chat/completion`（**单数**）。bili 的端点白名单是 `messages` / `chat/completions` / `completions` / `responses` / `conversations` 与 Gemini 的 `models/<name>:<method>`，单数那条不在里面 ⇒ 请求记一行 `request sent DIRECT (uncompressed) … is not a recognized model endpoint` 后原样直发，一次也不压缩。bili 生效又会关掉宿主的 `compaction-basic`，于是豆包会话同样完全没有压缩，历史只涨不降，最后撞上游参数校验：界面上就是

```
豆包：上游错误 710020202：common invalid param
```

这个码出自 `doubao-adapter.js` 的流内错误帧（`streamError.code`），不是 HTTP 层。同一个渠道的小会话照常能跑，只有历史到十几 MB 的那种必挂 —— 差别只在体量，不在账号。

难点与 trae 不同：豆包的 body 里**没有 messages**。`buildDoubaoChatBody()` 把整段历史用 `parts.join('\n')` 拍平成**一条** `content_block`：

```json
{ "block_type": 10000, "content": { "text_block": { "text": "<system>\n user: …\n assistant: …" } } }
```

角色边界已经进了字符串里，bili 面对「一条超长 user 消息」既压不动、也判不出边界。所以 shim 的做法是**先把拍平正文还原成 messages**，压缩完再拍平回去：

1. **接管**：给活着的豆包 adapter 的 `options.fetchImpl` 包一层（adapter 的对话腿就是 `(this.options.fetchImpl ?? fetch)(url, init)`，这是不需要拿到内部类的接缝）。接管条件写得很窄：URL 的 **pathname** 命中 `/chat/completion` **且** method 为 POST；拉模型目录、查余额一律透传。务必按 pathname 判断而不是 `url.endsWith('/chat/completion')`——适配器拼出的 URL 恒带查询串（`?aid=…&device_id=…&fp=…`，见 `doubao-adapter.js:687`），用 `endsWith` 判断会恒为假，接管静默失效、请求零压缩直奔上游（实测表现为小会话 120 秒首字超时后重试，大会话 710020202）。注意 **Providers Hub 注册豆包时给的 options 里根本没有 `fetchImpl`**（适配器退回全局 `fetch`），所以「没有这个键」也必须接管——按全局 `fetch` 当原文实现装上去，退场时把这个键删掉而不是写回一个显式值。
2. **解析回 messages**：按行扫描拍平正文，行首认 `' user: '` / `' assistant: '`，第一个前缀之前的内容当 system（与 `buildDoubaoChatBody` 的拼装格式逐字对应）。认不出来就整体放弃接管、直发。
3. **折成 OpenAI 送进 bili**：改指本机 `http://127.0.0.1:47031/doubao/<rid>/chat/completions`。路径以 `/chat/completions` 结尾、又是会话内发起的 POST，bili 的原生 fetch 链就会接管并压缩。
4. **压缩后回填豆包 body**：shim 拿**原始豆包 body 为底**，只覆盖 `text_block.text`（`client_meta` / `option` / `user_context` / `ext` 一概不动，`bot_id`、`model_item_key`、`need_deep_think` 与上一轮的 `conversation_id` 原样保留），再用**原始请求头**直发 `https://www.doubao.com/chat/completion`，刻意绕开 bili，免得它按 OpenAI 协议再改写一遍。
5. **回程不走 bili**：bili 的返回腿只透传 OpenAI `data:` 帧，豆包的 `event:` 行会被整段丢弃（与 trae shim 同一结论）。所以上行响应写的是 OpenAI SSE，本机 shim 另存一份上游原文，包装器回来后用 `GET /doubao-leg/<rid>` 取回原文交给 adapter —— adapter 看到的永远是自己认识的那套帧。
   ⚠️ **回给 bili 的那一腿必须逐帧流式，不能攒完整段**：bili 的 first-byte 看门狗与 adapter 的首字超时看的是「多久收到第一个字节」。攒完整段再 `writeHead` 会让这一整轮生成零字节，实测（2026-11-29）三个请求各挂 180 秒后以 `上游读流失败：aborted` 回退直发，界面表现就是卡死。做法是 `writeHead` 立刻发、`upstream.on('data')` 每到一个 SSE 帧就折出 OpenAI chunk 写出去，`end` 时补 `finish_reason` 与 `[DONE]`（缺了 bili 会判 `upstream stream truncated`）。adapter 自己 `await response.text()`，所以交给它的那份原文可以等整段读完再给。

**任何一步失败都退回原始行为**：解析失败、body 不是字符串、shim 没起来、上游非 SSE —— 一律把原始 `fetchImpl` 的响应原样交给 adapter；上游的非 2xx 与流内错误码（含 `710020202`、`718013001`）原样穿回，绝不改写成别的码。回环请求本身抛错时**不吞**，原样抛回 adapter 的 `TRANSPORT` 分支（那里本来就有重试与换号）。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `doubaoShim` | `true` | 总开关。关掉后豆包回到「DIRECT 直发、没有压缩」 |
| `doubaoShimPort` | `47031` | shim 监听端口，只绑 `127.0.0.1`（避开局域网网关的 47021） |

与 trae shim 一样按 adapter 实例记包装（`WeakMap`），adapter 被它自己的 fiber 重启换掉后由 10 秒一轮的对账定时器重新认领。**换端口的那次启动如果失败，不会动正在工作的旧实例**：新监听成功之后旧实例才退场；包装上带每轮独有的令牌，`stop()` 只还原「还挂着自己那份令牌」的槽位，不会把别人的实现覆盖掉。

取证只看 `/status.doubaoShim.folded`（正文真的变短的次数）与 `returnLeg.restored`（取回了几份上游原文）。`compacted` 会把 bili 注入系统提示也算成「变了」，涨了不等于压了。`lastExchange` 给最近一次往返的 `beforeCount` / `afterCount` / `beforeContentChars` / `afterContentChars` / `contentShrank` 与逐条 `diff`。

`doubao` 默认**不在** `uncompressedProviders` 里（与 trae 一样）：名单的作用是「shim 没跑起来时把它降为兜底候选」，而豆包只在历史极大时才撞上限，强行降级会把只用豆包的分组挤空。想在这种时候也避开它，把 `doubao` 加进名单即可——shim 一旦接管，覆盖判定会让它自动退出名单。

⚠️ 一个容易误读的现象：bili 的折叠是**会话级、逐轮累积**的。真实会话压得极狠（`bili.log` 里 `inbound=13.6MiB, outbound=327.8KiB` 这样的比例），但一次性的探针会话只拿到协议注入，正文反而略涨 —— 那不是 shim 没工作，是 bili 那边的块还没成形。

### bili 多实例池（`config.biliPool`）

bili 的压缩是**单进程、单线程**的：`node:sqlite` 是同步 API，压缩与索引写入都跑在它自己的事件循环上。库长到几个 GB、WAL 攒到几百 MB 时，`bili.log` 里会出现 `slow-ingest: took=4623ms … starving the event loop (#5744)`，连带宿主侧 `watcher registration … failed (TimeoutError)`——那条超时是 2 秒硬超时，代理一旦卡住必然报。

要增并发只能加进程，而**分流点只有一处**：bili 的 dsh 插件把**两类**流量都发往它 attach 的那个 origin（代码里叫 `register.base` / `state.origin`）——

- 模型调用：它的 `globalThis.fetch` 补丁把上游 URL 改写成 `readyOrigin(state) + 原 path`；
- 工具与 `/__bili/` 控制面：`forwardTool(register.base, …)`。

而这个 origin 不是写死的：`verifyAttachAndRecover()` 读环境变量 **`BILLION_CONTEXT_ATTACH`**，用 `GET /__bili/plugin/manifest` 校验版本后，把 `state.origin = register.base` 指向它。所以本插件在自己的端口上起一个**会话感知路由**，再把这个变量指过去，两类流量就一起进了分流点。

```
DSH 宿主 ──bili 插件（attach 到 BILLION_CONTEXT_ATTACH）──▶ 127.0.0.1:18999  本插件路由
                                                              ├─▶ 18793  bili 自己的实例（默认/home，池负责拉起）
                                                              ├─▶ 18800  lane-0 ─┐
                                                              └─▶ 18801  lane-1 ─┴─▶ 共用 bili 的 sessions.dir/index.db
```

**默认实例必须由池自己提供**：一旦宣告了附着目标，bili 就明确拒绝再派生第二个实例（`explicit attach target … unreachable — NOT spawning a second instance; re-checks continue`），路由的 home 就没有着落，所有请求会 `ECONNREFUSED`。所以池在起 lane 之前先把 `biliPoolLanePort` 上的默认实例拉起来（端口上已经有人应答就沿用），并且**不给它设 `BILI_SESSIONS_DIR`**——它用 bili 自己配置里的 `sessions.dir`，老会话与它们的压缩状态原样保留。池停止时默认实例**故意留着**：它就是 bili 本来会自己拉起的那个代理，池撤掉后宿主会重新收养它。默认实例起不来时，池撤回附着宣告并收掉路由，让宿主退回它自带的单实例。**默认（单 DB 多实例）下所有 lane 同样不设 `BILI_SESSIONS_DIR`**，和默认实例共用 bili 配置里的 `sessions.dir`（同一个本地 `index.db`）；所以关掉池只是停掉 lane 进程，会话数据仍留在默认实例可读的共享库里。把 `biliPoolSharedStore` 设为 `false` 则切到下面的多 DB 多实例拓扑。

**两种存储拓扑（`biliPoolSharedStore`，默认 `true`）**：

- **单 DB 多实例（共享，默认）**：默认实例与全部 lane 共用 bili 配置里的 `sessions.dir`（同一份本地 `index.db`，SQLite WAL，bili 官方支持同机多进程打开，#5046/#5082/#5091；不支持 RWX/NFS）。同一会话仍只能有一个活写者（#3923），由粘性路由保证。关闭多实例后会话仍在默认实例库里，不会“消失”。
- **多 DB 多实例（隔离，`false`）**：每个 lane 设 `BILI_SESSIONS_DIR=<biliPoolStateDir>/lane-N/sessions`，默认实例仍用 bili 配置的库。写锁彼此隔离，但 lane 库里产生的会话不进入默认实例库；关闭多实例后这些会话不会出现在默认实例，旧库也不会自动合并（只留档）。路由会恢复逐实例索引扫描、按库体积加权分配、跨实例分裂检测与读不到的 lane 退役。只在确认共享库写锁是瓶颈时使用。

**为什么前四版都失败了**（都是实测，不是推测）：

1. 在 bili 的 lane 端口上放路由 → `EADDRINUSE`，那个端口是 bili 自己占的。
2. 改写 `globalThis.fetch` → 只能改到模型调用。实测池挂载 90 秒，宿主 fetch 链上**一条 `/__bili/` 请求都没有**，控制面走 bili 自己的 fetch 实现。被分到 lane 的会话因此 `acp_status` 一律 `404 unknown plugin conversation`。
3. 伪造 bili 实例记录 → 被 codeFingerprint + lifecycle gate 拦住。
4. 把既有大会话分到空 lane → 那台要把整段历史重折一遍，4.2M token 的会话折到 `preflight round 12/32` 都不收敛，那一轮永远回不来。

路由这一版把 2 和 4 一起解决了：控制面进了分流点（工具跟着会话走），并且老会话不搬家。

**`sticky.json` 的 `v` 从 3 升到 4，旧表整表作废**：v3 的槽位算法与"探测失败就重新分配"是绑在一起的，升级后不能沿用它的映射。v4 启动时粘性表为空；第一次见到的已有会话凭共享索引留在默认实例，新会话才会被分配到 lane（一个会话只认一条粘性）。

- **粘性**：按会话 id（`x-bili-plugin-conversation`，兜底 `x-bili-session`）钉死在一个实例上。共享单库模式下所有实例共享同一个 `index.db`，所以会话漂移不会丢数据；多 DB 模式下数据留在各自 lane 库，粘性负责把请求持续送到那一台。粘性保护的是同一会话只有一个**活写者**（避免 bili #3923 split-brain contest）和该实例内存里的折叠态/前缀缓存。粘性表落盘（`sticky.json`，`v:4`），重启后仍落在同一台。**粘性只会被"这条会话第一次被认领"写一次，之后任何健康抖动都不许改写它**：归属的那台暂时没通过探测时，这一条仍然先发给它；连接建不起来时**如实失败**（503，`ownerDown` 计数）并通知池立刻修复那台，粘性原样留着。共享单库模式会话数据不会因此丢失，关闭多实例后默认实例照样能读到；多 DB 模式数据仍在原 lane 库，但默认实例看不到。不能在原实例可能仍存活时改发默认实例，否则会并发写同一会话。**会话索引不可用时绝不新分配**（`keptNoIndex` 计数）：无法判断是不是老会话，宁可留在默认实例。
- **id 的两种写法是同一条会话**：bili 的插件车道把会话存成 `session-<uuid>`、模型车道存成裸 `<uuid>`，而请求可能带其中任何一种。粘性表与共享索引都按**裸 id 归一**查（三种写法都试）：按字面量查会让另一半流量认不出这条会话，于是被当成新会话——分到别的 lane，或在体积超过 `biliPoolHomeMaxBytes` 时被丢回默认实例，两条路都会让同一个会话出现两条粘性/两个写者，撞上 bili #3923。共享库下数据不会分叉，但写者仍必须唯一。
- **共享单库（默认）**：bili 官方支持同机多个进程打开同一个本地盘 `index.db`（SQLite WAL，#5046/#5082/#5091）；不支持 RWX/NFS。默认模式让默认实例与全部 lane 都使用 bili 配置里的 `sessions.dir`，不再设 `BILI_SESSIONS_DIR`。因此关掉多实例只是停 lane，默认实例仍能读到全部会话。**不要**让两个实例并发写同一会话（bili 的 #3923 split-brain contest 仍会触发），这正是粘性路由存在的原因。旧版本留下的 `lane-N/sessions/index.db` 在共享模式下不加载、不删除，作为备份留档。`biliPoolSharedStore=false` 时每个 lane 重新启用私有 `BILI_SESSIONS_DIR`，这些旧库会被重新使用，而共享库里的会话不会复制过来。
- **会话索引读取**：共享模式下路由只读一次默认实例的 `/__bili/sessions`（TTL 5 秒、单次超时 5 秒），用来判断首见会话是否已存在、以及取会话标题；不再逐实例扫描，也不做跨实例分裂检测（`splitSessions`/`retiredLanes` 恒为空）。粘性表丢了也不怕：索引里已有的会话留在默认实例（`adoptedOwner` 计数），只有新的小会话才会分到 lane。**索引读不到时绝不新分配**（`keptNoIndex` 计数）。多 DB 模式下恢复逐实例扫描：每台索引各自报告会话，按请求数与粘性认领归属；同一会话出现在多台时记入 `splitSessions` 并只喂一台；连续 3 轮读不到且已不在发布列表的 lane 会被移出扫描目标，记入 `retiredLanes`，之后每 30 秒试探一次，恢复后重新纳入。
- **共享模式不按索引退役 lane**：共享模式只读默认实例，没有"读不到的 lane"需要移出扫描目标，lane 是否可用只由池的健康探测/守护判断，死了会被重新拉起（见下一条）。多 DB 模式保留退役机制。
- **停了会自己回来（守护巡检）**：`ensureLanes` 只在池重建时跑一次，所以进程死掉之后没有任何人会再拉起它——健康探测只把它从发布列表里摘掉，路由就把全部流量交给默认实例，界面上的表现就是「lane 停了、而且不会恢复」（2026-12-09 真机：18800 / 18801 停了一天）。现在另有一个守护定时器（周期取 `biliPoolHealthMs`，最少 5 秒）逐条修复：**判定依据是端口而不是 pid**——Windows 几分钟就会把 pid 号发给别的进程，早死的 lane 留下的 pid 常常「还活着」而端口 `ECONNREFUSED`；反过来端口应答就是权威证据（池也可能继承一个不是它 spawn 的实例）。触发条件两种：进程记录已失效且端口不应答，或者进程还在但**连续 60 个健康间隔**（默认 5 分钟）都不应答应答（这个阈值比摘除用的 3 次宽松得多：bili 折长会话时探测超时是常态，按三次就杀等于在用户正用它时换掉进程——真机 2026-12-10 就是按 60 秒的阈值把正在折 10 MiB 会话的 lane 一轮一轮杀掉，每次重启又让路由拒连、导致该会话中断）。判定"这一轮没应答"之前还会给一次 5 秒的宽裕探测，`ensureLanes` / `ensureLane` 判楔死之前同样先耐心探三次。重启走 `ensureLane`，规则与全量那一遍完全一致：端口有人应答就 kept、pid 回收了绝不杀、真楔死才 kill。**一次只修一条**（几条同时冷启动会互相抢 CPU，把还活着的 lane 一起拖慢），失败按 30s → 1m → 2m → 5m → 10m 退避，起不来就把原因写进 `/status.biliPool.revive`（`attempts` / `nextAt` / `error`）。路由一旦看到某条会话的归属实例拒连，会**立刻**通知池修那一条，不等下一个健康间隔。
- **启动中不算失败，也绝不许重 spawn**：真机 2026-12-11 的 lane-3 `index.db-wal` 有 **106 MB**（其它 lane 只有 26–41 MB），启动期的 WAL 恢复满 CPU 跑十几分钟，而 `startTimeoutMs` 只有 90 秒。于是三条规则叠加成「永远起不来」：超时记 `failed` → 保活按「进程活着但端口不应答」连续 60 次判楔死、**kill 掉重起**（106 MB WAL 又从头恢复）→ `ensureLane` 在「进程活着、端口还没开」时**再 spawn 第二个**去抢同一个库。现在：① 超时但进程仍在 ⇒ 记 `starting`（不是 failed），不杀不重 spawn，继续观察；② 进程活着 + 端口未开 + 距 `startedAt` 还在 **20 分钟启动宽限期**内 ⇒ 按「启动中」处理，同样不杀不重 spawn；③ **楔死判定先看 CPU**：进程在满负荷工作（两次采样间 CPU 持续增长）就按「忙」放过，连续 40 次（约 20 分钟）仍不应答才真的重启。
- **子代理（fork）跟随父会话**：`POST /__bili/plugin/fork` 的 body 用 `parentConversationId` / `childConversationId`，路由按**父**的归属选实例，并把**子**会话粘到同一台——否则子代理的模型请求会被当新会话分到别的 lane，父会话折叠好的块继承不到（bili 在目标实例上找不到父就 `starting fresh`）。父认不出就整条走默认实例并把子钉在默认实例；目标实例拒连则回退默认实例并把子改钉在默认实例。fork body 带父前缀可能很大，路由只读前 64 KiB 取 id、其余流式转发。
- **工具调用只在 body 里带会话 id**：`POST /__bili/plugin/tool` 一个会话头都不带，只有 `{conversationId}`。路由因此会**读小型控制请求的 body**（≤64 KiB）取身份；模型请求绝不缓冲。
- **控制面认会话、不认回合**：已经分到某个实例的会话，它的控制面就去那台（粘性表和共享索引都认）；认不出会话的（watcher 注册、`/status`、manifest、关机）留在 bili 自己的默认实例上，那里是它 attach 的家。**绝不拿 `x-bili-turn-id` 选实例**。
- **插件注册扇出**：`/__bili/plugin/register` 同时发给默认实例和全部 lane（响应取默认实例那份），每台都认这个插件。
- **老会话不搬**：首次见到的会话要过两道闸——会话索引里没有它（多 DB 模式逐实例扫描），且请求体不超过 `biliPoolHomeMaxBytes`（默认 1 MiB）；体积未知（chunked）也一律留在默认实例。
- **槽位固定**：新会话按 `hash(会话 id) % 16 % 当前 lane 数` 选槽位。lane 数量变化只会让一部分会话换槽位，而不是像旧版那样**全部**会话重新洗牌。共享模式下不按各 lane 库体积加权（所有实例看到的是同一个库）；多 DB 模式下仍按各 lane `index.db` 体积选最轻的 lane。
- **不缓存流**：请求体可达数 MiB，SSE 逐帧直通，首字延迟不受影响。
- **失败姿态**：lane 在**一个字节都没发出去**之前拒连时，按"这条会话有没有粘性"分三种处置——**已有归属的会话**（粘性钉住的）重试那台几次后**如实回 503**，并通知池立刻修复它，绝不改发别的实例；**刚分配、尚未粘住的新会话**改由默认实例接手，并**改钉**在默认实例（不改钉的话下一轮它又会被分回那台，那时它已经有状态了）；没有归属的控制面流量照旧回默认实例（`fallbackHome` 计数）。一旦已经发出字节，绝不重放（重放等于重复一次非幂等生成）。一个 lane 都没有时路由照样工作，一切交给默认实例。
- **默认共享单库**：默认实例与每个 lane 都不设 `BILI_SESSIONS_DIR`，统一使用 bili 配置里的 `sessions.dir`（当前是 `D:/ai/dsh/bili-state/index.db`）。`<stateDir>/lane-N` 只剩日志和旧版备份；旧版 `lane-N/sessions/index.db` 保留不动但不再加载。bili 0.1.219 仍会对同一 sessions 目录打印 #394 警告（不阻断）；官方现行文档（#5046/#5082/#5091）明确支持多进程写同一个本地 index.db，真正禁止的是同会话并发写（#3923）与共享 RWX/NFS。切到多 DB 模式时，每个 lane 使用 `<stateDir>/lane-N/sessions/index.db`，默认实例仍用配置库。
- **`pool.json` 记真正占端口的 pid**：bili 的 `start` 是启动器，`spawn()` 拿到的 pid 会在实例就绪后退出，真正长驻的 proxy 由它派生并写进 bili 的 instance registry（`~/.local/state/billion-context/instances/*.json`）。池在启动/收养 lane 时从 registry 读出真实 pid 再落 `pool.json`；重启后若记录 pid 已死但端口上有实例应答，会核对它的 `sessionsDir` 是否就是当前模式的目标库，是则直接沿用并更新记录，库不匹配的实例则先停掉再起。这样关池时不会再留下占着 lane 端口、继续读旧目录的孤儿进程。
- **健康探测走本地接口，且先用便宜端点**：存活判定先打 `/__bili/health`（实例从内存回答，实测 15ms），只有它不应答才退到 `/__bili/sessions`（要读整张会话索引，实测默认实例 ~350ms，而且是同步存储调用，会卡住实例自己的事件循环）。两个都是实例自己回答的本地接口，不是通用路径——不认识的路径会被 bili 转发到模型上游，存活判定就会依赖网络与上游心情，还会把 bili 日志刷满转发的 403。判定口径仍是「有 HTTP 响应且不是 5xx 就算活着」。**进程没了立即摘除；活着但没应答要连续三次才摘**——单次探测超时就把 lane 摘掉，会让它上面所有会话一起"失忆"。池启动与单条修复用的耐心探测（`probePatiently`）与健康巡检同一口径：先 health、不应答再索引读。
- **面板看到同一份会话**：共享模式下所有实例读同一个 `index.db`，bili 的 `/__bili/` 面板在任意实例上都能列出全部会话；多 DB 模式下各实例面板只列出自己库里的会话。设置页仍列出"会话 → 路由端口"便于排查粘性。

代价与前提，打开前先认：

1. 每个 lane 是独立进程，空载约 150–200 MB RSS；`lanes: 2` 大约多占 300–400 MB。
2. 共享单库模式下所有实例共用同一个 `index.db`：会话数据不再随关闭多实例而"消失"，但多个进程同时写会争 SQLite 写锁（同一时刻仍只有一个写者），WAL 可能长得更大；旧的 lane 独立库不自动合并，只作为备份留档。切到独立多库模式后写锁隔离，但 lane 产生的会话不会进入默认库，关闭多实例后默认实例看不到它们。
3. 它替换的是宿主原本那条压缩链路，属于换实现而不是加开关——所以出厂关闭。
4. **路由是单点**：bili 对「显式附着目标不可达」的处理是**不再派生第二个实例**，所以路由必须在 bili 完成附着校验之前就绑好端口，而默认实例也必须由池提供（见上）。绑定失败或默认实例起不来时，本插件立刻撤回环境变量并把原因写进 `/status`，此时宿主退回它自带的单实例，功能不受影响。
5. **换路由端口要重启宿主**：bili 只在 attach 校验时读一次 origin。改 `biliPoolRouterPort` / `biliPoolLanePort` 之后，界面会提示需要重启；只改实例数、基准端口、状态目录、探测间隔则立刻生效。
6. **没装 bili 时本项自动不启用**：`detectBiliInstall()` 先做纯文件系统探测，找不到 `billion-context` 就不起 lane、不绑端口、不碰环境变量，`/status.biliPool.bili` 会写明原因；本插件其它功能完全不受影响。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `biliPool` | `false` | 总开关。开才起路由与 lane |
| `biliPoolSharedStore` | `true` | `true` = 单 DB 多实例（全部实例共用 bili 的 `sessions.dir`，关池不丢会话）；`false` = 多 DB 多实例（每个 lane 独立 `BILI_SESSIONS_DIR`，写锁隔离但关池后 lane 会话对默认实例不可见） |
| `biliPoolLanes` | `2` | 实例数（1..16）。单核打满的瓶颈按实例数线性摊开，但每个都吃内存 |
| `biliPoolBasePort` | `18800` | 第一个 lane 的端口，第 N 个是 `base + N` |
| `biliPoolLanePort` | `18793` | bili 自己那个实例的端口，路由把它当**默认实例**（一切认不出的流量都交给它）。改它要跟 bili 的 `port-zone.json` 一致 |
| `biliPoolRouterPort` | `18999` | 本插件路由的端口，`BILLION_CONTEXT_ATTACH` 指向它。不能与默认实例端口、lane 端口段相同 |
| `biliPoolHomeMaxBytes` | `1048576` | 首次见到的会话，请求体超过它（或体积未知）就留在默认实例 |
| `biliPoolStateDir` | `$DSH_HOME/bili-state` | 池自己的元数据根：lane 日志目录 `lane-N`、`pool.json`、`sticky.json`。**不是**会话库位置；共享模式下会话库由 bili 自己的 `sessions.dir` 决定，独立多库模式下 lane 库在 `<stateDir>/lane-N/sessions/index.db`。改它会重建 lane/粘性表位置，但不迁移 bili 会话库 |
| `biliPoolHealthMs` | `5000` | 上游健康探测间隔（毫秒，≥1000）。探测只影响"哪些 lane 能接流量"，不改已经粘好的分配 |
| `biliPoolPageCacheKib` | `0` | 每个实例 `index.db` 的 SQLite 页缓存（KiB，0..1048576）。**0 = 不调整**，沿用 SQLite 出厂的 2 MB。见下面「页缓存」一节 |
| `biliPoolScript` | `$DSH_HOME/profiles/web/node_modules/billion-context/dist/index.js` | lane 实际执行的 bili 入口 |

这一组也能在 **设置 → 模型故障转移 → 「bili 多实例池（压缩并发）」** 里改：开关、共享数据库开关、实例数、基准端口、默认实例端口、路由端口、首见上限、状态目录、探测间隔、页缓存，外加「重启池」和「跟随配置」。界面上的值存 `settings.json`（`null` = 跟随上面这张表），改动由宿主**停旧起新**完成——实例数、端口、状态目录任何一项变化都要换掉整棵进程树，重建是唯一能保证新参数全量生效、旧 lane 不残留的顺序。对应的接口是 `POST /api/model-failover/bili-pool`，请求体 `{ enabled, sharedStore, lanes, basePort, lanePort, routerPort, homeMaxBytes, healthMs, pageCacheKib, stateDir, restart }`，返回重建后的 `/status.biliPool`。

**怎么确认它在工作**：`GET /status` 的 `biliPool` 段给出 `attached`、`sharedStore`、`bili`（安装检测结果）、`router`（`listening` / `port` / `byPort` 各实例实际分流计数 / `modelRouted` / `modelHome` / `keptIndexed` / `keptNoIndex` / `degradedHome` / `adoptedOwner` / `forkRouted` / `forkHome` / `controlLane` / `fallbackHome` / `sticky` / `indexComplete` / `errors`），以及每个 lane 的 `alive`/`health`。`attached: false` 时 `reason` 会说清是路由没绑上、bili 没装、还是 lane 全都没通过探测。

新增的几个计数怎么读：`adoptedOwner` 是靠共享索引把已有会话留在默认实例的次数；`degradedHome` 是"粘性实例暂时不可用、仍先试它"的次数（`ownerTried` 是其中真的先试了归属实例的次数；连接建不起来才 503，粘性不改）；`keptNoIndex` 是"共享索引读不到、因此不敢新分配"的次数；`forkRouted` / `forkHome` 是子代理采纳请求分别去了 lane 还是默认实例；`indexComplete` 为 `false` 说明共享索引读不到，此刻新会话会一律留在默认实例。共享单库模式不再做逐实例归属/分裂扫描，`splitSessions` 与 `retiredLanes` 恒为空；独立多库模式会报告这两项。

判断"真生效"只看两个数：**发过消息之后 `router.requests` 必须增长，且 `router.modelRouted` 增长**。`requests` 一直是 0 说明 bili 没有附着到路由上（多半是宿主启动时本插件还没绑好端口，或路由端口在它校验之后才生效）——此时池等于没接管，重启宿主即可。`requests` 增长而 `modelRouted` 不增长，说明流量都按规则留在了默认实例（全是老会话或体积超限），这也是正确行为。

不开宿主也能单独验池：

```sh
node bili-pool.mjs start --lanes 2 --base-port 18800            # 默认共享单库
node bili-pool.mjs start --lanes 2 --base-port 18800 --isolated # 独立多库
node bili-pool.mjs status
node bili-pool.mjs stop
```

它会看和宿主同一份配置：状态目录按 `BILI_POOL_STATE` → 设置页写进 `settings.json` 的 `biliPoolStateDir` → `$DSH_HOME/bili-state` 的顺序取，bili 入口按 `BILI_POOL_SCRIPT` → 本机 DSH profile 里的 `billion-context` 的顺序找；找不到就报出原因并退出，不会去起一堆注定失败的进程。存储拓扑按 `BILI_POOL_SHARED_STORE` / `--isolated` / `--shared-store` → 设置里的 `biliPoolSharedStore` → 默认共享单库的顺序取。

路由本身的判定逻辑不依赖真 bili，自带一份自检（三个假实例顶在前面，读响应就知道请求去了哪台；覆盖粘性不改写、共享索引存在性检查、索引读不全不分配、多 DB 模式逐实例扫描与加权分配、fork 跟随父会话与拒连回退、大 fork body 流式转发，以及 lane 共用 sessions.dir 且串行启动等）：

```sh
node bili-pool.selfcheck.mjs
```

lane 进程继承宿主的环境变量，所以 bili 自己的旋钮照旧有效。

**页缓存（`biliPoolPageCacheKib`）**

SQLite 的 `cache_size` 是**连接级** PRAGMA：谁设只影响谁那条连接。bili 在自己的进程里 `require("node:sqlite")` 开连接，`storage.*` 里也没有页缓存这一项，所以从外面另开一条连接去设，对 bili 那条连接毫无作用。

本插件的做法是：spawn lane 时加一个 `node --import bili-sqlite-tune.mjs` 预加载，在 bili 入口执行之前把 `node:sqlite` 的 `DatabaseSync` 包一层，连接打开后立刻对名为 `index.db` 的库执行 `PRAGMA cache_size = -<KiB>`。它不改 `node_modules` 里的任何文件，bili 升级不会被覆盖，也不碰 bili 的 `codeFingerprint`；进程里其它 `DatabaseSync`（内存缓存库、只读探测）保持 SQLite 默认值。

- **默认 0 = 不调整**，沿用 SQLite 出厂的 2 MB。
- 生效与否看 lane 的 `bili.err.log`：成功会有一行 `[ofm-sqlite-tune] index.db 页缓存已设为 -<KiB> KiB，temp_store=MEMORY`；`node:sqlite` 不可用、导出不可写、PRAGMA 被拒都会各打一行原因，然后**照原样运行**——失败不会让 lane 起不来。
- 同一个预加载还会设 `PRAGMA temp_store = MEMORY`：bili 按 token 窗口做排序/分组，默认的临时存储是文件，中等规模的排序会落盘。放内存里没有额外成本，用不到也不占地方。
- 每个实例各占一份内存：6 个实例 × 64 MB ≈ 384 MB。改完要重建池（或重启宿主）才生效。
- **只对池自己拉起的实例生效。** 页缓存靠 spawn 时的 `--import` 注入，所以先前就在运行的默认实例（池复用它、`action` 为 `kept`/`kept-peer`、`pid: null`）不会带上它——而那台通常背着最大的库（实测 344 MB，一次索引读近 1 s）。遇到这种情形宿主日志会有一条 warning 点名"页缓存对该实例不生效"；要覆盖它得重启那个实例本身。重建池只会重建 lane，不会替换这个已被复用的默认实例。
- 实测口径见下：收益集中在"翻很多页但不搬大 BLOB"的查询上，bili 真正的大读（把整段会话的 content 字节搬进 JS）**基本不受影响**，因为那部分时间花在建 37 MB 的 Buffer 上。默认值保持 0 就是这个原因。

**不要设 `BILI_STORAGE_WAL_JOURNAL_SIZE_LIMIT_BYTES`。** 早先的文档建议过它给 WAL 设上限，bili 自己的配置说明已经把默认值 0（不截断）写成了有意设计：设成正数会让引擎在每次 checkpoint 完成后截断 WAL，把文件从共享会话目录里的活 peer 连接脚下抽走，正是它记录过的 #7156 损坏形（起因是 5 个 daemon 共享目录 + kill-9 换代）。本插件的池恰好是这个形状——多个实例共享状态根、lane 会被退役和重启。WAL 停在几十 MB 是稳态高水位，帧照样每次 checkpoint 收敛进 `index.db`，不影响正确性。

**池自己的两处开销控制**

1. **健康检查不读索引。** 存活判定先打 `/__bili/health`（实例从内存回答，实测 1–2 ms），只有它不应答才退到 `/__bili/sessions`。共享模式下路由读取共享索引只用于"首见会话是否已存在"和标题，TTL 5 秒，并且只读默认实例一次；多 DB 模式才逐实例扫描。
2. **新会话默认按固定槽位哈希分配。** 共享库没有"哪台存得多"的区分（所有 lane 看到同一个文件），因此共享模式不按库体积加权；`hash(会话 id) % 16 % 当前 lane 数` 仍能把新会话摊开，且发布 lane 变少时槽位稳定。已粘住的会话不受影响。多 DB 模式恢复按各 lane 库体积选最轻实例。

**没有做的两项（有意）**

- **不开 `mmap_size`。** 它确实能跳过页拷贝、读多场景收益明显，但有真实事故记录：SQLite 3.7.0 引入、3.51.3 才修复的 WAL-reset race，在多连接同时写/checkpoint 同一个文件时会被 mmap 放大成结构性损坏。池里每个实例的库都有并发读写与 checkpoint，不值得拿会话数据去换。
- **不调 `wal_autocheckpoint`、不对 bili 的库跑 `PRAGMA optimize`。** 前者会放大 WAL、拖慢读；后者要对正在运行的库做写操作（写 `sqlite_stat1`），需要你明确拍板才该动，不该由插件悄悄做。

### egress 账本与身份看护（`bili-egress-guard.mjs`）

打开 `rollout.features.egressPlane` 后，bili 会把每轮请求记成一份 op log，下一轮用它回放，不再整份重扫 messages 投影——入站 12 MiB 的会话，local 从 ~2 s 降到 ~1.4 s，稳态提速主要来自这里。

但身份校验要求"同一内容永远同一个 id"。dsh 客户端只有把出站报文与 bili 账本逐条对齐成功时才会盖 `biliMsgIds`；没盖的那一轮，bili 用内容哈希现造 id。会话折叠（压缩）过一次之后，同一段内容在新位置得到新哈希，撞上折叠前的账本行，直接 400 `egress_identity`（`bytes were not recorded`）；客户端按同一份 body 重试，就变成 5–6 秒一轮的 400 死循环。

`bili-egress-guard.mjs` 是这条链路的自愈补丁：跟随 bili 日志，见到该 400 就对那条会话 `POST /__bili/egress/reset { sessionId }`，清掉账本，下一轮从空账本 bootstrap。代价是该会话下一轮要整份记一次账，所以按会话 5 分钟、全局 20 次/小时限速。

路由器在链路里先清账再重放之后，日志里的同一条 400 往往已经被它修好了；看护这时再清只会拿到 `hadLog: false`（账本本来就是空的）。这种「清了个空」的 reset 记为 `noop`，**不占全局限额**——否则一次重启后的集中故障就能把 20 次/小时的额度用光，真正卡住的会话反倒轮不到。只有真的删掉了账本行（`hadLog: true`）才计入额度。

宿主启动时只要检测到 bili 安装就自动 spawn 它（单实例，pid 在 `bili-state/egress-guard.pid`，日志 `bili-state/egress-guard.log`），**不依赖多实例池是否开启**：池关闭或没起来时，bili 自己的实例（例如 18794 车道）报出的 400 也由它兜底。设置 `BILI_EGRESS_GUARD=0` 可关闭看护（排查用）。

它不能替客户端造 id：id 的语义是 bili 账本里的身份，mfm 既看不到账本也拿不到 dsh 的消息 id，所以"每轮稳定携带 `biliMsgIds`"在插件里没有落点——能做的只有把失败那一轮清账重来。

### 请求在路线上自己修（不用等日志看护）

看护是异步的：它从日志里读到 400 时，客户端那一轮已经失败、可能已经开始按规则重试。路由器（`bili-router.mjs`）在链路上直接处理同一个 400，两条路互补：

- **先清账本。** 转发出去的模型请求带会话身份（会话头或查询串），上游回 400 且报文含 `egress_identity` 时，路由对**那台实例** `POST /__bili/egress/reset`，会话 id 的三种写法（原样、裸 uuid、`session-` 前缀）依次试，认 `sessionLoaded: true` 或 `hadLog: true` 的响应：单库多进程下账本可能已被别的进程删掉，本实例没加载该会话也会回 `hadLog: true`、`sessionLoaded: false`。按会话 60 s 限速，避免一次故障把账本反复清空。
- **再用原样字节重放一次。** bili 的这条 400 发生在"记账之前"，本轮字节没落到账本、也没有走到上游生成，所以重放不会重复计费。路由在连接建立后才把流过的 body 留一份副本（上限 32 MiB），命中该 400 就清账 + 重放，客户端只看到一次成功。重放自身标记 `retried`，绝不会再重放第二遍：第二次仍冲突就如实回传 400。
- **超出上限不重放。** 请求体大于 32 MiB、或没有声明长度（chunked）时只清账本不重放——账本清了，客户端按规则重试的那一次就能过。

路由状态里新增 `egressResets`（清账成功次数）、`egressRetries`（重放次数）、`egressResetSkipped`（被限速跳过的次数），用来判断这条链路到底有没有在生效。

### 一个 400 归谁处置

`egress_identity` 是"信封"问题，不是模型问题：模型没坏、账号没坏、也没生成过内容。主程序里不让内层按 10 s × 20 规则空转，也不标模型当日失败、不换账号、不换模型、不排队续跑（`host.mjs` 的 `isEgressIdentityFailure` / `recoverEgressIdentity`）。

正常时请求在路线上就已经被清账 + 重放修好，不会走到这里；**池关闭时**请求可能根本不经过本插件路由，直接打到 bili 自己的车道，这时由两个宿主入口兜底（`bili-egress-recovery.mjs` 按 bili 的 instance registry、`port-zone.json` 和默认端口找到实例，可用 `BILI_EGRESS_PORTS` / `BILI_GUARD_PORTS` 显式覆盖）：

- **`agent/request-error`（旧宿主）/ `agent/request-finish` 的 error/aborted 分支（DSH 0.4.0-alpha.1 起）**：先清一次该会话的账本，成功后记 `egress-identity-recovered` 并返回**一次** `retry`（同一轮同一会话只允许一次，跨轮重新计）；重试仍撞 400 时记 `egress-identity`（detail「清账后重试仍冲突」）并结束本轮，让用户重发。清账失败同样结束本轮。
- **`agent/error`**（请求没发出就抛）：best-effort 清账本，成功记 `egress-identity-recovered`，失败记 `egress-identity`，都不路由。


## 安装

```sh
dsh plugin add https://github.com/liaoyuqing/model-failover-manager
```

这一条会连 `dsh-llm-error-retry` 和 `compat/` 下的六个兼容插件一起装上：`dsh-llm-error-retry` 在 `dependencies` 里，固定到 [9be504c](https://github.com/liaoyuqing/dsh-llm-error-retry/commit/9be504cf9d5a92d22251c404aab3274456bd4f8b)（0.24.0），它不在 npm 上，拉的是 GitHub 源，所以这一步要能连上 github.com；兼容插件用 `file:./compat/<包名>` 声明，随包一起落地，不需要网络。拉不下来时整次安装会失败并报错，不会留下半个插件。

六个兼容插件是包内的子包，各自保留自己的 `package.json` 和包名（不能并进本包：浏览器半边按包名归并，同名会直接让宿主启动失败），由本包的 `cordis.patch.yml` 插入同名 Loader 条目：

| 子包 | Loader 条目 | 作用 |
| --- | --- | --- |
| `compat/dsh-connection-compat` | `connection-compat` | 补回 dsh 0.2.2-rc.2 删掉的 `ctx.connection.requestRejection()` |
| `compat/dsh-connection-admit-compat` | `connection-admit-compat` | 把 `admit()` 绑到真实实例，避开 `cannot get property "connection.authentication" without inject` |
| `compat/dsh-sidebar-scroller-compat` | `sidebar-scroller-compat` | 把 `useSectionScroller` 转发进子槽，修左侧栏接管后的会话列表空白 |
| `compat/dsh-subagent-prune` | `subagent-prune` | 子智能体分栏的隐藏/清空/删除 |
| `compat/dsh-ofm-revive-compat` | `ofm-revive-compat` | 把卡在 FAILED 的 Loader 条目用 `fiber.update()` 拉起来 |
| `compat/model-failover-provider-prefix` | 不插入 | provider 前缀门面，由 `$DSH_HOME` 层的四对门面/isolate 行引用 |

也可以手工放置：把本仓库放进 `$DSH_HOME/plugins/model-failover-manager/`、把依赖放进 `$DSH_HOME/plugins/dsh-llm-error-retry/`，然后在 `$DSH_HOME/cordis.patch.yml` 里注册两行：

```yaml
- insert:
    - id: model-failover-manager
      name: ./plugins/model-failover-manager/host.mjs
    - id: llm-error-retry
      name: ./plugins/dsh-llm-error-retry/host.mjs
```

手工放置时 `compat/` 下的子包不会自动登记，本包的 `cordis.patch.yml` 若生效（作为 profile bundle）会按相对路径 `./compat/<包名>/host.mjs` 直接加载它们，不依赖 `node_modules`。

### DSH 版本要求

`package.json` 用 `engines.dsh` 声明兼容范围（当前 `>=0.2.1-0 <4.0.0`，即 0.2.1 起的全部正式版与预发布版，直到 4.0.0 之前；含 rc/alpha 等预发布）。DSH 的插件管理与装载按它校验：运行时版本不落在范围内会拦下安装/激活并给出诊断；确需强装用 `dsh plugin allow-version` 对该 `name@version` + 精确运行时版本放行。宿主接口（`slots`、`modelDirectories`、`agent/request-error`（旧宿主）/ `agent/request-finish`（0.4.0-alpha.1 起）等）变动时同步更新此范围。


## 使用

1. 打开 **设置 → 模型故障转移**：切换弹窗模式（新装默认开启），增删改路由分组（模型优先级、多组时间闸门），恢复失败的模型，或改「失败整体重置时刻」（每天北京时间几点几分把所有模型的当日失败一起清除；只影响彻底失败，上游限流那类带到期时刻的临时失败照旧到点自动恢复）。
   重试规则不在这里改——模型弹窗的「错误重试」页签内嵌了 `dsh-llm-error-retry` 自己的配置页。CodeArts 凭据镜像的开关、同步间隔与「立即同步」也在这页（见「CodeArts 凭据镜像」）。
   重置时刻在模型弹窗的「失败模型」页签里也能直接改：看到失败列表时想到的第一件事就是「什么时候恢复」，不必多跑一次设置页。
2. 在会话里点模型位：选模型，并（可选）把某个分组**绑定到当前会话**，选择 `route` 或 `failover` 模式。
3. 之后该会话按绑定策略工作；绑定会落盘，重启后继续生效。

## 失败切换的判定过程

1. 一次请求失败，内层重试策略（内置 `llm-retry`、本插件带进来的 `dsh-llm-error-retry` 等）先依次表态；后者的规则就在弹窗的「错误重试」页签里。
2. 只有它们都放弃后，本插件才接手。**两条入口**都接：`agent/request-error`（旧宿主）或 `agent/request-finish` 的 error/aborted 分支（DSH 0.4.0-alpha.1 起；流已经开起来、随后以 error/aborted 结束）与 `agent/error`（请求还没发出就抛，例如 `UNKNOWN_MODEL`、适配器同步报错）。任一条入口处置过的轮次，另一条按 `turn` 认出并跳过，不会一次失败连跳两个模型——所以本插件不再依赖「自己恰好是最外层」这个前提。
3. 若错误是 `dsh-codearts` 的「本地池挑不出号」那句 429：重启它的 Loader 条目重建账号池，等适配器就绪后同一步重试（见「与 dsh-codearts 的配合」）。
4. 若失败模型属于 Our Free Model 且该 provider 不在 `ofmHandoffExcludeProviders` 里：先换账号重试（见上一节）。
5. 请求本身被拒（上下文超限 / 参数不合法 / 该模型不支持这个模态）不写「当日失败」：模型没坏，只是这条请求它吃不下。判据同时看机器码（`CONTEXT_WINDOW_EXCEEDED`、`INVALID_ARGS`，以及上游透传的 `INVALID_REQUEST` 等）与上游文案（`prompt is too long`、「超过模型上限」、「内容太长了，请精简输入或开启新对话」等），命中即跳过换号、直接换模型，并把该模型记进「本轮已被拒」名单，避免下一轮又选回它。
6. **本机链路故障**（压缩旁路没起来、连接被拒、socket 断了）同样不写「当日失败」。这类报文常写着「所有账号均不可用」，字面上像「模型挂了」，但坏的是**本机到账号池之间的那一段路**，账号池是好的——把它当成模型故障，会把一个完全健康的模型停用到下一个日界。判据看机器码（`NETWORK`、`TRANSPORT`、`ECONNREFUSED`…）与文案（`bili router: no instance answered`、`connect ECONNREFUSED 127.0.0.1:…`、「连接被拒绝/被重置」…）；上游额度耗尽（余额、积分、quota）**不算**这一类，仍是真失败。处置是换模型续跑 + 一段 60 秒短冷却，链路恢复后自动回到候选。
7. 否则把该模型标记为「当日失败」，然后按绑定决定目标：
   - `route`：取组内下一个可用模型；
   - `failover`：同样取组内下一个可用模型作为兜底；
   - 未绑定分组：在该模型所属的**每一个**启用分组里找替代者，先找优先级不差于它的，找不到就放宽到整组（宁可降级也不原地不动）；
   - 真的一个都找不到时不切换，只记录。
8. 切换成功即让同一轮继续；续跑消息等 agent 回到 idle 后投递，若 30 秒还没等到那条边沿则补投一次（投递失败时条目留在队列里等下一个窗口再试，卸载时丢弃会记 `continuation/dropped`）。失败状态在日界线（默认北京时间 08:00）过后清除，该会话成功完成一轮时也会立即清除。

## 识别 key：provider + model

一切记账都以「**provider + model**」组成的复合身份为准。两段各有各的归一化规则，缺一不可：

- **provider 段保留插件前缀**（`ofm-` / `ca-` / `cw-` / `ct-` / `cq-` / `caa-`）。同一个裸名会被两个插件各注册一条真实路由：`deepseek-v4.1-flash` 既可能是 `ofm-trae`（Our Free Model 的 TRAE 账号池），也可能是 `ct-trae`（dsh-connect-trae 自己那套账号），还可能是 `ct-trae-cn` / `ct-trae-global`（国内版与国际版双供应商）。它们**模型是同一个，账号池、额度、限流状态全不一样**——任一侧失败绝不能牵连另一侧。
- **model 段做书写归一化**：转小写并去掉所有非字母数字字符。于是 `DeepSeek-V4.1-Flash`、`deepseek-v4.1-flash`、`deepseek-v4-1-flash` 认得出是同一个模型。TRAE 上游用大写驼峰、工作台里写小写、CodeArts 与 loomy 又多一个 `-1017` 后缀，不归一化就会把同一个模型记成好几条互不相认的失败记录：一条挡住模型，另一条界面上还显示「正常」，用户的「恢复」按钮又只清得掉其中一条。

归一化**只抹平书写差异，不抹平模型差异**：`deepseek-v4.1-flash` 与 `deepseek-v4.1-flash-1017` 归一化后仍然不同（后者是带日期的快照版本），`sn-deepseek-v4-1-flash-1017`（raccoon）也不等于 `deepseek-v4.1-flash-1017`（loomy）。

这套规则集中在 `route-key.mjs`（纯函数，可离线自检），宿主半与浏览器半各用一份——**两边必须一致**，否则 Host 认为「同一个模型」的两条记录在界面上会显示成两个模型。`failed.json` 里升级前落盘的旧格式 key 在启动时会被就地迁移成新格式（只改 key，不合并记录：两条旧记录本来就是两次失败，合并会让「失败 N 次」这个数字失真）。

`/groups/model-disabled`（禁用/启用）也按归一化后的模型名匹配：界面传的可能是上游写法，分组条目里写的是工作台写法，逐字比会让「启用/禁用」按钮点了没反应——接口回 404「该模型不在任何分组里」，而界面看着像点了没用。

### 禁用只作用**一条**路由，不连带同名的那几条

这是「ofm-TRAE 的 DeepSeek-V4.1-Flash 被禁用」这类现象的直接成因。

分组里同一个模型名可能挂在**好几条路由**上：`deepseek-v4.1-flash` 同时可能是 `ofm-trae`（Our Free Model 的 TRAE 账号池）与 `ct-trae`（dsh-connect-trae 自己那套账号）；`MiniMax-M3.1-Flash` 同时可能是 `caa-minimax` 与 `ofm-minimax`。它们连着**不同的账号池、不同的额度、不同的限流状态**——一次点击把几条一起钳住，等于用一条路由的故障拖死另外几条。

所以禁用接口按**严格路由身份**匹配（前缀必须相同，或两侧都无前缀），并分三种情形：

| 情形 | 行为 |
| --- | --- |
| 有严格命中 | 只改这些条目（分组里同路由登记两次也算，都改），回 200 并在 `targets` 里回报实际改了哪几条 |
| 没有严格命中，但裸名只兜住**一条**路由 | 当唯一解改它（老配置写的是裸 `trae`、界面此刻传 `ofm-trae`，两者必须能对上，否则点「禁用」会白拿一个 409） |
| 裸名兜住**两条以上** | **拒绝猜测**，回 409 并列出候选（`candidates` 给出每条的真实路由身份），由界面把话说清楚 |

409 的文案与候选会在分组页签上直接显示：「『trae』不指向具体路由，命中了 2 条同名路由；请带插件前缀指定其中一条（这几条路由连着不同的账号池，不能按同一个名字一起改）」。

判定逻辑在 `route-key.mjs` 的 `resolveGroupEntryMatch`（纯函数，可单独自检），与失败记账的严格身份口径一致。

## 当日失败的自愈

「当日失败」是**运行时结论**：某一轮这个模型真的失败了，先把它挡在路由之外，免得同一轮里反复选中它、反复烧上游。

但它有个死结：模型一旦被记成失败，就不再参与路由（`routable()` 里 `isFailed` 为真即不可路由），于是它**再也没有机会成功一轮**——而「成功一轮」恰恰是清除失败记录的正常途径。结果是：一条失败记录要一直挂到**下一个日界**才消失。上游早就恢复了、账号池早就解冻了、额度早就回来了，模型却一直被挡住——用户看到的正是「模型明明能用，却一直失败」。这不是日界设计的问题，是**没有自愈回路**的问题。

所以插件自带一条自愈巡检：每隔约一分钟挑一个「今日失败」的模型，发一次**最小探测请求**（复用测速那套 `probeModel`，走真实的 `llm.stream` 链路），探测成功就清掉它的失败记录，模型立刻回到候选。

**这条巡检默认关闭**，设置页有「失败模型自动自愈」开关（`settings.json` 的 `failedSelfHeal`；`null` = 跟随 config 的 `ofmFailedSelfHeal`，出厂 `false`）。理由：探测要打上游（额度、账号池冷却、限流都可能被它搅动），而且插件会**自己推翻「当日失败」这个结论**——失败记录怎么清，该由用户说了算。开关关着时后台**只做过期记录清扫、不发任何探测**；改完立刻生效，不必重启宿主。手动「立即探测并放行」不受开关影响，那是用户显式点出来的。

几条纪律：

- **只清失败记录，不动用户禁用。** `disabled` 是用户的决定，自愈无权推翻。
- **不写新的失败记录。** 探测失败不加重它——否则巡检会把自己造成的失败再记一遍，越探越坏。
- **一次只探一个**，探测之间至少间隔 2 分钟：探测要打上游，并发探太多等于自己制造压力。
- **不碰被禁用的模型**：用户不想用它，探它没有意义（还会白打上游）。

自愈是**兜底**，不是唯一途径：会话成功一轮仍会立即清（那条路径更即时）。「失败模型」页签里还有「立即探测并放行」按钮，等不及时可以直接探一次；`POST /api/model-failover/failed/self-heal` 也可直接调（带 `provider`/`model` 只探这一个，不带就探一轮）。`/status` 的 `selfHeal` 字段给出巡检现场（是否开启、还有几个待探、上次探了谁），`selfHeal.enabled` 是**生效值**（开关关着时为 `false`，即使定时器还在跑清扫）。

另有一条**不发任何请求**的自愈路径：`inflightSuccessSelfHeal`（**出厂开**，设置页「在跑请求正常收尾即自愈」可关）。模型被记成当日失败后，同一条路由上**正在跑的**请求只要正常跑完（别的会话的在飞请求、摘要/标题等辅助调用、局域网转发那条腿、测速），就立刻放行它的当日失败——它只认「已经在跑的那条流正常收尾」，不主动探测；只清当日失败这一张表，临时失败与并发冷却不动（它们本来就到点自恢复）。它与探测巡检互不依赖，可以只开一个。

## 并发与临时切换

每个模型可以单独设并发上限，作用于**所有**路由分组：同一个模型挂在多个分组、多个会话绑不同分组时连的是同一批上游账号，上限必须统一，所以它记在按模型索引的表里（`model-concurrency.json`），不在分组成员上。这张表的键是「**渠道裸 id + 模型**」，与闸门、失败表、采样桶同一口径：分组条目写 `trae`、注册表里是 `ofm-trae` 时，两边数的是同一批槽位，上限才真的管得到。界面上的入口在模型弹窗的模型行右侧；路由分组的**页签**里每个模型行直接显示「进行中 N」并可就地设置同一个上限，该分组的「编辑」弹窗里同样能改。正整数即上限；留空跟随 `defaultConcurrency`；`0` 表示不限。`defaultConcurrency` 是**出厂值**（写在 `cordis.patch.yml`），实际生效值可以在**数据看板标题栏**改：改一次就对所有没单独设上限的模型生效，覆盖值存进 `settings.json`（`defaultConcurrency: null` 表示没覆盖、跟随 config），重启后仍在。界面上「跟随配置 / 已设置」就是这两种状态。闸门挂在 `llm/stream` 上，占位按**会话**记：会话本轮第一笔请求进入时占一个槽位，本轮内后续请求（包括中途的压缩等辅助调用）搭同一个槽位、不重复计数也不被自己判满，直到该会话回到 `idle` 或会话被销毁才释放。因此两条流之间去跑工具的那段间隙里，这一格仍归它——别的会话此时挤进来会被当场判满并换模型，而不是趁隙占走、等它回来再把它自己赶走。不带 `sessionId` 的请求（测速探针、系统级调用）仍按单条流占位、流出即释放。占槽位同时也是**计数**：没配上限（`0`）的模型不会被判满，但从进入的那一刻就记进「进行中」——所以看板上它的并发数也是真实值，只是主值写成 `N（不限）` 而不是 `N/上限`。上限与计数是两件事，`0` 只意味着不限，不意味着不数。

并发上限这四处入口（模型页签的模型行、路由分组页签的模型行、分组编辑弹窗、看板「并发」列）都是**本地草稿 + 失焦或回车才提交**：敲键过程中不写配置，数字框清空重打时经过的那个空值也不会被当成「清除覆盖」——这正是「改一下配置跳一下」的成因，以前每敲一个键就 POST 一次。输入框收的是纯数字（`inputMode: 'numeric'`），`2.5` 这类值会就地报错、不提交，不再被静默取整成 2。

写盘与读盘用**同一把键**：Host 写入时按「解析后的路由 id + 归一化模型名」存（`pruneModelConcurrencyHistory`），所以同一个模型不会因为写法不同（`deepseek-v4.1-flash` 与 `deepseekv41flash`）裂成两条上限——写入时会顺手清掉同一路由的历史写法，清除时连裸名别名一起清（不连坐的话，「跟随默认」会被别名当场读回，看起来像清除无效）。界面也不自己拼键查 `modelConcurrency.json`：`/status` 的模型条目与 `/metrics` 的每一行都带 `concurrencyExplicit`（Host 按写入口同一把钥匙算出的显式上限，`null` = 没配），四个入口的输入框显示的都是它——模型页签没有现成的分组条目，会先按「分组里哪一条说的是这个模型」找到现场（严格身份优先，只有一边是裸名时才认同一个裸渠道名），再走与看板完全相同的那把尺子。所以「输入 5、回显又变回 20」不会再出现；旧 Host（没有这个字段）的兜底扫表还会与条目上的生效上限对账，扫得到却不生效的旧写法一律不画进输入框——那个数字填上去只会让人以为改成功了。

占不到槽位的处理是**换模型，不是排队**：闸门当场不调用下游适配器，直接以 `CAPACITY_TIMEOUT` 收尾；宿主把这个失败交给本插件，本插件按分组路由切到组内空闲的模型（`pickCandidate` 本来就跳过已满的模型，所以满员的那个不会被选中，也就没有「等它空出来」这一步）。只有**整组都满、无处可换**时才真的等：那时等的是那个目标模型的槽位，上限由 `concurrencyQueueTimeoutMs` 控制（`0` = 无限等），等到就切过去，超时才记为 `all-capacity` 放弃。**并发类失败不写「当日失败」**——它只说明此刻太挤，模型本身没坏，停一整天不合理。取而代之的是一次短冷却（`capacityCooldownMs`，默认 30 秒）：冷却期间 `pickCandidate` 跳过它，到期自动回到候选队列。

被换走的会话记在 `capacitySwitches` 里。当原模型重新空闲、且距离换走已超过 `capacitySwitchRevertMs`（默认 30 秒），下一轮会自动切回原模型。这个保护期避免两个模型在边界处来回跳。

codearts 的那句 429 单独处理：如果账号池里的账号全是 `capped`（并发占满、账号本身没坏），重启账号池只会打断正在跑的请求，所以按并发类失败临时换模型，不动账号池。只有池里确实全被禁用或冷却时才重启。

「数据看板」页签（模型弹窗里，打开时每 3 秒刷新）显示每个模型的首字延迟、输出速度、token 用量、成功率、并发现场与状态，列头可点击排序（升序 → 降序 → 默认序，无数据的行恒排末位）。状态列只画最严重的那一个状态（当日失败 > 已禁用 > 并发冷却 > 正常），列宽固定——否则带错误码的行会把自己的列撑宽、把模型名挤窄，整张表看着就像错位了。状态列的副行常驻显示**错误码**（过长时截断），**鼠标放上去看完整报错文案**：当日失败的行取失败记录里的原因（那是「所有重试耗尽后」的最终结论），没有失败记录时取最近一次采样失败的信息。错误码与文案必须成对——只有码看不出上游到底说了什么，只有文案又没法归类；两者都没有就不显示，不拿空壳糊弄。文案只收真正的文本：上游把非 Error 的抛出值归一化后，message 可能就是字符串 `"[object Object]"`，那不是给人看的话，这时只留错误码。「恢复」按钮紧跟在状态标签后面（与「当日失败」同一行），错误码独占副行——两者挤在一行会把错误码压成省略号。模型名下方的副行除了所属分组，还挂着这一行自己的动作（单个模型测速、从路由移除）。「并发」列的主值位置是输入框，改上限不用再切到「模型」页签。表格上方有一行「指标说明」开关，**默认收起**——列名已经说明每条是什么列，真要抠口径（成功率的分母、首字与速率怎么算、P50/P90、并发怎么计）时展开，免得说明常驻把表格挤矮。

速度列：主行是区间内输出速度中位数（P50，回答「这个模型平时多快」，用来挑模型），副行是**当前这批活跃请求在同一个区间里合起来**的速度（回答「这条链路此刻被占了多少」）：区间起点取这批请求里最早吐首字的那一刻，区间内的总输出字符 ÷ 4 ÷ 区间秒数就是这个合计速度——几个请求一起跑时它自然大于单个请求，也随请求结束自然回落。它不等于「各请求自己的速率相加」：那样刚起步的请求会被算成一个虚高的瞬时值，长跑请求又会把它的历史平均摊进来，加起来既不是此刻的吞吐，也不随并发口径可比。实时值拿不到真实 token，按输出字符估，所以只在有请求产出时显示；流一结束副行就消失，改由下一次采样进入 P50。没有请求在产出时副行留空，不写 0。

成功率列：主行是区间内成功调用 / 区间内全部采样，副行写「成功数/采样数」。样本少于 5 条时只显示数值、不标黄，避免 2 条错 1 条就把整行染红；失败多到 90% 以下才转成警示色。

token 列：主行是**所选区间内的总用量**（输入 + 输出 + 缓存命中 + 缓存写入），**跟着日期筛选走**——筛到某一天，这个数就只算那一天。副行是这段时间的**缓存命中率** =（缓存命中 + 缓存写入）÷（输入 + 缓存命中 + 缓存写入）：命中率是这条链路省不省钱的关键信号，而四个拆分数挤进一格会被列宽截掉，所以它们放在**副行的悬停提示**里（区间内输入 / 缓存命中 / 缓存写入 / 输出），鼠标放上去一步可得；副行本身是个按钮，**点一下就把四个拆分展开在格子里**（手机上没有悬停，明细不能只剩悬停才看得到），再点一下收起。副行只显示百分比数字（`90.0%`），不写「缓存命中率」四个字——格子里就一个数，文字标签是噪音，含义由悬停提示和展开的明细给出。大字的悬停提示留给**历史总量**（不随筛选变化）和「有 token 数据的样本 / 总样本」。缓存命中的 token 是**输入**的一部分——DSH 的 `TokenUsage` 把它们拆成 `cacheReadTokens` / `cacheWriteTokens` 单独报（billed input = 三者之和，见 `packages/llm/llm/src/types.ts`），只看 `inputTokens` 会把命中缓存的那部分整段丢掉。四个数都只累加适配器报了 `usage` 的调用，所以悬停提示标明样本覆盖范围——没有 usage 的 provider 会一直显示 `—`，而不是 0（0 会被读成「确实没用量」，与「没记」是两件事）；区间内一条 usage 都没报时副行整格不画，不写 0%。

token 列的排序键跟大字是同一个数（区间内总量），不按历史总量排：否则点表头排出来的序和肉眼看到的数不一致。

顶部有日期筛选：两个 `YYYY-MM-DD` 输入框 +「今天」「近 7 天」「本月」「全部」快捷项，按北京时间整天、两端包含。**默认区间是今天**：打开看板要回答的是「这会儿跑得怎么样」，累计几个月的数据会把当天的状况摊平（尤其是 token 与成功率）。想看全部点「全部」，清掉筛选即回到不限区间。「已筛选」的灰字只在离开默认视角时出现，默认状态下不提示。筛选在宿主侧做：成功率、分位数、token 合计都要按所选区间算，不能先在界面里取一段缓冲再汇总。

操作条右侧常驻一个**区间总 token** 块（就在「实时总并发」左边）：把当前筛选区间内**所有模型**的 token 用量加总，口径与每行 token 大字完全一致（输入 + 输出 + 缓存命中 + 缓存写入），所以「表里每行的大字加起来」就等于这个数；鼠标悬停可看区间内输入 / 缓存命中 / 缓存写入 / 输出的拆分，以及有几个模型报了用量。它跟着日期筛选走——换一天、切到近 7 天、本月或「全部」，这个数立即重算。一个报了 `usage` 的样本都没有时整块不显示，不显示成 0（0 会被读成「这个区间确实没用」，而实际是没记）。一行按「渠道 + 模型」去重，同一份样本只出一行，所以加总不会把同一批调用算两次。紧挨着它右边、「一键测速」按钮左边常驻一个**实时总并发**块：它是采样时刻所有路由行正在进行的请求数（`inflight`）之和，与日期筛选无关、跟着在跑请求实时涨落，所以一条 `usage` 都没报时它仍会显示。

采样**不设条数上限**：每个模型保留启动以来的全部调用样本。条数上限会把「所选区间」偷换成「最近 N 条」——筛选早一点的日期、或模型一天里跑上万次，成功率和 token 合计就只是最后一段的和。单条样本只有几十字节，按条数砍掉的是用户要看的历史。

样本会落盘到 `dataDir/metrics.jsonl`（追加式日志，一行一条；写盘由单独的 worker 线程持有，主线程只投递一行增量），所以看板数据跨重启保留。老样本缺 token 字段时按「无数据」处理，不补 0。

改造前的写法是「每次落盘把全量样本 `JSON.stringify` 后整份覆写」，样本又不设上限——文件长到 65 MB 后每 1.5 秒就有一次几百毫秒的主线程停顿（`Ineffective mark-compacts` 的那类抖动，也是「发消息偶尔卡一下」里属于插件的那部分）。现在：条目只追加、旧 `metrics.json` 首次启动时由 worker 原样搬成首行快照（65 MB 实测约 1 秒，全程不占主线程），之后每条样本一次几十字节的写入。

线程分工一句话：**插件只有一个 worker（采样落盘）**。路由判定、并发闸门、SSE 帧处理、HTTP 接口全在宿主主线程上——它们是每个请求的关键路径，搬进线程只会多一层 IPC 延迟；而 `UV_THREADPOOL_SIZE` 只加速 libuv 的文件 / 加密 / 压缩等原生异步，不会让 JS 并行。

想清空看板历史：删 `metrics.jsonl` 即可（`metrics.migrated` 标记还在，旧 `metrics.json` 不会被搬回来）；连标记一起删则下次启动重新从旧文件迁移。


### 一行 = 一条路由 + 一个模型

看板的一行是「一条**路由** + 一个模型」，不是「某个分组里的一条」，也不是「一个渠道 + 一个模型」。两条边界都要守住：

- **同一路由挂在两个分组**（「免费」与「DeepSeek V4.1分组」）→ 只出**一行**，副行列出它所属的全部分组（多于两个收敛成「A、B +N」，完整名单在悬停提示里）。闸门、失败表、采样桶按的都是同一个身份，分成两行会让同一批样本被算两次，看起来像两个模型各跑了一半。
- **同名但不同插件的两条路由**（`caa-minimax` 属 dsh-providers-hub 的 MinimaxAuth 池、`ofm-minimax` 属 dsh-our-free-model 的 channel-pack 池）→ **各出一行**。它们是两批账号、两套额度、两条链路，合并记账会让任一条 402 把两条一起判成当日失败，看板也只剩一行——看不出到底哪条坏了。

所以记账键（失败键、并发表键、采样桶键、看板行键）是「**路由身份 + 模型**」，路由身份由 `canonicalProvider()` 给出：带前缀的原样保留，裸 id 由 `resolveRouteId()` 解析成它此刻实际指向的那条路由（`qoder` → `ofm-qoder`）。六个后果值得记住：

- 读表走 `routeKeyOf()`，裸名与带前缀两种写法互为兜底：条目写裸 `trae`、注册表里是 `ofm-trae` 时先按解析出的路由身份查（`ofm-trae/…`），条目写 `ofm-trae`、历史桶却停在裸名（旧版记账一律剥前缀）时反过来认领 `trae/…`。两个方向都要通，否则升级后老模型会在看板上集体变成「一次都没跑过」——`metrics.json` 里明明躺着几万条样本。
- 写永远用带前缀的身份。`isFailed()` 对**裸名条目**放宽：它认所有同名路由的失败记录——裸名指哪条路由要解析后才知道，只认裸名键会让 `ofm-qoder` 失败后 `isFailed('qoder')` 仍为 false，路由立刻又选中它、再次失败，形成死循环。
- **这条放宽只对裸名方向开**：带前缀的查询永不回落到裸名桶，恢复（`resetFailed`）、清表（`clearKeysOf`）同理，只放行自己那条。`caa-minimax` 402 之后 `ofm-minimax` 必须照常参与路由——这正是用户报的「一个失败两个一起失败」。浏览器半（`client.js` 的 `failedIndexOf()`）各有一份同样的判定：模型选择器里的「当日失败」角标与点击守卫、看板行的报错文案，带前缀查询都不许落到同名路由上，只有裸名条目才回落到裸名索引。
- `markFailed()` 落库时 `provider` 存的就是 `canonicalProvider(provider)`（与 `key` 同源），不再是调用方随便传进来的原样 id：`/status` 回传的 `provider` 与 `key` 必须能对上，否则界面按 provider 比对时又会串行。
- 并发上限按路由身份生效：给 `caa-minimax/MiniMax-M3.1-Flash` 设 8 只影响这一条，`ofm-minimax` 那条各有一份。但**用户手写的裸名键是同名所有路由的共同别名**：旧版一律按裸名记（`minimax/MiniMax-M3.1-Flash: 15`），那条配置在升级后要两条路由都读到——用户配的是「这个模型」，不该因为解析顺序只落到其中一条、让另一条静默回默认值。记账表没有这个口子：那里的裸名桶是历史遗留、来源不纯，只归一条路由。
- 历史 `metrics.json` 里的桶**不跨路由合并**：早期用注册表 id 当键、后来一度用裸名，两种桶现在都原样保留，各由自己的条目读到。裸名桶是历史遗留、来源不纯，只归「裸名此刻解析到的那条路由」（`ownsBareBucket()`），不会被两条路由各算一遍；同名不同插件的另一条从自己的新样本开始计数。

### 测速也计入首字与速度统计

「一键测速」和每行的单模型「测速」发的都是真实的 `llm.stream` 最小请求，所以这次往返会作为**一条普通采样**进历史列——首字、速度、token、成败都算；行内副行同时给出本次实测值（实际命中的路由 `route`、整次耗时 `elapsedMs`）并注明「已计入统计」。成功率列的悬停提示会写明区间内有多少条样本是测速打出来的（`probeSamples`）：「这个模型平时多快」和「我刚测了一下」是两件事，混着看会误读。

测速不受并发闸门拦截：一个正被会话打满的模型，恰恰是用户最想确认的那一个，所以闸门对测速请求**超出上限也放行**（照常计数、照常记样本），不会当场判 `CAPACITY_TIMEOUT`。这只对测速生效；真实会话调用仍然是「满了就换模型」。

测速结果一出来界面就立刻回刷历史列（任务从 `running` 变 `false` 的那次响应直接触发刷新），不必等下一个 3 秒轮询周期；点测速时若已有任务在跑（HTTP 409），界面接上那次任务的快照继续显示进度，而不是把面板清成「启动失败」。

## 请求被拒也算失败，也要换模型

有一类失败既不是网络问题、也不是账号或额度问题：上游按参数拒绝了这条请求。最典型的是**输入超过模型上下文上限**（`prompt is too long`、`本次输入加上历史对话超过了模型上限`、`CONTEXT_WINDOW_EXCEEDED`），adapter 通常会把它归成 `400` / `code: client`。

这类失败的处置方向与其它失败相反：

- **换账号没用**——同一个模型换个凭据，上限还是那个上限；
- **原地重试也没用**——重发同一条请求只会得到同一个结果；
- **不能标记当日失败**——模型本身是好的，只是这一条请求太大，停用一整天是错的。

唯一有效的是**换一个上下文窗口更大的模型**。所以插件把这个失败单独识别出来（机器码 + 上游文案两条判据），跳过换账号分支，直接进分组路由，并且不写「当日失败」。

代价是「不写当日失败」意味着下一轮按优先级还会选中它。为此插件按会话维护一份「本轮已因请求被拒跳过」的名单，选下一个模型时把这些排除掉；切到新模型后清空。否则同一轮会反复选中那个超限模型，每次都白烧一次上游请求。

注意这类失败的**先后顺序由重试插件决定**：如果 `llm-error-retry` 给 `400` 配了规则，它会先把这条请求重试到预算耗尽（默认 5 次 × 5 秒 ≈ 25 秒），之后才轮到本插件路由。要减少这段等待，需要在重试插件的规则里放宽或去掉 `400`（弹窗的「错误重试」页签就是它的规则页）。本插件只负责在轮到它时把模型换对。

## 切换不会暂停目标

`goal-round-driver` 监听 `agent/error`，任何 agent 错误都会让它 `disarm` 当前活跃目标；而本插件换模型的代价正是「让本轮以错误收尾」（selection 在 pre-step 已冻结，只能下一轮生效）。两个机制叠加的结果就是：每次故障转移都会把进行中的目标顺手改成 disarmed，界面上显示成「已暂停的目标」。

插件在切换时记下该会话当时的活跃 goal ref（只记 `phase=active && activation=armed` 的），在投递续跑消息**之前**用 `goals.resume()` 把授权恢复回去。两条入口都必须抢在 `goal-round-driver` 前面读到这份现场：`agent/error` 是同步 `emit`，多个监听器跑在同一个调用栈里，所以该监听器 `prepend` 并让 `goalRevivalOf` 出现在第一个 `await` 之前——晚一步读到的只会是已经 disarmed 的目标。恢复用记下的 `revision` 做 CAS：期间被用户 edit / resume / complete 过就放弃，用户主动 pause 的目标也绝不复活——只有被这次切换误伤的目标会被救回。goal 插件未安装或恢复失败时只记日志，不影响续跑本身。

## 局域网转发（OpenAI 兼容）

「局域网」页签把**路由分组**以 OpenAI 兼容接口开放给同一局域网里的其它程序：客户端只填一个 `baseURL` 和 `model`，失败切换仍由本插件在服务端完成。

```bash
# 令牌在插件面板的「局域网」页签里复制（GET /api/model-failover/lan-gateway/token 也能取）
export MFO_TOKEN='把令牌粘到这里'
curl -H "Authorization: Bearer $MFO_TOKEN" http://192.168.0.100:47021/v1/models
curl http://192.168.0.100:47021/v1/chat/completions \
  -H "Authorization: Bearer $MFO_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"model":"默认分组","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

- **`model` 字段就是路由名**：每组可以在页签里填一个别名，留空即用分组名；分组 id 同样能解析，所以改别名不会让老调用立刻失效。名字撞车（两个分组同名）会在保存时就以 409 拒绝——否则其中一条永远打不到。
- **两层开关**：顶部总开关决定是否监听；每组单独开关决定它是否对外开放。关掉的分组立刻从 `/v1/models` 消失，调用返回 404 `route_not_found`。出厂两者都是关的，「把本机模型能力暴露到网卡上」必须是用户显式打开的动作。
- **并发、采样、失败记账都走同一份账**：网关内部调用的就是宿主 `llm.stream`，于是它和界面会话共用同一套并发闸门（看板上的「进行中」含局域网请求）、同一份速度/首字采样、同一张当日失败表。局域网请求打满上限时，界面会话看到的也是同一个 `N/上限`。
- **失败静默切换**：组内候选按优先级依次试，客户端只看到一份完整回答。已经吐出过内容之后才失败的**不重来**（重来会把内容重复一遍），SSE 客户端收到一个 `data: {"error":{...}}` 事件后收尾；非流式请求同理返回 5xx。组内候选一个都挑不出来时返回 503 `no_candidate`；挑出来但全试失败时返回 502 `upstream_error`，其中 `error.code` 是最后一个候选的失败码（如 `QUOTA_EXCEEDED`）。
- **按 OpenAI 的形状收尾**：流式响应（成功、出错都一样）以 `data: [DONE]` 结束，官方 SDK 据此走完「正常结束」分支，而不是等连接关闭。流式 `tool_calls` 的 `index` 是 0..n-1 的位置（上游的块序号会跳号，照抄会让客户端拼出空洞），`id` 与函数名只在首片下发一次，参数增量按 `index` 拼回。模型先吐的推理内容放在 `delta.reasoning_content`。
- **system 提示对 qoder 系改用用户轮**：同一条 `system` 文本，多数渠道挂成 messages 的首条 system 消息；`qoder` / `qodercn` 这两家挂成首条 user 消息。原因是它们的适配器只把 system 转成上游 payload 顶层的 `systemText`，而那个字段实测不被上游读取——同样的文字放进一条独立的对话轮才会生效（用一句「每答必以某前缀开头」的约束逐渠道实测：这两家 0/4 遵守，其余六家 4/4 遵守）。形态按**候选**决定，所以一次请求先试到 qoder 系、失败后再换别家时，两边各自拿到自己认的那种。名单由 config 的 `lanSystemAsUserProviders` 配置，默认 `["qoder", "qodercn"]`（写裸 id）。
- **必须带访问令牌**：每个请求都要 `Authorization: Bearer <令牌>`（也认 `x-api-key: <令牌>` 与 `?api_key=<令牌>`），没带或不对一律 401。令牌首次开启时自动生成 32 字节随机数，存在 `$DSH_HOME/model-failover-manager/lan-token.txt`（权限 0600），在页签里可显示、复制、重置；重置后旧令牌当场失效、在跑的网关热替换同一套接字，已配好的客户端要换成新令牌。`/healthz`（只回 `ok` 与 `build`）和 CORS 预检不需要令牌。
- **监听 0.0.0.0，但不开放跨站调用**：端口开在 `0.0.0.0` 上，同网段设备都能连；因此凭据是必需的。浏览器侧默认一个 CORS 头都不回，随便打开的一个网页既带不出令牌也读不到响应；确需网页调用时用 config 的 `lanCorsOrigin` 显式写明允许的来源。命令行与桌面客户端不受影响。
- **端口**：默认 47021（config 的 `lanGatewayPort`，界面里可改，存 `settings.json`）。同端口重启时新网关接管旧套接字，连接不会闪断。

支持的请求字段：`model`、`messages`（`system`/`developer` 会被拼成 system 提示）、`stream`、`tools`（旧的 `functions` 也认）、`temperature`、`max_tokens`/`max_completion_tokens`、`stop`。消息内容支持 `text`、`image_url`（只有 `data:` base64 会落成附件；`http(s)` 远程地址不代下，保留为文字占位）、`input_file`（降级为文字占位）以及 assistant 的 `reasoning` 块；`tool_calls` 与 `role:"tool"` 双向都能还原。响应里的 `usage.prompt_tokens` 按 OpenAI 口径把缓存命中与缓存写入一起计入（宿主 `TokenUsage` 的 `inputTokens` 不含这两项）。

### Responses 接口（`POST /v1/responses`）

新版 OpenAI 客户端（以及只实现 Responses 的 SDK/Agent 框架）不再走 chat.completions。网关把同一批路由分组也按 Responses 的形状开放，`model` 仍填路由名：

```bash
curl http://192.168.0.100:47021/v1/responses \
  -H 'content-type: application/json' \
  -d '{"model":"默认分组","input":"你好","stream":true}'
```

- **一份候选循环、两种方言**：responses 与 chat.completions 共用同一个处理函数，候选挑选、并发闸门、当日失败记账、已出字不再重来全部一致。同一个分组在两条接口上给出同样的可用性，排障时不会出现「换个接口就能用」的假线索。
- **请求字段**：`model`、`input`（字符串或 input item 数组）、`instructions`、`tools`（扁平 `{type:"function", name, parameters}`，也兼容 chat 的 `{type:"function", function:{...}}`）、`tool_choice`（`none` 时不传工具）、`temperature`、`max_output_tokens`、`stream`、`metadata`、`text.format`（`json_schema` 会降级成提示词约束）。
- **input item**：`message`（`user`/`assistant`/`system`/`developer`，内容块 `input_text`/`input_image`/`output_text`）、`function_call`、`function_call_output`（`call_id` 双向对齐）。`reasoning`/`item_reference` 这类「对上一轮的补充说明」直接跳过——宿主侧没有对应物，跳过等价。`previous_response_id` 明确返回 400：网关 `store` 恒为 `false`，不保存历史，请把完整对话放进 `input`。
- **非流式**：返回标准 Response 对象（`id` 前缀 `resp_`、`output` 数组按「推理 → 正文 → 工具调用」排序、`output_text` 便捷字段、`usage.input_tokens/output_tokens` 与 `*_details`）。超过 `max_output_tokens` 时 `status` 为 `incomplete`、`incomplete_details.reason` 为 `max_output_tokens`（与 chat 的 `finish_reason:"length"` 同源）。
- **流式**：SSE 事件序列与官方一致——`response.created` → `response.in_progress` → `response.output_item.added` → `response.content_part.added` / `response.output_text.delta` → `response.output_text.done` → `response.content_part.done` → `response.output_item.done` → `response.completed`，每帧带自增 `sequence_number`；推理内容走 `response.reasoning_text.delta`，工具入参走 `response.function_call_arguments.delta`/`.done`。**收尾不发 `data: [DONE]`**：Responses 协议以 `response.completed` 表示结束，官方 SDK 收到多余事件会当成未知类型。已出字后上游失败则补一个 `response.failed`（带 `error.code`），客户端据此进入错误分支而不是等超时。
- **静默切换仍然成立**：响应头与 `response.created` 都推到第一个内容增量才写，所以在出字之前失败的那次候选，客户端连一个事件都看不到。
- `GET /v1/responses/:id` 返回 404 `not_found`：本网关不存响应（`store:false`），按 id 取回没有数据可给。

## HTTP 接口

宿主半在 `/api/model-failover` 下提供（界面自身使用）：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/lan-gateway/token` | 局域网访问令牌：`{ok, token, authRequired, corsOrigin, tokenFile}`。单独一条路由而不是塞进 `/status`：`/status` 每 3 秒轮询一次，令牌不该在网络上反复出现 |
| POST | `/lan-gateway/token` | 重置令牌：立即生成新值并落盘，正在监听的网关按新值热替换同一套接字（旧令牌当场 401）。响应 `{ok, token, authRequired, corsOrigin, lanGateway}` |
| GET | `/status` | 分组、当日失败模型、会话绑定、默认分组、最近失败的判定日志、设置、日界线（生效的 `failResetHour` / `failResetMinute`，以及出厂值 `configFailResetHour` / `configFailResetMinute`）、账号换号现场（`ofmAccountHandoff` / `ofmHandoffExcludeProviders` / `ofmCreditSkip` / `ofmCreditProbeTimeoutMs` / `ofmCreditCacheMs` / `creditBalances`：每个渠道上次读到的账号积分，`accounts` 为 `null` 表示没读到）、压缩旁路现场（`compressionGuard`）、凭据镜像现场（`resignBridge`：开关、间隔、`lastSyncAt`、`mirroredRefs`、`skipReason`、`gate` 闸门现场），以及 codearts 自救现场（`codeartsSelfHeal`：loader 条目、账号槽位、`blockedBySignature`、`gate`、`gateHealCooldownMs`），以及局域网转发现场（`lanGateway`：`enabled`/`running`/`port`/`bindHost`/`baseUrl`/`addresses`/`startError`/`authRequired`/`tokenConfigured`/`corsOrigin`（令牌本身不在这里）、生效的 `systemAsUserProviders` 名单、各路由累计与最近 20 条请求 `stats.recent`）。每个分组的 `lanAlias` 与 `lanEnabled` 也在 `groups` 里；分组条目的时间闸门带 `gates`（多组，每组 `windows: [{from, to}]` / `weekdays` / `mode` / `enabled`：该组的多段时段、该组在哪些星期生效、命中后是放行（`allow`）还是拦下（`deny`）、启用开关） |
| POST | `/settings` | 保存界面设置（`dialogMode`、看板排序 `metricsSort`、默认并发 `defaultConcurrency`、日界线 `failResetAt`、账号换号 `ofmAccountHandoff`、凭据镜像 `resignBridgeEnabled` 与 `resignBridgeIntervalSeconds`）。`failResetAt` 取 `{hour: 0..23, minute: 0..59}`（改完立刻生效，`todayKey()` 按新值重算），`null` 表示清除覆盖、回落到 config 的 `failResetHour` / `failResetMinute`；时或分越界、非整数返回 400。`ofmAccountHandoff` 取布尔值（改完立刻生效），`null` 表示清除覆盖、回落到 config；其它类型返回 400。`dialogMode` 出厂为 `true`（新装即弹窗），只有显式传 `false` 才落成下拉；`defaultConcurrency` 取 0..999 的整数（`0` = 不限），`null` 或空串表示清除覆盖、回落到 config 里的出厂值；越界或非整数返回 400 |
| GET / POST / PUT | `/groups` | 读取 / 新建 / 更新分组。`PUT` 的 `models` 是**整体替换**：看板的「移除」用它把某个模型从所属分组的清单里摘掉，其余模型与优先级保持不变 |
| DELETE | `/groups/:id` | 删除分组并解绑其会话 |
| GET / POST | `/session-group` | 读取 / 设置会话绑定（`groupId` + `mode`） |
| GET / POST | `/default-group` | 读取 / 设置新会话默认分组 |
| POST | `/failed/mark` | 手动把某个模型标成当日失败（`code=MANUAL`） |
| POST | `/failed/reset` | 恢复一个模型的失败状态 |
| POST | `/failed/self-heal` | 立刻探测并放行：`{provider, model}` 只探这一个（探测通过即清掉它的当日失败记录并回 `{ok:true, recovered:true}`；探不通回 `{ok:false, recovered:false, errorCode, error}` 且**失败记录保持不变**）；不带 body 则探一轮（至多一个模型）。后台巡检是兜底（每分钟挑一个、两次探测间隔至少 2 分钟），这个接口让用户不必等 |
| POST | `/groups/model-disabled` | 禁用/启用某个模型参与路由（写 `disabled` 字段，覆盖所有含它的分组）。provider 与 model 都按归一化后的身份匹配：`ofm-trae` 与 `trae` 指同一条路由，`DeepSeek-V4.1-Flash` 与 `deepseek-v4.1-flash` 指同一个模型。**只作用一条路由**：同名多路由时裸名请求回 409 并列出候选（`candidates`），不连带改别的路由——见「禁用只作用一条路由」 |
| POST | `/model-concurrency` | 设置/清除某个模型的并发上限（`concurrency` 正整数即设置，`null`/`0`/`""` 清除覆盖回落到 `defaultConcurrency`）；按模型索引，作用于所有分组 |
| POST | `/lan-gateway` | 局域网转发的开关与端口：`{enabled?, port?, restart?}`。`port` 可传 `null`/空串清除界面覆盖、回落到 config 的 `lanGatewayPort`；非 1..65535 的整数返回 400。开关有变化时先停旧监听再按新值起，响应 `{ok, lanGateway}`（即 `/status.lanGateway` 的现场）。`restart: true` 只重启不改开关 |
| POST | `/resign-bridge/sync` | 立刻同步一轮 CodeArts 凭据镜像：成功回 200 `{ok:true, resignBridge}`；镜像没挂载时回 503 |
| POST | `/groups/reorder-priority` | 按看板当前排序重设某个分组的优先级：`{groupId, start, order: [{provider, model}]}`，按 `order` 的顺序从 `start` 起连续写回（`start` 缺省 1，需 1..999）。不在该分组里的名字被忽略，重复条目只认第一次 |
| GET | `/speedtest` | 测速的进度快照：`{running, startedAt, finishedAt, total, done, targets, results}`；`targets` 是本次覆盖的模型清单（界面用它标出「哪几行正在测」），`results` 每项含 `provider/model/route/ok/ttftMs/tps/inTokens/outTokens/elapsedMs/errorCode`（`route` 是这次实际命中的注册表 provider id，`probe: true` 标记它同时也是看板里的一条采样） |
| POST | `/speedtest` | 启动一次测速：`{models: [{provider, model}]}`（整组或**单个模型**都走这里）或 `{groupId}`（整组，跳过已禁用的模型；显式点名的清单不排除禁用模型，方便排查一个被禁用的模型到底通不通），可选 `timeoutMs`（5s..120s，默认 45s）与 `parallel`（1..6，默认 2）。立即返回任务快照，任务在后台跑；已有任务在跑时返回 409 |
| GET | `/free-channels` | 免费渠道推荐现场：`{managerAvailable, channels:[{id, pkg, spec, installed, version, providers}], degradedChannels}`。`degradedChannels` 是「装了却一条在线 provider 都没有」的渠道 id（门面失效或插件 pending 的典型哑故障，同一渠道只告警一次）——没有这一项时那种状态在界面上看起来完全正常。`installed` 读 `pluginManager.listBundles()`（`null` = 取不到插件管理服务，界面显示「状态未检测」），`providers` 是此刻 `llm` 注册表里匹配该渠道的 provider id；被前面已安装的渠道认领走的 id 不重复列出（Trae / Qoder 与 Our Free Model 撞号时按安装状态归属） |
| POST | `/free-channels/install` | 一键安装某个推荐渠道：`{id}`，转调 `pluginManager.installBundle(spec)`。成功回 200 `{ok:true, message}`；需要批准构建脚本、未知 id、没有插件管理服务都回 409 `{ok:false, message, pendingBuilds?}`——待批准项原样抛回，不代批 |
| GET | `/session-info?sessionId=` | 单个会话解析后的有效分组、是否继承、当前模型覆盖 |
| POST | `/session-model` | 直接给某个会话定模型（子代理会话只能走这条路） |
| GET | `/debug/sessions` | 只读诊断：列出活会话的 header、覆盖、绑定与继承解析结果 |
| GET | `/debug/status-log?sessionId=&limit=` | 只读诊断：最近 200 条运行态事件（`agent/status`、转发给界面的 `api-session/status`、续跑排队与投递），带自增 `seq` 与毫秒时间戳 |
| GET | `/metrics?since=&until=` | 每个**渠道 + 模型**的首字延迟与输出速度（P50/P90）、等槽时间、样本数、并发现场与并发冷却剩余；数据看板页签用它。一行 = 一个渠道 + 模型（多分组去重），另带 `groups: [{id, name}]` 与 `groupNames: string[]`（它所属的全部分组）以及 `probeSamples`（区间内由测速打出的样本数）。`since`/`until` 为 `YYYY-MM-DD`（北京时间整天，两端包含），省略即统计全部保留的样本；非法值被忽略。每行另带 `lifetimeInTokens`/`lifetimeOutTokens`/`lifetimeCacheReadTokens`/`lifetimeCacheWriteTokens`/`lifetimeTokenSamples`——该模型的**全量历史**用量（含缓存命中），不随筛选变化；`lastErrorCode`/`lastErrorMessage` 是区间内最后一次失败的错误码与完整报错文案（看板上悬停显示的就是它）；`aggregateTps` 是该模型**活跃并发区间内的合计速度**：把此刻还在跑、且已经吐出过增量的请求放进同一区间（起点 = 它们中间最早吐首字的那一刻，终点 = 采样时刻），区间内的总输出字符 ÷ 4 ÷ 区间秒数（拿不到真实 token，按输出字符估，1 token ≈ 4 字符）；等首字的请求既不贡献字符也不拉长区间，没有请求在产出时为 `null`——它只描述当下，不参与区间统计 |

「错误重试」页签不经过这里的接口：它直接读写 `dsh-llm-error-retry` 自己的 `GET/POST /llm-error-retry/api/config`（同源，`iframe` 内嵌），本插件只负责探测与把页面放对位置。

### 数据看板

- **排序会被记住**：点表头（升序 → 降序 → 回到默认序）后写回 `settings.json`，刷新页面、换个浏览器、甚至重启宿主之后打开看板，仍是上次那一列与方向；认不出的旧值回落成默认序，不会让插件带病启动。
- **token 列的大字是所选区间内的用量**：主行显示该模型**区间内**的输入+输出+缓存命中+缓存写入合计，**跟着日期筛选走**；副行是这段时间的**缓存命中率**（=（缓存命中 + 缓存写入）÷（输入 + 缓存命中 + 缓存写入）），区间内的四个拆分数放在副行的悬停提示里，**点副行则把它们展开在格子里**（手机上没有悬停），悬停大字看历史总量（不随筛选变化）与「有多少条样本带 token」。表头排序用的是同一个区间内数值。副行只写百分比数字（不写「缓存命中率」字样）。token 列 100px、成功率列 42px（只放百分比与「成功/总数」）。
- **按当前排序重设优先级**：操作条上的「优先级设置」按钮打开一个弹窗，起始优先级与「按当前排序重设」动作都收在里面，不再占操作条的位置。目标分组仍由操作条左侧的下拉选（一键测速、恢复本组失败也用它），弹窗里只读显示当前分组。点「按当前排序重设」把**有采样**的模型从起始序号连续编号；**没有数据的模型被排除**、保持原优先级不变（弹窗里写明这次有几个模型参与）。校验不通过（起始序号不是 1..999、当前分组没有带采样的模型）时弹窗保持打开、错误回执就地显示；请求发出后弹窗关闭，最终结果回执留在看板上。
- **一键测速**：对目标分组里未禁用的模型各发一次最小请求（真实走 `llm.stream`，所以这一次测量也会作为一条普通采样进入历史列），任务在后台执行、界面每 1.5 秒轮询进度，结果按模型显示在名称下方并注明「已计入统计」；同一时刻只允许一个测速任务——并测会把首字延迟测成排队时间。点测速时若已有任务在跑（409），界面接上那次任务的快照继续显示进度。
- **单个模型单独测速**：每行模型名下方都有「测速」按钮，只测这一个模型，不牵连整组。它不受当前分组下拉的限制，**分组里已禁用的模型也能测**——单独点某一行的场景恰恰是排查「这个模型到底通不通」。要同时测整组还是用操作条上的「一键测速」。
- **恢复失败模型**：当日失败的行在状态列直接给「恢复」按钮（只清这一个模型的失败记录）；操作条上的「恢复本组失败 (N)」只清当前分组里的失败模型——不带模型名的 `/failed/reset` 会清掉全天全部失败，跨了分组就是越权。
- **并发上限在看板上直接改**：「并发」列的主值位置换成输入框（`type: 'text'` + `inputMode: 'numeric'`、40px 宽、最多 3 位，不再是 `type: 'number'`——数字框自带的上下箭头会吃掉两位数的一半宽度），与「模型」页签的模型行共用同一份提交逻辑：**敲键只写本地草稿，失焦或回车才 POST**（按模型持久化、对所有分组统一生效），正整数即写死，留空或 0 = 跟随 `defaultConcurrency`。没有单独设上限的模型跟的是数据看板标题栏那个「默认并发」（输入框就在标题栏上，改一次全表生效，存 `settings.json`）。这一格分两行：上行是输入框，下行是「进行中 / 生效上限」——有上限时是 `N/上限`，没配上限时是 `N（不限）`，两种写法都带**当前进行中**的实时值，不因为没设上限就把这一格留空；等槽时间与等槽位数（只有整组都满时才有人等）接在下行后面。并排一行放不下：76px 的列里输入框先占掉一半，剩下的读数只剩省略号。
- **从路由移除**：模型名下方的「移除」按钮把这个模型从**它所属的那个分组**里摘掉（看板一行可能同时属于多个分组，这一行只按首个分组动，想彻底离开路由要到每个分组里各移除一次），分组里其它模型与它们的优先级都不动。与「禁用」的区别：禁用留着条目、只是不参与路由；移除连条目一起删，想加回来得从「模型」页签重新 ＋。

### 临时失败：上游限流退避

上游限流（billion-context 的 429/424 闸门回绝，`bili_throttle_hold` / `bili_throttle_terminal`）**不写当日失败**，而是记一条**带到期时刻的临时失败**：该模型在到期前不参与路由挑选，到点自动回来，既不用等到日界也不用点恢复。

判据收六路，任一命中即算临时失败：宿主给的 `providerRetryAfterMs`（上游 `Retry-After` 解析出的毫秒数）、HTTP `429`/`424`、机器码里的限流字样（与 `isRateLimitLike` 同一套：状态码 429 或码含 `RATE`/`LIMIT`/`THROTTLE`）、bili 那两条固定文案（`bili is holding outbound sends until <ISO>` 与 `bili stops amplifying after N consecutive`）、渠道插件的账号池话术**「可用账号均在限流中 / 所有账号对该模型均受限」**，以及同一句话里带的**解禁时刻**（`将于 2026/12/1 16:31:27 解禁`，它同时决定到期时间）。

后两路是为渠道插件加的：它们在自己这边把账号池里的每个账号都判成了限流，抛出来的码却是 `QUOTA_EXCEEDED`、状态码也没有 429。话术有两种，带解禁时刻的和只说「都受限」的，两种都算临时失败（后者用普通限流的保守退避，见下的到期时刻一节）。`dsh-providers-hub` 抛的是带时刻的那种——

> MiniMax Code (中国版)：模型 MiniMax-M3.1-Flash 的可用账号均在限流中，最近一个将于 2026/12/1 16:31:27 解禁。可改用其它 provider / 模型，或等待解禁后再试（无需重新登录）。

`modelscope` 抛的是不带时刻的那种：`所有账号对该模型均受限（modelscope-c0b0393c(rate_limit)）`。两句说的是同一件事——「此刻整池都在限流里」——只是后者没给恢复时刻。

旧判据只看码与状态，把它们当「额度耗尽」写进当日失败，模型被停用到下一个日界——用户看到的就是「临时错误被当成永久失败」。现在这两条都按临时失败处理：带时刻的**直接用那个时刻当到期时间**（不套默认退避，按北京时间解释、不受机器时区影响），不带时刻的按时限内的保守退避。其他渠道返回同款话术时走的也是这一路。

**升级迁移**：判据改好只影响新的失败，已经落盘在 `failed.json` 里那几条仍会挡住模型一整天。所以插件启动时会把当天的当日失败逐条过一遍这个判据，命中的改写成临时失败并从 `failed.json` 删掉（记录里的裸名 provider 同时解析成真实路由 id，否则界面按带前缀的 id 查不到它）。迁移只动限流类，真额度耗尽（`余额不足` / `HTTP 402`）原样留在当日失败里；迁完写回文件，下次启动没有可迁的。

只看文案是不够的：适配器会把 bili 的响应压成自己的 `RATE_LIMIT`/429，`bili_throttle_*` 通常传不到插件这一层，于是「插件认作限流的失败」在旧判据下会漏到当日失败表里，把模型停用到下一个日界。反过来也一视同仁：别的上游（非 bili）的 429 同样走这条路。

到期时刻按 `providerRetryAfterMs` → 报文里的解禁时刻（`将于 2026/12/1 16:31:27 解禁`）→ bili 的 `until 2026-11-23T22:01:49.355Z` → 相对秒数（`~591s` / `every 30s`）的顺序选取；都没有时 bili 终态用探测周期 `30s`、其余限流用保守退避 `60s`。结果夹进 1 秒～1 小时的区间；**带解禁时刻的放宽到 24 小时**——账号池说「最近一个要到次日 00:00 才解禁」是实情，按 1 小时夹会每小时重试一次白烧上游。

同一类失败**不换账号重试**，直接换模型续跑：bili 的 hold 按「账号+主机」记（`holdKey`），同渠道换号拿到的还是同一条 hold，只会白等一轮并把另一个账号也记上一次失败；限流是「此刻打得太猛」，换号的处置方向本身就错。

**唯一的例外是「积分不足 / 余额不足」**：上游常把额度用尽包成 429 或 `QUOTA_EXCEEDED`，这两样恰好也是限流的最强判据，但两者的处置相反——限流换模型，额度用尽换账号。判据只要命中「积分不足 / 余额不足 / 额度已用尽 / `insufficient points|balance|credits` / `quota exhausted` / HTTP 402」就按额度用尽处理，压过限流判定；反过来，报文本身写着 `rate limit` / `too many requests` / 「限流中」时仍算限流，不会因为「额度」二字被抢走处置。

临时失败与当日失败在看板上分开显示（分组页签的模型块标「限流 Ns」、失败模型页签单列一块），因为「等几分钟」和「等明天」的处置完全不同。本轮成功会立刻清掉临时失败；`POST /failed/reset` 也会一起清（用户点了恢复，就不能还卡着）。`GET /status` 的 `temporaryFailures` 与各模型条目的 `temporaryFailure` / `temporaryUntil` 是它的读出口。

## 数据文件

默认放在 `$DSH_HOME/model-failover-manager/`：

| 文件 | 内容 |
| --- | --- |
| `groups.json` | 路由分组（模型、优先级、多组时间闸门：每组的多段时段、生效星期、模式、启用开关） |
| `session-bindings.json` | 会话 → 分组 + 模式的绑定 |
| `default-binding.json` | 新会话沿用的默认绑定 |
| `failed.json` | 按使用日（默认北京时间 8:00 为界）记录的失败模型（含错误码与原因） |
| `settings.json` | 界面设置：模型选择是否用弹窗（`dialogMode`）、看板排序、默认并发覆盖值、账号换号开关（`ofmAccountHandoff`）、凭据镜像开关与间隔覆盖值（`resignBridgeEnabled` / `resignBridgeIntervalSeconds`）、局域网转发开关与端口覆盖值（`lanEnabled` / `lanPort`；`null` = 跟随 config）。只记用户改过的值；没写过 `dialogMode` 时按出厂值（弹窗）运行 |
| `model-concurrency.json` | 按模型记录的并发上限（`路由身份/模型` → 上限），对所有分组生效。同名不同插件的两条路由各有一份；用户按裸名配过的值仍被当作别名读到 |
| `metrics.jsonl` | 看板采样日志：一行一条（首行是历史快照）。每条样本追加一行，由单独的写盘 worker 写入，不占主线程 |
| `metrics.migrated` | 迁移标记：存在即表示旧 `metrics.json` 已搬进日志，不会被重复搬运 |
| `metrics.json` | **旧格式**（整份 JSON、每次全量覆写）。迁移后不再写入，只作迁移源保留，确认不回退后可手动删除 |

重试规则不在这里：它属于 `dsh-llm-error-retry`，存在 `$DSH_HOME/llm-error-retry/`（`rules.json` 保存界面改过的规则，`status.json` 是等待与最近事件）。两个插件的目录互不读写。

凭据镜像也不在这里：它读 `$DSH_HOME/.codearts-accounts.json` 与 `$DSH_HOME/jet-hub/state.json`，写入目标在 `credentials` 服务（文件是 `$DSH_HOME/.credentials.yaml`），自己不落盘。

## 配置

`cordis.patch.yml` 中该行可选配置：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `dataDir` | `$DSH_HOME/model-failover-manager` | 上述数据文件的目录 |
| `failResetHour` | `8` | 「当日失败」的日界线小时（北京时间整点，0..23）；到点自动清除失败标记。**出厂值**：`settings.json` 的 `failResetAt` 为 `{hour, minute}` 时以它为准，`null` = 跟随这里。也可在 设置 → 模型故障转移 的「失败整体重置时刻」或弹窗「失败模型」页签里直接改，改完立刻生效 |
| `failResetMinute` | `0` | 日界线的分钟部分（0..59）。与 `failResetHour` 合起来是「每天北京时间几点几分重置全部失败」，例如 `failResetHour: 9` + `failResetMinute: 30` = 每天 9:30。缺省 0 与只用整点的旧行为完全一致 |
| `softFailTtlMs` | `0` | 「当日失败」的**软有效期**（毫秒，0..86400000 的整数）。**出厂 `0` = 无软有效期**：非额度耗尽的失败（含手动标记 `code=MANUAL`）一律挡到日界，与额度耗尽同一口径——已经记下、带着到期时刻的记录也按「一直挡住」算，不必改写 `failed.json`；失败记录只由日界线、手动「恢复」、会话成功一轮清掉。配正数（如 `1800000` = 30 分钟）则到期自动回到候选。额度耗尽类失败不受它影响（本来就挡到日界）。非法值回退出厂值并告警。生效值在 `/status` 的 `softFailTtlMs` 里回传 |
| `inflightSuccessSelfHeal` | `true` | 「**在跑的请求正常收尾就自愈**」模式：模型被记成当日失败后，同一条路由上正在跑的请求只要正常跑完（别的会话的在飞请求、摘要/标题等辅助调用、局域网转发那条腿、测速），就立刻放行它的当日失败。不发任何额外请求，只认已经在跑的那条流正常收尾（收到过 `finish` 且不是 `error`/`aborted`；被调用方提前掐断的不算）；只清当日失败，临时失败与并发冷却不动。与 `failedSelfHeal`（主动探测巡检）互不依赖。**出厂开**；`settings.json` 的 `inflightSuccessSelfHeal` 为 `null` 表示跟随这里，改过就以存下的值为准（设置 → 模型故障转移里的「在跑请求正常收尾即自愈」开关，改完立刻生效）。生效值与出厂值在 `/status` 的 `inflightSuccessSelfHeal` / `configInflightSuccessSelfHeal` 里回传 |
| `ofmAccountHandoff` | `false` | 账号换号总开关（**出厂值**；界面上的实际状态存 `settings.json` 的 `ofmAccountHandoff`，`null` = 跟随这里）。关着时失败一律走分组路由换模型，完全不碰渠道的账号池；打开即恢复「先换账号再换模型」，并连带启用下面的积分感知。见「与 Our Free Model 的配合」 |
| `ofmHandoffExcludeProviders` | `["codearts"]` | 不走 Our Free Model 换号的 provider；这些 provider 失败后直接进分组路由。写成 `[]` 表示不排除任何 provider |
| `ofmSwitchOnTurnEnd` | `true` | 会话**没跑完就被收尾**时是否也换模型（出厂值；界面上的实际状态存 `settings.json`，`null` = 跟随这里）。覆盖三类：病态重复（`REASONING_LOOP`）、输出打到 token 上限（`turn/end` 的 `max-tokens`）、非用户主动的中断（取消原因是 `hook` 等，而 `user` / `parent` / `disposed` 不算）。关掉后这些收尾一律留在原模型 |
| `ofmDegenerateCooldownMs` | `600000` | 病态重复 / 输出上限 / 外部中断这三类收尾给该模型打的**临时冷却**（毫秒，0..86400000；`0` = 不打冷却）。它们不记当日失败、不烧积分额度——只是让它在一段时间内不抢优先位 |
| `ofmCreditSkip` | `true` | 换号时读渠道账号积分：上游报「积分不足 / 余额不足 / 额度已用尽」时，把积分为 0 的账号跳过到当日日界线。`false` 则退回纯失败换号（每次只冷却刚失败的账号）。见「与 Our Free Model 的配合」 |
| `ofmCreditProbeTimeoutMs` | `8000` | 读一次渠道积分的超时（毫秒，1000..60000）。超时按「积分未知」处理，照旧换号 |
| `ofmCreditCacheMs` | `60000` | 积分查询结果的复用时长（毫秒，0 = 不缓存，上限 600000）。查询失败的结果也按同一时长缓存，避免给不支持余额查询的渠道反复打 RPC |
| `compactionGuard` | `true` | 压缩旁路守卫总开关：bili 生效时把 `uncompressedProviders` 里、且未被 shim 接管的 provider 降为分组兜底候选，并在失败时写压缩旁路诊断 |
| `uncompressedProviders` | `["qoder", "qodercn"]` | 端点注定绕过 bili 压缩的 provider 名单（见「与 billion-context 的配合」）。写成 `[]` 等同于关掉守卫 |
| `defaultConcurrency` | `0` | **出厂值**：模型没在 `model-concurrency.json` 里配置上限时沿用的并发上限（`0` = 不限）。界面上的实际生效值存在 `settings.json`，可在数据看板标题栏改；清空覆盖即回到这里的出厂值。见「并发与临时切换」 |
| `concurrencyQueueTimeoutMs` | `180000` | 整组模型都满、路由无处可换时，等目标模型槽位释放的上限；超时记为 `all-capacity`、本轮不再切换。`0` = 无限等 |
| `capacityCooldownMs` | `30000` | 并发类失败后的临时冷却时长：期间该模型不参与路由挑选，到期自动恢复 |
| `capacitySwitchRevertMs` | `30000` | 因并发临时切走后，至少待这么久才允许切回原模型（防止两个模型来回抖） |
| `keepHostSwitchNotice` | `false` | 是否保留宿主自带的模型切换提示（`[model changed: …]`，它在 pre-step 时以一条 user 消息进本步请求）。默认**滤掉**：切换详情改由会话里的「切换卡片」显示，那张卡片只进 UI、不进上下文。设 `true` 恢复宿主原样（切换提示重新进上下文） |
| `recordFreshSessionSwitch` | `false` | 空白会话（还没有任何消息）要不要写切换记录。默认不写：新建会话一建出来就冒一张切换卡片只是噪音 |
| `recordAdoptSwitch` | `false` | 「接管路由」（会话第一次被插件接管）要不要写成切换卡片。默认不写：它不是一次用户看得见的切换，只在会话第一次被接管时出现 |
| `lanGateway` | `false` | 局域网转发**出厂**开关（界面上的实际状态存 `settings.json` 的 `lanEnabled`，`null` = 跟随这里）。开着才监听，关掉即停止监听 |
| `lanGatewayPort` | `47021` | 局域网转发端口（界面覆盖存 `settings.json` 的 `lanPort`，`null` = 跟随这里）。与 qoder shim 47001 / trae shim 47011 / 豆包 shim 47031 同段。监听地址固定 `0.0.0.0` |
| `lanCorsOrigin` | `null` | 局域网端口允许的跨站来源。默认 `null` = 一个 CORS 头都不回，浏览器里任意网页调不动这个端口；填一个来源（如 `http://localhost:3000`）才对该来源回 CORS 头，填 `'*'` 表示对任意网页开放（不建议） |
| `lanSystemAsUserProviders` | `["qoder", "qodercn"]` | 局域网转发时 system 提示要挂成**首条 user 消息**而不是 system 消息的 provider，写裸 id（`qoder`，不是 `ofm-qoder`）。这几家的上游只读对话轮里的指令，system 字段会被静默丢弃；其余 provider 不受影响，照常发 system 行。见「局域网转发 → system 提示对 qoder 系改用用户轮」 |
| `codeartsResignBridge` | `true` | CodeArts 凭据镜像总开关（原 `dsh-codearts-resign-bridge` 的功能）。关掉后不再向 `credentials` 的 ref 写账号凭据，bili 的重签会重新退化成「匹配不到 → 403」 |
| `codeartsResignBridgeIntervalSeconds` | `10` | 镜像同步间隔（秒，下限 10、上限 3600）。界面里改过的值存 `settings.json`，优先于这里 |
| `codeartsResignBridgeFallbackRefs` | `["CODEARTS_ACCOUNT_FFEFCE9A", "CODEARTS_ACCOUNT_8B3F0C8E"]` | `jet-hub/state.json` 里的候选 ref 不够分给每个账号时，按顺序用这些 ref 补齐 |
| `biliPool` | `false` | bili 多实例池总开关：在本插件自己的端口上起会话感知路由，用 `BILLION_CONTEXT_ATTACH` 让 bili 附着过来，把模型调用与工具/控制面一起摊到 N 个进程（见「与 billion-context 的配合 → bili 多实例池」）。打开即替换宿主原本那条压缩链路；没装 bili 时自动不启用 |
| `biliPoolSharedStore` | `true` | 存储拓扑：`true` = 单 DB 多实例（全部实例共用 bili 的 `sessions.dir`，关池不丢会话）；`false` = 多 DB 多实例（每个 lane 独立 `BILI_SESSIONS_DIR`，写锁隔离但关池后 lane 会话对默认实例不可见） |
| `biliPoolLanes` | `2` | 池内实例数（1..16） |
| `biliPoolBasePort` | `18800` | 第一个 lane 的端口 |
| `biliPoolLanePort` | `18793` | bili 自己那个实例的端口；路由把它当默认实例 |
| `biliPoolRouterPort` | `18999` | 本插件路由的端口，`BILLION_CONTEXT_ATTACH` 指向它。改它要重启宿主 |
| `biliPoolHomeMaxBytes` | `1048576` | 首次见到的会话，请求体超过它就留在默认实例 |
| `biliPoolStateDir` | `$DSH_HOME/bili-state` | lane 日志目录、`pool.json`、`sticky.json` 的根；共享模式下会话库在 bili 的 `sessions.dir`，多 DB 模式下 lane 库在 `<stateDir>/lane-N/sessions/index.db` |
| `biliPoolHealthMs` | `5000` | 上游健康探测间隔（毫秒） |
| `biliPoolScript` | `$DSH_HOME/profiles/web/node_modules/billion-context/dist/index.js` | lane 执行的 bili 入口 |

所有时间口径固定按**北京时间**计算，与宿主机时区、`TZ`、`LANG` 无关。路由闸门的时段（`gates[].windows[].from`/`to`）的小时与判定用到的星期（`gates[].weekdays`，0=周日…6=周六）都按北京时间解释。

不配置即可正常工作。

## 插件市场

- **卡片图标**：`assets/icon-180.png`（方形位图，卡片约 96px 显示）。市场条目的 `icon:` 指到这张，`icon.svg` 留给插件管理器。
- **详情截图**：仓库根的 `screenshots.json` 列出 1 到 8 张仓库内相对路径，市场详情页按这个顺序横滑展示。换图只改这一个文件并推送，下一次构建自动生效，不用去市场仓库提 PR。
- **卡片描述**：来自 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 的 `data/plugins/liaoyuqing__model-failover-manager.yml`，要求不超过 50 字、且每句话都能在代码里对上。改它要往那个仓库提 PR；与 `package.json` 的 `description`、`locale/*.json` 的 `meta.description` 用同一句。

## 仓库内容

| 文件 | 说明 |
| --- | --- |
| `host.mjs` | 宿主半，也是 `package.json` 的 `main`（内含并发闸门与临时切换、按模型并发上限、codearts 账号池自救、CodeArts 凭据镜像的接线、压缩旁路守卫、qoder / trae / 豆包三个压缩 shim 的接线、`/metrics`）。版本号写在文件内的 `HOST_VERSION`，不再用文件名区分 |
| `provider-prefix.mjs` | provider 前缀换算（纯函数，无副作用）：六个插件各一个前缀、`bareProvider` / `providerEquals` / `liveProviderIdOf` 用的身份与等价判断、免费渠道认领算法。背景见「六个免费渠道插件的 provider 前缀」 |
| `lan-gateway.mjs` | 局域网转发网关（纯 Node `http`，不认识任何路由规则）：OpenAI 兼容的 `/v1/models`、`/v1/chat/completions` 与 `/v1/responses`（两种方言共用同一份候选循环）、SSE 与非流式两种回包、组内候选静默切换；`/healthz` 回传 `build` 字段，便于确认端口跑的是哪一版。路由解析、候选挑选与失败记账全部由 `host.mjs` 通过 `runtime` 注入 |
| `codearts-resign-bridge.mjs` | CodeArts 凭据镜像（原独立插件 `dsh-codearts-resign-bridge` 的功能，已并进来）：读账号库与候选 ref，把每个可用账号写成 bili 认识的字段 |
| `bili-pool-host.mjs` | bili 多实例池的宿主侧接线：起 lane、只把通过健康探测的实例发布给路由；探测失败要连续三次才摘除（进程没了立即摘）；**另有一个守护定时器把死掉/楔死的 lane 逐条重启**（退避 30s→10m，一次一条，规则同 `ensureLane`）；路由缺席（没装 bili / 端口被占）时整套不启动并把原因报给 `/status`。对外只暴露 `status()` / `stop()`，`status().revive` 给出守护现场 |
| `bili-egress-guard.mjs` | 日志看护（随宿主启停，不依赖池）：跟 bili 日志，见到 `egress_identity` 400 就对那条会话发 `POST /__bili/egress/reset`，按会话 5 分钟 / 全局 20 次/小时限速；每次通过 `biliEgressPorts()` 动态发现当前实例，`BILI_GUARD_PORTS` 可覆盖 |
| `bili-egress-recovery.mjs` | egress 账本找回工具（纯 Node）：`biliEgressPorts()` 发现实例端口（instance registry、`port-zone.json`、默认端口、`BILI_EGRESS_PORTS` 覆盖）；`resetBiliEgress(sessionId)` 依次试三种会话 id 写法，接受 `hadLog` / `sessionLoaded` 为 true 的 2xx |
| `bili-lanes.mjs` | lane 生命周期（纯 Node）：默认共享单库（不设 `BILI_SESSIONS_DIR`、与默认实例共用 bili 配置里的 sessions.dir，串行起进程以免共享库冷启动抢写锁）；`sharedStore=false` 时每个 lane 用自己的 `BILI_SESSIONS_DIR` 并并行拉起。探 `/__bili/sessions`、写 `pool.json`、按端口实况决定能不能杀旧 pid（端口空闲说明 pid 已被系统回收，绝不杀）。`ensureLanes` 是整份计划的全量对齐（池启动/重建用），`ensureLane` 只修一条（守护巡检用），两者共用同一套安全规则，后者只改自己那行记录 |
| `bili-router.mjs` | 分流点本体：会话感知的反向代理，绑在本插件自己的端口上并由 `BILLION_CONTEXT_ATTACH` 宣告给 bili。模型请求按会话粘性分流，工具/控制面跟着会话走，fork 跟随父会话，插件注册扇出到全部实例，老会话与超限体积留在默认实例；粘性只认领一次、不因健康抖动改写；共享模式只读默认实例索引做存在性检查，多 DB 模式恢复逐实例扫描/加权分配/分裂与退役检测；流式直通、连接未建立才回退、已发出绝不重放。含 `detectBiliInstall()`（纯文件系统探测，没装 bili 就整套不启用） |
| `bili-pool.selfcheck.mjs` | 路由的离线自检（不随包发布）：起三个假实例（各自回答自己的端口与可配置的会话索引），验证粘性不改写、共享索引存在性检查、索引读不全不分配、死 lane 改钉默认实例、fork 跟随父会话与拒连回退、大 body 流式转发、停路由拒连，以及两种存储拓扑（共享单库串行启动 / 独立多库逐实例扫描与隔离）等断言 |
| `bili-pool.mjs` | 池的 CLI（`start` / `status` / `stop`），不开宿主也能起停与体检 |
| `metrics-writer.mjs` | 采样落盘的线程句柄：起 worker、投递一行增量、线程起不来时退回同步写整份 |
| `metrics-writer.worker.mjs` | worker 本体：首次启动把旧 `metrics.json` 原样搬成快照行（不解析、不重写，65 MB 实测约 1 秒且不占主线程），之后逐条 `appendFileSync`；带 `metrics.migrated` 标记，删掉日志即可真正清空历史 |
| `metrics-writer.test.mjs` | 写盘线程的定点自检（不随包发布）：迁移、追加、幂等、坏旧文件、删日志不复原 |
| `qoder-compress-shim.mjs` | qoder 压缩 shim：截 `prepareInfer`、收压缩后的明文、重建 `ask` 并重新加密发上游；含 `pack.js` 注入口的自动补回、运行时加密器的延迟认领 |
| `qoder-route-kind.mjs` | qoder 家族路由的压缩形态判定（纯函数）：`native-loopback`（connect-qoder 明文 loopback，bili 原生压缩）/ `shim-patched` / `encrypted` / `unknown`，供 `qoderShimCovers` 与 `/status.compressionGuard.qoderRoutes` 使用 |
| `qoder-image-budget.mjs` | connect-qoder 图片预算运行时补丁：给它的 resolved profile 补 `requestImageBudgetCount` / `maxImageBytes`，修「Image request maxImageBytes must be a positive integer.」，不改第三方包 |
| `trae-compress-shim.mjs` | trae 压缩 shim：接管 TRAE adapter 的 `fetchImpl`，把 SOLO body 折成 OpenAI 送进 bili 压缩、再以原始 SOLO body 为底还原后直发上游，回程把 OpenAI SSE 重建为 SOLO 事件；失败一律退回原始行为 |
| `doubao-compress-shim.mjs` | 豆包压缩 shim：接管豆包 adapter 的 `options.fetchImpl`，把拍平的单块正文还原成 OpenAI messages 送进 bili 压缩、再以原始豆包 body 为底回填后直发上游，回程用本地存的原文重建豆包 SSE；失败一律退回原始行为 |
| `doubao-compress-shim.selfcheck.mjs` | 豆包压缩 shim 的离线自检：拍平/还原的往返、body 转换、帧折叠与增量流式折叠、OpenAI SSE 重建，以及三条 e2e 贯通用例（含「响应头必须在上游结束前到达」） |
| `trae-compress-shim.selfcheck.mjs` | trae 压缩 shim 的离线自检（不随包发布）：折/还原/回程重建的往返用例，以及端口被占时只 reject、不崩进程 |
| `client.js` | 浏览器半（DSH dynamic client bundle），七个页签、免费渠道卡片与 GitHub 复制都在这里 |
| `cordis.patch.yml` | 安装用的 bundle patch：插入本插件的 Loader 行，以及 `compat/` 下五个兼容插件的行（`connection-compat`、`connection-admit-compat`、`sidebar-scroller-compat`、`subagent-prune`、`ofm-revive-compat`）。不插 `llm-error-retry`：本机部署把它放在 `$DSH_HOME/plugins/llm-error-retry-ui/` 并由 home 层持行，两层各插一行同 `id` 会产生两个实例 |
| `compat/` | 六个独立子包（各有 `package.json` 与包名）：四个兼容层、子智能体分栏、provider 前缀门面。包名不能并进本包——浏览器半边按包名归并，同名多个 active Loader 源会让宿主启动失败 |
| `locale/en.json`、`locale/zh.json` | 界面文案。`meta.detail` 指向插件市场详情页要渲染的文档（`docs/market.zh.md` / `docs/market.en.md`），图片按文档所在目录解析 |
| `docs/` | 七个页签的界面截图（`preview-*.png`，本 README「界面」一节与市场详情文档都引用）与两份市场详情文档 |
| `screenshots.json` | 插件市场详情页的截图清单：1 到 8 张仓库内相对路径，第一条是「模型」页签大图 |
| `assets/icon-180.png`、`assets/icon-512.png` | 卡片图标的位图版（市场条目 `icon:` 指 180 那张） |
| `icon.svg` | 插件管理器里的矢量图标 |


## 已知限制

- 依赖 DSH 的 `slots`、`modelDirectories`、`sessions`、`remote`、`remote.session` 服务与 `agent/request-error`（旧宿主）/ `agent/request-finish`（DSH 0.4.0-alpha.1 起）事件；宿主接口变动时需同步跟进。
- 失败状态有两层：**软有效期**（`softFailTtlMs`，**出厂 `0` = 无软有效期**）与日界线。出厂情况下非额度耗尽的失败也一律挡到日界，插件不会自己推翻「这个模型今天失败了」的结论；想要「挡一会儿就自动放行」可以配一个正数（如 `softFailTtlMs: 1800000` = 30 分钟），到期自动回到候选。额度耗尽这类要人工介入的失败（余额、积分、订阅）始终不设软有效期，挡住到日界。此外还有**自愈巡检**兜底（默认关闭，设置页可开；见「当日失败的自愈」）。跨日界时全部清空。并发类失败不进这套状态，走的是几十秒的临时冷却。
- **「已禁用」与「当日失败」是两件不同的事，界面上是两个标签，但用户心智里常被当成一件。** 「禁用」写在 `groups.json` 的条目上，**只由用户显式点「禁用/启用」写入**（宿主半只有 `/groups/model-disabled` 这一处写它，失败记账走的是另一个文件 `failed.json`，两者在 `routable()` 里并列判定、互不写入）；「当日失败」是运行时结论，会自愈。于是「模型被挡住了」有两种成因，处置也分两种：先看它是哪个标签，再决定是点「启用」（解禁用）还是点「恢复」（解失败）。只点其中一个，另一个可能还挂着——这正是「点了恢复却还是被挡住」的来源。
- **本机链路故障会伪装成「模型坏了」。** 压缩旁路（bili 路由）没起来时，渠道插件报的「所有账号均不可用（bili router: no instance answered / connect ECONNREFUSED 127.0.0.1:18793）」字面上像账号池空了，实际坏的是本机到账号池之间的那一段路。插件现在把这类失败单独归类：换模型续跑 + 60 秒短冷却，**不写当日失败**（实测这一类误伤过 `ofm-trae`、`caa-minimax`、`dsh-opencode-go`、`myopencode-go`、`cw-workbuddy` 五个模型 92 次）。
- **上游上下文超长也会伪装成「模型坏了」。** `trae: We're sorry, your context length has exceeded the maximum limit. (code=4026)` 属于「请求被拒」——换个请求它还能用，换模型才有效，不该停用一整天。插件按机器码与文案识别这一类（`CONTEXT_WINDOW_EXCEEDED` / `INVALID_REQUEST` / `context length` / 「内容太长了」等），只换模型、不写当日失败，并把该模型记进「本轮已被拒」名单，避免下一轮又选回它。
- **上下文能涨到模型窗口的数倍，是因为压缩旁路没生效。** 实测 `ofm-trae/deepseek-v4.1-flash` 的输入 token 一度冲到 1,026,719（该模型窗口 200K，超 5 倍），随后上游持续报 `code=4026`。TRAE 的压缩靠 `trae-compress-shim.mjs` 把请求改道到本机 127.0.0.1:47011；**shim 启动失败（端口被占、adapter 还没注册）时它会静默直发**，压缩就没了。判断压缩有没有生效，只认 `/status.traeShim.effective` 与 `folded`，不要看 `installed`——`installed` 在「补丁挂在没人用的那份 adapter 上」时同样为 `true`。
- 与其它免费渠道插件的 provider 撞号靠**部署侧**的 `isolate` + 门面条目解决（见「门面部署」，前五个渠道各 2 行、Providers Hub 再多隔离 11 个服务名，合计 22 行）。门面文件随本插件分发（`compat/model-failover-provider-prefix/llm-prefix-facade.mjs`），但那 22 行必须写进 `$DSH_HOME/cordis.patch.yml`：`isolate` 只能由最后一层施加到别的插件拥有的条目上，插件装好不会自动改它。没写那些行时，各插件仍注册撞号的裸 id，后注册的一方被 `DUPLICATE_ADAPTER` 拒掉或被静默吞掉，而本插件只能把两边都见过的 id 归一，不能让它们共存。
- 换账号能力默认关闭（`ofmAccountHandoff`），写着也不影响分组换模型。打开后它依赖 `dsh-our-free-model` 是否安装；未安装时仍只有分组换模型这一条路径。「这个 provider 是否归它管」靠 `ofmHandoffExcludeProviders` 显式声明，不自动推断。
- qoder 压缩 shim 依赖 `dsh-our-free-model` 的 `pack.js` 里那一行注入口。该包升级会整份替换 `pack.js`，钩子随之消失；插件会自动补回并写进 `/status.qoderShim.hookRepair`，但补回要等下一次宿主启动才生效。若上游某次改动了类定义的形状导致无法唯一定位，插件只报告、不改文件，此时 qoder 会退回「无压缩直发」（`targets` 里没有 `pack:` 条目即为这种情况）。
- 判断 qoder 到底有没有压缩，只认 `/status.qoderShim.effective` 与 `folded`，不要看 `installed`：`installed` 在「补丁挂在没人用的那份加密器上」时同样为 `true`，2026-10-26 就是这样静默失效过一整天。
- 「免费渠道」页签只负责安装，不负责登录与账号配置：六个推荐插件各自的登录、换号、积分都在它们自己的界面里。推荐表固定六条，也只在这六个包缺失时显示「安装」按钮；已安装的渠道不提供卸载入口（用插件管理或 `dsh plugin remove`）。
- 页签里的安装 spec 一律是 npm 包名，不推荐 `github:` / `git+` 源：那类依赖要拉整个仓库 tarball（`dsh-our-free-model` 有 83MB），pnpm 在每次安装 profile 时都会重拉没缓存的那份、codeload 又不支持断点，GitHub 一慢就把插件市场的更新拖过 15 分钟上限并整批回滚——2026-11-01 这台机器就是这样卡死的。`dsh-llm-error-retry` 没有 npm 包，是本条唯一的例外，它体积很小。
- 对 `dsh-llm-error-retry` 的依赖固定到具体 commit（`9be504c`，0.24.0），不是版本范围：「错误重试」页签内嵌的是它的页面与 `/llm-error-retry/api/config`，字段或路径一变页签就空，所以升级它要连这个页签一起验。
- `pack.js` 有两份副本（`$DSH_HOME/plugins/` 下的开发副本与 `$DSH_HOME/profiles/<name>/node_modules/` 下宿主真正 import 的那份），尺寸与 mtime 会不同。插件对每一份都做检查，`hookRepair.copies` 逐份列出；只补 `plugins` 那份是不够的。
- 局域网转发监听 `0.0.0.0`，凭据是必选的 Bearer 令牌（首次开启自动生成，页签里可复制与重置），跨站请求默认不返回任何 CORS 头。这挡住的是「随手打开一个网页就能调」与「同网段设备直接白嫖」，挡不住拿到令牌的人：不要把它映射到公网，要跨网访问请自己套一层反向代理与认证。令牌以明文存在 `lan-token.txt`（0600），本机同用户可读。
- cordis 4.0.0-rc.12（dsh 0.2.2-rc.3）把 `ctx.root` 换成了 `ctx[Context.root]`。插件给仍未适配的仓库外插件恢复了一个只读别名（否则它们抛 `cannot get property "root" without inject`，门面 pending、免费渠道零 provider）；这是垫片不是修根因，门面自身用的是新写法。
- connect-qoder 的 `cq-` 门面与 `isolate` 条目还没写进 `$DSH_HOME/cordis.patch.yml`，所以这台机器上它注册的是裸 `qoder` / `qoder-global`。这不影响压缩（明文 loopback 走 bili 原生压缩）和图片预算补丁（按裸名认领），但撞号风险仍在：与 `ofm-qoder` / `caa-qoder` 同时在线时，裸名解析优先级由 `FREE_CHANNELS` 顺序决定。补上 `cq-` 门面后 `QODER_IDENTITY_PROVIDERS` 已含裸名，守卫无需再改。
- 图片预算补丁只在 qoder 家族的 adapter 上生效，且只补「有 `maxRequestImageBytes` 却缺 `requestImageBudgetCount` / `maxImageBytes`」的 profile；connect-qoder 上游哪天自己把这两个字段补齐（DSH 0.2.2 那种），补丁会检测到已合规并跳过，不会覆盖它给的更宽上限。
- 局域网转发只开放**路由分组**，不开放单个模型或整个供应商目录；想让某个模型单独对外，给它单独建一个分组。
- 关掉总开关或某组后，**已经建立的连接不受影响**（正在生成的那次请求照常结束），只拒绝新请求。

## English

A DSH plugin that replaces the composer's model seat with a grouped model picker, and automatically fails over to the next usable model in the bound group once a model has exhausted every retry policy.

- Registers `conversation.input.model` with `priority: -1`, so it shadows the built-in selector: a split-pane dialog by default (providers on the left, models on the right, seven tabs above them: models, routing groups, dashboard, failed models, error retry, free channels, LAN), or a compact dropdown once the dialog toggle is turned off. A fresh install runs in dialog mode.
- The *error retry* tab embeds `dsh-llm-error-retry`'s own configuration page in an iframe (same origin, `/llm-error-retry`) instead of re-implementing the editor: one rule table, one place to save it. The tab probes the plugin, and when it is not mounted it says so and offers a re-probe.
- It also mirrors CodeArts credentials (the job the standalone `dsh-codearts-resign-bridge` plugin used to do, so that plugin can be uninstalled): every `codeartsResignBridgeIntervalSeconds` (minimum 10 s) it reads `dsh-codearts`'s account store, maps each unexpired account onto the refs `billion-context` scans for re-signing, and writes `access_key_id` / `secret_access_key` / `security_token` / `expires_at` only when the value actually changed. bili matches credentials by the inbound AK, so each account needs its own ref; a static ref outlives the rotated key and the request is rejected with `403 signed_request_requires_resign`. Toggle, interval and a manual sync live in Settings.
- The *free channel* tab recommends six plugins that add free models — CodeArts (`dsh-codearts`), WorkBuddy (`dsh-connect-workbuddy`), Trae (`dsh-connect-trae`), Qoder (`@dmh2002/dsh-connect-qoder`), Our Free Model (`dsh-our-free-model`), and Providers Hub (`dsh-providers-hub`, formerly `dsh-codearts-auth`, which reaches the accounts of more than twenty free channels through one plugin) — each with a one-line pitch, its facts, a copyable GitHub address, and an install button. Installing goes through `pluginManager.installBundle`, the same engine as the plugin market and `dsh plugin add`; a package that needs its install scripts approved comes back as a pending-build report rather than being approved for you. "Installed" is read from the profile dependencies and "providers online" from the live `llm` registry, so a channel that is installed but not logged in shows both facts separately. Trae and Qoder are dedicated connectors whose provider ids (`trae`, `trae-enterprise`, `trae-global`, `qoder`, `qoder-global`) overlap with the ones the aggregators register for the same accounts. A claim goes to a dedicated connector first (`codearts`, `workbuddy`, `trae`, `qoder`), then to the aggregators in card order — Our Free Model before Providers Hub — so Our Free Model keeps the bulk of what it already served and Providers Hub gets only what nobody claimed. Providers Hub's own provider pattern leaves out `codearts` and `workbuddy`, so those two ids stay on their dedicated cards whether or not it is installed, and no id is counted twice.
- The six free-channel plugins all register providers whose ids collide — `qoder`, `qodercn`, `trae`, `cline`, `loomy`, `raccoon`, `minimax`, `zcode`, `gemini`, `codearts`, `workbuddy` — and the host keeps one adapter per provider, so whichever side registers last is either rejected with `DUPLICATE_ADAPTER` or swallowed silently. Each plugin therefore gets its own id prefix, applied on the **real registry** side by an llm facade inside a cordis `isolate` realm: `ofm-` (Our Free Model), `ca-` (`dsh-codearts`), `cw-` (WorkBuddy), `ct-` (Trae), `cq-` (Qoder), `caa-` (Providers Hub). The plugins themselves are untouched: the facade shows bare ids to its consumer and prefixed ids to the real registry, so the dialog lists `ofm-qoder` while group files, the config and the failed-model table keep saying `qoder`. Both the id and the display name are prefixed (`ca-CodeArts`): the model picker titles groups by `group.provider.name` and the settings page titles rows by `entry.displayName`, so prefixing ids alone leaves two identical "CodeArts" headings side by side. Prefixing is idempotent, and the handle returned by `registerConfigurableProviders` also translates `replace()`, because channel plugins re-send the whole directory on settings changes (`dsh-connect-workbuddy`'s `syncRegionRegistration`) and would otherwise overwrite the prefixed entries with bare ids. A plugin without the facade still registers bare ids, and both views may coexist. Deployment is a facade row plus an `isolate` row per channel in `$DSH_HOME/cordis.patch.yml` (22 rows: Providers Hub also needs the 11 cordis service names below in its isolate); each pair must use the same label, and the facade entry must live in a package directory with **no `dsh.client` declaration** — `client-modules` merges bundles by package name, so a second client bundle under the same name makes the host fail to boot (that is what broke DSH last time). Providers Hub also collides on **cordis service names**, not just provider ids: it and Our Free Model both register `lobsteraiAuth`, `qoderAuth`, `qodercnAuth`, `traeAuth`, `clineAuth`, `loomyAuth`, `raccoonAuth`, `minimaxAuth`, `zcodeAuth`, `geminiAuth` and `accountPool` through `super(ctx, `${product.id}Auth`)`, and cordis throws on a duplicate service name — aborting the later plugin's whole `apply`, so none of its channel adapters register and it vanishes from the model tabs. Its `isolate` therefore lists those 11 names next to `llm` under the same label; recheck them after either side upgrades. All conversion is centralised in `provider-prefix.mjs`: `bareProvider()` for accounting keys, `providerEquals()` for channel identity (a bare id equals its own prefixed form, two different plugins never equal), and `liveProviderIdOf()` to hand the registry the id it actually knows, trying `ofm- → ca- → cw- → ct- → cq- → caa-` in card order.

- **Every bookkeeping key is a composite "provider + model" identity.** The two halves normalise differently, and both are needed. The provider half keeps its plugin prefix, so `ofm-trae` (Our Free Model's Trae account pool) and `ct-trae` (the dedicated Trae connector's own pool) stay two separate routes with two separate credit balances — a failure on one must never block the other. The model half normalises spelling, so `DeepSeek-V4.1-Flash`, `deepseek-v4.1-flash` and `deepseek-v4-1-flash` are recognised as the same model. Without the second half the same physical model gets several failure records that do not know about each other: one of them blocks routing while the UI still shows the others as healthy, and "Restore" only clears one of them. Normalisation removes **spelling** differences, never model differences: `deepseek-v4.1-flash` and `deepseek-v4.1-flash-1017` stay different (the latter is a dated snapshot), and `sn-deepseek-v4-1-flash-1017` (Raccoon) is not `deepseek-v4.1-flash-1017` (Loomy/CodeArts). The rules live in `route-key.mjs` as pure functions, and the host and the browser half each carry a copy — they must stay in step, or the host will treat two records as one model while the UI shows them as two.
- **A day-long failure heals instead of waiting for the day boundary.** A failure record used to have exactly one exit: the model was excluded from routing, so it could never "succeed a turn" to clear itself — it had to wait for the next day boundary, by which time the upstream credit, the account pool or the local link had long recovered. There are now two ways out: a **soft TTL** (30 minutes by default; quota exhaustion, which needs a human, keeps blocking until the boundary) and a **self-heal sweep** that sends a minimal probe request to one failed model at a time and releases it as soon as the probe succeeds. The sweep only ever clears failure records — it never touches a model the user disabled, and a failed probe neither worsens nor extends the record.
- **"Disabled" and "failed today" are two different things.** "Disabled" lives on the group entry and is written **only** by an explicit user action (the Enable/Disable switch); "failed today" is a runtime conclusion and heals on its own. They are judged side by side and never overwrite each other, so "the model is blocked" has two possible causes with two different fixes: check which badge it carries, then press Enable (lift the disable) or Restore (clear the failure). Clearing one while the other still stands is why "I pressed Restore and it is still blocked" used to happen.
- **A broken local link disguises itself as a broken model.** When the compression sidecar (the bili router) is down, the channel plugin reports "all accounts unavailable (bili router: no instance answered / connect ECONNREFUSED 127.0.0.1:18793)", which reads like an empty account pool but is really a dead local hop. Such failures are now classified apart: the turn continues on another model with a 60-second cooldown, and **no day-long failure is recorded** (measured, this mis-tagged five models 92 times).
- **An over-long context disguises itself as a broken model too.** `trae: We're sorry, your context length has exceeded the maximum limit. (code=4026)` is a request-level rejection: the model works fine on a different request, so switching models is the fix and disabling it for a day is not. It is recognised by machine code and by wording, and the model is merely skipped for the rest of that turn instead of being failed.
- **A context can grow to several times the model's window when compression does not engage.** One measured `ofm-trae/deepseek-v4.1-flash` request carried 1,026,719 input tokens against a 200K window, after which the upstream kept answering `code=4026`. TRAE's compression runs through `trae-compress-shim.mjs`, which reroutes requests to 127.0.0.1:47011; **when that shim fails to start (port taken, adapter not registered yet) it silently sends direct**, and the context grows unbounded. Whether compression is actually engaged is reported by `/status.traeShim.effective` and `folded` — not by `installed`, which is also `true` when the patch sits on an adapter nobody uses. The decisive field is `cacheReadTokens` in `metrics.jsonl`: it was **0 out of 20,208** samples while TRAE's compression was broken, against **11,738 out of 11,761** for minimax (whose `/v1/messages` endpoint is on billion-context's protocol list and needs no shim at all). A port conflict now falls back to another port and keeps compressing; if every candidate is taken, the shim keeps a retry timer and recovers by itself once the port frees up.
- **Compression is transparent to prefixes.** Every compression-path predicate normalises to the bare name first: `compressionGapOf` (the `compactionGuard` bypass list), `qoderShimCovers` / `traeShimCovers` / `doubaoShimCovers` (plus a `status.targets` check per route, so a partially adopted trae or doubao family is not reported as fully covered), and both shims' adapter claims, which bucket by bare name and keep **every** live route with that name (`ofm-qoder` and `caa-qoder` each carry their own encryptor copy). `isCodeartsFailure` uses `providerIdentity()` and accepts only a bare `codearts` with prefix `''` or `ca-`, deliberately excluding `caa-` (Providers Hub's route). `uncompressedProviders` is therefore written in bare ids. The one place that must **not** be prefixed is the account `provider` field in `$DSH_HOME/jet-hub/state.json`: billion-context enumerates resign credentials with a literal `provider === "codearts"`, so a prefixed value blinds the resign arm and compression degrades to a refusal (400/403). That file is Jet Hub's account store, not the DSH llm registry.
- Routing groups hold an ordered model list. Each model may declare multiple time gates (`gates`), and each gate bundles a set of daily windows (`windows: [{from, to}]`, inclusive ends, midnight-crossing, any window matching counts), the weekdays it applies to (`weekdays`, 0=Sunday…6=Saturday), a mode, and an enable switch (`enabled`). The mode decides what a match means: `allow` makes the model routable only inside those windows, `deny` takes it out of routing while a window covers the current hour. One gate expresses one direction; overriding another window means declaring another gate. Each enabled gate is judged on its own. The weekdays scope each gate rather than forming a second, global filter: a listed day is limited by that gate's windows, an unlisted day is not restricted by that gate at all, and an empty list makes the gate apply every day. A disabled gate takes no part, and with no gate configured the model is always routable. Everything is interpreted in Beijing time.
- Models that share a `priority` form one **tier**: tiers are still tried by the smaller number first, and the group's **same-priority selection mode** decides the pick inside a tier — *sequence* (the first entry in registration order), *round-robin* (the tier rotates, advancing a cursor each round), or *weighted* (random by weight). The mode only governs inside a tier and never changes the order between tiers. Each model carries a **weight** (a positive integer, default 1) that is only used in weighted mode, and the weight input itself only appears while the group's mode is weighted (switching back redisplays it without losing the setting). In the routing-groups tab each model row can edit priority, weight and the concurrency cap in place and shows the live in-flight count; the group editor does the same.
- Two binding modes per session: `route` (use the group's models) and `failover` (keep the current model, switch only after it fails completely). Bindings persist across restarts.
- Every model change leaves a grey card in the conversation (the route it moved from, the route it moved to, why, and when). The card is **UI-only**: it costs no tokens and the model never reads it as an instruction. The host's own `[model changed: …]` notice is filtered out by default (`keepHostSwitchNotice`) — the details reach the model through the plugin's continuation message instead, which is the one channel that tells it why the previous turn was cut short. "Route adoption" and fresh sessions are not recorded by default (`recordAdoptSwitch` / `recordFreshSessionSwitch`).
- On `agent/request-error` (older hosts) or the error/aborted branch of `agent/request-finish` (DSH 0.4.0-alpha.1+, where the event fires after every attempt, so non-failure finish reasons are passed straight through to `next()`) — prepended, and only after every inner retry policy has declined — it marks the model failed for the current day and continues the same turn on the next routable model. It also watches `agent/error` for failures that never reach a stream, and either entry recognises the turn the other one already handled, so one failure never skips two models. It therefore does not rely on being the outermost listener: an inner retry plugin that short-circuits the waterfall cannot keep the failure from being routed.
- The switch takes effect from the next step, and the interrupted work continues on its own: the
  plugin queues a continuation message once the session is idle again. If that idle edge never
  arrives, a 30-second failsafe delivers it, and a delivery that throws keeps the message queued
  for the next window instead of dropping it — a switched model with a silent session is the one
  outcome a user cannot fix by hand.
- **An interrupted turn fails over only when you did not stop it.** A cancelled run carries a
  cause (`user`, `parent`, `disposed`, or `hook`), and auto-switching on a stop you pressed would
  override your own decision, so `user` / `parent` / `disposed` end the turn where it is. Every
  other cause — another plugin cancelling from its own hook, the host cancelling after an account
  was logged out — counts as an outside interruption and switches models like a failure does. When
  the cause cannot be read the turn is treated as a user stop: giving up one failover is cheaper
  than fighting the stop button. Interruptions take the same short cooldown as degenerate turns
  and never record a day-long failure.
- **Account handoff is off by default** (`ofmAccountHandoff`; toggle it under Settings → Model failover). It is a cross-plugin compatibility path: the channel plugins already rotate accounts at runtime (WorkBuddy answers "credits exhausted, switched to another account in the pool" without this plugin being involved at all), and running both paths cancels them out — the pool-level cooldown this plugin writes blocks accounts the channel plugin could still use. With it off, a failure always goes to group routing, one predictable disposition. When it is on, for models served by `dsh-our-free-model` it first tries another account, by writing a pool-level cooldown marker through that plugin's `accountPool` service; it never reads or modifies those credentials. Providers listed in `ofmHandoffExcludeProviders` (default `codearts`, served by `dsh-codearts` with its own account pool) skip that step and go straight to group routing, because the pool keeps accounts for retired channels.
- Credit-aware handoff (`ofmCreditSkip`, on by default, and meaningful only while account handoff is on): when the upstream reports exhausted credit or balance (`QUOTA_EXCEEDED`, HTTP 402, or matching text), it reads that channel's account credits and skips every account whose balance is zero until the daily fail-reset border. The pool service exposes no credits, so this uses channel-pack's `POST /api/channel-pack` `credits.balances` RPC with a self-signed browser-session cookie — the same authentication the Jet Hub path uses. That call queries accounts upstream one by one, so it runs only on a quota failure, is cached for `ofmCreditCacheMs` (60s) and times out at `ofmCreditProbeTimeoutMs` (8s). An account whose balance query failed is *unknown*, never zero: reading nothing falls back to the plain failure cooldown instead of blocking a channel for a whole day. Only zero-balance **usable** accounts are skipped, because that RPC returns every account of the channel including disabled ones; counting a disabled account's zero would otherwise look like "the whole pool is broke" and drop a handoff that could have worked. When every usable account is at zero it writes no markers at all and goes straight to group routing, because skipping the whole pool only makes the channel look broken. Quota evidence also outranks the rate-limit classification, since upstreams routinely wrap "insufficient credits" in a 429; text that says `rate limit` or `too many requests` still counts as throttling.
- Failed models are recorded per day together with the error code and latest message, and can be inspected and cleared from the dialog.
- The *LAN* tab publishes routing groups over an OpenAI-compatible API (`GET /v1/models`, `POST /v1/chat/completions`, `POST /v1/responses`) on `0.0.0.0` (default port 47021) for other programs on the same network. The `model` field is the route name: a per-group alias, the group name when no alias is set, or the group id. A total switch plus a per-group switch decide what is exposed — a closed group disappears from `/v1/models` and answers 404, and both switches start out off. Gateway calls run through the host's own `llm.stream`, so they share the concurrency gate, the speed samples and the daily failed-model table with dialog sessions; seats already busy show up in the dashboard as in-flight. On failure the gateway silently moves to the next candidate in the group, so the client only ever sees one complete answer; once output has been committed it does not restart (a restart would duplicate content) and instead ends the SSE stream with an `error` event, a group with no selectable candidate answers 503 `no_candidate`, and a group whose candidates were all tried answers 502 `upstream_error` carrying the last candidate's failure code (for example `QUOTA_EXCEEDED`). The same groups are also served as `POST /v1/responses`, so clients that only speak the Responses dialect work through the same candidate loop with the same silent failover; that dialect ends on `response.completed` (never `data: [DONE]`), sends a `response.failed` event if the upstream dies after output started, rejects `previous_response_id` with 400 because nothing is stored, and answers `GET /v1/responses/:id` with 404. In the chat dialect, streams end the way OpenAI clients expect: both the success and the error path close with `data: [DONE]`, streaming `tool_calls` use `index` 0..n-1 with the id and function name sent once on the first fragment, and the model's reasoning arrives as `delta.reasoning_content`.  A client's `system`/`developer` text is sent as the first **system message** — except on `qoder` / `qodercn`, where it is sent as the first **user message**: those adapters only forward `options.system` into a top-level `systemText` payload field that their upstream ignores (an instruction stated there measured 0/4 compliance while the same text in a conversation turn measured 4/4). The form is chosen per candidate, so a request that tries a qoder route and then fails over to another channel gets each one the form it reads; the list is config's `lanSystemAsUserProviders`, default `["qoder", "qodercn"]` in bare ids. Every request needs an access token: `Authorization: Bearer <token>` (also `x-api-key: <token>` or `?api_key=<token>`), and a missing or wrong token answers 401; `/healthz` (which returns only `ok` and `build`) and the CORS preflight are the exceptions. The token is 32 random bytes generated on first enable, stored in `$DSH_HOME/model-failover-manager/lan-token.txt` with mode 0600, and can be shown, copied, or reset in the tab; a reset invalidates the old token immediately and hot-swaps the running listener onto the same socket. Because the port listens on `0.0.0.0`, the token is what gates access — but no CORS header is sent by default, so a page opened in a browser can neither send the token nor read a response unless config's `lanCorsOrigin` explicitly names its origin. Command-line and desktop clients are unaffected. Do not port-forward this listener to the internet.
- Doubao (Providers Hub's `doubao` channel) posts its conversation to `/chat/completion` (singular), which is not one of the endpoints billion-context rewrites, so the request goes DIRECT and is never compressed while bili also disables the host's own `compaction-basic` — a long session then fails upstream validation with `豆包：上游错误 710020202：common invalid param`. The body has no `messages` either: `buildDoubaoChatBody()` joins the whole history into one `content_block` (`block_type` 10000), so role boundaries only exist inside a string. With `doubaoShim` on, the adapter's `options.fetchImpl` is wrapped: the flat prompt is parsed back into OpenAI messages (scanning for `' user: '` / `' assistant: '` line prefixes), sent to loopback `/doubao/<rid>/chat/completions` so bili compresses it, and the compacted messages are then written back into the **original** Doubao body (only `text_block.text` changes) and posted upstream with the original headers. The reply does not travel back through bili — its return leg drops Doubao's `event:` lines — so the shim keeps the upstream text under the rid and the wrapper fetches it from `GET /doubao-leg/<rid>`; the adapter still sees the frames it knows. The leg handed to bili must be **streamed frame by frame**: bili's first-byte watchdog and the adapter's first-token timeout both measure how soon the first byte arrives, and buffering the whole generation before `writeHead` leaves them waiting the entire turn — measured here at 180 s of zero bytes per request, surfacing as `上游读流失败：aborted` fallbacks and a frozen UI. Any failure falls back to the original response, and upstream errors (including `710020202`) pass through untouched. Port `47031`, loopback only.
- Qoder WASM channels (the dsh-providers-hub / dsh-our-free-model pack) encrypt their bodies with a WASM codec, so billion-context cannot compress them. When qoderShim is on, prepareInfer is intercepted: the request leaves as plaintext OpenAI JSON (a path bili compresses), comes back to a loopback shim with the compacted `messages`, and is re-encrypted there with the original codec before going upstream. Responses are unwrapped on the way back: qoder's `data:{"headers":…,"body":…}` envelope frames become bare OpenAI frames with the `\n\n` framing bili needs, timing-only heartbeats are dropped, envelope errors are flattened to `{code,message,type:'model_error'}`, and non-event-stream replies pass through untouched. Leaving the envelope intact is what made bili report "stream truncated" and discard its reply record. The encryptor that actually runs is the one inlined into `dsh-our-free-model`'s `pack.js`, not the standalone package, so the shim patches that copy through a hook line it repairs automatically when an upgrade drops it. The shim itself hot-swaps on plugin reload (port and prototype patch live in a process-level slot), and request ids stay valid for retries so a 409 resend still works.
- `@dmh2002/dsh-connect-qoder`'s Qoder channel (bare ids `qoder` / `qoder-global`) is a different animal: a pi-ai adapter sending **plaintext** OpenAI to its own loopback shim (`http://127.0.0.1:<port>/v1/chat/completions`), so it needs no Qoder compress shim — bili's `isModelApiUrl` keys only on the `/chat/completions` path suffix, not the host, so bili compresses that loopback request and posts it straight back. `qoder-route-kind.mjs` classifies each Qoder route (`native-loopback` / `shim-patched` / `encrypted` / `unknown`); `qoderShimCovers` treats `native-loopback` as covered and never downgrades it, and `/status.compressionGuard.qoderRoutes` reports each route's `kind`. Separately, that plugin's resolved profile sets only the old `requestImageMaxBytes` and omits the `requestImageBudgetCount` that DSH 0.2.3 reads, so `maxImageBytes` computes to `NaN` and attaching an image fails with `Image request maxImageBytes must be a positive integer.` (nothing to do with compression). `qoder-image-budget.mjs` patches the live profile object in place (`requestImageBudgetCount = 14`, `maxImageBytes = 1 MiB`) without touching the third-party package, retrying adoption like the shim does; `/status.qoderImageBudget` shows what got patched.
- Each model may cap its concurrency, and the cap applies to **every** routing group: one model reached through several groups talks to the same upstream accounts, so the limit is keyed by model (`model-concurrency.json`), not stored on the group entry. An empty cap follows `defaultConcurrency`; `0` means unlimited. `defaultConcurrency` in `cordis.patch.yml` is the factory value: the effective one is editable from the dashboard header and stored in `settings.json` (`null` means not overridden), so one edit applies to every model without its own cap and survives a restart. A gate on `llm/stream` takes a slot when a stream opens and releases it when the stream ends, errors, or is cancelled. Taking a slot is also the **count**: an uncapped model (`0`) is never judged full, but it is counted as in flight from the moment it enters — so the dashboard reports a real number for it too, written as `N (unlimited)` rather than `N/cap`. The cap and the count are two separate facts; unlimited means unlimited, not uncounted. The same cap can also be set from each model row in the routing-groups tab and in the group editor. All four entry points behave the same way: keystrokes only touch a local draft and the POST happens on blur or Enter, so clearing the box to retype a number never submits the intermediate empty value (which would read as "remove the override"), and the 3s poll cannot overwrite a half-typed number. `2.5` is rejected instead of being silently rounded to 2. Writing and reading use one key: the host stores `resolved route id + normalized model name`, prunes other spellings of the same route on write (and the bare-name alias on clear), and reports `concurrencyExplicit` on every `/status` model entry and `/metrics` row — the input box displays that value, so a number you just typed cannot be replaced by an older spelling of the same model. A request that cannot get a slot does not queue: the gate skips the adapter entirely and fails it as `CAPACITY_TIMEOUT`, and routing switches the session to a free model in the group (candidate picking already skips full models). Only a group that is full end to end makes anything wait — for that model's slot, up to `concurrencyQueueTimeoutMs` (`0` waits forever); when a slot frees the session switches, and on timeout routing gives up for the turn (`all-capacity`).
- Capacity failures never mark a model failed for the day — being busy says nothing about the model's health. They take a short cooldown (`capacityCooldownMs`, 30s by default) instead, during which candidate picking skips the model; it returns automatically. Sessions moved away are remembered and switched back once the original model is idle and `capacitySwitchRevertMs` has elapsed, so two models cannot bounce a session back and forth.
- The dashboard shows first-token latency, output speed, token usage, live concurrency, and state
  per model, with click-to-sort headers (ascending, descending, then the default order; rows without
  data stay last). The state column draws only the most severe state (failed today > disabled > cooling >
  normal) and has a fixed width: an auto-width last column
  let a row with an error code widen its own cell and squeeze the model name, which reads as
  misaligned columns across the table.
- The state column's second line always shows the **error code** (truncated when long), and hovering
  it reveals the **full error message**: a row that failed today uses the reason from the failure
  record (the verdict after every retry was exhausted), a row that only saw failed calls uses its
  most recent sample failure. Code and message travel together — the code alone does not say what
  the upstream said, and the message alone cannot be categorised; when neither exists nothing is
  drawn rather than an empty shell. Only real text counts as a message: the host normalises a
  non-Error throw into the string `"[object Object]"`, and that is not something to show, so such a
  row keeps its error code and drops the message. The *restore* button sits right behind the state label on the
  same line, so the error code keeps the second line to itself.
- A success-rate column shows successful calls over all samples in the selected range, with the raw
  counts underneath. Ratings stay neutral below five samples — one failure out of two should not
  paint a whole row — and turn to the warning colour only under 90%.
- A date filter sits above the table: two `YYYY-MM-DD` inputs plus today / last-7-days / clear
  shortcuts, resolved to Beijing whole days with both ends inclusive. **The default range is
  today**: the dashboard answers "how is it running right now", and months of accumulated samples
  flatten exactly that — token totals and success rate most of all. "Clear" widens it to every
  retained sample. The "filtered" hint appears only once you leave the default view, so opening the
  dashboard does not describe its own starting state as something you chose. Filtering runs in the
  host so that success rate, percentiles, and token totals are all computed over the range you
  picked.

  To the right of the filter sits a permanent **range token total**: the usage of every model in the
  current range, summed on exactly the same basis as each row's large number (input plus cache hits
  plus cache writes plus output), so the rows add up to it. Its tooltip breaks the total into input /
  cache hits / cache writes / output and states how many models reported usage. It follows the filter —
  switching the day, last 7 days, or "clear" recomputes it on the spot. With no sample that reported
  `usage` the block disappears rather than showing 0, which would read as "the range used nothing"
  instead of "nothing was recorded". Rows are deduplicated per provider + model, so the sum never
  counts one call twice.
- Samples have **no count cap**: every model keeps every call it has seen since the plugin started.
  A cap would quietly redefine the statistics as "the latest N" — a range that starts earlier, or a
  model busy enough to pass the cap in a day, would report only the tail of what was asked for.
- The token column's large number is the usage **inside the selected range** — input plus cache hits
  plus cache writes plus output — so it follows the date filter. Underneath, each figure gets its own
  line (`↑input` / `cache hits` / `cache writes` / `↓output`): one number per line, because sharing a
  line gets them truncated by the column width and the cache hits are the last thing to lose. The
  lifetime total (unaffected by the filter) and the sampled-call coverage live in the tooltip, and
  the column header sorts by the same range total the large number shows. Cached input is part of the
  input: DSH's `TokenUsage` reports `cacheReadTokens` / `cacheWriteTokens` separately from
  `inputTokens` (billed input = the three summed, see `packages/llm/llm/src/types.ts`), so summing
  only `inputTokens` drops the cache-hit portion entirely. A provider that never reports `usage` shows
  `—` rather than 0, which would read as "used nothing" instead of "not recorded". Samples persist to
  `dataDir/metrics.jsonl`, an append-only log (one JSON object per line, first line the snapshot of the
  legacy file) written by a dedicated worker thread, so the dashboard survives a restart and the host's
  single JS thread never re-serialises the whole history. The legacy full-rewrite `metrics.json` is
  migrated once (bytes wrapped, not re-serialised) and then left untouched; delete `metrics.jsonl` to
  clear the history. Older samples without token fields count as no data rather than 0.
- The dashboard remembers its sort: clicking a header (ascending, descending, then the default order)
  writes it to `settings.json`, so a page reload, another browser, or a host restart all come back to
  the same column and direction. A stored value this build does not recognize falls back to the
  default order instead of failing activation.
- The action bar above the table applies the current sort as routing priorities: pick the target group
  and a starting number, and every model **with samples** is numbered consecutively from it, in the
  order shown. Models without data are excluded and keep their existing priority.
- One-click speed test: every enabled model of the target group gets one minimal request through the
  real `llm.stream` (so the measurement also feeds the samples above). The run happens in the
  background while the dialog polls its progress every 1.5s, showing first-token latency and tokens/s
  under each model; only one run may be active at a time, because measuring in parallel would report
  queueing as first-token latency.
- Per-model speed test: every row has its own 测速 / *probe* button under the model name, measuring
  just that model. It ignores the group selector and, unlike the group run, also probes a model the
  group has disabled — checking whether a disabled model actually answers is exactly why you would
  click a single row.
- Restore failed models from the dashboard: a row that failed today gets a *恢复 / restore* button in
  the state column (clears that model's failure record only), and the action bar gets a
  *恢复本组失败 (N)* / *restore this group's failures (N)* button that clears the failures of the
  models in the selected group only — an unqualified `/failed/reset` clears every failure of the day,
  which would overreach into other groups.
- The concurrency cap is editable right on the dashboard: the 并发 / concurrency column's main value is
  an input box sharing the model row's submit logic (persisted per model, applying to every group): a
  positive integer sets it, empty or 0 follows `defaultConcurrency`. It is `type: 'text'` with
  `inputMode: 'numeric'` (40px, at most 3 digits) rather than a number box — the spinner arrows ate
  half the width of a two-digit value — and it submits on blur or Enter, never per keystroke. The cell has two lines: the input
  box on the first, the live `in-flight / effective cap` on the second — `in-flight (unlimited)` when
  no cap is set, so the cell still shows the current count instead of going blank — with the wait and
  queue detail trailing it. Side by side they did not fit: the input box took half of a 76px column and
  the reading that matters collapsed to an ellipsis.
- Remove from routing: the *移除 / remove* button under the model name drops that model from the group
  the row belongs to, leaving the other models and their priorities alone. It differs from
  *禁用 / disable*: disabling keeps the entry and only bars it from routing, while removing deletes the
  entry, and re-adding it later needs the ＋ on the model tab. A model in two groups appears as two
  rows, so removing it from routing means removing it from every row it has.
- Some failures are neither network nor account nor quota: the upstream rejected the request itself.
  The common case is input beyond the model's context window (`prompt is too long`,
  `CONTEXT_WINDOW_EXCEEDED`), which adapters usually class as `400` / `code: client`. Swapping
  credentials cannot change a context limit, retrying the same request reproduces the same
  rejection, and the model is not broken — only this one request is too large. The plugin
  recognizes the failure (machine code plus upstream wording), skips the account handoff, and
  routes to another model without marking the model failed for the day. Because it is not marked
  failed, a per-session list of "already rejected this round" keeps the next pick from choosing
  the same over-limit model again; the list clears once the switch succeeds. Ordering is still
  the retry plugin's call: if `llm-error-retry` has a rule for `400`, that request is retried to
  budget exhaustion before this plugin sees it.
- A model switch must not pause an active goal. `goal-round-driver` disarms the current goal on any
  `agent/error`, and switching models requires ending the turn with an error (the step selection is
  frozen at pre-step), so every failover would otherwise leave an active goal disarmed — shown as a
  paused goal. The plugin records the goal ref before switching (`phase=active && activation=armed`
  only) and calls `goals.resume()` before delivering the continuation. The recorded `revision` is a
  CAS guard: a goal edited, resumed, or completed meanwhile is left alone, and a goal the user paused
  is never revived. An absent goal service or a failed resume only logs; the continuation still runs.
- A `429` from codearts whose pool accounts are all merely `capped` switches models temporarily rather than restarting the account pool, because restarting would abort the requests that are still running.
- The dashboard tab (in both the settings page and the model dialog; polls every 3s while open) shows per-model time to first token and output speed (P50/P90), slot wait time, sample counts, live concurrency, and cooldown remaining.

## License

Apache-2.0
