/**
 * model-failover-manager — Client 浏览器半（DSH dynamic client bundle）。
 *
 * 1. 接管 composer 的模型选择位（conversation.input.model，priority -1 遮蔽原实现）：
 *    - 设置项 dialogMode 开启时，点击弹左右分区弹窗（左：提供商，右：模型）
 *    - 关闭时，紧凑下拉列表
 *    - 弹窗内含「路由分组」「数据看板」「失败模型」「错误重试」「免费渠道」页签；分组可绑定到当前会话
 * 2. 设置页「模型故障转移」：dialogMode 开关 + 分组 CRUD（含优先级）+ 失败模型恢复
 * 3. 数据看板：读 /metrics 展示每个模型的首字延迟、输出速度、并发占用与等槽，
 *    表头可点击排序（结果被记住）；并发上限在并发列直接改；模型行可单独测速、
 *    从路由移除，当日失败的行可恢复；排序顺眼时可按当前排序重设路由优先级，
 *    也能对整组一键测速。一行按「渠道 + 模型」去重、副行列出所属的全部分组；
 *    测速跑完立即回刷历史列，行内副行写明本次实测的实际路由与耗时。
 *
 * 数据来自 Host 半的 /api/model-failover 接口。
 */
window.__ModuleLoader__.load({
  id: 'model-failover-manager',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    // react-dom 是 baseline 平台模块；弹窗必须 portal 到 document.body，
    // 否则会被 composer 席位（position: sticky; z-index: 7）的层叠上下文困住，
    // 右侧栏等更高层级会盖住它。
    var ReactDOM = require('react-dom')
    var createPortal = ReactDOM.createPortal
    var e = React.createElement
    var API = '/api/model-failover'
    // dsh-llm-error-retry 的界面与配置 API 都挂在这个前缀上（同源，相对路径即可）。
    var RETRY_UI = '/llm-error-retry'
    // 全屏弹框把页签拆出来渲染（横滑一条），所以页签文案集中在这里，
    // 桌面态的 tabsBar 与全屏态共用同一组 id 与顺序。
    var TAB_LABELS = [
      { id: 'models', label: '模型' },
      { id: 'groups', label: '路由分组' },
      { id: 'dashboard', label: '数据看板' },
      { id: 'failed', label: '失败模型' },
      { id: 'retry', label: '错误重试' },
      { id: 'channels', label: '免费渠道' },
      { id: 'lan', label: '局域网' },
    ]

    /** 触发按钮上的系统标记：验收时一眼确认页面跑的是这一版 */
    var BUILD_MARK = 'fsv5' // fsv5：并发输入框改成「本地草稿 + 失焦/回车才提交」，四入口（模型页签 / 分组页签 / 分组编辑 / 看板）读数走同一把尺子（concStateOf：Host 的 concurrencyExplicit 优先，旧 Host 才扫表并与生效值对账）；旧 Host 的兜底扫描先按严格渠道身份、同一渠道内优先认归一化写法那条键，不再跨渠道或翻回旧写法

    // 肉眼验收用：把 false 改成 true，桌面浏览器里也按手机全屏排布，
    // 不必开设备模拟器就能对着 390px 宽的面板截图。
    var FORCE_NARROW = false

    /* ------------------------------------------------------------ styles -- */
    // 只用 ui-theme 已定义的 --dsw-alias-* token，不写硬编码兜底色：
    // 兜底色会在另一套主题下与宿主界面脱节（浅色主题上出现深色块）。
    var S = {
      triggerName: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      /**
       * 输入框里的模型标签现在不是一个按钮，而是「供应商名」「模型名」两段按钮
       * 加中间的看板按钮：一个 <button> 里不能嵌 <button>，所以外层换成 div。
       * 宽度上限沿用原来的 45cqw，超宽时由两段各自的省略号收尾。
       */
      triggerLabel: {
        display: 'flex', alignItems: 'center', gap: '4px',
        minWidth: 0, maxWidth: 'min(360px, 45cqw)', height: '28px',
        padding: '0 4px 0 8px',
      },
      triggerPart: {
        display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0,
        height: '100%', padding: 0, border: 'none', background: 'transparent',
        borderRadius: 'var(--dsw-radius-sm)', outline: 'none',
        color: 'var(--dsw-alias-label-secondary)', fontSize: '13px', lineHeight: '20px',
        cursor: 'pointer', fontFamily: 'inherit',
      },
      /** 看板入口按钮：点一下直接打开数据看板页签 */
      chartBtn: {
        flex: '0 0 auto', width: '24px', height: '24px', display: 'inline-flex',
        alignItems: 'center', justifyContent: 'center', padding: 0,
        border: 'none', borderRadius: 'var(--dsw-radius-sm)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer', outline: 'none',
      },
      /** 看板图标：三根柱子，跟随按钮文字颜色 */
      chartIcon: { display: 'inline-flex', alignItems: 'flex-end', gap: '1.5px', height: '11px' },
      chartBar: { width: '2.5px', borderRadius: '1px', background: 'currentColor' },
      // 供应商名：先于模型名被压缩，但设了 maxWidth 保证长名也不会把模型名挤没
      triggerProvider: {
        flexShrink: 1000, minWidth: 0, maxWidth: '132px',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-caption)',
      },
      badge: {
        flex: '0 0 auto', fontSize: '10px', padding: '0 5px', lineHeight: '14px',
        borderRadius: '7px', background: 'var(--dsw-alias-state-business-tertiary)',
        color: 'var(--dsw-alias-state-business-primary)',
      },
      // ---- 全屏（手机）弹框：同一套面板换成纵向排布 ----
      // 提供商从左栏变成横向一排胶囊：手机上纵向每多一栏就少一栏给内容。
      dialogHeadFs: { display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 10px' },
      iconBtn: {
        flex: '0 0 auto', width: '32px', height: '32px', display: 'inline-flex',
        alignItems: 'center', justifyContent: 'center', padding: 0,
        border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-sm)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        fontSize: '15px', lineHeight: 1, cursor: 'pointer',
      },
      chips: {
        display: 'flex', gap: '6px', overflowX: 'auto', overflowY: 'hidden',
        padding: '8px 10px', flexShrink: 0, scrollbarWidth: 'thin',
        borderBottom: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-base)',
      },
      // 全屏（手机）时提供商的搜索框：压在胶囊条上方那一行里，与胶囊条同一块底色
      fsProviderBar: {
        flexShrink: 0, background: 'var(--dsw-alias-bg-base)',
      },
      fsProviderSearch: { padding: '8px 10px 0' },
      chip: {
        flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', gap: '4px',
        padding: '5px 10px', borderRadius: '999px', whiteSpace: 'nowrap',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)', fontSize: '12px', cursor: 'pointer',
      },
      chipActive: {
        background: 'var(--dsw-alias-state-business-tertiary)',
        borderColor: 'var(--dsw-alias-state-business-primary)',
        color: 'var(--dsw-alias-state-business-primary)', fontWeight: 600,
      },
      // 胶囊上的计数与左栏里的角标共用一套视觉，这里只把从右推开的 margin 去掉
      chipCount: { fontSize: '10px', color: 'var(--dsw-alias-label-dimmed)' },
      tabsFs: {
        display: 'flex', gap: '2px', padding: '4px 6px 0', flexShrink: 0,
        overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'none',
        borderBottom: '1px solid var(--dsw-alias-border-l2)',
      },
      tabFs: { flex: '0 0 auto', padding: '6px 10px' },
      overlay: {
        position: 'fixed', inset: 0, zIndex: 1200, display: 'flex',
        alignItems: 'center', justifyContent: 'center',
        background: 'var(--dsw-alias-bg-mask-1)',
        backdropFilter: 'var(--dsw-mask-blur)', WebkitBackdropFilter: 'var(--dsw-mask-blur)',
      },
      // 宽度给到 860：右栏在看板页签要放 6 列数值表，720 时模型名只剩 40px
      dialog: {
        display: 'flex', flexDirection: 'column', width: 'min(94vw, 860px)',
        height: 'min(84vh, 600px)', borderRadius: 'var(--dsw-radius-md)', overflow: 'hidden',
        background: 'var(--dsw-alias-bg-layer-2)',
        boxShadow: 'var(--dsw-elevation-prominent)',
        color: 'var(--dsw-alias-label-primary)',
      },
      dialogHead: {
        display: 'flex', alignItems: 'center', gap: '8px',
        padding: '10px 14px', borderBottom: '1px solid var(--dsw-alias-border-l2)',
      },
      dialogTitle: { fontSize: '13px', fontWeight: 600, flex: 1, color: 'var(--dsw-alias-label-primary)' },
      body: { display: 'flex', flex: 1, minHeight: 0 },
      left: {
        width: '184px', flexShrink: 0, display: 'flex', flexDirection: 'column',
        borderRight: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-base)',
      },
      leftTitle: { padding: '8px 12px 4px', fontSize: '11px', color: 'var(--dsw-alias-label-caption)', letterSpacing: '.4px' },
      // 左栏的提供商搜索框：窄栏里只放一行，框占满、清除按钮贴在右边
      leftSearch: { padding: '0 8px 6px', flexShrink: 0 },
      providerSearchRow: { display: 'flex', alignItems: 'center', gap: '4px' },
      providerSearchInput: {
        flex: '1 1 auto', minWidth: 0, boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 'var(--dsw-radius-sm)', padding: '4px 8px', fontSize: '12px',
        color: 'var(--dsw-alias-label-primary)', outline: 'none',
      },
      providerSearchClear: {
        flex: '0 0 auto', width: '18px', height: '18px', display: 'inline-flex',
        alignItems: 'center', justifyContent: 'center', padding: 0,
        border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-sm)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        fontSize: '11px', lineHeight: 1, cursor: 'pointer',
      },
      leftList: { flex: 1, overflowY: 'auto', padding: '0 6px 8px' },
      providerRow: {
        display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 8px',
        borderRadius: 'var(--dsw-radius-sm)', fontSize: '13px', cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)',
      },
      providerActive: {
        background: 'var(--dsw-alias-state-business-tertiary)',
        color: 'var(--dsw-alias-state-business-primary)', fontWeight: 600,
      },
      count: { marginLeft: 'auto', fontSize: '10px', color: 'var(--dsw-alias-label-dimmed)' },
      right: { flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 },
      tabs: { display: 'flex', gap: '2px', padding: '6px 10px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' },
      tab: {
        padding: '5px 12px', fontSize: '12px', border: 'none', background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer',
        borderRadius: 'var(--dsw-radius-sm) var(--dsw-radius-sm) 0 0',
      },
      tabActive: { background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
      pane: { flex: 1, overflowY: 'auto', padding: '6px 10px 10px', minHeight: 0 },
      search: {
        width: '100%', boxSizing: 'border-box', margin: '6px 0',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 'var(--dsw-radius-sm)', padding: '5px 9px', fontSize: '12px',
        color: 'var(--dsw-alias-label-primary)', outline: 'none',
      },
      modelRow: {
        display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 8px',
        borderRadius: 'var(--dsw-radius-sm)', fontSize: '13px', cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)',
      },
      modelCurrent: {
        background: 'var(--dsw-alias-state-business-tertiary)',
        color: 'var(--dsw-alias-state-business-primary)', fontWeight: 600,
      },
      modelFailed: { opacity: .45, textDecoration: 'line-through', cursor: 'not-allowed' },
      tag: {
        fontSize: '10px', padding: '1px 6px', borderRadius: '4px',
        background: 'var(--dsw-alias-interactive-bg-hover-danger)',
        color: 'var(--dsw-alias-state-error-primary)',
        // 固定宽度列里必须能收窄，否则长标签会把整列挤宽
        maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      hint: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', padding: '6px 2px' },
      // 错误重试页签：状态栏 + 内嵌的重试插件配置页
      retryPane: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 },
      retryBar: {
        display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 10px',
        fontSize: '11px', color: 'var(--dsw-alias-label-caption)',
        borderBottom: '1px solid var(--dsw-alias-border-l2)',
      },
      retryFrame: { flex: 1, width: '100%', border: 'none', minHeight: 0, background: 'var(--dsw-alias-bg-layer-2)' },
      // 免费渠道页签：卡片列表 + 安装按钮
      channelPane: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '10px 2px', overflowY: 'auto', flex: 1, minHeight: 0 },
      channelCard: {
        display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px 12px',
        border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-md)',
      },
      channelHead: { display: 'flex', alignItems: 'center', gap: '8px' },
      channelTitle: { fontSize: '13px', fontWeight: 600 },
      channelFact: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 },
      channelActions: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      channelOk: { fontSize: '11px', color: 'var(--dsw-alias-state-business-primary)' },
      channelWarn: { fontSize: '11px', color: 'var(--dsw-alias-state-warn-label)' },
      channelError: { fontSize: '11px', color: 'var(--dsw-alias-state-error-primary)' },
      // 局域网页签：顶部总开关 + 端口，下面每条路由一张卡（别名、开关、地址、最近请求）
      lanPane: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '10px 2px', overflowY: 'auto', flex: 1, minHeight: 0 },
      lanBar: {
        display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
        padding: '8px 12px', border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-1)',
      },
      lanAddr: {
        fontFamily: 'var(--dsw-alias-font-family-mono, monospace)', fontSize: '12px',
        color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all',
      },
      lanRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      lanAlias: {
        width: '160px', boxSizing: 'border-box', fontSize: '12px', padding: '3px 8px',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-sm)', outline: 'none',
      },
      lanPort: {
        width: '80px', boxSizing: 'border-box', fontSize: '12px', padding: '3px 8px',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-sm)', outline: 'none',
      },
      btn: {
        padding: '3px 10px', fontSize: '11px', cursor: 'pointer',
        border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-sm)', background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
      },
      btnPrimary: {
        padding: '3px 10px', fontSize: '11px', cursor: 'pointer', border: 'none',
        borderRadius: 'var(--dsw-radius-sm)', background: 'var(--dsw-alias-button-primary-fill)',
        color: 'var(--dsw-alias-label-primary-foreground)', fontWeight: 600,
      },
      btnDanger: {
        padding: '3px 10px', fontSize: '11px', cursor: 'pointer',
        border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-sm)', background: 'transparent',
        color: 'var(--dsw-alias-state-error-primary)',
      },
      groupCard: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '10px', padding: '10px 12px', marginBottom: '8px',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      groupHead: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
      chip: {
        flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', gap: '4px',
        padding: '5px 10px', borderRadius: '999px', whiteSpace: 'nowrap',
        background: 'var(--dsw-alias-bg-layer-3)',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-label-secondary)',
      },
      /**
       * 当日失败：压暗 + 删除线 + 灰字。
       *
       * 与「禁用」用不同的视觉语言——失败是「今天别再选它」，禁用是「永远别选它」，
       * 两者都不参与路由，但恢复方式完全不同（等日界线/手动恢复 vs 手动启用）。
       */
      chipFailed: {
        opacity: .45,
        color: 'var(--dsw-alias-label-tertiary)',
        textDecoration: 'line-through',
      },
      /** 用户显式禁用的模型块：不做删除线（那不是失败），只压暗 + 虚线边 */
      modalBg: {
        position: 'fixed', inset: 0, zIndex: 1300, display: 'flex',
        alignItems: 'center', justifyContent: 'center',
        background: 'var(--dsw-alias-bg-mask-1)',
        backdropFilter: 'var(--dsw-mask-blur)', WebkitBackdropFilter: 'var(--dsw-mask-blur)',
      },
      modal: {
        width: 'min(92vw, 560px)', maxHeight: '82vh', overflow: 'auto',
        borderRadius: 'var(--dsw-radius-md)', padding: '18px 20px',
        background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)',
        boxShadow: 'var(--dsw-elevation-prominent)',
      },
      input: {
        width: '100%', boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 'var(--dsw-radius-sm)', padding: '5px 9px', fontSize: '12px',
        color: 'var(--dsw-alias-label-primary)', outline: 'none',
      },
      prio: {
        width: '46px', textAlign: 'center', background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: '4px', padding: '2px 4px', fontSize: '11px',
        color: 'var(--dsw-alias-label-primary)', outline: 'none',
      },
      row: { display: 'flex', alignItems: 'center', gap: '6px', padding: '3px 0', color: 'var(--dsw-alias-label-primary)' },
      foot: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '14px' },
      settingsRoot: { fontSize: '13px', lineHeight: 1.6, padding: '16px 20px 24px', maxWidth: '760px', color: 'var(--dsw-alias-label-primary)' },
      settingsTitle: { fontSize: '15px', fontWeight: 600, margin: '0 0 2px', color: 'var(--dsw-alias-label-primary)' },
      settingsSub: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', margin: '0 0 12px' },
      toggleRow: { display: 'flex', alignItems: 'center', gap: '10px', padding: '8px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)', marginBottom: '14px' },
      toggle: {
        boxSizing: 'border-box', width: '36px', height: '20px', borderRadius: '999px',
        border: 'none', cursor: 'pointer', padding: '2px', position: 'relative',
        background: 'var(--dsw-alias-border-l3)', flexShrink: 0,
      },
      toggleOn: { background: 'var(--dsw-alias-brand-primary)' },
      toggleKnob: {
        display: 'block', width: '16px', height: '16px', borderRadius: '50%',
        background: 'var(--dsw-alias-switch-thumb)', transition: 'transform 120ms ease',
      },
      toggleKnobOn: { transform: 'translateX(16px)', background: 'var(--dsw-alias-label-primary-foreground)' },
      addBtn: {
        flex: '0 0 auto', width: '20px', height: '20px', lineHeight: '18px', textAlign: 'center',
        padding: 0, fontSize: '13px', cursor: 'pointer',
        border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: '4px',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
      },
      /** 模型行上的「所属分组」徽标：数量可能多，需要截断 */
      groupTag: {
        flex: '0 1 auto', minWidth: 0, maxWidth: '140px',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        fontSize: '10px', lineHeight: '15px', padding: '0 6px', borderRadius: '4px',
        background: 'var(--dsw-alias-state-business-tertiary)',
        color: 'var(--dsw-alias-state-business-primary)',
      },
      /** 模型行上的并发上限输入：贴着分组徽标，只对已入组的模型显示 */
      modelConcWrap: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: '3px' },
      // 宽 46px：输入框已经换成 type=text + inputMode=numeric（见各处的并发 input），
      // 不再有吃掉约 14px 的上下箭头，46px 足够放下 3 位数字与内边距。
      modelConcInput: {
        width: '46px', textAlign: 'center', boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-base)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: '4px', padding: '1px 2px', fontSize: '11px',
        color: 'var(--dsw-alias-label-primary)', outline: 'none',
        fontVariantNumeric: 'tabular-nums',
      },
      modelConcLabel: { fontSize: '10px', opacity: .55, whiteSpace: 'nowrap' },
      /* ---- 路由分组页签：页眉 / 模型行（与编辑弹窗共用一套） ---- */
      groupBarTop: { display: 'flex', alignItems: 'center', gap: '8px', padding: '2px 0 6px', flexWrap: 'wrap' },
      groupBarMeta: { fontSize: '11px', color: 'var(--dsw-alias-label-caption)', fontVariantNumeric: 'tabular-nums' },
      groupTitle: { fontWeight: 600, fontSize: '13px', color: 'var(--dsw-alias-label-primary)' },
      groupHeadActions: { marginLeft: 'auto', display: 'flex', gap: '4px', flexShrink: 0 },
      groupModels: { display: 'flex', flexDirection: 'column', gap: '5px', marginTop: '6px' },
      groupEmptyRow: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', padding: '8px 2px' },
      emptyBox: {
        fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', padding: '12px 8px',
        border: '1px dashed var(--dsw-alias-border-l2)', borderRadius: '8px',
        textAlign: 'center', margin: '4px 0 6px',
      },
      /** 页眉上的小圆角标签：模型数 / 模式 / 绑定状态 / 失败与限流 */
      pill: {
        flex: '0 0 auto', fontSize: '10px', lineHeight: '15px', padding: '0 6px',
        borderRadius: '999px', whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-tertiary)', background: 'var(--dsw-alias-bg-layer-3)',
      },
      pillMode: { color: 'var(--dsw-alias-label-secondary)' },
      /** 页眉上的选择模式下拉：直接改成胶囊样式，避免再套一层背景 */
      groupModeSel: {
        flex: '0 0 auto', height: '17px', padding: '0 3px', cursor: 'pointer',
        fontSize: '10px', lineHeight: '15px', outline: 'none',
        borderRadius: '999px', color: 'var(--dsw-alias-label-secondary)',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-3)',
      },
      pillAccent: {
        color: 'var(--dsw-alias-state-business-primary)',
        background: 'var(--dsw-alias-state-business-tertiary)', fontWeight: 600,
      },
      pillWarn: {
        color: 'var(--dsw-alias-state-warn-label)',
        background: 'var(--dsw-alias-state-warn-tertiary)',
      },
      /**
       * 一个模型 = 一行。左身份（序号 + 名称 + 渠道/强度/时段）、中指标（优先级 /
       * 权重 / 并发 + 进行中）、右操作（上下移 / 失败 / 禁用 / 移出）。
       * flex + wrap：桌面一行排开，手机上指标与操作自动折到下一行。
       */
      mRow: {
        display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
        padding: '6px 9px', borderRadius: '8px', boxSizing: 'border-box',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      /** 当日失败：压暗（不再用删除线，失败由行内红字标签说明） */
      mRowFailed: { opacity: .55 },
      mRowOff: { opacity: .62, borderStyle: 'dashed' },
      mRank: {
        flex: '0 0 auto', width: '20px', height: '20px', borderRadius: '6px',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        fontSize: '10px', fontWeight: 600, fontVariantNumeric: 'tabular-nums',
        background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-tertiary)',
      },
      /** 排第一的候选是默认首选，序号徽标给它品牌色 */
      mRankLead: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)' },
      mIdent: { flex: '1 1 150px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '1px' },
      mName: {
        fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      mMeta: {
        display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap',
        minWidth: 0, fontSize: '10.5px', color: 'var(--dsw-alias-label-tertiary)',
        fontVariantNumeric: 'tabular-nums',
      },
      /** 副行里的「供应商/模型」：唯一可伸缩的一段，太长就省略，把位置让给闸门标签 */
      mMetaId: { minWidth: 0, flex: '0 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      /**
       * 时间闸门行：独占本行第二行，**整行宽**——行尾要放得下状态标签（已禁用）。
       * 行首一枚 ⏱ 图标（与「编辑」弹窗里那个按钮同一个字形），后面是可点的摘要（最宽 80%），
       * 行尾靠右留给状态标签。全灰、无边框、无底色：摘要里已写着「仅 …」「禁用 …」，
       * 再上色比模型名还抢眼。
       */
      mGateRow: {
        flex: '1 1 100%', width: '100%', maxWidth: '100%', boxSizing: 'border-box',
        display: 'flex', alignItems: 'flex-start', gap: '4px', minWidth: 0,
      },
      /** 行首的闸门图标：与编辑弹窗里的 ⏱ 按钮同尺寸同字形，点它开配置页 */
      mGateIcon: {
        flex: '0 0 auto', padding: '0 3px', fontSize: '11px', lineHeight: '15px',
        cursor: 'pointer', color: 'var(--dsw-alias-label-tertiary)',
        background: 'transparent', border: 'none', borderRadius: '3px',
        fontFamily: 'inherit',
      },
      /** 闸门摘要本体：可点、可换行，文字压灰一档；宽度上限仍是整行的 80% */
      mGate: {
        flex: '0 1 80%', maxWidth: '80%', minWidth: 0, padding: '0 2px',
        fontSize: '10px', lineHeight: '1.5',
        color: 'var(--dsw-alias-label-tertiary)', background: 'transparent',
        border: 'none', borderRadius: '3px', cursor: 'pointer', textAlign: 'left',
        fontFamily: 'inherit', whiteSpace: 'normal', wordBreak: 'break-word',
      },
      /** 闸门行尾的状态标签：靠右贴边（marginLeft auto），与摘要同一行 */
      mGateTag: { flex: '0 0 auto', marginLeft: 'auto', alignSelf: 'flex-start' },
      mFlags: { flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' },
      mFields: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      mField: { display: 'inline-flex', alignItems: 'center', gap: '3px', cursor: 'default' },
      mFieldLabel: { fontSize: '9.5px', opacity: .55, whiteSpace: 'nowrap' },
      mRead: { fontSize: '10px', opacity: .6, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      mActions: { display: 'inline-flex', alignItems: 'center', gap: '2px', marginLeft: 'auto', flexShrink: 0 },
      mBtn: {
        padding: '1px 5px', fontSize: '10px', lineHeight: '15px', cursor: 'pointer',
        border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: '4px',
        background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap',
      },
      mBtnOn: {
        color: 'var(--dsw-alias-state-warn-primary)', borderColor: 'var(--dsw-alias-state-warn-primary)', fontWeight: 600,
      },
      mBtnDanger: { color: 'var(--dsw-alias-state-error-primary)', borderColor: 'transparent' },
      mIcon: { padding: '0 4px', fontSize: '11px', lineHeight: '15px' },
      mIconOff: { opacity: .25, cursor: 'default' },
      /* ---- 路由分组编辑弹窗 ---- */
      modalWide: {
        width: 'min(94vw, 880px)', maxHeight: '86vh', overflow: 'auto',
        borderRadius: 'var(--dsw-radius-md)', padding: '16px 20px 14px',
        background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)',
        boxShadow: 'var(--dsw-elevation-prominent)',
      },
      editHead: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' },
      formGrid: { display: 'flex', gap: '10px', flexWrap: 'wrap' },
      field: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 },
      fieldLabel: { fontSize: '10px', color: 'var(--dsw-alias-label-caption)' },
      modeHint: { fontSize: '10.5px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)', margin: '4px 0 0' },
      secHead: {
        display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
        margin: '12px 0 6px', paddingTop: '10px',
        borderTop: '0.5px solid var(--dsw-alias-border-l1)',
      },
      secTitle: { fontSize: '11.5px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' },
      secCount: { fontSize: '10px', color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' },
      secTools: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
      pickList: {
        border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: '8px',
        padding: '3px', maxHeight: '170px', overflowY: 'auto',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      pickRow: {
        display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 7px',
        borderRadius: '6px', fontSize: '12px', cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)',
      },
      pickAdd: { marginLeft: 'auto', fontSize: '11px', opacity: .45, flexShrink: 0 },
      addMenu: {
        margin: '2px 0 6px 12px', padding: '4px 6px',
        border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-sm)',
        background: 'var(--dsw-alias-bg-layer-3)',
      },
      addMenuItem: {
        padding: '4px 6px', fontSize: '12px', cursor: 'pointer', borderRadius: '4px',
        color: 'var(--dsw-alias-label-primary)',
      },
      groupBar: {
        display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 0 6px',
      },
      groupBarLabel: { fontSize: '11px', color: 'var(--dsw-alias-label-caption)', flexShrink: 0 },
      select: {
        flex: 1, minWidth: 0, boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 'var(--dsw-radius-sm)', padding: '4px 8px', fontSize: '12px',
        color: 'var(--dsw-alias-label-primary)', outline: 'none', cursor: 'pointer',
      },
      /* ---- 数据看板：div 网格表格（本文件不引入任何表格库） ---- */
      metricsHead: {
        display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
        padding: '2px 0 8px',
      },
      /** 指标说明的折叠开关：文字按钮，常驻一行，不跟表格抢注意力 */
      helpToggle: {
        background: 'none', border: 'none', padding: '0 2px 6px', cursor: 'pointer',
        textAlign: 'left', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)',
      },
      helpToggleOn: { color: 'var(--dsw-alias-label-secondary)' },
      metricsNote: {
        fontSize: '11px', lineHeight: '1.6', color: 'var(--dsw-alias-label-tertiary)',
        padding: '0 2px 8px',
      },
      /** 日期筛选条：日期输入 + 快捷区间（区间合计已移到操作条右侧） */
      metricsFilter: {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap',
        padding: '0 2px 8px',
      },
      /** 「区间总 token」/「实时总并发」共用的标签与大数：两个块同款观感 */
      metricsRangeTotalLabel: {
        fontSize: '11px', opacity: .6, flexShrink: 0,
      },
      metricsRangeTotalNum: {
        fontVariantNumeric: 'tabular-nums', fontSize: '13px', fontWeight: 600,
        letterSpacing: '-.2px', color: 'var(--dsw-alias-label-primary)',
      },
      /** 实时总并发块：与区间合计同款观感。它落在操作条右侧的 auto 容器里，
       *  由外层容器把整组顶到右侧，自身不设 marginLeft。 */
      metricsLiveConc: {
        display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0,
        padding: '2px 9px',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 'var(--dsw-radius-sm)',
        background: 'var(--dsw-alias-bg-layer-2)',
      },
      /** 操作条：分组选择 + 优先级设置按钮 + 恢复失败，右侧是区间合计 / 实时总并发 / 一键测速 */
      metricsActions: {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap',
        padding: '6px 8px', marginBottom: '6px',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-sm)',
        background: 'var(--dsw-alias-bg-layer-2)',
      },
      metricsDate: {
        boxSizing: 'border-box', flex: '0 0 auto',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 'var(--dsw-radius-sm)', padding: '2px 6px', fontSize: '11px',
        color: 'var(--dsw-alias-label-primary)', outline: 'none',
      },
      metricsTable: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-sm)', overflow: 'hidden',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      // 模型列拿掉 nowrap：provider/model 太长时折行而不是被省略号吃掉
      // 七列：模型 / token / 首字 / 速度 / 成功率 / 并发 / 状态。状态列固定宽，否则「当日失败 +
      // 错误码」会把 auto 列撑宽、把模型列从 308px 压到 248px，整张表看着就乱了。
      // 并发列 96px：上行输入框，下行「N/上限」加等槽时间与等槽位数。再窄末尾就会被
      // 省略号吃掉，而那一段正是要看的数。
      // token 列 100px：主行大字（如 279.9B）与副行「90.0% ▾」都放得下，副行已不再
      // 带「缓存命中率」文字标签，不必为旧文案留宽。
      // 成功率列 42px：只放「98.5%」加副行「166/168」，两个都放得下。
      // 状态列 120px：副行要同时放下错误码与「恢复」按钮（错误码截断，完整报错走悬停）。
      metricsRow: {
        display: 'grid',
        gridTemplateColumns: 'minmax(120px, 1fr) 100px 66px 82px 42px 96px 120px',
        alignItems: 'center', gap: '8px', padding: '6px 10px',
        borderTop: '0.5px solid var(--dsw-alias-border-l1)',
        fontSize: '12px', color: 'var(--dsw-alias-label-primary)',
      },
      metricsRowHead: {
        borderTop: 'none',
        fontSize: '10px', letterSpacing: '.3px',
        color: 'var(--dsw-alias-label-caption)',
        background: 'var(--dsw-alias-bg-layer-3)',
      },
      // 行级压暗要留住编辑能力：并发列是输入框，压太狠会看着像禁用
      metricsRowFailed: { opacity: .6 },
      metricsRowDisabled: { opacity: .7 },
      metricsCell: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      // 数值列的两行写法：主值 + 淡色副值（P90、样本、等槽）。并成一列是为了
      // 让出宽度给模型名——两行文本比两列数字窄得多。
      metricsNumCell: {
        minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-end',
        gap: '1px', lineHeight: '1.3',
      },
      metricsNumMain: {
        fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
        overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%',
      },
      metricsNumSub: {
        fontSize: '10px', opacity: .55, fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%',
      },
      // token 列副行（缓存命中率百分比）：是个按钮——触屏上没有悬停，点了才展开明细。
      metricsNumSubBtn: {
        fontSize: '10px', opacity: .55, fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%',
        padding: 0, border: 'none', background: 'transparent', cursor: 'pointer',
        textAlign: 'right', color: 'inherit', fontFamily: 'inherit',
      },
      // 展开后的明细：区间内用量的四个拆分，一行一个数。
      metricsNumDetail: {
        display: 'flex', flexDirection: 'column', alignItems: 'flex-end',
        gap: '1px', marginTop: '2px',
      },
      metricsNumDetailLine: {
        fontSize: '10px', opacity: .6, fontVariantNumeric: 'tabular-nums',
        lineHeight: '1.35', whiteSpace: 'nowrap',
      },
      // token 列的大字：比同表其它主值大一档（15px 对 12px），它是看板上最常被
      // 拿来横向比的一个数。字号只加在这里，其它列保持安静。
      metricsNumBig: { fontSize: '15px', fontWeight: 600, letterSpacing: '-.2px' },
      // 模型名：允许折行（break-word 兜住没有空格的长 id）
      metricsCellModel: { minWidth: 0, whiteSpace: 'normal', wordBreak: 'break-word', lineHeight: '1.35' },
      // 全屏（手机）时模型列宽固定，名字最多占 3 行：3 行 × 13px × 1.35 ≈ 53px。
      // 用 -webkit-line-clamp 而不是写死高度——两行的名字不占满三行。
      metricsModelClamp: {
        display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 3,
        overflow: 'hidden', wordBreak: 'break-word',
      },
      metricsTagCell: {
        minWidth: 0, display: 'flex', flexDirection: 'column',
        alignItems: 'flex-start', gap: '1px', lineHeight: '1.3',
      },
      // 状态列的副行：错误码占满剩余宽度（截断显示，悬停给完整报错）。
      metricsErrCode: {
        minWidth: 0, width: '100%', maxWidth: '100%', fontSize: '10px', fontFamily: 'monospace',
        opacity: .75, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      },
      // 状态标签与「恢复」按钮同一行：按钮紧跟在「当日失败」标签后面，
      // 副行留给错误码——两者挤在一行会把错误码挤成省略号。
      metricsTagLine: {
        minWidth: 0, maxWidth: '100%', display: 'flex', alignItems: 'center', gap: '4px',
      },
      metricsModel: { fontWeight: 600 },
      metricsSub: { fontSize: '10px', opacity: .6, marginTop: '1px', whiteSpace: 'normal', wordBreak: 'break-word' },
      // 模型名下的副行：分组名靠左，单模型「测速」按钮靠右。看板只有七列，
      // 再加一列会把模型列压到看不清 provider，所以按钮挂在这一行上。
      metricsSubLine: {
        display: 'flex', alignItems: 'center', gap: '6px', marginTop: '1px', minWidth: 0,
      },
      metricsSubText: {
        minWidth: 0, fontSize: '10px', opacity: .6,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      // 单模型测速：比操作条里的「一键测速」小一档，它只是这一行的动作
      metricsProbeBtn: {
        flexShrink: 0, marginLeft: 'auto', cursor: 'pointer',
        padding: '0 6px', fontSize: '10px', lineHeight: '15px',
        border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-sm)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
      },
      // 行内的次级动作（从路由移除、恢复失败）：与测速按钮同一套观感，但不带
      // marginLeft:auto——它左边还有分组名，贴住即可。
      metricsMiniBtn: {
        flexShrink: 0, cursor: 'pointer',
        padding: '0 5px', fontSize: '10px', lineHeight: '15px',
        border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-sm)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
      },
      // 并发列的上行：上限输入框独占，进行中与上限的读数在下行。
      // 改上限不必切到「模型」页签，提交逻辑与那边共用同一份（按模型持久化，
      // 对所有分组生效）。
      metricsConcEdit: {
        display: 'flex', alignItems: 'center', justifyContent: 'flex-end',
        gap: '4px', width: '100%',
      },
      // 并发副行：放的是实时数字，不能像 P90 那样淡到只剩暗示；但它仍是副行，
      // 字号只到 11px、透明度只到 .7，不该盖过上面的输入框。
      metricsConcSub: {
        fontSize: '11px', opacity: .7, fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%',
      },
      // 宽 40px：改成 type=text + inputMode=numeric 后没有上下箭头占位，3 位数（999）
      // 连同 2px 内边距刚好放得下；再宽会把副行「进行中 / 上限」挤成省略号。
      metricsConcInput: {
        width: '40px', textAlign: 'center', boxSizing: 'border-box', flexShrink: 0,
        background: 'var(--dsw-alias-bg-base)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: '4px', padding: '1px 2px', fontSize: '11px',
        color: 'var(--dsw-alias-label-primary)', outline: 'none',
        fontVariantNumeric: 'tabular-nums',
      },
      // 表头按钮：整格可点，▲/▼ 指示当前排序列与方向
      metricsSortBtn: {
        background: 'none', border: 'none', padding: 0, margin: 0, font: 'inherit',
        color: 'inherit', cursor: 'pointer', minWidth: 0, textAlign: 'left',
        display: 'flex', alignItems: 'center', gap: '2px', overflow: 'hidden',
      },
      metricsSortBtnNum: { justifyContent: 'flex-end' },
      metricsSortBtnOn: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
      metricsSortMark: { fontSize: '9px', lineHeight: 1, flexShrink: 0 },
      mono: { fontFamily: 'var(--dsw-alias-font-family-mono, monospace)' },
      // 并发列：显式配置输入框 + 生效上限
    }

    /* ------------------------------------------------- 手机版全屏弹框 -- */
    // 主弹窗是 860×600 的左右分区，手机上放不下：dy 不到 600、dx 不到 860，
    // 左栏吃掉 184px 后右栏只剩一百多像素。这里改成整个视口一块面板——
    // 提供商变成横向一排可横滑的胶囊，页签一行横滑；相当于一次「换行」而不是
    // 缩小字号，390px 宽下按钮与行高照旧。
    //
    // 窄屏用视口宽度、触屏用指针精度，两者分开判（与 dsh-responsive-ui 一致）：
    // 桌面把窗口拖窄同样按全屏排，触屏平板横过来照样把输入框升到 16px。
    var FULLSCREEN_QUERY = '(max-width: 640px)'
    var TOUCH_QUERY = '(pointer: coarse)'

    function queryMatches(query) {
      return !!(window.matchMedia && window.matchMedia(query).matches)
    }

    /**
     * 主指针是否不精确（触屏）。给模块级组件用：它们拿不到选择位的排布结果，
     * 只在渲染时问一次，不需要订阅。
     */
    function isCoarsePointer() {
      return queryMatches(TOUCH_QUERY)
    }

    /** 订阅一个媒体查询；只返回答案，不往 state 里镜像（渲染期派生，见客户端规则 4）。 */
    function useMediaQuery(query) {
      var answerPair = React.useState(function () { return queryMatches(query) })
      var answer = answerPair[0]; var setAnswer = answerPair[1]
      React.useEffect(function () {
        var list = window.matchMedia(query)
        setAnswer(list.matches)
        function onChange(ev) { setAnswer(ev.matches) }
        list.addEventListener('change', onChange)
        return function () { list.removeEventListener('change', onChange) }
      }, [query])
      return answer
    }

    /** 整屏弹框时贴在顶栏、包住编辑区滚动的那块区域 */
    function sheetArea(style) {
      return Object.assign({ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }, style)
    }

    /**
     * 一个弹框要用的排布。纯函数，按当前视口算：
     *   fullscreen  面板铺满视口（窄屏；也用于肉眼验收时传 forceNarrow）
     *   dy / dx     面板高度、宽度——用它决定列表留几行（全屏后 vh 变大，固定 px 太浪费）
     *   touch       主指针不精确：hover 效果一律不挂，输入框走 16px 下限
     *   forceNarrow 给验收用：在桌面浏览器里预览手机版
     * @param {{fullscreen: boolean, touch: boolean, forceNarrow: boolean, dy: number, dx: number}} opts
     * @returns {{fullscreen: boolean, touch: boolean, dy: number, dx: number}}
     */
    function chooseModalLayout(opts) {
      return { fullscreen: opts.forceNarrow || opts.fullscreen, touch: opts.touch, dy: opts.dy, dx: opts.dx }
    }

    /**
     * 主面板：全屏时铺满视口（圆角、外阴影都去掉——贴边之后只会显得没对齐），
     * 否则保持居中的卡片。
     */
    function dialogStyle(fullscreen) {
      if (!fullscreen) return S.dialog
      return Object.assign({}, S.dialog, {
        width: '100%', height: '100%', borderRadius: 0, boxShadow: 'none',
      })
    }

    /** 遮罩：全屏时不再居中动画、不加模糊——面板本身已经盖满，模糊只是白耗 GPU */
    function overlayStyle(fullscreen) {
      if (!fullscreen) return S.overlay
      return Object.assign({}, S.overlay, { backdropFilter: 'none', WebkitBackdropFilter: 'none' })
    }

    /**
     * 看板表格外框。全屏（手机）时整表横向滚动：七列加起来约 740px，390px 宽塞不进，
     * 压字号只会让数字看不清，所以让表格比容器宽、由这一层滚，列宽与桌面一致。
     * @param {boolean} fullscreen 当前弹框是否全屏排布（由 ModelSeat 传入）
     * @returns {object} 外框样式
     */
    function metricsTableStyle(fullscreen) {
      if (!fullscreen) return S.metricsTable
      return Object.assign({}, S.metricsTable, {
        overflowX: 'auto', overflowY: 'hidden', WebkitOverflowScrolling: 'touch',
      })
    }

    /**
     * 看板的一行。全屏时列宽固定、模型列允许折行：滚动容器里 minmax(120px,1fr)
     * 会按容器宽算，模型名被压回 120px 再折很多行，横向滚动就没意义了。
     * 数值列保持桌面宽度，模型列只给 100px（约 9 个等宽字符）：模型名最多折 3 行、
     * 超出省略，剩下的宽度留给右侧要滑过去的数值列。
     * @param {boolean} fullscreen 当前弹框是否全屏排布
     * @param {object} [extra1] 行级状态样式（失败 / 禁用）
     * @param {object} [extra2] 追加覆盖
     * @returns {object} 行样式
     */
    function metricsRowStyle(fullscreen, extra1, extra2) {
      var base = Object.assign({}, S.metricsRow, extra1, extra2)
      if (!fullscreen) return base
      return Object.assign(base, {
        // 与表头同一套列序：模型 → token → 首字 → 速度 → 成功率 → 并发 → 状态
        gridTemplateColumns: '100px 100px 66px 82px 42px 96px 120px',
        minWidth: '612px',
      })
    }

    /** 表头行：行基础样式 + 不看板专属的表头观感 */
    function metricsHeadStyle(fullscreen) {
      return Object.assign(metricsRowStyle(fullscreen), S.metricsRowHead)
    }


    /* ----------------------------------------------------------- helpers -- */
    var statusCache = null
    /** apply() 里注入的 client ctx，供目录 RPC 使用 */
    var runtimeCtx = null
    /** 全量模型目录缓存：[{ provider, model, name, providerName }] */
    var catalogCache = null
    var catalogPending = null
    /** 新版 dsh（≥0.2.3-alpha.4）把模型目录 RPC 从 remote.session.modelCatalog 迁到 remote.models.catalog。
     *  这里用 ctx.inject 按需订阅 models 命名空间：旧宿主上没有 remote.models 时该子 fiber 一直停泊，
     *  不阻塞插件自身加载，目录继续走 session.modelCatalog，两代宿主行为一致。 */
    var modelsScope = null
    var modelsRemote = null

    function subscribeModelsRemote(ctx) {
      try {
        ctx.inject(['remote', 'remote.models'], function (scope) {
          modelsScope = scope
          try { modelsRemote = scope.remote.models } catch (error) { modelsRemote = null }
        })
      } catch (error) {
        // 旧宿主没有 remote.models 命名空间（或 ctx 无 inject）：保持 session.modelCatalog 路径
      }
    }

    /** 目录 RPC：优先新版 models 命名空间，回退旧版 session.modelCatalog；都不可用时返回 null。 */
    function catalogRpc() {
      var models = null
      if (modelsScope) {
        // 命名空间热重载后 scope 会换成新的；读失败（fiber 已卸载）就退回上次捕获的实例
        try { models = modelsScope.remote.models } catch (error) { models = null }
      }
      if (!models) models = modelsRemote
      if (models && typeof models.catalog === 'function') {
        return function () { return models.catalog() }
      }
      var session = runtimeCtx && runtimeCtx.remote && runtimeCtx.remote.session
      if (session && typeof session.modelCatalog === 'function') {
        return function () { return session.modelCatalog() }
      }
      return null
    }

    function loadStatus() {
      return fetch(API + '/status', { credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) { return r.json() })
        .then(function (d) { statusCache = d; return d })
        .catch(function () { return null })
    }

    /**
     * 拉取会话可用的完整模型目录（与内置模型选择器同源）。
     * Host 的 /status.allModels 只是「已在分组里的模型并集」，不能当可选池。
     */
    function loadCatalog() {
      if (catalogCache) return Promise.resolve(catalogCache)
      if (catalogPending) return catalogPending
      var rpc = catalogRpc()
      if (!rpc) return Promise.resolve(null)
      catalogPending = rpc().then(function (res) {
        if (!res || !res.ok) return null
        var flat = []
        var groups = (res.value && res.value.groups) || []
        for (var i = 0; i < groups.length; i++) {
          var g = groups[i]
          var ms = g.models || []
          for (var j = 0; j < ms.length; j++) {
            var m = ms[j]
            flat.push({
              provider: g.id,
              model: m.id,
              name: m.name || m.id,
              providerName: g.name || g.id,
              // 思考强度候选（含默认值）；无 reasoning 的模型为 null
              efforts: (m.reasoning && m.reasoning.efforts) || null,
              defaultEffort: (m.reasoning && m.reasoning.defaultEffort) || null,
              failed: false,
            })
          }
        }
        catalogCache = flat
        return flat
      }).catch(function () { return null }).then(function (v) {
        catalogPending = null
        return v
      })
      return catalogPending
    }

    function apiSend(path, method, body) {
      return fetch(path, {
        method: method, credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(function (r) { return r.json() })
    }
    function apiGet(path) {
      return fetch(path, { credentials: 'same-origin' }).then(function (r) { return r.json() })
    }
    function providerName(group) {
      return group.id === 'deepseek-account' ? 'DeepSeek 账号' : (group.name || group.id)
    }
    function keyOf(provider, model) { return provider + '/' + model }
    /**
     * 两个 provider id 是否指同一个渠道：裸名相同，且前缀相同或任一侧没前缀
     * （与 host.mjs / provider-prefix.mjs 的 providerEquals 同一套规则）。
     *
     * 看板上的 provider 可能来自 /metrics（注册表 id，ofm-trae），也可能来自
     * /status.groups（分组条目，多半是裸 trae）；两边要在同一行上对得上，否则
     * 优先级、分组归属与「移除」都会各找各的。浏览器半不能 import 宿主模块，
     * 所以这张前缀表在这里再写一份——两边改动时必须一起动。
     */
    var PROVIDER_PREFIXES = ['ofm-', 'ca-', 'cw-', 'ct-', 'cq-', 'caa-']
    function providerPrefixOf(id) {
      var s = String(id == null ? '' : id)
      for (var i = 0; i < PROVIDER_PREFIXES.length; i++) {
        if (s.indexOf(PROVIDER_PREFIXES[i]) === 0) return PROVIDER_PREFIXES[i]
      }
      return ''
    }
    /**
     * 在某个分组的模型清单里找这一行对应的条目。
     *
     * 先按 provider/model 原文精确匹配，再按裸 id 比对（providerSame）：/metrics 行
     * 的 provider 是注册表 id（门面之后是 ofm-trae），分组条目多半写裸 trae，原文
     * 对不上会让优先级、移除、重设全部落空。
     *
     * @param {Array<{id: string, models?: Array<object>}>} groups - /status 的路由分组。
     * @param {string} groupId - 目标分组 id。
     * @param {string} provider - 行上的 provider（可能是注册表 id）。
     * @param {string} model - 模型 id。
     * @returns {object|null} 分组里的那条模型条目（含 priority / provider 原文），没有则 null。
     */
    function groupEntryIn(groups, groupId, provider, model) {
      var g = (groups || []).find(function (x) { return x && x.id === groupId })
      var list = (g && g.models) || []
      for (var i = 0; i < list.length; i++) {
        if (list[i].provider === provider && list[i].model === model) return list[i]
      }
      for (var j = 0; j < list.length; j++) {
        if (list[j].model === model && providerSame(list[j].provider, provider)) return list[j]
      }
      return null
    }

    /** 这一行在指定分组里的优先级；查不到按 99（与「没配优先级」的默认一致） */
    function groupPriorityIn(groups, groupId, provider, model) {
      var found = groupEntryIn(groups, groupId, provider, model)
      return found && typeof found.priority === 'number' ? found.priority : 99
    }

    /**
     * 失败表的查找键：`渠道身份/model`，**保留插件前缀**（与 Host 的 failKey 一致）。
     *
     * 为什么不能剥前缀：caa-minimax 与 ofm-minimax 是两个插件注册的两条路由，连的是
     * 两批账号。剥掉前缀后两者共用一个键，任一条 402 都会把另一条也标成「当日失败」，
     * 看板上的两行也合成一行——这正是用户报的那个问题在界面侧的翻版。
     */
    function failKeyOf(provider, model) {
      return String(provider == null ? '' : provider) + '/' + model
    }

    /** 同一个 provider 的裸渠道名（不带插件前缀）。 */
    function bareProviderOf(id) {
      var s = String(id == null ? '' : id)
      var prefix = providerPrefixOf(s)
      return prefix === '' ? s : s.slice(prefix.length)
    }

    /**
     * 失败记录索引：键是**供应商 + 模型名**，两套索引，一条硬规则。
     *
     * 精确索引按「记账时的路由身份」建键（caa-minimax 的失败只归 caa-minimax）；
     * 裸名索引是给**分组里写成裸名**的条目兜底的——`{provider:'qoder'}` 指哪条路由
     * 要宿主解析后才知道，若只查精确键，ofm-qodercn 的失败在裸条目上就不显示。
     *
     * **硬规则：带前缀的查询只认精确索引，绝不落到裸名索引上。** 裸名索引按
     * bareProviderOf 建键，caa-minimax 与 ofm-minimax 在那里是同一个键——两个插件注册的
     * 两条路由连着两批账号，任一条失败都会把另一条也标成「当日失败」，界面上两行一起
     * 变灰、连选都选不了，这正是用户报的那个问题在浏览器侧的翻版。裸名查询保留兜底
     * （它本来就没指名是哪条路由），与 Host 的 isFailed / failureRecordMatches 同一套语义。
     *
     * @param {Array<object>} failedList - /status 的 failed 列表。
     * @returns {(provider: string, model: string) => object|null} 查找函数（返回失败记录或 null）。
     */
    function failedIndexOf(failedList) {
      var exact = {}
      var bare = {}
      ;(failedList || []).forEach(function (f) {
        var prov = String(f.provider == null ? '' : f.provider)
        // model 段按归一化建索引（与 Host 的 route-key.mjs 同一套）：`DeepSeek-V4.1-Flash`
        // 与 `deepseek-v4.1-flash` 是同一个模型，逐字建索引会让界面把同一次失败显示成
        // 「这个模型正常」——因为界面上显示的写法与失败记录里存的不一样。
        var mkey = normalizeModelKey(f.model)
        exact[prov + '/' + mkey] = f
        // Host 的 key 才是记账时的路由身份，provider 只是同一段身份的拆写；
        // 两者都收，历史记录（写成裸名）也能被精确命中。
        if (typeof f.key === 'string' && f.key !== '') exact[f.key] = f
        var bk = bareProviderOf(prov) + '/' + mkey
        if (bare[bk] === undefined) bare[bk] = []
        bare[bk].push(f)
      })
      /** 精确命中优先；只有裸名查询才回落到同名路由（带前缀的查询已指名某一条）。 */
      function lookup(provider, model) {
        var prov = String(provider == null ? '' : provider)
        var hit = exact[prov + '/' + normalizeModelKey(model)]
        if (hit !== undefined) return hit
        if (providerPrefixOf(prov) !== '') return null
        var list = bare[bareProviderOf(prov) + '/' + normalizeModelKey(model)]
        return list !== undefined && list.length > 0 ? list[0] : null
      }
      return lookup
    }

    /**
     * 模型名的书写归一化：转小写并去掉所有非字母数字字符。
     *
     * 与 Host 的 route-key.mjs 的 normalizeModel 同一套规则——两边必须一致，
     * 否则 Host 认为「同一个模型」的两条记录，在界面上会显示成两个不同的模型。
     *
     * 只抹平**书写差异**（大小写、点/连字符/下划线），不抹平**模型差异**：
     * `deepseek-v4.1-flash` 与 `deepseek-v4.1-flash-1017` 归一化后仍然不同。
     *
     * @param {unknown} model - 模型 id（任意写法）。
     * @returns {string} 归一化后的模型名。
     */
    function normalizeModelKey(model) {
      return String(model == null ? '' : model).trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
    }

    function providerSame(a, b) {
      var x = String(a == null ? '' : a)
      var y = String(b == null ? '' : b)
      if (x === y) return true
      var px = providerPrefixOf(x)
      var py = providerPrefixOf(y)
      var bx = px === '' ? x : x.slice(px.length)
      var by = py === '' ? y : y.slice(py.length)
      if (bx !== by) return false
      return px === py || px === '' || py === ''
    }
    /**
     * 日界线文案：Host 的 failResetAt 决定「当日失败」几点重置（北京时间）。
     * Host 未返回该字段时（旧版）不提具体时间，只说按日重置——写死 8 点会
     * 与实际行为不符。
     */
    function dayBoundaryText(status) {
      var h = status && typeof status.failResetHour === 'number' ? status.failResetHour : null
      if (h === null) return '每天自动重置'
      var m = status && typeof status.failResetMinute === 'number' ? status.failResetMinute : 0
      return '每天北京时间 ' + h + ':' + (m < 10 ? '0' + m : String(m)) + ' 自动重置'
    }
    /**
     * 当前生效的日界线（时/分），供输入控件回显；Host 未返回时按 8:00 兜底。
     * @param {object|null} status - /status 的响应。
     * @returns {{hour: number, minute: number}} 时（0..23）与分（0..59）。
     */
    function resetAtOf(status) {
      var h = status && typeof status.failResetHour === 'number' ? status.failResetHour : 8
      var m = status && typeof status.failResetMinute === 'number' ? status.failResetMinute : 0
      return { hour: h, minute: m }
    }

    /* ------------------------------------------------------ 看板格式化 -- */
    // 看板接口（GET /metrics）拿到的都是「可能为 null」的聚合值：
    // 没样本时所有分位数为 null，concurrency 为 null 表示不限并发。
    function isNum(v) { return typeof v === 'number' && isFinite(v) }
    function fmtMs(v) { return isNum(v) ? Math.round(v) + 'ms' : '—' }
    function fmtTps(v) { return isNum(v) ? (Math.round(v * 10) / 10).toFixed(1) + ' tok/s' : '—' }
    /**
     * 并发列的主值：进行中 / 生效上限；没配上限时上限位写「不限」。
     *
     * 进行中与上限是两个独立事实（limit 为 null 也照常统计进行中），所以不限的
     * 模型不能只写「不限」——那会让人以为这个数没有意义。
     */
    function fmtInflight(inflight, limit) {
      return String(inflight) + (limit === null ? '（不限）' : '/' + String(limit))
    }
    /** 压缩计数写法：1234 → 1.2K，1234567 → 1.2M，1234567890 → 1.2B；保留一位小数，够看板比对用量 */
    function fmtTokens(v) {
      if (!isNum(v)) return '—'
      if (v < 1000) return String(Math.round(v))
      if (v < 1e6) return (Math.round(v / 100) / 10).toFixed(1) + 'K'
      if (v < 1e9) return (Math.round(v / 1e5) / 10).toFixed(1) + 'M'
      return (Math.round(v / 1e8) / 10).toFixed(1) + 'B'
    }
    /**
     * 成功率：ok / samples 的百分比。保留一位小数，但 100% 与 0% 不加小数——
     * 只有这两种是「全对 / 全错」，多写个 .0 反而像还有误差。
     * 分母为 0（还没采样）返回 null，由调用方画 —。
     */
    function fmtRate(ok, samples) {
      if (!isNum(ok) || !isNum(samples) || samples <= 0) return null
      var ratio = Math.max(0, Math.min(1, ok / samples))
      return fmtRatio(ratio)
    }
    /**
     * 比例（0~1）→ 百分比文案。100% 与 0% 不带小数，其余保留一位。
     * null = 没有分母可算，画 — 而不是 0%（0% 会被读成「一次都没命中」）。
     */
    function fmtRatio(ratio) {
      if (!isNum(ratio)) return '—'
      if (ratio >= 1) return '100%'
      if (ratio <= 0) return '0%'
      return (Math.round(ratio * 1000) / 10).toFixed(1) + '%'
    }
    /** 成功率的排序 / 配色取值：null 表示没采样（排序恒定垫底、不参与配色） */
    function rateOf(r) {
      return isNum(r.okSamples) && isNum(r.samples) && r.samples > 0 ? r.okSamples / r.samples : null
    }
    /**
     * 模型副行里的分组文本：1~2 个直接列出来，更多就只留前两个再给「+N」。
     *
     * 一行按「渠道 + 模型」去重后可能挂在好几个分组里，全列出来会把模型列撑高、
     * 把 provider/model 挤成省略号；完整名单留在 title 里，悬停能看到。
     */
    function fmtGroupNames(names) {
      if (!Array.isArray(names) || names.length === 0) return '未分组'
      if (names.length <= 2) return names.join('、')
      return names.slice(0, 2).join('、') + ' +' + (names.length - 2)
    }

    /**
     * 合法的并发上限：1..999 的整数。
     *
     * 空 / 0 / null 表示「没配，跟随默认」；其余（小数、负数、超范围）一律 null，
     * 由调用方提示而不是静默取整——旧版 Math.floor 会把用户敲的 2.5 悄悄存成 2，
     * 界面随即回显 2，看起来就像「改了又自己跳回去」。
     */
    function validConc(v) {
      var text = String(v == null ? '' : v).trim()
      if (text === '') return null
      var n = Number(text)
      if (!Number.isInteger(n) || n < 1 || n > 999) return null
      return n
    }

    /**
     * 并发输入框只收数字：空格 / 负号 / 小数点 / e 都不进草稿。
     *
     * 输入框是 type=text + inputMode=numeric（数字框自带的上下箭头会吃掉
     * 三成宽度，两位以上的数在 38px 的看板列里根本看不全），所以非法字符
     * 在这里拦掉，而不是等提交时报错。
     */
    function concDigits(v) {
      return String(v == null ? '' : v).replace(/[^0-9]/g, '').slice(0, 3)
    }

    /**
     * 从 /status 的分组条目上取「这个条目的显式并发上限」，按三层键索引：
     *
     *  1. 路由身份 + 归一化模型名（严格）：`ofm-qoder/…` 只对 `ofm-qoder` 生效，
     *     `caa-minimax` 与 `ofm-minimax` 是两条路由，各读各的；
     *  2. 裸名 + 归一化模型名（宽松）：分组条目常写裸名（`qoder`），注册表里却是
     *     `ofm-qoder`，两种写法必须能对上——同一把钥匙在 Host 那边由 routeKeyOf 做；
     *  3. 宽松键冲突（两条同名路由的上限不同）时**不猜**：返回 null，宁可让输入框显示
     *     空（= 跟随默认），也不把另一条路由的数字画到这一条上。
     *
     * 为什么不直接查顶层的 status.modelConcurrency：那张表的键是 Host 的写入口
     * 算出来的（routeKeyOf + 归一化模型名），界面自己拼键去查必然对不齐——旧写法
     * `minimax/` 与新写法 `caa-minimax/` 会各自命中一条，同一个模型读出两个数。
     * 用户报的「输入 5、配置也成了 5，回头又跳回 20」就是这么来的：新值写在归一化键
     * 上，界面按原文键读，读到的是旧版留下的另一条。
     *
     * @param {object|null} status - /status 的响应。
     * @param {string} provider - provider id（任意写法）。
     * @param {string} model - model id（任意写法）。
     * @returns {number|null} 显式上限；Host 没给这个字段、或没配，都返回 null。
     */
    function explicitConcOfStatus(status, provider, model) {
      var hit = concIndexOfStatus(status)
      var want = normalizeModelKey(model)
      var strict = hit.norm[providerIdentityKey(provider) + '/' + want]
      if (Number.isInteger(strict) && strict > 0) return strict
      var loose = hit.bare[bareProviderOf(provider) + '/' + want]
      // 宽松键撞车（同名两条路由的上限不同）：这一层认不出指的是哪一条，不猜。
      if (loose === CONC_CONFLICT) return null
      if (Number.isInteger(loose) && loose > 0) return loose
      return null
    }

    /** 宽松键撞车时的占位（不用 null：要区分「没有」与「有两条互相矛盾」） */
    var CONC_CONFLICT = {}

    /**
     * 把 /status 的分组条目扫成三张索引表。纯函数，便于自检直接求值。
     *
     * 每次渲染都重扫一遍是刻意的：status 每 3 秒换一个新对象，缓存键要跟着换，
     * 省下的那点遍历还不如多一处可能失效的缓存。条目总数是「分组里出现过的模型」，
     * 量级几十到几百，一次线性扫可以忽略。
     *
     * @param {object|null} status - /status 的响应。
     * @returns {{ norm: object, bare: object }} 严格键表与宽松键表（值可能是 CONC_CONFLICT）。
     */
    function concIndexOfStatus(status) {
      var norm = {}
      var bare = {}
      var list = (status && status.groups) || []
      for (var i = 0; i < list.length; i++) {
        var ms = list[i].models || []
        for (var j = 0; j < ms.length; j++) {
          var e = ms[j]
          // 判「字段在不在」：旧 Host 没有这个字段，才允许回落到扫表；新 Host 明确
          // 回 null 就是「没配」，再去旧键里翻只会把淘汰的写法翻出来。
          if (!Object.prototype.hasOwnProperty.call(e, 'concurrencyExplicit')) continue
          if (!Number.isInteger(e.concurrencyExplicit) || e.concurrencyExplicit <= 0) continue
          var v = e.concurrencyExplicit
          var tail = normalizeModelKey(e.model)
          norm[providerIdentityKey(e.provider) + '/' + tail] = v
          var bk = bareProviderOf(e.provider) + '/' + tail
          if (bare[bk] === undefined) bare[bk] = v
          else if (bare[bk] !== v) bare[bk] = CONC_CONFLICT
        }
      }
      return { norm: norm, bare: bare }
    }

    /**
     * provider 的**严格路由身份**：带前缀就保留前缀，裸名保持裸名。
     *
     * 与 Host 的 `routeIdentityEquals` 同一套规矩（裸名不与带前缀互认）——所以
     * `caa-minimax` 与 `ofm-minimax` 各读各的上限，不会互相顶替。
     */
    function providerIdentityKey(provider) {
      return String(provider == null ? '' : provider)
    }
    /**
     * 表里某模型的显式并发上限——**旧 Host 的兜底读法**，新 Host 不走这里。
     *
     * 读键必须与 Host 的写键（host.mjs 的 routeKeyOf + rowKeyOf：路由身份 +
     * **归一化**模型名）同一口径。以前只查 `provider/原文模型名` 这一把，Host
     * 写到归一化键上的值这里读不到，输入框就一直显示同一个模型另一条历史写法
     * 里的旧数字——用户报的「输入 5，配置也改成了 5，回头又跳回 20」。
     *
     * 新 Host 在 /status 的模型条目与 /metrics 的行上直接带 concurrencyExplicit
     * （已按路由身份解析好），所以这条只在旧 Host 上用到。
     */
    function explicitConcAt(status, provider, model) {
      var prov = String(provider == null ? '' : provider)
      var want = normalizeModelKey(model)
      // 1) Host 已在 /status 的条目上算好 concurrencyExplicit：它的键与写入口同一把
      //    （routeKeyOf + 归一化模型名），所以这里按两种写法各查一次就够了。
      var fromStatus = explicitConcOfStatus(status, prov, model)
      if (fromStatus !== null) return fromStatus
      // 2) 旧 Host：自己扫表，键口径尽量贴近 Host（归一化模型名 + 渠道等价）。
      var map = (status && status.modelConcurrency) || {}
      var exact = map[prov + '/' + want]
      if (Number.isInteger(exact) && exact > 0) return exact
      // 两趟：先按**严格渠道身份**找（与写入口同一个 provider 段），找不到再补裸名别名。
      // 旧版只有一趟宽松匹配，而同一模型常同时躺着原文写法与归一化写法两条键——宽松
      // 匹配按插入顺序返回第一条，于是读到的是被淘汰的那条旧值，输入框就会「改完又跳
      // 回去」。趟序固定后，结果不再依赖对象键的插入顺序。
      // 同一个渠道下可能同时躺着两条：原文写法（旧版界面写的）与归一化写法（Host 写入口
      // 写的）。**先认归一化写法**——Host 自己算生效值时用的就是那一把键，谁真生效就以谁
      // 为准；旧写法只是历史，读它等于把淘汰的数字画进输入框。
      var strictRaw = null, strictNorm = null
      var loose = null
      for (var k in map) {
        if (!Object.prototype.hasOwnProperty.call(map, k)) continue
        var at = k.indexOf('/')
        if (at <= 0) continue
        var tail = k.slice(at + 1)
        if (normalizeModelKey(tail) !== want) continue
        var v = map[k]
        if (!Number.isInteger(v) || v <= 0) continue
        var keyProv = k.slice(0, at)
        if (keyProv === prov) {
          if (tail === want) strictNorm = v
          else if (strictRaw === null) strictRaw = v
          continue
        }
        // 放宽的那一趟只补**裸名别名**（用户当年按 groups.json 里的裸渠道名配的那条）：
        // 同一个裸渠道名才认。providerSame 的「裸名 ≡ 任意前缀」在这里太宽——它会把
        // `deepseek-account/deepseek-flash` 的 50 套到 caa-minimax 的 DeepSeek-Flash 上，
        // 而那是两个渠道、两批账号。另一种带前缀的写法已由上面那趟严格比较覆盖。
        if (loose === null && providerPrefixOf(keyProv) === ''
          && bareProviderOf(keyProv) === bareProviderOf(prov)) loose = v
      }
      if (strictNorm !== null) return strictNorm
      if (strictRaw !== null) return strictRaw
      return loose
    }

    /**
     * 从 /status 的分组条目里找「这个模型」的那一行（模型页签没有现成的条目）。
     *
     * 模型页签列出的是目录里的模型，条目的 provider 段可能写成裸名（分组里写 `loomy`、
     * 注册表解析成 `ofm-loomy`），所以先按严格身份找，再按裸名别名找——顺序与读值
     * 一致，避免两条同名路由互相顶替。
     */
    function concEntryOf(status, provider, model) {
      var list = (status && status.groups) || []
      var wantProv = String(provider == null ? '' : provider)
      var wantModel = String(model == null ? '' : model)
      // 裸名别名只在**至少一边是裸名**时生效：分组常写裸名（`modelscope`），目录里却是
      // 带前缀的 `caa-modelscope`；但两条都带前缀、前缀不同就不是同一条路由，认了会
      // 把另一批账号的现场画到这一行上。
      var queryPrefixed = providerPrefixOf(wantProv) !== ''
      var bareHit = null
      for (var i = 0; i < list.length; i++) {
        var ms = list[i].models || []
        for (var j = 0; j < ms.length; j++) {
          var e = ms[j]
          if (!e || e.model !== wantModel) continue
          if (e.provider === wantProv) return e
          if (bareHit === null && !(queryPrefixed && providerPrefixOf(e.provider) !== '')
            && bareProviderOf(e.provider) === bareProviderOf(wantProv)) bareHit = e
        }
      }
      return bareHit
    }

    /**
     * 某条目的并发现场：进行中、显式配置、生效上限。
     *
     * 分组条目自带的 inflight / concurrency 来自 /status；新分组里没有这两项，
     * 此时用显式配置兜底，读数退化成「进行中 0 / 上限 = 显式值」。
     *
     * 显式值优先取 Host 算好的 concurrencyExplicit（与写键同一把钥匙）；条目上
     * 没有这个字段（旧 Host）才回落到本地查表。判的是「字段在不在」而不是「值空
     * 不空」：Host 明确回 null 就是「没配」，这时再去表里翻，会把淘汰的旧写法又
     * 翻出来，输入框随之跳回旧数字。
     */
    function concStateOf(entry, status) {
      var inflight = (entry && typeof entry.inflight === 'number') ? entry.inflight : 0
      var explicit
      if (entry && Object.prototype.hasOwnProperty.call(entry, 'concurrencyExplicit')) {
        explicit = Number.isInteger(entry.concurrencyExplicit) && entry.concurrencyExplicit > 0
          ? entry.concurrencyExplicit
          : null
      } else {
        explicit = explicitConcAt(status, entry && entry.provider, entry && entry.model)
        // 旧 Host：扫表扫得到、但 Host 自己没在用这个数（entry.concurrency 是它算出的
        // 生效上限，与扫出来的对不上）。这时**以 Host 为准**、判成「没配」：把扫到的
        // 旧数字画进输入框，就等于重演用户报的「输入 5、回头又跳回 20」——那个数根本
        // 不生效，填上去只会让人以为改成功了。
        if (explicit !== null && entry && typeof entry.concurrency === 'number') {
          // 只在这条条目确实带了生效上限时才对账；没带就无从判断，保留扫出来的值。
          var effNow = entry.concurrency > 0 ? entry.concurrency : null
          if (effNow !== explicit) explicit = null
        }
      }
      var effective = (entry && typeof entry.concurrency === 'number' && entry.concurrency > 0)
        ? entry.concurrency
        : (explicit === null ? null : explicit)
      return { inflight: inflight, explicit: explicit, effective: effective }
    }

    /**
     * 拉看板数据。
     * @param {{since?: string, until?: string}} [range] - YYYY-MM-DD，按北京时间整天；
     *   省略即全部样本。筛选在 Host 侧做——汇总（成功率、分位数、token 合计）要按
     *   所选区间算，界面拿不到区间内的原始样本。
     */
    function loadMetrics(range) {
      var qs = ''
      if (range && (range.since || range.until)) {
        var p = []
        if (range.since) p.push('since=' + encodeURIComponent(range.since))
        if (range.until) p.push('until=' + encodeURIComponent(range.until))
        qs = '?' + p.join('&')
      }
      return fetch(API + '/metrics' + qs, { credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) { return r.json() })
        .catch(function () { return null })
    }

    /** 北京时间「今天」的 YYYY-MM-DD，与 Host 的日期筛选口径一致 */
    function beijingToday() {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date())
    }

    /** 往前推 n 天的北京时间日期（供快捷区间用） */
    function beijingDaysAgo(n) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date(Date.now() - n * 86_400_000))
    }

    /** 北京时间「本月」的首日 YYYY-MM-DD（供快捷区间用，与 Host 的日期口径一致） */
    function beijingMonthStart() {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
      }).format(new Date()) + '-01'
    }

    /** 星期标签：0=周日 … 6=周六，与 Host 的 beijingWeekday 同口径 */
    var WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

    /** 同优先级选择模式的短标签：与编辑器里的三个选项同义 */
    var MODE_LABELS = { sequence: '顺序', roundrobin: '轮询', weighted: '加权' }
    /** 取模式标签；未设置或非法一律显示「顺序」（与 Host 的缺省行为一致） */
    function modeLabel(mode) { return MODE_LABELS[mode] || MODE_LABELS.sequence }

    /** 三种同优先级模式的一句话解释：编辑器选中哪种就把哪句显示在下面 */
    var MODE_HINTS = {
      sequence: '同层按登记次序固定：前一个不可用才轮到下一个。',
      roundrobin: '同层轮流接请求：分摊更均匀，单模型压力更小。',
      weighted: '同层按权重随机：权重越大被选中的概率越高。',
    }

    /**
     * 把条目的时间闸门写成一句话摘要（每组：时段 / 生效星期 / 开关）。
     *
     * 空白摘要表示「全天候参与」——界面据此把摘要整块藏掉，只留 ⏱ 按钮。
     *
     * @param {object} entry - 分组里的模型条目。
     * @returns {string} 摘要文本；没有配置任何闸门时为空串。
     */
    function timeGateSummary(entry) {
      return gatesOf(entry).map(function (g) {
        // 一组里的多段时段写成「9–12、14–18」，跨午夜的段标 (跨)。
        var wins = (Array.isArray(g.windows) ? g.windows : []).map(function (w) {
          return Number(w.from) + '–' + Number(w.to) + (Number(w.from) > Number(w.to) ? '(跨)' : '')
        }).join('、')
        // 星期是该组的作用域：配了且不是每天才值得写；七天全勾等价于不勾。
        var days = Array.isArray(g.weekdays) ? g.weekdays : []
        var scope = (days.length > 0 && days.length < 7)
          ? days.slice().sort(function (a, b) { return a - b })
            .map(function (d) { return WEEKDAY_LABELS[d] || ('周' + d) }).join('、')
          : ''
        // 白名单组在面板上以「仅」开头，黑名单组以「禁用」开头——两组的后果相反，
        // 摘要里必须一眼能分开，不能只靠颜色。
        var body = (g.mode === 'deny' ? '禁用 ' : '仅 ') + wins + (scope ? ' · ' + scope : '')
        return (g.enabled === false ? '停用：' : '') + body
      }).join('、')
    }

    /**
     * 从条目读出时间闸门：优先 gates，回落旧的 windows / weekdays（兼容旧宿主与旧数据）。
     *
     * 一组 = 多个时段 + 生效星期 + 模式 + 启用开关；任一代的旧数据都折成同一形状：
     * 旧 { from, to } 变成该组的一段时段，旧字段一律按「仅此时段可路由、启用」处理。
     *
     * @param {object} entry - 分组里的模型条目。
     * @returns {{ windows: { from: number, to: number }[], weekdays: number[], mode: 'allow'|'deny', enabled: boolean }[]}
     */
    function gatesOf(entry) {
      if (!entry) return []
      var raw = Array.isArray(entry.gates) ? entry.gates : null
      if (raw === null) {
        var legacy = Array.isArray(entry.windows) ? entry.windows : []
        if (legacy.length === 0 && entry.from !== undefined && entry.from !== null
          && entry.to !== undefined && entry.to !== null) legacy = [{ from: entry.from, to: entry.to }]
        if (legacy.length === 0) return []
        raw = [{ windows: legacy, weekdays: entry.weekdays, mode: 'allow', enabled: true }]
      }
      return raw.map(function (g) {
        var list = Array.isArray(g.windows) ? g.windows
          : ((g.from !== undefined && g.to !== undefined) ? [{ from: g.from, to: g.to }] : [])
        return {
          windows: list.map(function (w) { return { from: Number(w.from), to: Number(w.to) } }),
          weekdays: Array.isArray(g.weekdays) ? g.weekdays.slice() : [],
          mode: g.mode === 'deny' ? 'deny' : 'allow',
          enabled: g.enabled !== false,
        }
      })
    }

    /**
     * 可选模型池：优先用完整模型目录（与内置选择器同源），
     * 目录不可用时回落到 status.allModels；失败标记取自 status.failed。
     * 注意：status.allModels 只是「已在分组里的模型并集」，不能单独当可选池。
     */
    function poolOf(catalog, status) {
      var lookupFailed = failedIndexOf((status && status.failed) || [])
      var base = (catalog && catalog.length) ? catalog : ((status && status.allModels) || [])
      return base.map(function (m) {
        // 目录侧 provider 是注册表 id（ofm-/caa-/ca-），失败表里的写法可能相同也可能
        // 是裸名：failedIndexOf 先按原文精确匹配，再按裸名兜底，两条同名路由不会互相顶替。
        return Object.assign({}, m, { failed: lookupFailed(m.provider, m.model) !== null })
      })
    }

    /* =================================================== 模型选择位组件 == */
    function ModelSeat(props) {
      // 弹框排布：全屏与否、是否触屏。两者都来自媒体查询而不是 UA，
      // 桌面把窗口拖窄时同样按全屏排。必须先于任何用到 layout 的派生值声明。
      var narrowViewport = useMediaQuery(FULLSCREEN_QUERY)
      var coarsePointer = useMediaQuery(TOUCH_QUERY)
      var layout = chooseModalLayout({
        fullscreen: narrowViewport,
        touch: coarsePointer,
        forceNarrow: FORCE_NARROW,
        dy: window.innerHeight || 0,
        dx: window.innerWidth || 0,
      })
      var snapPair = React.useState(null); var snap = snapPair[0]; var setSnap = snapPair[1]
      var uiPair = React.useState(false); var open = uiPair[0]; var setOpen = uiPair[1]
      /**
       * 强制走分区弹框（即使设置里 dialogMode 关着）：看板入口按钮需要看板，
       * 而紧凑下拉里没有看板页签。关掉浮层即复位。
       */
      var forceDialogPair = React.useState(false); var forceDialog = forceDialogPair[0]; var setForceDialog = forceDialogPair[1]
      // 触屏上低于 16px 的输入框会让 iOS 聚焦时放大整页，所以只抬输入框的字号，
      // 行文案仍保持桌面字号。
      var searchStyle = layout.touch ? Object.assign({}, S.search, { fontSize: '16px' }) : S.search
      var tabPair = React.useState('models'); var tab = tabPair[0]; var setTab = tabPair[1]
      /**
       * 看板入口按钮：打开弹框并直接停在数据看板页签。
       *
       * dialogMode 关着时弹框是紧凑下拉（下拉里没有看板页签），所以这次
       * 强制走分区弹框。用本地状态而不是改 settings.dialogMode：看板按钮
       * 不该顺手改掉用户自己的选型方式设置。
       */
      function openDashboard() {
        setOpen(true)
        setQuery('')
        setProviderQuery('')
        setTab('dashboard')
        setForceDialog(true)
      }
      /** 关掉浮层：紧凑下拉与分区弹框共用一条关闭路径 */
      function closeOverlay() {
        setOpen(false)
        setQuery('')
        setProviderQuery('')
        setForceDialog(false)
      }
      /** 打开选型浮层：分区弹框就停在模型页签，紧凑下拉没有页签概念 */
      function openModelPicker() {
        setOpen(true)
        setQuery('')
        setProviderQuery('')
        if (dialogMode || forceDialog) setTab('models')
      }
      var provPair = React.useState(null); var provider = provPair[0]; var setProvider = provPair[1]
      var qPair = React.useState(''); var query = qPair[0]; var setQuery = qPair[1]
      /**
       * 提供商搜索词：左栏（桌面）与胶囊条（手机）各有一份输入框，共用这个状态。
       * 与右栏那个「搜索模型…」分开存——两个框互不干扰，也不互相清空。
       */
      var pqPair = React.useState(''); var providerQuery = pqPair[0]; var setProviderQuery = pqPair[1]
      var stPair = React.useState(statusCache); var status = stPair[0]; var setStatus = stPair[1]
      var editPair = React.useState(null); var editing = editPair[0]; var setEditing = editPair[1]
      /**
       * 页签上直接打开的闸门配置页：{ group, entry }。
       *
       * 以前改闸门必须先点「编辑」进分组弹窗、再点模型行里的 ⏱，两层弹窗叠着。
       * 现在页签里点闸门直接弹这一层；确定时整组回写（PUT /groups），
       * 与「编辑」弹窗走同一条接口、同一份 GateDialog 实现。
       */
      var gatePair = React.useState(null); var gateTarget = gatePair[0]; var setGateTarget = gatePair[1]
      // gateTarget 的形状：{ groupId, draft }——draft 是这条模型条目的最新副本，
      // 每次提交就地更新，弹窗与行内摘要都读它（不要再存整份 group 快照）。
      var openFailPair = React.useState({}); var openFailures = openFailPair[0]; var setOpenFailures = openFailPair[1]
      // 自愈探测是否在跑（点了「立即探测并放行」之后到结果回来之前）
      var selfHealPair = React.useState(false); var selfHealBusy = selfHealPair[0]; var setSelfHealBusy = selfHealPair[1]
      var addPair = React.useState(null); var addMenu = addPair[0]; var setAddMenu = addPair[1]
      var catPair = React.useState(catalogCache); var catalog = catPair[0]; var setCatalog = catPair[1]
      // 子代理会话：有效分组与当前模型由 Host 算出（继承父会话），本地拿不到
      var infoPair = React.useState(null); var subInfo = infoPair[0]; var setSubInfo = infoPair[1]
      /** 数据看板：GET /metrics 的结果；只在看板页签可见时才轮询 */
      var metPair = React.useState(null); var metrics = metPair[0]; var setMetrics = metPair[1]
      /**
       * 看板排序：{ key, dir }；null = 默认序（分组名 → 优先级 → provider/model）。
       *
       * 初值取 status.metricsSort（Host 存在 settings.json 里），所以刷新页面、
       * 换个浏览器、甚至重启宿主后回到看板还是上次那个排序。status 是异步到的，
       * 由下面的 effect 补一次；用户已经点过表头（dirty）就不再覆盖。
       */
      var sortPair = React.useState(null); var sort = sortPair[0]; var setSort = sortPair[1]
      /** 用户是否已经自己点过表头：点过就不再让迟到的 status 覆盖排序 */
      var sortDirtyPair = React.useState(false); var sortDirty = sortDirtyPair[0]; var setSortDirty = sortDirtyPair[1]
      /** 重设路由优先级的起始序号（只对当前排序里「有采样」的模型生效） */
      var orderStartPair = React.useState('1'); var orderStart = orderStartPair[0]; var setOrderStart = orderStartPair[1]
      /** 重设优先级的目标分组；空串 = 用第一行所属分组（看板通常只展示一个分组） */
      var orderGroupPair = React.useState(''); var orderGroupId = orderGroupPair[0]; var setOrderGroupId = orderGroupPair[1]
      /** 测速进度（一键整组或单模型共用）：来自 GET /speedtest，null = 还没点过 */
      var speedTestPair = React.useState(null); var speedTest = speedTestPair[0]; var setSpeedTest = speedTestPair[1]
      /**
       * 本次测速覆盖了哪几行（provider/model 清单）。快照只给 done/total，
       * 不说当前测到谁；界面上的「测速中」靠这份本地清单标出来。
       */
      var speedScopePair = React.useState([]); var speedScope = speedScopePair[0]; var setSpeedScope = speedScopePair[1]
      /** 重设优先级 / 启动测速的操作回执：{ ok, text }，只保留最近一条 */
      var orderNoticePair = React.useState(null); var orderNotice = orderNoticePair[0]; var setOrderNotice = orderNoticePair[1]
      /** 路由分组页签的移动/移除回执：{ ok, text }。与看板的 orderNotice 分开，两边不会互相顶掉 */
      var groupNoticePair = React.useState(null); var groupNotice = groupNoticePair[0]; var setGroupNotice = groupNoticePair[1]
      /** 数据看板的指标说明是否展开：默认收起，把高度留给表格 */
      var metricsHelpPair = React.useState(false); var metricsHelp = metricsHelpPair[0]; var setMetricsHelp = metricsHelpPair[1]
      /** 看板「优先级设置」弹窗：把起始优先级与重设动作收进一层，操作条只留一个入口 */
      var prioDialogPair = React.useState(false); var prioDialog = prioDialogPair[0]; var setPrioDialog = prioDialogPair[1]
      /**
       * 看板日期筛选：{ since, until } 均为 YYYY-MM-DD（北京时间整天）；空串 = 不限。
       *
       * 初值是「今天」而不是「全部」：打开看板要回答的是「这会儿跑得怎么样」，
       * 历史累计数（尤其 token 与成功率）摊上几个月就看不出当天状况。初值在
       * useState 的惰性初始化里算，避免每次渲染都做一次时区格式化。想看全部
       * 点「全部」即可，清掉筛选就回到不限区间。
       */
      var rangePair = React.useState(function () {
        var today = beijingToday()
        return { since: today, until: today }
      })
      var range = rangePair[0]; var setRange = rangePair[1]
      // 测速轮询的 effect 只在 running 变化时重建，闭包里拿着启动那一刻的 range；
      // 测速期间改过日期筛选时，任务结束时直接调 refreshMetrics 会拉错区间。
      // 这份 ref 每次渲染同步成最新的 range，让 refreshMetrics 始终按当前筛选取数。
      var rangeRef = React.useRef(range); rangeRef.current = range
      /** 错误重试页签的探测结果：null = 尚未探测，{ absent: true } = 没挂载那个插件，否则是它 /api/config 的返回 */
      var retryPair = React.useState(null); var retryProbe = retryPair[0]; var setRetryProbe = retryPair[1]
      /** 免费渠道页签的现场：null = 尚未读取；{ managerAvailable, channels, error? } 由宿主算好 */
      var channelPair = React.useState(null); var freeChannels = channelPair[0]; var setFreeChannels = channelPair[1]
      /** 正在安装的渠道 id（按钮转圈用）；null = 空闲 */
      var channelBusyPair = React.useState(null); var channelBusy = channelBusyPair[0]; var setChannelBusy = channelBusyPair[1]
      /** 安装回执：{ id, ok, text }，只保留最近一条 */
      var channelMsgPair = React.useState(null); var channelMsg = channelMsgPair[0]; var setChannelMsg = channelMsgPair[1]
      /** 局域网页签的现场：/status.lanGateway（总开关、端口、地址、各路由累计与最近请求） */
      var lanPair = React.useState(null); var lanGw = lanPair[0]; var setLanGw = lanPair[1]
      /** 端口输入框的本地草稿：null = 没在改，显示生效端口（状态每 3 秒轮询，不能直接绑） */
      var lanPortPair = React.useState(null); var lanPortDraft = lanPortPair[0]; var setLanPortDraft = lanPortPair[1]
      /** 别名输入框的本地草稿：按分组 id 存，避免每敲一个字符就被轮询回写 */
      var lanAliasPair = React.useState({}); var lanAliasDraft = lanAliasPair[0]; var setLanAliasDraft = lanAliasPair[1]
      /** 最近一次局域网操作的回执：{ ok, text } */
      var lanMsgPair = React.useState(null); var lanMsg = lanMsgPair[0]; var setLanMsg = lanMsgPair[1]
      /** 局域网访问令牌：null = 还没读（点「显示」「复制」时才向宿主取，默认不出现在 DOM 里） */
      var lanTokPair = React.useState(null); var lanToken = lanTokPair[0]; var setLanToken = lanTokPair[1]
      /** 令牌是否明文显示：默认打码，避免投屏/截图时整屏带走一个能直接调用模型的口令 */
      var lanShowPair = React.useState(false); var lanShowToken = lanShowPair[0]; var setLanShowToken = lanShowPair[1]
      /** 最近一次复制回执：{ id, ok }，1.5 秒后自动清掉，按钮文字回到默认 */
      var copiedPair = React.useState(null); var copied = copiedPair[0]; var setCopied = copiedPair[1]
      /**
       * 展开了用量明细的 token 列（按行 key 记）。
       *
       * 触屏上悬停提示不弹，明细就没了入口，所以副行做成可点的按钮：点一次展开，
       * 再点一次收起。桌面端仍然只靠悬停，不点也能看到。
       */
      var detailPair = React.useState({}); var detailOpen = detailPair[0]; var setDetailOpen = detailPair[1]
      /** 并发输入框的本地草稿（按模型 key），避免每敲一个字符就被轮询回写覆盖 */
      var concPair = React.useState({}); var concDraft = concPair[0]; var setConcDraft = concPair[1]
      /**
       * 并发上限保存的回执：{ ok, text } 或 null。
       *
       * 三处输入框（模型页签 / 分组页签 / 看板）共用这一条——它们改的是同一张表里的
       * 同一格，失败原因也只可能有一个。旧版把 apiSend 的失败整个吞掉：400（「需为正
       * 整数」）发生时输入框照旧显示用户敲的数，看着像存上了，实际一个字节都没写。
       */
      var concNoticePair = React.useState(null); var concNotice = concNoticePair[0]; var setConcNotice = concNoticePair[1]
      /**
       * 默认并发输入框的本地草稿：null = 没在改，显示 Host 的生效值。
       * 不能直接绑生效值——看板每 3 秒轮询一次 /metrics，清空重打时会被顶回旧数字。
       */
      var defConcPair = React.useState(null); var defConcDraft = defConcPair[0]; var setDefConcDraft = defConcPair[1]
      /**
       * 路由分组页签里就地编辑「优先级 / 权重」的本地草稿。
       *
       * 键是「分组 id + 模型键」，值里分别存 p / w 两个原始字符串。整组回写要等响应，
       * 不能拿回来的真实值去顶正在敲的中间态，所以和并发草稿一样本地留一份。
       */
      var grpFieldPair = React.useState({}); var grpFieldDraft = grpFieldPair[0]; var setGrpFieldDraft = grpFieldPair[1]

      /** 默认并发上限：status.defaultConcurrency 是面板级默认（对所有没单独设上限的模型生效） */
      var defaultConc = status && typeof status.defaultConcurrency === 'number' ? status.defaultConcurrency : null
      /** 界面上有没有覆盖默认并发：settings.defaultConcurrency 非 null 即覆盖过（0 也是有效值） */
      var defaultConcOverridden = !!(status && status.settings && typeof status.settings.defaultConcurrency === 'number')
      /** config 里的出厂值：清掉界面上的覆盖后回落到它 */
      var configDefaultConc = status && typeof status.configDefaultConcurrency === 'number' ? status.configDefaultConcurrency : null
      var defaultConcHint = defaultConc === null
        ? ''
        : (defaultConc === 0 ? '当前默认不限（0）' : '当前默认 ' + defaultConc)
          + (defaultConcOverridden ? '，在数据看板标题栏改' : '，来自 config，可在数据看板标题栏改')
      /** 输入框占位：显示“跟随”的默认值，让留空和写死都一眼可辨 */
      function defaultConcText() { return defaultConc === 0 ? '不限' : (defaultConc === null ? '' : String(defaultConc)) }


      React.useEffect(function () {
        function sync() { setSnap(props.store.getSnapshot()) }
        sync()
        props.load()
        var off = props.store.subscribe(sync)
        loadStatus().then(function (d) { if (d) setStatus(d) })
        return off
      }, [])

      React.useEffect(function () {
        if (!open) return
        loadStatus().then(function (d) { if (d) setStatus(d) })
        // 打开弹窗即拉取完整模型目录（可选模型池）
        loadCatalog().then(function (c) { if (c) setCatalog(c) })
      }, [open, tab])

      // 子代理会话的有效分组/当前模型由 Host 解析（继承父会话），这里按需取回
      React.useEffect(function () {
        if (!props.subagent) { setSubInfo(null); return }
        apiGet(API + '/session-info?sessionId=' + encodeURIComponent(props.sessionId))
          .then(function (d) { if (d && d.ok) setSubInfo(d) })
          .catch(function () { })
      }, [props.sessionId, props.subagent, status, open])

      // 数据看板：弹窗打开且停在看板页签时每 3 秒拉一次 metrics；离开即停。
      // 依赖 [open, tab, range] 保证其它页签不会额外轮询，改日期范围立即重取。
      React.useEffect(function () {
        if (!open || tab !== 'dashboard') return
        function tick() { loadMetrics(range).then(function (d) { if (d) setMetrics(d) }) }
        tick()
        var t = setInterval(tick, 3000)
        return function () { clearInterval(t) }
      }, [open, tab, range])

      /**
       * 恢复上次的看板排序：status.settings.metricsSort 是 Host 落盘的值。
       * 只在用户还没自己点过表头时套用——否则一次慢到的 status 会把刚点的排序
       * 顶回旧的。sortDirty 一旦置位就不再复位，直到弹窗重新挂载。
       */
      React.useEffect(function () {
        if (sortDirty) return
        var saved = status && status.settings ? status.settings.metricsSort : null
        if (!saved || typeof saved.key !== 'string') return
        var dir = saved.dir === 'desc' ? 'desc' : 'asc'
        setSort(function (prev) {
          if (prev && prev.key === saved.key && prev.dir === dir) return prev
          return { key: saved.key, dir: dir }
        })
      }, [status, sortDirty])

      /**
       * 一键测速的进度轮询：只有任务在跑时才每 1.5 秒问一次 /speedtest，
       * 跑完就停（最后一次响应里 running=false，不再续定时器）。
       *
       * 最后那次响应同时踢一次看板轮询：测速的往返在 Host 侧已经记进采样，
       * 历史列（成功率 / 首字 / 速度 / token）此刻就该变；等下一个 3 秒周期再更，
       * 用户会以为测速结果没落上。
       */
      React.useEffect(function () {
        if (!speedTest || !speedTest.running) return
        // 进入本 effect 时任务一定还在跑；置 false 后不再重复回刷
        var wasRunning = true
        var t = setInterval(function () {
          apiGet(API + '/speedtest').then(function (d) {
            if (!d) return
            setSpeedTest(d)
            if (wasRunning && d.running === false) {
              wasRunning = false
              // 任务一结束就回刷看板：测速的往返已经在 Host 侧记进采样，历史列
              // 此刻就该变，不必等下一个 3 秒轮询。refreshMetrics 连 status 一起取，
              // 所以测速把某行测成失败时，状态列也同时更新。
              refreshMetrics()
            }
          }).catch(function () { })
        }, 1500)
        return function () { clearInterval(t) }
      }, [speedTest && speedTest.running])

      /** 离开看板页签时清掉测速面板（任务本身在 Host 里跑，回来还能再问） */
      React.useEffect(function () {
        if (tab === 'dashboard') return
        setSpeedTest(null)
        setSpeedScope([])
      }, [tab])

      /**
       * 错误重试页签只做探测与展示：规则编辑界面由 dsh-llm-error-retry 自己挂在
       * /llm-error-retry 上，这边再把校验、脏保存、生效时机重写一遍，只会让两处
       * 说法不一致（它保存后立即生效，还写 rules.json）。
       */
      function probeRetry() {
        setRetryProbe(null)
        fetch(RETRY_UI + '/api/config', { credentials: 'same-origin', cache: 'no-store' })
          .then(function (res) {
            return res.text().then(function (text) {
              if (!res.ok) return { absent: true, status: res.status }
              try { return JSON.parse(text) } catch (err) {
                // 页面在但响应不是 JSON（被别的插件占了路径）也按不可用处理
                return { absent: true, status: res.status, detail: '响应不是 JSON' }
              }
            })
          })
          .then(function (data) { setRetryProbe(data) })
          .catch(function (err) { setRetryProbe({ absent: true, detail: String((err && err.message) || err) }) })
      }

      // 停在这个页签时才探测：其它页签不该为它发请求，离开页签后也不必再维持状态
      React.useEffect(function () {
        if (!open || tab !== 'retry') return
        probeRetry()
      }, [open, tab])

      /**
       * 免费渠道现场：GET /free-channels。装没装由宿主读 profile 依赖判断，在线渠道由
       * llm 注册表现场算，所以界面只负责取回来展示，不缓存、不自行推断。
       */
      function probeFreeChannels() {
        apiGet(API + '/free-channels')
          .then(function (data) { setFreeChannels(data) })
          .catch(function (err) {
            setFreeChannels({ managerAvailable: false, channels: [], error: String((err && err.message) || err) })
          })
      }

      /**
       * 一键安装：POST /free-channels/install。宿主用 pluginManager.installBundle 装，
       * 与插件市场同一个引擎；需要执行构建脚本时宿主会回 ok:false 与待批准项。
       */
      function installChannel(id) {
        setChannelBusy(id)
        setChannelMsg(null)
        apiSend(API + '/free-channels/install', 'POST', { id: id })
          .then(function (res) {
            setChannelBusy(null)
            setChannelMsg({ id: id, ok: !!(res && res.ok), text: String((res && res.message) || (res && res.ok ? '已提交安装' : '安装失败')) })
            probeFreeChannels()
          })
          .catch(function (err) {
            setChannelBusy(null)
            setChannelMsg({ id: id, ok: false, text: '安装请求失败：' + String((err && err.message) || err) })
          })
      }

      /**
       * 复制 GitHub 地址。优先用 navigator.clipboard（需要安全上下文/权限），
       * 权限被拒或页面不是安全上下文时退回 execCommand，最后把成败写进按钮文字。
       */
      function copyText(text, id) {
        var done = function (ok) { setCopied({ id: id, ok: ok }) }
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () { done(true) }, function () { done(false) })
            return
          }
        } catch (err) { /* 回落到 execCommand */ }
        var area = document.createElement('textarea')
        area.value = text
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        var ok = false
        try { ok = document.execCommand('copy') } catch (err) { ok = false }
        document.body.removeChild(area)
        done(ok)
      }

      React.useEffect(function () {
        if (!copied) return
        var t = setTimeout(function () { setCopied(null) }, 1500)
        return function () { clearTimeout(t) }
      }, [copied])

      /**
       * 局域网现场：直接复用 /status.lanGateway。网关状态与路由开关都随 status 走，
       * 所以停在这个页签时按看板同样的节奏刷新——局域网那边刚失败一次，这里几秒内就能看到。
       */
      React.useEffect(function () {
        if (!open || tab !== 'lan') return
        function tick() {
          loadStatus().then(function (d) { if (d) { setStatus(d); setLanGw(d.lanGateway || null) } })
        }
        tick()
        var t = setInterval(tick, 3000)
        return function () { clearInterval(t) }
      }, [open, tab])

      /**
       * 改总开关或端口：POST /lan-gateway。端口只在失焦/回车时提交，
       * 否则每敲一位都会重启一次监听。
       */
      /**
       * 分组前端总开关：POST /group-front。宿主改完立刻启停（不必重启），
       * 现场随 /status.groupFront 刷新。
       */
      function frontSetRoute(next) {
        apiSend(API + '/group-front', 'POST', { route: next })
          .then(function () { refreshStatus() })
          .catch(function () { refreshStatus() })
      }

      function frontSetEnabled(next) {
        apiSend(API + '/group-front', 'POST', { enabled: next })
          .then(function () { refreshStatus() })
          .catch(function () { refreshStatus() })
      }

      function lanSetGateway(patch) {
        setLanMsg(null)
        apiSend(API + '/lan-gateway', 'POST', patch)
          .then(function (res) {
            if (res && res.lanGateway) setLanGw(res.lanGateway)
            setLanMsg(
              res && res.ok
                ? { ok: true, text: patch.enabled === false ? '局域网转发已关闭' : '局域网转发已更新' }
                : { ok: false, text: (res && res.error) || '操作失败' }
            )
            refreshStatus()
          })
          .catch(function (err) {
            setLanMsg({ ok: false, text: '请求失败：' + String((err && err.message) || err) })
            refreshStatus()
          })
      }

      /**
       * 取局域网访问令牌。
       *
       * 单独一条路由（GET /lan-gateway/token）：令牌是能直接调用模型的凭据，不该跟着
       * 每 3 秒一次的 /status 轮询在网络上反复出现。界面只在用户点「显示」「复制」
       * 时才取，并且默认打码。
       */
      function lanLoadToken() {
        return apiGet(API + '/lan-gateway/token')
          .then(function (res) {
            if (res && res.ok && typeof res.token === 'string') { setLanToken(res.token); return res.token }
            setLanMsg({ ok: false, text: (res && res.error) || '读取令牌失败' })
            return null
          })
          .catch(function (err) {
            setLanMsg({ ok: false, text: '读取令牌失败：' + String((err && err.message) || err) })
            return null
          })
      }

      /**
       * 重置访问令牌：旧令牌当场失效，在跑的网关按新值热替换同一套接字。
       * 只弹一次确认——它会让已经配好令牌的客户端立刻 401。
       */
      function lanResetToken() {
        var ok = true
        try { ok = window.confirm('重置后旧令牌立刻失效，已经配好它的客户端会连不上，需要换成新令牌。确定重置？') } catch (err) { ok = true }
        if (!ok) return
        setLanMsg(null)
        apiSend(API + '/lan-gateway/token', 'POST', {})
          .then(function (res) {
            if (res && res.ok && typeof res.token === 'string') {
              setLanToken(res.token)
              setLanShowToken(true)
              if (res.lanGateway) setLanGw(res.lanGateway)
              setLanMsg({ ok: true, text: '令牌已重置，旧令牌已失效' })
            } else {
              setLanMsg({ ok: false, text: (res && res.error) || '重置失败' })
            }
            refreshStatus()
          })
          .catch(function (err) {
            setLanMsg({ ok: false, text: '重置失败：' + String((err && err.message) || err) })
            refreshStatus()
          })
      }

      /**
       * 改某组的局域网别名与开关：走 POST/PUT /groups 的 lanAlias / lanEnabled 字段。
       * 别名留空即「用分组名」——清空不是错误，是回到缺省。
       */
      function lanSetGroup(groupId, patch) {
        setLanMsg(null)
        apiSend(API + '/groups', 'PUT', Object.assign({ id: groupId }, patch))
          .then(function (res) {
            setLanMsg(res && res.ok ? { ok: true, text: '已保存' } : { ok: false, text: (res && res.error) || '保存失败' })
            refreshStatus()
          })
          .catch(function (err) {
            setLanMsg({ ok: false, text: '保存失败：' + String((err && err.message) || err) })
            refreshStatus()
          })
      }
      // 免费渠道只在停留时读一次；安装按钮与「刷新状态」自己会再读，没有轮询的必要
      React.useEffect(function () {
        if (!open || tab !== 'channels') return
        probeFreeChannels()
      }, [open, tab])

      if (!props.available) return null
      // 内置模型目录对有归属的子代理会话不给快照；子代理位改用 Host 的
      // /session-info + status 渲染，这里给一个空壳顶住后续对 snap 的读取。
      if (!snap) {
        if (!props.subagent) return null
        snap = { groups: [], current: null, status: 'ready' }
      }

      var groups = (snap.groups || []).slice().sort(function (a, b) {
        var rank = function (g) { return g.id === 'deepseek-account' ? 0 : g.id === 'deepseek-official' ? 1 : 2 }
        return rank(a) - rank(b)
      })
      var dialogMode = !!(status && status.settings && status.settings.dialogMode)
      var current = snap.current
      var binding = null
      var bindingMode = 'route'
      if (props.subagent) {
        // 子代理：分组继承自父会话，当前模型看 Host 的覆盖值；
        // 覆盖还没建立时回落到会话自身的 provider/model 选项。
        if (subInfo) {
          var effB = subInfo.effectiveBinding
          if (effB) { binding = effB.groupId; bindingMode = effB.mode || 'route' }
          var ownSel = subInfo.override || subInfo.agentModel
          if (ownSel && ownSel.provider && ownSel.model) current = { provider: ownSel.provider, model: ownSel.model }
        }
      } else if (status && status.sessionGroups) {
        for (var i = 0; i < status.sessionGroups.length; i++) {
          if (String(status.sessionGroups[i].sessionId) === String(props.sessionId)) { binding = status.sessionGroups[i].groupId; bindingMode = status.sessionGroups[i].mode || 'route'; break }
        }
      }
      var currentKey = current ? keyOf(current.provider, current.model) : null
      var currentGroup = current ? groups.find(function (g) { return g.id === current.provider }) : undefined
      var currentModel = currentGroup ? currentGroup.models.find(function (m) { return m.id === current.model }) : undefined

      // 「失败模型」页签只列**当前确实还在挡住**的记录：失败记录带一个到期时刻
      // （软有效期），过期的已经自动回到候选，不该继续占着这个列表让人以为它还坏着。
      //
      // live 字段是 Host 算好的（见 host.mjs 的 isFailureRecordLive）；旧版 Host 没给
      // 这个字段时，一律当作还活着（保持旧行为）。
      var failedList = ((status && status.failed) || []).filter(function (f) {
        return f.live !== false
      })
      var lookupFailed = failedIndexOf(failedList)
      var routeGroups = (status && status.groups) || []
      var boundGroup = binding ? routeGroups.find(function (g) { return g.id === binding }) : undefined
      // 默认分组：新会话自动沿用；null = 用户从未选过（不给新会话硬塞分组）
      var defaultBinding = (status && status.defaultBinding) || null
      var isDefault = !props.subagent && !!(binding && defaultBinding && defaultBinding.groupId === binding
        && (defaultBinding.mode || 'route') === bindingMode)

      /** 子代理重新取一次 Host 解析结果（继承分组 + 当前覆盖模型） */
      function refreshInfo() {
        if (!props.subagent) return
        apiGet(API + '/session-info?sessionId=' + encodeURIComponent(props.sessionId))
          .then(function (d) { if (d && d.ok) setSubInfo(d) })
          .catch(function () { })
      }

      function choose(providerId, modelId, reasoningEffort) {
        var selection = { provider: providerId, model: modelId }
        if (reasoningEffort !== undefined) selection.reasoningEffort = reasoningEffort
        Promise.resolve(props.select(selection)).then(refreshInfo, refreshInfo)
        closeOverlay()
      }
      function bindGroup(groupId, mode) {
        var body = { sessionId: props.sessionId, groupId: groupId }
        if (groupId) body.mode = mode || 'route'
        // 子代理的绑定只作用于它自己，不参与「新会话默认分组」
        if (props.subagent) body.asDefault = false
        apiSend(API + '/session-group', 'POST', body)
          .then(function (r) {
            // route 模式绑定后 Host 已把会话切到组内模型；同步 UI 选择
            if (r && r.ok && r.model) {
              return Promise.resolve(props.select({ provider: r.model.provider, model: r.model.model, ...(r.model.effort ? { reasoningEffort: r.model.effort } : {}) }))
                .then(function () { return loadStatus() })
            }
            return loadStatus()
          })
          .then(function (d) { if (d) setStatus(d) })
          .then(refreshInfo)
      }
      /** 把一个模型快捷加入分组（已存在则忽略） */
      function addToGroup(groupId, providerId, modelId) {
        var g = routeGroups.find(function (x) { return x.id === groupId })
        if (!g) return
        var exists = (g.models || []).some(function (m) { return m.provider === providerId && m.model === modelId })
        if (exists) { setAddMenu(null); return }
        var models = (g.models || []).concat([{ provider: providerId, model: modelId, priority: 99 }])
        apiSend(API + '/groups', 'PUT', { id: groupId, models: models })
          .then(function () { setAddMenu(null); refreshStatus() })
      }
      /**
       * 从分组里剔除：`＋` 菜单里已经打勾的那条再点一次就是它。
       *
       * 只动这一个分组的模型清单，组内其余模型与它们的优先级都不变——
       * 与看板的「移除」同一条语义（都是分组级的动作），区别只是入口在模型页签。
       * 模型同时属于多个分组时要逐个剔除，这是「一个模型可以在多个分组里」的
       * 直接后果，不在这里替用户一次性删光。
       */
      function removeFromGroup(groupId, providerId, modelId) {
        var g = routeGroups.find(function (x) { return x.id === groupId })
        if (!g) return
        var models = g.models || []
        var rest = models.filter(function (m) { return !(providerSame(m.provider, providerId) && m.model === modelId) })
        if (rest.length === models.length) { setAddMenu(null); return }
        apiSend(API + '/groups', 'PUT', { id: groupId, models: rest })
          .then(function (res) {
            setAddMenu(null)
            // 剔除后分组可能空了：留在模型页签看着「已剔除」却找不到原因，不如直接说清。
            if (res && res.ok && rest.length === 0) {
              setGroupNotice({ ok: true, text: '「' + g.name + '」里已没有模型，这个分组现在不参与路由' })
            }
            return refreshStatus()
          })
      }
      function reenable(providerId, modelId) {
        apiSend(API + '/failed/reset', 'POST', { provider: providerId, model: modelId })
          .then(function () { return loadStatus() })
          .then(function (d) { if (d) setStatus(d) })
      }
      // 返回 promise：并发上限提交后要**等这次 /status 落地**才丢草稿，否则输入框在
      // 新值回来之前会闪一下旧数字（用户看到的就是「值自己跳回去了」）。
      function refreshStatus() {
        return loadStatus().then(function (d) { if (d) setStatus(d) })
      }

      var label = current
        ? (currentModel ? currentModel.name : current.model)
        : (snap.status === 'loading' ? '正在加载模型…' : '请选择模型')
      // 当前使用模型的供应商显示名；目录里查不到时回落到 provider id
      var providerLabel = current ? (currentGroup ? providerName(currentGroup) : current.provider) : null
      var effortLabel = current
        ? (current.reasoningEffort || (currentModel && currentModel.reasoning && currentModel.reasoning.defaultEffort))
        : undefined
      var triggerText = (providerLabel ? providerLabel + ' · ' : '') + (effortLabel ? label + ' · ' + effortLabel : label)

      function visibleGroups() {
        var needle = query.trim().toLowerCase()
        return groups.map(function (g) {
          var models = needle
            ? g.models.filter(function (m) { return (m.name || m.id).toLowerCase().indexOf(needle) >= 0 })
            : g.models
          return { id: g.id, name: g.name, models: models }
        }).filter(function (g) { return g.models.length > 0 })
      }

      /**
       * 提供商搜索：按显示名或 provider id 匹配（两个都试，因为界面显示的是
       * 「DeepSeek 账号」这类友好名，用户脑子里记的却常是 id）。
       */
      function providerMatches(group, needle) {
        if (!needle) return true
        var hay = (providerName(group) + ' ' + group.id).toLowerCase()
        return hay.indexOf(needle) >= 0
      }

      /**
       * 左栏（桌面）与胶囊条（手机）要显示的提供商：先过一遍模型搜索
       * （visibleGroups 已经做过），再过一遍提供商搜索。
       */
      function visibleProviders() {
        var needle = providerQuery.trim().toLowerCase()
        var list = visibleGroups()
        if (!needle) return list
        return list.filter(function (g) { return providerMatches(g, needle) })
      }

      /**
       * 当前该显示哪个提供商：优先用选中的那个；它被提供商搜索筛掉了（或者本来
       * 就没选）就落到第一个命中的——否则右栏会停在「没有匹配的模型」的空页上，
       * 看着像模型列表空了。
       */
      function activeProviderId(list) {
        if (provider && list.some(function (g) { return g.id === provider })) return provider
        return list[0] && list[0].id
      }

      /**
       * 空的提示文案：提供商名单空掉有两个原因——提供商搜索没命中，或者模型搜索
       * 把每个提供商的模型都筛光了。两种说法不一样，不能一律写「没有匹配的」。
       */
      function emptyProviderText() {
        if (providerQuery.trim()) return '没有匹配的提供商。'
        if (query.trim()) return '没有匹配的模型。'
        return '暂无提供商。'
      }

      /**
       * 提供商搜索框：左栏（桌面）与胶囊条（手机）共用同一个状态与同一份逻辑，
       * 只是外层留白不同。
       *
       * 回车 = 选中第一个命中项并跳到模型页，省得再点一次胶囊。
       */
      function providerSearchBox(padStyle) {
        var hits = visibleProviders()
        return e('div', { style: padStyle },
          e('div', { style: S.providerSearchRow },
            e('input', {
              type: 'text',
              style: Object.assign({}, S.providerSearchInput, layout.touch ? { fontSize: '16px' } : {}),
              placeholder: '搜索提供商…',
              value: providerQuery,
              'aria-label': '搜索提供商',
              onChange: function (ev) { setProviderQuery(ev.target.value) },
              onKeyDown: function (ev) {
                if (ev.key !== 'Enter') return
                ev.preventDefault()
                if (hits[0]) { setProvider(hits[0].id); setTab('models') }
              },
            }),
            providerQuery.length > 0 && e('button', {
              type: 'button', style: S.providerSearchClear,
              title: '清除提供商搜索', 'aria-label': '清除提供商搜索',
              onClick: function () { setProviderQuery('') },
            }, '✕')))
      }

      /**
       * 该模型当前所属的分组列表（同一模型可同时属于多个分组）。
       * 数据来自 Host status.sessionGroups 之外的 groups[].models，无需额外请求。
       */
      function groupsOf(providerId, modelId) {
        var out = []
        for (var i = 0; i < routeGroups.length; i++) {
          var g = routeGroups[i]
          var hit = (g.models || []).some(function (x) { return x.provider === providerId && x.model === modelId })
          if (hit) out.push(g)
        }
        return out
      }

      function modelRows(providerGroup) {
        var out = []
        providerGroup.models.forEach(function (m) {
          var k = keyOf(providerGroup.id, m.id)
          var failed = lookupFailed(providerGroup.id, m.id) !== null
          var isCurrent = currentKey === k
          // 全屏时模型行加高：手指要点得准，也让一屏的模型数不至于太多排不下
        var style = Object.assign({}, S.modelRow, layout.fullscreen ? { padding: '11px 8px' } : {}, isCurrent ? S.modelCurrent : {}, failed ? S.modelFailed : {})
          var inGroups = groupsOf(providerGroup.id, m.id)
          out.push(e('div', { key: m.id },
            e('div', {
              style: style, title: m.name,
              onClick: function () { if (!failed && !props.locked) choose(providerGroup.id, m.id, m.reasoning && m.reasoning.defaultEffort) },
              // 触屏没有 hover：手指点完底色会一直留在那一行，看着像选中了
              onMouseEnter: function (ev) { if (layout.touch) return; if (!isCurrent && !failed) ev.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)' },
              onMouseLeave: function (ev) { if (layout.touch) return; if (!isCurrent && !failed) ev.currentTarget.style.background = '' },
            },
              e('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, m.name || m.id),
              failed && e('span', { style: S.tag }, '当日失败'),
              isCurrent && e('span', { style: { fontSize: '11px', opacity: .6 } }, '当前'),
              // 所属分组徽标：一眼看出该模型当前在哪些分组里
              inGroups.length > 0 && e('span', {
                style: S.groupTag,
                title: '所属分组：' + inGroups.map(function (g) { return g.name }).join('、'),
              }, inGroups.map(function (g) { return g.name }).join('、')),
              // 并发上限：只对已进分组的模型有意义（分组才是路由单位）。
              // 空 = 跟随默认上限；写数字 = 该模型显式上限，对所有分组统一生效。
              inGroups.length > 0 && e('span', {
                style: S.modelConcWrap,
                title: '该模型同时最多几个请求，对所有分组统一生效；留空 = 跟随默认上限'
                  + (defaultConcHint ? '（' + defaultConcHint + '）' : '')
                  + '。达到上限时立刻切到组内其它空闲模型，不在闸门里排队；整组都满才等槽位释放。',
                onClick: function (ev) { ev.stopPropagation() },
              },
                e('span', { style: S.modelConcLabel }, '并发'),
                e('input', {
                  // type=text + inputMode=numeric：数字框自带的上下箭头在 46px 里要吃掉
                  // 三分之一宽度，两位以上就看不清；箭头还会在用键盘改值时把值 ±1 悄悄
                  // 改成相邻的数。字符过滤在 concDraftSet（只留 0-9，最多 3 位）。
                  type: 'text', inputMode: 'numeric', autoComplete: 'off', maxLength: 3,
                  style: S.modelConcInput,
                  value: concDraft[k] !== undefined
                    ? concDraft[k]
                    : (function () {
                      // 与看板 / 分组页签**同一把尺子**：走 concStateOf，而不是自己查表。
                      // 直接查表会读到「扫得到但不生效」的旧写法（Host 算出的生效上限是 5、
                      // 表里躺着 1），于是这一格显示 1、看板显示空、真正生效的是 5 —— 用户
                      // 眼里就是「输入框里还会有异常数字」。
                      var entry = concEntryOf(status, providerGroup.id, m.id)
                      var v = entry
                        ? concStateOf(entry, status).explicit
                        : explicitConcAt(status, providerGroup.id, m.id)
                      return v === null ? '' : String(v)
                    })(),
                  placeholder: defaultConcText(),
                  'aria-label': '并发上限',
                  onChange: function (ev) { concDraftSet(k, ev.target.value) },
                  onBlur: function () { concBlur(k, providerGroup.id, m.id) },
                  onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur() },
                })),
              // 快捷加入分组
              e('button', {
                style: S.addBtn, title: '加入路由分组',
                onClick: function (ev) { ev.stopPropagation(); setAddMenu(addMenu === k ? null : k) },
              }, '＋')),
            addMenu === k && e('div', { style: S.addMenu },
              routeGroups.length === 0 && e('div', { style: S.hint }, '还没有分组，先创建一个：'),
              routeGroups.map(function (g) {
                var inGroup = (g.models || []).some(function (x) { return x.provider === providerGroup.id && x.model === m.id })
                return e('div', {
                  key: g.id,
                  // 已在组内的条目改成「再点一次剔除」：同一个菜单项承担加入与剔除，
                  // 用户不必先记住自己是怎么加进去的、再去别处找删除入口。
                  style: Object.assign({}, S.addMenuItem, inGroup ? { color: 'var(--dsw-alias-label-dimmed)' } : {}),
                  title: inGroup ? '再点一次从「' + g.name + '」剔除' : '加入「' + g.name + '」',
                  onClick: function () { if (inGroup) removeFromGroup(g.id, providerGroup.id, m.id); else addToGroup(g.id, providerGroup.id, m.id) },
                }, (inGroup ? '✓ ' : '') + g.name + '（' + (g.models || []).length + ' 个模型）')
              }),
              e('div', {
                style: S.addMenuItem,
                onClick: function () {
                  setAddMenu(null)
                  setEditing({ action: 'new', name: '', models: [{ provider: providerGroup.id, model: m.id, priority: 99 }] })
                },
              }, '＋ 新建分组并加入该模型'))))
        })
        return out
      }

      function effortRow() {
        if (!current || !currentModel || !currentModel.reasoning || !currentModel.reasoning.efforts) return null
        var levels = currentModel.reasoning.efforts
        var active = current.reasoningEffort || currentModel.reasoning.defaultEffort
        return e('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap', padding: '4px 2px' } },
          e('span', { style: { fontSize: '11px', opacity: .6 } }, '推理等级'),
          levels.map(function (lv) {
            return e('button', {
              key: lv.id, style: lv.id === active ? S.btnPrimary : S.btn,
              onClick: function () { choose(current.provider, current.model, lv.id) },
            }, lv.name)
          }))
      }

      /* ---- 分组页签 ---- */
      /**
       * 错误重试页签。配置页由 dsh-llm-error-retry 自己渲染（内嵌 iframe），这里只留
       * 一条状态栏和两个入口：重新探测、新窗口打开。
       */
      function retryTab() {
        var back = layout.fullscreen ? tabBack() : null
        if (retryProbe === null) return e('div', { style: S.pane }, back, e('div', { style: S.hint }, '正在读取错误重试状态…'))
        if (retryProbe.absent) {
          var why = retryProbe.detail ? '（' + retryProbe.detail + '）' : (retryProbe.status ? '（HTTP ' + retryProbe.status + '）' : '')
          return e('div', { style: S.pane },
            e('div', { style: S.hint }, '当前 profile 没有挂载 dsh-llm-error-retry' + why + '，重试规则暂时改不了。'),
            // 依赖装不上时 pnpm 会整体失败并报错，提示同时给出「重装」和「单独装」两条路
            e('div', { style: S.hint }, '它在本插件 2.23 起的依赖里：重新安装本插件（dsh plugin add model-failover-manager，或对应的发布 tarball）会一起装上它。'),
            e('div', { style: S.hint }, '已经在别的 profile 里单独装过，也可以照常单独安装它，再用这里的「重新探测」。'),
            e('button', { style: S.btn, onClick: function () { probeRetry() } }, '重新探测'))
        }
        var cfg = retryProbe
        var source = typeof cfg.source === 'string' ? cfg.source : '—'
        var rules = Array.isArray(cfg.rules) ? cfg.rules : []
        var waiting = typeof cfg.waiting === 'number' ? cfg.waiting : 0
        return e('div', { style: S.retryPane },
          e('div', { style: S.retryBar },
            e('span', null, '规则 ' + rules.length + ' 条'),
            e('span', null, '来源 ' + source),
            e('span', null, '等待中 ' + waiting),
            // 状态栏靠右的两个入口：重新探测（插件可能刚被装上），新窗口（配置页窄时看全）
            e('span', { style: { flex: 1 } }),
            e('button', { style: S.btn, onClick: function () { probeRetry() } }, '刷新状态'),
            e('button', { style: S.btn, onClick: function () { window.open(RETRY_UI, '_blank', 'noopener') } }, '新窗口打开')),
          e('iframe', { src: RETRY_UI, title: 'LLM 错误重试配置', style: S.retryFrame }))
      }

      /* ---- 免费渠道推荐页签 ---- */
      /**
       * 推荐表只有事实（包名、安装 spec、在线渠道），介绍文案写在这里。
       * 加渠道要同时改宿主 FREE_CHANNELS 与本表：宿主不认识新 id 就拿不到安装状态。
       */
      var FREE_CHANNEL_COPY = {
        'our-free-model': {
          repo: 'https://github.com/Ebony-Vinyl/dsh-our-free-model',
          title: 'Our Free Model',
          tagline: '不登录、不填 API Key 也能用的免费通道',
          facts: [
            '含 DeepSeek V4.1 Flash、Kimi K3 等前沿模型，匿名免费通道保留',
            '2.0 起接入 LobsterAI、Qoder、TRAE、Cline、Loomy、Raccoon、MiniMax、ZCode、Gemini 等账号渠道',
          ],
        },
        codearts: {
          repo: 'https://github.com/elegant01/dsh-codearts',
          title: 'CodeArts',
          tagline: '华为云 CodeArts 账号自带的模型额度',
          facts: [
            '内置 OAuth2 登录（PKCE + DPoP），装好登录一次就能在模型列表里选到 CodeArts 的模型',
            '额度用尽或换号失败会落进本插件的失败转移，不会打断当前会话',
          ],
        },
        workbuddy: {
          repo: 'https://github.com/dingminhua/dsh-connect-workbuddy',
          title: 'WorkBuddy',
          tagline: '本机已登录的 WorkBuddy 账号（国内版 / 国际版）',
          facts: [
            '按上游目录自动读取每个模型的积分倍率，可逐模型开关图片输入',
            '多账号切换与账号池自动换号，附带每日签到与积分读数',
          ],
        },
        trae: {
          repo: 'https://github.com/dingminhua/dsh-connect-trae',
          title: 'Trae',
          tagline: '本机已登录的 Trae 账号（国内版 / 企业版 / 国际版）',
          facts: [
            '不用填 token：装好重启就读本机 Trae 桌面客户端的登录态，国内版、企业版、国际版各注册一个 provider',
            '附每日签到领取与积分读数；企业版默认关闭，可单独打开，多账号可切换',
          ],
        },
        qoder: {
          repo: 'https://github.com/dingminhua/dsh-connect-qoder',
          title: 'Qoder',
          tagline: 'Qoder（通义灵码）账号自带的模型额度',
          facts: [
            '只需一个 PAT（pt- 开头）：无桌面端登录也能用，支持多账号池、每日签到与自动换号',
            '国内版 qoder 与国际版 qoder-global 可同时启用，签名与双层 SSE 由插件自己处理',
          ],
        },
        'codearts-auth': {
          // 插件市场里这条叫 dsh-providers-hub（上游 iJetLi/dsh-providers-hub；zhuweiyou/… 是 fork）；
          // 安装 spec 跟随市场写新名，旧包名 dsh-codearts-auth 由宿主 legacyPkg 识别。
          repo: 'https://github.com/iJetLi/dsh-providers-hub',
          title: 'Providers Hub',
          tagline: '一个插件接入二十多家免费渠道的账号',
          facts: [
            '华为云 CodeArts、腾讯 CodeBuddy、有道 LobsterAI、Qoder、TRAE、Cline、MiniMax、智谱 ZCode、Gemini、Accio、讯飞 AStudio 等，登录一次就在模型列表里多出该渠道的模型',
            '多账号池与凭据静默续期，登录、状态、续期、积分领取都在它自己的设置页；附带一个本机 OpenAI 兼容网关',
            '0.2.0-rc.11 起改名为 dsh-providers-hub；此前装的旧包名 dsh-codearts-auth 照样识别，不用重装',
          ],
        },
      }

      /**
       * 排第一的那张卡，与宿主 FREE_CHANNELS 旁的 FREE_CHANNEL_LEAD_ID 一致。
       *
       * 只影响展示：宿主的认领顺序与裸 id 解析优先级仍按 FREE_CHANNELS 数组走，
       * 真正的顺序由后端 /free-channels 给出；这里只在后端还没回话时按同一规则兜底。
       */
      var LEAD_CHANNEL_ID = 'codearts-auth'
      function leadFirst(ids) {
        var i = ids.indexOf(LEAD_CHANNEL_ID)
        if (i <= 0) return ids
        return [ids[i]].concat(ids.slice(0, i), ids.slice(i + 1))
      }

      function channelTab() {
        var back = layout.fullscreen ? tabBack() : null
        if (freeChannels === null) return e('div', { style: S.pane }, back, e('div', { style: S.hint }, '正在读取免费渠道状态…'))
        var list = Array.isArray(freeChannels.channels) ? freeChannels.channels : []
        // 前端热重载比宿主早一步时（宿主还没重启、没有 /free-channels），按本地文案把卡片
        // 列出来，状态与安装按钮留空——不假装知道装没装，也不给一个注定 404 的安装入口。
        var stale = list.length === 0
        if (stale) {
          list = leadFirst(Object.keys(FREE_CHANNEL_COPY)).map(function (id) {
            return { id: id, pkg: '', spec: '', installed: null, version: null, providers: [], stale: true }
          })
        }
        return e('div', { style: S.channelPane },
          back,
          e('div', { style: S.hint }, '下面几个插件都能直接补几条免费模型进模型列表。装完刷新本页确认，再回「模型」页签把它们排进路由分组。'),
          stale && e('div', { style: S.hint }, '当前宿主还没有推荐表接口（改完宿主需要重启 DSH 才生效），所以这里只列介绍、不显示安装状态。'),
          list.map(function (ch) {
            var copy = FREE_CHANNEL_COPY[ch.id] || { title: ch.pkg, tagline: '', facts: [] }
            var msg = channelMsg && channelMsg.id === ch.id ? channelMsg : null
            var busy = channelBusy === ch.id
            var stateText = ch.installed === true
              ? ('已安装' + (ch.version ? ' ' + ch.version : ''))
              : (ch.installed === null ? '状态未检测' : '未安装')
            var stateStyle = ch.installed === true ? S.channelOk : S.channelWarn
            return e('div', { key: ch.id, style: S.channelCard },
              e('div', { style: S.channelHead },
                e('span', { style: S.channelTitle }, copy.title),
                // 宿主没有推荐表接口时不显示状态：那行 hint 已经说明「只列介绍、不显示安装状态」，
                // 再挂一个「状态未知」只是噪声
                ch.stale !== true && e('span', { style: stateStyle }, stateText),
                e('span', { style: { flex: 1 } }),
                ch.stale !== true && ch.installed !== true && e('button', {
                  style: busy ? Object.assign({}, S.btnPrimary, { opacity: .6, cursor: 'default' }) : S.btnPrimary,
                  disabled: busy || freeChannels.managerAvailable === false,
                  title: freeChannels.managerAvailable === false ? '当前宿主没有插件管理服务' : '走 pluginManager.installBundle 安装',
                  onClick: function () { installChannel(ch.id) },
                }, busy ? '安装中…' : '安装')),
              e('div', { style: S.channelFact }, copy.tagline),
              copy.facts.map(function (line, i) { return e('div', { key: i, style: S.channelFact }, '· ' + line) }),
              e('div', { style: S.channelActions },
                e('span', { style: S.channelFact }, 'GitHub ' + copy.repo.replace(/^https?:\/\//, '')),
                e('button', { style: S.btn, onClick: function () { copyText(copy.repo, ch.id) } },
                  copied && copied.id === ch.id ? (copied.ok ? '已复制' : '复制失败') : '复制链接')),
              e('div', { style: S.channelActions },
                !ch.stale && e('span', { style: S.channelFact }, '包 ' + ch.pkg + (ch.installedAs && ch.installedAs !== ch.pkg ? '（装的是旧包名 ' + ch.installedAs + '）' : '')),
                !ch.stale && e('span', { style: S.channelFact }, '在线渠道 ' + (ch.providers.length ? ch.providers.join(' / ') : '无')),
                e('span', { style: { flex: 1 } }),
                e('button', { style: S.btn, onClick: function () { probeFreeChannels() } }, '刷新状态')),
              msg && e('div', { style: msg.ok ? S.channelOk : S.channelError }, msg.text))
          }),
          e('div', { style: S.hint }, '安装走插件管理服务，与插件市场同一个引擎；需要执行构建脚本时宿主只会提示「需要批准」，不会替你批准。GitHub 源装不上时，可以手动 dsh plugin add 对应 spec。'))
      }

      /**
       * 组内上移/下移一位：交换相邻两个模型的位置，并交换它们的 priority。
       *
       * 为什么交换而不是整体重排：分组里的优先级是用户手设的稀疏值（P9、P12…），
       * 整体重排会把没动过的模型的数字一起改掉。交换只动这两个条目。
       * 两者优先级相同时（比如都还是默认 99）没有数字可换，改由数组顺序决定先后——
       * 宿主按 priority 升序、同优先级按登记顺序排，所以调换数组位置同样生效。
       *
       * 两个对象先浅拷贝再改：g.models 是刷新状态里的对象，直接改写会在下一次
       * 拉取到来前把界面弄成「本地已经改了、服务器还没收到」的半状态。
       */
      function moveGroupModel(g, index, delta) {
        var sorted = (g.models || []).slice().sort(function (a, b) { return (a.priority ?? 99) - (b.priority ?? 99) })
        var j = index + delta
        if (index < 0 || index >= sorted.length || j < 0 || j >= sorted.length) return
        var a = Object.assign({}, sorted[index])
        var b = Object.assign({}, sorted[j])
        var pa = a.priority ?? 99
        var pb = b.priority ?? 99
        if (pa !== pb) { a.priority = pb; b.priority = pa }
        sorted[index] = b
        sorted[j] = a
        setGroupNotice({ ok: true, text: '正在调整「' + g.name + '」的顺序…' })
        apiSend(API + '/groups', 'PUT', { id: g.id, models: sorted })
          .then(function (res) {
            if (res && res.ok) {
              setGroupNotice({ ok: true, text: '已把 ' + b.provider + '/' + b.model + ' 调到 P' + (b.priority ?? 99) })
            } else {
              setGroupNotice({ ok: false, text: (res && res.error) || '调整失败' })
            }
          })
          .then(refreshStatus)
          .catch(function (e) { setGroupNotice({ ok: false, text: '调整失败：' + String(e && e.message ? e.message : e) }) })
      }

      /**
       * 把一个模型移出本分组：只删这一条，组里其它条目的顺序、时段与星期都不动。
       * 与「禁用」的区别：禁用留着条目、只是不参与路由；移除后要加回来得去「模型」页签。
       * 同一模型在别的分组里还有条目时只会少掉这一处。
       */
      function removeGroupModel(g, provider, model) {
        var models = g.models || []
        var rest = models.filter(function (m) { return !(m.provider === provider && m.model === model) })
        if (rest.length === models.length) return
        setGroupNotice({ ok: true, text: '正在把 ' + provider + '/' + model + ' 移出「' + g.name + '」…' })
        apiSend(API + '/groups', 'PUT', { id: g.id, models: rest })
          .then(function (res) {
            if (res && res.ok) {
              setGroupNotice({ ok: true, text: '已把 ' + provider + '/' + model + ' 移出「' + g.name + '」' })
            } else {
              setGroupNotice({ ok: false, text: (res && res.error) || '移除失败' })
            }
          })
          .then(refreshStatus)
          .catch(function (e) { setGroupNotice({ ok: false, text: '移除失败：' + String(e && e.message ? e.message : e) }) })
      }

      /**
       * 分组页签里就地改一个模型的优先级 / 权重。
       *
       * Host 的 /groups PUT 是「整体替换 models」，没有单字段接口，所以这里带上同组
       * 其余条目原样回传，只改命中的那一项——其它条目的 priority / 权重 / 时段 / 强度
       * 都不动。数字框先改本地草稿再回写，响应回来由 refreshStatus 用真实值覆盖。
       */
      function patchGroupModel(g, provider, model, patch) {
        var list = (g.models || []).slice()
        var hit = -1
        for (var i = 0; i < list.length; i++) {
          if (list[i].provider === provider && list[i].model === model) { hit = i; break }
        }
        if (hit < 0) return
        list[hit] = Object.assign({}, list[hit], patch)
        setGroupNotice({ ok: true, text: '正在保存「' + g.name + '」的模型配置…' })
        apiSend(API + '/groups', 'PUT', { id: g.id, models: list })
          .then(function (res) {
            if (res && res.ok) setGroupNotice({ ok: true, text: '已保存 ' + provider + '/' + model })
            else setGroupNotice({ ok: false, text: (res && res.error) || '保存失败' })
          })
          .then(refreshStatus)
          .catch(function (e) { setGroupNotice({ ok: false, text: '保存失败：' + String(e && e.message ? e.message : e) }) })
      }

      /** 分组页签草稿：写入某个模型的某个字段（存原始字符串，保留用户正在敲的中间态） */
      function grpFieldSet(key, field, raw) {
        var next = Object.assign({}, grpFieldDraft)
        var cur = Object.assign({}, next[key] || {})
        cur[field] = raw
        next[key] = cur
        setGrpFieldDraft(next)
      }

      /** 分组页签草稿：提交后清掉该字段，输入框回到服务端真实值 */
      function grpFieldClear(key, field) {
        var next = Object.assign({}, grpFieldDraft)
        var cur = Object.assign({}, next[key] || {})
        delete cur[field]
        next[key] = cur
        setGrpFieldDraft(next)
      }

      /**
       * 局域网页签：把路由分组以 OpenAI 兼容接口开放给局域网。
       *
       * 三件事必须一眼看全：开没开（总开关 + 监听地址）、每条路由叫什么（model 字段
       * 填它）、以及它最近接了什么请求。地址旁边直接给可复制的 baseUrl，
       * 因为客户端要配的是完整前缀，不是端口号。
       */
      function lanTab() {
        var back = layout.fullscreen ? tabBack() : null
        var gw = lanGw && lanGw.port !== undefined ? lanGw : (status && status.lanGateway) || null
        if (!gw) return e('div', { style: S.pane }, back, e('div', { style: S.hint }, '正在读取局域网转发状态…'))
        var on = gw.enabled === true && gw.running === true
        var configured = gw.configured || {}
        var wantOn = typeof configured.enabled === 'boolean' ? configured.enabled : false
        var portText = lanPortDraft !== null ? lanPortDraft : String(gw.port ?? configured.port ?? '')
        var addresses = Array.isArray(gw.addresses) ? gw.addresses : []
        var baseUrl = gw.baseUrl || (addresses.length > 0 ? addresses[0] : null)
        var stats = gw.stats || {}
        var byRoute = {}
        ;(stats.byRoute || []).forEach(function (row) { if (row && row.route) byRoute[row.route] = row })
        return e('div', { style: S.lanPane },
          back,
          // 分组前端与「会话接管」两个开关已从界面隐藏：功能与 API 保留，
          // 需要时用 POST /group-front 打开（见 frontSetEnabled / frontSetRoute）。
          e('div', { style: S.lanBar },
            e('button', {
              style: wantOn ? Object.assign({}, S.toggle, S.toggleOn) : S.toggle,
              title: wantOn
                ? '关闭后局域网里立刻打不通（分组开关与别名都保留）'
                : '开启后本机会在 0.0.0.0 上监听，同网段设备都能连到这个端口；调用必须带访问令牌',
              onClick: function () { lanSetGateway({ enabled: !wantOn }) },
            }, e('span', { style: wantOn ? Object.assign({}, S.toggleKnob, S.toggleKnobOn) : S.toggleKnob })),
            e('span', { style: { fontSize: '12px', fontWeight: 600 } }, '局域网转发'),
            e('span', { style: { fontSize: '11px', opacity: .6 } }, on ? '监听中' : (wantOn ? '未启动' : '已关闭')),
            e('span', { style: { flex: 1 } }),
            e('span', { style: S.channelFact }, '端口'),
            e('input', {
              style: S.lanPort,
              value: portText,
              placeholder: '47021',
              onChange: function (ev) { setLanPortDraft(ev.target.value) },
              onBlur: function () {
                var v = String(portText).trim()
                setLanPortDraft(null)
                if (v === '' || v === String(gw.port ?? '')) return
                lanSetGateway({ port: v })
              },
              onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur() },
            }),
            e('button', { style: S.btn, title: '按当前设置重新监听（改完端口后想立刻生效就用它）', onClick: function () { lanSetGateway({ restart: true }) } }, '重启')),
          e('div', { style: S.lanRow },
            e('span', { style: S.channelFact }, on ? '接口地址' : '开启后接口地址'),
            baseUrl
              ? e('span', { style: S.lanAddr }, baseUrl)
              : e('span', { style: S.channelFact }, '尚未监听'),
            baseUrl && e('button', { style: S.btn, onClick: function () { copyText(baseUrl, 'lan-base') } },
              copied && copied.id === 'lan-base' ? (copied.ok ? '已复制' : '复制失败') : '复制'),
            addresses.length > 1 && e('span', { style: S.channelFact }, '（本机有多个网卡：' + addresses.slice(1).join('  ') + '）')),
          e('div', { style: S.channelFact },
            '客户端把 model 字段填下面某条路由名即可；兼容 OpenAI 的 /v1/chat/completions、/v1/responses 与 /v1/models。'),
          e('div', { style: S.lanRow },
            e('span', { style: S.channelFact }, '访问令牌'),
            e('span', { style: Object.assign({}, S.lanAddr, { fontSize: '12px' }) },
              lanToken === null
                ? '点「显示」读取'
                : (lanShowToken ? lanToken : lanToken.slice(0, 4) + '••••••••••••••••' + lanToken.slice(-4))),
            e('button', {
              style: S.btn,
              title: '令牌默认打码，避免投屏时被整屏带走',
              onClick: function () {
                if (lanToken === null) { lanLoadToken().then(function () { setLanShowToken(true) }); return }
                setLanShowToken(!lanShowToken)
              },
            }, lanShowToken ? '隐藏' : '显示'),
            e('button', {
              style: S.btn,
              onClick: function () {
                var t = lanToken !== null ? Promise.resolve(lanToken) : lanLoadToken()
                t.then(function (v) { if (v) copyText(v, 'lan-token') })
              },
            }, copied && copied.id === 'lan-token' ? (copied.ok ? '已复制' : '复制失败') : '复制'),
            e('button', { style: S.btn, title: '旧令牌立刻失效，已配好的客户端要换成新令牌', onClick: lanResetToken }, '重置'),
          ),
          e('div', { style: S.channelFact },
            '调用时要带 Authorization: Bearer <令牌>（也认 x-api-key 与 ?api_key=），没带或不对一律 401。'),
          e('div', { style: S.channelFact },
            gw.corsOrigin
              ? '跨站请求：只对来源 ' + gw.corsOrigin + ' 回 CORS 头。'
              : '跨站请求：默认一个 CORS 头都不回，浏览器里打开的其它网页调不动这个端口（curl / 桌面客户端不受影响）。'),
          gw.startError && e('div', { style: S.channelError }, '上次启动失败：' + gw.startError),
          !wantOn && e('div', { style: S.hint }, '总开关关着。打开它，再打开下面至少一个分组，局域网就能调用。'),
          e('div', { style: S.channelFact }, '累计：请求 ' + (stats.requests ?? 0) + ' · 成功 ' + (stats.ok ?? 0)
            + ' · 失败 ' + (stats.failed ?? 0) + ' · 静默换路由 ' + (stats.retried ?? 0) + ' 次'
            + (stats.active ? ' · 进行中 ' + stats.active : '')),
          lanMsg && e('div', { style: lanMsg.ok ? S.channelOk : S.channelError }, lanMsg.text),
          routeGroups.length === 0 && e('div', { style: S.hint }, '还没有路由分组，先去「路由分组」页签建一个。'),
          routeGroups.map(function (g) {
            var open = g.enabled !== false && g.lanEnabled === true
            var alias = (g.lanAlias === null || g.lanAlias === undefined ? '' : String(g.lanAlias))
            var routeName = alias || String(g.name)
            var draft = lanAliasDraft[g.id]
            var shownAlias = draft !== undefined ? draft : alias
            var row = byRoute[routeName] || null
            var total = row ? row.requests : 0
            return e('div', { key: g.id, style: S.channelCard },
              e('div', { style: S.channelHead },
                e('button', {
                  style: open ? Object.assign({}, S.toggle, S.toggleOn) : S.toggle,
                  title: open ? '关闭后这条路由立刻从 /v1/models 消失，调用返回 404' : '打开后这条分组以路由名对外开放',
                  onClick: function () { lanSetGroup(g.id, { lanEnabled: !open }) },
                }, e('span', { style: open ? Object.assign({}, S.toggleKnob, S.toggleKnobOn) : S.toggleKnob })),
                e('span', { style: S.channelTitle }, g.name),
                e('span', { style: S.channelFact }, (g.models || []).length + ' 个模型'),
                !open && e('span', { style: S.channelWarn }, g.enabled === false ? '分组本身已停用' : '未对外开放'),
                e('span', { style: { flex: 1 } }),
                e('span', { style: S.channelFact }, 'model：'),
                e('span', { style: Object.assign({}, S.lanAddr, { fontSize: '12px', fontWeight: 600 }) }, routeName),
                e('button', { style: S.btn, onClick: function () { copyText(routeName, 'lan-' + g.id) } },
                  copied && copied.id === 'lan-' + g.id ? (copied.ok ? '已复制' : '复制失败') : '复制')),
              e('div', { style: S.lanRow },
                e('span', { style: S.channelFact }, '路由名'),
                e('input', {
                  style: S.lanAlias,
                  value: shownAlias,
                  placeholder: String(g.name),
                  title: '留空即用分组名；改过之后老的调用继续用分组 id 也仍然打得到',
                  onChange: function (ev) {
                    var next = {}
                    Object.keys(lanAliasDraft).forEach(function (k) { next[k] = lanAliasDraft[k] })
                    next[g.id] = ev.target.value
                    setLanAliasDraft(next)
                  },
                  onBlur: function () {
                    var v = String(shownAlias).trim()
                    var next = {}
                    Object.keys(lanAliasDraft).forEach(function (k) { next[k] = lanAliasDraft[k] })
                    delete next[g.id]
                    setLanAliasDraft(next)
                    if (v === alias) return
                    lanSetGroup(g.id, { lanAlias: v })
                  },
                  onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur() },
                }),
                e('span', { style: S.channelFact }, '留空 = 用分组名'),
                total > 0 && e('span', { style: S.channelFact }, '接口调用 ' + total + ' 次'
                  + (row.ok ? ' · 成功 ' + row.ok : '') + (row.failed ? ' · 失败 ' + row.failed : '')),
                row && row.active > 0 && e('span', { style: S.channelOk }, '进行中 ' + row.active)),
              open && !on && e('div', { style: S.channelWarn }, '总开关没开，这条路由现在调不通。'),
              open && on && baseUrl && e('div', { style: S.channelFact }, '调用：POST ' + baseUrl.replace(/\/v1$/, '') + '/v1/chat/completions 或 /v1/responses，body 里 model 填「' + routeName + '」'))
          }),
          e('div', { style: S.channelFact }, '最近请求'),
          (!stats.recent || stats.recent.length === 0) && e('div', { style: S.hint }, '还没有局域网请求。'),
          (stats.recent || []).map(function (req, i) {
            var at = req.at ? new Date(req.at) : null
            var pad = function (n) { return n < 10 ? '0' + n : String(n) }
            var time = at ? pad(at.getHours()) + ':' + pad(at.getMinutes()) + ':' + pad(at.getSeconds()) : '--:--:--'
            return e('div', { key: i, style: Object.assign({}, S.channelFact, { fontSize: '11px' }) },
              time + ' · ' + req.route + ' · ' + (req.ok ? '成功' : '失败')
              + (req.candidate ? ' · ' + req.candidate : '')
              + (typeof req.ms === 'number' ? ' · ' + req.ms + 'ms' : '')
              + (req.code ? ' · ' + req.code : '')
              + (req.attempts > 1 ? ' · 换了 ' + (req.attempts - 1) + ' 次' : ''))
          }))
      }
      /**
       * 路由分组页签。
       *
       * 一张卡片 = 一个分组。页眉放身份与操作（绑定 / 编辑），下面一行一个模型。
       * 模型行按「左身份 · 中指标 · 右操作」三段排：
       *   - 左：候选次序徽标 + 显示名 + 「供应商/模型 · 思考强度 · 时段」；
       *   - 中：优先级、权重（仅加权模式）、并发上限 + 进行中读数，失焦即保存；
       *   - 右：上移 / 下移 / 失败恢复 / 禁用启用 / 移出。
       * 旧版把这些全塞进一个胶囊，一行十多个可点区域，扫读时找不到重点。
       */
      function groupTab() {
        var back = layout.fullscreen ? tabBack() : null
        // 目录里的显示名与供应商名：分组条目只存 provider/model，名字要现查目录
        var catOf = {}
        ;(catalog || []).forEach(function (c) { catOf[keyOf(c.provider, c.model)] = c })
        function nameOf(m) {
          var info = catOf[keyOf(m.provider, m.model)]
          return (info && info.name) ? info.name : m.model
        }
        function vendorOf(m) {
          var info = catOf[keyOf(m.provider, m.model)]
          return (info && info.providerName) ? info.providerName : m.provider
        }
        return e('div', { style: S.pane },
          e('div', { style: S.groupBarTop },
            back,
            e('span', { style: { fontSize: '13px', fontWeight: 600 } }, '路由分组'),
            e('span', { style: S.groupBarMeta }, routeGroups.length + ' 个分组'),
            e('button', {
              style: Object.assign({}, S.btnPrimary, { marginLeft: 'auto' }),
              onClick: function () { setEditing({ action: 'new', name: '', models: [] }) },
            }, '＋ 新建分组')),
          e('div', { style: S.hint },
            '会话绑定分组后，每次请求按优先级从小到大选模型；同优先级按页眉上的模式分派。优先级 / 权重 / 并发都能在行内直接改，失焦即保存。'),
          groupNotice && e('div', {
            style: {
              fontSize: '11px', padding: '4px 8px', marginBottom: '6px', borderRadius: '6px',
              color: groupNotice.ok ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-error-primary)',
            },
          }, groupNotice.text),
          // 并发上限保存失败：与模型页签、看板同一条 message（改的是同一张表）
          concNotice && e('div', {
            style: { fontSize: '11px', padding: '0 2px 6px', color: 'var(--dsw-alias-state-warn-label)' },
          }, concNotice.text),
          routeGroups.length === 0 && e('div', { style: S.emptyBox }, '还没有分组。点右上角「＋ 新建分组」开始。'),
          routeGroups.map(function (g) {
            var isBound = binding === g.id
            var weighted = g.mode === 'weighted'
            var list = (g.models || []).slice().sort(function (a, b) { return (a.priority ?? 99) - (b.priority ?? 99) })
            return e('div', { key: g.id, style: S.groupCard },
              e('div', { style: S.groupHead },
                e('span', { style: S.groupTitle }, g.name),
                e('span', { style: S.pill }, g.models.length + ' 个模型'),
                // 选择模式就地改：只动同层内部的挑法，不碰优先级，所以不必开编辑弹窗。
                // 只发 mode 一个字段——Host 的 PUT 在 body.models 缺省时不碰模型清单。
                e('select', {
                  style: S.groupModeSel,
                  value: g.mode || 'sequence',
                  title: '同优先级下的挑选方式：顺序按登记次序、轮询同层轮流、加权按权重随机（跨优先级仍按数字大小）',
                  onChange: function (ev) {
                    var mode = ev.target.value
                    setGroupNotice({ ok: true, text: '正在改「' + g.name + '」的选择模式…' })
                    apiSend(API + '/groups', 'PUT', { id: g.id, mode: mode })
                      .then(function (res) {
                        if (res && res.ok) setGroupNotice({ ok: true, text: '「' + g.name + '」改为' + modeLabel(mode) })
                        else setGroupNotice({ ok: false, text: (res && res.error) || '选择模式保存失败' })
                      })
                      .then(refreshStatus)
                      .catch(function (err) {
                        setGroupNotice({ ok: false, text: '选择模式保存失败：' + String(err && err.message ? err.message : err) })
                      })
                  },
                }, [
                  e('option', { key: 'sequence', value: 'sequence' }, '顺序'),
                  e('option', { key: 'roundrobin', value: 'roundrobin' }, '轮询'),
                  e('option', { key: 'weighted', value: 'weighted' }, '加权'),
                ]),
                isBound && e('span', { style: Object.assign({}, S.pill, S.pillAccent) }, '本会话已绑定'),
                e('span', { style: S.groupHeadActions },
                  isBound
                    ? e('button', { style: S.btn, onClick: function () { bindGroup(null) } }, '解除绑定')
                    : e('button', { style: S.btnPrimary, onClick: function () { bindGroup(g.id) } }, '绑定到本会话'),
                  e('button', {
                    style: S.btn,
                    onClick: function () { setEditing({ action: 'edit', id: g.id, name: g.name, mode: g.mode, models: (g.models || []).slice() }) },
                  }, '编辑'))),
              list.length === 0
                ? e('div', { style: S.groupEmptyRow }, '空分组 · 点「编辑」添加模型')
                : e('div', { style: S.groupModels }, list.map(function (m, idx) {
                  var k = keyOf(m.provider, m.model)
                  // Host 已经按裸渠道算好 failed（status.groups[].models[].failed）；
                  // 失败表本身按裸名存，所以两边任一命中即可，不依赖前缀写法。
                  var f = m.failed === true || lookupFailed(m.provider, m.model) !== null
                  var off = m.disabled === true
                  // 并发冷却：Host 因并发打满把它挡了几十秒，到期自动恢复。与「失败/禁用」
                  // 三者互不覆盖——冷却中的模型并没有坏，不该被执行线划掉。
                  var cd = m.capacityCooldown || null
                  var cdLeft = cd && typeof cd.until === 'number' ? Math.max(0, Math.round((cd.until - Date.now()) / 1000)) : 0
                  var cooling = cdLeft > 0
                  // 临时失败（上游限流 / 账号池整体受限）：上游让你等一会儿，到期自动恢复。
                  var tf = m.temporaryFailure || null
                  var tfLeft = tf && typeof tf.until === 'number' ? Math.max(0, Math.round((tf.until - Date.now()) / 1000)) : 0
                  var throttled = tfLeft > 0
                  var gate = timeGateSummary(m)
                  // 就地编辑的草稿键与并发现场。并发沿用看板 / 模型页签那套口径，
                  // 优先级 / 权重单独留一份草稿，避免整组回写回来时把正在敲的数顶掉。
                  var fk = g.id + '|' + k
                  var gconc = concStateOf(m, status)
                  return e('div', {
                    key: k,
                    style: Object.assign({}, S.mRow, f ? S.mRowFailed : {}, off ? S.mRowOff : {}),
                  },
                    e('span', {
                      style: Object.assign({}, S.mRank, idx === 0 ? S.mRankLead : {}),
                      title: '第 ' + (idx + 1) + ' 个候选：按优先级升序，同优先级按登记次序',
                    }, String(idx + 1)),
                    e('div', { style: S.mIdent, title: m.provider + '/' + m.model },
                      e('span', { style: S.mName }, nameOf(m)),
                      e('span', { style: S.mMeta },
                        e('span', { style: S.mMetaId, title: vendorOf(m) + '/' + m.model },
                          vendorOf(m) + '/' + m.model + (m.effort ? ' · ' + m.effort : '')))),
                    e('div', { style: S.mFlags },
                      cooling && e('span', {
                        style: Object.assign({}, S.pill, S.pillWarn),
                        title: cd.reason || '并发已满，等冷却结束自动恢复',
                      }, '并发满 ' + cdLeft + 's'),
                      throttled && e('span', {
                        style: Object.assign({}, S.pill, S.pillWarn),
                        title: tf.reason || '上游限流，等冷却结束自动恢复',
                      }, '限流 ' + tfLeft + 's')),
                    e('div', { style: S.mFields },
                      e('label', { style: S.mField, title: '优先级：数字越小越先；改完失焦即保存' },
                        e('span', { style: S.mFieldLabel }, '优先级'),
                        e('input', {
                          type: 'number', min: '1', max: '999',
                          style: Object.assign({}, S.prio, { width: '40px', flex: '0 0 auto' }),
                          value: (grpFieldDraft[fk] && grpFieldDraft[fk].p !== undefined)
                            ? grpFieldDraft[fk].p : String(m.priority ?? 99),
                          onChange: function (ev) { grpFieldSet(fk, 'p', ev.target.value) },
                          onBlur: function (ev) {
                            var n = Number(ev.target.value)
                            grpFieldClear(fk, 'p')
                            if (!isFinite(n) || n < 1 || n > 999) return
                            // 没改就不要再 PUT 一次：失焦即存，但「点进去又点出来」不该刷新整组
                            if (Math.round(n) === Number(m.priority ?? 99)) return
                            patchGroupModel(g, m.provider, m.model, { priority: Math.round(n) })
                          },
                          onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur() },
                        })),
                      // 权重只在「加权」模式下有意义：模式切走就收起这个框，免得改了却不生效。
                      // 已存的值仍留在条目里，切回加权会再显示（不丢配置）。
                      weighted && e('label', { style: S.mField, title: '同优先级下的分配权重（正整数，缺省 1）；改完失焦即保存' },
                        e('span', { style: S.mFieldLabel }, '权重'),
                        e('input', {
                          type: 'number', min: '1', max: '999',
                          style: Object.assign({}, S.prio, { width: '40px', flex: '0 0 auto' }),
                          value: (grpFieldDraft[fk] && grpFieldDraft[fk].w !== undefined)
                            ? grpFieldDraft[fk].w : String(m.weight ?? 1),
                          onChange: function (ev) { grpFieldSet(fk, 'w', ev.target.value) },
                          onBlur: function (ev) {
                            var n = Number(ev.target.value)
                            grpFieldClear(fk, 'w')
                            if (!isFinite(n) || n < 1 || n > 999) return
                            if (Math.round(n) === Number(m.weight ?? 1)) return
                            patchGroupModel(g, m.provider, m.model, { weight: Math.round(n) })
                          },
                          onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur() },
                        })),
                      e('label', { style: S.mField, title: '按模型的全局并发上限（对所有分组统一生效）；留空回落到默认上限' },
                        e('span', { style: S.mFieldLabel }, '并发'),
                        e('input', {
                          type: 'text', inputMode: 'numeric', autoComplete: 'off', maxLength: 3,
                          style: Object.assign({}, S.modelConcInput, { width: '44px', flex: '0 0 auto' }),
                          value: concDraft[k] !== undefined ? concDraft[k]
                            : (gconc.explicit === null ? '' : String(gconc.explicit)),
                          placeholder: '默认',
                          onChange: function (ev) { concDraftSet(k, ev.target.value) },
                          onBlur: function () { concBlur(k, m.provider, m.model) },
                          onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur() },
                        }),
                        e('span', { style: S.mRead, title: '当前进行中 / 生效上限' }, fmtInflight(gconc.inflight, gconc.effective)))),
                    e('div', { style: S.mActions },
                      // 上移 / 下移：一步一位。首 / 末位没有可去的方向，按钮压暗并禁用。
                      e('button', {
                        style: Object.assign({}, S.mBtn, S.mIcon, idx === 0 ? S.mIconOff : {}),
                        disabled: idx === 0,
                        title: '上移一位（数字更小、更优先）',
                        onClick: function (ev) { ev.stopPropagation(); moveGroupModel(g, idx, -1) },
                      }, '↑'),
                      e('button', {
                        style: Object.assign({}, S.mBtn, S.mIcon, idx === list.length - 1 ? S.mIconOff : {}),
                        disabled: idx === list.length - 1,
                        title: '下移一位（数字更大、更靠后）',
                        onClick: function (ev) { ev.stopPropagation(); moveGroupModel(g, idx, 1) },
                      }, '↓'),
                      // 失败：已失败则提供恢复，否则提供手动标记
                      f
                        ? e('button', {
                          style: S.mBtn,
                          title: '恢复这个模型的失败状态（立即重新参与路由）',
                          onClick: function (ev) {
                            ev.stopPropagation()
                            apiSend(API + '/failed/reset', 'POST', { provider: m.provider, model: m.model }).then(refreshStatus)
                          },
                        }, '恢复')
                        : e('button', {
                          style: S.mBtn,
                          title: '手动标记为当日失败（与自动失败同一份记录，可随时恢复）',
                          onClick: function (ev) {
                            ev.stopPropagation()
                            apiSend(API + '/failed/mark', 'POST', { provider: m.provider, model: m.model }).then(refreshStatus)
                          },
                        }, '失败'),
                      // 禁用：开/关写入分组条目的 disabled 字段（持久化，不随日期过期）
                      e('button', {
                        style: off ? Object.assign({}, S.mBtn, S.mBtnOn) : S.mBtn,
                        title: off
                          ? '已禁用：在所有分组里都不参与路由。点击恢复参与路由'
                          : '禁用：在所有分组里都不再参与路由（持久，不像失败那样每天自动恢复）',
                        onClick: function (ev) {
                          ev.stopPropagation()
                          // Host 只改**这一条路由**（严格身份匹配）。裸名条目若同时对上
                          // 多条同名路由，Host 会回 409 并列出候选而不是默默全改——
                          // 那种情况下必须把话说清楚，否则用户点了按钮看到没反应，
                          // 只会以为是坏了（旧版正是「一次点击连带关掉几条」的现场）。
                          apiSend(API + '/groups/model-disabled', 'POST', {
                            provider: m.provider, model: m.model, disabled: !off,
                          }).then(function (res) {
                            if (res && res.ok) {
                              if (res.groups > 1) {
                                setGroupNotice({ ok: true, text: '已' + (off ? '启用' : '禁用') + ' ' + (res.targets || []).map(function (t) { return t.provider }).join('、') })
                              }
                              return refreshStatus()
                            }
                            var cands = (res && res.candidates) || []
                            var heads = cands.map(function (c) { return c.provider }).join('、')
                            setGroupNotice({
                              ok: false,
                              text: (res && res.error ? res.error : '操作失败')
                                + (heads ? '。点「' + (off ? '启用' : '禁用') + '」时请带上具体的提供商：' + heads : '')
                                + '（这几条路由连着不同的账号池，不能按同一个名字一起改）',
                            })
                            return refreshStatus()
                          })
                        },
                      }, off ? '启用' : '禁用'),
                      // 移出分组：与「禁用」区分开——那个留条目，这个删条目
                      e('button', {
                        style: Object.assign({}, S.mBtn, S.mIcon, S.mBtnDanger),
                        title: '移出本分组：删掉这条（其它分组与禁用状态不受影响），要加回来去「模型」页签',
                        onClick: function (ev) { ev.stopPropagation(); removeGroupModel(g, m.provider, m.model) },
                      }, '✕')),
                    // 时间闸门独占本行的第二行，整行宽：摘要最宽 80% 且长时换行、不省略，
                    // 行尾靠右留给状态标签（已禁用）——它持久存在，压暗整行后也要看得见。
                    // 行首是 ⏱ 图标（与编辑弹窗里的那个按钮同一个字形），图标和摘要都能点：
                    // **直接弹出这个模型的闸门配置页**，不再先打开「编辑分组」再套一层。
                    // 没配闸门也留这一行，否则「给这个模型加时段」在页签上就没有入口。
                    e('div', { style: S.mGateRow },
                      e('button', {
                        type: 'button',
                        style: S.mGateIcon,
                        'aria-label': '设置时间闸门',
                        title: (gate ? '时间闸门：' + gate : '还没有时间闸门（全天候参与）') + '\n点击设置这个模型的时段与星期',
                        onClick: function () { setGateTarget({ groupId: g.id, draft: m }) },
                        onMouseEnter: function (ev) { ev.currentTarget.style.color = 'var(--dsw-alias-label-secondary)' },
                        onMouseLeave: function (ev) { ev.currentTarget.style.color = '' },
                      }, '\u23f1'),
                      e('button', {
                        type: 'button',
                        style: S.mGate,
                        title: gate ? '时间闸门：' + gate + '\n点击修改' : '全天候参与，点击设置时段与星期',
                        onClick: function () { setGateTarget({ groupId: g.id, draft: m }) },
                        onMouseEnter: function (ev) { ev.currentTarget.style.color = 'var(--dsw-alias-label-secondary)' },
                        onMouseLeave: function (ev) { ev.currentTarget.style.color = '' },
                      }, gate || '全天候'),
                      // 「当日失败 / 已禁用」挪到闸门行尾靠右：整行压暗后仍要能一眼看到；
                      // 冷却 / 限流的倒计时留在中间状态区（带剩余秒数，跟指标挨着更顺）。
                      f && e('span', { style: Object.assign({}, S.pill, S.pillWarn, S.mGateTag) }, '当日失败'),
                      off && e('span', { style: Object.assign({}, S.pill, S.mGateTag) }, '已禁用')))
                })))
          }))
      }

      /**
       * 表头点击：升序 → 降序 → 回到默认序。
       * 三态循环让用户不必猜「再点一次会怎样」，也能明确退出排序。
       *
       * 每次点击都把结果写回 Host（settings.json 的 metricsSort），这样刷新页面
       * 或换浏览器回来还是这个排序。写失败不打断界面：本地状态已经生效，
       * 下次打开退回默认序而已。
       */
      function toggleSort(key) {
        var next
        if (!sort || sort.key !== key) next = { key: key, dir: 'asc' }
        else if (sort.dir === 'asc') next = { key: key, dir: 'desc' }
        else next = null
        setSortDirty(true)
        setSort(next)
        apiSend(API + '/settings', 'POST', { metricsSort: next }).catch(function () { })
      }

      /**
       * 看板与分组页签共用的刷新：metrics 与 status 一起重取（并发上限两边都显示）。
       *
       * 用 rangeRef.current 而不是闭包里的 range：测速轮询 effect 只在 running
       * 变化时重建，它结束时调的正是这个函数，而那时 range 可能已经变了。
       */
      function refreshMetrics() {
        return Promise.all([loadMetrics(rangeRef.current), loadStatus()]).then(function (res) {
          if (res[0]) setMetrics(res[0])
          if (res[1]) setStatus(res[1])
        }).catch(function () { })
      }

      /**
       * 并发输入框敲键：只改本地草稿，**不发请求**。
       *
       * 提交必须等失焦 / 回车（见 commitConcurrency）。每个按键提交一次有三个
       * 后果，用户报的三件事正好对上：清空重打时中间那个空值会先提交一次「清除」，
       * 配置当场跳掉；3 秒轮询回来的值把正在敲的数字顶掉，两位以上的数打不完；
       * 每次提交又各写一把键，旧写法与新写法来回叠，输入框显示的数字与真正生效的
       * 那个数从此永久分叉。
       *
       * 草稿键用**正在编辑的那把身份**（调用方给的），不在这里换成别的写法。
       */
      function concDraftSet(k, raw) {
        var next = Object.assign({}, concDraft)
        next[k] = concDigits(raw)
        setConcDraft(next)
      }

      /**
       * 并发上限按模型持久化（POST /model-concurrency，对所有分组统一生效）。
       *
       * 只在失焦 / 回车时调用——与「默认并发」同一个规矩（见
       * commitDefaultConcurrency 的注释）：数字框清空重打时会先经过一个空值，
       * 那个中间态一旦提交，等于用户没说过的「清除覆盖」，还会触发一次全表刷新。
       *
       * 三种结局：
       *  · 空 / 0 → concurrency: null，清掉覆盖、回落到默认上限；
       *  · 1..999 的整数 → 写死这个上限；
       *  · 其余（小数、负数、超范围）→ 报错并保留草稿，**不提交**，让用户接着改，
       *    而不是静默取整后回写一个他没敲过的数。
       */
      function commitConcurrency(provider, model, raw) {
        var k = keyOf(provider, model)
        var text = String(raw == null ? '' : raw).trim()
        var blank = text === '' || Number(text) === 0
        var limit = validConc(text)
        if (limit === null && !blank) {
          setConcNotice({
            ok: false,
            text: '并发上限需为 1..999 的整数（留空或 0 = 跟随默认上限），' + provider + '/' + model + ' 这次没有保存',
          })
          // 草稿留着：用户可以就地改对再失焦，不必重新敲一遍。
          return
        }
        setConcNotice(null)
        apiSend(API + '/model-concurrency', 'POST', {
          provider: provider, model: model, concurrency: limit,
        }).then(function (res) {
          if (res && res.ok === false) {
            setConcNotice({ ok: false, text: '并发上限保存失败：' + String(res.error || '未知原因') })
            return false
          }
          // **先等新值回到 /status、/metrics，再丢草稿。** 立刻丢草稿会让输入框在
          // 刷新回来之前的一小段时间里显示旧数字——那正是用户报的「又跳回 20」。
          return refreshMetrics().then(function () { return true })
        }).then(function (saved) {
          if (saved !== true) return
          setConcDraft(function (prev) {
            if (prev[k] === undefined) return prev
            var cleared = Object.assign({}, prev)
            delete cleared[k]
            return cleared
          })
        }).catch(function (err) {
          setConcNotice({ ok: false, text: '并发上限保存失败：' + String(err && err.message ? err.message : err) })
        })
      }

      /**
       * 失焦：把草稿换成这台机器上真正生效的那个值。
       *
       * 草稿是**原样不提交**就丢掉——没碰过的框不该因为一次点击就写一遍配置。
       * 丢掉之后输入框回落到 Host 的 concurrencyExplicit，看见的数字与生效的数字
       * 从此是同一个。
       */
      function concBlur(k, provider, model) {
        // 没敲过这个框：什么都不做，别为一次点击写一遍配置。
        if (concDraft[k] === undefined) return
        commitConcurrency(provider, model, concDraft[k])
      }

      /**
       * 默认并发上限（面板级）：POST /settings 的 defaultConcurrency。
       *
       * 与模型级并发不同，它作用于所有**没单独设上限**的模型；模型级那条永远优先。
       * 留空 = 清掉界面上的覆盖、回落到 config.defaultConcurrency；0 = 不限。
       *
       * 提交放在失焦/回车而不是每次敲键：数字框清空重打时会先经过一个空值，
       * 那个中间态若立刻提交，等于用户没说过的「清除覆盖」，还会触发一次全表刷新。
       */
      function commitDefaultConcurrency(raw) {
        var text = String(raw).trim()
        var payload = null
        if (text !== '') {
          var n = Number(text)
          if (!Number.isInteger(n) || n < 0 || n > 999) {
            setOrderNotice({ ok: false, text: '默认并发需为 0..999 的整数（0 = 不限），或留空跟随配置' })
            setDefConcDraft(null)
            return
          }
          payload = n
        }
        apiSend(API + '/settings', 'POST', { defaultConcurrency: payload })
          .then(function (r) {
            if (r && r.ok === false) {
              setOrderNotice({ ok: false, text: '默认并发保存失败：' + String(r.error || '未知原因') })
              setDefConcDraft(null)
              return null
            }
            setOrderNotice(null)
            setDefConcDraft(null)
            return refreshMetrics()
          })
          .catch(function (e) {
            setOrderNotice({ ok: false, text: '默认并发保存失败：' + String(e && e.message ? e.message : e) })
            setDefConcDraft(null)
          })
      }

      /**
       * 恢复一个模型的当日失败：/failed/reset 带 provider/model 时只清这一个模型，
       * 不会连带清掉其它分组里也在失败名单上的模型。看板与「失败模型」页签共用。
       */
      function restoreFailed(provider, model) {
        apiSend(API + '/failed/reset', 'POST', { provider: provider, model: model })
          .then(function () { return refreshMetrics() })
          .then(function () { return refreshStatus() })
      }

      /**
       * 看板操作条上的批量恢复：只清当前分组（分组下拉选的那个）里的失败模型。
       * 不带 body 的 /failed/reset 会清掉全天全部失败，跨了分组就是越权，所以这里
       * 逐个模型调。
       */
      function restoreFailedInScope(rows) {
        if (rows.length === 0) return
        setOrderNotice({ ok: true, text: '正在恢复 ' + rows.length + ' 个模型的失败状态…' })
        Promise.all(rows.map(function (r) {
          return apiSend(API + '/failed/reset', 'POST', { provider: r.provider, model: r.model })
        })).then(function () {
          setOrderNotice({ ok: true, text: '已恢复 ' + rows.length + ' 个模型，立即重新参与路由' })
          return refreshMetrics()
        }).then(function () { return refreshStatus() })
          .catch(function (e) {
            setOrderNotice({ ok: false, text: '恢复失败：' + String(e && e.message ? e.message : e) })
          })
      }

      /**
       * 从路由移除：把这个模型从所在分组的模型清单里摘掉，分组里其余模型与
       * 它们的优先级都不动。与「禁用」的区别：禁用留着条目、只是不参与路由；
       * 移除连条目一起删，想加回来得从「模型」页签重新 ＋。
       *
       * 看板一行 = 一个渠道 + 一个模型（可能同时属于多个分组），而「移除」是
       * 分组级的动作，所以只动这一行所属的那个分组（groupId 来自 metrics 行）；
       * 要让某个模型彻底离开路由，得在每个分组里各移除一次。
       */
      function removeFromRouting(provider, model, groupId) {
        var g = routeGroups.find(function (x) { return x.id === groupId })
        if (!g) { setOrderNotice({ ok: false, text: '分组信息已过期，刷新后再试' }); return }
        var models = g.models || []
        // 按 providerSame 比对，不能按原文 ===：看板行上的 provider 是注册表 id
        // （ofm-trae），分组条目多半写裸 trae，原文相等会把「要点的那一行」过滤掉，
        // 于是 PUT 送上去的清单与原来一模一样，Host 看起来像成功、实际一条没删。
        var rest = models.filter(function (m) { return !(providerSame(m.provider, provider) && m.model === model) })
        if (rest.length === models.length) return
        setOrderNotice({ ok: true, text: '正在把 ' + provider + '/' + model + ' 从「' + g.name + '」移除…' })
        apiSend(API + '/groups', 'PUT', { id: groupId, models: rest })
          .then(function (res) {
            if (res && res.ok) {
              setOrderNotice({ ok: true, text: '已从「' + g.name + '」移除 ' + provider + '/' + model })
              return refreshMetrics()
            }
            setOrderNotice({ ok: false, text: (res && res.error) || '移除失败' })
          })
          .then(function () { return refreshStatus() })
          .catch(function (e) {
            setOrderNotice({ ok: false, text: '移除失败：' + String(e && e.message ? e.message : e) })
          })
      }

      /**
       * 数据看板：把 /metrics 的每一行整理成看板行，默认按分组 + 优先级排序。
       *
       * Host v95 起一行 = 一个渠道 + 一个模型（多分组去重），行自带 groups /
       * groupNames；旧 Host 只有 groupId / groupName，这里补成单元素列表，让渲染
       * 与分组筛选只有一条路径。priority 不在 metrics 行里，按第一个分组到
       * status.groups 的条目里取（providerSame 容忍裸 id 与注册表 id 的差异）。
       *
       * sort 为 { key, dir } 时按该列覆盖默认序：同值由稳定排序保持默认序，
       * 而 null（无采样、不限并发）无论升降序都排在最后，避免空行挤走有用的行。
       */
      function metricsSortedRows(rawRows, sort) {
        var items = rawRows.map(function (r) {
          // Host v95 起，一行按「渠道 + 模型」去重，groups 给出它所属的全部分组；
          // 旧 Host 只有单个 groupId/groupName，这里照样补成一条，渲染与筛选不用分叉。
          var list = Array.isArray(r.groups) && r.groups.length > 0
            ? r.groups.filter(function (g) { return g && g.id })
            : (r.groupId ? [{ id: r.groupId, name: r.groupName || r.groupId }] : [])
          // groupNames 优先用 Host 摊平好的；没有就按 groups 的名字推。
          var names = Array.isArray(r.groupNames)
            ? r.groupNames.filter(function (n) { return typeof n === 'string' && n !== '' })
            : list.map(function (g) { return g.name || g.id })
          if (names.length === 0 && r.groupName) names = [r.groupName]
          return {
            row: r,
            groups: list,
            groupNames: names,
            // 默认序（以及下面按分组取值）只关心「首个分组 → 优先级」
            groupName: names.length > 0 ? names[0] : '',
            priority: list.length > 0 ? groupPriorityIn(routeGroups, list[0].id, r.provider, r.model) : 99,
            groupId: list.length > 0 ? list[0].id : '',
          }
        }).sort(function (a, b) {
          if (a.groupName !== b.groupName) return a.groupName < b.groupName ? -1 : 1
          if (a.priority !== b.priority) return a.priority - b.priority
          if (a.row.provider !== b.row.provider) return a.row.provider < b.row.provider ? -1 : 1
          return a.row.model < b.row.model ? -1 : a.row.model > b.row.model ? 1 : 0
        })
        if (!sort || !sort.key) return items
        var dir = sort.dir === 'desc' ? -1 : 1
        return items.sort(function (a, b) {
          var av = metricsSortValue(a.row, sort.key)
          var bv = metricsSortValue(b.row, sort.key)
          var an = av === null || av === undefined
          var bn = bv === null || bv === undefined
          if (an && bn) return 0
          if (an) return 1
          if (bn) return -1
          if (av === bv) return 0
          return (av < bv ? -1 : 1) * dir
        })
      }

      /** 状态列权重：0 正常 → 1 已禁用 → 2 当日失败 → 3 并发冷却（▲ 健康在前，▼ 异常在前） */
      function metricsStatusRank(r) {
        if (isNum(r.capacityUntil) && r.capacityUntil > Date.now()) return 3
        if (r.failed) return 2
        if (r.disabled) return 1
        return 0
      }

      /** 某一列的排序值；null 表示「没有数据」，排序时恒定垫底 */
      function metricsSortValue(r, key) {
        if (key === 'model') return r.provider + '/' + r.model
        // 成功率按 ratio 排（不是按字符串），没样本的行垫底
        if (key === 'rate') return rateOf(r)
        if (key === 'ttft') return isNum(r.ttftP50) ? r.ttftP50 : null
        if (key === 'tps') return isNum(r.tpsP50) ? r.tpsP50 : null
        // token 列看的是「所选区间内的总量」（表格里的大字就是它），所以按同一个数
        // 排，而不是按历史总量——否则点这个表头排出来的序和肉眼看到的数不一致。
        if (key === 'tokens') return rangeTokensOf(r)
        // 并发列按「生效上限」排：不限（null）垫底，与显示一致
        if (key === 'conc') return Number.isInteger(r.concurrency) && r.concurrency > 0 ? r.concurrency : null
        return metricsStatusRank(r)
      }

      /**
       * 某行**所选区间内**的 token 总量（输入 + 输出，**含缓存命中**），
       * null = 区间内没有采样。
       *
       * Host 在同一批样本上算好区间内的合计（inTokens / outTokens /
       * cacheReadTokens / cacheWriteTokens），所以它跟着日期筛选走：筛到某一天，
       * 这个数就只算那一天的用量。
       *
       * DSH 的 usage 把缓存命中拆成 cacheReadTokens / cacheWriteTokens 单独报，
       * 它们是**输入**的一部分（billed input = 三者之和，见
       * packages/llm/llm/src/types.ts 的 TokenUsage 注释）。只加 inputTokens
       * 会把命中缓存的那部分整段丢掉，所以这里必须一并计入。
       */
      function rangeTokensOf(r) {
        // 区间内没有一条样本报了 usage，就当「没记」而不是「用了 0」：0 会被读成
        // 「这个模型今天确实没烧 token」，与「provider 不报 usage」是两件事。
        var tokenSamples = isNum(r.tokenSamples) ? r.tokenSamples : 0
        if (tokenSamples <= 0) return null
        var inT = isNum(r.inTokens) ? r.inTokens : 0
        var outT = isNum(r.outTokens) ? r.outTokens : 0
        var crT = isNum(r.cacheReadTokens) ? r.cacheReadTokens : 0
        var cwT = isNum(r.cacheWriteTokens) ? r.cacheWriteTokens : 0
        return inT + outT + crT + cwT
      }

      /**
       * 某行的历史 token 总量（输入 + 输出，**含缓存命中**），null = 一次 usage 都没报过。
       *
       * 「历史」指不随日期筛选变化的全量样本，由 Host 的 lifetime*Tokens 提供；
       * 旧版 Host 没有这些字段时回落到区间内的合计，至少不会一片空白。
       */
      function lifetimeTokensOf(r) {
        var inT = isNum(r.lifetimeInTokens) ? r.lifetimeInTokens : r.inTokens
        var outT = isNum(r.lifetimeOutTokens) ? r.lifetimeOutTokens : r.outTokens
        var crT = isNum(r.lifetimeCacheReadTokens) ? r.lifetimeCacheReadTokens : r.cacheReadTokens
        var cwT = isNum(r.lifetimeCacheWriteTokens) ? r.lifetimeCacheWriteTokens : r.cacheWriteTokens
        var hasIn = isNum(inT)
        var hasOut = isNum(outT)
        var hasCache = isNum(crT) || isNum(cwT)
        if (!hasIn && !hasOut && !hasCache) return null
        return (hasIn ? inT : 0) + (hasOut ? outT : 0) + (hasCache ? crT : 0) + (hasCache ? cwT : 0)
      }

      /**
       * 当前筛选区间内所有模型的 token 合计（输入 + 输出 + 缓存命中 + 缓存写入）。
       *
       * 与每行 token 大字共用 rangeTokensOf，口径一致，所以「表里每行加起来」等于这个数。
       * 一行按「渠道 + 模型」去重、同一份样本只有一行，加总不会把同一批样本算两次。
       * 一个报了 usage 的样本都没有时返回 null（不是 0）：0 会被读成「这个区间确实没用」。
       */
      function rangeTokensTotal(rows) {
        var counted = 0
        var totalIn = 0
        var totalCacheRead = 0
        var totalCacheWrite = 0
        var totalOut = 0
        for (var i = 0; i < rows.length; i++) {
          var r = rows[i]
          if (!(r.tokenSamples > 0)) continue
          counted++
          totalIn += isNum(r.inTokens) ? r.inTokens : 0
          totalCacheRead += isNum(r.cacheReadTokens) ? r.cacheReadTokens : 0
          totalCacheWrite += isNum(r.cacheWriteTokens) ? r.cacheWriteTokens : 0
          totalOut += isNum(r.outTokens) ? r.outTokens : 0
        }
        if (counted === 0) return null
        return {
          total: totalIn + totalCacheRead + totalCacheWrite + totalOut,
          in: totalIn,
          cacheRead: totalCacheRead,
          cacheWrite: totalCacheWrite,
          out: totalOut,
          rows: counted,
        }
      }

      /** 某行历史输入里命中缓存的比例（0~1），null = 不知道 / 没有输入量 */
      function lifetimeCacheHitRatioOf(r) {
        var inT = isNum(r.lifetimeInTokens) ? r.lifetimeInTokens : r.inTokens
        var crT = isNum(r.lifetimeCacheReadTokens) ? r.lifetimeCacheReadTokens : r.cacheReadTokens
        var cwT = isNum(r.lifetimeCacheWriteTokens) ? r.lifetimeCacheWriteTokens : r.cacheWriteTokens
        if (!isNum(inT) || !isNum(crT) && !isNum(cwT)) return null
        var cacheT = isNum(crT) ? crT : 0
        var writeT = isNum(cwT) ? cwT : 0
        var billedInput = inT + cacheT + writeT
        if (billedInput <= 0) return null
        return (cacheT + writeT) / billedInput
      }

      /**
       * 给定一组用量算缓存命中率（0~1），null = 没有输入量，算不出。
       *
       * 缓存命中的 token 是**输入**的一部分（billed input = 输入 + 缓存命中 +
       * 缓存写入），所以分母是三者之和，不是「输入 + 输出」。
       */
      function cacheHitRatioOf(inT, readT, writeT) {
        var input = isNum(inT) ? inT : 0
        var read = isNum(readT) ? readT : 0
        var write = isNum(writeT) ? writeT : 0
        var billedInput = input + read + write
        if (billedInput <= 0) return null
        return (read + write) / billedInput
      }

      /** 某行是否有任何采样（决定它是否参与「按当前排序重设优先级」） */
      function hasSamples(r) { return isNum(r.samples) && r.samples > 0 }

      /**
       * 这一行的错误详情：错误码 + 完整报错文案（悬停看）。
       *
       * 当日失败的模型优先用失败记录里的原因（那是「所有重试耗尽后」的最终结论），
       * 没有失败记录时用最近一次采样失败的信息。两处都没有就返回 null——
       * 与其显示一个空壳错误码，不如什么都不显示。
       */
      function errorDetailOf(r, k) {
        // 看板行的 provider 是分组条目原文（可能带前缀也可能是裸名），失败表的写法不必
        // 相同：failedIndexOf 精确优先、裸名兜底，两条同名路由各查各的。
        var det = typeof r.provider === 'string' ? failedIndexOf((status && status.failed) || [])(r.provider, r.model) : null
        var code = null
        var message = null
        var source = null
        if (det && det.code) {
          code = String(det.code)
          message = det.reason ? String(det.reason) : null
          source = '当日失败记录'
        } else if (r.lastErrorCode) {
          code = String(r.lastErrorCode)
          message = r.lastErrorMessage ? String(r.lastErrorMessage) : null
          source = '最近一次采样失败'
        }
        if (!code) return null
        var title = source + '：' + code
        if (message) title += '\n\n' + message
        return { code: code, message: message, source: source, title: title }
      }

      function dashboardTab() {
        var rows = (metrics && metrics.rows) || []
        // defaultConcurrency 以 metrics 为准，旧版 Host 没有该字段时回落到 status
        var fallbackConc = status && typeof status.defaultConcurrency === 'number' ? status.defaultConcurrency : null
        var defConc = metrics && typeof metrics.defaultConcurrency === 'number' ? metrics.defaultConcurrency : fallbackConc
        // 注意：不要在这里自己拿原文键去 status.modelConcurrency 里查「显式配置」。
        // metrics 行里的 concurrency 是「生效上限」（已并入 defaultConcurrency），
        // 显式值改由每行的 concurrencyExplicit 提供（见下面 concStateOf 的调用）——
        // 那张表的键是 Host 按路由身份 + 归一化模型名写的，界面拼原文键只会读到旧写法，
        // 于是「输入 5、配置也成了 5，回头又跳回 20」。
        var sorted = metricsSortedRows(rows, sort)
        var noneSampled = rows.length > 0 && rows.every(function (r) { return !(r.samples > 0) })
        var now = Date.now()
        var defaultHint = defConc === null ? '' : (defConc === 0 ? '当前默认不限（0）' : '当前默认 ' + defConc)
        // 默认视角（今天）不算「筛选」：提示只在用户换了日期或点了「全部」时出现，
        // 否则一进看板就挂着一句灰字，把默认状态说成被动选择。
        var today = beijingToday()
        var rangeFiltered = !!(range.since || range.until)
          && !(range.since === today && range.until === today)
        // 区间合计：把各行「区间内用量」加总，与每行 token 大字同口径，改日期即跟着变。
        var rangeTotals = rangeTokensTotal(rows)
        // 实时总并发：把各行当前正在进行的请求数（inflight）加总。它是采样时刻的
        // 现场快照，与日期筛选无关、跟着在跑请求实时涨落，所以不跟区间合计一起隐藏
        // ——一条 usage 都没报时区间合计整块不画，实时并发仍要能看。
        var liveConcTotal = rows.reduce(function (acc, r) {
          return acc + (Number(r.inflight) || 0)
        }, 0)

        // ---- 「按当前排序重设优先级」与「一键测速」共用的一份目标清单 ----
        //
        // 看板一次展示所有分组，而优先级是分组内的属性：重设必须落到某一个分组上。
        // 由上面的分组下拉选择；缺省取排序后第一行所属分组（最常见的用法：看板里
        // 就一个分组）。samplesOf 决定「有没有数据」——没有采样的模型被排除，
        // 既不参与重排、也不重置它的优先级。
        var groupOptions = []
        var seenGroup = {}
        sorted.forEach(function (it) {
          // 一行可能跨多个分组（Host v95 的 row.groups）：每个分组都要能选到，
          // 否则只在「第二个分组」里的渠道会从下拉里消失。
          (it.groups || []).forEach(function (g) {
            if (!g || !g.id || seenGroup[g.id]) return
            seenGroup[g.id] = true
            groupOptions.push({ id: g.id, name: g.name || g.id })
          })
        })
        /**
         * 这一行是否属于某个分组。跨分组的一行会同时算进每个它所属分组的目标清单，
         * 否则「重设优先级 / 一键测速 / 批量恢复」会漏掉共享到别的分组里的模型。
         */
        function rowInGroup(it, gid) {
          if (!gid) return false
          var list = it.groups
          if (Array.isArray(list) && list.length > 0) {
            return list.some(function (x) { return x && x.id === gid })
          }
          return false
        }
        var effOrderGroupId = orderGroupId || (groupOptions.length > 0 ? groupOptions[0].id : '')
        /**
         * 有采样、属于目标分组、且没被手动禁用的行：按当前排序的先后顺序。
         *
         * 还要求这一行在**该分组的条目清单里真的存在**（groupEntryIn 能找到）：
         * /metrics 行由「分组目录」摊出来，正常必然能找到；但分组刚被别处改过、
         * 而看板还拿着旧响应时，界面会列出一行、Host 却认为它不属于这个组。
         * 用它过滤后，按钮的可点状态、提示里的数字与请求里的清单三者一致。
         */
        var orderTargets = sorted.filter(function (it) {
          if (!rowInGroup(it, effOrderGroupId)) return false
          if (!hasSamples(it.row) || it.row.disabled === true) return false
          // 分组目录还没到（status 首次加载）时不拿它做判据，否则按钮会白闪一下
          // 「无带数据模型」；清单本身仍会在 applyReorderPriority 里按条目现取。
          if (routeGroups.length === 0) return true
          return groupEntryIn(routeGroups, effOrderGroupId, it.row.provider, it.row.model) !== null
        })
        // 测速目标：同样只测有数据之外也要测——「一键测速」的价值恰恰在于给
        // 还没采样的模型补数据，所以这里不按 samples 过滤，只排除已禁用的。
        // 送行上的 provider（可能是注册表 id）：Host 的 probeModel 会用
        // liveProviderIdOf 解析成实际路由，注册表 id 与裸名都能落到同一条。
        var speedTargets = sorted.filter(function (it) {
          return rowInGroup(it, effOrderGroupId) && it.row.disabled !== true
        }).map(function (it) { return it.row })
        // 当前分组里当日失败的行：操作条上的批量「恢复」只清这些模型。
        // 不带 body 的 /failed/reset 会清掉全天全部失败，跨了分组就是越权。
        // 失败记录按裸 id 合计（Host 的 failKey），所以跨分组的一行在每个它所属
        // 的分组里都算「本组失败」——恢复一个就等于恢复这条渠道全部失败记录，
        // 这也正是 Host 按 providerEquals 清的行为，界面不该假装能只清一半。
        var failedInScope = sorted.filter(function (it) {
          return rowInGroup(it, effOrderGroupId) && it.row.failed === true
        }).map(function (it) { return it.row })

        /**
         * 重设优先级的请求清单：把目标行换成**当前分组条目里的原文**。
         *
         * Host 用 group.models 里的 `provider/model` 精确匹配 order（见
         * /groups/reorder-priority 的 byKey），而 /metrics 行的 provider 是注册表 id
         * （门面之后是 ofm-trae），分组条目多半写裸 trae——直接送行上的 provider
         * 一条都匹配不上，Host 会回 400「order 里没有任何属于该分组的模型」。
         * 所以这里按当前选中分组逐行取条目原文，取不到的行不送（它不在这个组里）。
         */
        function reorderPayloadFor(gid) {
          var out = []
          var seen = {}
          orderTargets.forEach(function (it) {
            // orderTargets 已经要求「本组里能找到条目」，这里只取原文并去重：
            // 同一分组里重复登记的同一条（历史数据）只送一次，否则 Host 那边的
            // 序号会被自己顶成两位数。
            var entry = groupEntryIn(routeGroups, gid, it.row.provider, it.row.model)
            if (!entry) return
            var k = keyOf(entry.provider, entry.model)
            if (seen[k]) return
            seen[k] = true
            out.push({ provider: entry.provider, model: entry.model })
          })
          return out
        }

        /**
         * 按当前排序重设优先级：把 orderTargets 的先后顺序写回 priority。
         * 起始序号由弹窗给，缺省 1；Host 侧再校验一次（1..999）。
         * 返回 false = 本地校验未过（回执已写进 orderNotice，弹窗保持打开）；
         * 返回 true = 请求已发出，结果异步回到 orderNotice。
         */
        function applyReorderPriority() {
          var start = parseInt(String(orderStart).trim(), 10)
          if (!isFinite(start) || start < 1 || start > 999) {
            setOrderNotice({ ok: false, text: '起始序号需为 1..999 的整数' })
            return false
          }
          if (!effOrderGroupId) { setOrderNotice({ ok: false, text: '先选一个分组' }); return false }
          if (orderTargets.length === 0) {
            setOrderNotice({ ok: false, text: '当前分组里没有带采样的模型，无法按排序重设' })
            return false
          }
          // 只送这个分组里确实有条目的行：跨分组的一行在别的组里也有一份，
          // 但这次只重排当前组。提示里的数字也用这份清单，与实际 applied 对得上。
          var order = reorderPayloadFor(effOrderGroupId)
          if (order.length === 0) {
            setOrderNotice({ ok: false, text: '当前分组里没有带采样的模型，无法按排序重设' })
            return false
          }
          setOrderNotice({ ok: true, text: '正在重设 ' + order.length + ' 个模型的优先级…' })
          apiSend(API + '/groups/reorder-priority', 'POST', {
            groupId: effOrderGroupId,
            start: start,
            order: order,
          }).then(function (res) {
            if (res && res.ok) {
              setOrderNotice({ ok: true, text: '已按当前排序重设 ' + res.applied + ' 个模型的优先级（' + res.start + ' 起）' })
              return refreshMetrics()
            }
            setOrderNotice({ ok: false, text: (res && res.error) || '重设失败' })
          }).catch(function (e) {
            setOrderNotice({ ok: false, text: '重设失败：' + String(e && e.message ? e.message : e) })
          })
          // 校验通过、请求已发出：调用方（弹窗）据此关闭；异步结果仍走 orderNotice。
          return true
        }

        /**
         * 发起一次测速。`rows` 可以是一整组，也可以只是看板上的某一行——
         * Host 的 POST /speedtest 收的都是 models 清单，两条路径共用同一份进度。
         * 立刻返回任务快照，进度由上面的 effect 轮询 GET /speedtest 推进。
         *
         * speedScope 是本地的「这次测了哪几行」：Host 的快照只说 done/total，
         * 不说当前测到谁，界面上的「测速中」只能靠这份清单标出来。旧 Host 没有
         * targets 字段时，它是唯一依据。
         */
        function launchSpeedTest(rows) {
          if (rows.length === 0) {
            setOrderNotice({ ok: false, text: '没有可测速的模型（都被禁用了？）' })
            return
          }
          setSpeedScope(rows.map(function (r) { return keyOf(r.provider, r.model) }))
          setSpeedTest({
            running: true, startedAt: Date.now(), finishedAt: null,
            total: rows.length, done: 0, results: [],
          })
          apiSend(API + '/speedtest', 'POST', {
            models: rows.map(function (r) {
              return { provider: r.provider, model: r.model, effort: r.effort || undefined }
            }),
          }).then(function (res) {
            // 409 = 已有任务在跑（另一条路径刚点过，或页面刷新前启动的那次还没跑完）。
            // 响应里仍带完整快照：直接接着它显示进度，而不是把界面清成「启动失败」——
            // 任务确实在跑，进度也是真的，用户只缺一句「这次没排上队」。
            if (res && res.ok === false && isNum(res.startedAt)) {
              // 接上的是**别人的**任务：本地 scope 换成它的目标清单，否则我们刚点
              // 的那几行会被标成「测速中」，而真正在测的行反而一声不响。旧 Host 的
              // 409 也带 targets（快照共用），取不到就清空 scope，退回按 results 判断。
              if (Array.isArray(res.targets) && res.targets.length > 0) {
                setSpeedScope(res.targets.map(function (t) { return keyOf(t.provider, t.model) }))
              } else {
                setSpeedScope([])
              }
              setSpeedTest(res)
              setOrderNotice({ ok: false, text: (res.error || '测速正在进行中') + '（已在显示那次任务的进度）' })
              return
            }
            if (res) setSpeedTest(res)
            if (!res || res.ok === false) {
              setOrderNotice({ ok: false, text: (res && res.error) || '测速启动失败' })
            }
          }).catch(function (e) {
            setSpeedTest(null)
            setOrderNotice({ ok: false, text: '测速启动失败：' + String(e && e.message ? e.message : e) })
          })
        }

        /** 一键测速：目标分组里所有未禁用的模型 */
        function startSpeedTest() {
          if (speedTargets.length === 0) {
            setOrderNotice({ ok: false, text: '当前分组里没有可测速的模型（都被禁用了？）' })
            return
          }
          launchSpeedTest(speedTargets)
        }

        /**
         * 单模型测速：只测这一行，不受「属于当前分组」「有没有采样」「是否被禁用」
         * 限制——想单独点某一行的场景恰恰是排查一个可疑模型，禁用中的也要能测。
         */
        function startRowSpeedTest(r) {
          launchSpeedTest([r])
        }

        /**
         * 测速结果的索引与「这一行对应哪条结果」。
         *
         * 不能只按 provider/model 原文查：/metrics 行的 provider 是注册表 id
         * （ofm-trae），而测速结果里的 provider 是分组条目原文（多半是裸 trae）；
         * 两边原文不等时，行内会「测过却看不到结果」。所以依次匹配：
         * 原文键 → providerSame（裸名 + 前缀规则）→ 结果自带的实际路由 route。
         */
        var probeByKey = {}
        if (speedTest && speedTest.results) {
          speedTest.results.forEach(function (p) { if (p) probeByKey[keyOf(p.provider, p.model)] = p })
        }
        function probeForRow(r) {
          var exact = probeByKey[keyOf(r.provider, r.model)]
          if (exact) return exact
          var results = (speedTest && speedTest.results) || []
          for (var i = 0; i < results.length; i++) {
            var p = results[i]
            if (!p || p.model !== r.model) continue
            // route 是实际命中的注册表 id（Host v95 新增）；旧 Host 没有它，就靠裸名比对
            if (p.route && p.route === r.provider) return p
            if (providerSame(p.provider, r.provider)) return p
          }
          return null
        }
        /**
         * 某个 scope/target 键是否命中这一行（同上，按裸名容忍前缀差异）。
         *
         * 键是 provider + '/' + model，按**第一个**斜杠切：provider id 不含斜杠，
         * 而 model id 可能含（qwen/qwen-max 这种），用最后一个斜杠会把模型名切坏。
         */
        function keyMatchesRow(key, r) {
          if (key === keyOf(r.provider, r.model)) return true
          var slash = key.indexOf('/')
          if (slash <= 0) return false
          var kp = key.slice(0, slash)
          var km = key.slice(slash + 1)
          return km === r.model && providerSame(kp, r.provider)
        }
        // 本次任务覆盖的行：本地 scope 优先（点了哪几行最准），旧 Host 的快照里
        // 没有 targets 时用它；两边都有则以本地为准。
        // 判定与行对齐（keyMatchesRow）：scope 里的原文与行上的 provider 可能不同。
        var runningKeys = {}
        if (speedTest && speedTest.running) {
          var scopeKeys = speedScope.length > 0
            ? speedScope
            : (speedTest.targets || []).map(function (t) { return keyOf(t.provider, t.model) })
          sorted.forEach(function (it) {
            if (probeForRow(it.row)) return
            for (var i = 0; i < scopeKeys.length; i++) {
              if (keyMatchesRow(scopeKeys[i], it.row)) {
                runningKeys[keyOf(it.row.provider, it.row.model)] = true
                return
              }
            }
          })
        }


        /** 表头：点击切 升序 → 降序 → 默认序；▲/▼ 标出当前排序列与方向 */
        function sortHead(key, label, numeric) {
          var on = !!sort && sort.key === key
          return e('button', {
            style: Object.assign({}, S.metricsSortBtn,
              numeric ? S.metricsSortBtnNum : {}, on ? S.metricsSortBtnOn : {}),
            title: on
              ? (sort.dir === 'desc' ? '已按' + label + '降序；点击切回升序' : '已按' + label + '升序；点击切为降序')
              : '点击按' + label + '排序（无数据的行恒排最后）',
            onClick: function () { toggleSort(key) },
          },
            e('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, label),
            on && e('span', { style: S.metricsSortMark }, sort.dir === 'desc' ? '▼' : '▲'))
        }

        /**
         * 优先级设置弹窗：把「起始优先级 + 按当前排序重设」收进一层。
         *
         * 操作条只留一个入口按钮，参数在弹窗里改。分组仍由操作条那个 select 决定
         * （一键测速、恢复失败也用它），弹窗里只读展示，避免两处各改一份。
         * 校验失败时 applyReorderPriority 返回 false，弹窗保持打开，回执就地显示。
         */
        function priorityModal() {
          var curGroupName = '—'
          for (var gi = 0; gi < groupOptions.length; gi++) {
            if (groupOptions[gi].id === effOrderGroupId) { curGroupName = groupOptions[gi].name; break }
          }
          var canApply = orderTargets.length > 0
          var apply = function () {
            if (applyReorderPriority() !== false) setPrioDialog(false)
          }
          var panel = e('div', {
            style: S.modalBg,
            // 点遮罩空白处关闭；点弹窗本体不关（只有 currentTarget 是遮罩）
            onClick: function (ev) { if (ev.target === ev.currentTarget) setPrioDialog(false) },
            // Esc 关闭：焦点在起始序号输入框里，按键会冒泡到这里
            onKeyDown: function (ev) { if (ev.key === 'Escape') setPrioDialog(false) },
          },
            e('div', { style: Object.assign({}, S.modal, { maxWidth: '420px' }) },
              e('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '2px' } }, '优先级设置'),
              e('div', { style: { fontSize: '11px', opacity: .55, marginBottom: '12px' } },
                '当前分组：' + curGroupName + '（在操作条左侧切换）'),
              e('div', { style: { fontSize: '11px', opacity: .7, marginBottom: '4px' } }, '起始优先级'),
              e('input', {
                type: 'number', min: 1, max: 999, step: 1,
                style: Object.assign({}, S.input, { width: '96px' }),
                value: orderStart,
                autoFocus: true,
                title: '1..999；当前排序里有采样的模型从它开始依次占用',
                onChange: function (ev) { setOrderStart(ev.target.value) },
                onKeyDown: function (ev) {
                  if (ev.key === 'Enter' && canApply) apply()
                },
              }),
              e('div', { style: { fontSize: '11px', opacity: .6, lineHeight: 1.7, marginTop: '10px' } },
                '按看板当前的排序，把当前分组里带采样的模型从起始序号起依次加一。'
                + (canApply
                  ? '这次会重排 ' + orderTargets.length + ' 个模型；'
                  : '当前分组里没有带采样的模型，先跑一次会话或点「一键测速」。')
                + '跨分组的同一模型在别的分组里保持原优先级。'),
              orderNotice && e('div', {
                style: {
                  fontSize: '11px', marginTop: '10px', lineHeight: 1.6,
                  color: orderNotice.ok
                    ? 'var(--dsw-alias-label-secondary)'
                    : 'var(--dsw-alias-state-warn-label)',
                },
              }, orderNotice.text),
              e('div', { style: S.foot },
                e('button', {
                  style: S.btn,
                  onClick: function () { setPrioDialog(false) },
                }, '关闭'),
                e('button', {
                  style: Object.assign({}, S.btnPrimary, canApply ? {} : { opacity: .5, cursor: 'not-allowed' }),
                  disabled: !canApply,
                  title: canApply
                    ? '把 ' + orderTargets.length + ' 个模型的优先级从 ' + (orderStart || '1') + ' 起依次重排'
                    : '当前分组里没有带采样的模型',
                  onClick: apply,
                }, '按当前排序重设'))))
          return createPortal(panel, document.body)
        }

        return e('div', { style: S.pane },
          // 优先级设置弹窗：portal 到 body，放在 pane 根节点下不占布局
          prioDialog && priorityModal(),
          e('div', { style: S.metricsHead },
            e('span', { style: { fontSize: '12px', fontWeight: 600 } }, '数据看板'),
            // 默认并发：直接在这里改（存 Host 的 settings.json，所有没单独设上限的
            // 模型立即跟着变）。留空 = 清掉覆盖、回落到 config 的出厂值。
            e('span', { style: { fontSize: '11px', opacity: .6, display: 'flex', alignItems: 'center', gap: '4px' } },
              e('span', { title: '默认并发上限：所有没有单独设置上限的模型都按它算' }, '默认并发'),
              e('input', {
                type: 'number', min: 0, max: 999, step: 1,
                style: Object.assign({}, S.modelConcInput, { width: '52px' }),
                value: defConcDraft !== null ? defConcDraft : (defConc === null ? '' : String(defConc)),
                placeholder: '不限',
                'aria-label': '默认并发上限',
                title: '默认并发上限：所有没单独设上限的模型都按它算。0 = 不限；'
                  + '留空 = 清除这里的设置、跟随 config 的出厂值'
                  + (configDefaultConc === null ? '' : '（config 里是 ' + (configDefaultConc === 0 ? '不限' : configDefaultConc) + '）')
                  + '。单独设过上限的模型不受影响。改完失焦或回车生效。',
                onChange: function (ev) { setDefConcDraft(ev.target.value) },
                onBlur: function (ev) { commitDefaultConcurrency(ev.target.value) },
                onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur() },
              }),
              defaultConcOverridden
                ? e('span', { style: { fontSize: '10px', opacity: .45 }, title: '界面上设过默认并发；清空输入框即回落 config 的出厂值' }, '已设置')
                : e('span', { style: { fontSize: '10px', opacity: .45 }, title: '当前跟随 config.defaultConcurrency' }, '跟随配置')),
            metrics && isNum(metrics.sampledAt) && e('span', { style: { fontSize: '11px', opacity: .5 } },
              '采样于 ' + new Date(metrics.sampledAt).toLocaleTimeString()),
            e('span', { style: { marginLeft: 'auto', display: 'flex', gap: '4px', alignItems: 'center' } },
              e('button', {
                style: S.btn,
                onClick: function () { refreshMetrics() },
              }, '刷新'))),
          // 日期筛选：按北京时间整天。筛选在 Host 侧做（区间内的分位数与合计要在
          // 同一批样本上算，不能在界面里二次切分）。快捷区间覆盖最常用的三种看法。
          e('div', { style: S.metricsFilter },
            e('span', { style: { fontSize: '11px', opacity: .6, flexShrink: 0 } }, '日期'),
            e('input', {
              type: 'date', style: S.metricsDate,
              value: range.since, max: range.until || '',
              title: '起始日期（北京时间，含当天）',
              onChange: function (ev) { setRange({ since: ev.target.value, until: range.until }) },
            }),
            e('span', { style: { opacity: .45, fontSize: '11px' } }, '—'),
            e('input', {
              type: 'date', style: S.metricsDate,
              value: range.until, min: range.since || '',
              title: '结束日期（北京时间，含当天）',
              onChange: function (ev) { setRange({ since: range.since, until: ev.target.value }) },
            }),
            e('button', {
              style: Object.assign({}, S.btn, { padding: '1px 8px' }),
              title: '只看今天（北京时间）',
              onClick: function () { setRange({ since: beijingToday(), until: beijingToday() }) },
            }, '今天'),
            e('button', {
              style: Object.assign({}, S.btn, { padding: '1px 8px' }),
              title: '最近 7 天（北京时间）',
              onClick: function () { setRange({ since: beijingDaysAgo(6), until: beijingToday() }) },
            }, '近 7 天'),
            e('button', {
              style: Object.assign({}, S.btn, { padding: '1px 8px' }),
              title: '本月（北京时间，从月初到今天）',
              onClick: function () { setRange({ since: beijingMonthStart(), until: beijingToday() }) },
            }, '本月'),
            (range.since || range.until) && e('button', {
              style: Object.assign({}, S.btn, { padding: '1px 8px' }),
              title: '清除日期筛选，统计全部保留的样本',
              onClick: function () { setRange({ since: '', until: '' }) },
            }, '全部'),
            // 默认区间就是今天，此时不必再提示「已筛选」——它只在用户真的离开
            // 默认视角（换了日期或点了全部）时才有信息量。
            rangeFiltered && e('span', { style: { fontSize: '11px', opacity: .5 } },
              '已筛选，结果不含区间外的样本'),
          ),
          // 口径说明默认收起：表头已经写着列名，说明只在真要抠口径时展开，
          // 否则它占掉的两三行正好是表格最需要的空间
          e('button', {
            style: metricsHelp ? Object.assign({}, S.helpToggle, S.helpToggleOn) : S.helpToggle,
            title: '各列的口径、副行灰字是什么、P50 / P90 怎么读',
            onClick: function () { setMetricsHelp(!metricsHelp) },
          }, metricsHelp
            ? '收起指标说明 ▴'
            : '指标说明：成功率 / 首字（P50、P90）/ 速度 / token / 并发怎么读 ▾'),
          metricsHelp && e('div', { style: { fontSize: '11px', opacity: .6, padding: '0 2px 6px', lineHeight: '1.6' } },
            '成功率 = 区间内成功调用 / 区间内全部采样（历史全部保留，不按条数截断）；'
            + '首字 = 请求发出到第一个输出增量的时间；速度 = 输出 token / 生成耗时（大字是区间中位数 P50，'
            + '小字是该模型活跃并发区间内的合计速度——这批在跑请求从最早开始产出的那一刻算到现在，总输出字符 ÷ 4 ÷ 区间秒数）；'
            + 'token = 所选区间内该模型的输入/输出/缓存用量合计（只统计适配器报了 usage 的调用），'
            + '副行是这段时间的缓存命中率 =（缓存命中 + 缓存写入）÷（输入 + 缓存命中 + 缓存写入）；'
            + '操作条右侧的「区间总 token」是当前区间内所有模型的合计，口径与每行大字一致；'
            + '操作条右侧「一键测速」左边的「实时总并发」是采样时刻所有模型正在进行的请求数之和，与日期筛选无关、跟着请求实时涨落；'
            + '并发 = 正在进行的请求 / 生效上限（模型自己的上限直接在「并发」列改，按模型持久化、对所有分组统一生效；'
            + '没单独设上限的模型跟随标题栏的「默认并发」，那里改一次就全表生效；达到上限时立刻换组内其它模型，不排队）。'),
          metricsHelp && e('div', { style: S.metricsNote },
            'P50 / P90 是同一批采样的分位数（percentile）：P50 就是中位数，一半请求比它快；'
            + 'P90 表示 90% 的请求都比它快，只有最慢的一成超过它——所以 P90 明显高于 P50，说明偶发慢请求拖着一条长尾巴，'
            + '平均数会被少数慢样本带偏，才用这两个数一起看。'),
          metricsHelp && e('div', { style: S.metricsNote },
            '副行灰字是该列的补充：成功率给成功数 / 采样数（悬停看其中多少次来自测速），首字给 P90，'
            + '速度给活跃区间合计速度（没请求在产出时不显示），'
            + 'token 副行给缓存命中率（鼠标悬停看输入 / 缓存命中 / 缓存写入 / 输出的拆分，悬停大字看历史总量），'
            + '并发给等槽时间与等槽位数（闸门里不排队，只有整组都满时才有人等），模型给所属的全部分组。'
            + '一行 = 一个渠道 + 一个模型：同一渠道同一模型挂在多个分组里只出一行（样本、失败、并发都只有一份），'
            + '副行把那些分组全列出来；「移除」按分组做，只摘掉当前行所属的那一个，'
            + '要彻底离开路由得每个分组各移除一次。当日失败的行点状态列的「恢复」立即重新参与路由。'
            + '模型下方的「测速 xxx · 已计入统计 · 路由 · 耗时」是这次人工测速的现场：它同时作为一条采样'
            + '计入左侧成功率 / 首字 / 速度 / token。采样与 token 用量会落盘，重启后仍在。'),
          noneSampled && e('div', { style: S.hint }, '还没有采样：跑一次会话后这里会出现首字与速度数据。'),
          metrics === null && e('div', { style: S.hint }, '正在读取采样数据…'),
          metrics !== null && rows.length === 0 && e('div', { style: S.hint }, '分组里还没有模型。'),

          // 操作条：把「看着这个顺序顺眼，就照它排路由」和「这些模型现在到底通不通」
          // 两件看板上最常用的动作放在表格正上方，不用再翻分组页签。
          rows.length > 0 && e('div', { style: S.metricsActions },
            e('span', { style: { fontSize: '11px', opacity: .6, flexShrink: 0 } }, '分组'),
            groupOptions.length > 1
              ? e('select', {
                style: S.metricsDate,
                value: effOrderGroupId,
                title: '重设优先级、一键测速与批量恢复都作用于这个分组',
                onChange: function (ev) { setOrderGroupId(ev.target.value) },
              }, groupOptions.map(function (g) {
                return e('option', { key: g.id, value: g.id }, g.name)
              }))
              : e('span', { style: { fontSize: '11px', opacity: .8 } },
                groupOptions.length === 1 ? groupOptions[0].name : '—'),
            e('span', { style: { opacity: .3, fontSize: '11px' } }, '|'),
            e('button', {
              style: S.btn,
              title: '打开优先级设置：选择起始序号，把当前排序里的模型按顺序重排'
                + (orderTargets.length > 0
                  ? '（当前 ' + orderTargets.length + ' 个有数据）'
                  : '（当前分组没有带采样的模型）'),
              // 打开时清掉上一条回执，免得弹窗里先显示「正在重设…」这类旧状态
              onClick: function () { setOrderNotice(null); setPrioDialog(true) },
            }, '优先级设置'),
            e('span', { style: { opacity: .3, fontSize: '11px' } }, '|'),
            e('button', {
              style: S.btn,
              disabled: failedInScope.length === 0,
              title: failedInScope.length === 0
                ? '当前分组里没有当日失败的模型'
                : '把当前分组里 ' + failedInScope.length + ' 个当日失败的模型立即恢复参与路由'
                  + '（逐个清除，只清这些模型）。失败记录按渠道裸 id 记，'
                  + '所以跨分组的同一模型恢复一次即在所有分组里同时恢复',
              onClick: function () { restoreFailedInScope(failedInScope) },
            }, failedInScope.length > 0 ? '恢复本组失败 (' + failedInScope.length + ')' : '本组无失败'),
            e('span', { style: { marginLeft: 'auto', display: 'flex', gap: '4px', alignItems: 'center' } },
              speedTest && speedTest.running && e('span', { style: { fontSize: '11px', opacity: .7 } },
                '测速中 ' + (speedTest.done || 0) + '/' + (speedTest.total || 0)),
              speedTest && !speedTest.running && e('span', { style: { fontSize: '11px', opacity: .6 } },
                '测速完成 '
                + (speedTest.results || []).filter(function (p) { return p && p.ok }).length
                + '/' + (speedTest.total || 0)),
              // 区间合计：与每行 token 大字同一口径，跟着日期筛选走；一条 usage 都没报
              // 时整块不画，不拿 0 冒充「这个区间确实没用」。与「实时总并发」同排：
              // 一个看历史累计、一个看在跑请求，口径分开但位置相邻好对照。
              rangeTotals && e('span', {
                style: S.metricsLiveConc,
                title: '所选区间内所有模型的 token 合计（与每行大字同口径：输入 + 输出，含缓存命中 / 缓存写入）\n'
                  + '区间输入 ' + fmtTokens(rangeTotals.in)
                  + ' / 缓存命中 ' + fmtTokens(rangeTotals.cacheRead)
                  + ' / 缓存写入 ' + fmtTokens(rangeTotals.cacheWrite)
                  + ' / 输出 ' + fmtTokens(rangeTotals.out)
                  + '\n共 ' + rangeTotals.rows + ' 个模型报了用量',
              },
                e('span', { style: S.metricsRangeTotalLabel }, '区间总 token'),
                e('span', { style: S.metricsRangeTotalNum }, fmtTokens(rangeTotals.total))),
              // 实时总并发：采样时刻所有路由行正在进行的请求数之和。放在操作条右侧、
              // 「一键测速」左边，与日期筛选无关、跟着在跑请求实时涨落。
              e('span', {
                style: S.metricsLiveConc,
                title: '当前实时总并发：采样时刻所有路由行正在进行的请求数之和。'
                  + '与日期筛选无关，跟着在跑请求实时涨落；区间合计只是历史累计。\n'
                  + '共 ' + rows.length + ' 个路由行。',
              },
                e('span', { style: S.metricsRangeTotalLabel }, '实时总并发'),
                e('span', { style: S.metricsRangeTotalNum }, String(liveConcTotal))),
              e('button', {
                style: S.btn,
                disabled: !!(speedTest && speedTest.running),
                title: '对当前分组里未禁用的模型各发一次最小请求，实测首字延迟与输出速度（结果同时进入采样）',
                onClick: startSpeedTest,
              }, speedTest && speedTest.running ? '测速进行中…' : '一键测速'))),
          orderNotice && e('div', {
            style: {
              fontSize: '11px', padding: '0 2px 6px',
              color: orderNotice.ok ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-warn-label)',
            },
          }, orderNotice.text),
          // 并发上限保存失败（400 / 网络错）：必须说出来。旧版把它吞掉，输入框照旧
          // 显示用户敲的数，看着像存上了，实际配置一个字节都没写。
          concNotice && e('div', {
            style: {
              fontSize: '11px', padding: '0 2px 6px',
              color: concNotice.ok ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-warn-label)',
            },
          }, concNotice.text),

          rows.length > 0 && e('div', { style: metricsTableStyle(layout.fullscreen) },
            e('div', { style: metricsHeadStyle(layout.fullscreen) },
              // 表头顺序与下面行内单元格的顺序都由同一条固定的列序决定：
              // 模型 → token → 首字 → 速度 → 成功率 → 并发 → 状态。
              // sortHead 的数字参数只决定对齐方式（右对齐 = 数值列）。
              sortHead('model', '模型', false),
              sortHead('tokens', 'token', true),
              sortHead('ttft', '首字', true),
              sortHead('tps', '速度', true),
              sortHead('rate', '成功率', true),
              sortHead('conc', '并发', true),
              sortHead('status', '状态', false)),
            sorted.map(function (it) {
              var r = it.row
              var k = keyOf(r.provider, r.model)
              // 生效上限（已含默认值）：null = 不限
              var effConc = Number.isInteger(r.concurrency) && r.concurrency > 0 ? r.concurrency : null
              // 显式配置：只有真配过上限的模型才非空。走 concStateOf 而不是直接查表——
              // 它优先用 Host 在行上算好的 concurrencyExplicit，与写入口同一把钥匙；
              // 自己拿原文键去查只会命中旧写法，输入框就会跳回旧数字。
              var explicit = concStateOf(r, status).explicit
              var inflight = isNum(r.inflight) ? r.inflight : 0
              var queued = isNum(r.queued) ? r.queued : 0
              var cooling = isNum(r.capacityUntil) && r.capacityUntil > now
              var coolLeft = cooling ? Math.max(1, Math.round((r.capacityUntil - now) / 1000)) : 0
              var style = metricsRowStyle(layout.fullscreen,
                r.failed ? S.metricsRowFailed : {}, r.disabled ? S.metricsRowDisabled : {})
              // 副行只在有值时才画：没采样的行单行显示，不拿「P90 —」白占高度
              function p90Cell(p50, p90, fmt) {
                var has90 = isNum(p90)
                return e('div', { style: S.metricsNumCell },
                  e('span', { style: S.metricsNumMain }, fmt(p50)),
                  has90 && e('span', { style: S.metricsNumSub, title: 'P90 ' + fmt(p90) }, 'P90 ' + fmt(p90)))
              }
              // 速度：主行是区间 P50（这个模型平时多快），副行是**当前这批活跃请求在
              // 同一个区间里合起来**多快。两者回答的不是同一个问题——前者用来挑模型，
              // 后者用来看这条链路此刻被占了多少；并发上来时副行会明显大于主行。
              // 区间起点取这批请求里最早吐首字的那一刻，因此刚起步的请求不会被算成
              // 一个虚高的瞬时速率，长跑请求也不会把它的历史平均摊进来。
              // 实时读数拿不到真实 token（usage 在流末尾才到），按字符估，故只在
              // 有请求在产出时显示；流一结束副行就消失，改由下一次采样的 P50 反映。
              function speedCell(r) {
                var live = isNum(r.aggregateTps) ? r.aggregateTps : null
                var running = isNum(r.inflight) ? r.inflight : 0
                var sub = null
                if (live !== null) {
                  sub = e('span', {
                    style: S.metricsNumSub,
                    title: '活跃区间合计速度：这个模型此刻 ' + running + ' 个在跑请求，从最早开始产出的那一刻起算，加起来约 '
                      + fmtTps(live) + '\n算法：区间内所有请求的输出（含思考与工具参数）字符数 ÷ 4 ÷ 区间秒数，'
                      + '1 token ≈ 4 字符；请求结束后以适配器报的 usage 计入区间样本',
                  }, '活跃 ' + fmtTps(live))
                } else if (running > 0) {
                  // 在跑但还没有任何输出增量：此时速率为 0，但那是「还在等第一个字」，
                  // 不是「卡住了」，所以写清楚在等，而不是压一个 0.0。
                  sub = e('span', {
                    style: S.metricsNumSub,
                    title: '这张表每 3 秒刷新一次，此刻这 ' + running + ' 个请求还没吐出第一个字，所以还没有可算的区间',
                  }, '活跃 等首字')
                }
                return e('div', { style: S.metricsNumCell },
                  e('span', {
                    style: S.metricsNumMain,
                    title: '区间内的输出速度中位数（P50）：输出 token / 生成耗时，只算已完成并报了 usage 的调用'
                      + '\nP90 ' + fmtTps(r.tpsP90),
                  }, fmtTps(r.tpsP50)),
                  sub)
              }
              // 并发副行：等槽时间优先，其次等槽位数；都没有就不画
              var concSub = isNum(r.waitP50) && r.waitP50 > 0 ? '等槽 ' + fmtMs(r.waitP50) : null
              var queueSub = queued > 0 ? '等槽位 ' + queued : null
              var concSubText = [concSub, queueSub].filter(Boolean).join(' · ')
              // token：大字是**所选区间内**的总量（输入 + 输出，含缓存命中），
              // 跟着日期筛选走——筛到某一天，这个数就只算那一天。副行只留一个
              // **缓存命中率**：命中缓存是省钱的关键信号，而输入 / 缓存命中 /
              // 缓存写入 / 输出四个数挤进一格会被列宽截掉。四个数放进副行的
              // 悬停提示，明细仍然一步可得。大字的 title 留给历史总量。
              function tokenCell(r) {
                var rangeTotal = rangeTokensOf(r)
                var rangeIn = isNum(r.inTokens) ? r.inTokens : null
                var rangeOut = isNum(r.outTokens) ? r.outTokens : null
                var rangeRead = isNum(r.cacheReadTokens) ? r.cacheReadTokens : null
                var rangeWrite = isNum(r.cacheWriteTokens) ? r.cacheWriteTokens : null
                var lifetimeTotal = lifetimeTokensOf(r)
                var lifetimeIn = isNum(r.lifetimeInTokens) ? r.lifetimeInTokens : r.inTokens
                var lifetimeOut = isNum(r.lifetimeOutTokens) ? r.lifetimeOutTokens : r.outTokens
                var lifetimeRead = isNum(r.lifetimeCacheReadTokens) ? r.lifetimeCacheReadTokens : r.cacheReadTokens
                var lifetimeWrite = isNum(r.lifetimeCacheWriteTokens) ? r.lifetimeCacheWriteTokens : r.cacheWriteTokens
                var tokenSamples = isNum(r.lifetimeTokenSamples) ? r.lifetimeTokenSamples : r.tokenSamples
                var cacheHitRatio = lifetimeCacheHitRatioOf(r)
                // 命中率与大字同区间：数字说的是同一段时间里的两件事。
                var rangeRatio = cacheHitRatioOf(rangeIn, rangeRead, rangeWrite)
                return e('div', { style: S.metricsNumCell },
                  e('span', {
                    style: Object.assign({}, S.metricsNumMain, S.metricsNumBig),
                    title: '所选区间内的 token 总量（输入 + 输出，含缓存命中）：'
                      + (rangeTotal === null ? '—' : fmtTokens(rangeTotal))
                      + '\n历史总量（全部样本）：' + (lifetimeTotal === null ? '—' : fmtTokens(lifetimeTotal))
                      + '\n历史输入 ' + (isNum(lifetimeIn) ? fmtTokens(lifetimeIn) : '—')
                      + ' / 缓存命中 ' + (isNum(lifetimeRead) ? fmtTokens(lifetimeRead) : '—')
                      + ' / 缓存写入 ' + (isNum(lifetimeWrite) ? fmtTokens(lifetimeWrite) : '—')
                      + ' / 输出 ' + (isNum(lifetimeOut) ? fmtTokens(lifetimeOut) : '—')
                      + (cacheHitRatio !== null
                        ? '\n历史缓存命中率：' + fmtRatio(cacheHitRatio)
                          + '（命中 ' + (isNum(lifetimeRead) ? fmtTokens(lifetimeRead) : '0')
                          + ' / 写入 ' + (isNum(lifetimeWrite) ? fmtTokens(lifetimeWrite) : '0') + '）'
                        : '')
                      + (isNum(tokenSamples) ? '\n有 token 数据的样本：' + tokenSamples + ' / ' + (isNum(r.samples) ? r.samples : 0) : ''),
                  }, rangeTotal === null ? '—' : fmtTokens(rangeTotal)),
                  // 副行：缓存命中率。做成可点的按钮——触屏上悬停提示不弹，
                  // 明细就断了入口，所以点一下展开拆分，再点一下收起。
                  rangeTotal !== null && e('button', {
                    style: S.metricsNumSubBtn,
                    title: '所选区间内的用量拆分：\n输入 ' + fmtTokens(rangeIn)
                      + ' / 缓存命中 ' + fmtTokens(rangeRead)
                      + ' / 缓存写入 ' + fmtTokens(rangeWrite)
                      + ' / 输出 ' + fmtTokens(rangeOut)
                      + '\n命中率 =（缓存命中 + 缓存写入）÷（输入 + 缓存命中 + 缓存写入）'
                      + (rangeRatio === null ? '\n这次区间内没有输入量，算不出命中率' : '')
                      + '\n（点一下展开明细）',
                    onClick: function () {
                      setDetailOpen(function (prev) {
                        var next = Object.assign({}, prev)
                        if (next[k]) delete next[k]
                        else next[k] = true
                        return next
                      })
                    },
                  }, (rangeRatio === null ? '—' : fmtRatio(rangeRatio))
                    + (detailOpen[k] ? ' ▴' : ' ▾')),
                  // 展开的明细：区间内用量的四个拆分，一行一个数。
                  rangeTotal !== null && detailOpen[k] && e('div', { style: S.metricsNumDetail },
                    e('span', { style: S.metricsNumDetailLine }, '↑输入 ' + fmtTokens(rangeIn)),
                    e('span', { style: S.metricsNumDetailLine }, '命中 ' + fmtTokens(rangeRead)),
                    e('span', { style: S.metricsNumDetailLine }, '写入 ' + fmtTokens(rangeWrite)),
                    e('span', { style: S.metricsNumDetailLine }, '↓输出 ' + fmtTokens(rangeOut))))
              }
              // 成功率：主行百分比、副行「成功数/采样数」。没样本（分母 0）两行都写 —，
              // 不显示 0%——0% 会被读成「全都失败」，与「还没打过」是两回事。
              function rateCell(r) {
                var ratio = rateOf(r)
                var rateText = fmtRate(r.okSamples, r.samples)
                // 样本太少时不下颜色判断：2 条里错 1 条不该红一整行
                var enough = isNum(r.samples) && r.samples >= 5
                var warn = ratio !== null && enough && ratio < 0.9
                return e('div', { style: S.metricsNumCell },
                  e('span', {
                    style: Object.assign({}, S.metricsNumMain,
                      warn ? { color: 'var(--dsw-alias-state-warn-label)', fontWeight: 600 } : {}),
                    // probeSamples 是区间内由测速产生的样本数（Host v95 新增）。
                    // 成功率把测速的往返一并算进分母，这里点明有多少来自测速，
                    // 免得用户把这几次人工探测误当日常流量。旧 Host 没有该字段，
                    // 整句省略，不写「0 次」那种看着像统计失败的零。
                    title: '成功率 = 成功调用 / 采样数（区间内全部采样，不限条数，含测速）'
                      + (isNum(r.okSamples) && isNum(r.samples) ? '\n' + r.okSamples + ' 成功 / ' + r.samples + ' 次' : '')
                      + (isNum(r.probeSamples) && r.probeSamples > 0 ? '\n其中测速样本 ' + r.probeSamples + ' 次' : ''),
                  }, rateText === null ? '—' : rateText),
                  rateText !== null && e('span', {
                    style: S.metricsNumSub,
                    title: '成功数 / 采样数'
                      + (isNum(r.probeSamples) && r.probeSamples > 0 ? '（含测速 ' + r.probeSamples + ' 次）' : ''),
                  }, (isNum(r.okSamples) ? r.okSamples : 0) + '/' + (isNum(r.samples) ? r.samples : 0)))
              }
              return e('div', { key: k, style: style },
                // 模型列：桌面允许任意折行；全屏（手机）列宽固定，最多折 3 行，
                // 超出部分省略号，title 兜底完整值。
                e('div', { style: S.metricsCellModel },
                  e('div', {
                    style: layout.fullscreen ? Object.assign({}, S.metricsModel, S.metricsModelClamp) : S.metricsModel,
                    title: r.provider + '/' + r.model
                      + (it.groupNames.length > 0 ? '\n所属分组（' + it.groupNames.length + ' 个）：' + it.groupNames.join('、') : ''),
                  }, r.provider + '/' + r.model),
                  e('div', { style: S.metricsSubLine },
                    // 一行 = 一个渠道 + 一个模型，可能同时属于多个分组。副行只留前两个
                    // 名字 + 「+N」，完整名单在 title 里——分组一多，全列出来会把模型列
                    // 撑高、把 provider/model 挤成省略号，而这一行最要紧的是后者。
                    e('span', {
                      style: S.metricsSubText,
                      title: it.groupNames.length > 0
                        ? '所属分组（' + it.groupNames.length + ' 个）：' + it.groupNames.join('、')
                        : '这个模型还没进任何分组',
                    }, fmtGroupNames(it.groupNames)),
                    // 「移除」按分组做：同一渠道+模型的样本合并成一行后，按钮只摘掉
                    // 这一行所属的那个分组（it.groupId），其余分组里这条照旧参与路由。
                    // 要彻底离开路由，得在分组页签里把每个分组的那条都移除。
                    it.groupId && e('button', {
                      style: S.metricsMiniBtn,
                      title: '把 ' + r.provider + '/' + r.model + ' 从「' + (it.groupName || '分组')
                        + '」移除：不再参与路由，分组里其它模型与优先级不变（想加回来从「模型」页签重新 ＋）'
                        + (it.groupNames.length > 1
                          ? '\n它还在其它分组里（' + it.groupNames.filter(function (n) { return n !== it.groupName }).join('、')
                            + '），那边不受影响；要彻底离开路由，每个分组都得移除一次'
                          : ''),
                      onClick: function () { removeFromRouting(r.provider, r.model, it.groupId) },
                    }, '移除'),
                    // 单模型测速：整组测一次要打十几个请求，只想确认某一个模型时
                    // 不该等整批。Host 同一时刻只跑一个任务，所以任务进行中整列
                    // 按钮都按住（包括这一行自己）。
                    e('button', {
                      style: S.metricsProbeBtn,
                      disabled: !!(speedTest && speedTest.running),
                      title: (speedTest && speedTest.running)
                        ? '已有测速在跑，等它结束（Host 同一时刻只跑一个，并发打上游会把账号池测成排队时间）'
                        : '只测这一个模型：发一次最小请求，实测首字延迟与输出速度。'
                          + '不受当前分组限制，禁用中的模型也能测（用来确认它是不是真挂了）',
                      onClick: function () { startRowSpeedTest(r) },
                    }, runningKeys[k] ? '测速中' : '测速')),
                  // 一键测速的本次实测结果：贴在模型名下，与看板的历史聚合值区分开。
                  // 失败只标错误码，不占一整行——表格里最要紧的是「通 / 不通」。
                  (function () {
                    var p = probeForRow(r)
                    if (!p) return null
                    // 测速的结果会作为一条普通采样落进同一份样本表（Host 侧口径），
                    // 所以触发的往返同时体现在上面各列的历史值里：副行要写明
                    // 「已计入左侧统计」，否则用户会把副行的首字和成功率那列当成两回事。
                    // title 再补两条只在这里有的现场：实际命中的注册表路由（带渠道前缀
                    // 时，分组条目是裸名，用户看不出走的是哪条）与整次往返耗时。
                    var routeText = typeof p.route === 'string' && p.route !== '' ? p.route : null
                    var head = p.ok
                      ? '测速 ' + fmtMs(p.ttftMs) + ' · ' + fmtTps(p.tps)
                      : '测速失败 ' + (p.errorCode || 'ERROR')
                    var tail = p.ok ? ' · 已计入统计' : ''
                    var titleText = (p.ok
                      ? '本次测速：首字 ' + fmtMs(p.ttftMs) + '，速度 ' + fmtTps(p.tps)
                        + (isNum(p.outTokens) ? '，输出 ' + p.outTokens + ' tok' : '')
                      : '本次测速失败：' + (p.errorCode || 'ERROR') + (p.error ? '（' + p.error + '）' : ''))
                      + '\n路由：' + (routeText || '—')
                      + (isNum(p.elapsedMs) ? '，整次往返 ' + fmtMs(p.elapsedMs) : '')
                      + '\n这次往返已作为一条采样计入左侧历史统计（成功率 / 首字 / 速度 / token）'
                    return e('div', {
                      style: Object.assign({}, S.metricsSub, { opacity: .85 },
                        p.ok ? {} : { color: 'var(--dsw-alias-state-warn-label)' }),
                      title: titleText,
                    }, head + tail
                      + (routeText ? ' · ' + routeText : '')
                      + (isNum(p.elapsedMs) ? ' · ' + fmtMs(p.elapsedMs) : ''))
                  })()),
                // 单元格顺序必须逐个对上表头：模型 → token → 首字 → 速度 → 成功率 → 并发 → 状态。
                // token：大字是**所选区间内**的总量（输入 + 输出，含缓存命中），
                // 跟着日期筛选走——筛到某一天，这个数就只算那一天。副行把拆分
                // 摊成一行一个数：命中缓存是省钱的关键信号，挤在一行里会被
                // 省略号吃掉。历史总量放进 title，供「这个模型一共烧了多少」用。
                tokenCell(r),
                p90Cell(r.ttftP50, r.ttftP90, fmtMs),
                speedCell(r),
                // 成功率：主行百分比、副行「成功数/采样数」。没样本（分母 0）两行都写 —，
                // 不显示 0%——0% 会被读成「全都失败」，与「还没打过」是两回事。
                rateCell(r),
                // 并发：两行。上行是上限输入框（与「模型」页签同一份提交逻辑，按模型
                // 持久化、对所有分组统一生效），下行是「进行中 / 生效上限」加等槽时间
                // 与等槽位数。这一格装两个独立事实——可编辑的上限、实时的进行中数——并排
                // 会让后者被压成省略号，而它正是要看的那一个。没配上限（跟随默认，
                // 默认也是不限）的行写成「N（不限）」：进行中照常计数，不限的只是上限。
                e('div', { style: S.metricsNumCell },
                  e('span', { style: S.metricsConcEdit },
                    e('input', {
                      type: 'text', inputMode: 'numeric', autoComplete: 'off', maxLength: 3,
                      style: S.metricsConcInput,
                      value: concDraft[k] !== undefined
                        ? concDraft[k]
                        : (explicit === null ? '' : String(explicit)),
                      placeholder: defaultConcText(),
                      'aria-label': '并发上限',
                      title: '并发上限：正整数即写死（对所有分组统一生效）；留空或 0 = 跟随默认上限'
                        + (defaultHint ? '（' + defaultHint + '，在数据看板标题栏改）' : '')
                        + '\n当前进行中：' + inflight + (effConc === null ? '（不限上限）' : ' / 上限 ' + effConc)
                        + (queued > 0 ? '\n等槽位：' + queued : '')
                        + '。达到上限时立刻切到组内其它空闲模型，不在闸门里排队；整组都满才等槽位释放',
                      onChange: function (ev) { concDraftSet(k, ev.target.value) },
                      onBlur: function () { concBlur(k, r.provider, r.model) },
                      onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur() },
                    })),
                  e('span', {
                    style: S.metricsConcSub,
                    title: '当前进行中：' + fmtInflight(inflight, effConc)
                      + (concSubText ? '（' + concSubText + '）' : ''),
                  }, concSubText ? fmtInflight(inflight, effConc) + ' · ' + concSubText
                    : fmtInflight(inflight, effConc))),
                // 状态：主行一个标签（失败 > 禁用 > 冷却 > 正常，只画最严重的那个，
                // 避免一格里堆三枚胶囊把列撑爆），副行给错误码 + 「恢复」按钮。
                // 错误码一直要看得见（用户要判断「是不是同一个错」），完整报错
                // 放在 title 里——悬停就能看到上游到底说了什么，不必去「失败模型」
                // 页签翻。
                // 「恢复」按钮紧跟在状态标签后面（同一行），错误码独占副行：
                // 挤在一行会让错误码被按钮压成省略号。
                e('div', { style: S.metricsTagCell },
                  e('div', { style: S.metricsTagLine },
                    r.failed
                      ? e('span', {
                        style: S.tag,
                        title: '当日失败：不参与路由，日界线或成功一轮后自动恢复',
                      }, '当日失败')
                      : r.disabled
                        ? e('span', { style: Object.assign({}, S.tag, { opacity: .8 }), title: '已手动禁用，不参与路由' }, '已禁用')
                        : cooling
                          ? e('span', {
                            style: Object.assign({}, S.tag, {
                              background: 'var(--dsw-alias-state-warn-tertiary)',
                              color: 'var(--dsw-alias-state-warn-label)',
                            }),
                            title: '并发已满被临时挡在路由之外，约 ' + coolLeft + 's 后自动恢复'
                              + (r.capacityReason ? '：' + r.capacityReason : ''),
                          }, '冷却 ' + coolLeft + 's')
                          : e('span', { style: { fontSize: '11px', opacity: .45 } }, '正常'),
                    r.failed && e('button', {
                      style: S.metricsMiniBtn,
                      title: '恢复这个模型的失败状态（立即重新参与路由；只清这一个模型）',
                      onClick: function () { restoreFailed(r.provider, r.model) },
                    }, '恢复')),
                  (function () {
                    var det = errorDetailOf(r, k)
                    return det
                      ? e('span', { style: S.metricsErrCode, title: det.title }, det.code)
                      : null
                  })()))
            })))
      }

      /** 看板：窄屏时给表格留出左右滑动（七列数值在 390px 下必须横滑），页头不动 */
      function dashboardTabWide() {
        var body = dashboardTab()
        if (!layout.fullscreen) return body
        return e('div', { style: sheetArea() },
          e('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', WebkitOverflowScrolling: 'touch' } }, body))
      }

      function groupEditor(avail) {
        // 分组编辑器是全屏弹框里再开的二级面板：窄屏时同样铺满，否则手机上
        // 它的可选模型列表只剩 180px 高，搜索和「加入」都要来回滚。
        // 两个媒体查询在 ModelSeat 顶部已无条件订阅，这里只读答案。
        return e(GroupEditor, {
          key: 'ge',
          fullscreen: layout.fullscreen,
          touch: layout.touch,
          editing: editing,
          allModels: avail,
          status: status,
          onConcurrencyChanged: refreshStatus,
          onPatch: function (patch) { setEditing(Object.assign({}, editing, patch)) },
          onCancel: function () { setEditing(null) },
          onSaved: function () { setEditing(null); refreshStatus() },
        })
      }

      /**
       * 页签上直接打开的闸门配置页。
       *
       * 与「编辑分组」里的那一层是同一个 GateDialog，只是回写目标不同：这里改的是
       * status 里的那份分组，所以按 provider/model 在原组里改这一条，再把整组 PUT 回去
       * （/groups 是整表替换，别的条目原样带上就行）。
       */
      function gateEditor() {
        if (!gateTarget) return null
        // 弹窗读的是 gateTarget.draft（每次提交就地更新），不是打开那一刻的快照：
        // 否则点「＋ 添加闸门」「删除」写回服务器后，这里拿到的还是旧条目，界面一动不动。
        var entry = gateTarget.draft
        if (!entry) return null
        var info = (catalog || []).find(function (c) {
          return c.provider === entry.provider && c.model === entry.model
        })
        return e(GateDialog, {
          key: 'gd',
          entry: entry,
          title: (info && info.name) ? info.name : (entry.provider + '/' + entry.model),
          onCommit: function (patch) {
            var next = Object.assign({}, entry, patch)
            Object.keys(next).forEach(function (kk) { if (next[kk] === undefined) delete next[kk] })
            // 先就地更新，界面立刻反映这次改动（不等一趟网络往返）
            setGateTarget(Object.assign({}, gateTarget, { draft: next }))
            // 整表回写用 status 里最新的那份分组，别把打开弹窗时的旧快照盖回去
            var grp = ((status && status.groups) || []).find(function (x) { return x.id === gateTarget.groupId })
            if (!grp) return
            var list = (grp.models || []).map(function (m) {
              if (m.provider !== entry.provider || m.model !== entry.model) return m
              return next
            })
            apiSend(API + '/groups', 'PUT', { id: grp.id, models: list })
              .then(function (res) {
                if (res && !res.ok) setGroupNotice({ ok: false, text: (res && res.error) || '时间闸门保存失败' })
              })
              .then(refreshStatus)
              .catch(function (err) { setGroupNotice({ ok: false, text: '时间闸门保存失败：' + String(err && err.message ? err.message : err) }) })
          },
          onClose: function () { setGateTarget(null) },
        })
      }

      function failedTab() {
        var back = layout.fullscreen ? tabBack() : null
        var reasonLimit = 90
        // 临时失败（上游限流 / 账号池整体受限）：带到期时刻，到点自动从列表消失，不需要用户操作。
        // 与当日失败分开成两块——把它们混进同一张表会让人以为要等日界才恢复。
        var tempList = (status && status.temporaryFailures) || []
        var tempRows = tempList.map(function (t) {
          var left = typeof t.until === 'number' ? Math.max(0, Math.round((t.until - Date.now()) / 1000)) : 0
          return e('div', { key: 'tmp-' + keyOf(t.provider, t.model), style: S.row }, 
            e('span', { style: { flex: 1, fontSize: '12px' } },
              t.provider + '/' + t.model + (left > 0 ? '（约 ' + left + 's 后自动恢复）' : '（即将恢复）')),
            t.code && e('span', {
              style: { fontSize: '10px', fontFamily: 'monospace', padding: '1px 5px', borderRadius: '3px', border: '0.5px solid var(--dsw-alias-border-l2)', opacity: .8 },
              title: '错误码',
            }, String(t.code)))
        })
        var selfHeal = (status && status.selfHeal) || null
        return e('div', { style: S.pane },
          back,
          tempRows.length > 0 && e('div', { style: { marginBottom: '10px' } },
            e('div', { style: S.hint }, '上游限流退避（限流闸门、账号池说「可用账号均在限流中」等）：这类失败自带到期时刻，到时间自动恢复并重新参与路由，不计入当日失败，也不需要手动恢复。'),
            tempRows),
          e('div', { style: S.hint }, '当日（按北京时间）彻底失败（所有重试耗尽）的模型不会参与路由；' + dayBoundaryText(status) + '，或点「恢复」立即重新启用。'),
          // 自愈说明：失败记录不是「只能等日界」。插件会每隔一会儿发一次最小探测
          // 请求，探通了就自动放行——上游早就恢复、额度早就回来的模型不必再等一天。
          selfHeal && e('div', { style: { margin: '0 0 10px' } },
            e('div', { style: S.hint },
              selfHeal.enabled
                ? '自动自愈已开启：每隔约 '
                  + Math.round((selfHeal.minIntervalMs || 120000) / 1000)
                  + ' 秒探测一个失败模型，探测通过就立即放行（不限于用户手动点「恢复」）。'
                : '自动自愈已关闭：插件不会自动探测失败模型，失败记录由你手动处置（点「恢复」或下面的「立即探测并放行」）或等日界；开关在设置页。'),
            e('button', {
              style: Object.assign({}, S.btn, { marginTop: '6px' }),
              onClick: function () {
                setSelfHealBusy(true)
                apiSend(API + '/failed/self-heal', 'POST', {}).then(function (r) {
                  setSelfHealBusy(false)
                  if (r && r.ok) refreshStatus()
                }).catch(function () { setSelfHealBusy(false) })
              },
            }, selfHealBusy ? '探测中…' : '立即探测并放行')),
          // 重置时刻就在这里改：用户看到失败列表想到的第一件事就是「什么时候能恢复」，
          // 让他跑到设置页去改会多一次往返。与设置页共用同一条设置（settings.failResetAt）。
          e('div', { style: { margin: '2px 0 10px' } },
            e(FailureResetTimeControl, { status: status, touch: layout.touch, onSaved: refreshStatus })),
          failedList.length === 0 && e('div', { style: S.hint }, '当日暂无失败模型。'),
          failedList.length > 0 && e('button', {
            style: Object.assign({}, S.btn, { marginBottom: '8px' }),
            onClick: function () { apiSend(API + '/failed/reset', 'POST', {}).then(refreshStatus) },
          }, '全部恢复'),
          failedList.map(function (f) {
            var fk = keyOf(f.provider, f.model)
            var isOpen = !!openFailures[fk]
            var reason = f.reason ? String(f.reason) : ''
            return e('div', { key: fk, style: Object.assign({}, S.row, { flexDirection: 'column', alignItems: 'stretch', gap: '4px' }) },
              e('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                e('span', { style: { flex: 1, fontSize: '12px' } }, f.provider + '/' + f.model + '（失败 ' + (f.count || 1) + ' 次）'),
                f.code && e('span', {
                  style: { fontSize: '10px', fontFamily: 'monospace', padding: '1px 5px', borderRadius: '3px', border: '0.5px solid var(--dsw-alias-border-l2)', opacity: .8 },
                  title: '错误码',
                }, String(f.code)),
                e('button', { style: S.btn, onClick: function () { reenable(f.provider, f.model) } }, '恢复')),
              e('div', { style: { fontSize: '11px', lineHeight: '1.5', opacity: .75, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
                reason === ''
                  ? e('span', { style: { opacity: .55 } }, '（旧记录，暂无失败原因；下次该模型失败后会自动记录）')
                  : [
                      e('span', null, isOpen || reason.length <= reasonLimit ? reason : reason.slice(0, reasonLimit) + '…'),
                      reason.length > reasonLimit && e('button', {
                        style: { background: 'none', border: 'none', color: 'var(--dsw-alias-state-business-primary)', fontSize: '11px', cursor: 'pointer', padding: '0 4px', verticalAlign: 'baseline' },
                        onClick: function () {
                          var next = Object.assign({}, openFailures); next[fk] = !isOpen; setOpenFailures(next)
                        },
                      }, isOpen ? '收起' : '展开')])
            )
          }))
      }

      /* ---- 会话分组选择：选中即绑定本会话并按组内优先级路由 ---- */
      /** 两种绑定模式：route 直接用组内模型；failover 保持当前模型仅作故障兜底 */
      var MODES = [
        { id: 'route', name: '分组路由（用组内模型）', tip: '绑定即把会话切到组内优先级最高的可用模型，失败后自动换组内下一个' },
        { id: 'failover', name: '故障兜底（保持当前模型）', tip: '会话继续用你手动选的模型；仅当它彻底失败后才自动切到组内下一个' },
      ]

      function groupBar() {
        return e('div', { style: layout.fullscreen ? Object.assign({}, S.groupBar, { flexWrap: 'wrap' }) : S.groupBar },

          e('span', { style: S.groupBarLabel }, '路由分组'),
          e('select', {
            style: S.select,
            value: binding || '',
            onChange: function (ev) {
              var v = ev.target.value
              bindGroup(v === '' ? null : v, bindingMode)
            },
          },
            [e('option', { key: '__none', value: '' }, '不绑定（手动选模型）')].concat(
              routeGroups.map(function (g) {
                return e('option', { key: g.id, value: g.id },
                  g.name + '（' + (g.models || []).length + ' 个模型' + (g.enabled ? '' : '，已停用') + '）')
              })
            )),
          props.subagent && e('span', {
            style: S.badge,
            title: '子代理会话默认继承父会话的路由分组；在这里单独选择只影响本子代理',
          }, '继承'),
          binding && e('select', {
            style: Object.assign({}, S.select, { flex: '0 0 auto', maxWidth: '168px' }),
            title: '绑定模式',
            value: bindingMode,
            onChange: function (ev) { bindGroup(binding, ev.target.value) },
          }, MODES.map(function (m) {
            return e('option', { key: m.id, value: m.id, title: m.tip }, m.name)
          })),
          boundGroup && e('span', { style: S.badge }, bindingMode === 'failover' ? '兜底中' : '路由中'),
          binding && !props.subagent && e('button', {
            style: Object.assign({}, S.btn, {
              padding: '1px 7px', fontSize: '11px', flex: '0 0 auto',
              ...(isDefault ? { borderColor: 'var(--dsw-alias-state-business-primary)', color: 'var(--dsw-alias-state-business-primary)' } : {}),
            }),
            title: isDefault
              ? '新会话已默认使用这个分组与模式。点击取消默认（之后新建的会话不自动绑定）'
              : '把这个分组与模式设为新会话的默认，以后新建会话自动沿用',
            onClick: function () {
              apiSend(API + '/default-group', 'POST', isDefault ? { groupId: null } : { groupId: binding, mode: bindingMode })
                .then(function () { return loadStatus() })
                .then(function (d) { if (d) setStatus(d) })
            },
          }, isDefault ? '✓ 新会话默认' : '设为新会话默认'))
      }

      /**
       * 所有页签共用的一层：全屏时由它滚动，并把面板高度钉成「视口高」。
       * pane 自己已带 overflowY:auto；内层再撑开只是因为固定 px 的留白在手机上太少。
       */
      function paneShell(node) {
        if (!layout.fullscreen) return node
        // right>pane 已是纵向 flex，这一层只负责把高度钉在可视区上：
        // h=100% 走不通（right 没有显式高度），交给 flex 从面板一路传下来。
        return e('div', { style: sheetArea() }, node)
      }

      /** 页签页头的返回键：全屏时左侧提供商列表收成了横排，明确给出退回模型页的入口 */
      function tabBack() {
        return e('button', {
          type: 'button', style: S.iconBtn, 'aria-label': '返回模型',
          onClick: function () { setTab('models') },
        }, '‹')
      }

      function tabsBar() {
        if (!layout.fullscreen) {
          return e('div', { style: S.tabs },
            e('button', { style: Object.assign({}, S.tab, tab === 'models' ? S.tabActive : {}), onClick: function () { setTab('models') } }, '模型'),
            e('button', { style: Object.assign({}, S.tab, tab === 'groups' ? S.tabActive : {}), onClick: function () { setTab('groups') } }, '路由分组'),
            e('button', { style: Object.assign({}, S.tab, tab === 'dashboard' ? S.tabActive : {}), onClick: function () { setTab('dashboard') } }, '数据看板'),
            e('button', { style: Object.assign({}, S.tab, tab === 'failed' ? S.tabActive : {}), onClick: function () { setTab('failed') } }, '失败模型' + (failedList.length ? ' (' + failedList.length + ')' : '')),
            e('button', { style: Object.assign({}, S.tab, tab === 'retry' ? S.tabActive : {}), onClick: function () { setTab('retry') } }, '错误重试'),
            e('button', { style: Object.assign({}, S.tab, tab === 'channels' ? S.tabActive : {}), onClick: function () { setTab('channels') } }, '免费渠道'),
            e('button', { style: Object.assign({}, S.tab, tab === 'lan' ? S.tabActive : {}), onClick: function () { setTab('lan') } }, '局域网'))
        }
        // 全屏：七个页签排不下 390px，整条横滑；横滑而不是折两行，
        // 否则页签区会吃掉内容表格的高度。
        return e('div', { style: S.tabsFs },
          TAB_LABELS.map(function (item) {
            var text = item.label + (item.id === 'failed' && failedList.length ? ' (' + failedList.length + ')' : '')
            return e('button', {
              key: item.id, style: Object.assign({}, S.tab, S.tabFs, tab === item.id ? S.tabActive : {}),
              onClick: function () { setTab(item.id) },
            }, text)
          }))
      }

      /* ---- 弹窗 / 下拉 ---- */
      function dialog() {
        var visible = visibleGroups()
        // 提供商名单：visibleGroups 过了模型搜索，再过一遍提供商搜索
        var providerList = visibleProviders()
        var activeId = activeProviderId(providerList)
        var active = visible.find(function (g) { return g.id === activeId })
        var right
        if (tab === 'models') {
          right = paneShell(e('div', { style: S.pane },
            groupBar(),
            e('input', { style: searchStyle, placeholder: '搜索模型…', value: query, onChange: function (ev) { setQuery(ev.target.value) } }),
            effortRow(),
            // 并发上限保存失败的回执：改的是同一张按模型表，失败原因也只有一个，
            // 所以模型页签与看板共用同一条 message。
            concNotice && e('div', {
              style: { fontSize: '11px', marginBottom: '6px', color: 'var(--dsw-alias-state-warn-label)' },
            }, concNotice.text),
            active && modelRows(active),
            (!active || active.models.length === 0) && e('div', { style: S.hint },
              providerQuery.trim() ? '没有匹配的提供商。' : (query.trim() ? '没有匹配的模型。' : '该提供商暂无可用模型。'))))
        } else if (tab === 'groups') {
          right = e('div', { style: sheetArea() }, groupTab())
        } else if (tab === 'dashboard') {
          right = dashboardTabWide()
        } else if (tab === 'retry') {
          // 重试配置页自己排版，整个右边栏给它（提供商列在下面隐藏）
          right = paneShell(retryTab())
        } else if (tab === 'channels') {
          // 免费渠道是卡片列表，同样不需要提供商列
          right = paneShell(channelTab())
        } else if (tab === 'lan') {
          // 局域网转发按路由卡片排版，也不需要提供商列
          right = paneShell(lanTab())
        } else {
          right = paneShell(failedTab())
        }
        // portal 到 body：跳出 composer 席位（sticky z-index:7）的层叠上下文，
        // 否则右侧栏等更高层级会盖住弹窗。
        //
        // 全屏（手机）时换成纵向：左栏提供商收成顶部一排胶囊，七个页签横滑，
        // 内容占满剩余高度；桌面结构原样保留。
        var fullscreen = layout.fullscreen
        if (fullscreen) {
          var showChips = tab === 'models' || tab === 'groups' || tab === 'dashboard' || tab === 'failed'
          return createPortal(
            e('div', { style: overlayStyle(fullscreen), onClick: function (ev) { if (ev.target === ev.currentTarget) { closeOverlay() } } },
              e('div', { style: dialogStyle(fullscreen), onClick: function (ev) { ev.stopPropagation() } },
                e('div', { style: Object.assign({}, S.dialogHead, S.dialogHeadFs) },
                  tab === 'models' ? null : tabBack(),
                  e('span', { style: Object.assign({}, S.dialogTitle, { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }) },
                    '选择模型' + (boundGroup ? ' · 分组：' + boundGroup.name : '')),
                  e('button', {
                    type: 'button', style: S.iconBtn, 'aria-label': '关闭',
                    onClick: function () { closeOverlay() },
                  }, '✕')),
                // 提供商搜索：全屏时搜索框压在胶囊条上方（胶囊条横滑，藏不下输入框）
                showChips && e('div', { style: S.fsProviderBar },
                  providerSearchBox(S.fsProviderSearch)),
                showChips && e('div', { style: S.chips }, providerList.map(function (g) {
                  var isActive = g.id === activeId
                  return e('button', {
                    key: g.id, type: 'button',
                    style: Object.assign({}, S.chip, isActive ? S.chipActive : {}),
                    'aria-pressed': isActive,
                    onClick: function () { setProvider(g.id); setTab('models') },
                  },
                    e('span', null, providerName(g)),
                    e('span', { style: S.chipCount }, String(g.models.length)))
                })),
                showChips && providerList.length === 0 && e('div', {
                  style: { padding: '8px 12px', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' },
                }, emptyProviderText()),
                tabsBar(),
                e('div', { style: Object.assign({}, S.right, { flex: 1, minHeight: 0 }) },
                  e('div', { style: Object.assign({}, S.pane, { height: '100%', boxSizing: 'border-box' }) }, right))),
              // 编辑器提到弹窗根层级：从任意页签（含模型页签的 ＋ 快捷入组）触发都能显示
              editing && groupEditor(poolOf(catalog, status)),
              // 闸门配置页同样提到根层级：页签里直接点闸门就弹它，不经过分组编辑器
              gateEditor()),
            document.body)
        }
        return createPortal(
          e('div', { style: overlayStyle(fullscreen), onClick: function (ev) { if (ev.target === ev.currentTarget) { closeOverlay() } } },
            e('div', { style: dialogStyle(fullscreen), onClick: function (ev) { ev.stopPropagation() } },
            e('div', { style: S.dialogHead },
              e('span', { style: S.dialogTitle }, '选择模型'),
              boundGroup && e('span', { style: S.badge }, '分组：' + boundGroup.name),
              e('button', { style: S.btn, onClick: function () { closeOverlay() } }, '关闭')),
            e('div', { style: S.body },
              // 错误重试页由重试插件自己的页面渲染，规则表格更吃宽度，左栏让位
              (tab === 'retry' || tab === 'channels' || tab === 'lan') ? null : e('div', { style: S.left },
                e('div', { style: S.leftTitle }, '提供商'),
                providerSearchBox(S.leftSearch),
                e('div', { style: S.leftList },
                  providerList.map(function (g) {
                    var isActive = g.id === activeId
                    return e('div', {
                      key: g.id, style: Object.assign({}, S.providerRow, isActive ? S.providerActive : {}),
                      // 左栏是「按提供商挑模型」的入口：在任何页签点它都回到模型页，
                      // 否则点了供应商却看不到它的模型（改动落在别的页签里）。
                      title: '查看 ' + providerName(g) + ' 的模型',
                      onClick: function () { setProvider(g.id); setTab('models') },
                    },
                      e('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, providerName(g)),
                      e('span', { style: S.count }, String(g.models.length)))
                  }),
                  // 空态提示放在名单里：leftList 是 flex:1，提示若排在它下面会掉到列底
                  providerList.length === 0 && e('div', { style: S.hint }, emptyProviderText()))),
              e('div', { style: S.right },
                tabsBar(),
                right))),
          // 编辑器提到弹窗根层级：从任意页签（含模型页签的 ＋ 快捷入组）触发都能显示
          editing && groupEditor(poolOf(catalog, status)),
          gateEditor()),
          document.body)
      }

      function dropdown() {
        var visible = visibleGroups()
        // 简化弹窗同样走全屏：手机上它的默认高度只有 82vh，列表一眼看得少
        var fullscreen = layout.fullscreen
        return createPortal(
          e('div', { style: overlayStyle(fullscreen), onClick: function (ev) { if (ev.target === ev.currentTarget) { closeOverlay() } } },
          e('div', {
            style: fullscreen
              ? Object.assign({}, dialogStyle(true), { height: '100%' })
              : Object.assign({}, S.dialog, { width: 'min(92vw, 420px)', height: 'auto', maxHeight: 'min(82vh, 460px)' }),
            onClick: function (ev) { ev.stopPropagation() },
          },
            e('div', { style: fullscreen ? Object.assign({}, S.dialogHead, S.dialogHeadFs) : S.dialogHead },
              e('span', { style: S.dialogTitle }, '选择模型' + (boundGroup && fullscreen ? ' · 分组：' + boundGroup.name : '')),
              (boundGroup && !fullscreen) && e('span', { style: S.badge }, '分组：' + boundGroup.name),
              fullscreen && e('button', {
                type: 'button', style: S.iconBtn, 'aria-label': '关闭',
                onClick: function () { closeOverlay() },
              }, '✕')),
            e('div', { style: { padding: '6px 10px 10px', overflowY: 'auto', minHeight: 0, flex: 1 } },
              groupBar(),
              e('input', { style: searchStyle, placeholder: '搜索模型…', value: query, onChange: function (ev) { setQuery(ev.target.value) } }),
              effortRow(),
              visible.map(function (g) {
                return e('div', { key: g.id },
                  e('div', { style: { fontSize: '11px', opacity: .55, padding: '6px 2px 2px' } }, providerName(g)),
                  modelRows(g))
              }))),
          editing && groupEditor(poolOf(catalog, status)),
          gateEditor()),
          document.body)
      }

      return e('div', { style: { position: 'relative', minWidth: 0 }, 'data-mfm': BUILD_MARK },
        // 标签拆成两段按钮：供应商名单独一段（点了照样开选型弹框），
        // 供应商名右边跟一个看板按钮（点了直接开数据看板）。中间不能再放
        // 第三个 button，所以模型名单独成第二段按钮。
        e('div', { style: S.triggerLabel },
          providerLabel && e('button', {
            style: Object.assign({}, S.triggerPart, { maxWidth: '132px' }),
            title: triggerText, disabled: props.locked || snap.status === 'loading',
            'aria-label': providerLabel ? '选择模型，供应商 ' + providerLabel : '选择模型',
            onClick: function () { openModelPicker() },
          },
            e('span', { style: S.triggerProvider }, providerLabel)),
          e('button', {
            type: 'button', style: S.chartBtn, title: '数据看板',
            'aria-label': '打开数据看板',
            onClick: function () { openDashboard() },
          },
            // 三根柱子：比 emoji 稳（各平台字形差异大），也能跟按钮一起变色。
            e('span', { style: S.chartIcon, 'aria-hidden': 'true' },
              e('span', { style: Object.assign({}, S.chartBar, { height: '5px' }) }),
              e('span', { style: Object.assign({}, S.chartBar, { height: '8px' }) }),
              e('span', { style: Object.assign({}, S.chartBar, { height: '11px' }) }))),
          e('button', {
            style: S.triggerPart,
            title: triggerText, disabled: props.locked || snap.status === 'loading',
            'aria-label': '选择模型，当前 ' + label,
            onClick: function () { openModelPicker() },
          },
            e('span', { style: S.triggerName }, label),
            boundGroup && e('span', { style: S.badge }, boundGroup.name),
            effortLabel && e('span', { style: { flexShrink: 1000, color: 'var(--dsw-alias-label-caption, inherit)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, effortLabel))),
        open && ((dialogMode || forceDialog) ? dialog() : dropdown()))
    }

    /* ==================================================== 分组编辑器 ==== */
    // 模块级组件：稳定身份，避免父组件 render 时重挂载导致输入框失焦。
    /** 已添加模型每页条数：模型多时保持下方搜索/添加区可见 */
    var ADDED_PAGE_SIZE = 8

    /**
     * 时间闸门配置页（模块级组件，页签与编辑弹窗共用）。
     *
     * 原本它是 GroupEditor 内部的一个函数，页签上想改闸门只能先打开「编辑分组」再由它
     * 弹这一层——两层弹窗叠在一起，改个时段要多点一次、还容易看错自己在哪一层。
     * 现在它是独立组件：页签直接弹它，编辑弹窗也复用同一份实现，两处行为不会分叉。
     *
     * 只管写值，判定全在宿主（routable），这里不做任何时间比较，避免两处口径漂移。
     */
    function GateDialog(props) {
      var live = props.entry
      if (!live) return null
      var gates = gatesOf(live).map(function (g) {
        return {
          windows: (Array.isArray(g.windows) ? g.windows : []).map(function (w) {
            return { from: Number(w.from), to: Number(w.to) }
          }),
          weekdays: (Array.isArray(g.weekdays) && g.weekdays.length) ? g.weekdays.slice() : [],
          mode: g.mode === 'deny' ? 'deny' : 'allow',
          enabled: g.enabled !== false,
        }
      })
      var hourOptions = []
      for (var h = 0; h < 24; h++) hourOptions.push(e('option', { key: h, value: String(h) }, String(h) + ' 时'))
      var winStyle = Object.assign({}, S.select, { flex: '0 0 auto', width: '76px' })

      /**
       * 整组写回。undefined 表示「不配这组闸门」，宿主不会存它；
       * 旧字段 from/to/until/windows/weekdays 一律清掉——全部折算进 gates。
       */
      function commit(next) {
        props.onCommit({
          gates: (next && next.length) ? next : undefined,
          from: undefined,
          to: undefined,
          until: undefined,
          windows: undefined,
          weekdays: undefined,
        })
      }
      function withGate(i, patch) {
        var next = gates.slice()
        next[i] = Object.assign({}, next[i], patch)
        commit(next)
      }
      /** 改某一组里的某一段时段（不改动同组的其它段） */
      function withWindow(i, wi, patch) {
        var next = gates.slice()
        var wins = next[i].windows.slice()
        wins[wi] = Object.assign({}, wins[wi], patch)
        next[i] = Object.assign({}, next[i], { windows: wins })
        commit(next)
      }
      /** 给某一组再加一段时段（默认 9–18，与常见工作时段一致） */
      function addWindow(i) {
        var next = gates.slice()
        next[i] = Object.assign({}, next[i], { windows: next[i].windows.concat([{ from: 9, to: 18 }]) })
        commit(next)
      }
      /** 删掉某一段；删到一段不剩时整组一起删——没有时段的组无法判定 */
      function removeWindow(i, wi) {
        var next = gates.slice()
        var wins = next[i].windows.slice()
        wins.splice(wi, 1)
        if (wins.length === 0) next.splice(i, 1)
        else next[i] = Object.assign({}, next[i], { windows: wins })
        commit(next)
      }
      /** 模式按钮：白名单与黑名单的后果相反，选中态必须一眼看得出 */
      function modeButton(g, i, mode, label, hint) {
        var on = g.mode === mode
        return e('button', {
          style: Object.assign({}, S.btn, {
            padding: '2px 8px', fontSize: '11px',
            opacity: on ? 1 : .6,
            fontWeight: on ? 600 : 400,
            borderColor: on ? 'var(--dsw-alias-brand-primary)' : undefined,
          }),
          'aria-pressed': on,
          title: hint,
          onClick: function () { withGate(i, { mode: mode }) },
        }, label)
      }
      /** 一段时段的编辑行：起止整点 + 跨午夜提示 + 删除这一段 */
      function windowRow(g, i, w, wi) {
        var cross = Number(w.from) > Number(w.to)
        return e('div', { key: wi, style: { display: 'flex', alignItems: 'center', gap: '4px', padding: '2px 0', flexWrap: 'wrap' } },
          e('select', {
            style: winStyle, value: String(w.from),
            onChange: function (ev) { withWindow(i, wi, { from: Number(ev.target.value) }) },
          }, hourOptions),
          e('span', { style: { opacity: .5 } }, '—'),
          e('select', {
            style: winStyle, value: String(w.to),
            onChange: function (ev) { withWindow(i, wi, { to: Number(ev.target.value) }) },
          }, hourOptions),
          cross && e('span', { style: { fontSize: '10px', opacity: .6 } }, '跨午夜'),
          e('button', {
            style: Object.assign({}, S.btn, { padding: '2px 6px', fontSize: '11px' }),
            title: '删掉这一段时段',
            onClick: function () { removeWindow(i, wi) },
          }, '✕'))
      }
      /** 星期开关：点一下加入/移出。勾上 = 该组这天生效，没勾 = 该组这天不参与 */
      function dayToggle(g, i, d) {
        var on = g.weekdays.indexOf(d) !== -1
        return e('button', {
          key: d,
          style: Object.assign({}, S.btn, {
            padding: '2px 7px', fontSize: '11px',
            opacity: on ? 1 : .55,
            fontWeight: on ? 600 : 400,
            borderColor: on ? 'var(--dsw-alias-brand-primary)' : undefined,
          }),
          'aria-pressed': on,
          title: on
            ? '点一下：' + WEEKDAY_LABELS[d] + '该组不参与（这天不受这组限制）'
            : '点一下：' + WEEKDAY_LABELS[d] + '也按这组的时段判定',
          onClick: function () {
            var n = g.weekdays.slice()
            var at = n.indexOf(d)
            if (at === -1) n.push(d); else n.splice(at, 1)
            withGate(i, { weekdays: n.slice().sort(function (a, b) { return a - b }) })
          },
        }, WEEKDAY_LABELS[d])
      }

      return createPortal(
        e('div', { style: Object.assign({}, S.modalBg, { zIndex: 2001 }), onClick: function (ev) { if (ev.target === ev.currentTarget) props.onClose() } },
          e('div', { style: Object.assign({}, S.modal, { maxWidth: '480px', zIndex: 2001 }) },
          e('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '6px' } }, '参与路由的时间闸门'),
          e('div', { style: { fontSize: '11px', opacity: .65, marginBottom: '8px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
            props.title || (live.provider + '/' + live.model)),
          e('div', { style: { fontSize: '11px', opacity: .6, marginBottom: '6px' } },
            '一组 = 若干时段 + 生效星期 + 模式。模式选「仅此时段可路由」= 只有落在这些时段里才参与路由；选「时段内禁用」= 落在这些时段里就不参与路由。停用或未配置 = 全天候。全部按北京时间。'),

          e('div', { style: { fontSize: '11px', opacity: .7, fontWeight: 600 } }, '时间闸门（可多组）'),
          e('div', { style: { fontSize: '10px', opacity: .55, margin: '2px 0 4px' } },
            '每组可加多个时段：整点、两端包含；开始大于结束表示跨午夜（如 22–6）。'),
          gates.map(function (g, i) {
            return e('div', { key: i, style: { margin: '6px 0', padding: '6px', border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: '4px' } },
              e('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap', marginBottom: '4px' } },
                e('span', { style: { fontSize: '11px', opacity: .6, fontWeight: 600 } }, '第 ' + (i + 1) + ' 组'),
                modeButton(g, i, 'allow', '仅此时段可路由', '落在这些时段内才参与路由，其余时间跳过它'),
                modeButton(g, i, 'deny', '时段内禁用', '落在这些时段内不参与路由，其余时间照常参与'),
                e('button', {
                  style: Object.assign({}, S.btn, {
                    padding: '2px 7px', fontSize: '11px', marginLeft: 'auto',
                    opacity: g.enabled ? 1 : .55,
                    fontWeight: g.enabled ? 600 : 400,
                    borderColor: g.enabled ? 'var(--dsw-alias-brand-primary)' : undefined,
                  }),
                  'aria-pressed': g.enabled,
                  title: g.enabled ? '点一下：停用这组闸门（不再参与判定）' : '点一下：启用这组闸门（按时段参与判定）',
                  onClick: function () { withGate(i, { enabled: !g.enabled }) },
                }, g.enabled ? '启用' : '停用'),
                e('button', {
                  style: S.btnDanger,
                  onClick: function () { var next = gates.slice(); next.splice(i, 1); commit(next) },
                }, '删除')),
              (Array.isArray(g.windows) ? g.windows : []).map(function (w, wi) { return windowRow(g, i, w, wi) }),
              e('button', {
                style: Object.assign({}, S.btn, { padding: '2px 7px', fontSize: '11px' }),
                onClick: function () { addWindow(i) },
              }, '＋ 时段'),
              e('div', { style: { fontSize: '10px', opacity: .5, margin: '6px 0 2px' } }, '这组在哪些星期生效'),
              e('div', { style: { display: 'flex', gap: '3px', flexWrap: 'wrap', alignItems: 'center' } },
                [1, 2, 3, 4, 5, 6, 0].map(function (d) { return dayToggle(g, i, d) }),
                e('button', {
                  style: Object.assign({}, S.btn, { padding: '2px 7px', fontSize: '11px', marginLeft: 'auto' }),
                  title: '清空该组勾选：这组时段对每天都生效',
                  onClick: function () { withGate(i, { weekdays: [] }) },
                }, '每天生效')))
          }),
          gates.length === 0 && e('div', { style: S.hint }, '未设置闸门，全天候参与。'),
          e('button', {
            style: Object.assign({}, S.btn, { marginTop: '4px' }),
            onClick: function () { commit(gates.concat([{ windows: [{ from: 9, to: 18 }], weekdays: [], mode: 'allow', enabled: true }])) },
          }, '＋ 添加闸门'),
          gates.length > 0 && e('div', { style: { fontSize: '10px', opacity: .55, marginTop: '6px' } },
            '勾上的日期这组才判定；都没勾 = 这组每天生效。白名单组的星期都不含今天时，今天不受它限制。'),

          e('div', { style: S.foot },
            e('button', {
              style: Object.assign({}, S.btn, { marginRight: 'auto', fontSize: '11px' }),
              title: '清空所有闸门，回到全天候参与',
              onClick: function () { commit([]) },
            }, '全部清除'),
            e('button', { style: S.btn, onClick: function () { props.onClose() } }, '关闭')))),
        document.body)
    }

    function GroupEditor(props) {
      var editing = props.editing
      var isNew = editing.action === 'new'
      var models = editing.models
      var chosen = {}
      models.forEach(function (m) { chosen[keyOf(m.provider, m.model)] = true })
      var allModels = props.allModels
      var searchPair = React.useState(''); var search = searchPair[0]; var setSearch = searchPair[1]
      var pagePair = React.useState(0); var page = pagePair[0]; var setPage = pagePair[1]
      var groupByPair = React.useState(true); var groupByProvider = groupByPair[0]; var setGroupByProvider = groupByPair[1]
      /** 时段/截止弹框正在编辑的模型：{ index, entry, wins } */
      var schedulePair = React.useState(null); var scheduleFor = schedulePair[0]; var setScheduleFor = schedulePair[1]
      /**
       * 编辑器里并发输入框的本地草稿（按模型键），与看板、模型页签是同一套口径：
       * 敲键只改草稿，失焦 / 回车才提交；空 / 0 即传 null 回落到默认上限。
       *
       * 必须本地留草稿：每次敲键就提交，轮询回来的真实值会把正在打的数顶掉，
       * 两位以上的并发根本打不完；清空重打时中间那个空值还会被当成「清除覆盖」。
       */
      var concPair = React.useState({}); var concDraft = concPair[0]; var setConcDraft = concPair[1]
      /** 并发上限保存的回执（本弹窗自己的那一份，与页签上的那份互不干扰） */
      var concMsgPair = React.useState(null); var concMsg = concMsgPair[0]; var setConcMsg = concMsgPair[1]

      /**
       * 打开时定位到某个模型的时间闸门配置页。
       *
       * 页签里点模型行的那块闸门摘要，会带着 focusGate=provider/model 打开本弹窗；
       * 这里在挂载后按 key 找到它在 models 里的下标，直接把闸门弹框弹出来。
       * 只跑一次（[] 依赖）：之后用户自己开关弹框不该被这个初值再顶开。
       */
      React.useEffect(function () {
        var want = props.editing && props.editing.focusGate
        if (typeof want !== 'string' || want === '') return
        var at = -1
        for (var i = 0; i < models.length; i++) {
          if (keyOf(models[i].provider, models[i].model) === want) { at = i; break }
        }
        if (at < 0) return
        var pageOfEntry = 0
        for (var p = 0; p < pages.length; p++) {
          for (var q = 0; q < pages[p].length; q++) {
            var grp = pages[p][q]
            if (Array.isArray(grp.items) && grp.items.some(function (it) { return it.index === at })) pageOfEntry = p
            else if (grp.index === at) pageOfEntry = p
          }
        }
        setPage(pageOfEntry)
        setScheduleFor({ index: at, key: want })
      }, [])

      /** 并发输入框敲键：只改本地草稿，不发请求（与看板、模型页签同一套） */
      function groupConcDraft(k, raw) {
        var next = Object.assign({}, concDraft)
        next[k] = concDigits(raw)
        setConcDraft(next)
      }

      /**
       * 提交分组编辑器里的并发上限（按模型、对所有分组统一生效）。
       *
       * 只在失焦 / 回车时提交：旧版每次敲键就 POST，清空重打时中间那个空值会先提交
       * 一次「清除覆盖」，配置当场跳掉；轮询回来的值又会把正在敲的数字顶掉，两位数
       * 打不完。与「默认并发」同一个规矩（见 commitDefaultConcurrency 的注释）。
       *
       * 非法输入（小数 / 负数 / 超 999）不提交，只在弹窗里说明一句：静默取整会把用户
       * 没敲过的数回显出来，看起来像「改了又自己跳回去」。
       */
      function commitGroupConcurrency(provider, model, raw) {
        var k = keyOf(provider, model)
        var text = String(raw == null ? '' : raw).trim()
        var blank = text === '' || Number(text) === 0
        var limit = validConc(text)
        if (limit === null && !blank) {
          setConcMsg('并发上限需为 1..999 的整数（留空或 0 = 跟随默认上限），这次没有保存')
          return
        }
        setConcMsg(null)
        apiSend(API + '/model-concurrency', 'POST', {
          provider: provider, model: model, concurrency: limit,
        }).then(function (res) {
          if (res && res.ok === false) {
            setConcMsg('并发上限保存失败：' + String(res.error || '未知原因'))
            return false
          }
          // 先让上层把 /status 取回来，再丢草稿：否则草稿一丢，输入框在刷新落地前
          // 会闪一下旧数字（用户看到的就是「值跳回去了」）。
          if (props.onConcurrencyChanged) {
            return Promise.resolve(props.onConcurrencyChanged()).then(function () { return true })
          }
          return true
        }).then(function (saved) {
          if (saved !== true) return
          setConcDraft(function (prev) {
            if (prev[k] === undefined) return prev
            var cleared = Object.assign({}, prev)
            delete cleared[k]
            return cleared
          })
        }).catch(function (err) {
          setConcMsg('并发上限保存失败：' + String(err && err.message ? err.message : err))
        })
      }

      /** 失焦：没敲过就不提交；敲过就提交草稿，成功后草稿清掉、回落到 Host 的值 */
      function groupConcBlur(k, provider, model) {
        if (concDraft[k] === undefined) return
        commitGroupConcurrency(provider, model, concDraft[k])
      }

      var needle = search.trim().toLowerCase()
      var avail = allModels.filter(function (m) {
        if (chosen[keyOf(m.provider, m.model)]) return false
        if (!needle) return true
        return (m.provider + '/' + m.model + ' ' + (m.name || '')).toLowerCase().indexOf(needle) >= 0
      })

      /** 目录里的模型信息（思考强度候选、显示名） */
      var infoOf = {}
      allModels.forEach(function (m) { infoOf[keyOf(m.provider, m.model)] = m })

      /** 按供应商聚合全部已添加模型（组间保持首次出现顺序，组内保持登记顺序） */
      function providerGroups() {
        var out = []
        var byProvider = {}
        models.forEach(function (m, idx) {
          var key = m.provider
          if (!byProvider[key]) { byProvider[key] = { provider: key, items: [] }; out.push(byProvider[key]) }
          byProvider[key].items.push({ entry: m, index: idx })
        })
        return out
      }

      /**
       * 分页。开启「按供应商分组」时以**整组**为单位装页：
       * 同供应商的模型永远在同一页，页大小按模型数近似控制；
       * 单个超大供应商组自成一页。关闭分组时按条切页。
       */
      var pages = []
      if (groupByProvider) {
        var curGroups = []
        var curCount = 0
        providerGroups().forEach(function (g) {
          if (curGroups.length > 0 && curCount + g.items.length > ADDED_PAGE_SIZE) {
            pages.push(curGroups); curGroups = []; curCount = 0
          }
          curGroups.push(g)
          curCount += g.items.length
        })
        if (curGroups.length > 0) pages.push(curGroups)
      } else {
        for (var p = 0; p < models.length; p += ADDED_PAGE_SIZE) {
          var chunk = []
          for (var c = p; c < Math.min(p + ADDED_PAGE_SIZE, models.length); c++) {
            chunk.push({ entry: models[c], index: c })
          }
          pages.push(chunk)
        }
      }
      var pageCount = Math.max(1, pages.length)
      var safePage = Math.min(page, pageCount - 1)
      var pageData = pages[safePage] || []

      function patchModelAt(index, patch) {
        var list = models.slice()
        var next = Object.assign({}, list[index], patch)
        Object.keys(next).forEach(function (k) { if (next[k] === undefined) delete next[k] })
        list[index] = next
        props.onPatch({ models: list })
      }

      /** 编辑器里的一个模型：左侧身份，中间四个指标，右侧闸门 / 移除。 */
      function modelRow(entry, index) {
        var info = infoOf[keyOf(entry.provider, entry.model)]
        var efforts = info && info.efforts
        var rowKey = keyOf(entry.provider, entry.model)
        // 摘要把两段时间闸门一起写出来：时段、可用的星期几。
        // 两项都没配时为空串，据此不显示时段那一截。
        var gate = timeGateSummary(entry)
        // 权重只管**同优先级内部**怎么分（顺序 / 轮询 / 加权），与 priority 管的分层先后
        // 是两回事，所以两者并列：priority 决定先试哪一层，weight 决定同层里谁多拿。
        var weight = entry.weight
        // 并发现场：进行中与上限一起读，让用户设上限时立刻看到它现在跑着几个。
        var conc = concStateOf(entry, props.status)
        var concVal = Object.prototype.hasOwnProperty.call(concDraft, rowKey)
          ? concDraft[rowKey]
          : (conc.explicit === null ? '' : String(conc.explicit))
        return e('div', { key: rowKey, style: S.mRow },
          e('span', { style: S.mRank, title: '登记次序：同优先级时按这个顺序' }, String(index + 1)),
          e('div', { style: S.mIdent, title: entry.provider + '/' + entry.model },
            e('span', { style: S.mName }, (info && info.name) ? info.name : entry.model),
            e('span', { style: S.mMeta },
              e('span', { style: S.mMetaId, title: entry.provider + '/' + entry.model },
                entry.provider + '/' + entry.model))),
          e('div', { style: S.mFields },
            e('label', { style: S.mField, title: '优先级：数字越小越先' },
              e('span', { style: S.mFieldLabel }, '优先级'),
              e('input', {
                type: 'number', min: '1', max: '999',
                style: Object.assign({}, S.prio, { width: '40px', flex: '0 0 auto' }),
                value: entry.priority ?? 99,
                onChange: function (ev) {
                  patchModelAt(index, { priority: Math.max(1, Math.min(999, Number(ev.target.value) || 99)) })
                },
              })),
            // 权重只在「加权」模式下才有意义：模式切走就收起这个框，免得改了却不生效。
            // 已存的值仍留在条目里，切回加权会再显示出来（不丢配置）。
            editing.mode === 'weighted' && e('label', { style: S.mField, title: '同优先级下的分配权重（正整数，缺省 1）' },
              e('span', { style: S.mFieldLabel }, '权重'),
              e('input', {
                type: 'number', min: '1', max: '999',
                style: Object.assign({}, S.prio, { width: '40px', flex: '0 0 auto' }),
                value: (weight === undefined || weight === null) ? 1 : weight,
                onChange: function (ev) {
                  patchModelAt(index, { weight: Math.max(1, Math.min(999, Number(ev.target.value) || 1)) })
                },
              })),
            efforts && efforts.length > 0 && e('label', { style: S.mField, title: '思考强度' },
              e('span', { style: S.mFieldLabel }, '强度'),
              e('select', {
                style: Object.assign({}, S.select, { flex: '0 0 auto', width: '96px', padding: '2px 4px', fontSize: '11px' }),
                value: entry.effort || '',
                onChange: function (ev) {
                  patchModelAt(index, { effort: ev.target.value === '' ? undefined : ev.target.value })
                },
              },
                [e('option', { key: '', value: '' }, '默认')].concat(
                  efforts.map(function (lv) {
                    return e('option', { key: lv.id, value: lv.id }, lv.name || lv.id)
                  })
                ))),
            e('label', { style: S.mField, title: '按模型的全局并发上限（对所有分组统一生效）；留空回落到默认上限' },
              e('span', { style: S.mFieldLabel }, '并发'),
              e('input', {
                type: 'text', inputMode: 'numeric', autoComplete: 'off', maxLength: 3,
                style: Object.assign({}, S.modelConcInput, { width: '44px', flex: '0 0 auto' }),
                value: concVal, placeholder: '默认',
                onChange: function (ev) { groupConcDraft(rowKey, ev.target.value) },
                onBlur: function () { groupConcBlur(rowKey, entry.provider, entry.model) },
                onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur() },
              }),
              e('span', { style: S.mRead, title: '当前进行中 / 生效上限' }, fmtInflight(conc.inflight, conc.effective)))),
          // 闸门入口已经是下一行行首的 ⏱（与摘要同一行），这里不再重复放一个
          e('div', { style: S.mActions },
            e('button', {
              style: Object.assign({}, S.mBtn, S.mBtnDanger),
              title: '从本分组移除该模型（不影响其它分组）',
              onClick: function () {
                props.onPatch({ models: models.filter(function (_, j) { return j !== index }) })
              },
            }, '移除')),
          // 时间闸门独占本行第二行，宽 80%（按整行算）：摘要长时在标签里换行，不省略。
          // 行首同样是一枚 ⏱ 图标，点图标或摘要都直接弹出闸门配置页。
          e('div', { style: S.mGateRow },
            e('button', {
              type: 'button',
              style: S.mGateIcon,
              'aria-label': '设置时间闸门',
              title: (gate ? '时间闸门：' + gate : '还没有时间闸门（全天候参与）') + '\n点击设置这个模型的时段与星期',
              onClick: function () { setScheduleFor({ index: index, key: rowKey }) },
              onMouseEnter: function (ev) { ev.currentTarget.style.color = 'var(--dsw-alias-label-secondary)' },
              onMouseLeave: function (ev) { ev.currentTarget.style.color = '' },
            }, '\u23f1'),
            e('button', {
              type: 'button',
              style: S.mGate,
              title: gate ? '时间闸门：' + gate + '\n点击修改' : '全天候参与，点击设置时段与星期',
              onClick: function () { setScheduleFor({ index: index, key: rowKey }) },
              onMouseEnter: function (ev) { ev.currentTarget.style.color = 'var(--dsw-alias-label-secondary)' },
              onMouseLeave: function (ev) { ev.currentTarget.style.color = '' },
            }, gate || '全天候')))
      }



      var addedSection = []
      addedSection.push(e('div', { key: 'added-head', style: S.secHead },
        e('span', { style: S.secTitle }, '路由模型'),
        e('span', { style: S.secCount }, models.length === 0 ? '尚未添加' : models.length + ' 个'),
        e('div', { style: S.secTools },
          e('label', { style: Object.assign({}, S.secCount, { display: 'flex', alignItems: 'center', gap: '3px', cursor: 'pointer' }) },
            e('input', {
              type: 'checkbox', checked: groupByProvider,
              onChange: function (ev) { setGroupByProvider(ev.target.checked); setPage(0) },
            }),
            '按供应商分组'),
          pageCount > 1 && e('span', { style: S.secCount }, (safePage + 1) + '/' + pageCount),
          pageCount > 1 && e('button', {
            style: Object.assign({}, S.btn, { padding: '1px 8px' }),
            disabled: safePage === 0,
            onClick: function () { setPage(Math.max(0, safePage - 1)) },
          }, '上一页'),
          pageCount > 1 && e('button', {
            style: Object.assign({}, S.btn, { padding: '1px 8px' }),
            disabled: safePage >= pageCount - 1,
            onClick: function () { setPage(Math.min(pageCount - 1, safePage + 1)) },
          }, '下一页'))))

      if (models.length === 0) {
        addedSection.push(e('div', { key: 'added-empty', style: S.emptyBox }, '还没有模型。在下方「添加模型」里点一个加进来。'))
      } else {
        if (groupByProvider) {
          pageData.forEach(function (grp) {
            var pInfo = infoOf[keyOf(grp.provider, grp.items[0].entry.model)]
            addedSection.push(e('div', { key: 'p-' + grp.provider, style: { marginBottom: '4px' } },
              e('div', { style: { fontSize: '10px', opacity: .5, padding: '2px 2px 3px' } },
                (pInfo && pInfo.providerName ? pInfo.providerName + ' · ' : '') + grp.provider),
              e('div', { style: S.groupModels }, grp.items.map(function (it) { return modelRow(it.entry, it.index) }))))
          })
        } else {
          pageData.forEach(function (it) { addedSection.push(modelRow(it.entry, it.index)) })
        }
        if (pageCount > 1) {
          addedSection.push(e('div', {
            key: 'pager',
            style: { display: 'flex', gap: '3px', flexWrap: 'wrap', padding: '8px 0 2px' },
          }, Array.from({ length: pageCount }, function (_, i) {
            return e('button', {
              key: i,
              style: Object.assign({}, S.btn, {
                padding: '1px 7px',
                ...(i === safePage ? { borderColor: 'var(--dsw-alias-state-business-primary)', color: 'var(--dsw-alias-state-business-primary)' } : {}),
              }),
              onClick: function () { setPage(i) },
            }, String(i + 1))
          })))
        }
      }

      return e(React.Fragment, null,
        createPortal(
        e('div', { style: S.modalBg, onClick: function (ev) { if (ev.target === ev.currentTarget) props.onCancel() } },
          e('div', {
            // 全屏时铺满宽度、上限视口高度，面板内部滚动；桌面用加宽卡片
            style: props.fullscreen
              ? Object.assign({}, S.modalWide, {
                width: '100%', maxWidth: 'none', maxHeight: '100%', borderRadius: 0, boxShadow: 'none',
                overflowY: 'auto',
                paddingTop: 'calc(14px + env(safe-area-inset-top, 0px))',
                paddingBottom: 'calc(14px + env(safe-area-inset-bottom, 0px))',
              })
              : S.modalWide,
          },
          e('div', { style: S.editHead },
            props.fullscreen && e('button', {
              type: 'button', style: S.iconBtn, 'aria-label': '返回', onClick: function () { props.onCancel() },
            }, '‹'),
            e('div', { style: { flex: 1, minWidth: 0 } },
              e('div', { style: { fontSize: '14px', fontWeight: 600 } }, isNew ? '新建路由分组' : '编辑路由分组'),
              e('div', { style: { fontSize: '10.5px', opacity: .55, marginTop: '1px' } },
                isNew ? '建好后回「路由分组」页签绑定到会话' : '改动点「保存」才落盘；取消即丢弃')),
            // 「完成」只补一个关闭动作；真正落盘的是下方保存按钮，所以这里只做返回
            (props.fullscreen && !props.hideDone) && e('button', {
              type: 'button', style: Object.assign({}, S.iconBtn, { width: 'auto', padding: '0 10px', fontSize: '12px' }),
              onClick: function () { props.onSaved() },
            }, '完成')),
          e('div', { style: S.formGrid },
            e('label', { style: Object.assign({}, S.field, { flex: '2 1 220px' }) },
              e('span', { style: S.fieldLabel }, '分组名称'),
              e('input', {
                style: Object.assign({}, S.input, { marginTop: '2px' }), value: editing.name, placeholder: '例如：主工作流',
                onChange: function (ev) { props.onPatch({ name: ev.target.value, error: null }) },
              })),
            e('label', { style: Object.assign({}, S.field, { flex: '1 1 190px' }) },
              e('span', { style: S.fieldLabel }, '同优先级选择模式'),
              e('select', {
                style: Object.assign({}, S.select, { marginTop: '2px' }),
                value: editing.mode || 'sequence',
                title: '只影响同优先级内部：顺序固定按登记次序，轮询同层轮流，加权按权重随机；跨优先级仍按数字大小',
                onChange: function (ev) { props.onPatch({ mode: ev.target.value, error: null }) },
              }, [
                e('option', { key: 'sequence', value: 'sequence' }, '顺序（同层按登记次序固定）'),
                e('option', { key: 'roundrobin', value: 'roundrobin' }, '轮询（同层轮流）'),
                e('option', { key: 'weighted', value: 'weighted' }, '加权（同层按权重随机）'),
              ]))),
          e('div', { style: S.modeHint }, MODE_HINTS[editing.mode] || MODE_HINTS.sequence),
          addedSection,
          e('div', { style: S.secHead },
            e('span', { style: S.secTitle }, '添加模型'),
            e('span', { style: S.secCount }, '共 ' + allModels.length + ' 个，点击即加入'),
            avail.length > 0 && e('span', { style: Object.assign({}, S.secCount, { marginLeft: 'auto' }) }, '匹配 ' + avail.length)),
          e('input', {
            style: Object.assign({}, S.input, { marginBottom: '6px' }),
            placeholder: '搜索模型…（名称 / 供应商 / 模型 ID）', value: search,
            onChange: function (ev) { setSearch(ev.target.value) },
          }),
          e('div', { style: S.pickList }, avail.length === 0
            ? e('div', { style: S.hint }, needle ? '没有匹配的模型。' : '所有模型都已添加。')
            : avail.map(function (m) {
              return e('div', {
                key: keyOf(m.provider, m.model),
                style: S.pickRow,
                title: '加入本分组（优先级默认 99，加完可在上面改）',
                onClick: function () { props.onPatch({ models: models.concat([{ provider: m.provider, model: m.model, priority: 99 }]), error: null }) },
                onMouseEnter: function (ev) { if (props.touch) return; ev.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)' },
                onMouseLeave: function (ev) { if (props.touch) return; ev.currentTarget.style.background = '' },
              },
                e('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  (m.name ? m.name + ' · ' : '') + m.provider + '/' + m.model + (m.failed ? '（当日失败）' : '')),
                e('span', { style: S.pickAdd }, '＋'))
            })),
          concMsg && e('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-state-warn-label)', marginTop: '8px' } }, concMsg),
          editing.error && e('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-state-error-primary)', marginTop: '8px' } }, editing.error),
          e('div', {
            style: Object.assign({}, S.foot, {
              borderTop: '0.5px solid var(--dsw-alias-border-l2)', paddingTop: '10px', marginTop: '12px',
            }),
          },
            e('button', { style: S.btn, onClick: props.onCancel }, '取消'),
            e('button', {
              style: S.btnPrimary,
              onClick: function () {
                var n = (editing.name || '').trim()
                if (!n) { props.onPatch({ error: '请填写分组名称' }); return }
                // 允许先建空分组：模型可稍后从模型列表的 ＋ 快捷加入
                var body = { name: n, models: models, enabled: true, mode: editing.mode || 'sequence' }
                var call = isNew ? apiSend(API + '/groups', 'POST', body) : apiSend(API + '/groups', 'PUT', Object.assign({ id: editing.id }, body))
                call.then(function (r) {
                  if (r && r.ok) props.onSaved()
                  else props.onPatch({ error: (r && r.error) || '保存失败' })
                }).catch(function (err) {
                  props.onPatch({ error: String((err && err.message) || err) })
                })
              },
            }, isNew ? '创建' : '保存')))),
        document.body),
        // 闸门配置页是独立组件（模块级 GateDialog），页签也能直接弹它
        scheduleFor !== null && (function () {
          var live = models[scheduleFor.index]
          if (!live) return null
          var info = infoOf[keyOf(live.provider, live.model)]
          return e(GateDialog, {
            entry: live,
            title: (info && info.name) ? info.name : (live.provider + '/' + live.model),
            onCommit: function (patch) { patchModelAt(scheduleFor.index, patch) },
            onClose: function () { setScheduleFor(null) },
          })
        })())
    }

    /* ====================================================== 设置页组件 == */
    /**
     * 「失败整体重置时刻」控件：时/分两个输入 + 保存 + 跟随 config。
     *
     * 放在设置页与弹窗的「失败模型」页签两处，所以抽成一个组件而不是复制两份：
     * 两处改的必须是同一条设置（settings.failResetAt），任何一处保存后另一处
     * 靠 /status 轮询刷新回显。
     *
     * 输入是文本而不是 number：时/分要允许「9」「09」两种写法，且空串表示
     * 「跟随时不要改」，用 number 输入框会把它变成 NaN 并立刻清空内容。
     */
    function FailureResetTimeControl(props) {
      var cur = resetAtOf(props.status)
      var hPair = React.useState(String(cur.hour)); var hText = hPair[0]; var setHText = hPair[1]
      var mPair = React.useState(cur.minute < 10 ? '0' + cur.minute : String(cur.minute)); var mText = mPair[0]; var setMText = mPair[1]
      var sPair = React.useState(''); var saveMsg = sPair[0]; var setSaveMsg = sPair[1]
      // 生效值变了（另一处保存过、或刷新后 Host 换了个值）就同步回显；
      // 只在「外部值」变化时覆盖，避免用户正在输入时被轮询打断。
      var synced = React.useRef(cur.hour + ':' + cur.minute)
      React.useEffect(function () {
        var key = cur.hour + ':' + cur.minute
        if (key === synced.current) return
        synced.current = key
        setHText(String(cur.hour))
        setMText(cur.minute < 10 ? '0' + cur.minute : String(cur.minute))
      }, [cur.hour, cur.minute])

      function save() {
        var h = Number(String(hText).trim())
        var m = Number(String(mText).trim())
        if (!Number.isInteger(h) || h < 0 || h > 23) { setSaveMsg('小时需为 0–23 的整数'); return }
        if (!Number.isInteger(m) || m < 0 || m > 59) { setSaveMsg('分钟需为 0–59 的整数'); return }
        setSaveMsg('')
        apiSend(API + '/settings', 'POST', { failResetAt: { hour: h, minute: m } }).then(function (res) {
          if (res && res.ok === false) { setSaveMsg((res && res.error) || '保存失败'); return }
          setSaveMsg('已保存')
          if (props.onSaved) props.onSaved()
        }).catch(function (err) { setSaveMsg('保存失败：' + String((err && err.message) || err)) })
      }
      function followConfig() {
        setSaveMsg('')
        apiSend(API + '/settings', 'POST', { failResetAt: null }).then(function (res) {
          if (res && res.ok === false) { setSaveMsg((res && res.error) || '保存失败'); return }
          setSaveMsg('已改为跟随 cordis.yml')
          if (props.onSaved) props.onSaved()
        }).catch(function (err) { setSaveMsg('保存失败：' + String((err && err.message) || err)) })
      }

      var overridden = !!(props.status && props.status.settings && props.status.settings.failResetAt)
      // 触屏：时刻输入框抬到 16px 字号（避免 iOS 聚焦缩放），同时加宽才点得准。
      // 这是模块级组件，只能从 props 拿判定（来自已加载的样式表 S 与 owning 组件传入的 touch）。
      var timeInput = props.touch ? Object.assign({}, S.prio, { width: '52px', fontSize: '16px' }) : Object.assign({}, S.prio, { width: '38px' })
      return e('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '2px 0' } },
        e('span', { style: { fontSize: '11px', opacity: .6 } }, '每天'),
        e('input', {
          style: timeInput,
          value: hText, inputMode: 'numeric', maxLength: 2,
          'aria-label': '失败重置时刻（小时）',
          title: '小时（0–23）',
          onChange: function (ev) { setHText(ev.currentTarget.value) },
        }),
        e('span', { style: { fontSize: '11px', opacity: .6 } }, ':'),
        e('input', {
          style: timeInput,
          value: mText, inputMode: 'numeric', maxLength: 2,
          'aria-label': '失败重置时刻（分钟）',
          title: '分钟（0–59）',
          onChange: function (ev) { setMText(ev.currentTarget.value) },
        }),
        e('span', { style: { fontSize: '11px', opacity: .6 } }, '（北京时间）重置全部失败'),
        e('button', { style: S.btn, onClick: save }, '保存'),
        overridden && e('button', {
          style: S.btn,
          title: '清除这里的覆盖，改回 cordis.yml 里 failResetHour / failResetMinute 的出厂值',
          onClick: followConfig,
        }, '跟随配置'),
        saveMsg !== '' && e('span', { style: { fontSize: '11px', opacity: .65 } }, saveMsg))
    }

    /**
     * bili 多实例池控件：开关、实例数、端口、状态目录，以及此刻的现场。
     *
     * 为什么改完要重建而不是热改：实例数/端口/状态目录任一变化都要换掉整棵进程树，
     * 只有「停旧起新」能保证新参数全量生效、旧 lane 不残留（见 Host 的
     * restartBiliPoolNow）。重建由 Host 同步完成，按钮点完靠 /status 轮询回填结果。
     *
     * 输入用文本 + 失焦/回车提交：这样「留空 = 跟随 cordis.yml」是合法操作，
     * 也能避免 number 输入框把空串变成 NaN 时清掉用户正在敲的内容。
     */
    function BiliPoolControl(props) {
      var pool = (props.status && props.status.biliPool) || {}
      var eff = pool.effective || {}
      var overrides = pool.overrides || {}
      var draftPair = React.useState({ lanes: '', basePort: '', lanePort: '', routerPort: '', homeMaxBytes: '', stateDir: '', healthMs: '', pageCacheKib: '' })
      var draft = draftPair[0]; var setDraft = draftPair[1]
      var msgPair = React.useState(''); var msg = msgPair[0]; var setMsg = msgPair[1]
      var synced = React.useRef('')
      // 生效值变了（别处保存过、重启后换了值）就同步回显；用户正在输入时不被轮询打断。
      React.useEffect(function () {
        var key = [eff.sharedStore, eff.lanes, eff.basePort, eff.lanePort, eff.routerPort, eff.homeMaxBytes, eff.stateDir, eff.healthMs, eff.pageCacheKib].join('|')
        if (key === synced.current) return
        synced.current = key
        setDraft({
          lanes: String(eff.lanes == null ? '' : eff.lanes),
          basePort: String(eff.basePort == null ? '' : eff.basePort),
          lanePort: String(eff.lanePort == null ? '' : eff.lanePort),
          routerPort: String(eff.routerPort == null ? '' : eff.routerPort),
          homeMaxBytes: String(eff.homeMaxBytes == null ? '' : eff.homeMaxBytes),
          stateDir: String(eff.stateDir == null ? '' : eff.stateDir),
          healthMs: String(eff.healthMs == null ? '' : eff.healthMs),
          pageCacheKib: String(eff.pageCacheKib == null ? '' : eff.pageCacheKib),
        })
      }, [eff.sharedStore, eff.lanes, eff.basePort, eff.lanePort, eff.routerPort, eff.homeMaxBytes, eff.stateDir, eff.healthMs, eff.pageCacheKib])

      function send(patch, note) {
        setMsg('')
        apiSend(API + '/bili-pool', 'POST', patch).then(function (res) {
          if (res && res.ok === false) { setMsg((res && res.error) || '保存失败'); return }
          setMsg(note || '已生效')
          if (props.onSaved) props.onSaved()
        }).catch(function (err) { setMsg('失败：' + String((err && err.message) || err)) })
      }
      /** 数字字段：空 = 跟随 config，其余按整数提交。 */
      function commitNumber(field, key) {
        var raw = String(draft[field] == null ? '' : draft[field]).trim()
        var patch = {}
        patch[key] = raw === '' ? null : Number(raw)
        send(patch, '已按新参数重建')
      }
      function commitStateDir() {
        var raw = String(draft.stateDir == null ? '' : draft.stateDir).trim()
        send({ stateDir: raw === '' ? null : raw }, '已按新目录重建')
      }
      var onEnter = function (fn) {
        return function (ev) { if (ev.key === 'Enter') { ev.currentTarget.blur(); fn() } }
      }
      var numInput = function (field, key, extra) {
        return Object.assign({
          value: draft[field],
          inputMode: 'numeric',
          onChange: function (ev) {
            var next = Object.assign({}, draft); next[field] = ev.currentTarget.value; setDraft(next)
          },
          onBlur: function () { commitNumber(field, key) },
          onKeyDown: onEnter(function () { commitNumber(field, key) }),
        }, extra || {})
      }

      var lanes = pool.lanes || []
      var router = pool.router || {}
      var bili = pool.bili || {}
      var live = pool.attached === true
      var byPort = router.byPort || {}
      var spreadText = Object.keys(byPort).length === 0
        ? '还没有请求经过路由'
        : Object.keys(byPort).map(function (port) { return port + '：' + byPort[port] + ' 次' }).join(' · ')
      var installed = bili.installed !== false
      var liveText = !eff.enabled
        ? '未启用：宿主仍用它自带的 bili 代理（单进程），压缩并发不摊开。'
        : (!installed
          ? '未启用：' + (bili.reason || '未检测到 bili 安装') + '。'
          : (live
            ? '路由在 :' + eff.routerPort + ' 接管 bili 的附着入口（模型调用与工具/控制面一起分流），'
              + lanes.length + ' 个实例在跑；分流 ' + spreadText + '；粘住 ' + (router.sticky || 0) + ' 个会话'
              + '；留在默认实例 ' + (router.modelHome || 0) + ' 次'
              + (router.keptIndexed > 0 ? '（其中 ' + router.keptIndexed + ' 次是共享库里已有的老会话，留在默认实例、不搬）' : '')
              + (router.keptBig > 0 ? '（' + router.keptBig + ' 次体积超过首见上限）' : '')
              + (router.keptNoIndex > 0 ? '（' + router.keptNoIndex + ' 次因共享库会话索引没读全而不敢新分配）' : '')
              + (router.adoptedOwner > 0 ? '；按共享索引把已有会话留在默认实例 ' + router.adoptedOwner + ' 次' : '')
              + (router.degradedHome > 0 ? '；归属实例暂时不可用、仍先试归属实例 ' + router.degradedHome + ' 次（失败即 503，粘性没动）' : '')
              + (router.forkRouted + router.forkHome > 0
                ? '；子代理采纳 ' + router.forkRouted + ' 次跟父会话走、' + router.forkHome + ' 次落默认实例'
                : '')
              + (router.controlLane > 0 ? '；工具/控制面跟会话走 ' + router.controlLane + ' 次' : '')
              + (router.fallbackHome > 0 ? '；lane 拒连回退 ' + router.fallbackHome + ' 次' : '')
              + (router.errors > 0 ? '；出错 ' + router.errors + ' 次' : '')
              + (router.indexComplete === false ? '。注意：共享库的会话索引读不到，此刻新会话一律留在默认实例' : '')
              + '。'
            : '未接管：' + (pool.reason || pool.routerError || pool.startError || '启动中')
              + '（流量留在 bili 自己的单实例，功能不受影响）'))
      if (pool.note) liveText += ' 注意：' + pool.note + '。'

      return e('div', { style: S.toggleRow },
        e('div', { style: { flex: 1, minWidth: 0 } },
          e('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            e('button', {
              style: Object.assign({}, S.toggle, eff.enabled ? S.toggleOn : {}),
              'aria-pressed': !!eff.enabled, 'aria-label': 'bili 多实例池',
              onClick: function () { send({ enabled: !eff.enabled }, eff.enabled ? '已关闭（退回单实例）' : '已开启') },
            }, e('span', { style: Object.assign({}, S.toggleKnob, eff.enabled ? S.toggleKnobOn : {}) })),
            e('span', { style: { fontSize: '13px', fontWeight: 600 } }, 'bili 多实例池（压缩并发）')),
          e('div', { style: { fontSize: '11px', opacity: .6, marginTop: '2px' } },
            'bili 的压缩是单进程单线程的：库大了就会在它自己的事件循环里 slow-ingest，'
            + '宿主侧表现为「发消息卡很久」和 watcher 注册 2 秒超时。开启后本插件在自己的端口上起一个会话感知路由，'
            + '用 BILLION_CONTEXT_ATTACH 让 bili 附着到它，于是模型调用与工具/控制面一起按会话分流到多个实例，'
            + '按会话粘性保证同一会话只有一个写者。'
            + (eff.sharedStore !== false
              ? '当前是共享单库模式（推荐）：所有实例共用 bili 自己的 sessions.dir（同一本地 index.db，SQLite WAL，bili 官方支持的同机多实例形态），关闭多实例后会话仍在默认实例的库里，不会“消失”。'
              : '当前是独立多库模式：每个 lane 用自己的 BILI_SESSIONS_DIR（<状态目录>/lane-N/sessions/index.db），关闭多实例后这些会话不会出现在默认实例的库里，也不会自动合并。')
            + '代价：每个实例约 150–200MB 内存；共享库下多个进程会争 SQLite 写锁；独立多库只隔离写锁，不隔离会话可见性。'
            + '没装 bili 时本项自动不启用，不影响本插件其它功能。'),
          e('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px', flexWrap: 'wrap' } },
            e('button', {
              style: Object.assign({}, S.toggle, eff.sharedStore !== false ? S.toggleOn : {}),
              'aria-pressed': eff.sharedStore !== false, 'aria-label': 'bili 多实例共用单数据库',
              onClick: function () {
                var next = !(eff.sharedStore !== false)
                send({ sharedStore: next }, next ? '已改用共享单库，正在重建' : '已改用独立多库，正在重建')
              },
            }, e('span', { style: Object.assign({}, S.toggleKnob, eff.sharedStore !== false ? S.toggleKnobOn : {}) })),
            e('span', { style: { fontSize: '11px', opacity: .75 } }, '共享数据库（单 DB 多实例）'),
            e('span', { style: { fontSize: '11px', opacity: .5 } },
              eff.sharedStore !== false ? '所有实例共用一个 index.db' : '每个实例一个 index.db（旧会话不合并）')),
          e('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '6px', flexWrap: 'wrap' } },
            e('span', { style: { fontSize: '11px', opacity: .6 } }, '实例数'),
            e('input', numInput('lanes', 'lanes', { style: Object.assign({}, S.prio, { width: '46px' }), type: 'number', min: 1, max: 16, 'aria-label': 'bili 实例数', title: '1..16；每个实例约 150–200MB 内存' })),
            e('span', { style: { fontSize: '11px', opacity: .6 } }, '基准端口'),
            e('input', numInput('basePort', 'basePort', { style: Object.assign({}, S.prio, { width: '62px' }), type: 'number', min: 1, max: 65535, 'aria-label': 'bili 实例基准端口', title: '第一个实例的端口，第 N 个是基准 + N' })),
            e('span', { style: { fontSize: '11px', opacity: .6 } }, '默认实例端口'),
            e('input', numInput('lanePort', 'lanePort', { style: Object.assign({}, S.prio, { width: '62px' }), type: 'number', min: 1, max: 65535, 'aria-label': 'bili 默认实例端口', title: 'bili 自己的 lane 端口，默认 18793；路由把不认识的一切交给它' })),
            e('span', { style: { fontSize: '11px', opacity: .6 } }, '路由端口'),
            e('input', numInput('routerPort', 'routerPort', { style: Object.assign({}, S.prio, { width: '62px' }), type: 'number', min: 1, max: 65535, 'aria-label': 'bili 路由端口', title: '本插件自己的端口，bili 附着到这里；不能与默认实例端口或实例端口段相同' })),
            e('span', { style: { fontSize: '11px', opacity: .6 } }, '首见上限(B)'),
            e('input', numInput('homeMaxBytes', 'homeMaxBytes', { style: Object.assign({}, S.prio, { width: '86px' }), type: 'number', min: 1, 'aria-label': '首见体积上限', title: '第一次见到的会话，请求体超过这个字节数就留在默认实例（默认 1 MiB）' })),
            e('span', { style: { fontSize: '11px', opacity: .6 } }, '探测间隔(ms)'),
            e('input', numInput('healthMs', 'healthMs', { style: Object.assign({}, S.prio, { width: '58px' }), type: 'number', min: 1000, max: 60000, 'aria-label': 'bili 实例健康探测间隔', title: '只影响故障转移，不改写已粘好的会话分配' })),
            e('span', { style: { fontSize: '11px', opacity: .6 } }, '页缓存(KiB)'),
            e('input', numInput('pageCacheKib', 'pageCacheKib', { style: Object.assign({}, S.prio, { width: '74px' }), type: 'number', min: 0, max: 1048576, 'aria-label': '每个实例 index.db 的 SQLite 页缓存', title: '0 = 不调整（SQLite 出厂 2 MB）。每个实例各占一份内存，改完要重建池才生效' }))),
          e('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px', flexWrap: 'wrap' } },
            e('span', { style: { fontSize: '11px', opacity: .6 } }, '状态目录'),
            e('input', {
              style: Object.assign({}, S.prio, { flex: 1, minWidth: '180px' }),
              value: draft.stateDir,
              'aria-label': 'bili 实例状态目录',
              title: '池自己的元数据根：lane 日志子目录（lane-N）、池清单与粘性表。会话数据库由 bili 自己的 sessions.dir 决定，不在这里',
              onChange: function (ev) {
                var next = Object.assign({}, draft); next.stateDir = ev.currentTarget.value; setDraft(next)
              },
              onBlur: commitStateDir,
              onKeyDown: onEnter(commitStateDir),
            }),
            e('button', { style: S.btn, title: '按下当前参数停旧起新（改端口/实例数后必须重建）', onClick: function () { send({ restart: true }, '已重建') } }, '重启池'),
            e('button', {
              style: S.btn,
              title: '清掉这里所有覆盖，改回 cordis.yml 的 biliPool* 出厂值',
              onClick: function () {
                send({
                  enabled: null, sharedStore: null, lanes: null, basePort: null, lanePort: null, routerPort: null,
                  homeMaxBytes: null, healthMs: null, stateDir: null, pageCacheKib: null,
                }, '已改为跟随 cordis.yml')
              },
            }, '跟随配置')),
          e('div', {
            style: { fontSize: '11px', marginTop: '2px', color: (!eff.enabled || live) ? 'var(--dsw-alias-label-tertiary)' : 'var(--dsw-alias-label-caption)' },
          }, liveText),
          lanes.length > 0 && e('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' } },
            lanes.map(function (lane) {
              var ok = lane.alive === true && lane.health && lane.health.ok === true
              return e('span', {
                key: lane.name,
                style: Object.assign({}, S.chip, ok ? {} : S.chipFailed),
                title: (lane.dir || '') + (lane.health ? ' · /status ' + lane.health.status + ' · ' + lane.health.ms + 'ms' : ''),
              }, lane.name + ' :' + lane.port + (ok ? ' ✓' : ' ✕'))
            })),
          // bili 的面板是单实例视角：会话在哪个实例上，它的面板就在那台的端口上。
          // 这里直接把对应关系列出来，省得在本机上猜该开哪个 18793。
          eff.enabled && live && (router.stickyMap || []).length > 0 && e('div', { style: { marginTop: '6px' } },
            e('div', { style: { fontSize: '11px', opacity: .6 } }, '已分流的会话（点端口看那台的 bili 面板）'),
            (router.stickyMap || []).slice(0, 12).map(function (row) {
              // 显示会话名；索引里还没有名字的（刚分流、共享索引没读到）退回短 id，
              // 完整 id 留在悬停提示里，需要复制时照样拿得到。
              var name = row.title || row.id
              return e('div', { key: row.id, style: { fontSize: '11px', display: 'flex', gap: '6px', alignItems: 'center', marginTop: '2px' } },
                e('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }, title: row.title ? row.title + '\n' + row.id : row.id }, name),
                e('a', {
                  href: 'http://127.0.0.1:' + row.port + '/__bili/',
                  target: '_blank', rel: 'noreferrer',
                  style: { fontVariantNumeric: 'tabular-nums' },
                }, ':' + row.port))
            })),
          msg !== '' && e('div', { style: { fontSize: '11px', opacity: .65, marginTop: '2px' } }, msg)))
    }

    function SettingsSection() {
      // 设置页里的分组编辑器是同一个组件：窄屏时同样铺满全屏。
      // 无条件调用，别放进条件分支（见 dsh-responsive-ui：hook 数量必须稳定）。
      var narrowViewport = useMediaQuery(FULLSCREEN_QUERY)
      var stPair = React.useState(statusCache); var status = stPair[0]; var setStatus = stPair[1]
      var editPair = React.useState(null); var editing = editPair[0]; var setEditing = editPair[1]
      var catPair = React.useState(catalogCache); var catalog = catPair[0]; var setCatalog = catPair[1]

      React.useEffect(function () {
        loadStatus().then(function (d) { if (d) setStatus(d) })
        loadCatalog().then(function (c) { if (c) setCatalog(c) })
        var t = setInterval(function () { loadStatus().then(function (d) { if (d) setStatus(d) }) }, 5000)
        return function () { clearInterval(t) }
      }, [])

      var groups = (status && status.groups) || []
      var failed = (status && status.failed) || []
      var allModels = poolOf(catalog, status)
      var dialogMode = !!(status && status.settings && status.settings.dialogMode)
      var lookupFailed = failedIndexOf(failed)

      // 同上：返回 promise，供并发上限提交后等待刷新落地。
      function refresh() { return loadStatus().then(function (d) { if (d) setStatus(d) }) }
      function toggleDialog() {
        apiSend(API + '/settings', 'POST', { dialogMode: !dialogMode }).then(refresh)
      }
      // 账号换号（跨插件的兼容路径）：默认关闭，见 Host 里 configAccountHandoff 那段说明。
      // 开关值写 settings.json 的 ofmAccountHandoff，改完立刻生效，不必重启宿主。
      var accountHandoff = !!(status && status.ofmAccountHandoff)
      function toggleAccountHandoff() {
        apiSend(API + '/settings', 'POST', { ofmAccountHandoff: !accountHandoff }).then(refresh)
      }

      // 会话没跑完就收尾时换模型（输出撞上限 / 思考陷入病态重复 / 会话被中断）：
      // 这些情况在宿主眼里不是「模型坏了」，原地重试只会再烧一遍同样的思考或再撞同一次上限。
      // 开关写 settings.json 的 ofmSwitchOnTurnEnd，改完立刻生效，不必重启宿主。
      var switchOnTurnEnd = !!(status && status.ofmSwitchOnTurnEnd)
      function toggleSwitchOnTurnEnd() {
        apiSend(API + '/settings', 'POST', { ofmSwitchOnTurnEnd: !switchOnTurnEnd }).then(refresh)
      }
      // 「当日失败」的自动自愈（后台探测巡检）：默认关闭。
      // 开关值写 settings.json 的 failedSelfHeal，改完立刻生效，不必重启宿主。
      var failedSelfHeal = !!(status && status.failedSelfHeal)
      function toggleFailedSelfHeal() {
        apiSend(API + '/settings', 'POST', { failedSelfHeal: !failedSelfHeal }).then(refresh)
      }
      // 「在跑的请求正常收尾就自愈」：默认开。
      // 开关值写 settings.json 的 inflightSuccessSelfHeal，改完立刻生效，不必重启宿主。
      var inflightSelfHeal = !!(status && status.inflightSuccessSelfHeal)
      function toggleInflightSelfHeal() {
        apiSend(API + '/settings', 'POST', { inflightSuccessSelfHeal: !inflightSelfHeal }).then(refresh)
      }
      // CodeArts 凭据镜像（原独立插件 dsh-codearts-resign-bridge，已并入本插件）：
      // 开关与间隔写 settings.json，落点/最近结果来自 /status.resignBridge。
      var resign = (status && status.resignBridge) || {}
      var resignEnabled = resign.enabled === true
      function toggleResign() {
        apiSend(API + '/settings', 'POST', { resignBridgeEnabled: !resignEnabled }).then(refresh)
      }
      function syncResignNow() {
        apiSend(API + '/resign-bridge/sync', 'POST', {}).then(refresh)
      }
      function setResignInterval(seconds) {
        var n = String(seconds == null ? '' : seconds).trim()
        apiSend(API + '/settings', 'POST', { resignBridgeIntervalSeconds: n === '' ? null : Number(n) }).then(refresh)
      }
      /** 相对时间：镜像每 10 秒一轮，报「多久以前」比报时间戳更直观。 */
      function resignAgoText(at) {
        if (!at) return '还没同步过'
        var sec = Math.max(0, Math.round((Date.now() - at) / 1000))
        if (sec < 60) return sec + ' 秒前'
        if (sec < 3600) return Math.round(sec / 60) + ' 分钟前'
        return Math.round(sec / 3600) + ' 小时前'
      }
      /** 镜像现场一句话：落点 + 最近写入；没跑起来时说清原因。 */
      function resignStatusText() {
        if (resign.lastError) return resign.lastError
        if (resign.skipReason) return resign.skipReason
        var refs = resign.mirroredRefs || []
        return '已镜像 ' + (resign.accountCount || refs.length) + ' 个账号到 ' + (refs.length ? refs.join('、') : '（无）')
          + ' · ' + resignAgoText(resign.lastSyncAt)
          + (resign.lastWroteCount ? ' · 本轮写入 ' + resign.lastWroteCount + ' 个' : ' · 内容无变化未重写')
      }

      return e('div', { style: S.settingsRoot },
        e('div', { style: S.settingsTitle }, '模型故障转移'),
        e('div', { style: S.settingsSub }, '按优先级路由模型：会话绑定分组后，每次请求使用组内优先级最高（数字最小）的可用模型；模型在所有重试后彻底失败会被标记为当日（按北京时间）失败并自动跳到下一个。会话成功跑完一轮会自动恢复该模型。'),

        e('div', { style: S.toggleRow },
          e('button', {
            style: Object.assign({}, S.toggle, dialogMode ? S.toggleOn : {}),
            'aria-pressed': dialogMode, 'aria-label': '模型选择弹窗',
            onClick: toggleDialog,
          }, e('span', { style: Object.assign({}, S.toggleKnob, dialogMode ? S.toggleKnobOn : {}) })),
          e('div', null,
            e('div', { style: { fontSize: '13px', fontWeight: 600 } }, '模型选择使用弹窗'),
            e('div', { style: { fontSize: '11px', opacity: .6 } }, '开启后会话输入框的模型选择改为左右分区弹窗（左：提供商，右：模型）；关闭时使用紧凑下拉列表。新装默认开启。'))),

        e('div', { style: S.toggleRow },
          e('button', {
            style: Object.assign({}, S.toggle, accountHandoff ? S.toggleOn : {}),
            'aria-pressed': accountHandoff, 'aria-label': '失败时换账号',
            onClick: toggleAccountHandoff,
          }, e('span', { style: Object.assign({}, S.toggleKnob, accountHandoff ? S.toggleKnobOn : {}) })),
          e('div', { style: { flex: 1, minWidth: 0 } },
            e('div', { style: { fontSize: '13px', fontWeight: 600 } }, '失败时换账号（兼容）'),
            e('div', { style: { fontSize: '11px', opacity: .6 } },
              '开启后，本插件会在模型失败时直接调用渠道插件的账号池，换一个账号重试，并按积分过滤掉 0 积分账号。'
              + '默认关闭：渠道插件自己就会在运行时换号，两条路径同时动手会互相抵消——本插件写下的池级冷却会把渠道插件本来还能用的账号一起挡掉。'
              + '关闭时失败一律走分组路由换模型，处置单一、可预测。'),
            e('div', { style: { fontSize: '11px', marginTop: '2px', color: 'var(--dsw-alias-label-tertiary)' } },
              accountHandoff
                ? '当前：开。失败先尝试换账号，换不到再换模型。'
                : '当前：关。失败直接换下一个模型。'))),

        e('div', { style: S.toggleRow },
          e('button', {
            style: Object.assign({}, S.toggle, switchOnTurnEnd ? S.toggleOn : {}),
            'aria-pressed': switchOnTurnEnd, 'aria-label': '会话没跑完就换模型',
            onClick: toggleSwitchOnTurnEnd,
          }, e('span', { style: Object.assign({}, S.toggleKnob, switchOnTurnEnd ? S.toggleKnobOn : {}) })),
          e('div', { style: { flex: 1, minWidth: 0 } },
            e('div', { style: { fontSize: '13px', fontWeight: 600 } }, '会话没跑完就换模型'),
            e('div', { style: { fontSize: '11px', opacity: .6 } },
              '一轮没跑完就收尾时（输出撞上 token 上限、思考陷入病态重复、会话被中断），换组内另一个模型把没说完的话说完，并排队自动续跑。'
              + '这些情况模型本身没坏，所以只记一段短冷却、不写当日失败，到点自动回到候选。'
              + '中断按取消原因区分：你按的停止、父会话收子代理、插件卸载都不换模型，别家插件在自己的 hook 里掐断才换。'),
            e('div', { style: { fontSize: '11px', marginTop: '2px', color: 'var(--dsw-alias-label-tertiary)' } },
              switchOnTurnEnd
                ? '当前：开。会话没跑完时自动换模型续跑。'
                : '当前：关。会话没跑完时保持原模型，等人工继续。'))),

        e('div', { style: S.toggleRow },
          e('button', {
            style: Object.assign({}, S.toggle, failedSelfHeal ? S.toggleOn : {}),
            'aria-pressed': failedSelfHeal, 'aria-label': '失败模型自动自愈',
            onClick: toggleFailedSelfHeal,
          }, e('span', { style: Object.assign({}, S.toggleKnob, failedSelfHeal ? S.toggleKnobOn : {}) })),
          e('div', { style: { flex: 1, minWidth: 0 } },
            e('div', { style: { fontSize: '13px', fontWeight: 600 } }, '失败模型自动自愈'),
            e('div', { style: { fontSize: '11px', opacity: .6 } },
              '开启后，插件每隔约两分钟挑一个「当日失败」的模型发一次最小探测请求，探通就自动清掉失败记录、让它重新参与路由。'
              + '默认关闭：探测要打上游（额度、账号池冷却、限流都可能被它搅动），而且插件会自己推翻「当日失败」这个结论。'
              + '关闭时失败记录只能由你处置——「失败模型」页签里的「恢复」「立即探测并放行」，或等日界（软有效期默认关闭：cordis.yml 的 softFailTtlMs 缺省为 0，失败一律挡到日界；配正数才按到期自动回到候选）。'),
            e('div', { style: { fontSize: '11px', marginTop: '2px', color: 'var(--dsw-alias-label-tertiary)' } },
              failedSelfHeal
                ? '当前：开。失败模型探通后自动放行。'
                : '当前：关。插件不会自动探测，失败记录等你手动处理。'))),

        e('div', { style: S.toggleRow },
          e('button', {
            style: Object.assign({}, S.toggle, inflightSelfHeal ? S.toggleOn : {}),
            'aria-pressed': inflightSelfHeal, 'aria-label': '在跑请求正常收尾即自愈',
            onClick: toggleInflightSelfHeal,
          }, e('span', { style: Object.assign({}, S.toggleKnob, inflightSelfHeal ? S.toggleKnobOn : {}) })),
          e('div', { style: { flex: 1, minWidth: 0 } },
            e('div', { style: { fontSize: '13px', fontWeight: 600 } }, '在跑请求正常收尾即自愈'),
            e('div', { style: { fontSize: '11px', opacity: .6 } },
              '模型被记成「当日失败」后，同一条路由上正在跑的请求只要正常跑完（别的会话的在飞请求、摘要/标题等辅助调用、局域网转发那条腿、测速），就立刻放行它的失败记录。'
              + '默认开：它不发任何额外请求，只用已经在跑的那条流的收尾结果；只清当日失败，限流退避与并发冷却不动。'),
            e('div', { style: { fontSize: '11px', marginTop: '2px', color: 'var(--dsw-alias-label-tertiary)' } },
              inflightSelfHeal
                ? '当前：开。在跑的请求正常收尾即放行该模型的当日失败。'
                : '当前：关。失败记录只由日界线、手动「恢复」或会话成功一轮清掉。'))),
        e('div', { style: S.toggleRow },
          e('button', {
            style: Object.assign({}, S.toggle, resignEnabled ? S.toggleOn : {}),
            'aria-pressed': resignEnabled, 'aria-label': 'CodeArts 凭据镜像',
            onClick: toggleResign,
          }, e('span', { style: Object.assign({}, S.toggleKnob, resignEnabled ? S.toggleKnobOn : {}) })),
          e('div', { style: { flex: 1, minWidth: 0 } },
            e('div', { style: { fontSize: '13px', fontWeight: 600 } }, 'CodeArts 凭据镜像'),
            e('div', { style: { fontSize: '11px', opacity: .6 } },
              'billion-context 改写请求体后要用当前账号的 AK/SK 重签，而 CodeArts 的密钥每次刷新都会轮换。'
              + '开启后本插件定时把 dsh-codearts 账号库里的每组密钥写进它重签用的凭据 ref，'
              + '这条线路才能既走 CodeArts 又保留上下文压缩；镜像迟到的那几秒里，上游会判签名过期并把账号标成禁用。'),
            e('div', {
              style: { fontSize: '11px', marginTop: '2px', color: resign.lastError || (!resignEnabled || resign.skipReason) ? 'var(--dsw-alias-label-caption)' : 'var(--dsw-alias-label-tertiary)' },
            }, resignStatusText()),
            e('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px', flexWrap: 'wrap' } },
              e('span', { style: { fontSize: '11px', opacity: .6 } }, '每'),
              e('input', {
                style: Object.assign({}, S.prio, { width: '44px' }),
                type: 'number', min: 10, max: 3600, value: String(resign.intervalSeconds || 10),
                'aria-label': 'CodeArts 凭据同步间隔（秒）',
                title: '同步间隔（秒）。CodeArts 密钥轮换后到镜像完成之间的窗口越短越好，下限 10 秒。',
                onChange: function (ev) {
                  var v = Number(ev.currentTarget.value)
                  if (!Number.isInteger(v) || v < 10 || v > 3600) return
                  setResignInterval(v)
                },
              }),
              e('span', { style: { fontSize: '11px', opacity: .6 } }, '秒同步一次'),
              e('button', { style: S.btn, onClick: syncResignNow }, '立即同步')))),

        // bili 多实例池：压缩并发。改完由 Host 停旧起新，不必重启宿主。
        e(BiliPoolControl, { status: status, onSaved: refresh }),

        e('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' } },
          e('span', { style: { fontSize: '13px', fontWeight: 600 } }, '路由分组'),
          e('button', { style: S.btn, onClick: function () { setEditing({ action: 'new', name: '', models: [] }) } }, '＋ 新建')),
        groups.length === 0 && e('div', { style: S.hint }, '还没有分组。新建分组并把模型按优先级排序，然后在会话的模型弹窗里「绑定到本会话」。'),
        groups.map(function (g) {
          var sorted = (g.models || []).slice().sort(function (a, b) { return (a.priority ?? 99) - (b.priority ?? 99) })
          return e('div', { key: g.id, style: S.groupCard },
            e('div', { style: S.groupHead },
              e('span', { style: { fontWeight: 600, fontSize: '13px' } }, g.name),
              e('span', { style: { fontSize: '11px', opacity: .5 } }, g.models.length + ' 个模型'),
              e('span', { style: { marginLeft: 'auto', fontSize: '11px', opacity: .6 } }, g.enabled ? '已启用' : '已停用'),
              e('span', {
                style: {
                  fontSize: '10px', opacity: .55, whiteSpace: 'nowrap',
                  border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: '3px', padding: '0 4px',
                },
              }, modeLabel(g.mode)),
               e('button', { style: S.btn, onClick: function () { setEditing({ action: 'edit', id: g.id, name: g.name, mode: g.mode, models: (g.models || []).slice() }) } }, '编辑'),
              e('button', {
                style: S.btn,
                onClick: function () { apiSend(API + '/groups', 'PUT', { id: g.id, enabled: !g.enabled }).then(refresh) },
              }, g.enabled ? '停用' : '启用'),
              e('button', {
                style: S.btnDanger,
                onClick: function () { fetch(API + '/groups/' + encodeURIComponent(g.id), { method: 'DELETE', credentials: 'same-origin' }).then(refresh) },
              }, '删除')),
            e('div', null, sorted.map(function (m) {
              var f = m.failed === true || lookupFailed(m.provider, m.model) !== null
              return e('span', { key: keyOf(m.provider, m.model), style: Object.assign({}, S.chip, f ? S.chipFailed : {}) },
                'P' + (m.priority ?? 99) + ' ' + m.provider + '/' + m.model + (f ? ' ✕' : ''))
            })))
        }),

        e('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', margin: '16px 0 6px' } },
          e('span', { style: { fontSize: '13px', fontWeight: 600 } }, '当日失败模型 (' + failed.length + ')'),
          failed.length > 0 && e('button', { style: S.btn, onClick: function () { apiSend(API + '/failed/reset', 'POST', {}).then(refresh) } }, '全部恢复')),
        failed.length === 0
          ? e('div', { style: S.hint }, '无失败记录。')
          : failed.map(function (f) {
            return e('div', { key: keyOf(f.provider, f.model), style: S.row },
              e('span', { style: { flex: 1, fontSize: '12px' } }, f.provider + '/' + f.model + '（失败 ' + (f.count || 1) + ' 次）'),
              e('button', { style: S.btn, onClick: function () { apiSend(API + '/failed/reset', 'POST', { provider: f.provider, model: f.model }).then(refresh) } }, '恢复'))
          }),
        e('div', { style: S.toggleRow },
          e('div', { style: { flex: 1, minWidth: 0 } },
            e('div', { style: { fontSize: '13px', fontWeight: 600 } }, '失败整体重置时刻'),
            e('div', { style: { fontSize: '11px', opacity: .6 } },
              '每天到点后，所有模型的「当日失败」一起过期，重新参与路由。只影响彻底失败；'
              + '上游限流那类带到期时刻的临时失败照旧到点自动恢复，不受这里影响。'),
            e(FailureResetTimeControl, { status: status, touch: isCoarsePointer(), onSaved: refresh }))),
        e('div', { style: { fontSize: '11px', opacity: .5, marginTop: '16px' } }, '失败状态' + dayBoundaryText(status) + '（日界线可在上面改，或在 cordis.yml 的 failResetHour / failResetMinute 里调）；会话成功完成一轮也会立即恢复对应模型。'),
        editing && e(GroupEditor, {
          key: 'editor',
          editing: editing,
          allModels: allModels,
          status: status,
          onConcurrencyChanged: refresh,
          // 设置页也能开同一个编辑器：手机上同样铺满，并把完成按钮换成主色块
          fullscreen: FORCE_NARROW || narrowViewport,
          hideDone: true,
          onPatch: function (patch) { setEditing(Object.assign({}, editing, patch)) },
          onCancel: function () { setEditing(null) },
          onSaved: function () { setEditing(null); refresh() },
        }))
    }

    /* ------------------------------------------- switch record (UI-only) -- */
    // 切换记录是 Host 半写的 plugin record（`plugin:model-failover/switch`）：
    // 带 ignorable、非 surface，所以**不进模型上下文**，只落日志并随 session/event
    // 送到浏览器。这里注册一个 conversation node definition 把它渲染成会话里的
    // 一行卡片——ui-chat 的 unknown fallback 只认 append-surface 事件，不注册就
    // 什么都不显示。
    var SWITCH_RECORD_TYPE = 'plugin:model-failover/switch'
    var SWITCH_NODE_KIND = 'model-failover-switch'
    /** 是否把「接管路由」（kind=adopt）也画成卡片；默认 false（新建会话里不该有这条）。 */
    var SHOW_ADOPT_SWITCH = false
    var SWITCH_KIND_LABELS = {
      adopt: '接管路由',
      route: '路由切换',
      bind: '绑定分组',
      manual: '手动指定',
      capacity: '并发已满',
      'capacity-revert': '并发恢复回切',
      rejected: '请求被拒',
      degenerate: '输出退化',
      interrupted: '被打断',
      failure: '模型失败',
    }

    /** 取出一条切换记录事件的数据；不是本插件的记录返回 null。 */
    function switchRecordOf(event) {
      if (!event || event.type !== SWITCH_RECORD_TYPE) return null
      var data = event.data
      if (!data || typeof data !== 'object') return null
      // 「接管路由」（kind=adopt）是会话第一次被插件接管时写的，不是一次用户看得见的切换，
      // 新建的空白会话会被宿主复用来当创建界面，旧记录留在里面就成了噪音。
      // Host 半已经不再写它；这里连历史记录也不渲染。
      if (data.kind === 'adopt' && SHOW_ADOPT_SWITCH !== true) return null
      return data
    }

    var switchNodeDefinition = {
      kind: SWITCH_NODE_KIND,
      target: 'chat',
      match: function (event) {
        if (switchRecordOf(event) === null) return null
        return { id: 'ofm-switch-' + event.seq, role: 'start' }
      },
      start: function (_context, match) { return switchRecordOf(match.event) },
      update: function (context) { return context.state },
      buildViewNode: function (context) {
        var start = context.start != null ? context.start : (context.matches && context.matches[0])
        if (!start) return null
        var data = context.state != null ? context.state : switchRecordOf(start.event)
        if (data == null) return null
        return {
          key: context.key,
          kind: SWITCH_NODE_KIND,
          id: context.id,
          target: 'chat',
          anchorSeq: start.event.seq,
          location: start.location,
          visibility: 'visible',
          data: data,
        }
      },
    }

    /** 会话里的切换卡片：来源是 plugin record，纯展示。 */
    function ModelFailoverSwitchView(props) {
      var node = props && props.node
      var data = (node && node.data) || {}
      var to = data.to || {}
      var from = data.from || null
      var fromLabel = from ? from.provider + '/' + from.model : '未知'
      var toLabel = (to.provider || '?') + '/' + (to.model || '?') + (to.effort ? ' (effort=' + to.effort + ')' : '')
      var reason = data.reason
      var reasonText = reason && (reason.code || reason.message)
        ? (reason.code ? reason.code + (reason.message ? ' · ' + reason.message : '') : reason.message)
        : ''
      var timeText = typeof data.at === 'number' ? new Date(data.at).toLocaleTimeString() : ''
      var muted = { fontSize: '12px', color: 'rgba(128, 134, 145, 0.9)' }
      var children = [
        e('span', {
          key: 'tag',
          style: {
            fontSize: '11px',
            padding: '1px 6px',
            borderRadius: '4px',
            background: 'rgba(128, 134, 145, 0.16)',
            color: 'rgba(128, 134, 145, 0.95)',
            whiteSpace: 'nowrap',
          },
        }, SWITCH_KIND_LABELS[data.kind] || '路由切换'),
        e('span', { key: 'route', style: { fontSize: '12px' } }, fromLabel + ' → ' + toLabel),
      ]
      if (reasonText) {
        children.push(e('span', { key: 'reason', style: Object.assign({}, muted, { maxWidth: '40em', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }) }, reasonText))
      }
      if (timeText) children.push(e('span', { key: 'time', style: muted }, timeText))
      return e('div', {
        'data-ofm-switch': data.kind || 'route',
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          flexWrap: 'wrap',
          padding: '4px 0',
          opacity: '0.85',
        },
      }, children)
    }

    /**
     * 注册切换记录的定义与渲染器。uiConversation 是核心 client 服务，用 inject
     * 等它就绪再注册，不把它写进 exports.inject（缺了它整个插件界面都不该起不来）。
     */
    function registerSwitchNode(innerCtx) {
      try {
        innerCtx.uiConversation.events.register(switchNodeDefinition)
      } catch (error) { console.error('[model-failover] switch node definition registration failed', error) }
      try {
        innerCtx.slots.inject('conversation.chat.node', function () {
          return innerCtx.slots.register(
            { name: 'conversation.chat.node', key: SWITCH_NODE_KIND },
            ModelFailoverSwitchView,
          )
        })
      } catch (error) { console.error('[model-failover] switch node renderer registration failed', error) }
    }

    /* --------------------------------------------------------- register -- */
    // directoryFor() 内部读取 ctx.remote.session，且服务方法运行在调用方 ctx
    // 追踪器下，因此必须声明 remote 与 remote.session（与内置 ui-model-selection 一致）。
    exports.inject = ['slots', 'modelDirectories', 'sessions', 'remote', 'remote.session']
    exports.apply = function (ctx) {
      runtimeCtx = ctx
      subscribeModelsRemote(ctx)
      // 切换记录卡片：等 uiConversation 就绪后注册（缺这个服务时只是没有卡片）。
      try {
        if (typeof ctx.inject === 'function') {
          ctx.inject(['uiConversation'], function (innerCtx) { registerSwitchNode(innerCtx) })
        } else {
          var uiConversation = ctx.get && ctx.get('uiConversation')
          if (uiConversation) registerSwitchNode(ctx)
        }
      } catch (error) { console.error('[model-failover] switch node registration failed', error) }
      try {
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            { name: 'settings.section', id: 'model-failover', order: 66, label: '模型故障转移' },
            SettingsSection,
          )
        })
      } catch (error) { console.error('[model-failover] settings section registration failed', error) }

      try {
        ctx.slots.inject('conversation.input.model', function () {
          return ctx.slots.register({
            name: 'conversation.input.model',
            priority: -1,
            inject: function (sessionId) {
              var directory = ctx.modelDirectories.directoryFor(sessionId)
              // 子代理会话也支持选模型：宿主的 sessionController.selectModel 对
              // origin === 'subagent' 的会话一律硬拒绝（session/agent-busy，
              // "owned by subagent routing"），因此这类会话改走本插件自己的
              // /session-model —— Host 调 agent.model.select() 写入本会话的模型选择。
              var subagent = ctx.sessions.subagentAddress(sessionId) !== undefined
              return {
                sessionId: sessionId,
                available: true,
                subagent: subagent,
                store: directory.store,
                load: function () {
                  if (subagent) { loadStatus(); return }
                  directory.load().catch(function () { })
                },
                select: function (selection) {
                  if (!subagent) return directory.select(selection)
                  var body = { sessionId: sessionId, provider: selection.provider, model: selection.model }
                  if (selection.reasoningEffort !== undefined) body.reasoningEffort = selection.reasoningEffort
                  return apiSend(API + '/session-model', 'POST', body).then(function () {
                    return loadStatus().then(function () { return undefined })
                  })
                },
              }
            },
          }, ModelSeat)
        })
      } catch (error) { console.error('[model-failover] model seat registration failed', error) }
    }

    return module.exports
  },
})
