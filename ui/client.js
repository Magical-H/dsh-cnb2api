/**
 * dsh-cnb2api — browser half.
 *
 * Two registrations, all on the Plugins page rather than in the chat:
 *
 *   plugins.bundle.config    the configuration form, plus the workspace status panel
 *                            (the config slot sits above "included components")
 *   shell.overlay            the draggable floating ball (per-browser toggle)
 *
 * (On very old DSH without configForms, the status panel falls back to
 * plugins.detail.section so it still shows.)
 *
 * Nothing renders in the conversation area: workspace state is something you go
 * and look at, not a permanent row under every message.
 */

window.__ModuleLoader__.load({
  id: 'dsh-cnb2api',
  factory: (require) => {
    const React = require('react');
    const {
      createElement: h, Fragment, useState, useEffect, useRef,
    } = React;

    const PACKAGE = 'dsh-cnb2api';
    /** Host plugin entry id — the configuration namespace. */
    const ENTRY = 'cnb2api';
    /** How often the panel re-reads the snapshot while it is open. */
    const POLL_MS = 12000;
    /** 权限表格中展示的 scope 顺序。 */
    const SCOPE_ROWS = ['account-profile:r', 'account-engage:r', 'repo-cnb-trigger:r', 'repo-cnb-trigger:rw', 'repo-cnb-detail:r', 'group-resource:r'];

    // ---------------------------------------------------------------- text

    const ZH = {
      orb: {
        used: '已用',
        close: '收起',
        openDetails: '打开插件页',
        openInApp: '在 App 的「设置 → 插件」里打开本插件',
      },
      panel: {
        title: '工作区状态',
        empty: '尚未配置账号 · 在「设置 → 插件 → CNB2API」的详情页里填写 CNB 访问令牌与组织/仓库',
        loading: '读取中…',
        failed: '读不到状态',
        stale: '上次读数',
        staleAgo: '分钟前',
        diagColDetail: '明细',
        refresh: '刷新',
        start: '启动',
        starting: '启动中…',
        started: '已提交启动 · 网关通常 30–90 秒内就绪',
        startFailed: '启动失败',
        exhausted: '已用尽',
        frozen: '冻结',
        remaining: '可用',
        frozenHint: '预扣：已从额度中扣除，停止工作区后计入已用，不返还',
        credits: 'AI credits',
        coreHours: '核时',
        activeAccount: '当前',
        usable: '可用',
        unusable: '不可用',
        cooling: '冷却',
        onlyOne: '只有这一个账号能接住请求',
        lowCredit: '额度即将耗尽 · 请补额度',
        noneUsable: '没有账号能接住请求 · 补足额度或修好令牌',
        accountsUnit: '个账号',
        usableUnit: '个可用',
        briefMonthEnd: '距月末',
        briefDay: '天',
        periodReset: '重置',
        perDay: '日均',
        etaDays: '预计可用',
        daysUnit: '天',
        healthUsable: '可用',
        healthCooling: '冷却',
        healthExhausted: '额度用尽',
        healthLow: '额度偏低',
        healthBroken: '配置问题',
        healthProblemUnit: '个需关注',
        diagBtn: '自检',
        diagRunning: '自检中…',
        diagFailed: '自检失败',
        diagChecks: { token: '令牌', scopes: '权限', repo: '仓库', workspace: '工作区', credit: '额度', gateway: '网关' },
        diagColAccount: '账号',
        diagColResult: '结果',
        accountsDetail: '具体账号明细',
        gatewayBase: '基址',
        gatewayLan: '局域网',
        gatewayCopy: '复制',
        gatewayCopied: '已复制',
        gatewayRequests: '累计请求',
        gatewayPublishOn: '已接入「设置 → 模型」',
        gatewayPublishOff: '未自动接入 · 用上面的基址与密钥自己填',
        gatewayPublishFailed: '自动接入失败',
        gatewayDown: '网关没有在监听',
      },
      state: {
        ready: '就绪', noCredit: '额度用尽', unreachable: '地址不通', stopped: '已停止',
        absent: '无工作区', starting: '启动中', misconfigured: '配置有问题', unknown: '识别中',
      },
      badge: {
        ok: '可用', noCredit: '无额', offline: '掉线', stopped: '停止',
        absent: '未建', starting: '启动', error: '异常', checking: '识别', unknown: '未知',
      },
      form: {
        title: 'CNB 账号',
        modelDefault: '默认模型',
        modelNone: '未设置',
        modelProbe: '探测模型',
        modelProbeAll: '全量探测',
        modelProbing: '探测中…',
        modelHint: '探测模型会逐个验证（会消耗少量额度）；可用模型来自最近一次探测',
        modelFound: (n, total) => `可用 ${n}/${total} 个模型`,
        accounts: 'CNB 账号',
        orb: '显示悬浮球',
        orbHint: '在窗口角落显示一个可拖动的圆球，显示总额度使用比例',
        intervalHint: '最少 30 秒；越短越及时，也越费 CNB 接口',
        localeHint: '影响插件界面与 agent 工具输出的语言',
        empty: '还没有账号。点「添加账号」，先粘贴令牌并点「验证并登录」，再从列表里选组织与仓库，填好 PROXY_KEY，最后按「保存」。',
        add: '添加账号',
        intro: '每个账号是一个 CNB 用户加一个组织/仓库。先验证令牌，组织与仓库都从列表里选 —— 手填的组织名或仓库名不会报错，只会接到别的工作区去。',
        remove: '移除',
        cancelAdd: '取消',
        dragHint: '拖动排序',
        removeConfirm: '确认移除',
        removeNote: '保存后才会删掉',
        cancel: '取消',
        token: 'CNB 访问令牌',
        tokenHint: 'CNB 头像 → 访问令牌，通常不以 sk- 开头；粘贴后点「验证并登录」',
        signIn: '验证并登录',
        signingIn: '验证中…',
        signedIn: '令牌可用 · 下面从列表里选组织与仓库',
        recheck: '重新验证',
        tokenRejected: '这个令牌不能用',
        scopePermTitle: '权限',
        scopeColStatus: '状态',
        scopeColDesc: '说明',
        scopeLeadBefore: '生成 CNB 访问令牌时，请勾选以下权限（缺失会导致对应功能不可用）：',
        scopeLeadOk: '令牌权限验证结果：',
        scopeWarnLead: '令牌权限不完整，部分功能可能受影响：',
        scopeWarnFix: '在 CNB 头像 → 访问令牌 → 编辑 中勾选后重新验证',
        scopeBlocked: '有账号的令牌缺少必需权限，修正后才能保存',
        scopeVerifyFirst: '有账号的令牌尚未验证，请先点「验证并登录」',
        scopeStatus: { ok: '已具备', missing: '缺失', unchecked: '待仓库校验', unverified: '待验证', runtime: '启动时校验' },
        scopeName: {
          'account-profile:r': '账号资料',
          'account-engage:r': '列出工作区',
          'repo-cnb-trigger:r': '读取启动日志',
          'repo-cnb-trigger:rw': '启动工作区',
          'repo-cnb-detail:r': '工作区详情',
          'group-resource:r': '组织额度',
        },
        scopeDesc: {
          'account-profile:r': '登录时校验令牌、显示用户名；缺失会被误报为令牌无效',
          'account-engage:r': '列出工作区/仓库/组织；缺失则插件不可用',
          'repo-cnb-trigger:r': '读取启动日志取网关地址；与 rw 二选一，不自动启动选它',
          'repo-cnb-trigger:rw': '工作区停止后自动启动；与 r 二选一，需要自动启动选它（含读）',
          'repo-cnb-detail:r': '优先从工作区详情取地址（略快，可选）',
          'group-resource:r': '显示 AI credits 与核时（可选，缺失不显示额度）',
        },
        org: '组织',
        orgHint: '列出令牌能访问的组织',
        pickOrg: '选择组织…',
        personal: '个人空间',
        quotaUnknown: '额度未知',
        noOrgs: '这个令牌没有可访问的组织',
        repoHint: '列出该组织下的仓库；带「运行中」的说明已有工作区',
        pickRepo: '选择仓库…',
        noRepos: '该组织下没有仓库',
        reposNeedReverify: '点「重新验证」加载仓库列表',
        loadingRepos: '读取仓库中…',
        running: '运行中',

        repo: '组织/仓库',
        proxyKey: 'PROXY_KEY',
        proxyKeyHint: '该仓库 .cnb.yml 里 env 的 PROXY_KEY，通常以 sk- 开头',
        more: '更多',
        collapse: '收起',
        expand: '展开',
        collapseAll: '收起全部',
        expandAll: '展开全部',
        branch: '分支',
        branchHint: '留空用默认分支 main',
        port: '网关端口',
        portHint: '留空用默认端口 9001；0 表示自动分配',
        show: '显示',
        hide: '隐藏',
        keyCheck: '验证密钥',
        keyChecking: '验证中…',
        keyOk: '密钥可用',
        keyBad: '密钥不可用',
        save: '保存',
        saving: '保存中…',
        discard: '撤销',
        saved: '已保存',
        saveFailed: '保存失败',
        unsaved: '有未保存的修改',
        blockedHint: '有必填项未填或校验未通过，请检查标红处后再保存',
        loading: '读取配置中…',
        readonly: '这个 profile 不允许改写配置，只能在 cordis.patch.yml 里改。',
        needToken: '填写这个账号的 CNB 访问令牌',
        needProxyKey: '填写这个仓库的 PROXY_KEY',
        dupRepo: '同一个仓库只能有一个账号',
        intervalMin: '巡检间隔不能小于 30 秒',
        general: '全局',
        groupCheck: '巡检',
        groupGateway: '网关',
        groupRouting: '路由',
        routing: '账号选择策略',
        routingHint: '多账号时怎么挑一个：额度优先=剩余额度最多的先；按顺序=按上面的账号顺序；轮流=依次轮换',
        routingCredit: '额度优先',
        routingOrder: '按顺序',
        routingRoundRobin: '轮流',
        onRateLimit: '被限流时',
        onRateLimitHint: '上游返回 429 时：换账号重试，或保持原位把 429 交回调用方退避',
        onRateLimitSwitch: '换账号',
        onRateLimitStay: '保持原位',
        gatewayStatus: '当前运行状态',
        groupCredit: '余额与提示',
        groupOther: '其它',
        groupBackup: '账号导入导出',
        backupScope: '备份范围',
        backupScopeAccounts: '只账号',
        backupScopeSettings: '只设置',
        backupScopeAll: '账号 + 设置',
        backupPassword: '加密口令',
        backupPasswordHint: '留空导出明文 JSON（含令牌）；填了就加密，导入时要同一口令',
        backupLocal: '本地备份',
        backupExport: '导出到文件',
        backupImport: '从文件导入',
        backupWebdav: 'WebDAV',
        backupWebdavUrlHint: '目录或完整文件路径；只填目录会自动补 cnb2api-backup.json',
        backupWebdavUser: '用户名',
        backupWebdavPassword: '密码',
        backupUpload: '上传',
        backupDownload: '下载',
        backupAuto: '保存后自动上传',
        backupAutoHint: '每次保存配置成功后自动把备份推到 WebDAV；还原仍需手动点「下载」',
        backupAutoOk: '已自动上传',
        backupEvery: '定时备份间隔（小时）',
        backupEveryHint: 'Host 按此间隔自动把备份推到 WebDAV（0 关闭）；需在上方设置备份口令，否则跳过',
        backupLast: '上次自动备份：',
        backupSaveFileFailed: '保存文件失败',
        backupWorking: '处理中…',
        backupExported: '已导出备份',
        backupImported: '已导入',
        backupUploaded: '已上传到 WebDAV',
        backupDownloaded: '已从 WebDAV 导入',
        backupNoAccounts: '没有可备份的账号',
        backupMergeNote: '合并：同仓库覆盖、新仓库追加，现有账号保留',
        backupAdded: '新增',
        backupReplaced: '覆盖',
        backupScopeSettingsOnly: '只备份设置 · 不含账号',
        checkSeconds: '巡检间隔（秒）',
        gatewayHost: '监听地址',
        gatewayHostHint: '0.0.0.0 局域网内其它设备也能用；127.0.0.1 只有本机能用',
        hostLocal: '127.0.0.1 · 本机',
        hostLan: '0.0.0.0 · 局域网',
        gatewayPort: '监听端口',
        gatewayPortHint: '被占用会自动顺延，实际端口看插件页',
        gatewayKey: '访问密钥',
        gatewayKeyHint: '客户端用它调用网关。留空会自动生成一个',
        gatewayRegenerate: '重新生成',
        lowCreditPercent: '余额警戒线（%）',
        lowCreditPercentHint: '可用额度低于这个比例时在对话里提前提示；0 表示不提醒',
        lowCreditBad: '警戒线要在 0–100 之间（0 表示不提醒）',
        creditFloorPercent: '余额保底线（%）',
        creditFloorPercentHint: '可用低于此比例时停止使用该账号，防止任务中途超用；0 表示不设保底',
        floorBad: '保底线要在 0–100 之间（0 表示不设保底）',
        belowFloor: '已停用',
        lowCreditMessage: '不足时的提示文案',
        lowCreditMessageHint: '留空则用上面那句默认文案',
        lowCreditExample: '示例',
        varLegend: {
          account: '账号',
          percent: '已耗百分比',
          used: '已结算消耗',
          frozen: '预扣（冻结）',
          consumed: '已用+预扣',
          remain: '剩余可用',
          total: '总额（含赠送）',
          threshold: '警戒线',
          unit: '单位',
        },
        models: '模型清单',
        modelsHint: '逗号分隔；写进 DSH 供应商的可选模型，网关不校验，填错会由上游报错',
        modelsBad: '模型清单不能为空',
        autoPublish: '自动接入「设置 → 模型」',
        autoPublishHint: '打开后把固定基址和密钥写进官方供应商，不用手填；关闭则自己填',
        modelVision: '模型支持图片',
        modelVisionHint: '写入供应商时给模型勾选「支持图片」',
        modelReasoning: '模型支持思考强度',
        modelReasoningHint: '写入供应商时启用「思考强度」',
        portBad: '端口填 0（自动分配）或 1024–65535',
        autoStart: '工作区停止后自动启动',
        autoStartHint: '额度用尽时不会启动；额度恢复后自动接上',
        locale: '面板语言',
        localeAuto: '跟随界面',
        secrets: '令牌与 PROXY_KEY 存在本机 profile 的 cordis.patch.yml 里。多人共用这台机器时注意文件权限。',
      },
    };

    const EN = {
      orb: {
        used: 'used',
        close: 'Collapse',
        openDetails: 'Open plugin page',
        openInApp: 'Open this plugin in the app under Settings → Plugins',
      },
      panel: {
        title: 'Workspace status',
        empty: 'No account yet · add a CNB access token and an org/repo on the CNB2API page (Settings → Plugins)',
        loading: 'Loading…',
        failed: 'Status unavailable',
        stale: 'last reading',
        staleAgo: 'min ago',
        diagColDetail: 'Details',
        refresh: 'Refresh',
        start: 'Start',
        starting: 'Starting…',
        started: 'Start submitted · the gateway is usually ready within 30–90 seconds',
        startFailed: 'Start failed',
        credits: 'AI credits',
        exhausted: 'used up',
        frozen: 'frozen',
        remaining: 'left',
        frozenHint: 'Pre-charged: already deducted, booked as used when the workspace stops — not refunded',
        coreHours: 'Core-hours',
        activeAccount: 'Now',
        usable: 'Usable',
        unusable: 'Unusable',
        cooling: 'Cooling',
        onlyOne: 'Only this account can serve requests',
        lowCredit: 'Credit almost gone · top up',
        noneUsable: 'No account can serve requests · top up credit or fix the token',
        accountsUnit: 'accounts',
        usableUnit: 'usable',
        briefMonthEnd: 'month-end in',
        briefDay: 'd',
        periodReset: 'reset',
        perDay: 'avg',
        etaDays: 'eta',
        daysUnit: 'd',
        healthUsable: 'usable',
        healthCooling: 'cooling',
        healthExhausted: 'out of credit',
        healthLow: 'low credit',
        healthBroken: 'misconfigured',
        healthProblemUnit: 'need attention',
        diagBtn: 'Diagnose',
        diagRunning: 'Checking…',
        diagFailed: 'Diagnose failed',
        diagChecks: { token: 'token', scopes: 'scopes', repo: 'repo', workspace: 'workspace', credit: 'credit', gateway: 'gateway' },
        diagColAccount: 'Account',
        diagColResult: 'Result',
        accountsDetail: 'Account details',
        gatewayBase: 'Base URL',
        gatewayLan: 'LAN',
        gatewayCopy: 'Copy',
        gatewayCopied: 'Copied',
        gatewayRequests: 'Requests',
        gatewayPublishOn: 'Published to Settings → Models',
        gatewayPublishOff: 'Not published · fill the base URL and key yourself',
        gatewayPublishFailed: 'Publish failed',
        gatewayDown: 'The gateway is not listening',
      },
      state: {
        ready: 'Ready', noCredit: 'No credit', unreachable: 'Unreachable', stopped: 'Stopped',
        absent: 'No workspace', starting: 'Starting', misconfigured: 'Misconfigured', unknown: 'Checking',
      },
      badge: {
        ok: 'Ready', noCredit: 'No credit', offline: 'Offline', stopped: 'Stopped',
        absent: 'None', starting: 'Starting', error: 'Error', checking: 'Checking', unknown: 'Unknown',
      },
      form: {
        title: 'CNB accounts',
        modelDefault: 'Default model',
        modelNone: 'Not set',
        modelProbe: 'Probe models',
        modelProbeAll: 'Probe all',
        modelProbing: 'Probing…',
        modelHint: 'Probing verifies each model (uses a little credit); the list comes from the last probe',
        modelFound: (n, total) => `${n}/${total} models usable`,
        accounts: 'CNB accounts',
        orb: 'Show floating ball',
        orbHint: 'A draggable ring in the corner showing total quota usage',
        intervalHint: 'Minimum 30s; shorter is fresher but costs more requests',
        localeHint: 'Affects this plugin\u2019s UI and the language of agent tool output',
        intro: 'Each account is one CNB user plus one org/repo. Verify the token first, then pick both from lists — a mistyped organisation or repository does not fail, it silently attaches to a different workspace.',
        empty: 'No account yet. Choose Add account, paste the token and press Verify, pick an organisation and repository from the lists, fill in the PROXY_KEY, then Save.',
        add: 'Add account',
        remove: 'Remove',
        cancelAdd: 'Cancel',
        dragHint: 'Drag to reorder',
        removeConfirm: 'Confirm',
        removeNote: 'removed on save',
        cancel: 'Cancel',
        token: 'CNB access token',
        tokenHint: 'CNB avatar → Access tokens; normally not starting with sk-. Paste it, then Verify.',
        signIn: 'Verify and sign in',
        signingIn: 'Verifying…',
        signedIn: 'Token works · pick an organisation and repository below',
        recheck: 'Verify again',
        tokenRejected: 'This token cannot be used',
        scopePermTitle: 'Permission',
        scopeColStatus: 'Status',
        scopeColDesc: 'Description',
        scopeLeadBefore: 'When creating the CNB access token, enable these permissions (missing ones disable the related feature): ',
        scopeLeadOk: 'Token permission check: ',
        scopeWarnLead: 'Token permissions are incomplete; some features may be affected: ',
        scopeWarnFix: 'Enable them under CNB avatar → Access tokens → Edit, then verify again',
        scopeBlocked: 'An account token lacks a required permission; fix it before saving',
        scopeVerifyFirst: 'An account token is not verified yet; click 「Verify」 first',
        scopeStatus: { ok: 'Granted', missing: 'Missing', unchecked: 'Checked later', unverified: 'Unverified', runtime: 'Checked at start' },
        scopeName: {
          'account-profile:r': 'Account profile',
          'account-engage:r': 'List workspaces',
          'repo-cnb-trigger:r': 'Read startup logs',
          'repo-cnb-trigger:rw': 'Start workspace',
          'repo-cnb-detail:r': 'Workspace detail',
          'group-resource:r': 'Org quota',
        },
        scopeDesc: {
          'account-profile:r': 'Validate the token and show the username at login; missing it is reported as an invalid token',
          'account-engage:r': 'List workspaces/repos/orgs; without it the plugin cannot work',
          'repo-cnb-trigger:r': 'Read the startup log for the address; pick this OR rw (not auto-start)',
          'repo-cnb-trigger:rw': 'Auto-start a stopped workspace; pick this OR r (needed for auto-start)',
          'repo-cnb-detail:r': 'Prefer the detail endpoint for the address (slightly faster, optional)',
          'group-resource:r': 'Show AI credits and core-hours (optional)',
        },
        org: 'Organisation',
        orgHint: 'Organisations this token can reach',
        pickOrg: 'Choose an organisation…',
        personal: 'personal',
        quotaUnknown: 'credit unknown',
        noOrgs: 'This token reaches no organisation',
        repoHint: 'Repositories in that organisation; “running” means it already has a workspace',
        pickRepo: 'Choose a repository…',
        noRepos: 'No repository in that organisation',
        reposNeedReverify: 'Click “Re-verify” to load repositories',
        loadingRepos: 'Loading repositories…',
        running: 'running',

        repo: 'Org/repo',
        proxyKey: 'PROXY_KEY',
        proxyKeyHint: 'env PROXY_KEY of that repository\u2019s .cnb.yml; normally starts with sk-',
        more: 'More',
        collapse: 'Collapse',
        expand: 'Expand',
        collapseAll: 'Collapse all',
        expandAll: 'Expand all',
        branch: 'Branch',
        branchHint: 'Empty uses the default branch main',
        port: 'Gateway port',
        portHint: 'Empty uses 9001; 0 lets the OS pick',
        show: 'Show',
        hide: 'Hide',
        keyCheck: 'Test key',
        keyChecking: 'Testing…',
        keyOk: 'Key works',
        keyBad: 'Key rejected',
        save: 'Save',
        saving: 'Saving…',
        discard: 'Discard',
        saved: 'Saved',
        saveFailed: 'Save failed',
        unsaved: 'Unsaved changes',
        blockedHint: 'Fill required fields or fix the highlighted errors before saving',
        loading: 'Loading configuration…',
        readonly: 'This profile does not allow configuration writes; edit cordis.patch.yml instead.',
        needToken: 'Fill in this account\u2019s CNB access token',
        needProxyKey: 'Fill in this repository\u2019s PROXY_KEY',
        dupRepo: 'One account per repository',
        intervalMin: 'The check interval cannot be less than 30 seconds',
        general: 'General',
        groupCheck: 'Monitoring',
        groupGateway: 'Gateway',
        groupRouting: 'Routing',
        routing: 'Account selection',
        routingHint: 'How to pick among accounts: credit = most remaining first; order = list order; roundRobin = rotate',
        routingCredit: 'Credit first',
        routingOrder: 'In order',
        routingRoundRobin: 'Round-robin',
        onRateLimit: 'On rate limit',
        onRateLimitHint: 'On upstream 429: switch account, or stay and return 429 to the caller to back off',
        onRateLimitSwitch: 'Switch account',
        onRateLimitStay: 'Stay',
        gatewayStatus: 'Current status',
        groupCredit: 'Credit & alerts',
        groupOther: 'Other',
        groupBackup: 'Account import / export',
        backupScope: 'What to back up',
        backupScopeAccounts: 'Accounts only',
        backupScopeSettings: 'Settings only',
        backupScopeAll: 'Accounts + settings',
        backupPassword: 'Passphrase',
        backupPasswordHint: 'Leave empty to export plain JSON (contains tokens); set one to encrypt',
        backupLocal: 'Local backup',
        backupExport: 'Export to file',
        backupImport: 'Import from file',
        backupWebdav: 'WebDAV',
        backupWebdavUrlHint: 'A folder or a full file path; a folder gets cnb2api-backup.json appended',
        backupWebdavUser: 'Username',
        backupWebdavPassword: 'Password',
        backupUpload: 'Upload',
        backupDownload: 'Download',
        backupAuto: 'Upload after save',
        backupAutoHint: 'Push a fresh backup to WebDAV whenever settings are saved; restore stays manual',
        backupAutoOk: 'Auto-uploaded',
        backupEvery: 'Scheduled backup (hours)',
        backupEveryHint: 'Host pushes a backup to WebDAV every N hours (0 = off); needs the passphrase above, otherwise skipped',
        backupLast: 'Last auto backup: ',
        backupSaveFileFailed: 'Could not save the file',
        backupWorking: 'Working…',
        backupExported: 'Backup exported',
        backupImported: 'Imported',
        backupUploaded: 'Uploaded to WebDAV',
        backupDownloaded: 'Imported from WebDAV',
        backupNoAccounts: 'No accounts to back up',
        backupMergeNote: 'Merge: same repo overwritten, new repos appended, existing kept',
        backupAdded: 'added',
        backupReplaced: 'replaced',
        backupScopeSettingsOnly: 'Settings only · no accounts',
        checkSeconds: 'Check interval (seconds)',
        gatewayHost: 'Listen address',
        gatewayHostHint: '0.0.0.0 also serves other devices on the LAN; 127.0.0.1 is this machine only',
        hostLocal: '127.0.0.1 · local',
        hostLan: '0.0.0.0 · LAN',
        gatewayPort: 'Listen port',
        gatewayPortHint: 'Falls forward when taken; the plugin page shows the actual one',
        gatewayKey: 'Access key',
        gatewayKeyHint: 'Clients call the gateway with it. Leave empty to generate one',
        gatewayRegenerate: 'Regenerate',
        lowCreditPercent: 'Credit alert line (%)',
        lowCreditPercentHint: 'Warn before a conversation when available credit falls below this; 0 turns the warning off',
        lowCreditBad: 'The alert line must be between 0 and 100 (0 turns the warning off)',
        creditFloorPercent: 'Credit floor (%)',
        creditFloorPercentHint: 'Stop using this account below this share, so a task cannot overrun; 0 disables it',
        floorBad: 'The floor must be 0–100 (0 disables it)',
        belowFloor: 'Paused',
        lowCreditMessage: 'Warning text',
        lowCreditMessageHint: 'Leave empty to use the default sentence above',
        lowCreditExample: 'Example',
        varLegend: {
          account: 'account',
          percent: 'used share',
          used: 'settled usage',
          frozen: 'pre-charged hold',
          consumed: 'used + hold',
          remain: 'credit left',
          total: 'total (incl. bonus)',
          threshold: 'alert line',
          unit: 'unit',
        },
        models: 'Models',
        modelsHint: 'Comma-separated; published as the provider’s model list. Not validated here — a wrong id fails upstream',
        modelsBad: 'The model list cannot be empty',
        autoPublish: 'Publish to Settings → Models',
        autoPublishHint: 'Writes the fixed base URL and key into the official provider so you need not type them',
        modelVision: 'Models support images',
        modelVisionHint: 'Tick "image input" on the published models',
        modelReasoning: 'Models support reasoning',
        modelReasoningHint: 'Enable "reasoning effort" on the published models',
        portBad: 'Use 0 (auto) or 1024–65535',
        autoStart: 'Restart a stopped workspace automatically',
        autoStartHint: 'Skipped while credits are used up; resumes when they return',
        locale: 'Panel language',
        localeAuto: 'Follow the UI',
        secrets: 'Tokens and PROXY_KEYs live in this profile\u2019s cordis.patch.yml. Check file permissions when the machine is shared.',
      },
    };

    /** Pick the table for the page's language, read at render time. */
    // 语言：显式配置（zh/en）优先，auto/未知时跟随浏览器 lang。
    // 这样「插件设置里选中文/英文」是真的生效，而不是死开关。
    const table = (pref) => {
      const wanted = String(pref || '').toLowerCase();
      const lang = wanted === 'zh' || wanted === 'en'
        ? wanted
        : (String(document.documentElement.lang || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh');
      return lang === 'en' ? EN : ZH;
    };

    // ---------------------------------------------------------------- styles

    /**
     * Theme tokens only, so a renamed token degrades the look but never breaks
     * rendering. Sizes follow the host's settings pages: 28px controls,
     * 32px inputs, 12/13px type.
     */
    const CSS = `
.cnb2api { display: flex; flex-direction: column; gap: 10px; font-size: 14px; color: var(--dsw-alias-label-primary); }
.cnb2api * { box-sizing: border-box; }
.cnb2api-sec {
  display: flex; flex-direction: column; gap: 8px;
  padding-top: 10px; margin-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.cnb2api-head { display: flex; align-items: center; gap: 8px; }
.cnb2api-title { margin: 0; flex: 1; min-width: 0; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.cnb2api-hint { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-quaternary); }
.cnb2api-hint[data-bad="true"] { color: var(--dsw-alias-label-error); }
.cnb2api-hint[data-ok="true"] { color: var(--dsw-alias-state-success-primary); }
.cnb2api-note { margin: 0; font-size: 13px; line-height: 1.55; color: var(--dsw-alias-label-tertiary); }
.cnb2api-note[data-tone="error"] { color: var(--dsw-alias-label-error); }
.cnb2api-note[data-tone="ok"] { color: var(--dsw-alias-state-success-primary); }
.cnb2api-note[data-tone="warn"] { color: var(--dsw-alias-state-warn-label); }

.cnb2api-btn {
  display: inline-flex; align-items: center; justify-content: center;
  height: 28px; padding: 0 10px; border: none; border-radius: var(--dsw-radius-sm);
  font: inherit; font-size: 12px; line-height: 18px; cursor: pointer;
  color: var(--dsw-alias-label-primary); background: transparent;
}
.cnb2api-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.cnb2api-btn:disabled { cursor: not-allowed; opacity: 0.4; }
.cnb2api-btn[data-v="primary"] { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.cnb2api-btn[data-v="primary"]:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.cnb2api-btn[data-v="outline"] { box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3); }
.cnb2api-btn[data-v="danger"] { color: var(--dsw-alias-label-error); }
.cnb2api-btn[data-v="danger"]:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }
/* 图标按钮：只占图标大小，别在标题行里和文字按钮抢体量 */
.cnb2api-btn-icon { width: 24px; height: 24px; padding: 0; color: var(--dsw-alias-label-tertiary); }
.cnb2api-btn-icon:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
.cnb2api-icon { font-size: 14px; line-height: 1; }

.cnb2api-card[data-collapsed="true"] > :not(.cnb2api-cardhead) { display: none; }
.cnb2api-card[data-collapsed="true"] { gap: 0; }
.cnb2api-chevron { width: 18px; height: 18px; font-size: 10px; color: var(--dsw-alias-label-tertiary); }
.cnb2api-card {
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px 14px; border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1);
}
.cnb2api-cardhead { display: flex; align-items: center; gap: 6px; }
.cnb2api-cardname { flex: 1; min-width: 0; font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.cnb2api-field { display: flex; flex-direction: column; gap: 4px; }
.cnb2api-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.cnb2api-input {
  width: 100%; height: 32px; padding: 0 8px; font: inherit; font-size: 13px;
  border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); outline: none;
}
.cnb2api-input:focus { border-color: var(--dsw-alias-state-business-primary); }
select.cnb2api-input { appearance: none; padding-right: 26px; cursor: pointer;
  background-image: none; }
select.cnb2api-input:disabled { cursor: not-allowed; color: var(--dsw-alias-label-dimmed); }
.cnb2api-input::placeholder { color: var(--dsw-alias-label-dimmed); }
.cnb2api-input[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary); }
.cnb2api-secret { display: flex; align-items: center; gap: 6px; }
.cnb2api-secret .cnb2api-input { flex: 1; min-width: 0; }
.cnb2api-count {
  flex: none; min-width: 22px; padding: 0 7px; border-radius: 10px;
  font-size: 11px; line-height: 18px; text-align: center;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-tertiary);
}
.cnb2api-empty {
  padding: 14px; border-radius: var(--dsw-radius-md);
  border: 0.5px dashed var(--dsw-alias-border-l3);
  font-size: 12px; line-height: 1.7; color: var(--dsw-alias-label-tertiary);
}
.cnb2api-group-toggle {
  display: flex; align-items: center; gap: 6px;
  width: 100%; background: transparent; border: none; padding: 0; margin: 0;
  cursor: pointer; font: inherit; text-align: left; color: inherit;
}
.cnb2api-group-toggle:hover { color: var(--dsw-alias-label-primary); }
.cnb2api-group-toggle:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; border-radius: 3px; }
.cnb2api-group-chevron { font-size: 10px; width: 12px; color: var(--dsw-alias-label-tertiary); }
.cnb2api-group-body { display: flex; flex-direction: column; gap: 8px; }
.cnb2api-group[data-collapsed="true"] > .cnb2api-group-body { display: none; }
.cnb2api-subhead {
  font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-tertiary);
  padding: 10px 0 2px; letter-spacing: .02em;
}
.cnb2api-setting {
  display: flex; align-items: center; gap: 12px;
  padding: 6px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.cnb2api-setting:last-child { border-bottom: none; }
/* 模板类设置独占整行：标签在上，输入与变量在下，避免窄面板里左标签被挤到换行 */
.cnb2api-setting-block { display: flex; flex-direction: column; align-items: stretch; gap: 8px; }
.cnb2api-setting-main { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; }
.cnb2api-setting-label { font-size: 12px; color: var(--dsw-alias-label-primary); }
.cnb2api-keyrow { display: flex; align-items: center; gap: 6px; flex: none; }
.cnb2api-keyrow .cnb2api-input { width: 210px; }
.cnb2api-gwrow {
  display: flex; align-items: center; gap: 8px; padding: 6px 0; min-width: 0;
}
.cnb2api-gwlabel {
  flex: none; width: 64px; font-size: 12px; color: var(--dsw-alias-label-secondary);
}
.cnb2api-code {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); font-size: 12px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2); border-radius: var(--dsw-radius-s, 6px);
  padding: 4px 8px;
}
.cnb2api-input-num { width: auto; min-width: 84px; max-width: 120px; flex: none; }
.cnb2api-input-host { width: 172px; max-width: 62vw; flex: none; }
.cnb2api-input-wide { width: 300px; max-width: 46vw; flex: none; text-align: left; }
/* 纵向区块里的输入框铺满整行（低额度提示专用） */
.cnb2api-input-block { width: 100%; max-width: none; flex: none; text-align: left; }
/* 模板输入 + 变量图例 + 示例，纵向堆叠在控件一侧 */
.cnb2api-stack { display: flex; flex-direction: column; gap: 8px; align-items: stretch; width: 100%; }
.cnb2api-vars { display: flex; flex-wrap: wrap; gap: 6px 14px; justify-content: flex-start; }
.cnb2api-var { display: inline-flex; align-items: baseline; gap: 4px; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.cnb2api-var code {
  font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2); border-radius: 3px; padding: 1px 4px;
}
.cnb2api-var-desc { color: var(--dsw-alias-label-quaternary); }
.cnb2api-example {
  display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; justify-content: flex-start;
  font-size: 11px; color: var(--dsw-alias-label-secondary); text-align: left;
}
.cnb2api-gwstatus { margin: 2px 0 12px; }
.cnb2api-spark { display: flex; align-items: center; gap: 8px; margin-top: 6px; color: var(--dsw-alias-label-tertiary); }
.cnb2api-spark svg { width: 120px; height: 24px; flex: none; }
.cnb2api-spark-note { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.cnb2api-health { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 2px 0 8px; font-size: 12px; }
.cnb2api-health-main { font-weight: 600; }
.cnb2api-health-main[data-tone="warn"] { color: var(--dsw-alias-label-error); }
.cnb2api-health-chip { padding: 0 6px; border-radius: 8px; background: var(--dsw-alias-bg-elevated, rgba(127,127,127,0.12)); color: var(--dsw-alias-label-secondary); }
.cnb2api-diag-table { width: 100%; border-collapse: collapse; margin: 4px 0 10px; font-size: 12px; }
.cnb2api-diag-table th, .cnb2api-diag-table td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.18)); }
.cnb2api-diag-table th { font-weight: 600; color: var(--dsw-alias-label-tertiary); }
.cnb2api-diag-row { cursor: pointer; }
.cnb2api-diag-row:hover { background: var(--dsw-alias-bg-elevated, rgba(127,127,127,0.08)); }
.cnb2api-diag-row[data-tone="err"] .cnb2api-diag-name { color: var(--dsw-alias-label-error); }
.cnb2api-diag-toggle { width: 20px; color: var(--dsw-alias-label-tertiary); }
.cnb2api-diag-sub { width: 100%; border-collapse: collapse; font-size: 12px; }
.cnb2api-diag-sub td { padding: 2px 8px; border: none; }
.cnb2api-diag-chk-name { width: 64px; color: var(--dsw-alias-label-secondary); }
.cnb2api-diag-chk-state[data-tone="ok"] { color: var(--dsw-alias-state-success-primary); }
.cnb2api-diag-chk-state[data-tone="err"] { color: var(--dsw-alias-label-error); }
.cnb2api-diag-chk-state[data-tone="warn"] { color: var(--dsw-alias-label-tertiary); }
.cnb2api-diag-chk-detail { color: var(--dsw-alias-label-tertiary); }
.cnb2api-accounts { display: flex; flex-direction: column; }
.cnb2api-orb-open-hint { margin: 4px 0 0; text-align: center; }
.cnb2api-visually-hidden { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
.cnb2api-diag-detail > td { background: var(--dsw-alias-bg-elevated, rgba(127,127,127,0.06)); }
.cnb2api-toggle-row { display: inline-flex; align-items: center; gap: 8px; }
.cnb2api-card[data-drop-over="true"] { outline: 1px dashed var(--dsw-alias-state-info-primary); outline-offset: 2px; }
.cnb2api-drag-handle { cursor: move; color: var(--dsw-alias-label-quaternary); margin-right: 2px; user-select: none; font-size: 13px; }
.cnb2api-accounts-toggle { white-space: nowrap; flex: none; align-self: flex-start; width: auto; margin: 6px 0; }
.cnb2api-orb-summary { font-size: 12px; color: var(--dsw-alias-label-secondary); margin: 0 0 2px; }
/* 窄屏（手机网页版 / dsh-Go 网页模式）：标签与输入改纵向堆叠，避免固定宽度输入把行撑破。 */
@media (max-width: 560px) {
  .cnb2api-setting { flex-direction: column; align-items: stretch; gap: 6px; }
  .cnb2api-setting > .cnb2api-setting-main { width: 100%; }
  .cnb2api-input-wide, .cnb2api-input-host, .cnb2api-input-num,
  .cnb2api-keyrow .cnb2api-input, .cnb2api-input-block { width: 100%; max-width: none; }
  .cnb2api-keyrow { width: 100%; }
  .cnb2api-gwrow { flex-wrap: wrap; }
  .cnb2api-gwlabel { width: auto; }
  .cnb2api-head { flex-wrap: wrap; row-gap: 6px; }
  .cnb2api-scope-row { grid-template-columns: minmax(0, 1fr) auto; }
  .cnb2api-scope-desc { grid-column: 1 / -1; }
}

.cnb2api-scopes {
  margin: 8px 0; border: 1px solid var(--dsw-alias-border-l3); border-radius: 6px; overflow: hidden;
}
.cnb2api-scope-row {
  display: grid; grid-template-columns: minmax(0, 1.15fr) auto minmax(0, 1.7fr);
  gap: 8px; align-items: center; padding: 6px 10px; font-size: 12px;
}
.cnb2api-scope-row + .cnb2api-scope-row { border-top: 1px solid var(--dsw-alias-border-l3); }
.cnb2api-scope-head { font-size: 11px; color: var(--dsw-alias-label-quaternary); background: var(--dsw-alias-bg-layer-2); }
.cnb2api-scope-name { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 4px; color: var(--dsw-alias-label-primary); }
.cnb2api-scope-name code {
  font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); font-size: 11px; color: var(--dsw-alias-label-tertiary);
}
.cnb2api-scope-status { white-space: nowrap; font-size: 11px; }
.cnb2api-scope-status[data-status="ok"] { color: var(--dsw-alias-state-success-primary); }
.cnb2api-scope-status[data-status="missing"] { color: var(--dsw-alias-label-error); }
.cnb2api-scope-status[data-status="unchecked"] { color: var(--dsw-alias-label-quaternary); }
.cnb2api-scope-status[data-status="unverified"] { color: var(--dsw-alias-label-tertiary); }
.cnb2api-scope-status[data-status="runtime"] { color: var(--dsw-alias-label-quaternary); }
.cnb2api-scope-desc { color: var(--dsw-alias-label-secondary); }

.cnb2api-switch {
  flex: none; appearance: none; width: 34px; height: 20px; border-radius: 10px;
  background: var(--dsw-alias-border-l3); position: relative; cursor: pointer;
  transition: background .15s ease; margin: 0;
}
.cnb2api-switch::after {
  content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px;
  border-radius: 50%; background: var(--dsw-alias-bg-layer-1);
  transition: transform .15s ease;
}
.cnb2api-switch:checked { background: var(--dsw-alias-state-business-primary); }
.cnb2api-switch:checked::after { transform: translateX(14px); }
.cnb2api-switch:disabled { opacity: .4; cursor: not-allowed; }
.cnb2api-foot {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  padding: 8px 0; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.cnb2api-orb-wrap { position: absolute; pointer-events: auto; z-index: 1; }
.cnb2api-orb {
  position: relative; display: flex; align-items: center; justify-content: center;
  box-sizing: border-box;
  width: 44px; height: 44px; padding: 0; margin: 0;
  /* 正圆：没有边框，靠环本身与阴影成形。带 border 会同时吃掉内容宽度，
     在小尺寸下看得出方角。 */
  border: none; border-radius: 50%;
  -webkit-appearance: none; appearance: none;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  box-shadow: var(--dsw-shadow-lv2);
  cursor: grab; overflow: visible;
  touch-action: none; user-select: none;
}
.cnb2api-orb:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.cnb2api-orb:active { cursor: grabbing; }
.cnb2api-orb:hover { color: var(--dsw-alias-label-primary); }
.cnb2api-orb-dot {
  position: absolute; top: 3px; right: 3px; width: 8px; height: 8px; border-radius: 50%;
  box-shadow: 0 0 0 1.5px var(--dsw-alias-bg-layer-1);
  background: var(--dsw-alias-label-quaternary);
}
.cnb2api-ring {
  position: absolute; inset: 0; width: 44px; height: 44px; pointer-events: none;
  /* SVG 有自己的 viewBox 与物理尺寸，1:1 绘制不缩放，避免小尺寸下拉伸导致的锯齿/变形。
     shape-rendering 留默认（auto）：浏览器对 stroke 做原生抗锯齿，最稳。 */
}
.cnb2api-ring-track { stroke: var(--dsw-alias-border-l2); }
.cnb2api-ring-fill { stroke: var(--dsw-alias-state-business-primary); transition: stroke-dasharray .3s ease; }
.cnb2api-ring[data-tone="ok"] .cnb2api-ring-fill { stroke: var(--dsw-alias-state-success-primary); }
.cnb2api-ring[data-tone="warn"] .cnb2api-ring-fill { stroke: var(--dsw-alias-state-warn-primary); }
.cnb2api-ring[data-tone="error"] .cnb2api-ring-fill { stroke: var(--dsw-alias-state-error-primary); }
.cnb2api-orb-text {
  position: relative; font-size: 11px; font-weight: 600;
  font-variant-numeric: tabular-nums; color: inherit; pointer-events: none;
}
.cnb2api-orb[data-tone="ok"] { color: var(--dsw-alias-state-success-primary); }
.cnb2api-orb[data-tone="ok"] .cnb2api-orb-dot { background: var(--dsw-alias-state-success-primary); }
.cnb2api-orb[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary); }
.cnb2api-orb[data-tone="warn"] .cnb2api-orb-dot { background: var(--dsw-alias-state-warn-primary); }
.cnb2api-orb[data-tone="error"] { color: var(--dsw-alias-label-error); }
.cnb2api-orb[data-tone="error"] .cnb2api-orb-dot { background: var(--dsw-alias-state-error-primary); }
.cnb2api-orb-card {
  position: absolute; right: 0; bottom: 52px;
  display: flex; flex-direction: column; gap: 8px;
  width: 320px; max-height: 60vh;
  /* 不再整卡滚动：头（标题+刷新+关闭）和尾（打开插件页）固定在两端，
     只有中间的账号列表滚动。否则滚到底就看不到关闭按钮了。 */
  overflow: hidden;
  padding: 12px 14px; border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-shadow-lv3);
  font-size: 12px; color: var(--dsw-alias-label-primary);
  /* 亮色下浅色小字在子像素渲染会发虚：强制灰度抗锯齿，文字更利落 */
  -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;
  text-rendering: geometricPrecision;
}
.cnb2api-orb-card > .cnb2api-head { flex: none; }
/* 亮色下发虚的根源是最浅一档的 11px quaternary 小字：
   在悬浮球卡片内统一提一档对比度与字号，暗色也仍然协调。 */
.cnb2api-orb-card .cnb2api-meter-foot { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.cnb2api-orb-card .cnb2api-detail { color: var(--dsw-alias-label-secondary); }
.cnb2api-orb-card .cnb2api-row[data-usable="false"] .cnb2api-detail { color: var(--dsw-alias-label-secondary); }
.cnb2api-orb-card .cnb2api-meter-label,
.cnb2api-orb-card .cnb2api-meter-pct { color: var(--dsw-alias-label-secondary); }
/* 底部按钮撑满宽度并与卡片内边距对齐，成为一条清楚的「出口」 */
.cnb2api-orb-open {
  flex: none; width: 100%; height: 30px; margin-top: 2px;
  color: var(--dsw-alias-label-secondary);
}
/* 账号列表是唯一的滚动区。min-height: 0 是 flex 子项能滚动的必要条件。 */
.cnb2api-orb-list {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column;
  margin: 0 -6px; padding: 0 6px;
}
.cnb2api-row {
  display: flex; flex-direction: column; gap: 3px;
  padding: 8px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.cnb2api-row:last-child { border-bottom: none; }
.cnb2api-rowhead { display: flex; align-items: center; gap: 8px; }
.cnb2api-name { flex: 1; min-width: 0; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cnb2api-detail { font-size: 12px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cnb2api-row[data-active="true"] .cnb2api-detail { color: var(--dsw-alias-label-secondary); }
.cnb2api-meter { display: flex; flex-direction: column; gap: 3px; margin-top: 2px; }
.cnb2api-meter-head { display: flex; align-items: baseline; gap: 8px; font-size: 12px; }
.cnb2api-meter-label { color: var(--dsw-alias-label-secondary); }
.cnb2api-meter-value { flex: 1; min-width: 0; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.cnb2api-meter-pct { color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
/*
 * 用尽时整行文字降到次级色，而不是只把「已用尽」标红 ——
 * 半红半黑看着像渲染了一半，而且「额度用完」是常态不是故障，
 * 红色留给真正的错误（令牌失效、配置错误）。
 */
.cnb2api-meter[data-dead="true"] .cnb2api-meter-value,
.cnb2api-meter[data-dead="true"] .cnb2api-meter-pct,
.cnb2api-meter[data-dead="true"] .cnb2api-meter-label { color: var(--dsw-alias-label-tertiary); }
.cnb2api-meter-dead { color: var(--dsw-alias-label-tertiary); }
.cnb2api-meter-none { flex: 1; color: var(--dsw-alias-label-quaternary); }
.cnb2api-meter-foot { display: flex; gap: 10px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-alias-label-quaternary); }
.cnb2api-bar { height: 4px; border-radius: 2px; background: var(--dsw-alias-border-l2); overflow: hidden; }
.cnb2api-bar-fill { display: block; height: 100%; border-radius: 2px; background: var(--dsw-alias-state-business-primary); }
/* 剩余不足 10%：用警示色提醒，但仍然不是红色 —— 红留给真正的故障 */
/*
 * 进度条只有两种状态：正常（蓝）、用尽（灰空槽）。
 * 不再按「已用 > 90%」变橙 —— 那会把「快满了」这个常态渲染成告警，
 * 而真正需要提醒的是「剩余不足 10%」，那句话单独用文字说。
 */
.cnb2api-bar[data-dead="true"] .cnb2api-bar-fill { background: var(--dsw-alias-border-l3); }
/*
 * 用尽的账号：**只降文字色**，不要整体变淡。
 *
 * 整体变淡会连进度条、边框、按钮一起失去分量，整块看起来像被禁用
 * （点了会没反应那种），而这里的「启动」按钮恰恰是能点的。改成分层的文字色：
 * 名字降到 secondary（仍然读得清），说明文字降到 tertiary。
 * 不做 hover 提亮 —— 颜色本身就是稳定的层级，不该跟着鼠标跳。
 */
.cnb2api-row[data-usable="false"] .cnb2api-name { color: var(--dsw-alias-label-secondary); }
.cnb2api-row[data-usable="false"] .cnb2api-detail { color: var(--dsw-alias-label-quaternary); }

.cnb2api-row[data-active="true"] .cnb2api-name {
  color: var(--dsw-alias-label-primary); font-weight: 600;
}
/*
 * 圆点只表达「能不能用」，尺寸在所有行里保持一致。
 * 不给「当前」那行加光晕 —— 8px 的圆点套 3px 外环会让它视觉上大 75%，
 * 一眼看去像两种不同规格的东西；而「当前」已经有徽标 + 加粗名字在说。
 */
.cnb2api-badge {
  display: inline-flex; align-items: center; justify-content: center;
  flex: none; box-sizing: border-box; height: 22px; padding: 0 6px;
  border-radius: 4px; font-size: 10px; line-height: 1; text-align: center; white-space: nowrap;
  border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-tertiary);
}
/* 行内的「启动」按钮跟着徽标一起收到 22px：两者并排，差 10px 会很显眼 */
.cnb2api-rowhead .cnb2api-btn { height: 22px; padding: 0 8px; font-size: 12px; line-height: 1; }
.cnb2api-badge[data-tone="ok"] { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }
/* 「无额」是常态不是异常：用中性色。橙色留给真的需要注意的那一条。 */
.cnb2api-badge[data-tone="muted"] { border-color: var(--dsw-alias-border-l3); color: var(--dsw-alias-label-tertiary); }
/* 「当前在用」用业务色：它说的是一件正在发生的事，不是状态标签 */
.cnb2api-badge[data-tone="active"] {
  border-color: var(--dsw-alias-state-success-primary);
  color: var(--dsw-alias-state-success-primary);
}
/* 可用性圆点：一眼看出哪些账号真能接住请求 */
.cnb2api-dot {
  flex: none; width: 8px; height: 8px; border-radius: 50%;
  background: var(--dsw-alias-state-success-primary);
}
.cnb2api-dot[data-usable="false"] { background: var(--dsw-alias-border-l3); }
/*
 * 当前在用的账号：靠「当前」徽标 + 加粗账号名表达。
 * 不铺整行底色（深色主题下 bg-layer-2 与卡片底几乎同色，像一块没对齐的污渍），
 * 也不放大圆点（同一列元素尺寸应一致）。
 */
.cnb2api-badge[data-tone="warn"] { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-label); }
.cnb2api-badge[data-tone="error"] { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-error); }
`;

    /** Inject the stylesheet once per page and remove it on teardown. */
    function useStyles(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style');
        style.setAttribute('data-plugin', PACKAGE);
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => style.remove();
      }, 'cnb2api styles');
    }

    // ---------------------------------------------------------------- panel

    /**
     * 共享的状态快照源。
     *
     * 状态面板与悬浮球都要读这份快照。以前是各自 12s 拉一次、且**每次都带**
     * `?probe=1` 强制推进一轮完整巡检 —— 用户设的 checkSeconds（默认 120s，
     * 最小 30s）被实际压到 12s，账号多时持续打 CNB 接口。现在：
     *   · 全局只有一个轮询器，订阅者共享同一次读取（两个组件不再各拉一份）；
     *   · 周期轮询只读缓存快照（不带 probe），巡检节奏交回 checkSeconds；
     *   · 只有「首次挂载 / 手动刷新 / 点启动」才带 probe，推进一次即时刷新。
     */
    function createSnapshotSource() {
      const subscribers = new Set();
      let view = { phase: 'loading', data: null, error: null };
      let timer = null;
      let inFlight = null;
      // 上一次成功读到的时刻：stale 时用它告诉用户这份数据有多旧
      let readAt = 0;

      const emit = () => {
        for (const fn of subscribers) { try { fn(view); } catch { /* 单个订阅者出错不影响其它 */ } }
      };

      const read = (probe = false) => {
        if (inFlight) return inFlight;
        inFlight = (async () => {
          try {
            const response = await fetch(`/cnb2api/status${probe ? '?probe=1' : ''}`, {
              headers: { accept: 'application/json' },
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            view = { phase: 'ready', data: await response.json(), error: null, at: Date.now() };
            readAt = Date.now();
          } catch (error) {
            view = view.data
              ? { phase: 'stale', data: view.data, error: String(error?.message || error), at: readAt }
              : { phase: 'error', data: null, error: String(error?.message || error) };
          } finally {
            inFlight = null;
            emit();
          }
          return view;
        })();
        return inFlight;
      };

      const startTimer = () => {
        if (timer || subscribers.size === 0) return;
        timer = setInterval(() => { read(false); }, POLL_MS);
        timer?.unref?.();
      };
      const stopTimer = () => { if (timer) { clearInterval(timer); timer = null; } };

      return {
        subscribe(fn) {
          subscribers.add(fn);
          fn(view);
          startTimer();
          // 第一个订阅者出现时补一次带 probe 的读取：推进首轮巡检与「设置 → 模型」接入
          if (subscribers.size === 1) read(true);
          return () => { subscribers.delete(fn); if (subscribers.size === 0) stopTimer(); };
        },
        read,
        reload: () => read(true),
        peek: () => view,
      };
    }
    const snapshotSource = createSnapshotSource();

    /** Subscribe to the shared snapshot while mounted; `enabled` gates polling. */
    function useSnapshot(enabled = true) {
      const [view, setView] = useState(() => snapshotSource.peek());
      useEffect(() => {
        if (!enabled) return undefined;
        return snapshotSource.subscribe(setView);
      }, [enabled]);
      return { ...view, reload: snapshotSource.reload };
    }

    /**
     * 组织候选归一：优先用宿主给的 `orgDetails`（含每个组织的额度），
     * 退回纯名字数组（旧版宿主或测试桩）。
     * @param {object} body - 登录接口返回。
     * @returns {Array<{name: string, personal: boolean, credit: object|null}>} 候选。
     */
    function normalizeOrgs(body) {
      const details = Array.isArray(body?.orgDetails) ? body.orgDetails : null;
      if (details && details.length > 0) {
        return details.map((row) => ({
          name: String(row.name),
          personal: row.personal === true,
          credit: row.credit || null,
        }));
      }
      return (Array.isArray(body?.orgs) ? body.orgs : []).map((name) => ({
        name: String(name), personal: false, credit: null,
      }));
    }

    /**
     * 组织下拉的标签：标出「个人空间」并带上该组织的可用额度 ——
     * 不知道每个组织还剩多少额度，就没法判断该选哪个。
     * @param {object} org - 归一后的组织。
     * @param {object} t - 文案表。
     * @returns {string} 下拉标签。
     */
    function orgLabel(org, t) {
      const base = org.personal ? `${org.name} (${t.form.personal})` : org.name;
      const remain = Number(org.credit?.remain);
      const total = Number(org.credit?.total);
      // 额度字段缺失或是字符串垃圾时不要渲染出 NaN，退回「额度未知」
      if (!org.credit || !Number.isFinite(remain) || !Number.isFinite(total)) {
        return `${base} · ${t.form.quotaUnknown}`;
      }
      const lead = org.credit.exhausted ? t.panel.exhausted : t.panel.remaining;
      return `${base} · ${lead} ${formatNum(remain)}/${formatNum(total)} cr`;
    }

    /** One account row inside the panel. */
    function AccountRow({ account, t, onStart, busy, compact = false }) {
      /**
       * One quota meter: a labelled bar plus the numbers behind it.
       *
       * Numbers keep one decimal (dropped when whole) because real data has
       * `1166.04 / 1166` — rounding here would make the reading look impossible.
       */
      const meter = (label, ledger, unit) => {
        if (!ledger) return null;
        if (ledger.unavailable) {
          return h('div', { className: 'cnb2api-meter' },
            h('div', { className: 'cnb2api-meter-head' },
              h('span', { className: 'cnb2api-meter-label' }, label),
              h('span', { className: 'cnb2api-meter-none' }, ledger.unavailable)));
        }
        const show = (value) => (value === null || value === undefined ? '—' : formatNum(value));
        const total = Number(ledger.total) || 0;
        const used = Number(ledger.used) || 0;
        // 与 total/used 一样先强转：宿主若把百分比传成字符串，
        // Number.isFinite 会直接判为「无数据」，进度条静默归零。
        const percentRaw = Number(ledger.percent);
        const percent = Number.isFinite(percentRaw) ? Math.min(100, Math.max(0, percentRaw)) : null;
        const dead = ledger.exhausted;
        return h('div', { className: 'cnb2api-meter', 'data-dead': dead ? 'true' : undefined },
          h('div', { className: 'cnb2api-meter-head' },
            h('span', { className: 'cnb2api-meter-label' }, label),
            h('span', { className: 'cnb2api-meter-value' },
              dead ? h('span', { className: 'cnb2api-meter-dead' }, t.panel.exhausted + ' · ') : null,
              `${show(used)} / ${show(total)} ${unit}`),
            percent !== null
              ? h('span', { className: 'cnb2api-meter-pct' }, `${percent.toFixed(2)}%`)
              : null),
          h('div', {
            className: 'cnb2api-bar',
            role: 'progressbar',
            'aria-valuenow': percent === null ? 0 : Math.round(percent),
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-label': label,
            'data-dead': dead ? 'true' : undefined,
          },
            h('span', { className: 'cnb2api-bar-fill', style: { width: `${percent === null ? 0 : percent}%` } })),
          h('div', { className: 'cnb2api-meter-foot' },
            // 冻结是**预扣**：那一刻就已经不可用，停止后划进已用、不返还。
            // 所以只报 remain（它已经扣过冻结），再把冻结单独说明。
            h('span', { title: ledger.frozen > 0 ? t.panel.frozenHint : undefined },
              `${t.panel.remaining} ${show(ledger.remain)} ${unit}`
              + (ledger.frozen > 0 ? ` · ${t.panel.frozen} ${show(ledger.frozen)}` : '')),
            // 不再显示「天才程序员专属特权 +666」：赠送已计入 total，
            // 进度条和「可用」都包含它，再单独列一行只会让人算不清楚。
            null),
          // 用量趋势：多账号面板里给一条小折线 + 日均/预计可用天数
          compact ? null : (Array.isArray(ledger.series) && ledger.series.length >= 2
            ? h('div', { className: 'cnb2api-spark' },
              h('svg', { viewBox: '0 0 120 24', preserveAspectRatio: 'none', 'aria-hidden': 'true', focusable: 'false' },
                h('polyline', {
                  points: ledger.series.map((s, i) => {
                    const x = (i / (ledger.series.length - 1)) * 120;
                    const p = Math.max(0, Math.min(100, Number(s.p) || 0));
                    return `${x.toFixed(1)},${(24 - (p / 100) * 24).toFixed(1)}`;
                  }).join(' '),
                  fill: 'none',
                  stroke: 'currentColor',
                  'stroke-width': '1.5',
                })),
              (Number.isFinite(ledger.perDay) && Number.isFinite(ledger.etaDays))
                ? h('span', { className: 'cnb2api-spark-note' },
                  `${t.panel.perDay} ${formatNum(ledger.perDay)} ${unit} · ${t.panel.etaDays} ${formatNum(ledger.etaDays)} ${t.panel.daysUnit}`)
                : null)
            : null));
      };

      // remainingMs 缺失时不能拿 undefined 去算，否则 NaN 会让冷却徽标永不显示
      const coolingMs = Number(account.cooling?.remainingMs) || 0;
      const coolingLeft = coolingMs > 0 ? Math.ceil(coolingMs / 1000) : 0;
      return h('div', {
        className: 'cnb2api-row',
        'data-active': account.active ? 'true' : undefined,
        'data-usable': account.usable === false ? 'false' : 'true',
      },
        h('div', { className: 'cnb2api-rowhead' },
          // 可用性圆点：一眼看出谁能真的接住请求
          h('span', {
            className: 'cnb2api-dot',
            'data-usable': account.usable === false || account.belowFloor ? 'false' : 'true',
            title: account.belowFloor ? t.form.belowFloor
              : account.usable === false ? t.panel.unusable : t.panel.usable,
          }),
          h('span', { className: 'cnb2api-name', title: account.label }, account.label),
          // 「当前在用」保留：它说的是「现在走这个账号」，圆点只说「能不能用」，
          // 两句不同的话。但不必是绿框 —— 已有的绿圆点会把注意力带过去。
          account.active
            ? h('span', { className: 'cnb2api-badge', 'data-tone': 'active' }, t.panel.activeAccount)
            : null,
          // 「可用」不再单独出徽标：圆点已经说了。徽标只留给异常（冷却）。
          coolingLeft > 0
            ? h('span', {
              className: 'cnb2api-badge',
              'data-tone': 'warn',
              title: account.cooling.reason || '',
            }, `${t.panel.cooling} ${coolingLeft}s`)
            : null,
          // 低于保底线：明确告诉用户「不是坏了，是我们主动停的」
          account.belowFloor
            ? h('span', {
              className: 'cnb2api-badge',
              'data-tone': 'muted',
              title: t.form.creditFloorPercentHint,
            }, t.form.belowFloor)
            : null,
          // 状态徽标只在**异常**时出现：可用这件事圆点已经说了，
          // 再挂一个绿框「可用」是同一句话讲两遍，还把行挤满。
          // 低于保底线时也不挂：那是我们主动停的，不是它坏了 ——
          // 否则会同时出现「就绪」和「已停用」，自相矛盾。
          account.usable === false && !account.belowFloor
            ? h('span', {
              className: 'cnb2api-badge',
              'data-tone': account.state === 'misconfigured' ? 'error' : 'muted',
              title: account.note || '',
            }, t.badge[account.badge] || account.badge)
            : null,
          account.action === 'start'
            ? h('button', {
              className: 'cnb2api-btn',
              'data-v': 'outline',
              // 只要有按钮在忙就全禁：并发点两个账号会提交两次工作区创建
              disabled: !!busy,
              onClick: () => onStart(account.label),
            }, busy === account.label ? t.panel.starting : t.panel.start)
            : null),
        // 窄卡片（悬浮球）省掉工作区地址与状态两行：340px 宽放不下，
        // 而且球面要的是「哪个能用」，不是排查细节。
        !compact && account.detail ? h('div', { className: 'cnb2api-detail' }, account.detail) : null,
        compact ? null : h('div', { className: 'cnb2api-detail' }, t.state[account.state] || account.state),
        account.note ? h('p', { className: 'cnb2api-note' }, account.note) : null,
        // 唯一可用且余额低于 10% 时说一句：不然用户会在不知情时撞上额度用尽
        // 宿主渲染好的自定义文案优先；没配就用界面内置的默认句子。
        // 只在「当前」账号上提示：四个账号都低于线时逐行刷提示会把界面吵死，
        // 而真正相关的只有接住请求的那一个。
        account.active && account.lowCredit
          ? h('p', { className: 'cnb2api-note', 'data-tone': 'warn' },
            account.lowCreditText || t.panel.lowCredit)
          : null,
        // 额度条一律显示，用尽也显示：它是「还剩多少」唯一的图形化表达，
        // 缺了它四张卡的结构就参差不齐。
        compact
          ? meter(t.panel.credits, account.credit, 'cr')
          : h(Fragment, null,
            meter(t.panel.credits, account.credit, 'cr'),
            meter(t.panel.coreHours, account.coreHours, 'h')));
    }

    /** The workspace panel contributed to the plugin's own detail page. */
    /**
     * 复制按钮。网关基址和密钥要粘到别的客户端里，选中再复制很别扭。
     * @param {object} props - text 与 t。
     * @returns {object} 元素。
     */
    function CopyButton({ text, t }) {
      const [done, setDone] = useState(false);
      const timer = useRef(null);
      // 组件卸载后不能再 setState；连续点击也不能堆一串定时器
      useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
      return h('button', {
        type: 'button',
        className: 'cnb2api-btn',
        'data-v': 'outline',
        disabled: !text,
        onClick: async () => {
          try {
            await navigator.clipboard.writeText(text);
            setDone(true);
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(() => { setDone(false); timer.current = null; }, 1500);
          } catch {
            setDone(false);
          }
        },
      }, done ? t.panel.gatewayCopied : t.panel.gatewayCopy);
    }

    function StatusPanel() {
      const { phase, data, error, at, reload } = useSnapshot();
      const t = table(data?.locale);
      const [busy, setBusy] = useState(null);
      const [note, setNote] = useState(null);
      // 面板默认展开，首屏只有健康摘要行；「具体账号明细」默认折叠；
      // 自检表格默认不渲染，点「自检」后才出现。
      const [open, setOpen] = useState(true);
      const [showAccounts, setShowAccounts] = useState(false);
      // 连接自检：手动触发，结果就地展示
      const [diag, setDiag] = useState({ phase: 'idle' });
      // 表格里每个账号默认折叠，点开看（自检）明细
      // 用 Map：账号标签是不可信字符串，普通对象会被 '__proto__' 之类的键污染。
      const [diagOpen, setDiagOpen] = useState(() => new Map());
      const runDiag = async () => {
        setDiag({ phase: 'running' });
        try {
          const res = await fetch('/cnb2api/diagnose', { headers: { accept: 'application/json' } });
          const body = await res.json().catch(() => null);
          if (!res.ok || !body || body.ok === false) throw new Error(body?.reason || `HTTP ${res.status}`);
          setDiag({ phase: 'ready', data: body });
        } catch (err) {
          setDiag({ phase: 'error', error: err?.message || String(err) });
        }
      };

      const start = async (label) => {
        setBusy(label);
        setNote(null);
        try {
          // fetch only rejects on transport failure, so a quota refusal (409) must
          // be read from the body — otherwise the UI would claim success.
          const response = await fetch(`/cnb2api/start?account=${encodeURIComponent(label)}`, {
            method: 'POST',
            // 带 application/json：Host 用它挡住跨域盲发（CSRF）；内容为空即可
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          const body = await response.json().catch(() => ({}));
          if (!response.ok || body.ok === false) {
            setNote({ tone: 'error', text: `${t.panel.startFailed} · ${body.reason || `HTTP ${response.status}`}` });
          } else {
            setNote({ tone: 'ok', text: t.panel.started });
          }
        } catch (err) {
          setNote({ tone: 'error', text: `${t.panel.startFailed} · ${err?.message || err}` });
        } finally {
          setBusy(null);
          reload();
        }
      };

      /** 账号健康汇总：可用/冷却/额度用尽/偏低/配置问题。 */
      const healthOf = (list) => {
        const total = list.length;
        const usable = list.filter((a) => a.usable !== false).length;
        const cooling = list.filter((a) => a.cooling && Number(a.cooling.remainingMs) > 0).length;
        const low = list.filter((a) => a.belowFloor || a.lowCredit).length;
        const exhausted = list.filter((a) => a.state === 'noCredit' || (a.credit && a.credit.exhausted)).length;
        const broken = list.filter((a) => a.state === 'misconfigured').length;
        return { total, usable, cooling, low, exhausted, broken, problem: total - usable };
      };
      /** 收起时的一行摘要：账号数、可用数、（需关注数）距月末。 */
      const brief = () => {
        if (!data) return t.panel.loading;
        const list = data.accounts || [];
        const h = healthOf(list);
        const left = data.period && data.period.daysLeft != null
          ? ` · ${t.panel.briefMonthEnd} ${data.period.daysLeft} ${t.panel.briefDay}` : '';
        const warn = h.problem > 0 ? ` · ⚠ ${h.problem} ${t.panel.healthProblemUnit}` : '';
        return `${list.length} ${t.panel.accountsUnit} · ${h.usable} ${t.panel.usableUnit}${warn}${left}`;
      };
      // 加载/错误/未配置必须把话说完，不能被收起
      const forcedOpen = phase !== 'ready' || !data?.configured;
      const expanded = open || forcedOpen;
      const chrome = (children) => h('section', { className: 'cnb2api cnb2api-sec' },
        h('div', { className: 'cnb2api-head' },
          h('button', {
            type: 'button',
            className: 'cnb2api-btn cnb2api-btn-icon',
            // 强制展开（加载/错误/未配置）时禁用按钮，glyph 与 aria 跟随实际展开态
            title: expanded ? t.form.collapse : t.form.expand,
            'aria-expanded': expanded ? 'true' : 'false',
            disabled: forcedOpen,
            onClick: () => setOpen((prev) => !prev),
          }, expanded ? '▾' : '▸'),
          h('h3', { className: 'cnb2api-title' }, t.panel.title),
          h('button', { className: 'cnb2api-btn', onClick: runDiag, disabled: diag.phase === 'running' },
            diag.phase === 'running' ? t.panel.diagRunning : t.panel.diagBtn),
          h('button', { className: 'cnb2api-btn', onClick: reload }, t.panel.refresh)),
        expanded
          ? children
          : h('p', { className: 'cnb2api-note' }, brief()));

      if (phase === 'loading') return chrome(h('p', { className: 'cnb2api-note' }, t.panel.loading));
      if (phase === 'error') {
        return chrome(h('p', { className: 'cnb2api-note', 'data-tone': 'error' }, `${t.panel.failed} · ${error || ''}`));
      }
      if (!data?.configured) return chrome(h('p', { className: 'cnb2api-note' }, t.panel.empty));

      const list = data.accounts || [];
      const usableCount = list.filter((row) => row.usable !== false).length;
      // 只在「几乎没有选择」时才提：0 个是故障，1 个是脆弱，2 个以上属于正常。
      const summary = usableCount === 0
        ? t.panel.noneUsable
        : usableCount === 1 && list.length > 1
          ? t.panel.onlyOne
          : null;
      const diagReady = diag.phase === 'ready' && diag.data;
      const glyphOf = (ok) => (ok === true ? '✓' : ok === false ? '✗' : '⚠');
      const toneOf = (ok) => (ok === true ? 'ok' : ok === false ? 'err' : 'warn');
      let diagTable;
      if (diagReady) {
        const rows = [];
        for (const acc of (diag.data.accounts || [])) {
          const checks = acc.checks || [];
          // 三态：false=失败、'warn'=警告、null/undefined=探测不了（未知，不算警告）
          const fails = checks.filter((c) => c.ok === false).length;
          const warns = checks.filter((c) => c.ok === 'warn').length;
          const unknowns = checks.filter((c) => c.ok !== true && c.ok !== false && c.ok !== 'warn').length;
          const text = fails > 0
            ? `✗ ${fails}${warns ? ` · ⚠ ${warns}` : ''}${unknowns ? ` · ? ${unknowns}` : ''}`
            : warns > 0 || unknowns > 0
              ? `${warns ? `⚠ ${warns}` : ''}${warns && unknowns ? ' · ' : ''}${unknowns ? `? ${unknowns}` : ''}`
              : '✓';
          const tone = fails ? 'err' : warns ? 'warn' : unknowns ? 'warn' : 'ok';
          // 键用后端给的稳定 id；旧宿主没有 id 时退回 label
          const accKey = acc.id || acc.label;
          const isOpen = diagOpen.get(accKey) === true;
          rows.push(h('tr', {
            className: 'cnb2api-diag-row',
            key: accKey,
            'data-tone': tone,
            onClick: () => setDiagOpen((prev) => {
              const next = new Map(prev);
              if (next.get(accKey)) next.delete(accKey); else next.set(accKey, true);
              return next;
            }),
          },
          h('td', { className: 'cnb2api-diag-name', title: acc.repo }, acc.label),
          h('td', null, text),
          h('td', { className: 'cnb2api-diag-toggle' }, isOpen ? '▾' : '▸')));
          if (isOpen) {
            rows.push(h('tr', { className: 'cnb2api-diag-detail', key: `${acc.label}-d` },
              h('td', { colSpan: 3 },
                h('table', { className: 'cnb2api-diag-sub' },
                  h('tbody', null, ...checks.map((c) => h('tr', { key: c.key },
                    h('td', { className: 'cnb2api-diag-chk-name' }, (t.panel.diagChecks && t.panel.diagChecks[c.key]) || c.key),
                    h('td', { className: 'cnb2api-diag-chk-state', 'data-tone': toneOf(c.ok) }, glyphOf(c.ok)),
                    h('td', { className: 'cnb2api-diag-chk-detail' }, c.detail || ''))))))));
          }
        }
        diagTable = h('table', { className: 'cnb2api-diag-table' },
          h('thead', null, h('tr', null,
            h('th', null, t.panel.diagColAccount),
            h('th', null, t.panel.diagColResult),
            h('th', { className: 'cnb2api-visually-hidden' }, t.panel.diagColDetail))),
          h('tbody', null, ...rows));
      } else {
        // 默认不显示这张表（它本质是「自检结果」）；点「自检」后才出。
        diagTable = null;
      }

      return chrome(h(Fragment, null,
        (() => {
          const h0 = healthOf(list);
          const chip = (text, title) => h('span', { className: 'cnb2api-health-chip', title }, text);
          const dl = data.period && data.period.daysLeft != null ? data.period.daysLeft : null;
          // resetAt 是「下月 1 日 00:00（北京）」对应的 UTC 时刻，直接切 UTC 日期会显示成上月最后一天；
          // 这里换算到 UTC+8 再取日期，才和「距月末 N 天」对得上。
          const resetDate = data.period ? (() => {
            const ms = Date.parse(data.period.resetAt);
            if (!Number.isFinite(ms)) return String(data.period.resetAt || '').slice(5, 10);
            const d = new Date(ms + 8 * 3600 * 1000);
            return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
          })() : '';
          return h('p', { className: 'cnb2api-health' },
            h('span', { className: 'cnb2api-health-main', 'data-tone': h0.problem > 0 ? 'warn' : undefined },
              `${t.panel.healthUsable} ${h0.usable} / ${h0.total}`),
            h0.cooling > 0 ? chip(`${t.panel.healthCooling} ${h0.cooling}`) : null,
            h0.exhausted > 0 ? chip(`${t.panel.healthExhausted} ${h0.exhausted}`) : null,
            h0.low > 0 ? chip(`${t.panel.healthLow} ${h0.low}`) : null,
            h0.broken > 0 ? chip(`${t.panel.healthBroken} ${h0.broken}`) : null,
            dl != null
              ? chip(`${t.panel.briefMonthEnd} ${dl} ${t.panel.briefDay}`
                + (resetDate ? ` · ${resetDate}${t.panel.periodReset ? ` ${t.panel.periodReset}` : ''}` : ''))
              : null);
        })(),
        diag.phase === 'error'
          ? h('p', { className: 'cnb2api-note', 'data-tone': 'error' }, `${t.panel.diagFailed} · ${diag.error || ''}`)
          : null,
        diag.phase === 'running' ? h('p', { className: 'cnb2api-note' }, t.panel.diagRunning) : null,
        summary
          ? h('p', {
            className: 'cnb2api-note',
            'data-tone': usableCount === 0 ? 'error' : undefined,
          }, `${summary} · ${usableCount} / ${list.length}`)
          : null,
        diagTable,
        h('button', {
          type: 'button',
          className: 'cnb2api-btn cnb2api-btn-icon cnb2api-accounts-toggle',
          'aria-expanded': showAccounts ? 'true' : 'false',
          onClick: () => setShowAccounts((prev) => !prev),
        }, `${showAccounts ? '▾' : '▸'} ${t.panel.accountsDetail}`),
        showAccounts
          ? h('div', { className: 'cnb2api-accounts' },
            ...list.map((account) => h(AccountRow, { key: account.label, account, t, busy, onStart: start })))
          : null,
        phase === 'stale'
          ? h('p', { className: 'cnb2api-note', 'data-tone': 'error' },
            `${t.panel.failed} · ${t.panel.stale}`
            + (() => {
              // 旧数据照样渲染，必须说清它有多旧（快照时间戳在 view.at，不在 /status 正文里）
              const staleAt = Number(at) || 0;
              if (!staleAt) return '';
              const mins = Math.max(0, Math.round((Date.now() - staleAt) / 60000));
              return ` · ${mins} ${t.panel.staleAgo}`;
            })())
          : null,
        note ? h('p', { className: 'cnb2api-note', 'data-tone': note.tone }, note.text) : null));
    }

    // ---------------------------------------------------------------- form


    /**
     * Number for display: one decimal at most, thousands grouped.
     * @param {number} value - raw number.
     * @returns {string} display text.
     */
    function formatNum(value) {
      const rounded = Math.round(Number(value) * 10) / 10;
      const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
      const [whole, fraction] = text.split('.');
      const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      return fraction ? `${grouped}.${fraction}` : grouped;
    }

    /**
     * 按变量渲染提醒文案，用于配置页的实时示例。
     *
     * 规则与宿主 `renderNotice` 一致：未知占位符**原样保留**，这样用户能看到
     * 自己写错的 `{remaim}`。两边都改时记得对齐。
     * @param {string} template - 文案模板。
     * @param {object} vars - 变量表。
     * @returns {string} 渲染结果。
     */
    function renderLowCredit(template, vars) {
      if (!template) return '';
      return String(template).replace(/\{(\w+)\}/g, (whole, key) =>
        (Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : whole));
    }

    /** An empty account draft. Every field is optional here so typing is never blocked. */
    // 每行一个稳定 id：用数组下标当 React key 时，删掉第 0 行会让后一行
    // 复用它的组件实例，把上一个账号的用户名/组织/密钥校验结果显示到新行上。
    let draftSeq = 0;
    const nextDraftId = () => `d${(draftSeq += 1)}`;
    const blank = () => ({ _id: nextDraftId(), _isNew: true, token: '', repo: '', proxyKey: '', branch: '', port: '' });

    /** Normalize one stored account into a draft. */
    const toDraft = (raw) => ({
      _id: nextDraftId(),
      token: String(raw?.token ?? ''),
      repo: String(raw?.repo ?? ''),
      proxyKey: String(raw?.proxyKey ?? ''),
      branch: String(raw?.branch ?? ''),
      port: raw?.port === undefined || raw?.port === null ? '' : String(raw.port),
      // 这 5 个是 dsh-Go 面板/探测写入的新字段：普通「保存」不能把它们洗掉
      model: String(raw?.model ?? ''),
      availableModels: Array.isArray(raw?.availableModels) ? raw.availableModels.map(String) : [],
      modelTotal: Number(raw?.modelTotal) || 0,
      modelsCheckedAt: Number(raw?.modelsCheckedAt) || 0,
      creditSamples: String(raw?.creditSamples ?? ''),
    });

    /**
     * Per-row validation. A repository used twice marks BOTH rows: the user decides
     * which one to change, so flagging only the later one would leave the first
     * looking correct.
     */
    function validate(rows) {
      const counts = new Map();
      for (const row of rows) {
        const repo = row.repo.trim().toLowerCase();
        if (repo) counts.set(repo, (counts.get(repo) || 0) + 1);
      }
      return rows.map((row) => {
        const repo = row.repo.trim().toLowerCase();
        return {
          token: !row.token.trim(),
          repoEmpty: !repo || !repo.includes('/'),
          repoDup: !!repo && (counts.get(repo) || 0) > 1,
          proxyKey: !row.proxyKey.trim(),
        };
      });
    }

    const anyBad = (problems) => problems.some((p) => p.token || p.repoEmpty || p.repoDup || p.proxyKey);

    /** Serialize drafts into the shape `Config.accounts` accepts. */
    function toAccounts(rows) {
      return rows.map((row) => {
        // 注意不要把界面用的 _id 写进配置
        // repo 放第一位：dsh-Go 的对象列表用第一个非空字符串当条目标题（避免显示成 token）
        const account = { repo: row.repo.trim(), token: row.token.trim(), proxyKey: row.proxyKey.trim() };
        if (row.branch.trim()) account.branch = row.branch.trim();
        const port = Number(row.port);
        if (Number.isFinite(port) && port > 0) account.port = port;
        // round-trip：dsh-Go 面板写入的字段（默认模型 / 探测结果 / 用量采样）不能在网页保存时丢
        if (row.model) account.model = row.model;
        if (Array.isArray(row.availableModels) && row.availableModels.length) account.availableModels = row.availableModels;
        if (row.modelTotal) account.modelTotal = row.modelTotal;
        if (row.modelsCheckedAt) account.modelsCheckedAt = row.modelsCheckedAt;
        if (row.creditSamples) account.creditSamples = row.creditSamples;
        return account;
      });
    }

    /**
     * 取数值，0 与负数都算有效值，只对「缺失 / 非数字」兜底。
     *
     * 不能用 `Number(x) || fallback`：那样合法的 0（保底线 0 = 不设保底、
     * 端口 0 = 内核分配）会被悄悄改成默认值，用户存一次配置就丢了设置。
     * @param {unknown} value - 原始值。
     * @param {number} fallback - 缺失时的兜底。
     * @returns {number} 数值。
     */
    function numOr(value, fallback) {
      if (value === null || value === undefined || value === '') return fallback;
      const num = Number(value);
      return Number.isFinite(num) ? num : fallback;
    }

    /** 由配置值构造表单里的 general 状态（字符串化，便于输入框绑定）。 */
    function generalFromValue(value = {}) {
      return {
        checkSeconds: String(numOr(value.checkSeconds, 120)),
        autoStart: value.autoStart !== false,
        locale: String(value.locale || 'auto'),
        gatewayHost: String(value.gatewayHost || '0.0.0.0'),
        gatewayPort: String(numOr(value.gatewayPort, 41729)),
        gatewayKey: String(value.gatewayKey || ''),
        autoPublish: value.autoPublish !== false,
        modelVision: value.modelVision !== false,
        modelReasoning: value.modelReasoning !== false,
        lowCreditPercent: String(numOr(value.lowCreditPercent, 5)),
        lowCreditMessage: String(value.lowCreditMessage || ''),
        models: value.models == null ? 'deepseek-v4.1-flash' : String(value.models),
        creditFloorPercent: String(numOr(value.creditFloorPercent, 1)),
        routing: String(value.routing || 'credit'),
        onRateLimit: String(value.onRateLimit || 'switch'),
        webdavUrl: String(value.webdavUrl || ''),
        webdavUser: String(value.webdavUser || ''),
        webdavPassword: String(value.webdavPassword || ''),
        autoBackup: value.autoBackup === true,
        autoBackupEveryHours: String(numOr(value.autoBackupEveryHours, 0)),
        backupPassword: String(value.backupPassword || ''),
      };
    }

    /** general 状态的持久化投影，与 save() 写入的字段一致：用来判断「有没有真的改动」。 */
    function projectGeneral(g) {
      if (!g) return null;
      return {
        checkSeconds: numOr(g.checkSeconds, 120),
        autoStart: g.autoStart !== false,
        locale: g.locale || 'auto',
        gatewayHost: g.gatewayHost || '0.0.0.0',
        gatewayPort: numOr(g.gatewayPort, 41729),
        gatewayKey: String(g.gatewayKey || ''),
        autoPublish: g.autoPublish !== false,
        modelVision: g.modelVision !== false,
        modelReasoning: g.modelReasoning !== false,
        lowCreditPercent: numOr(g.lowCreditPercent, 5),
        lowCreditMessage: String(g.lowCreditMessage || ''),
        models: (g.models == null ? 'deepseek-v4.1-flash' : String(g.models)).trim(),
        creditFloorPercent: numOr(g.creditFloorPercent, 1),
        routing: String(g.routing || 'credit'),
        onRateLimit: String(g.onRateLimit || 'switch'),
        webdavUrl: String(g.webdavUrl || '').trim(),
        webdavUser: String(g.webdavUser || '').trim(),
        webdavPassword: String(g.webdavPassword || ''),
        autoBackup: g.autoBackup === true,
        autoBackupEveryHours: numOr(g.autoBackupEveryHours, 0),
        backupPassword: String(g.backupPassword || ''),
      };
    }

    /** POST JSON to a Host route and return the parsed body (never throws on HTTP status). */
    async function postJson(path, payload) {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      // 归一成对象：`response.json()` 遇到字面量 `null` 会**成功**返回 null
      // （`.catch` 不触发），而调用方到处写 `body.reason`，那里就会抛
      // TypeError 并把真正的失败原因盖掉。反向代理回 null 体是常见情况。
      const parsed = await response.json().catch(() => null);
      const body = parsed && typeof parsed === 'object' ? parsed : {};
      return { ok: response.ok && body.ok !== false, status: response.status, body };
    }

    /** A labelled `<select>`; one option per entry, with a placeholder while empty. */
    function Select({ label, hint, bad, value, options, placeholder, disabled, onChange, inputId, empty }) {
      return h('div', { className: 'cnb2api-field' },
        h('label', { className: 'cnb2api-label', htmlFor: inputId }, label),
        h('select', {
          id: inputId,
          className: 'cnb2api-input',
          value,
          disabled: disabled || options.length === 0,
          'aria-invalid': bad ? 'true' : undefined,
          onChange: (event) => onChange(event.target.value),
        },
          h('option', { value: '' }, options.length === 0 ? empty : placeholder),
          options.map((option) => h('option', {
            key: option.value,
            value: option.value,
          }, option.label))),
        hint ? h('span', { className: 'cnb2api-hint', 'data-bad': bad ? 'true' : undefined }, hint) : null);
    }

    /**
     * One account card.
     *
     * The order is the order of the facts: paste the token, prove it works, then
     * pick from what it can actually reach. Typing an org and a repo from memory
     * does not fail loudly — it silently attaches to whatever matches — so both
     * are chosen from live lists instead of typed.
     */
    function AccountCard({ index, row, problem, t, disabled, onChange, onRemove, onCancel, onToggleCollapse, collapsed, onPermChange, onVerifiedChange, draggable, onDragStart, onDragEnd, onDragOverCard, onDropCard, overCard, statusAccount, onReloadStatus }) {
      const id = (suffix) => `cnb2api-${index}-${suffix}`;
      const [more, setMore] = useState(false);
      const [confirming, setConfirming] = useState(false);
      // Login progress: idle → checking → ready (or failed with a message).
      const [auth, setAuth] = useState({ phase: row.repo ? 'ready' : 'idle', message: null, username: null });
      const [orgs, setOrgs] = useState([]);
      const [permissions, setPermissions] = useState(null);
      const permissionsRef = useRef(null);
      permissionsRef.current = permissions;
      const [repos, setRepos] = useState([]);
      const [busy, setBusy] = useState(null);
      const [showKey, setShowKey] = useState(false);
      // PROXY_KEY 的验证结果：密钥填错在别处不会暴露，只能靠"问一次网关"
      const [keyCheck, setKeyCheck] = useState({ phase: 'idle', message: null });

      // 模型：默认模型来自该账号的 availableModels（最近一次探测结果，存配置）
      const [modelBusy, setModelBusy] = useState(false);
      const [modelNote, setModelNote] = useState(null);
      const probeModels = async () => {
        if (!row.repo.trim() || modelBusy) return;
        setModelBusy(true); setModelNote(null);
        try {
          const { ok, body } = await postJson('/cnb2api/models/probe', { repo: row.repo.trim() });
          if (!ok || !body.ok) setModelNote((body && body.reason) || '探测失败');
          else setModelNote(t.form.modelFound((body.usable || []).length, body.total || 0));
          if (onReloadStatus) onReloadStatus();
        } catch (error) { setModelNote(String(error?.message || error)); }
        finally { setModelBusy(false); }
      };
      const setDefaultModel = async (model) => {
        try {
          const { ok, body } = await postJson('/cnb2api/models/default', { repo: row.repo.trim(), model });
          if (!ok || !body.ok) setModelNote((body && body.reason) || '设置失败');
          else setModelNote(null);
          if (onReloadStatus) onReloadStatus();
        } catch (error) { setModelNote(String(error?.message || error)); }
      };

      // 请求序号：连着改令牌再点两次「验证」时会有两个请求在飞，先发的后到。
      // 没有它的话，旧请求会把新令牌的结论覆盖掉 —— 界面显示旧用户名，
      // 用户以为换好了，保存下去的是错的令牌。
      const loginSeq = useRef(0);
      const reposSeq = useRef(0);

      // Any edit withdraws the pending removal.
      // 依赖必须覆盖全部可编辑字段：漏掉 branch/port 时，改完这两项
      // 「确认移除」仍停在那里，用户以为改动已撤回，下一次误点就删了账号。
      useEffect(() => { setConfirming(false); }, [row.token, row.repo, row.proxyKey, row.branch, row.port]);

      const org = String(row.repo || '').split('/')[0] || '';

      /**
       * 选定仓库后校验该仓库的两条只读权限（读日志、工作区详情）。
       * 无工作区时探测返回空，保持「待仓库校验」；有工作区则更新为已具备/缺失。
       */
      const REPO_SCOPES = ['repo-cnb-trigger:r', 'repo-cnb-detail:r'];
      const repoScopeSeq = useRef(0);
      const probeRepoPermission = async (repo) => {
        if (!repo) return;
        const seq = (repoScopeSeq.current += 1);
        try {
          const { ok, body } = await postJson('/cnb2api/login/repo-scopes', { token: row.token.trim(), repo });
          // 快速连选两个仓库时，丢弃过期响应，避免旧结论覆盖新仓库
          if (seq !== repoScopeSeq.current) return;
          if (!ok) return;
          const c = Array.isArray(body.checked) ? body.checked : [];
          const m = Array.isArray(body.missing) ? body.missing : [];
          const base = permissionsRef.current || { checked: [], missing: [] };
          const cs = new Set((Array.isArray(base.checked) ? base.checked : []).filter((x) => !REPO_SCOPES.includes(x)));
          const ms = new Set((Array.isArray(base.missing) ? base.missing : []).filter((x) => !REPO_SCOPES.includes(x)));
          for (const x of c) { cs.add(x); ms.delete(x); }
          for (const x of m) { ms.add(x); cs.delete(x); }
          const next = { checked: [...cs], missing: [...ms] };
          setPermissions(next);
          onPermChange(next.missing);
        } catch { /* 探测失败不影响选用 */ }
      };

      /** Step 1: prove the token, then load the organisations it can reach. */
      const signIn = async () => {
        const seq = (loginSeq.current += 1);
        const token = row.token.trim();
        setBusy('token');
        setAuth({ phase: 'checking', message: null, username: null });
        try {
          const { ok, body } = await postJson('/cnb2api/login/token', { token });
          // 不是最后一次发起就丢弃：中途换了令牌或又点了一次，这次的结果已经过期
          if (seq !== loginSeq.current) return;
          if (!ok) {
            setAuth({ phase: 'failed', message: body.reason || t.form.tokenRejected, username: null });
            setOrgs([]);
            setRepos([]);
            setPermissions(null);
            onPermChange([]);
            onVerifiedChange(false);
            return;
          }
          setAuth({ phase: 'ready', message: null, username: body.username });
          setOrgs(normalizeOrgs(body));
          // 验证通过不代表权限齐全：后台会探测关键权限，缺失时在这里提示。
          const perm = body.permissions && typeof body.permissions === 'object' ? body.permissions : null;
          setPermissions(perm);
          onPermChange(Array.isArray(perm?.missing) ? perm.missing : []);
          onVerifiedChange(true);
          // A repo already saved is kept; its org list just needs to include it.
          if (row.repo) await loadRepos(org);
        } catch (error) {
          if (seq !== loginSeq.current) return;
          setAuth({ phase: 'failed', message: String(error?.message || error), username: null });
          setPermissions(null);
          onPermChange([]);
          onVerifiedChange(false);
        } finally {
          // 只有最后一次发起才清 busy，否则旧请求回来会把新请求的进行中状态抹掉
          if (seq === loginSeq.current) setBusy(null);
        }
      };

      /** Step 3: repositories of the chosen organisation. */
      const loadRepos = async (group) => {
        const seq = (reposSeq.current += 1);
        if (!group) {
          setRepos([]);
          return;
        }
        setBusy('repos');
        try {
          const { ok, body } = await postJson('/cnb2api/login/repos', { token: row.token.trim(), org: group });
          // 切组织后旧请求晚到会覆盖新列表：选出来的仓库其实属于上一个组织
          if (seq !== reposSeq.current) return;
          setRepos(ok ? (body.repos || []) : []);
        } catch {
          if (seq !== reposSeq.current) return;
          setRepos([]);
        } finally {
          if (seq === reposSeq.current) setBusy(null);
        }
      };

      const signedIn = auth.phase === 'ready';
      // 已保存的账号一进来就是「已登录」态，但还没拉过组织列表；
      // 把它自己的组织补进选项，界面才不会是一片空的。
      const orgOptions = orgs.length > 0
        ? orgs
        : (org ? [{ name: org }] : []);
      const name = row.repo || `${t.form.title} ${index + 1}`;

      return h('div', {
        className: 'cnb2api-card',
        // 折叠靠 CSS 隐藏除卡片头以外的子元素：不用重排整段 body 的结构
        'data-collapsed': collapsed ? 'true' : undefined,
        'data-drop-over': overCard ? 'true' : undefined,
        // 只有手柄可拖（draggable 在手柄上）。卡片本身只是落区：
        // 不能给整卡加 draggable —— 否则输入框里拖选文本会冒泡成卡片的 dragstart，
        // 把账号顺序静默改掉（而顺序就是「按顺序」策略的优先级）。
        onDragOver: onDragOverCard,
        onDrop: onDropCard,
      },
        h('div', { className: 'cnb2api-cardhead' },
          draggable ? h('span', {
            className: 'cnb2api-drag-handle',
            title: t.form.dragHint,
            'aria-hidden': 'true',
            draggable: 'true',
            onDragStart,
            onDragEnd,
          }, '⠿') : null,
          h('button', {
            type: 'button',
            className: 'cnb2api-btn cnb2api-btn-icon cnb2api-chevron',
            'aria-expanded': collapsed ? 'false' : 'true',
            title: collapsed ? t.form.expand : t.form.collapse,
            onClick: onToggleCollapse,
          }, collapsed ? '▸' : '▾'),
          h('span', { className: 'cnb2api-cardname', title: name }, name),
          signedIn && auth.username
            ? h('span', { className: 'cnb2api-hint' }, auth.username)
            : null,
          confirming ? h('span', { className: 'cnb2api-hint' }, t.form.removeNote) : null,
          // 新加的行还没保存：给一个「取消」，点了直接丢掉，不用走两步移除确认
          row._isNew && typeof onCancel === 'function'
            ? h('button', {
              type: 'button',
              className: 'cnb2api-btn',
              'data-v': 'outline',
              disabled,
              onClick: onCancel,
            }, t.form.cancelAdd)
            : null,
          // 已保存的行才需要「移除」（两步确认，避免误删）
          row._isNew && typeof onCancel === 'function'
            ? null
            : h('button', {
              type: 'button',
              className: 'cnb2api-btn',
              'data-v': confirming ? 'danger' : undefined,
              disabled,
              onClick: () => (confirming ? onRemove() : setConfirming(true)),
            }, confirming ? t.form.removeConfirm : t.form.remove),
          confirming
            ? h('button', {
              type: 'button',
              className: 'cnb2api-btn',
              disabled,
              onClick: () => setConfirming(false),
            }, t.form.cancel)
            : null),

        // ---- step 1: token ----
        h('div', { className: 'cnb2api-field' },
          h('label', { className: 'cnb2api-label', htmlFor: id('token') }, t.form.token),
          h('span', { className: 'cnb2api-secret' },
            h('input', {
              id: id('token'),
              className: 'cnb2api-input',
              type: 'password',
              value: row.token,
              placeholder: 'nk…',
              disabled: disabled || busy === 'token',
              spellCheck: false,
              autoComplete: 'off',
              'aria-invalid': problem.token || auth.phase === 'failed' ? 'true' : undefined,
              onChange: (event) => {
                onChange({ token: event.target.value });
                // 令牌一改，之前的组织/仓库就不再可信
                setAuth({ phase: 'idle', message: null, username: null });
                setOrgs([]);
                setRepos([]);
                setPermissions(null);
                onPermChange([]);
                onVerifiedChange(false);
                setKeyCheck({ phase: 'idle', message: null });
              },
            }),
            h('button', {
              type: 'button',
              className: 'cnb2api-btn',
              'data-v': signedIn ? 'outline' : 'primary',
              disabled: disabled || busy === 'token' || !row.token.trim(),
              onClick: signIn,
            }, busy === 'token' ? t.form.signingIn : signedIn ? t.form.recheck : t.form.signIn)),
          h('span', {
            className: 'cnb2api-hint',
            'data-bad': auth.phase === 'failed' || problem.token ? 'true' : undefined,
          },
          auth.phase === 'failed'
            ? auth.message
            : problem.token
              ? t.form.needToken
              : signedIn
                ? t.form.signedIn
                : t.form.tokenHint)),

        // 权限表：**始终显示**，作为「生成令牌时要勾哪些」的引导 —— 用户照着去
        // 生成令牌；验证后再把每项状态更新为 已具备/缺失/待仓库校验。
        h('div', { className: 'cnb2api-scopes' },
          h('p', {
            className: 'cnb2api-note',
            'data-tone': permissions && permissions.missing && permissions.missing.length > 0 ? 'warn' : undefined,
          },
          permissions == null
            ? t.form.scopeLeadBefore
            : ((Array.isArray(permissions.missing) && permissions.missing.length > 0) ? t.form.scopeWarnLead : t.form.scopeLeadOk)),
          h('div', { className: 'cnb2api-scope-row cnb2api-scope-head' },
            h('span', null, t.form.scopePermTitle),
            h('span', null, t.form.scopeColStatus),
            h('span', null, t.form.scopeColDesc)),
          SCOPE_ROWS.map((sid) => {
            const miss = Array.isArray(permissions?.missing) ? permissions.missing : [];
            const ok = Array.isArray(permissions?.checked) ? permissions.checked : [];
            const status = permissions == null ? 'unverified'
              : miss.includes(sid) ? 'missing'
                : ok.includes(sid) ? 'ok'
                  : sid === 'repo-cnb-trigger:rw' ? 'runtime' : 'unchecked';
            return h('div', { className: 'cnb2api-scope-row', key: sid },
              h('span', { className: 'cnb2api-scope-name' },
                h('span', null, t.form.scopeName[sid]),
                h('code', null, sid)),
              h('span', { className: 'cnb2api-scope-status', 'data-status': status }, t.form.scopeStatus[status]),
              h('span', { className: 'cnb2api-scope-desc' }, t.form.scopeDesc[sid]));
          }),
          permissions && Array.isArray(permissions.missing) && permissions.missing.length > 0
            ? h('p', { className: 'cnb2api-hint' }, t.form.scopeWarnFix)
            : null),

        // ---- step 2: organisation ----
        signedIn
          ? h(Select, {
            inputId: id('org'),
            label: t.form.org,
            hint: orgOptions.length === 0 ? t.form.noOrgs : t.form.orgHint,
            bad: false,
            value: org,
            empty: t.form.noOrgs,
            placeholder: t.form.pickOrg,
            // 只有「唯一候选且当前已选中」时才禁用；新账号 org 为空时仍要能选，
            // 否则单组织账号永远填不出仓库
            disabled: disabled || (orgOptions.length === 1 && org === orgOptions[0].name),
            options: orgOptions.map((item) => ({ value: item.name, label: orgLabel(item, t) })),
            onChange: (value) => {
              // 换组织就清掉仓库：旧仓库不属于新组织
              onChange({ repo: value });
              loadRepos(value);
              setKeyCheck({ phase: 'idle', message: null });
              // 换组织后旧的仓库级权限结论不再可信：先清掉，等选新仓库再探
              const base = permissionsRef.current;
              if (base) {
                const cs = (Array.isArray(base.checked) ? base.checked : []).filter((x) => !REPO_SCOPES.includes(x));
                const ms = (Array.isArray(base.missing) ? base.missing : []).filter((x) => !REPO_SCOPES.includes(x));
                const next = { checked: cs, missing: ms };
                setPermissions(next);
                onPermChange(next.missing);
              }
            },
          })
          : null,

        // ---- step 3: repository ----
        signedIn && org
          ? h(Select, {
            inputId: id('repo'),
            label: t.form.repo,
            hint: problem.repoDup
              ? t.form.dupRepo
              : busy === 'repos'
                ? t.form.loadingRepos
                : repos.length === 0
                  ? (row.repo ? t.form.reposNeedReverify : t.form.noRepos)
                  : t.form.repoHint,
            bad: problem.repoEmpty || problem.repoDup,
            value: row.repo,
            empty: t.form.noRepos,
            placeholder: t.form.pickRepo,
            disabled: disabled || busy === 'repos',
            options: [
              ...repos.map((entry) => ({
                value: entry.repo,
                label: entry.running ? `${entry.repo} · ${t.form.running}` : entry.repo,
              })),
              // 已保存但当前列表未加载出该仓库时，也回显它，避免下拉看起来“未选”
              ...(row.repo && row.repo.includes('/') && !repos.some((e) => e.repo === row.repo)
                ? [{ value: row.repo, label: row.repo }] : []),
            ],
            onChange: (value) => { onChange({ repo: value }); probeRepoPermission(value); setKeyCheck({ phase: 'idle', message: null }); },
          })
          : null,

        // ---- step 4: the repository's own key ----
        signedIn && org
          ? h('div', { className: 'cnb2api-field' },
            h('label', { className: 'cnb2api-label', htmlFor: id('proxyKey') }, t.form.proxyKey),
            h('span', { className: 'cnb2api-secret' },
              h('input', {
                id: id('proxyKey'),
                className: 'cnb2api-input',
                type: showKey ? 'text' : 'password',
                value: row.proxyKey,
                placeholder: 'sk-…',
                disabled,
                spellCheck: false,
                autoComplete: 'off',
                'aria-invalid': problem.proxyKey ? 'true' : undefined,
                onChange: (event) => { onChange({ proxyKey: event.target.value }); setKeyCheck({ phase: 'idle', message: null }); },
              }),
              h('button', {
                type: 'button',
                className: 'cnb2api-btn',
                disabled,
                'aria-pressed': showKey ? 'true' : 'false',
                // 40 位密钥靠肉眼核对是不可能的，给一个揭示开关
                onClick: () => setShowKey((prev) => !prev),
              }, showKey ? t.form.hide : t.form.show),
              h('button', {
                type: 'button',
                className: 'cnb2api-btn',
                'data-v': 'outline',
                disabled: disabled || keyCheck.phase === 'checking' || !row.proxyKey.trim(),
                onClick: async () => {
                  setKeyCheck({ phase: 'checking', message: null });
                  try {
                    const { body } = await postJson('/cnb2api/login/proxy-key', {
                      token: row.token.trim(), repo: row.repo.trim(), proxyKey: row.proxyKey.trim(),
                    });
                    setKeyCheck(body.ok
                      ? { phase: 'ok', message: t.form.keyOk }
                      : { phase: 'failed', message: body.reason || t.form.keyBad });
                  } catch (error) {
                    setKeyCheck({ phase: 'failed', message: String(error?.message || error) });
                  }
                },
              }, keyCheck.phase === 'checking' ? t.form.keyChecking : t.form.keyCheck)),
            h('span', {
              className: 'cnb2api-hint',
              'data-bad': problem.proxyKey || keyCheck.phase === 'failed' ? 'true' : undefined,
              'data-ok': keyCheck.phase === 'ok' ? 'true' : undefined,
            },
            keyCheck.phase === 'ok' || keyCheck.phase === 'failed'
              ? keyCheck.message
              : problem.proxyKey ? t.form.needProxyKey : t.form.proxyKeyHint))
          : null,

        signedIn
          ? h('div', null,
            h('div', { className: 'cnb2api-field' },
              h('label', { className: 'cnb2api-label', htmlFor: id('model') }, t.form.modelDefault),
              h('div', { className: 'cnb2api-row' },
                h('select', {
                  id: id('model'),
                  className: 'cnb2api-input',
                  value: (statusAccount && statusAccount.model) || '',
                  disabled: disabled || modelBusy,
                  onChange: (event) => { void setDefaultModel(event.target.value); },
                },
                  h('option', { value: '' }, t.form.modelNone),
                  ...((statusAccount && Array.isArray(statusAccount.availableModels) ? statusAccount.availableModels : []).map((model) => h('option', { value: model, key: model }, model))),
                ),
                h('button', {
                  type: 'button',
                  className: 'cnb2api-btn',
                  disabled: disabled || modelBusy || !row.repo.trim(),
                  onClick: () => { void probeModels(); },
                }, modelBusy ? t.form.modelProbing : t.form.modelProbe)),
              h('span', { className: 'cnb2api-hint' }, modelNote || t.form.modelHint)),
            h('button', {
              type: 'button',
              className: 'cnb2api-btn',
              onClick: () => setMore((prev) => !prev),
              'aria-expanded': more ? 'true' : 'false',
            }, t.form.more),
            more
              ? h(Fragment, null,
                h('div', { className: 'cnb2api-field' },
                  h('label', { className: 'cnb2api-label', htmlFor: id('branch') }, t.form.branch),
                  h('input', {
                    id: id('branch'),
                    className: 'cnb2api-input',
                    value: row.branch,
                    placeholder: 'main',
                    disabled,
                    onChange: (event) => onChange({ branch: event.target.value }),
                  }),
                  h('span', { className: 'cnb2api-hint' }, t.form.branchHint)),
                h('div', { className: 'cnb2api-field' },
                  h('label', { className: 'cnb2api-label', htmlFor: id('port') }, t.form.port),
                  h('input', {
                    id: id('port'),
                    className: 'cnb2api-input',
                    value: row.port,
                    placeholder: '9001',
                    disabled,
                    onChange: (event) => onChange({ port: event.target.value.replace(/[^\d]/g, '') }),
                  }),
                  h('span', { className: 'cnb2api-hint' }, t.form.portHint)))
              : null)
          : null);
    }

    /** The configuration form for this plugin row. */
    function ConfigForm({ form }) {
      const orb = useOrbVisibility();
      // 网关运行状态并进配置表单（配置区在「包含的组件」之前），需要状态快照。
      const { data: statusData, reload: reloadStatus } = useSnapshot();
      const [snapshot, setSnapshot] = useState(() => form.getSnapshot());
      const [rows, setRows] = useState(null);
      const [general, setGeneral] = useState(null);
      const t = table(general?.locale);
      // 折叠的账号卡（下标集合）。账号多时用「收起全部」把页面压短。
      const [folded, setFolded] = useState(() => new Set());
      // 可折叠的全局设置分组：credit/other/backup 默认收起，避免长度把页面撑长
      const [foldedGroups, setFoldedGroups] = useState(() => new Set(['check', 'gateway', 'routing', 'credit', 'other', 'backup']));
      const groupFolded = (key) => foldedGroups.has(key);
      const toggleGroup = (key) => setFoldedGroups((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
      });
      const [dirty, setDirty] = useState(false);
      const [saving, setSaving] = useState(false);
      const [probeAllBusy, setProbeAllBusy] = useState(false);
      const [probeAllNote, setProbeAllNote] = useState(null);
      const [note, setNote] = useState(null);
      // 提示只显示在「用户刚点的那条保存栏」上，避免上下两条各显示一遍「已保存」
      const [noteBar, setNoteBar] = useState('top');
      // 密钥默认遮住：配置页可能被投屏或截图
      const [showGatewayKey, setShowGatewayKey] = useState(false);
      // 备份与还原：范围、口令、进行中的动作、结果提示
      const [backupScope, setBackupScope] = useState('all');
      const [backupBusy, setBackupBusy] = useState(null);
      const [backupNote, setBackupNote] = useState(null);
      const seededAt = useRef(undefined);
      const dirtyRef = useRef(false);
      // 已保存配置的基线：取消新增行等操作后据此重算 dirty，避免假的「未保存」
      const baselineRef = useRef(null);
      // 拖动排序：记下拖起的下标，放到目标位置后重排 rows 并标脏（保存写回配置顺序）
      // 最新草稿快照：保存是异步的，期间用户可能继续编辑。
      // 用 ref 取「此刻」的值，避免拿 save() 闭包里的旧 rows/general 当基线。
      const latestRowsRef = useRef([]);
      const latestGeneralRef = useRef(null);
      latestRowsRef.current = rows;
      latestGeneralRef.current = general;
      const dragIndexRef = useRef(null);
      // 鼠标拖到哪张卡上（只用于高亮落点）
      const [dragOverIndex, setDragOverIndex] = useState(null);
      const moveRow = (from, to) => {
        if (from === null || from === undefined || from === to) return;
        setRows((prev) => { const a = [...prev]; const [m] = a.splice(from, 1); a.splice(to, 0, m); return a; });
        setDirty(true); setNote(null);
      };
      dirtyRef.current = dirty;

      useEffect(() => {
        const unsubscribe = form.subscribe(() => setSnapshot(form.getSnapshot()));
        setSnapshot(form.getSnapshot());
        return unsubscribe;
      }, [form]);

      // Seed from the Host only when a new revision arrives, and never over
      // edits the user made while a save was in flight.
      useEffect(() => {
        if (snapshot.status !== 'ready' || snapshot.value === undefined) return;
        if (seededAt.current === snapshot.revision) return;
        seededAt.current = snapshot.revision;
        if (dirtyRef.current) {
          setNote({ tone: 'ok', text: t.form.unsaved });
          return;
        }
        const value = snapshot.value || {};
        const seeded = (Array.isArray(value.accounts) ? value.accounts : []).map(toDraft);
        setRows(seeded);
        // 已保存的账号默认收起；新添加的账号由「添加账号」按钮展开
        setFolded(new Set(seeded.map((item) => item._id)));
        const nextGeneral = generalFromValue(value);
        setGeneral(nextGeneral);
        // 记下已保存基线：取消新增行后可据此把 dirty 正确回落
        baselineRef.current = { accounts: toAccounts(seeded), general: projectGeneral(nextGeneral) };
        setDirty(false);
      }, [snapshot]);

      const edit = (index, patch) => {
        setRows((prev) => prev.map((row, at) => (at === index ? { ...row, ...patch } : row)));
        setDirty(true);
        setNote(null);
      };

      /** 取消新增行后，按「剩余草稿 vs 已保存基线」重算 dirty，避免假的「未保存」。 */
      const recomputeDirty = (nextRows) => {
        const base = baselineRef.current;
        // 用 ref 里的最新 general：闭包变量可能是旧的，会把「已保存」误判成「未保存」
        const latestGeneral = latestGeneralRef.current;
        if (!base || !latestGeneral) return;
        const sameAccounts = JSON.stringify(toAccounts(nextRows)) === JSON.stringify(base.accounts);
        const sameGeneral = JSON.stringify(projectGeneral(latestGeneral)) === JSON.stringify(base.general);
        setDirty(!(sameAccounts && sameGeneral));
      };

      const discard = () => {
        const value = form.getSnapshot().value || {};
        const seeded = (Array.isArray(value.accounts) ? value.accounts : []).map(toDraft);
        setRows(seeded);
        // 已保存的账号默认收起；新添加的账号由「添加账号」按钮展开
        setFolded(new Set(seeded.map((item) => item._id)));
        const nextGeneral = generalFromValue(value);
        setGeneral(nextGeneral);
        // 记下已保存基线：取消新增行后可据此把 dirty 正确回落
        baselineRef.current = { accounts: toAccounts(seeded), general: projectGeneral(nextGeneral) };
        setDirty(false);
        setNote(null);
      };

      // unavailable（无命名空间/不可写）时 rows/general 恒为 null，必须先于 loading 判断，
      // 否则只读环境永远卡在「读取配置中…」。
      if (snapshot.status === 'unavailable') {
        return h('div', { className: 'cnb2api' }, h(StatusPanel, null), h('p', { className: 'cnb2api-note' }, t.form.readonly));
      }
      if (snapshot.status === 'loading' || rows === null || general === null) {
        return h('div', { className: 'cnb2api' }, h(StatusPanel, null), h('p', { className: 'cnb2api-note' }, t.form.loading));
      }

      const problems = validate(rows);
      const intervalTooLow = String(general.checkSeconds).trim() !== '' && Number(general.checkSeconds) < 30;
      const port = Number(general.gatewayPort);
      // 0 = 让内核分配；其余需 >=1024（非 root 绑不了特权端口）且 <=65535
      const portBad = !(port === 0 || (Number.isInteger(port) && port >= 1024 && port <= 65535));
      const lowBad = !(Number(general.lowCreditPercent) >= 0 && Number(general.lowCreditPercent) <= 100);
      const modelsBad = String(general.models || '').trim().length === 0;
      const floor = Number(general.creditFloorPercent);
      const floorBad = !(Number.isFinite(floor) && floor >= 0 && floor <= 100);
      // 任一账号的令牌缺必需权限（account-engage:r）时禁止保存：否则会存下一个
      // 注定不可用的账号。可选权限（group-resource:r）缺失不阻止。
      const REQUIRED_MISSING = ['account-engage:r', 'repo-cnb-trigger:r'];
      const permBlocked = rows.some((r) => Array.isArray(r._permMissing) && r._permMissing.some((x) => REQUIRED_MISSING.includes(x)));
      // 令牌改过但还没重新验证：不允许保存（否则会存下一个没验证过的令牌）。
      const unverified = rows.some((r) => r.token && r.token.trim() && r._unverified === true);
      const blocked = anyBad(problems) || intervalTooLow || portBad || lowBad || floorBad || modelsBad || permBlocked || unverified;
      const writable = snapshot.writable && !saving;

      const save = async () => {
        if (blocked) return;
        setSaving(true);
        setNote(null);
        try {
          // One atomic write: the account list plus the general settings shown here.
          const accepted = await form.mutate([
            { op: 'set', path: ['accounts'], value: toAccounts(rows) },
            { op: 'set', path: ['checkSeconds'], value: numOr(general.checkSeconds, 120) },
            { op: 'set', path: ['autoStart'], value: general.autoStart !== false },
            { op: 'set', path: ['locale'], value: general.locale || 'auto' },
            { op: 'set', path: ['gatewayHost'], value: general.gatewayHost || '0.0.0.0' },
            { op: 'set', path: ['gatewayPort'], value: numOr(general.gatewayPort, 41729) },
            { op: 'set', path: ['gatewayKey'], value: String(general.gatewayKey || '') },
            { op: 'set', path: ['autoPublish'], value: general.autoPublish !== false },
            { op: 'set', path: ['modelVision'], value: general.modelVision !== false },
            { op: 'set', path: ['modelReasoning'], value: general.modelReasoning !== false },
            { op: 'set', path: ['lowCreditPercent'], value: numOr(general.lowCreditPercent, 5) },
            { op: 'set', path: ['lowCreditMessage'], value: String(general.lowCreditMessage || '') },
            { op: 'set', path: ['models'], value: String(general.models || '').trim() },
            { op: 'set', path: ['creditFloorPercent'], value: numOr(general.creditFloorPercent, 1) },
            { op: 'set', path: ['routing'], value: String(general.routing || 'credit') },
            { op: 'set', path: ['onRateLimit'], value: String(general.onRateLimit || 'switch') },
            { op: 'set', path: ['webdavUrl'], value: String(general.webdavUrl || '').trim() },
            { op: 'set', path: ['webdavUser'], value: String(general.webdavUser || '').trim() },
            { op: 'set', path: ['webdavPassword'], value: String(general.webdavPassword || '') },
            { op: 'set', path: ['autoBackup'], value: general.autoBackup === true },
            { op: 'set', path: ['autoBackupEveryHours'], value: numOr(general.autoBackupEveryHours, 0) },
            { op: 'set', path: ['backupPassword'], value: String(general.backupPassword || '') },
          ]);
          if (accepted) {
            // 保存成功后把草稿按已保存重建：否则新增行仍带 _isNew，
            // 界面上会显示「取消」（无两步确认）而不是「移除」。
            setRows((prev) => prev.map((row) => ({ ...row, _isNew: false })));
            // 同步把基线推到刚保存的状态：否则 seed effect 若因 dirty 时序被跳过，
            // 基线会停留在保存前，「保存后再加行又取消」会误报「未保存」。
            // 基线 = **刚推给 Host 的那份值**（用 save() 闭包里的 rows/general，
            // 它才是真正写进去的内容）；而 dirty 用最新草稿重算，二者不能混。
            baselineRef.current = { accounts: toAccounts(rows), general: projectGeneral(general) };
            // **不能无条件置 false**：保存要往返一次 Host，期间用户可能又改了字段。
            // 这时把 dirty 清掉，那些编辑既没有「未保存」提示、也没法撤销，
            // 下一次 revision 到达还会整页覆盖掉它们。
            // 按「当前草稿 vs 刚推上去的基线」重算，只有确实一致才算已保存。
            recomputeDirty(latestRowsRef.current);
            setNote({ tone: 'ok', text: t.form.saved });

            // 自动备份：保存成功后静默推一次；失败只提示，不影响「已保存」的结论
            if (general?.autoBackup === true && String(general?.webdavUrl || '').trim()) {
              pushToWebdav(true).then((ok) => {
                if (ok) setBackupNote({ tone: 'ok', text: t.form.backupAutoOk });
              }).catch(() => {});
            }
          } else {
            setNote({ tone: 'error', text: t.form.saveFailed });
          }
        } catch (error) {
          setNote({ tone: 'error', text: `${t.form.saveFailed} · ${error?.message || error}` });
        } finally {
          setSaving(false);
        }
      };

      // ---- 备份与还原 ----

      /** 当前草稿里的账号（与保存时同一份序列化，避免两边形状漂移）。 */
      const draftAccounts = () => toAccounts(rows);

      /** 当前草稿里的设置（与保存时同一份投影）。 */
      const draftSettings = () => projectGeneral(general) || {};

      /** 把文本存成本地文件。 */
      const downloadText = (text, fileName) => {
        try {
          const blob = new Blob([text], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = fileName;
          link.style.display = 'none';
          document.body.appendChild(link);
          link.click();
          link.remove();
          // 立刻回收会让部分浏览器来不及开始下载
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
        } catch (error) {
          setBackupNote({ tone: 'error', text: `${t.form.backupSaveFileFailed} · ${String(error?.message || error)}` });
        }
      };

      /** 打包当前草稿；返回备份文档对象或 null。 */
      /** 导出到本地文件。 */
      const exportToFile = async () => {
        setBackupBusy('export');
        setBackupNote(null);
        try {
          const doc = await packBackupDoc();
          if (!doc) return;
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          downloadText(JSON.stringify(doc, null, 2), `cnb2api-backup-${stamp}.json`);
          setBackupNote({ tone: 'ok', text: t.form.backupExported });
        } finally {
          setBackupBusy(null);
        }
      };

      /** 还原一份备份文本：先让 Host 解析，再按合并策略写回草稿。 */
      const restoreFromText = async (content, source) => {
        const { ok, body } = await postJson('/cnb2api/backup/import', {
          content,
          password: String(general?.backupPassword || ''),
          existing: draftAccounts(),
        });
        if (!ok) {
          setBackupNote({ tone: 'error', text: body.reason || t.form.saveFailed });
          return false;
        }
        // 只写了一部分字段时别把其它设置清空：按 scope 决定要不要覆盖设置
        if (body.scope !== 'settings' && Array.isArray(body.merged)) {
          const drafts = body.merged.map(toDraft);
          setRows(drafts);
          setFolded(new Set(drafts.map((item) => item._id)));
        }
        if (body.scope !== 'accounts' && body.settings) {
          setGeneral((prev) => ({ ...(prev || {}), ...generalFromValue({ ...draftSettings(), ...body.settings }) }));
        }
        setDirty(true);
        setNote(null);
        const added = Number(body.added) || 0;
        const replaced = Number(body.replaced) || 0;
        const detail = body.scope === 'settings'
          ? t.form.backupScopeSettingsOnly
          : `${t.form.backupAdded} ${added} · ${t.form.backupReplaced} ${replaced}`;
        setBackupNote({ tone: 'ok', text: `${source} · ${detail}` });
        return true;
      };

      /** 从本地文件导入。 */
      const importFromFile = async (event) => {
        const file = event?.target?.files?.[0];
        if (!file) return;
        setBackupBusy('import');
        setBackupNote(null);
        try {
          const text = await file.text();
          await restoreFromText(text, t.form.backupImported);
        } catch (error) {
          setBackupNote({ tone: 'error', text: String(error?.message || error) });
        } finally {
          setBackupBusy(null);
          if (event?.target) event.target.value = '';
        }
      };

      /** 把当前草稿打包并推到 WebDAV；返回是否成功。手动与自动共用。 */
      const pushToWebdav = async (silent) => {
        // 打包失败（比如没有账号）时绝不能继续：否则会把字面量 "null" 传到 WebDAV，
        // 覆盖掉之前那份有效备份，还谎报上传成功。
        const doc = await packBackupDoc();
        if (!doc) return false;
        const { ok, body } = await postJson('/cnb2api/backup/webdav', {
          action: 'upload',
          url: general.webdavUrl,
          username: general.webdavUser || '',
          password: general.webdavPassword || '',
          content: JSON.stringify(doc),
        });
        if (ok) {
          if (!silent) setBackupNote({ tone: 'ok', text: t.form.backupUploaded });
          return true;
        }
        setBackupNote({ tone: 'error', text: body?.reason || t.form.saveFailed });
        return false;
      };

      /** 打包当前草稿（不写提示，供上传复用）。 */
      const packBackupDoc = async () => {
        if (backupScope !== 'settings' && draftAccounts().length === 0) {
          setBackupNote({ tone: 'error', text: t.form.backupNoAccounts });
          return null;
        }
        const { ok, body } = await postJson('/cnb2api/backup/export', {
          scope: backupScope,
          accounts: backupScope === 'settings' ? [] : draftAccounts(),
          settings: backupScope === 'accounts' ? {} : draftSettings(),
          password: String(general?.backupPassword || ''),
        });
        if (!ok) {
          setBackupNote({ tone: 'error', text: body.reason || t.form.saveFailed });
          return null;
        }
        // Host 回了 ok 却没有 doc：版本不匹配或接口变了。这里必须给提示，
        // 否则「导出」「上传」都只会在调用方 `if (!doc) return` 处静默什么都不做。
        if (!body.doc) {
          setBackupNote({ tone: 'error', text: t.form.saveFailed });
          return null;
        }
        return body.doc;
      };

      /** 上传到 WebDAV。 */
      const uploadToWebdav = async () => {
        if (!String(general?.webdavUrl || '').trim()) {
          setBackupNote({ tone: 'error', text: t.form.backupWebdavUrlHint });
          return;
        }
        setBackupBusy('upload');
        setBackupNote(null);
        try {
          await pushToWebdav(false);
        } finally {
          setBackupBusy(null);
        }
      };

      /** 从 WebDAV 下载并导入。 */
      const downloadFromWebdav = async () => {
        if (!String(general?.webdavUrl || '').trim()) {
          setBackupNote({ tone: 'error', text: t.form.backupWebdavUrlHint });
          return;
        }
        setBackupBusy('download');
        setBackupNote(null);
        try {
          const { ok, body } = await postJson('/cnb2api/backup/webdav', {
            action: 'download',
            url: general.webdavUrl,
            username: general.webdavUser || '',
            password: general.webdavPassword || '',
          });
          if (!ok) {
            setBackupNote({ tone: 'error', text: body.reason || t.form.saveFailed });
            return;
          }
          await restoreFromText(body.content, t.form.backupDownloaded);
        } finally {
          setBackupBusy(null);
        }
      };

      /** 一个可折叠的设置分组：标题可点，展开/收起正文。 */
      const foldGroup = (key, title, children) => h('div', {
        className: 'cnb2api-group',
        'data-collapsed': groupFolded(key) ? 'true' : undefined,
      },
        h('button', {
          type: 'button',
          className: 'cnb2api-subhead cnb2api-group-toggle',
          'aria-expanded': groupFolded(key) ? 'false' : 'true',
          onClick: () => toggleGroup(key),
        }, h('span', { className: 'cnb2api-group-chevron', 'aria-hidden': 'true' }, groupFolded(key) ? '▸' : '▾'),
          h('span', null, title)),
        h('div', { className: 'cnb2api-group-body' }, children));

      // 「保存 / 撤销」和「添加账号」同一行：加完账号手就在这儿，不用再去页面底部找。
      // 底部（全局设置之后）还会再渲染一条相同的保存栏，方便改完下面的设置就近保存。
      // bar: 'top'（账号区）或 'bottom'（全局设置之后）。两条栏各渲染一次，
      // 但「已保存/失败」这类瞬时提示只出现在用户刚点的那一条上。
      const saveButtons = (bar) => [
        h('button', {
          type: 'button',
          className: 'cnb2api-btn',
          'data-v': 'primary',
          disabled: !writable || blocked || !dirty,
          onClick: () => { setNoteBar(bar); save(); },
        }, saving ? t.form.saving : t.form.save),
        h('button', {
          type: 'button',
          className: 'cnb2api-btn',
          'data-v': 'outline',
          disabled: !writable || !dirty,
          onClick: () => { setNoteBar(bar); discard(); },
        }, t.form.discard),
        // 被禁用时说明原因：否则用户只看到一个灰按钮，以为什么都没有（持续状态，两条都显示）
        blocked && writable ? h('span', { className: 'cnb2api-note' }, permBlocked ? t.form.scopeBlocked : unverified ? t.form.scopeVerifyFirst : t.form.blockedHint) : null,
        note && noteBar === bar ? h('span', { className: 'cnb2api-note', 'data-tone': note.tone }, note.text) : null,
        !snapshot.writable ? h('span', { className: 'cnb2api-note' }, t.form.readonly) : null,
      ];

      return h('div', { className: 'cnb2api' },
        h(StatusPanel, null),
        h('p', { className: 'cnb2api-note' }, t.form.intro),

        // 账号区：标题 + 计数，让人一眼看到「配了几个」
        h('div', { className: 'cnb2api-head' },
          h('h3', { className: 'cnb2api-title' }, t.form.accounts),
          h('span', { className: 'cnb2api-count' }, rows.length),
          rows.length > 0
            ? h('button', {
              type: 'button',
              className: 'cnb2api-btn',
              disabled: probeAllBusy,
              onClick: async () => {
                setProbeAllBusy(true); setProbeAllNote(null);
                try {
                  const { ok, body } = await postJson('/cnb2api/models/probe-all', {});
                  setProbeAllNote(ok && body.ok ? (body.summary || '') : (body.reason || '探测失败'));
                  await reloadStatus();
                } catch (error) { setProbeAllNote(String(error?.message || error)); }
                finally { setProbeAllBusy(false); }
              },
            }, probeAllBusy ? t.form.modelProbing : t.form.modelProbeAll)
            : null,
          probeAllNote ? h('span', { className: 'cnb2api-hint' }, probeAllNote) : null,
          rows.length > 1
            ? h('button', {
              type: 'button',
              className: 'cnb2api-btn',
              onClick: () => setFolded(
                folded.size >= rows.length ? new Set() : new Set(rows.map((row) => row._id)),
              ),
            }, folded.size >= rows.length ? t.form.expandAll : t.form.collapseAll)
            : null),

        rows.length === 0 ? h('div', { className: 'cnb2api-empty' }, t.form.empty) : null,
        rows.map((row, index) => h(AccountCard, {
          key: row._id,
          index,
          row,
          problem: problems[index],
          statusAccount: (statusData && Array.isArray(statusData.accounts) ? statusData.accounts : []).find((a) => a.repo === String(row.repo || '').trim()) || null,
          onReloadStatus: reloadStatus,
          t,
          disabled: !writable,
          collapsed: folded.has(row._id),
          draggable: writable,
          overCard: dragOverIndex === index,
          onDragStart: (e) => {
            dragIndexRef.current = index;
            setDragOverIndex(index);
            if (e && e.dataTransfer) {
              try {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', String(index));
              } catch { /* 某些环境不给 dataTransfer */ }
            }
          },
          onDragEnd: () => { dragIndexRef.current = null; setDragOverIndex(null); },
          // 落区在整卡：拖到卡片任意位置都能插入，但只有「确实在拖卡片」时才接受
          onDragOverCard: (e) => {
            if (dragIndexRef.current === null) return;
            if (e && e.preventDefault) e.preventDefault();
            if (dragOverIndex !== index) setDragOverIndex(index);
          },
          onDropCard: (e) => {
            const from = dragIndexRef.current;
            dragIndexRef.current = null;
            setDragOverIndex(null);
            if (from === null) return;
            if (e && e.preventDefault) e.preventDefault();
            moveRow(from, index);
          },
          onToggleCollapse: () => setFolded((prev) => {
            const next = new Set(prev);
            if (next.has(row._id)) next.delete(row._id); else next.add(row._id);
            return next;
          }),
          onChange: (patch) => edit(index, patch),
          // 权限缺失写回草稿行（直接 setRows，不经 edit，避免把「验证」标成用户改动）。
          // 保存时据此阻止：缺必需权限（account-engage:r）不允许保存。
          onPermChange: (missing) => setRows((prev) => prev.map((r) => (r._id === row._id ? { ...r, _permMissing: missing } : r))),
          onVerifiedChange: (verified) => setRows((prev) => prev.map((r) => (r._id === row._id ? { ...r, _unverified: !verified } : r))),
          onCancel: () => {
            // 取消新增行：移除草稿后按基线重算 dirty（输入过内容也不该留下假的「未保存」）
            const nextRows = rows.filter((_, at) => at !== index);
            setRows(nextRows);
            setFolded((prev) => { const next = new Set(prev); next.delete(row._id); return next; });
            recomputeDirty(nextRows);
            setNote(null);
          },
          onRemove: () => {
            setRows((prev) => prev.filter((_, at) => at !== index));
            // 顺手把这一行从折叠集合里删掉，免得「展开全部/收起全部」的判断被幽灵 id 影响
            setFolded((prev) => { const next = new Set(prev); next.delete(row._id); return next; });
            setDirty(true);
            setNote(null);
          },
        })),
        h('div', { className: 'cnb2api-foot' },
          h('button', {
            type: 'button',
            className: 'cnb2api-btn',
            'data-v': 'outline',
            disabled: !writable,
            onClick: () => {
              const row = blank();
              setRows((prev) => [...prev, row]);
              // 新加的行一定展开，否则用户点「添加」看不到输入框
              setFolded((prev) => { const next = new Set(prev); next.delete(row._id); return next; });
              // 空行还没改任何配置，不点亮保存；填了内容由 edit() 置脏
              setNote(null);
            },
          }, t.form.add),
          ...saveButtons('top')),

        // 全局设置：行式布局（左标签、右控件），比纵向堆叠紧凑，也更容易扫读
        h('div', { className: 'cnb2api-sec' },
          h('div', { className: 'cnb2api-head' }, h('h3', { className: 'cnb2api-title' }, t.form.general)),

          foldGroup('check', t.form.groupCheck, [
          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-interval' }, t.form.checkSeconds),
              h('span', {
                className: 'cnb2api-hint',
                'data-bad': intervalTooLow ? 'true' : undefined,
              }, intervalTooLow ? t.form.intervalMin : t.form.intervalHint),
            ),
            h('input', {
              id: 'cnb2api-interval',
              className: 'cnb2api-input cnb2api-input-num',
              type: 'number',
              min: 30,
              step: 10,
              value: general.checkSeconds,
              disabled: !writable,
              'aria-invalid': intervalTooLow ? 'true' : undefined,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, checkSeconds: event.target.value }));
                setDirty(true);
                setNote(null);
              },
            })),
          ]),

          foldGroup('gateway', t.form.groupGateway, [
          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-host' }, t.form.gatewayHost),
              h('span', { className: 'cnb2api-hint' }, t.form.gatewayHostHint),
            ),
            h('select', {
              id: 'cnb2api-host',
              className: 'cnb2api-input cnb2api-input-host',
              value: general.gatewayHost,
              disabled: !writable,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, gatewayHost: event.target.value }));
                setDirty(true);
                setNote(null);
              },
            },
            h('option', { value: '127.0.0.1' }, t.form.hostLocal),
            h('option', { value: '0.0.0.0' }, t.form.hostLan))),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-gwport' }, t.form.gatewayPort),
              h('span', {
                className: 'cnb2api-hint',
                'data-bad': portBad ? 'true' : undefined,
              }, portBad ? t.form.portBad : t.form.gatewayPortHint),
            ),
            h('input', {
              id: 'cnb2api-gwport',
              className: 'cnb2api-input cnb2api-input-num',
              type: 'number',
              min: 0,
              max: 65535,
              step: 1,
              value: general.gatewayPort,
              disabled: !writable,
              'aria-invalid': portBad ? 'true' : undefined,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, gatewayPort: event.target.value }));
                setDirty(true);
                setNote(null);
              },
            })),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-gwkey' }, t.form.gatewayKey),
              h('span', { className: 'cnb2api-hint' }, t.form.gatewayKeyHint),
            ),
            h('div', { className: 'cnb2api-keyrow' },
              h('input', {
                id: 'cnb2api-gwkey',
                className: 'cnb2api-input',
                type: showGatewayKey ? 'text' : 'password',
                value: general.gatewayKey,
                placeholder: 'sk-cnb-…',
                autoComplete: 'off',
                spellCheck: false,
                disabled: !writable,
                onChange: (event) => {
                  setGeneral((prev) => ({ ...prev, gatewayKey: event.target.value }));
                  setDirty(true);
                  setNote(null);
                },
              }),
              h('button', {
                type: 'button',
                className: 'cnb2api-btn',
                id: 'cnb2api-gwkey-toggle',
                'data-v': 'outline',
                disabled: !writable,
                onClick: () => setShowGatewayKey((prev) => !prev),
              }, showGatewayKey ? t.form.hide : t.form.show),
              h('button', {
                type: 'button',
                className: 'cnb2api-btn',
                'data-v': 'outline',
                disabled: !writable,
                onClick: () => {
                  // 生成放在浏览器侧：省一个接口，也不必信任宿主给的随机数
                  const bytes = new Uint8Array(18);
                  crypto.getRandomValues(bytes);
                  const text = btoa(String.fromCharCode(...bytes))
                    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                  setGeneral((prev) => ({ ...prev, gatewayKey: `sk-cnb-${text}` }));
                  setDirty(true);
                  setNote(null);
                },
              }, t.form.gatewayRegenerate))),

          // 网关运行状态（只读）：并进「网关」设置组，随配置表单一起位于「包含的组件」
          // 之前，省掉另开一张卡片。数据来自状态快照。
          statusData?.gateway
            ? h('div', { className: 'cnb2api-gwstatus' },
              h('div', { className: 'cnb2api-subhead' }, t.form.gatewayStatus),
              !statusData.gateway.listening
                ? h('p', { className: 'cnb2api-note', 'data-tone': 'error' }, t.panel.gatewayDown)
                : h(Fragment, null,
                  h('div', { className: 'cnb2api-gwrow' },
                    h('span', { className: 'cnb2api-gwlabel' }, t.panel.gatewayBase),
                    h('code', { className: 'cnb2api-code' }, statusData.gateway.baseUrl || ''),
                    h(CopyButton, { text: statusData.gateway.baseUrl || '', t })),
                  ...(statusData.gateway.lanOnly && (statusData.gateway.lan || []).length > 0
                    ? statusData.gateway.lan.map((url, at) => h('div', { className: 'cnb2api-gwrow', key: `gwlan-${at}` },
                      h('span', { className: 'cnb2api-gwlabel' }, t.panel.gatewayLan),
                      h('code', { className: 'cnb2api-code' }, url),
                      h(CopyButton, { text: url, t })))
                    : []),
                  h('p', {
                    className: 'cnb2api-note',
                    'data-tone': statusData.published?.state === 'published' ? 'ok'
                      : statusData.published?.state === 'failed' ? 'error' : undefined,
                  }, statusData.published?.state === 'published'
                    ? `${t.panel.gatewayPublishOn} · ${statusData.published.route || ''}`.trim()
                    : statusData.published?.state === 'failed'
                      ? `${t.panel.gatewayPublishFailed} · ${statusData.published.reason || ''}`
                      : t.panel.gatewayPublishOff),
                  h('p', { className: 'cnb2api-hint' },
                    `${t.panel.gatewayRequests} ${statusData.gateway.requests || 0}`)))
            : null,
          ]),

          foldGroup('routing', t.form.groupRouting, [
          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-routing' }, t.form.routing),
              h('span', { className: 'cnb2api-hint' }, t.form.routingHint),
            ),
            h('select', {
              id: 'cnb2api-routing',
              className: 'cnb2api-input cnb2api-input-host',
              value: general.routing || 'credit',
              disabled: !writable,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, routing: event.target.value }));
                setDirty(true);
                setNote(null);
              },
            },
            h('option', { value: 'credit' }, t.form.routingCredit),
            h('option', { value: 'order' }, t.form.routingOrder),
            h('option', { value: 'roundRobin' }, t.form.routingRoundRobin))),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-ratelimit' }, t.form.onRateLimit),
              h('span', { className: 'cnb2api-hint' }, t.form.onRateLimitHint),
            ),
            h('select', {
              id: 'cnb2api-ratelimit',
              className: 'cnb2api-input cnb2api-input-host',
              value: general.onRateLimit || 'switch',
              disabled: !writable,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, onRateLimit: event.target.value }));
                setDirty(true);
                setNote(null);
              },
            },
            h('option', { value: 'switch' }, t.form.onRateLimitSwitch),
            h('option', { value: 'stay' }, t.form.onRateLimitStay))),
          ]),

          foldGroup('credit', t.form.groupCredit, [
          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-floor' }, t.form.creditFloorPercent),
              h('span', {
                className: 'cnb2api-hint',
                'data-bad': floorBad ? 'true' : undefined,
              }, floorBad ? t.form.floorBad : t.form.creditFloorPercentHint),
            ),
            h('input', {
              id: 'cnb2api-floor',
              className: 'cnb2api-input cnb2api-input-num',
              type: 'number',
              min: 0,
              max: 100,
              step: 1,
              value: general.creditFloorPercent,
              disabled: !writable,
              'aria-invalid': floorBad ? 'true' : undefined,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, creditFloorPercent: event.target.value }));
                setDirty(true);
                setNote(null);
              },
            })),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-low' }, t.form.lowCreditPercent),
              h('span', {
                className: 'cnb2api-hint',
                'data-bad': lowBad ? 'true' : undefined,
              }, lowBad ? t.form.lowCreditBad : t.form.lowCreditPercentHint),
            ),
            h('input', {
              id: 'cnb2api-low',
              className: 'cnb2api-input cnb2api-input-num',
              type: 'number',
              min: 0,
              max: 100,
              step: 1,
              value: general.lowCreditPercent,
              disabled: !writable,
              'aria-invalid': lowBad ? 'true' : undefined,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, lowCreditPercent: event.target.value }));
                setDirty(true);
                setNote(null);
              },
            })),

          h('div', { className: 'cnb2api-setting cnb2api-setting-block' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-lowmsg' }, t.form.lowCreditMessage),
              h('span', { className: 'cnb2api-hint' }, t.form.lowCreditMessageHint),
            ),
            h('div', { className: 'cnb2api-stack' },
              h('input', {
                id: 'cnb2api-lowmsg',
                className: 'cnb2api-input cnb2api-input-block',
                type: 'text',
                value: general.lowCreditMessage,
                placeholder: t.panel.lowCredit,
                disabled: !writable,
                spellCheck: false,
                onChange: (event) => {
                  setGeneral((prev) => ({ ...prev, lowCreditMessage: event.target.value }));
                  setDirty(true);
                  setNote(null);
                },
              }),
              // 变量逐个说明：只列名字用户不知道怎么用
              h('div', { className: 'cnb2api-vars' },
                Object.entries(t.form.varLegend).map(([name, meaning]) =>
                  h('span', { className: 'cnb2api-var' },
                    h('code', null, `{${name}}`),
                    h('span', { className: 'cnb2api-var-desc' }, meaning)))),
              // 示例：用一组接近真实的数字渲染当前文案，边打边看效果
              h('div', { className: 'cnb2api-example' },
                h('span', { className: 'cnb2api-hint' }, `${t.form.lowCreditExample}：`),
                h('span', null, renderLowCredit(
                  general.lowCreditMessage || t.panel.lowCredit,
                  {
                    account: 'acme/gateway',
                    percent: '99.23',
                    used: '1157',
                    frozen: '0',
                    consumed: '1157',
                    remain: '9',
                    total: '1166',
                    threshold: String(numOr(general.lowCreditPercent, 5)),
                    unit: 'cr',
                  },
                ))))),
          ]),

          foldGroup('other', t.form.groupOther, [
          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-models' }, t.form.models),
              h('span', {
                className: 'cnb2api-hint',
                'data-bad': modelsBad ? 'true' : undefined,
              }, modelsBad ? t.form.modelsBad : t.form.modelsHint),
            ),
            h('input', {
              id: 'cnb2api-models',
              className: 'cnb2api-input cnb2api-input-wide',
              type: 'text',
              value: general.models,
              disabled: !writable,
              spellCheck: false,
              placeholder: 'deepseek-v4.1-flash',
              'aria-invalid': modelsBad ? 'true' : undefined,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, models: event.target.value }));
                setDirty(true);
                setNote(null);
              },
            })),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-autopublish' }, t.form.autoPublish),
              h('span', { className: 'cnb2api-hint' }, t.form.autoPublishHint),
            ),
            h('input', {
              id: 'cnb2api-autopublish',
              type: 'checkbox',
              className: 'cnb2api-switch',
              role: 'switch',
              checked: general.autoPublish !== false,
              disabled: !writable,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, autoPublish: event.target.checked }));
                setDirty(true);
                setNote(null);
              },
            })),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-modelvision' }, t.form.modelVision),
              h('span', { className: 'cnb2api-hint' }, t.form.modelVisionHint),
            ),
            h('input', {
              id: 'cnb2api-modelvision',
              type: 'checkbox',
              className: 'cnb2api-switch',
              role: 'switch',
              checked: general.modelVision !== false,
              disabled: !writable,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, modelVision: event.target.checked }));
                setDirty(true);
                setNote(null);
              },
            })),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-modelreasoning' }, t.form.modelReasoning),
              h('span', { className: 'cnb2api-hint' }, t.form.modelReasoningHint),
            ),
            h('input', {
              id: 'cnb2api-modelreasoning',
              type: 'checkbox',
              className: 'cnb2api-switch',
              role: 'switch',
              checked: general.modelReasoning !== false,
              disabled: !writable,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, modelReasoning: event.target.checked }));
                setDirty(true);
                setNote(null);
              },
            })),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-autostart' }, t.form.autoStart),
              h('span', { className: 'cnb2api-hint' }, t.form.autoStartHint),
            ),
            h('input', {
              id: 'cnb2api-autostart',
              type: 'checkbox',
              className: 'cnb2api-switch',
              role: 'switch',
              checked: general.autoStart !== false,
              disabled: !writable,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, autoStart: event.target.checked }));
                setDirty(true);
                setNote(null);
              },
            })),

          // 悬浮球开关：纯浏览器偏好，点了立刻生效，不走「保存」
          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-orb-show' }, t.form.orb),
              h('span', { className: 'cnb2api-hint' }, t.form.orbHint),
            ),
            h('input', {
              id: 'cnb2api-orb-show',
              type: 'checkbox',
              className: 'cnb2api-switch',
              role: 'switch',
              checked: orb.value,
              onChange: (event) => (event.target.checked ? orb.show() : orb.hide()),
            })),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-locale' }, t.form.locale),
              h('span', { className: 'cnb2api-hint' }, t.form.localeHint),
            ),
            h('select', {
              id: 'cnb2api-locale',
              className: 'cnb2api-input cnb2api-input-num',
              value: general.locale,
              disabled: !writable,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, locale: event.target.value }));
                setDirty(true);
                setNote(null);
              },
            },
            h('option', { value: 'auto' }, t.form.localeAuto),
            h('option', { value: 'zh' }, '中文'),
            h('option', { value: 'en' }, 'English'))),
          ])),

        // 备份与还原：独立分组，不受「保存」影响（直接读写文件/网盘）
        foldGroup('backup', t.form.groupBackup, [

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-backup-scope' }, t.form.backupScope),
              h('span', { className: 'cnb2api-hint' }, t.form.backupMergeNote),
            ),
            h('select', {
              id: 'cnb2api-backup-scope',
              className: 'cnb2api-input cnb2api-input-host',
              value: backupScope,
              onChange: (event) => { setBackupScope(event.target.value); setBackupNote(null); },
            },
            h('option', { value: 'all' }, t.form.backupScopeAll),
            h('option', { value: 'accounts' }, t.form.backupScopeAccounts),
            h('option', { value: 'settings' }, t.form.backupScopeSettings))),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-backup-pass' }, t.form.backupPassword),
              h('span', { className: 'cnb2api-hint' }, t.form.backupPasswordHint),
            ),
            h('input', {
              id: 'cnb2api-backup-pass',
              className: 'cnb2api-input cnb2api-input-host',
              type: 'password',
              value: general.backupPassword || '',
              autoComplete: 'new-password',
              disabled: !writable,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, backupPassword: event.target.value }));
                setDirty(true); setNote(null); setBackupNote(null);
              },
            })),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('span', { className: 'cnb2api-setting-label' }, t.form.backupLocal),
            ),
            h('div', { className: 'cnb2api-keyrow' },
              h('button', {
                type: 'button',
                className: 'cnb2api-btn',
                'data-v': 'outline',
                disabled: !!backupBusy,
                onClick: exportToFile,
              }, backupBusy === 'export' ? t.form.backupWorking : t.form.backupExport),
              h('label', {
                className: 'cnb2api-btn',
                'data-v': 'outline',
                htmlFor: 'cnb2api-backup-file',
                style: { display: 'inline-flex', alignItems: 'center', cursor: 'pointer' },
              }, backupBusy === 'import' ? t.form.backupWorking : t.form.backupImport),
              h('input', {
                id: 'cnb2api-backup-file',
                type: 'file',
                accept: 'application/json,.json',
                style: { display: 'none' },
                onChange: importFromFile,
              }))),

          h('div', { className: 'cnb2api-setting cnb2api-setting-block' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-webdav-url' }, t.form.backupWebdav),
              h('span', { className: 'cnb2api-hint' }, t.form.backupWebdavUrlHint),
            ),
            h('div', { className: 'cnb2api-stack' },
              h('input', {
                id: 'cnb2api-webdav-url',
                className: 'cnb2api-input',
                type: 'url',
                value: general.webdavUrl || '',
                placeholder: 'https://dav.example.com/backups/',
                disabled: !writable,
                spellCheck: false,
                onChange: (event) => {
                  setGeneral((prev) => ({ ...prev, webdavUrl: event.target.value }));
                  setDirty(true); setNote(null);
                },
              }),
              h('div', { className: 'cnb2api-row', style: { flexDirection: 'row', gap: '8px' } },
                h('input', {
                  'aria-label': t.form.backupWebdavUser,
                  className: 'cnb2api-input',
                  type: 'text',
                  value: general.webdavUser || '',
                  placeholder: t.form.backupWebdavUser,
                  disabled: !writable,
                  spellCheck: false,
                  onChange: (event) => {
                    setGeneral((prev) => ({ ...prev, webdavUser: event.target.value }));
                    setDirty(true); setNote(null);
                  },
                }),
                h('input', {
                  'aria-label': t.form.backupWebdavPassword,
                  className: 'cnb2api-input',
                  type: 'password',
                  value: general.webdavPassword || '',
                  placeholder: t.form.backupWebdavPassword,
                  autoComplete: 'new-password',
                  disabled: !writable,
                  onChange: (event) => {
                    setGeneral((prev) => ({ ...prev, webdavPassword: event.target.value }));
                    setDirty(true); setNote(null);
                  },
                })),
              h('label', {
                className: 'cnb2api-toggle-row',
                style: { display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '12px' },
              },
                h('input', {
                  type: 'checkbox',
                  checked: general.autoBackup === true,
                  disabled: !writable,
                  onChange: (event) => {
                    setGeneral((prev) => ({ ...prev, autoBackup: event.target.checked }));
                    setDirty(true); setNote(null);
                  },
                }),
                h('span', { className: 'cnb2api-setting-label' }, t.form.backupAuto),
                h('span', { className: 'cnb2api-hint', style: { marginLeft: '2px' } }, t.form.backupAutoHint)),
              h('div', { className: 'cnb2api-keyrow' },
                h('button', {
                  type: 'button',
                  className: 'cnb2api-btn',
                  'data-v': 'outline',
                  disabled: !!backupBusy,
                  onClick: uploadToWebdav,
                }, backupBusy === 'upload' ? t.form.backupWorking : t.form.backupUpload),
                h('button', {
                  type: 'button',
                  className: 'cnb2api-btn',
                  'data-v': 'outline',
                  disabled: !!backupBusy,
                  onClick: downloadFromWebdav,
                }, backupBusy === 'download' ? t.form.backupWorking : t.form.backupDownload)))),

          h('div', { className: 'cnb2api-setting' },
            h('div', { className: 'cnb2api-setting-main' },
              h('label', { className: 'cnb2api-setting-label', htmlFor: 'cnb2api-auto-backup-hours' }, t.form.backupEvery),
              h('span', { className: 'cnb2api-hint' }, t.form.backupEveryHint),
            ),
            h('input', {
              id: 'cnb2api-auto-backup-hours',
              className: 'cnb2api-input cnb2api-input-num',
              type: 'number',
              min: 0,
              step: 1,
              value: general.autoBackupEveryHours,
              disabled: !writable,
              onChange: (event) => {
                setGeneral((prev) => ({ ...prev, autoBackupEveryHours: event.target.value }));
                setDirty(true); setNote(null);
              },
            })),

          statusData?.backup && statusData.backup.lastAt
            ? h('p', { className: 'cnb2api-hint' },
              `${t.form.backupLast} ${new Date(statusData.backup.lastAt).toLocaleString()} · ${statusData.backup.state}`
              + (statusData.backup.error ? ` · ${statusData.backup.error}` : ''))
            : null,

          // 备份操作自己的结果提示：与「保存」的 note 分开，避免相互覆盖
          backupNote
            ? h('p', { className: 'cnb2api-note', 'data-tone': backupNote.tone }, backupNote.text)
            : null,
        ]),

        // 全局设置底部也放一条保存栏：改完下面的设置就近保存，不用滚回顶部
        h('div', { className: 'cnb2api-foot' }, ...saveButtons('bottom')),

        h('p', { className: 'cnb2api-hint' }, t.form.secrets));
    }

    // ---------------------------------------------------------------- orb

    /** localStorage key of the orb visibility switch. */
    const ORB_VISIBLE_KEY = 'cnb2api:orb-visible';
    /** Same-tab change notification; `storage` events only fire across tabs. */
    const ORB_EVENT = 'cnb2api:orb-visible-change';

    /** Read the orb switch; absent means on. */
    function readOrbVisible() {
      try {
        return localStorage.getItem(ORB_VISIBLE_KEY) !== '0';
      } catch {
        return true;
      }
    }

    /** Write the orb switch and notify listeners in this tab. */
    function writeOrbVisible(visible) {
      try {
        localStorage.setItem(ORB_VISIBLE_KEY, visible ? '1' : '0');
      } catch { /* 存储不可用时只在本次会话生效 */ }
      window.dispatchEvent(new CustomEvent(ORB_EVENT, { detail: visible }));
    }

    /** Live orb visibility, shared by the orb and the form's switch. */
    function useOrbVisibility() {
      const [value, setValue] = useState(readOrbVisible);
      useEffect(() => {
        const sync = () => setValue(readOrbVisible());
        window.addEventListener(ORB_EVENT, sync);
        window.addEventListener('storage', sync);
        return () => {
          window.removeEventListener(ORB_EVENT, sync);
          window.removeEventListener('storage', sync);
        };
      }, []);
      return {
        value,
        show: () => { writeOrbVisible(true); setValue(true); },
        hide: () => { writeOrbVisible(false); setValue(false); },
      };
    }

    /** Where the orb sits when the user has not dragged it. */
    const ORB_POSITION_KEY = 'cnb2api:orb-v2';
    const ORB_SIZE = 44;
    const ORB_MARGIN = 16;

    /**
     * Keep a point inside the window, leaving room for the orb itself.
     * @param {{x: number, y: number}} point - requested top-left.
     * @returns {{x: number, y: number}} clamped point.
     */
    function clampOrb(point) {
      const width = window.innerWidth || 0;
      const height = window.innerHeight || 0;
      let x = Math.min(Math.max(ORB_MARGIN, point.x), Math.max(ORB_MARGIN, width - ORB_SIZE - ORB_MARGIN));
      let y = Math.min(Math.max(ORB_MARGIN, point.y), Math.max(ORB_MARGIN, height - ORB_SIZE - ORB_MARGIN));
      // 整条顶部都是标题栏/系统控制区（macOS 红黄绿、Windows 最小化/最大化/关闭）。
      // 球一旦进入，原生窗口会吞掉 pointer 事件 —— 表现为「球拖不动」，
      // 同时按钮也被挡住。所以不论横向在哪，只要落在顶部带就推到它下方。
      // 不依赖 UA 探测，跨平台一致。
      const TITLEBAR_H = 80;
      // 矮窗口时上界比标题栏还低，禁区不能把球推到窗口外
      const upper = Math.max(ORB_MARGIN, height - ORB_SIZE - ORB_MARGIN);
      const keepOut = Math.min(TITLEBAR_H + ORB_MARGIN, upper);
      if (y < keepOut) y = keepOut;
      // 落到整像素：半像素定位会让卡片的浅色小字在亮色下发虚
      return { x: Math.round(x), y: Math.round(y) };
    }

    /** Read the saved orb position, or the default (bottom-right). */
    function initialOrbPoint() {
      try {
        const saved = JSON.parse(localStorage.getItem(ORB_POSITION_KEY) || 'null');
        if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) return clampOrb(saved);
      } catch { /* 存储不可用就用默认位置 */ }
      return clampOrb({
        x: (window.innerWidth || 1200) - ORB_SIZE - ORB_MARGIN,
        y: (window.innerHeight || 800) - ORB_SIZE - ORB_MARGIN,
      });
    }

    /**
     * Ring progress used by the floating ball.
     *
     * The ball answers one question at a glance — "how much of the quota is
     * gone?" — so it shows a single arc rather than a number. The number stays
     * in the tooltip and in the expanded card, where there is room for it.
     *
     * Aggregates across accounts by summing used and total (quota is per
     * organisation, so several accounts in one org would double-count; the
     * result is labelled as an aggregate, never per account).
     * @param {object} props - ring props.
     * @returns {object} svg element.
     */
    function Ring({ percent, tone, size = 44 }) {
      const stroke = 4;
      // 半径留 1px：描边落在 viewBox 内不被裁掉半条
      const radius = (size - stroke) / 2 - 1;
      const circumference = 2 * Math.PI * radius;
      const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
      const dash = (clamped / 100) * circumference;
      return h('svg', {
        width: size, height: size, viewBox: `0 0 ${size} ${size}`,
        className: 'cnb2api-ring', 'data-tone': tone, 'aria-hidden': 'true',
      },
        h('circle', {
          className: 'cnb2api-ring-track', cx: size / 2, cy: size / 2, r: radius,
          fill: 'none', strokeWidth: stroke,
        }),
        h('circle', {
          className: 'cnb2api-ring-fill', cx: size / 2, cy: size / 2, r: radius,
          fill: 'none', strokeWidth: stroke,
          // butt 端帽：避免 round 在小尺寸甩出圆头看着像画错一截
          strokeLinecap: 'butt',
          strokeDasharray: `${dash} ${circumference}`,
          transform: `rotate(-90 ${size / 2} ${size / 2})`,
        }));
    }

    /**
     * The floating ball.
     *
     * Lives in `shell.overlay`, the frame-wide layer above every column that is
     * click-through by default — so the orb opts back into pointer events and
     * never blocks the app underneath. It answers one question at a glance
     * ("is the gateway usable right now?") without opening the Plugins page.
     *
     * Drag: a pointer down that moves more than a few pixels is a drag and is
     * saved; a press that does not move is a click and opens the summary. The
     * threshold exists because a plain click also fires after a tiny drag.
     */
    /**
     * 当前是否运行在 dsh-Go 的网页壳里。
     *
     * dsh-Go 注入 `window.__dshGoBridge`，岛模式地址还带 `#dsh-go-island=`。
     * 都没有就是普通桌面 DSH（外壳 API 可用），此时不能吞掉「打开插件页」。
     * @returns {boolean} 在 dsh-Go 内为 true。
     */
    function hvIsDshGo() {
      if (typeof window === 'undefined') return false;
      try {
        if (window.__dshGoBridge) return true;
        return String(window.location?.hash || '').includes('dsh-go-island=');
      } catch {
        return false;
      }
    }

    function Orb({ onOpen }) {
      const visibility = useOrbVisibility();
      const visible = visibility.value;
      // 悬浮球收起时不再每 12 秒查一次状态：省请求，也让后台安静
      const { phase, data, reload } = useSnapshot(visible);
      const t = table(data?.locale);
      const [point, setPoint] = useState(initialOrbPoint);
      const pointRef = useRef(point);
      pointRef.current = point;
      // 拖动会话：防重入、记最后一帧位置、供卸载时清理监听
      const dragSession = useRef(null);
      const [open, setOpen] = useState(false);
      const [busy, setBusy] = useState(null);
      const [note, setNote] = useState(null);

      // 无障碍：卡片打开时按 Esc 关闭（仅浏览器环境挂监听；测试/无 DOM 环境跳过）
      useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined;
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [open]);

      // 焦点管理：卡片打开时把焦点移入并做简单焦点陷阱，关闭时还原（仅浏览器环境）
      useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined;
        const card = document.querySelector('.cnb2api-orb-card');
        const previous = (typeof document.activeElement !== 'undefined') ? document.activeElement : null;
        if (card && typeof card.focus === 'function') card.focus();
        const onKey = (event) => {
          if (event.key !== 'Tab' || !card) return;
          const items = card.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
          if (items.length === 0) return;
          const first = items[0];
          const last = items[items.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        };
        document.addEventListener('keydown', onKey);
        return () => {
          document.removeEventListener('keydown', onKey);
          if (previous && typeof previous.focus === 'function') previous.focus();
        };
      }, [open]);

      // 用户调整 DSH 窗口大小后，把球重新夹回可视区：否则停在旧坐标上，
      // 窗口缩小后球就跑到窗口外/被挡住，看不见也点不到。
      useEffect(() => {
        const onResize = () => setPoint((prev) => clampOrb(prev));
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
      }, []);

      const accounts = data?.accounts || [];
      // 球面显示「最卡住的那一环」：异常 > 无额 > 掉线 > 停止 > 未知 > 可用
      const worst = ['misconfigured', 'noCredit', 'unreachable', 'stopped', 'absent', 'starting', 'unknown', 'ready']
        .find((state) => accounts.some((account) => account.state === state));
      const tone = !data?.configured ? 'error'
        : worst === 'ready' || worst === undefined ? 'ok'
          : worst === 'noCredit' || worst === 'starting' ? 'warn'
            : worst === 'misconfigured' ? 'error' : 'muted';
      const badgeText = !data?.configured ? t.badge.error : (t.badge[accounts.find((a) => a.state === worst)?.badge] || t.badge.unknown);

      // 总额度使用率：consumed（已用 + 冻结）对总额。
      // 冻结那一刻就已经不可用了，只算 used 会让球面严重低估消耗。
      // 只统计拿得到额度的账号；一个都没有时不画弧，也不谎报 0%。
      let consumed = 0;
      let total = 0;
      for (const account of accounts) {
        const credit = account.credit;
        if (!credit || credit.unavailable) continue;
        consumed += Number(credit.consumed ?? credit.used) || 0;
        total += Number(credit.total) || 0;
      }
      const percent = total > 0 ? Math.min(100, (consumed / total) * 100) : null;
      const tooltip = percent === null
        ? `${t.panel.title} · ${badgeText}`
        : `${t.orb.used} ${Math.floor(percent)}% · ${formatNum(consumed)} / ${formatNum(total)} cr`;

      const start = async (label) => {
        setBusy(label);
        setNote(null);
        try {
          const response = await fetch(`/cnb2api/start?account=${encodeURIComponent(label)}`, {
            method: 'POST',
            // 带 application/json：Host 用它挡住跨域盲发（CSRF）；内容为空即可
            headers: { 'content-type': 'application/json' },
            body: '{}',
          });
          const body = await response.json().catch(() => ({}));
          setNote(response.ok && body.ok !== false
            ? { tone: 'ok', text: t.panel.started }
            : { tone: 'error', text: `${t.panel.startFailed} · ${body.reason || `HTTP ${response.status}`}` });
        } catch (error) {
          setNote({ tone: 'error', text: `${t.panel.startFailed} · ${error?.message || error}` });
        } finally {
          setBusy(null);
          reload();
        }
      };

      // 拖动：在 document 上监听 move/up，而不是靠 setPointerCapture。
      // Electron 的自定义标题栏会吞掉 pointer capture，球一旦靠近顶部就再也收不到
      // move 事件 —— 表现为「拖不动、点不动」。全局监听不受此影响。
      // 把当前会话的全局监听一次性摘掉（重入/抬起/卸载共用）
      const detachDrag = () => {
        const session = dragSession.current;
        if (!session) return;
        document.removeEventListener('pointermove', session.onMove);
        document.removeEventListener('pointerup', session.onUp);
        document.removeEventListener('pointercancel', session.onUp);
        dragSession.current = null;
      };

      const onPointerDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return;
        // 已有会话（双指/触摸+鼠标）先清掉旧的，避免两套监听互相 toggle 打开状态
        detachDrag();
        const origin = { ...pointRef.current };
        let last = origin;
        let moved = false;
        const onMove = (move) => {
          if (move.pointerId !== undefined && move.pointerId !== event.pointerId) return;
          const dx = move.clientX - event.clientX;
          const dy = move.clientY - event.clientY;
          if (!moved && Math.hypot(dx, dy) < 4) return;
          moved = true;
          last = clampOrb({ x: origin.x + dx, y: origin.y + dy });
          setPoint(last);
        };
        const onUp = (up) => {
          if (up && up.pointerId !== undefined && up.pointerId !== event.pointerId) return;
          detachDrag();
          if (moved) {
            // 落最后一帧，不依赖可能落后一帧的 pointRef
            try { localStorage.setItem(ORB_POSITION_KEY, JSON.stringify(last)); } catch { /* 忽略 */ }
          } else {
            setOpen((prev) => !prev);
          }
        };
        dragSession.current = { onMove, onUp };
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
        document.addEventListener('pointercancel', onUp);
      };

      // 组件在拖动中被卸载（插件重载/profile 切换）时兜底摘监听
      useEffect(() => () => detachDrag(), []);

      // 所有 hook 必须在这行之前调用完毕；隐藏悬浮球时只是不渲染，不能少跑 hook。
      if (!visible) return null;

      const style = { left: `${point.x}px`, top: `${point.y}px` };

      // 卡片弹出方向：按球在窗口里的位置选空间更大的一侧，避免贴边时弹到窗口外被遮挡。
      const CARD_GAP = 8;
      const CARD_W = 320;
      const viewportW = window.innerWidth || 1200;
      const viewportH = window.innerHeight || 800;
      const spaceRight = viewportW - (point.x + ORB_SIZE) - ORB_MARGIN;
      const spaceLeft = point.x - ORB_MARGIN;
      const spaceBelow = viewportH - (point.y + ORB_SIZE) - ORB_MARGIN;
      const spaceAbove = point.y - ORB_MARGIN;
      // 够宽就放右边；不够则在左右中选空间大的一边
      const cardRight = spaceRight >= CARD_W + CARD_GAP || spaceRight >= spaceLeft;
      // 够高就放下面；不够则在上下中选空间大的一边（向下优先，符合直觉）
      const cardBelow = spaceBelow >= viewportH * 0.6 || spaceBelow >= spaceAbove;
      const cardWidth = Math.max(240, Math.min(CARD_W, (cardRight ? spaceRight : spaceLeft) - CARD_GAP));
      const cardHeight = Math.max(180, Math.min(viewportH * 0.6,
        (cardBelow ? spaceBelow : spaceAbove) - CARD_GAP));
      const cardStyle = {
        left: cardRight ? `${ORB_SIZE + CARD_GAP}px` : 'auto',
        right: cardRight ? 'auto' : `${ORB_SIZE + CARD_GAP}px`,
        top: cardBelow ? `${ORB_SIZE + CARD_GAP}px` : 'auto',
        bottom: cardBelow ? 'auto' : `${ORB_SIZE + CARD_GAP}px`,
        width: `${cardWidth}px`,
        maxHeight: `${cardHeight}px`,
      };

      return h('div', { className: 'cnb2api-orb-wrap', style },
        h('button', {
          type: 'button',
          className: 'cnb2api-orb',
          'data-tone': tone,
          'aria-label': tooltip,
          'aria-expanded': open ? 'true' : 'false',
          title: tooltip,
          onPointerDown,
          // 键盘可达：Enter/Space 打开/关闭卡片（拖动走 pointer 事件，不受影响）
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              setOpen((prev) => !prev);
            }
          },
        },
          h(Ring, { percent: percent === null ? 0 : percent, tone, size: ORB_SIZE }),
          h('span', { className: 'cnb2api-orb-text' },
            // 球面只有 44px，两位小数塞不下也读不出。但也不能四舍五入 ——
            // 98.35 会进位成 100%，看起来像已经用尽。未到 100 一律向下取整。
            percent === null ? '—' : `${Math.floor(percent)}%`),
          h('span', { className: 'cnb2api-orb-dot', 'data-tone': tone })),

        open
          ? h('div', {
            className: 'cnb2api-orb-card', role: 'dialog', 'aria-modal': 'true', tabIndex: -1, 'aria-label': t.panel.title,
            style: cardStyle,
          },
            h('div', { className: 'cnb2api-head' },
              h('h3', { className: 'cnb2api-title' }, t.panel.title),
              h('button', {
                className: 'cnb2api-btn cnb2api-btn-icon',
                title: t.panel.refresh,
                'aria-label': t.panel.refresh,
                onClick: reload,
              }, h('span', { className: 'cnb2api-icon', 'aria-hidden': 'true' }, '↻')),
              h('button', {
                className: 'cnb2api-btn cnb2api-btn-icon',
                title: t.orb.close,
                'aria-label': t.orb.close,
                onClick: () => setOpen(false),
              }, h('span', { className: 'cnb2api-icon', 'aria-hidden': 'true' }, '×'))),

            // 总览摘要：可用 X/共 N · 冷却 · 距月末 N 天（小空间里最有用）
            data?.configured
              ? (() => {
                const accs = data.accounts || [];
                const usableN = accs.filter((a) => a.usable !== false).length;
                const coolN = accs.filter((a) => a.cooling && Number(a.cooling.remainingMs) > 0).length;
                const dl = data.period && data.period.daysLeft;
                return h('p', { className: 'cnb2api-orb-summary' },
                  `${t.panel.healthUsable} ${usableN}/${accs.length}`
                  + (coolN > 0 ? ` · ${t.panel.healthCooling} ${coolN}` : '')
                  + (dl != null ? ` · ${t.panel.briefMonthEnd} ${dl} ${t.panel.briefDay}` : ''));
              })()
              : null,

            // 只有这一块滚动：标题栏和底部按钮都留在原地，
            // 否则滚到底就找不到关闭按钮了。
            h('div', { className: 'cnb2api-orb-list' },
              phase === 'error'
                ? h('p', { className: 'cnb2api-note', 'data-tone': 'error' }, t.panel.failed)
                : !data?.configured
                  ? h('p', { className: 'cnb2api-note' }, t.panel.empty)
                  // 和插件页用同一个组件。之前这里是一份手写的重复实现，
                  // 结果它显示的分子是「可用」而不是「已用」（0 / 1166），
                  // 而且错过了后面几版的样式改动 —— 两套卡片必然走散。
                  : accounts.map((account) => h(AccountRow, {
                    key: account.label,
                    account,
                    t,
                    compact: true,
                    busy,
                    onStart: start,
                  })),
              note ? h('p', { className: 'cnb2api-note', 'data-tone': note.tone }, note.text) : null),
            // dsh-Go 里没有 DSH 外壳的 pluginNavigation/openPanel，没法「打开插件页」；
            // 这时改成一句提示（App 自带「设置 → 插件」入口），不留一个点了没反应的按钮。
            // 桌面 DSH 行为不变。
            //
            // 判定 dsh-Go：`window.__dshGoBridge`（dsh-go-bridge 在所有 dsh-Go 页面注入）
            // 或岛模式地址的 `#dsh-go-island=`。不用 `__dshGoIsland`：它的注入类型不稳定，
            // 真值判断可能在桌面 DSH 上误判、把「打开插件页」按钮吞掉。
            hvIsDshGo()
              ? h('p', { className: 'cnb2api-note cnb2api-orb-open-hint' }, t.orb.openInApp)
              : h('button', {
                className: 'cnb2api-btn cnb2api-orb-open',
                'data-v': 'outline',
                onClick: onOpen,
              }, t.orb.openDetails))
          : null);
    }

    // ---------------------------------------------------------------- wiring

    return {
      // `configForms` 只在 DSH ≥ 0.1.7-rc.1 存在（更早的版本没有这个服务）。
      // 它必须从 inject 里拿掉，否则旧版页面上整个客户端插件都不会激活：
      // 缺少时只是不注册配置表单，状态面板与悬浮球照常工作。
      inject: ['slots'],
      apply(ctx) {
        useStyles(ctx);

        /**
         * Switch the central panel through the layout service.
         *
         * Not a URL change: the settings and plugin pages are main panels inside one
         * page app, so assigning `location` leaves the app and shows a blank screen.
         * Optional: a profile without the layout service simply keeps the current
         * panel instead of navigating into nothing.
         * @param {string} panelId - registered main-panel key.
         */
        const openPanel = (panelId) => {
          // 只能用 ctx.get()：Cordis 的 Context 是个 Proxy，访问**没有 inject**
          // 的服务属性会抛 `cannot get property "x" without inject`。
          // `ctx.get(name)` 是唯一「不需要 inject」的安全读法，服务不存在时返回
          // undefined。写成 `ctx.get?.('layout') ?? ctx.layout` 的话，缺服务时
          // 会去读 ctx.layout 并当场抛错 —— 正是想避免的那种崩溃。
          const layout = ctx.get?.('layout');
          if (!layout?.selectPanel) {
            // 没有布局服务时不要假装成功：告诉用户自己去点哪里
            console.warn('[cnb2api] 这个 profile 没有 layout 服务，无法切换到插件页');
            return;
          }
          try {
            layout.selectPanel(panelId);
          } catch (error) {
            // 面板没注册（例如插件管理器未加载）时保持原地，不白屏；
            // 但要留下痕迹，否则"点了没反应"无从查起
            console.warn(`[cnb2api] 切换到 "${panelId}" 面板失败：${error?.message || error}`);
          }
        };

        /**
         * 打开「本插件」的详情页。
         *
         * 插件管理器通过 `ctx.reflect.provide('pluginNavigation', { openBundle })` 暴露了
         * 一个能定位到具体包详情的服务：`openBundle(包名)` 会切到插件面板并选中该包的详情，
         * 而不是停在插件列表。拿不到它时退回插件面板（旧的 openPanel('plugins')）。
         */
        const openPluginDetail = () => {
          const nav = ctx.get?.('pluginNavigation');
          if (nav?.openBundle) {
            try { nav.openBundle(PACKAGE); return; } catch (error) {
              console.warn(`[cnb2api] 打开插件详情失败：${error?.message || error}`);
            }
          }
          openPanel('plugins');
        };

        // Floating ball: frame-wide overlay, above every column. Entries here must
        // opt into pointer events themselves — the layer is click-through — so the
        // orb only ever covers its own 44px.
        //
        // The switch lives in `localStorage` rather than the Host config: it is a
        // per-browser display preference, and a Host round-trip would mean the orb
        // disappears a second after the click. The config form exposes the same
        // switch so it can be turned back on from the plugin page.
        // apply() 里不能调 hook（它不在任何组件的渲染期里）。订阅与状态都放进
        // Orb 内部，这里只给一个「点开后去哪」的回调。
        // 悬浮球只在**桌面 DSH** 注册。
        // dsh-go 里它在窄屏/岛上会被裁切、遮挡、难以点按（网页版也一样），
        // 而 dsh-go 已有原生「状态条 / 面板」，网页版也有插件页顶部的状态面板，
        // 足够查看额度，所以 dsh-go 里不再显示悬浮球。
        if (!hvIsDshGo()) {
          ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay',
            id: 'cnb2api-orb',
            order: 20,
          }, () => h(Orb, {
            onOpen: () => openPluginDetail(),
          })));
        }

        // 配置只有一个入口：**插件详情页**（plugins.bundle.config，key = 包名）。
        //
        // 不再注册 plugins.row.config：那会把设置放进「包含的组件 → cnb2api」，
        // 用户得先进组件才能配；而且行标题会变成可点入口，多一套重复的表单。
        // 也不注册 plugins.detail.actions 的「配置」按钮：人都已经在详情页、
        // 表单就在眼前，再放一个按钮只会让人以为要跳转。
        //
        // `configForms` 在旧版 DSH（< 0.1.7-rc.1）不存在：那时不注册这个插槽，
        // 配置仍可改 `cordis.patch.yml`，而不是让整个插件加载失败。
        //
        // 必须只用 ctx.get()：Cordis 是 Proxy，`ctx.configForms` 在未 inject 时
        // 会抛 `cannot get property "configForms" without inject`。曾经写成
        // `ctx.get?.('configForms') ?? ctx.configForms` —— 服务缺失时兜底那一半
        // 正好抛错，把「优雅降级」变成「整个客户端插件不激活」。
        const configForms = ctx.get?.('configForms');
        if (configForms?.get) {
          const form = configForms.get(ENTRY);
          // 「工作区状态」与配置表单一起渲染：配置表单所在的插槽在「包含的组件」之前，
          // 状态也随之到前面，不再单独占详情页底部。view==='status' 只用于隔离渲染
          // 状态面板本身（测试与内部复用），宿主只用 'page' / 'summary'。
          ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
            name: 'plugins.bundle.config',
            key: PACKAGE,
          }, ({ view }) => {
            if (view === 'summary') return table((form?.getSnapshot?.()?.value || {}).locale).form.title;
            if (view === 'status') return h(StatusPanel, null);
            return h(ConfigForm, { form });
          }));
        } else {
          // 旧版 DSH 没有 configForms：配置表单不可用，但只读的状态面板仍要能看 ——
          // 退回详情区块（此时没有配置表单，不会重复）。
          ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({
            name: 'plugins.detail.section',
            id: 'cnb2api-status',
            order: 10,
          }, ({ subject }) => {
            if (subject?.kind !== 'bundle' && subject?.kind !== 'row') return null;
            if (subject.pkg?.name !== PACKAGE) return null;
            return h(StatusPanel, null);
          }));
        }

      },
    };
  },
});
