/**
 * dsh-Go 原生界面（协议 v1）。
 *
 * dsh-Go 手机端跑的就是官方 DSH 引擎，插件本体与网页模式完全通用；这里额外
 * 把「可用账号数 / 距月末 / 各账号额度」做成手机上的**状态条**与**面板**，
 * 免去为了看一眼额度去切网页模式。
 *
 * 桥接不存在时（桌面 DSH、或远程主机没有 dsh-go bridge），`ctx.inject(['dshGo'])`
 * 的回调根本不会执行，插件行为与之前完全一致。
 */

/** 状态条文字上限（dsh-Go 的 strip 规范）。 */
const STRIP_MAX = 24;

/**
 * 把额度数字压成紧凑写法（1.2k / 3.4M）。
 * @param {number} n - 数值。
 * @returns {string} 紧凑文本。
 */
function fmtExact(n) {
  return String(Math.round(Number(n) || 0));
}


/**
 * 能真正接住请求的账号数。
 *
 * 只认显式 `true`：`/status` 的 `usable` 是 `canServe()` 的布尔结果，
 * 一旦快照形状变化（字段缺失）就不能默认算「可用」。
 * @param {object[]} accounts - `/status` 的 accounts。
 * @returns {number} 可用账号数。
 */
function usableOf(accounts) {
  return accounts.filter((row) => row.usable === true).length;
}

/**
 * 把状态条文字收在 dsh-Go 的 24 字上限内。
 *
 * 按**码点**（不是 UTF-16 码元）计数：宿主用 `[...s].length` 判定，用 `slice` 可能把
 * 代理对切半、产生 U+FFFD。
 * @param {string} text - 原文。
 * @returns {string} 原文或截断后带省略号的文本。
 */
export function clampStrip(text) {
  const value = String(text ?? '');
  const points = [...value];
  if (points.length <= STRIP_MAX) return value;
  return `${points.slice(0, STRIP_MAX - 1).join('')}…`;
}

/** 面板/状态条文案。 */
const WORDS = {
  zh: {
    usable: '可用',
    monthEnd: '距月末',
    day: '天',
    account: '账号',
    credit: '可用额度',
    coreHours: '核时',
    stateLabel: '状态',
    gateway: '网关',
    off: '未运行',
    notConfigured: '还没有配置账号',
    configHint: '账号在此查看；在 App 的「设置 → 插件 → CNB2API」里添加或修改',
    unavailable: '额度未知',
    avail: (usable, total) => `可用 ${usable}/${total}`,
    usedTotal: (used, total) => `${fmtExact(used)}/${fmtExact(total)} cr`,
    daysLeft: (days) => `距月末${days}天`,
    states: {
      ready: '就绪', starting: '启动中', stopped: '已停止', absent: '无工作区',
      unreachable: '地址不通', noCredit: '额度用尽', misconfigured: '配置问题', unknown: '未知',
    },
  },
  en: {
    usable: 'Usable',
    monthEnd: 'Month ends in',
    day: 'd',
    account: 'Account',
    credit: 'Available',
    coreHours: 'Core-hours',
    stateLabel: 'State',
    gateway: 'Gateway',
    off: 'not running',
    notConfigured: 'No account yet',
    configHint: 'Account settings: app → Settings → Plugins → CNB2API',
    unavailable: 'unknown',
    avail: (usable, total) => `${usable}/${total}`,
    usedTotal: (used, total) => `${fmtExact(used)}/${fmtExact(total)} cr`,
    daysLeft: (days) => `${days} d left`,
    states: {
      ready: 'Ready', starting: 'Starting', stopped: 'Stopped', absent: 'No workspace',
      unreachable: 'Unreachable', noCredit: 'Out of credit', misconfigured: 'Misconfigured', unknown: 'Unknown',
    },
  },
};

/**
 * 按 App 语言取文案。
 * @param {string} [locale] - App 传来的语言（如 `zh-CN`）。
 * @returns {object} 文案表。
 */
export function words(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? WORDS.en : WORDS.zh;
}

/**
 * 把额度账目压成一行文字。
 * @param {object|null} credit - `ledgerView` 的产物。
 * @param {string} fallback - 取不到时的文字。
 * @returns {string} 形如 `766 / 1166（65.7%）`。
 */
export function creditText(credit, fallback) {
  if (!credit || credit.unavailable) return fallback;
  const total = Number(credit.total);
  if (!Number.isFinite(total) || total <= 0) return fallback;
  // 口径：已用 / 总量 · 已用%。用 consumed（=已用+冻结，与进度条/余额一致），
  // 缺省再退回 total-remain；percent 就是已用占比，两者自洽。
  const usedRaw = Number(credit.consumed ?? credit.used);
  const used = Number.isFinite(usedRaw) ? usedRaw : Math.max(0, total - Number(credit.remain));
  const pct = Number(credit.percent);
  // 整数紧凑：用于窄屏面板表格，`310/1166 · 27%` 比小数版省一半宽度。
  return `${Math.round(used)}/${Math.round(total)}` + (Number.isFinite(pct) ? `·${Math.round(pct)}%` : '');
}

/**
 * 状态条文字（≤ 24 字）：可用数与距月末。
 * @param {object} status - `/status` 的对象。
 * @param {string} [locale] - 语言。
 * @returns {{text: string, icon: string}} 状态条数据。
 */
export function stripData(status, locale) {
  const w = words(locale);
  const accounts = status?.accounts || [];
  const days = status?.period && status.period.daysLeft != null ? status.period.daysLeft : null;
  const usable = usableOf(accounts);
  // 汇总额度：剩余 = Σremain，已用 = Σ(total − remain)。取不到额度的账号跳过。
  let remain = 0;
  let total = 0;
  let any = false;
  for (const account of accounts) {
    const c = account && account.credit;
    if (!c || c.unavailable) continue;
    const r = Number(c.remain);
    const t = Number(c.total);
    if (Number.isFinite(r) && Number.isFinite(t) && t > 0) { remain += r; total += t; any = true; }
  }
  const parts = [w.avail(usable, accounts.length)];
  if (any) parts.push(w.usedTotal(Math.max(0, total - remain), total));
  else if (days !== null) parts.push(w.daysLeft(days));
  let text = parts.join(' · ');
  // 有余量时，若还能塞下「距月末」就补上（24 字以内）。
  if (any && days !== null) {
    const withDay = `${text} · ${w.daysLeft(days)}`;
    if ([...withDay].length <= STRIP_MAX) text = withDay;
  }
  return { text: clampStrip(text), icon: 'chart' };
}

/**
 * 面板视图：结构里只放绑定，数字由 data 推送。
 * @param {string} [locale] - 语言。
 * @returns {object} 视图节点。
 */
export function panelView(locale) {
  const w = words(locale);
  return {
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: w.usable, value: { $: 'data.usableText' } },
          { type: 'metric', label: w.monthEnd, value: { $: 'data.monthEndText' } },
        ],
      },
      { type: 'text', text: w.gateway, tone: 'muted' },
      { type: 'text', text: { $: 'data.gatewayText' } },
      {
        type: 'table',
        columns: [w.account, w.credit, w.coreHours],
        rows: { $: 'data.rows' },
      },
      { type: 'text', text: w.configHint, tone: 'muted' },
    ],
  };
}

/**
 * 面板数据：账号行、汇总与网关地址。
 * @param {object} status - `/status` 的对象。
 * @param {string} [locale] - 语言。
 * @returns {object} 绑定数据。
 */
export function panelData(status, locale) {
  const w = words(locale);
  const accounts = status?.accounts || [];
  const usable = usableOf(accounts);
  const days = status?.period && status.period.daysLeft != null ? status.period.daysLeft : null;
  const gw = status?.gateway || {};
  // 手机窄屏表格放不下长账号名：截到 12 码点，保证「核时」列不被屏幕右缘截断。
  const shortLabel = (text) => {
    const chars = [...String(text || '')];
    return chars.length > 12 ? chars.slice(0, 11).join('') + '…' : (String(text || '') || w.account);
  };
  const rows = accounts.map((row) => [
    shortLabel(row.label || w.account),
    creditText(row.credit, w.unavailable),
    creditText(row.coreHours, w.unavailable),
  ]);
  if (rows.length === 0) rows.push([w.notConfigured, '', '', '']);
  return {
    usableText: `${usable} / ${accounts.length}`,
    monthEndText: days === null ? '—' : `${days} ${w.day}`,
    // 只有监听局域网（lanOnly）时才给局域网地址；仅本机监听时 lan 列表没有意义，
    // 显示 baseUrl（127.0.0.1）才是实情，避免让人以为能从手机连上。
    gatewayText: gw.listening
      ? (gw.lanOnly && Array.isArray(gw.lan) && gw.lan.length > 0 ? gw.lan[0] : (gw.baseUrl || w.off))
      : w.off,
    rows,
  };
}

/**
 * 挂上 dsh-Go 原生状态条与面板。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {() => Promise<object>} getStatus - 取状态快照（复用 `/status` 的构造）。
 * @returns {void}
 */

// ---------- 状态条打开的全功能控制台（view v2 面板） ----------

/** 控制台文案（与 WORDS 分开，避免拉伸原有词表）。 */
const CONSOLE_WORDS = {
  zh: {
    settings: '设置', add: '添加账号', refresh: '刷新', back: '返回', save: '保存', saved: '已保存',
    edit: '编辑账号', del: '删除账号', probe: '探测模型', probing: '正在探测模型…',
    models: '模型管理', defaultModel: '默认模型', modelCount: '可用模型', notSet: '未设置', cancel: '取消', token: '访问令牌', proxyKey: 'PROXY_KEY', branch: '分支', port: '端口',
    address: '地址', instance: '实例', uptime: '运行',
    transfer: '导入导出账号', transferTitle: '账号导入导出', transferHint: '导出的是含 token 的明文 JSON，请勿外传',
    importDone: (a, r) => `导入完成：新增 ${a}，覆盖 ${r}`,
    scopeLabel: '备份范围', scopeAll: '账号 + 设置', scopeAccounts: '只账号', scopeSettings: '只设置',
    pwdSet: '加密口令：已设置（导出会加密）', pwdUnset: '加密口令：未设（导出为明文 JSON）',
    davUpload: 'WebDAV 上传', davDownload: 'WebDAV 下载',
    previewTitle: '导入预览', pvScope: '范围', pvAt: '导出时间', pvAccounts: '账号', pvDelta: '新增 / 覆盖',
    confirmImport: '确认导入', importFile: '从文件导入', localSection: '本地备份', webdavSection: 'WebDAV', exportFile: '导出到文件',
    webdavSettings: '设置 WebDAV…', webdavTitle: 'WebDAV 设置',
    webdavUrl: 'WebDAV 地址', webdavUser: 'WebDAV 用户名', webdavPassword: 'WebDAV 密码',
    webdavOn: 'WebDAV：已设置地址', webdavOff: 'WebDAV：未设置（点下面「设置 WebDAV」）',
    state: '状态', lastChecked: '最近检查',
    settingsTitle: '设置（改完点保存）', accountTitle: '账号详情', modelsTitle: '模型管理', modelsHint: '点一行设为默认模型',
    editTitle: '编辑账号', delConfirm: (repo) => `删除账号 ${repo}？`,
    probeResult: (n, total) => `可用 ${n}/${total} 个模型`, probeNone: '还没有可用模型 · 点「探测模型」',
    savedHint: '已保存 ✓',
    addTokenTitle: '添加账号 · ① 粘贴访问令牌', next: '下一步', prev: '上一步',
    addOrgTitle: '添加账号 · ② 选择组织（点一行）', addRepoTitle: '添加账号 · ③ 选择仓库（点一行）',
    addDetailTitle: '添加账号 · ④ 可选项（可留空）', running: '运行中', addDone: '已添加账号',
    addTokenHint: 'CNB 头像 → 访问令牌，通常以 sk- 开头', tokenNeeded: '先填访问令牌',
    noOrgs: '这个令牌没有可选的组织', noRepos: '这个组织下没有仓库',
    savedPath: '已保存：', savedBackupFile: '已保存备份文件', importing: '导入中…', fileTooLarge: '文件太大（>8MB）',
    read: '已读取', uploaded: '已上传', downloaded: '已下载', refreshed: '已刷新', saving: '保存中…',
    loadingOrgs: '读取组织…', loadingRepos: '读取仓库…', adding: '添加中…', deleted: '已删除',
    setDefault: '已设为默认模型', set: '已设置', cancelled: '已取消', pickFailed: '选择失败',
    exportFilePending: '导出备份文件…', uploadPending: 'WebDAV 上传…', downloadPending: 'WebDAV 下载…', refreshPending: '刷新并探测模型…',
  },
  en: {
    settings: 'Settings', add: 'Add account', refresh: 'Refresh', back: 'Back', save: 'Save', saved: 'Saved',
    edit: 'Edit account', del: 'Delete account', probe: 'Probe models', probing: 'Probing models…',
    models: 'Models', defaultModel: 'Default model', modelCount: 'Available models', notSet: 'not set', cancel: 'Cancel', token: 'Access token', proxyKey: 'PROXY_KEY', branch: 'Branch', port: 'Port',
    address: 'Address', instance: 'Instance', uptime: 'Uptime',
    transfer: 'Import / export', transferTitle: 'Account import / export', transferHint: 'Exported JSON contains tokens — do not share',
    importDone: (a, r) => `Imported: added ${a}, replaced ${r}`,
    scopeLabel: 'Backup scope', scopeAll: 'Accounts + settings', scopeAccounts: 'Accounts only', scopeSettings: 'Settings only',
    pwdSet: 'Passphrase: set (exports are encrypted)', pwdUnset: 'Passphrase: not set (exports are plain JSON)',
    davUpload: 'WebDAV upload', davDownload: 'WebDAV download',
    previewTitle: 'Import preview', pvScope: 'Scope', pvAt: 'Exported at', pvAccounts: 'Accounts', pvDelta: 'add / replace',
    confirmImport: 'Confirm import', importFile: 'Import from file', localSection: 'Local backup', webdavSection: 'WebDAV', exportFile: 'Export to file',
    webdavSettings: 'WebDAV settings…', webdavTitle: 'WebDAV settings',
    webdavUrl: 'WebDAV URL', webdavUser: 'WebDAV user', webdavPassword: 'WebDAV password',
    webdavOn: 'WebDAV: address set', webdavOff: 'WebDAV: not set (tap “WebDAV settings”)',
    state: 'State', lastChecked: 'Last checked',
    settingsTitle: 'Settings (tap Save when done)', accountTitle: 'Account details', modelsTitle: 'Models', modelsHint: 'Tap one to set default',
    editTitle: 'Edit account', delConfirm: (repo) => `Delete account ${repo}?`,
    probeResult: (n, total) => `${n}/${total} models usable`, probeNone: 'No models yet · tap Probe models',
    savedHint: 'Saved ✓',
    addTokenTitle: 'Add account · ① paste access token', next: 'Next', prev: 'Back',
    addOrgTitle: 'Add account · ② pick an organisation', addRepoTitle: 'Add account · ③ pick a repository',
    addDetailTitle: 'Add account · ④ options (optional)', running: 'running', addDone: 'Account added',
    addTokenHint: 'CNB avatar → access token, usually starts with sk-', tokenNeeded: 'Enter the access token first',
    noOrgs: 'this token has no organisation', noRepos: 'no repository in this organisation',
    savedPath: 'Saved: ', savedBackupFile: 'Backup file saved', importing: 'Importing…', fileTooLarge: 'File too large (>8MB)',
    read: 'Read', uploaded: 'Uploaded', downloaded: 'Downloaded', refreshed: 'Refreshed', saving: 'Saving…',
    loadingOrgs: 'Loading organisations…', loadingRepos: 'Loading repositories…', adding: 'Adding…', deleted: 'Deleted',
    setDefault: 'Default model set', set: 'Set', cancelled: 'Cancelled', pickFailed: 'Selection failed',
    exportFilePending: 'Exporting backup file…', uploadPending: 'WebDAV upload…', downloadPending: 'WebDAV download…', refreshPending: 'Refreshing + probing…',
  },
};

/** @param {string} [locale] @returns {object} */
export function consoleWords(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? CONSOLE_WORDS.en : CONSOLE_WORDS.zh;
}

/** 设置页的所有字段（与 Config 对齐；顺序即显示顺序）。 */
export const SETTING_FIELDS = [
  { key: 'apiBase', kind: 'textField', zh: 'CNB API 地址', en: 'API base' },
  { key: 'branch', kind: 'textField', zh: '默认分支', en: 'Default branch' },
  { key: 'port', kind: 'number', zh: '默认网关端口', en: 'Default port' },
  { key: 'checkSeconds', kind: 'number', zh: '巡检间隔', en: 'Poll interval' },
  { key: 'autoStart', kind: 'toggle', zh: '自动启动', en: 'Auto-start' },
  { key: 'locale', kind: 'segmented', zh: '界面语言', en: 'Language',
    options: [['auto', '跟随界面', 'Follow UI'], ['zh', '中文', '中文'], ['en', 'English', 'English']] },
  { key: 'models', kind: 'textField', zh: '模型清单', en: 'Models' },
  { key: 'modelVision', kind: 'toggle', zh: '模型支持图片', en: 'Image input' },
  { key: 'modelReasoning', kind: 'toggle', zh: '模型支持思考强度', en: 'Reasoning effort' },
  { key: 'gatewayHost', kind: 'textField', zh: '监听地址', en: 'Listen address' },
  { key: 'gatewayPort', kind: 'number', zh: '监听端口', en: 'Listen port' },
  { key: 'gatewayKey', kind: 'textField', zh: '访问密钥', en: 'Access key' },
  { key: 'autoPublish', kind: 'toggle', zh: '自动接入', en: 'Auto-publish' },
  { key: 'lowCreditPercent', kind: 'number', zh: '余额警戒线', en: 'Low-credit line' },
  { key: 'creditFloorPercent', kind: 'number', zh: '余额保底线', en: 'Credit floor' },
  { key: 'routing', kind: 'segmented', zh: '账号选择策略', en: 'Account selection',
    options: [['credit', '额度优先', 'Credit first'], ['order', '按顺序', 'In order'], ['roundRobin', '轮流', 'Round-robin']] },
  { key: 'onRateLimit', kind: 'segmented', zh: '被限流时', en: 'On rate limit',
    options: [['switch', '换账号', 'Switch account'], ['stay', '保持原位', 'Stay put']] },
  { key: 'autoBackup', kind: 'toggle', zh: '自动备份', en: 'Auto backup' },
  { key: 'autoBackupEveryHours', kind: 'number', zh: '定时备份间隔', en: 'Backup every (h)' },
  { key: 'backupPassword', kind: 'textField', zh: '备份加密口令', en: 'Backup password' },
  { key: 'lowCreditMessage', kind: 'textField', zh: '余额不足提示', en: 'Low-credit message' },
];

function settingFieldView(f, w) {
  const label = w === CONSOLE_WORDS.en ? f.en : f.zh;
  const bind = `data.form.${f.key}`;
  if (f.kind === 'toggle') return { type: 'toggle', label, bind };
  if (f.kind === 'number') return { type: 'number', label, bind, min: 0, max: 1000000 };
  if (f.kind === 'segmented') {
    const lang = w === CONSOLE_WORDS.en ? 2 : 1;
    return { type: 'segmented', label, bind, options: f.options.map((o) => ({ label: o[lang], value: o[0] })) };
  }
  return { type: 'textField', label, bind, maxLength: 500 };
}

/**
 * 控制台视图。ui.page: home | settings | acct | edit | models | del | add
 * @param {object} ui - 页面状态。
 * @param {string} [locale] - 语言。
 * @returns {object} view v2 节点。
 */
export function consoleView(ui, locale, features) {
  const w = consoleWords(locale);
  const ww = words(locale);
  const page = ui?.page || 'home';
  const err = ui?.err ? [{ type: 'callout', text: String(ui.err), tone: 'bad' }] : [];
  const note = ui?.note ? [{ type: 'callout', text: String(ui.note), tone: 'good' }] : [];
  if (page === 'settings') {
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: w.settingsTitle, tone: 'muted' },
      ...err,
      { type: 'form', submit: 'con:save', submitLabel: w.save, children: SETTING_FIELDS.map((f) => settingFieldView(f, w)) },
      { type: 'actions', items: [{ label: w.transfer, action: 'con:transfer' }] },
      { type: 'actions', items: [{ label: w.back, action: 'con:home' }] },
    ] };
  }
  if (page === 'acct') {
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: `${w.accountTitle} · ${ui?.repo || ''}` },
      ...err, ...note,
      { type: 'keyValue', items: { $: 'data.acctKeyValues' } },
      { type: 'actions', items: [
        { label: w.probe, action: 'con:probe', style: 'primary' },
        { label: w.models, action: 'con:models' },
      ] },
      { type: 'actions', items: [{ label: w.edit, action: 'con:edit' }, { label: w.del, action: 'con:del' }] },
      { type: 'actions', items: [{ label: w.back, action: 'con:home' }] },
    ] };
  }
  if (page === 'edit') {
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: `${w.editTitle} · ${ui?.repo || ''}` },
      ...err,
      { type: 'form', submit: 'con:edit-save', submitLabel: w.save, children: [
        { type: 'textField', label: w.token, bind: 'data.form.token', maxLength: 500 },
        { type: 'textField', label: w.proxyKey, bind: 'data.form.proxyKey' },
        { type: 'textField', label: w.branch, bind: 'data.form.branch', onChange: 'con:add-field' },
        { type: 'number', label: w.port, bind: 'data.form.port', min: 0, max: 65535, onChange: 'con:add-field' },
      ] },
      { type: 'actions', items: [{ label: w.back, action: 'con:acct-back' }] },
    ] };
  }
  if (page === 'models') {
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: `${w.modelsTitle} · ${ui?.repo || ''}` },
      { type: 'text', text: w.modelsHint, tone: 'muted', style: { size: 'caption' } },
      ...err, ...note,
      { type: 'text', text: { $: 'data.modelHint' }, tone: 'muted' },
      { type: 'list', items: { $: 'data.modelItems' } },
      { type: 'actions', items: [{ label: w.probe, action: 'con:probe', style: 'primary' }, { label: w.back, action: 'con:acct-back' }] },
    ] };
  }
  if (page === 'del') {
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: w.delConfirm(ui?.repo || '') },
      { type: 'confirm', id: 'con:del-ok', confirmLabel: w.del, cancelLabel: w.cancel },
      { type: 'actions', items: [{ label: w.back, action: 'con:acct-back' }] },
    ] };
  }
  if (page === 'add') {
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: w.addTokenTitle },
      { type: 'text', text: w.addTokenHint, tone: 'muted' },
      ...err,
      { type: 'form', submit: 'con:add-token', submitLabel: w.next, children: [
        { type: 'textField', label: w.token, bind: 'data.form.token', maxLength: 500 },
      ] },
      { type: 'actions', items: [{ label: w.back, action: 'con:home' }] },
    ] };
  }
  if (page === 'add-org') {
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: w.addOrgTitle },
      ...err,
      { type: 'list', items: { $: 'data.orgItems' } },
      { type: 'actions', items: [{ label: w.prev, action: 'con:add-back-token' }, { label: w.back, action: 'con:home' }] },
    ] };
  }
  if (page === 'add-repo') {
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: w.addRepoTitle },
      ...err,
      { type: 'list', items: { $: 'data.repoItems' } },
      { type: 'actions', items: [{ label: w.prev, action: 'con:add-back-org' }, { label: w.back, action: 'con:home' }] },
    ] };
  }
  if (page === 'add-detail') {
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: `${w.addDetailTitle} · ${ui?.repo || ''}` },
      ...err,
      { type: 'form', submit: 'con:add-save', submitLabel: w.save, children: [
        { type: 'textField', label: w.proxyKey, bind: 'data.form.proxyKey', onChange: 'con:add-field' },
        { type: 'textField', label: w.branch, bind: 'data.form.branch' },
        { type: 'number', label: w.port, bind: 'data.form.port', min: 0, max: 65535 },
      ] },
      { type: 'text', text: { $: 'data.modelHint' }, tone: 'muted' },
      { type: 'list', items: { $: 'data.modelItems' } },
      { type: 'actions', items: [{ label: w.probe, action: 'con:add-probe', style: 'primary' }] },
      { type: 'actions', items: [{ label: w.prev, action: 'con:add-back-repo' }, { label: w.back, action: 'con:home' }] },
    ] };
  }
  if (page === 'transfer') {
    const hasFiles = Array.isArray(features) && features.includes('files');
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: w.transferTitle },
      { type: 'text', text: w.transferHint, tone: 'muted', style: { size: 'caption' } },
      { type: 'text', text: w.scopeLabel, tone: 'muted', style: { size: 'caption' } },
      { type: 'options', id: 'con:scope', selected: ui?.scope || 'all', options: [
        { label: w.scopeAll, value: 'all' },
        { label: w.scopeAccounts, value: 'accounts' },
        { label: w.scopeSettings, value: 'settings' },
      ] },
      { type: 'text', text: { $: 'data.pwdText' }, tone: 'muted', style: { size: 'caption' } },
      ...err, ...note,
      { type: 'stack', style: { card: 'surface', padding: 'S', gap: 'S' }, children: [
        { type: 'text', text: w.localSection, style: { weight: 'semibold' } },
        hasFiles
          ? { type: 'actions', items: [{ label: w.exportFile, action: 'con:export-file', style: 'primary' }, { label: w.importFile, action: 'con:pick-import' }] }
          : { type: 'actions', items: [{ label: w.exportFile, action: 'con:export-file', style: 'primary' }] },
      ] },
      { type: 'stack', style: { card: 'surface', padding: 'S', gap: 'S' }, children: [
        { type: 'text', text: w.webdavSection, style: { weight: 'semibold' } },
        { type: 'text', text: { $: 'data.webdavText' }, tone: 'muted', style: { size: 'caption' } },
        { type: 'actions', items: [{ label: w.webdavSettings, action: 'con:webdav-page' }] },
        { type: 'actions', items: [{ label: w.davUpload, action: 'con:webdav-up' }, { label: w.davDownload, action: 'con:webdav-down' }] },
      ] },
      { type: 'actions', items: [{ label: w.back, action: 'con:settings' }] },
    ] };
  }
  if (page === 'import-preview') {
    const pv = ui?.preview || {};
    const sc = pv.scope === 'accounts' ? w.scopeAccounts : pv.scope === 'settings' ? w.scopeSettings : w.scopeAll;
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: w.previewTitle },
      ...err, ...note,
      { type: 'text', text: `${w.pvScope}：${sc}　${w.pvAt}：${pv.exportedAt || ''}` },
      { type: 'text', text: `${w.pvAccounts}：${pv.accountCount || 0}　${w.pvDelta}：+${pv.added || 0} / ${pv.replaced || 0}` },
      { type: 'actions', items: [{ label: w.confirmImport, action: 'con:import-confirm', style: 'primary' }] },
      { type: 'actions', items: [{ label: w.back, action: 'con:transfer' }] },
    ] };
  }
  if (page === 'webdav') {
    return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
      { type: 'text', text: w.webdavTitle },
      { type: 'text', text: w.transferHint, tone: 'muted', style: { size: 'caption' } },
      ...err, ...note,
      { type: 'form', submit: 'con:save-webdav', submitLabel: w.save, children: [
        { type: 'textField', label: w.webdavUrl, bind: 'data.form.webdavUrl', maxLength: 500 },
        { type: 'textField', label: w.webdavUser, bind: 'data.form.webdavUser', maxLength: 200 },
        { type: 'textField', label: w.webdavPassword, bind: 'data.form.webdavPassword', maxLength: 200 },
      ] },
      { type: 'actions', items: [{ label: w.back, action: 'con:transfer' }] },
    ] };
  }
  // home
  return { v: 2, type: 'stack', style: { gap: 'S', padding: 'S' }, children: [
    { type: 'row', children: [
      { type: 'metric', label: ww.usable, value: { $: 'data.usableText' } },
      { type: 'metric', label: ww.monthEnd, value: { $: 'data.monthEndText' } },
    ] },
    { type: 'text', text: { $: 'data.gatewayShort' }, tone: 'muted', style: { size: 'caption' } },
    ...err, ...note,
    { type: 'list', items: { $: 'data.acctItems' } },
    { type: 'actions', items: [{ label: w.add, action: 'con:add', style: 'primary' }] },
    { type: 'actions', items: [{ label: w.settings, action: 'con:settings' }, { label: w.refresh, action: 'con:refresh' }] },
  ] };
}

/**
 * 控制台数据。
 * @param {object} ui - 页面状态。
 * @param {object} status - /status 快照。
 * @param {string} [locale] - 语言。
 * @param {object} [extra] - { settings }。
 * @returns {object}
 */
export function consoleData(ui, status, locale, extra = {}) {
  const w = consoleWords(locale);
  const ww = words(locale);
  const base = panelData(status, locale);
  const page = ui?.page || 'home';
  const accounts = status?.accounts || [];
  const row = accounts.find((a) => a.repo === ui?.repo) || null;
  const fmtTime = (ms) => {
    const n = Number(ms) || 0;
    if (!n) return '—';
    const d = new Date(n);
    return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  if (page === 'settings') {
    const st = extra.settings || {};
    const form = {};
    for (const f of SETTING_FIELDS) form[f.key] = st[f.key];
    return { form };
  }
  if (page === 'acct') {
    if (!row) return { acctKeyValues: [] };
    const parts = String(row.detail || '').split(' · ').map((x) => x.trim()).filter(Boolean);
    const rest = parts.filter((x) => !x.startsWith('实例') && !x.startsWith('运行'));
    const looksUrl = /cnb|\.run|\*/.test(rest[0] || '');
    const addr = rest.length > 1 ? rest[0] : (looksUrl ? rest[0] : '');
    const branch = rest.length > 1 ? rest[1] : (looksUrl ? '' : (rest[0] || ''));
    const inst = (parts.find((x) => x.startsWith('实例')) || '').replace(/^实例\s*/, '');
    const up = (parts.find((x) => x.startsWith('运行')) || '').replace(/^运行\s*/, '');
    const modelName = String(row.model || '').split(' · ')[0].trim();
    return {
      acctKeyValues: [
        [w.state, (ww.states && ww.states[row.state]) || String(row.state || '')],
        [w.address, addr.replace(/\.cnb\.run$/i, '')],
        [w.branch, branch],
        [w.instance, inst],
        [w.uptime, up],
        [ww.credit, creditText(row.credit, ww.unavailable)],
        [ww.coreHours, creditText(row.coreHours, ww.unavailable)],
        [w.defaultModel, modelName || w.notSet],
        [w.modelCount, `${(row.availableModels || []).length} / ${row.modelTotal || 0}`],
        [w.lastChecked, fmtTime(row.modelsCheckedAt)],
      ],
    };
  }
  if (page === 'import-preview' || page === 'del') return {};
  if (page === 'edit') {
    const d = ui?.editDraft || {};
    return { form: { token: d.token || '', proxyKey: d.proxyKey || '', branch: d.branch || '', port: d.port || 0 } };
  }
  if (page === 'models') {
    const list = Array.isArray(row?.availableModels) ? row.availableModels : [];
    return {
      modelHint: list.length ? '' : w.probeNone,
      modelItems: list.map((m) => ({
        title: m,
        subtitle: m === row?.model ? w.defaultModel : '',
        action: { id: 'con:setmodel', args: { model: m } },
      })),
    };
  }
  if (page === 'transfer') {
    const st = extra.settings || {};
    return { pwdText: String(st.backupPassword || '') ? w.pwdSet : w.pwdUnset,
      webdavText: String(st.webdavUrl || '') ? w.webdavOn : w.webdavOff };
  }
  if (page === 'webdav') {
    const st = extra.settings || {};
    return { form: { webdavUrl: st.webdavUrl || '', webdavUser: st.webdavUser || '', webdavPassword: st.webdavPassword || '' } };
  }
  if (page === 'add') return { form: { token: '' } };
  if (page === 'add-org') {
    const orgs = Array.isArray(ui?.orgs) ? ui.orgs : [];
    return { orgItems: orgs.map((name) => ({ title: name, action: { id: 'con:add-org', args: { org: name } } })) };
  }
  if (page === 'add-repo') {
    const repos = Array.isArray(ui?.repos) ? ui.repos : [];
    return { repoItems: repos.map((r) => ({ title: r.repo, subtitle: r.running ? w.running : '', action: { id: 'con:add-repo', args: { repo: r.repo } } })) };
  }
  if (page === 'add-detail') {
    const preview = Array.isArray(ui?.previewModels) ? ui.previewModels : [];
    return {
      form: { proxyKey: ui?.proxyKeyDraft || '', branch: ui?.branchDraft || '', port: ui?.portDraft || 0 },
      modelHint: preview.length ? `${w.defaultModel}: ${ui?.defaultModel || w.notSet}` : w.probeNone,
      modelItems: preview.map((m) => ({ title: m, subtitle: m === ui?.defaultModel ? w.defaultModel : '', action: { id: 'con:add-setmodel', args: { model: m } } })),
    };
  }
  const gw = String(base.gatewayText || '');
  return {
    usableText: base.usableText,
    monthEndText: base.monthEndText,
    gatewayText: base.gatewayText,
    gatewayShort: gw ? gw.replace(/^https?:\/\//, '').replace(/\/v1$/, '') : gw,
    acctItems: accounts.map((a) => {
      const up = (String(a.detail || '').split(' · ').filter((x) => x.includes('运行')).pop() || '');
      const cr = a.usable ? creditText(a.credit, ww.unavailable) : '';
      return {
        title: a.repo || a.label || ww.account,
        subtitle: [up, cr].filter(Boolean).join(' · '),
        trailing: ww.states?.[a.state] || a.state || '',
        action: { id: 'con:acct', args: { repo: a.repo } },
      };
    }),
  };
}

export function attachDshGo(ctx, getStatus, hooks = {}) {
  // 桥接不存在时这个回调永远不会执行（dsh-go 桌面/远程主机都没装 bridge）。
  // 仍要判两次：注入机制本身可能缺席（精简宿主 / 测试桩），服务本身也可能缺失。
  if (typeof ctx?.inject !== 'function') return;
  ctx.inject(['dshGo'], (ctx) => {
    let bridge;
    try {
      bridge = typeof ctx.get === 'function' ? ctx.get('dshGo') : ctx.dshGo;
    } catch {
      return;
    }
    if (!bridge || typeof bridge.strip !== 'function' || typeof bridge.panel !== 'function') return;
    // 桥接要求数据函数**同步**返回取消函数（返回 Promise 时它取不出取消函数，
    // 数据源就无法释放；且 await 会让首份数据晚于「等 1 秒」的窗口而空屏）。
    // 因此：同步 emit 首份（暂无快照时给占位），再后台刷新一次。
    const snapshot = async () => {
      try {
        const status = await getStatus();
        if (status?.gateway) status.gateway.key = '';
        return status;
      } catch {
        return null;
      }
    };
    // 同一份快照给状态条与面板共用，避免两次各打一轮
    let cached = null;
    let inflight = null;
    // 状态条与面板首挂会同时触发刷新：单飞，避免同一刻打两份 statusSnapshot。
    const refresh = () => {
      if (inflight) return inflight;
      inflight = snapshot()
        .then((status) => {
          if (status) cached = status;
          return cached;
        })
        .finally(() => { inflight = null; });
      return inflight;
    };

    bridge.strip('cnb2api-strip', (scope, emit, caps) => {
      let cancelled = false;
      const push = () => refresh().then((status) => {
        if (!cancelled && status) emit(stripData(status, caps?.locale));
      }).catch(() => {});
      emit(cached ? stripData(cached, caps?.locale) : { text: '—', icon: 'chart' });
      push();
      // dsh-Go 只在挂载时调一次数据函数、不主动重发；不自己定时重发就会一直停在首帧
      // （例如刚重启时巡检没过，显示 0/4 然后再也不更新）。每 15 秒重发一次。
      const timer = setInterval(push, 15000);
      if (typeof timer.unref === 'function') timer.unref();
      return () => { cancelled = true; clearInterval(timer); };
    });

    // 状态条打开的全功能控制台：页面状态在闭包里，动作改完 → bridge.refresh 让 App 重取。
    const con = { page: 'home', repo: '', err: '', note: '' };
    let conTimer = null;
    let noteTimer = null;
    let conEmit = null;
    let conCaps = null;
    const msg = () => consoleWords((conCaps && conCaps.locale) || (hooks.getLocale && hooks.getLocale()) || 'zh');
    const conGo = (patch) => {
      Object.assign(con, patch);
      // 成功提示（已保存/已添加…）只保留几秒，别一直留在页面上
      if (patch && patch.note) {
        if (noteTimer) clearTimeout(noteTimer);
        const cleared = patch.note;
        const t = setTimeout(() => {
          if (con.note !== cleared) return;
          con.note = '';
          if (conEmit && cached) { try { conEmit(consoleData(con, cached, conCaps?.locale, { settings: hooks.getSettings ? hooks.getSettings() : {} })); } catch { /* ignore */ } }
          try { bridge.refresh('cnb2api-status'); } catch { /* ignore */ }
        }, 4000);
        noteTimer = t;
        if (typeof t.unref === 'function') t.unref();
      }
      // 换页/改状态后，App 未必会重调 data：主动把新页数据 emit 一次
      if (conEmit && cached) {
        try { conEmit(consoleData(con, cached, conCaps?.locale, { settings: hooks.getSettings ? hooks.getSettings() : {} })); } catch { /* ignore */ }
      }
      try { bridge.refresh('cnb2api-status'); } catch { /* 老桥可能没有 refresh */ }
      // cached 是操作前的旧快照：拿一次新快照再 emit，操作结果立即反映到列表/详情
      refresh().then((st) => {
        if (st && conEmit) {
          try { conEmit(consoleData(con, st, conCaps?.locale, { settings: hooks.getSettings ? hooks.getSettings() : {} })); } catch { /* ignore */ }
        }
      }).catch(() => {});
      // 有些 App 版本 refresh 后不重取 data：稍后补一次小刷新（不阻塞）
      if (conTimer) clearTimeout(conTimer);
      conTimer = setTimeout(() => { try { bridge.refresh('cnb2api-status'); } catch { /* ignore */ } }, 250);
      if (typeof conTimer.unref === 'function') conTimer.unref();
    };
    const conValues = (event) => (event && event.value && event.value.values) || {};
    const conVal = (values, key) => values[`data.form.${key}`];
    const conFail = (error) => String((error && error.message) || error || '失败');

    bridge.panel('cnb2api-status', {
      view: (scope, caps) => consoleView(con, caps?.locale, caps?.features),
      data: (scope, emit, caps) => {
        conEmit = emit;
        conCaps = caps;
        let cancelled = false;
        const push = (st) => emit(consoleData(con, st, caps?.locale, { settings: hooks.getSettings ? hooks.getSettings() : {} }));
        if (cached) push(cached);
        refresh().then((status) => {
          if (!cancelled && status) push(status);
        }).catch(() => {});
        // 打开着的时候也要跟着巡检走（状态条有 15s 定时；面板之前只在打开时取一次 → 数字不动）
        const timer = setInterval(() => {
          refresh().then((status) => { if (!cancelled && status) push(status); }).catch(() => {});
        }, 15000);
        if (typeof timer.unref === 'function') timer.unref();
        return () => { cancelled = true; clearInterval(timer); };
      },
      actions: {
        'con:home': () => conGo({ page: 'home', err: '', note: '' }),
        'con:settings': () => conGo({ page: 'settings', err: '', note: '' }),
        'con:transfer': () => conGo({ page: 'transfer', err: '', note: '' }),
        'con:scope': (scope, event) => {
          const v = event && event.value;
          const val = v && typeof v === 'object' ? (v.value ?? v.selected ?? '') : v;
          conGo({ scope: String(val || 'all'), err: '', note: '' });
          return { refresh: 'cnb2api-status' };
        },
        'con:export-file': () => ({
          pending: { label: msg().exportFilePending, timeoutMs: 20000 },
          result: async () => {
            try {
              const text = hooks.exportBackup(con.scope || 'all');
              const r = await hooks.saveBackupFile(text);
              conGo({ note: `${msg().savedPath}${r.path}` });
              return { toast: msg().savedBackupFile };
            } catch (e) { return { toast: conFail(e) }; }
          },
        }),
        'con:import-confirm': () => {
          const pd = con.pendingImport || {};
          Promise.resolve().then(() => hooks.applyImport(pd.content || '', pd.password || ''))
            .then((r) => conGo({ page: 'home', note: msg().importDone(r.added, r.replaced), err: '' }))
            .catch((e) => conGo({ err: conFail(e) }));
          return { toast: msg().importing };
        },
        'con:pick-import': () => ({ type: 'pickFile', action: 'con:pick-import-done', maxFiles: 1 }),
        'con:pick-import-done': (scope, event) => {
          const v = (event && event.value) || {};
          if (v.status !== 'selected' || !Array.isArray(v.files) || !v.files.length) {
            return { toast: v.status === 'cancelled' ? msg().cancelled : msg().pickFailed };
          }
          try {
            if (Number(v.files[0].bytes) > 8 * 1024 * 1024) return { toast: msg().fileTooLarge };
            const bytes = ctx.dshGo.readPickedFile(v.files[0].handle);
            const content = Buffer.from(bytes).toString('utf8');
            const pw = String((hooks.getSettings && hooks.getSettings().backupPassword) || '');
            con.preview = hooks.previewImport(content, pw);
            con.pendingImport = { content, password: pw };
            conGo({ page: 'import-preview', err: '', note: '' });
            return { toast: `${msg().read} ${String(v.files[0].name || '')}` };
          } catch (e) { return { toast: conFail(e) }; }
        },
        'con:webdav-page': () => conGo({ page: 'webdav', err: '', note: '' }),
        'con:save-webdav': (scope, event) => {
          const v = conValues(event);
          const patch = {
            webdavUrl: String(conVal(v, 'webdavUrl') || '').trim(),
            webdavUser: String(conVal(v, 'webdavUser') || ''),
            webdavPassword: String(conVal(v, 'webdavPassword') || ''),
          };
          Promise.resolve().then(() => hooks.saveSettings(patch))
            .then(() => conGo({ page: 'webdav', note: msg().savedHint, err: '' }))
            .catch((e) => conGo({ err: conFail(e) }));
          return { toast: msg().saving };
        },
        'con:webdav-up': () => ({
          pending: { label: msg().uploadPending, timeoutMs: 60000 },
          result: async () => {
            try { await hooks.webdavUpload(hooks.exportBackup(con.scope || 'all')); return { toast: msg().uploaded }; }
            catch (e) { return { toast: conFail(e) }; }
          },
        }),
        'con:webdav-down': () => ({
          pending: { label: msg().downloadPending, timeoutMs: 60000 },
          result: async () => {
            try {
              const content = await hooks.webdavDownload();
              const pw = String((hooks.getSettings && hooks.getSettings().backupPassword) || '');
              con.preview = hooks.previewImport(content, pw);
              con.pendingImport = { content, password: pw };
              setTimeout(() => conGo({ page: 'import-preview', err: '', note: '' }), 200);
              return { toast: msg().downloaded };
            } catch (e) { return { toast: conFail(e) }; }
          },
        }),
        'con:refresh': () => ({
          pending: { label: msg().refreshPending, timeoutMs: 60000 },
          result: async () => {
            await Promise.all([refresh().catch(() => {}), (hooks.probeAll ? hooks.probeAll() : Promise.resolve([])).catch(() => [])]);
            setTimeout(() => conGo({ page: 'home', note: '' }), 200);
            return { toast: msg().refreshed };
          },
        }),
        'con:acct': (scope, event) => conGo({ page: 'acct', repo: String((event && event.value && event.value.repo) || ''), err: '', note: '' }),
        'con:acct-back': () => conGo({ page: 'acct', err: '', note: '' }),
        'con:add': () => conGo({ page: 'add', err: '', note: '', token: '', orgs: [], repos: [], org: '', repo: '', previewModels: [], defaultModel: '', proxyKeyDraft: '', branchDraft: '', portDraft: 0 }),
        'con:add-field': (scope, event) => {
          const v = (event && event.value) || {};
          if (v.bind === 'data.form.proxyKey') con.proxyKeyDraft = String(v.value || '');
          else if (v.bind === 'data.form.branch') con.branchDraft = String(v.value || '');
          else if (v.bind === 'data.form.port') con.portDraft = Number(v.value) || 0;
        },
        'con:add-probe': () => ({
          pending: { label: msg().probing, timeoutMs: 60000 },
          result: async () => {
            const r = await hooks.probeModelsPreview(con.token, con.repo, con.proxyKeyDraft || '');
            con.previewModels = r.usable || [];
            con.modelTotalPreview = r.total || 0;
            setTimeout(() => conGo({ page: 'add-detail' }), 200);
            return { toast: msg().probeResult((r.usable || []).length, r.total) };
          },
        }),
        'con:add-setmodel': (scope, event) => { con.defaultModel = String((event && event.value && event.value.model) || ''); conGo({ page: 'add-detail' }); },
        'con:add-token': (scope, event) => {
          const token = String(conVal(conValues(event), 'token') || '').trim();
          if (!token) { conGo({ err: msg().tokenNeeded }); return; }
          con.token = token;
          Promise.resolve().then(() => hooks.describeOrgs(token)).then((res) => {
            con.orgs = Array.isArray(res?.orgs) ? res.orgs : [];
            con.username = res?.username || '';
            if (!con.orgs.length) { conGo({ err: msg().noOrgs }); return; }
            conGo({ page: 'add-org', err: '', note: '' });
          }).catch((e) => conGo({ err: conFail(e) }));
          return { toast: msg().loadingOrgs };
        },
        'con:add-org': (scope, event) => {
          const org = String((event && event.value && event.value.org) || '');
          Promise.resolve().then(() => hooks.listRepos(con.token, org)).then((rows) => {
            con.org = org;
            con.repos = Array.isArray(rows) ? rows : [];
            if (!con.repos.length) { conGo({ err: msg().noRepos }); return; }
            conGo({ page: 'add-repo', err: '' });
          }).catch((e) => conGo({ err: conFail(e) }));
          return { toast: msg().loadingRepos };
        },
        'con:add-repo': (scope, event) => conGo({ page: 'add-detail', repo: String((event && event.value && event.value.repo) || ''), err: '' }),
        'con:add-back-token': () => conGo({ page: 'add', err: '' }),
        'con:add-back-org': () => conGo({ page: 'add-org', err: '' }),
        'con:add-back-repo': () => conGo({ page: 'add-repo', err: '' }),
        'con:add-save': (scope, event) => {
          const v = conValues(event);
          const account = { repo: con.repo, token: con.token, proxyKey: conVal(v, 'proxyKey'), branch: conVal(v, 'branch'), port: Number(conVal(v, 'port')) || 0, model: con.defaultModel || '' };
          Promise.resolve().then(() => hooks.addAccount(account)).then(() => conGo({ page: 'home', note: msg().addDone, err: '', token: '', orgs: [], repos: [], org: '', repo: '', previewModels: [], defaultModel: '', proxyKeyDraft: '', branchDraft: '', portDraft: 0 })).catch((e) => conGo({ err: conFail(e) }));
          return { toast: msg().adding };
        },
        'con:edit': () => {
          const acct = hooks.getAccount ? hooks.getAccount(con.repo) : null;
          con.editDraft = acct ? { token: acct.token || '', proxyKey: acct.proxyKey || '', branch: acct.branch || '', port: acct.port || 0 } : null;
          conGo({ page: 'edit', err: '', note: '' });
        },
        'con:edit-save': (scope, event) => {
          const v = conValues(event);
          const patch = { token: conVal(v, 'token'), proxyKey: conVal(v, 'proxyKey'), branch: conVal(v, 'branch'), port: Number(conVal(v, 'port')) || 0 };
          Promise.resolve().then(() => hooks.editAccount(con.repo, patch)).then(() => conGo({ page: 'acct', note: msg().saved, err: '' })).catch((e) => conGo({ err: conFail(e) }));
          return { toast: msg().saving };
        },
        'con:del': () => conGo({ page: 'del', err: '', note: '' }),
        'con:del-ok': (scope, event) => {
          if (!(event && event.value && event.value.confirmed)) { conGo({ page: 'acct' }); return; }
          Promise.resolve().then(() => hooks.removeAccount(con.repo)).then(() => conGo({ page: 'home', note: msg().deleted, err: '' })).catch((e) => conGo({ err: conFail(e) }));
        },
        'con:models': () => conGo({ page: 'models', err: '', note: '' }),
        'con:setmodel': (scope, event) => {
          const model = String((event && event.value && event.value.model) || '');
          Promise.resolve().then(() => hooks.setAccountDefaultModel(con.repo, model)).then(() => conGo({ page: 'models', note: msg().setDefault, err: '' })).catch((e) => conGo({ err: conFail(e) }));
          return { toast: msg().set };
        },
        'con:probe': () => ({
          pending: { label: msg().probing, timeoutMs: 60000 },
          result: async () => {
            const r = await hooks.probeAccountModels(con.repo);
            setTimeout(() => conGo({ page: 'acct', err: '', note: '' }), 200);
            return { toast: msg().probeResult(r.usable.length, r.total) };
          },
        }),
        'con:save': (scope, event) => {
          const v = conValues(event);
          const patch = {};
          for (const f of SETTING_FIELDS) {
            const raw = conVal(v, f.key);
            if (raw === undefined) continue;
            if (f.kind === 'number') patch[f.key] = Number(raw);
            else if (f.kind === 'toggle') patch[f.key] = !!raw;
            else patch[f.key] = String(raw);
          }
          Promise.resolve().then(() => hooks.saveSettings(patch)).then(() => conGo({ page: 'home', note: msg().saved, err: '' })).catch((e) => conGo({ err: conFail(e) }));
          return { toast: msg().saving };
        },
      },
    });
  });
}
