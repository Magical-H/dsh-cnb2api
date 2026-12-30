// dsh-cnb2api — 在 DSH 里使用自己 CNB 工作区的 cnb2api 网关。
//
// 解决的问题只有一个：**工作区地址会变，而且工作区会被停掉**。
// 平台每次重启工作区都换一个随机子域，停掉后不再响应；插件在后台盯住这两件事。
//
// 落点（都在插件详情页与工具里，不占对话区）：
//   · 工具      cnb2api_status / cnb2api_start / cnb2api_quota
//   · 路由      GET  /cnb2api/status      界面读的只读快照
//               POST /cnb2api/start       界面上的「启动」按钮
//   · 网关      独立端口（默认 41729）的 OpenAI 兼容端点，地址永不改变；
//               同时把基址/密钥/模型写进「设置 → 模型」的官方供应商
//   · 界面      plugins.bundle.config     插件详情页里的配置表单
//               plugins.detail.section    同一页里的状态区块
//               shell.overlay             可拖动的悬浮球
//
// 结构上刻意分成四层，各管一段，互不越界：
//   lib/address.mjs  字符串变换（地址、打码、仓库）
//   lib/quota.mjs    额度账目（三个接口 → 一笔账）
//   lib/state.mjs    事实 → 状态码/徽标
//   lib/monitor.mjs  一个账号的巡检与启动
//   lib/gateway.mjs  固定端口网关：鉴权、流式转发、故障转移
//   lib/publish.mjs  把网关写进官方供应商配置
//   lib/index.mjs    本文件：把上面几层接到 DSH 上

import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { API_BASE, createClient, explainScopes } from './cnb.mjs';
import { randomBytes } from 'node:crypto';
import { Monitor, fingerprint } from './monitor.mjs';
import { actionOf, badgeOf, detailParts, lifecycleOf, stateOf } from './state.mjs';
import { consumption, describeBonus, formatAmount, monthPeriod, noticeVars, remainPercentOf, renderNotice, settleQuota } from './quota.mjs';
import { explainUpstreamStatus } from './upstream.mjs';
import { isOrgName, orgOf, parseRepo } from './address.mjs';
import { TEXT } from './text.mjs';
import { createGateway, DEFAULT_HOST, DEFAULT_PORT, isLoopbackHost } from './gateway.mjs';
import { availabilityOf, canServe, creditStateOf, modelsOf, pickByRouting } from './models.mjs';
import { publish, routeProfile, ROUTE_ID as PUBLISHED_ROUTE } from './publish.mjs';
import { buildBackup, mergeAccounts, parseBackup, SCOPE } from './backup.mjs';
import { davGet, davPut } from './webdav.mjs';
import { attachDshGo } from './dshgo.mjs';

export const name = 'cnb2api';
// 不再 inject 'llm'：插件不实现协议层了，只发布一条官方供应商配置。
export const inject = ['tools', 'webServer'];

const TAG = '[cnb2api]';
/** 余额警戒线的缺省值：可用低于 5% 时提示。 */
const LOW_CREDIT_DEFAULT = 5;
/** 余额保底线的缺省值：可用低于 1% 时停止使用该账号。 */
const CREDIT_FLOOR_DEFAULT = 1;
/** 账号选择策略；非法值回退 credit。 */
const ROUTING_MODES = ['credit', 'order', 'roundRobin'];
/** 被限流时的处理；非法值回退 switch。 */
const ON_RATE_LIMIT_MODES = ['switch', 'stay'];
const BASE = '/cnb2api';

const RECENT_LOGS = [];
const log = (line) => {
  const text = String(line);
  console.error(`${TAG} ${text}`);
  RECENT_LOGS.push({ time: new Date().toISOString(), text, level: /失败|错误|error|fail/i.test(text) ? 'warn' : 'info' });
  if (RECENT_LOGS.length > 200) RECENT_LOGS.splice(0, RECENT_LOGS.length - 200);
};

/**
 * 插件配置。
 *
 * `accounts` 与全局项都标了 `.volatile()`：设置页只接受 volatile 字段的写入
 * （非 volatile 字段写入会让宿主重启整条 entry，settings 层直接拒绝）。
 * 代价是 volatile 写入不重启 entry，所以这里靠 {@link reconcile} 盯住配置变化。
 */
export const Config = z.object({
  accounts: z.array(z.object({
    // repo 放第一位：dsh-Go 的对象列表用「第一个非空字符串」当条目标题，避免显示成令牌。
    repo: z.string().required().i18n({ zh: '组织/仓库', en: 'Repository' }),
    token: z.string().required().i18n({ zh: '访问令牌', en: 'Access token' }),
    proxyKey: z.string().i18n({ zh: 'PROXY_KEY', en: 'PROXY_KEY' }),
    branch: z.string().i18n({ zh: '分支', en: 'Branch' }),
    port: z.natural().i18n({ zh: '端口', en: 'Port' }),
    model: z.string().default('').i18n({ zh: '默认模型', en: 'Default model' }),
    availableModels: z.array(z.string()).default([]).i18n({ zh: '可用模型', en: 'Available models' }),
    modelTotal: z.natural().default(0).i18n({ zh: '模型总数', en: 'Model total' }),
    modelsCheckedAt: z.natural().default(0).i18n({ zh: '模型检查时间', en: 'Models checked at' }),
    creditSamples: z.string().default('').i18n({ zh: '用量采样', en: 'Credit samples' }),
  })).default([]).volatile()
    .i18n({ zh: '账号', en: 'Accounts' }),
  apiBase: z.string().default(API_BASE).volatile()
    .i18n({ zh: 'CNB API 地址', en: 'API base' }),
  branch: z.string().default('main').volatile()
    .i18n({ zh: '默认分支', en: 'Default branch' }),
  port: z.natural().default(9001).volatile()
    .i18n({ zh: '默认网关端口', en: 'Default port' }),
  checkSeconds: z.natural().min(30).default(120).volatile()
    .i18n({ zh: '巡检间隔', en: 'Poll interval' }),
  autoStart: z.boolean().default(true).volatile()
    .i18n({ zh: '自动启动', en: 'Auto-start' }),
  locale: z.union([
    z.const('auto').i18n({ zh: '跟随界面', en: 'Follow UI' }),
    z.const('zh').i18n({ zh: '中文', en: '中文' }),
    z.const('en').i18n({ zh: 'English', en: 'English' }),
  ]).default('auto').volatile()
    .i18n({ zh: '界面语言', en: 'Language' }),
  models: z.string().default('deepseek-v4.1-flash').volatile()
    .i18n({ zh: '模型清单', en: 'Models' }),
  modelVision: z.boolean().default(true).volatile()
    .i18n({ zh: '模型支持图片', en: 'Image input' }),
  modelReasoning: z.boolean().default(true).volatile()
    .i18n({ zh: '模型支持思考强度', en: 'Reasoning effort' }),
  gatewayHost: z.string().default(DEFAULT_HOST).volatile()
    .i18n({ zh: '监听地址', en: 'Listen address' }),
  gatewayPort: z.natural().default(DEFAULT_PORT).volatile()
    .i18n({ zh: '监听端口', en: 'Listen port' }),
  gatewayKey: z.string().default('').volatile()
    .i18n({ zh: '访问密钥', en: 'Access key' }),
  autoPublish: z.boolean().default(true).volatile()
    .i18n({ zh: '自动接入', en: 'Auto-publish' }),
  lowCreditPercent: z.natural().max(100).default(5).volatile()
    .i18n({ zh: '余额警戒线', en: 'Low-credit line' }),
  creditFloorPercent: z.natural().max(100).default(1).volatile()
    .i18n({ zh: '余额保底线', en: 'Credit floor' }),
  routing: z.union([
    z.const('credit').i18n({ zh: '额度优先', en: 'Credit first' }),
    z.const('order').i18n({ zh: '按顺序', en: 'In order' }),
    z.const('roundRobin').i18n({ zh: '轮流', en: 'Round-robin' }),
  ]).default('credit').volatile()
    .i18n({ zh: '账号选择策略', en: 'Account selection' }),
  onRateLimit: z.union([
    z.const('switch').i18n({ zh: '换账号', en: 'Switch account' }),
    z.const('stay').i18n({ zh: '保持原位', en: 'Stay put' }),
  ]).default('switch').volatile()
    .i18n({ zh: '被限流时', en: 'On rate limit' }),
  webdavUrl: z.string().default('').volatile()
    .i18n({ zh: 'WebDAV 地址', en: 'WebDAV URL' }),
  webdavUser: z.string().default('').volatile()
    .i18n({ zh: 'WebDAV 用户名', en: 'WebDAV user' }),
  webdavPassword: z.string().default('').volatile()
    .i18n({ zh: 'WebDAV 密码', en: 'WebDAV password' }),
  autoBackup: z.boolean().default(false).volatile()
    .i18n({ zh: '自动备份', en: 'Auto backup' }),
  autoBackupEveryHours: z.natural().default(0).volatile()
    .i18n({ zh: '定时备份间隔', en: 'Backup interval' }),
  backupPassword: z.string().default('').volatile()
    .i18n({ zh: '备份加密口令', en: 'Backup passphrase' }),
  lowCreditMessage: z.string().default('').volatile()
    .i18n({ zh: '余额不足提示', en: 'Low-credit message' }),
}).hidden();

/**
 * 拆开 volatile 视图，拿到普通值。
 * @param {unknown} value - 可能是 volatile 视图。
 * @returns {unknown} 普通值。
 */
function unwrap(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
}

/**
 * 取有限数值；缺失 / 非法时才用兜底。
 *
 * 0 是合法值（例如保底线设 0 表示不设保底），不能像 `Number(x) || fallback`
 * 那样被吞掉 —— 只有 null / undefined / 空串 / NaN / Infinity 才退回兜底。
 * @param {unknown} value - 可能是 volatile 视图或原始值。
 * @param {number} fallback - 兜底值。
 * @returns {number} 数值。
 */
function finiteOr(value, fallback) {
  const raw = unwrap(value);
  if (raw === null || raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * 读当前设置。
 * @param {object} config - 行的配置。
 * @returns {object} 普通值设置。
 */
function readSettings(config) {
  return {
    apiBase: String(unwrap(config?.apiBase) ?? API_BASE),
    branch: String(unwrap(config?.branch) ?? '') || 'main',
    port: finiteOr(config?.port, 9001),
    checkSeconds: finiteOr(config?.checkSeconds, 120),
    autoStart: unwrap(config?.autoStart) !== false,
    locale: String(unwrap(config?.locale) ?? 'auto'),
    models: String(unwrap(config?.models) ?? ''),
    modelVision: unwrap(config?.modelVision) !== false,
    modelReasoning: unwrap(config?.modelReasoning) !== false,
    gatewayHost: String(unwrap(config?.gatewayHost) ?? '') || DEFAULT_HOST,
    // 0 是合法值（让内核分配端口），finiteOr 会保留 0、只对缺失兜底
    gatewayPort: finiteOr(config?.gatewayPort, DEFAULT_PORT),
    gatewayKey: String(unwrap(config?.gatewayKey) ?? ''),
    autoPublish: unwrap(config?.autoPublish) !== false,
    lowCreditPercent: Math.min(100, Math.max(0, finiteOr(config?.lowCreditPercent, LOW_CREDIT_DEFAULT))),
    lowCreditMessage: String(unwrap(config?.lowCreditMessage) ?? ''),
    webdavUrl: String(unwrap(config?.webdavUrl) ?? ''),
    webdavUser: String(unwrap(config?.webdavUser) ?? ''),
    webdavPassword: String(unwrap(config?.webdavPassword) ?? ''),
    autoBackup: unwrap(config?.autoBackup) === true,
    autoBackupEveryHours: Math.max(0, finiteOr(config?.autoBackupEveryHours, 0)),
    backupPassword: String(unwrap(config?.backupPassword) ?? ''),
    creditFloorPercent: Math.min(100, Math.max(0, finiteOr(config?.creditFloorPercent, CREDIT_FLOOR_DEFAULT))),
    routing: (() => { const v = String(unwrap(config?.routing) ?? 'credit'); return ROUTING_MODES.includes(v) ? v : 'credit'; })(),
    onRateLimit: (() => { const v = String(unwrap(config?.onRateLimit) ?? 'switch'); return ON_RATE_LIMIT_MODES.includes(v) ? v : 'switch'; })(),
  };
}

/**
 * 读当前账号列表，顺带归一仓库写法。
 * @param {object} config - 行的配置。
 * @returns {object[]} 账号（token/repo/proxyKey/branch/port）。
 */
function readAccounts(config) {
  const list = unwrap(config?.accounts);
  if (!Array.isArray(list)) return [];
  return list
    .filter((row) => row && typeof row === 'object')
    .map((row) => ({
      token: String(row.token || '').trim(),
      repo: parseRepo(row.repo),
      proxyKey: String(row.proxyKey || '').trim(),
      branch: String(row.branch || '').trim(),
      port: Number(row.port) || 0,
      model: String(row.model || '').trim(),
      availableModels: Array.isArray(row.availableModels) ? row.availableModels.map((x) => String(x)).filter(Boolean) : [],
      modelTotal: Number(row.modelTotal) || 0,
      modelsCheckedAt: Number(row.modelsCheckedAt) || 0,
      creditSamples: String(row.creditSamples || ''),
    }));
}

/**
 * 挂载插件。
 * @param {object} ctx - cordis 上下文。
 * @param {object} config - 行的配置。
 */
export function apply(ctx, config) {
  const settings = () => readSettings(config);

  /** 首次运行生成的访问密钥（见 accessKey）。 */
  const generatedKey = `sk-cnb-${randomBytes(18).toString('base64url')}`;
  /**
   * 取一个可选服务。老版本 Host 的 ctx 可能没有 get()，缺服务时应当降级，
   * 而不是在后台抛一个没人接的 TypeError。
   * @param {string} name - 服务名。
   * @returns {object|undefined} 服务实例。
   */
  const service = (name) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(name) : undefined;
    } catch {
      // Cordis 的 ctx 是 Proxy：取不存在的服务可能抛错，降级成 undefined
      return undefined;
    }
  };
  // 精简/测试宿主可能没有 webServer：缺了就跳过路由注册，而不是整个 apply 抛错。
  // 每次 effect 执行时现取（惰性），真实 DSH 里 webServer 由注入保证存在。
  const webServerOf = () => {
    const viaGet = service('webServer');
    if (viaGet) return viaGet;
    // 测试/精简宿主可能直接把服务挂在 ctx 上（不是通过 get）
    try { return ctx.webServer; } catch { return undefined; }
  };
  const cnb = createClient({ baseUrl: () => settings().apiBase });

  /** 正在监视的账号：identity → Monitor。 */
  const monitors = new Map();
  /** identity → 该 monitor effect 的 disposer，删除账号时用来释放（见 reconcile）。 */
  const monitorEffects = new Map();

  /**
   * 按当前配置对齐监视器：新增的上岗、移除的下岗、换凭据的重置。
   */
  function reconcile() {
    // 只先算身份（不 new Monitor）：避免每次配置变化都造一批临时对象再丢弃。
    const wanted = new Map();
    for (const account of readAccounts(config)) {
      const identity = `${fingerprint(account.token)}@${account.repo}`;
      wanted.set(identity, account);
    }

    for (const [identity, monitor] of monitors) {
      if (wanted.has(identity)) continue;
      monitor.stop();
      // 释放这条 monitor 的 effect：只 stop() 的话，fiber 上的 disposer 仍在，
      // 而 identity 含令牌指纹 —— 每换一次令牌就是「删旧建新」，effect 会一直累积
      // 到插件卸载。`ctx.effect()` 的返回值就是它自己的 disposer。
      const dispose = monitorEffects.get(identity);
      if (typeof dispose === 'function') {
        try { dispose(); } catch { /* 已经释放过 */ }
      }
      monitorEffects.delete(identity);
      monitors.delete(identity);
      log(`已停止监视 · ${monitor.label}`);
    }

    for (const [identity, account] of wanted) {
      const current = monitors.get(identity);
      if (!current) {
        const next = new Monitor(account, { cnb, settings, log: (line) => log(line), onHistoryChange: () => schedulePersistHistory() });
        monitors.set(identity, next);
        const dispose = ctx.effect(() => {
          next.start().catch(() => {});
          return () => next.stop();
        }, `cnb2api monitor ${identity}`);
        monitorEffects.set(identity, dispose);
        log(`开始监视 · ${next.label || next.repo}`);
        continue;
      }
      // 身份相同但凭据可能变了：PROXY_KEY 不影响 CNB 侧，其余变了就作废旧结论
      if (current.token !== account.token || current.repo !== account.repo
        || current.branch !== account.branch || current.port !== account.port) {
        current.replaceCredentials(account);
        current.sync('credentials').catch(() => {});
      }
      current.proxyKey = account.proxyKey;
      // 巡检间隔可能被改（checkSeconds）：让现有定时器按新值重建，避免要重启插件才生效
      current.reschedule();
    }

    // 按配置顺序重建 monitors 的插入顺序：order 策略与 fallbacks 依赖它，
    // 否则用户调整账号顺序要重启才生效。
    const ordered = new Map();
    for (const identity of wanted.keys()) {
      const current = monitors.get(identity);
      if (current) ordered.set(identity, current);
    }
    monitors.clear();
    for (const [identity, current] of ordered) monitors.set(identity, current);
  }

  reconcile();

  // volatile 写入不重启 entry，所以自己盯配置。比对指纹而不是深比较：只比字符串。
  let lastSignature = JSON.stringify({ accounts: readAccounts(config), ...settings() });
  // 用启动时的目标初始化基线：否则「第一次改端口 / 监听地址」会被当成基线、不触发重启，
  // 网关仍停在旧端口上，直到用户再改一次才生效。初值取配置里的意图地址，
  // 与实际绑定端口（可能顺延）无关 —— 这里只关心「用户改没改」。
  let lastTarget = `${settings().gatewayHost}:${settings().gatewayPort}`;
  const watcher = setInterval(() => {
    const signature = JSON.stringify({ accounts: readAccounts(config), ...settings() });
    if (signature === lastSignature) return;
    lastSignature = signature;
    try {
      reconcile();
    } catch (error) {
      log(`配置更新失败 · ${error.message}`);
    }
    // 监听地址变了要重新绑定，端口顺延也会变
    const target = `${settings().gatewayHost}:${settings().gatewayPort}`;
    if (lastTarget !== '' && target !== lastTarget) {
      lastTarget = target;
      gateway.restart()
        .then(() => {
          // 端口变了 → 基址变了 → 已发布的那条要重写。把签名清掉，
          // 下一次状态请求的 ensurePublished 会重新发布。
          // （不在这里直接写：apply 创建的定时器继承了 HMR 事务上下文，
          //   写配置会被拒；由请求处理发起的写入才是干净的。）
          publishedSignature = '';
          log('网关已按新地址重启 · 下次页面刷新时重新接入「设置 → 模型」');
        })
        .catch((error) => { published = { state: 'failed', reason: String(error?.message || error) }; });
      return;
    }
    lastTarget = target;
  }, 1000);
  watcher.unref?.();
  ctx.effect(() => () => clearInterval(watcher), 'cnb2api config watcher');

  // 低频补发布：桌面网页每次拉 /status 会顺带 ensurePublished，但 dsh-Go 的原生
  // 状态条/面板不走 HTTP、不轮询 /status，于是「设置 → 模型」里可能一直没有模型。
  // 用一条定时器保证任何环境最终都能把供应商写进去；syncPublished 自带签名去重，
  // 已发布后每次只是空转，不会重复写配置。
  const publishTimer = setInterval(() => { ensurePublished().catch(() => {}); }, 8000);
  publishTimer.unref?.();
  ctx.effect(() => () => clearInterval(publishTimer), 'cnb2api publish retry');

  if (monitors.size === 0) {
    log('尚未配置账号 · 在「设置 → 插件 → CNB2API」详情页填写令牌与仓库');
  }

  /**
   * 把监视器快照算成界面/工具要的形状。
   * @param {Monitor} monitor - 监视器。
   * @returns {object} 展示用状态。
   */
  function describe(monitor) {
    const snap = monitor.snapshot();
    const state = stateOf({
      lifecycle: snap.lifecycle,
      reachable: snap.reachable,
      creditExhausted: snap.creditExhausted,
      broken: snap.broken,
      starting: snap.starting,
    });
    return {
      ...snap,
      state,
      badge: badgeOf(state),
      action: actionOf({
        lifecycle: snap.lifecycle,
        broken: snap.broken,
        starting: snap.starting,
      }),
      detail: detailParts({
        url: snap.url,
        branch: snap.branch,
        workspaceId: snap.workspaceId,
        runningSince: snap.runningSince,
      }),
    };
  }

  /** 挑选账号：支持 `org/repo`、显示名，或省略表示全部。 */
  function pick(wanted) {
    const list = [...monitors.values()];
    const target = String(wanted || '').trim();
    if (!target) return list;
    return list.filter((monitor) => monitor.repo === target || monitor.label === target);
  }

  // ---------- 工具 ----------

  ctx.tools.register(defineTool({
    name: 'cnb2api_status',
    description: '查看 cnb2api 工作区状态：在不在运行、网关地址是否可达、所属仓库与工作区编号。',
    parameters: {
      account: { type: 'string', description: '只看某个账号，填 org/repo 或账号名；省略则看全部。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accounts: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                label: { type: 'string', required: true },
                state: { type: 'string', required: true },
                repo: { type: 'string' },
                host: { type: 'string' },
                workspaceId: { type: 'string' },
                branch: { type: 'string' },
                note: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.accounts.length === 0
          ? '尚未配置 CNB 账号'
          : value.accounts.map((row) => `${row.label} · ${row.state}${row.note ? ` · ${row.note}` : ''}`).join('\n'),
      }],
    },
    async execute(args) {
      const rows = [];
      for (const monitor of pick(args.account)) {
        // 首次查询可能还没跑过一轮：给一次机会，别只回「未知」
        if (monitor.lastCheckedAt === 0) await monitor.sync('tool').catch(() => {});
        const view = describe(monitor);
        // 工具输出跟随插件语言设置：auto/未知仍用中文，显式 en 才切英文。
        // 这样 locale 设置不只影响界面，也影响 agent 读到的状态词。
        const t = String(settings().locale).toLowerCase() === 'en' ? TEXT.en : TEXT.zh;
        rows.push({
          label: view.label,
          state: t.state[view.state] || view.state,
          ...(view.repo ? { repo: view.repo } : {}),
          ...(view.host ? { host: view.host } : {}),
          ...(view.workspaceId ? { workspaceId: String(view.workspaceId) } : {}),
          ...(view.branch ? { branch: view.branch } : {}),
          ...(view.lastError ? { note: view.lastError } : {}),
        });
      }
      return { accounts: rows };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'cnb2api_start',
    description:
      '启动 cnb2api 工作区。工作区已停止时使用；从提交到网关可用约 30–90 秒。'
      + '组织 AI credits 已用尽时会拒绝并说明原因，额度恢复后巡检会自动启动。',
    parameters: {
      account: { type: 'string', description: '只启动某个账号，填 org/repo 或账号名；省略则启动全部。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                label: { type: 'string', required: true },
                ready: { type: 'boolean', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.results.length === 0
          ? '尚未配置 CNB 账号'
          : value.results.map((row) => `${row.label} · ${row.message}`).join('\n'),
      }],
    },
    async execute(args, exec) {
      const results = [];
      for (const monitor of pick(args.account)) {
        const view = describe(monitor);
        if (view.state === 'ready') {
          results.push({ label: view.label, ready: true, message: `已就绪 · ${view.host || ''}`.trim() });
          continue;
        }
        // 显式启动不信任旧结论：额度现查一次
        const started = await monitor.startIfAllowed('manual', true);
        if (!started) {
          results.push({
            label: view.label,
            ready: false,
            // 与 /start 路由同口径：先报「为什么没启动」（额度/保底线/冷却），
            // 再退回通用的 lastError。否则冷却期用户只会看到一句无关的旧状态。
            message: monitor.lastStartBlockedReason || monitor.lastError || '启动失败',
          });
          continue;
        }
        const ready = await monitor.waitUntilReady(90_000, exec?.signal);
        results.push({
          label: view.label,
          ready,
          message: ready
            ? `已就绪 · ${monitor.snapshot().host || ''}`.trim()
            : `已提交启动 · ${monitor.lastError || '等待网关就绪'}`,
        });
      }
      return { results };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'cnb2api_quota',
    description: '查询账号所属组织的 AI credits 与核时（core-hours）余量。额度按组织计算，同组织的多个仓库共用一份。',
    parameters: {
      account: { type: 'string', description: '只查某个账号，填 org/repo 或账号名；省略则查全部。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accounts: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                label: { type: 'string', required: true },
                org: { type: 'string' },
                credits: { type: 'string' },
                coreHours: { type: 'string' },
                note: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.accounts.length === 0
          ? '尚未配置 CNB 账号'
          : value.accounts.map((row) => `${row.label} · ${row.note || [row.credits, row.coreHours].filter(Boolean).join(' · ')}`).join('\n'),
      }],
    },
    async execute(args) {
      const rows = [];
      for (const monitor of pick(args.account)) {
        const org = orgOf(monitor.repo);
        // 用户明确要数字时不读缓存：给一个一分钟前的旧值比报错更糟
        const ledger = await monitor.quota(true).catch((error) => ({ failures: [String(error?.message || error)] }));
        const credits = ledger.credit
          ? `AI credits 可用 ${formatAmount(ledger.credit.remain)} / ${formatAmount(ledger.credit.total)} cr`
          : null;
        const coreHours = ledger.coreHours
          ? `核时 可用 ${formatAmount(ledger.coreHours.remain)} / ${formatAmount(ledger.coreHours.total)} h`
          : null;
        rows.push({
          label: monitor.label,
          ...(org ? { org } : {}),
          ...(credits ? { credits } : {}),
          ...(coreHours ? { coreHours } : {}),
          ...(credits || coreHours
            ? {}
            : { note: `查不到额度 · ${ledger.failures?.[0] || '令牌可能缺少 group-resource:r'}` }),
        });
      }
      return { accounts: rows };
    },
  }));

  // ---------- 供应商（设置 → 模型） ----------
  //
  // 接进 ctx.llm 之后，CNB2API 就和内置供应商一样出现在「设置 → 模型」里：
  // 用户选它、选模型、开聊。地址每次请求现取，所以重启工作区不需要改配置。
  //
  // 没配账号时也注册：选择器里有个明确的入口，比"这个供应商凭空消失"好，
  // 真选它时会收到可读的「还没配置账号」。

  /**
   * 当前该用哪个账号。
   *
   * 低于保底线的账号**不返回**：网关拿不到可用账号时会明确拒绝，
   * 而不是把钱花在一个只剩零点几个百分点的账号上。
   * @returns {object|null} 监视器，或 null 表示没有可用账号。
   */
  // 轮询游标：跨请求的运行时状态，放在闭包里即可（不需要持久化）。
  let rrLast = '';

  /**
   * 选一个账号。`advance=false` 时只算不改（供 /status 这类只读快照用）：
   * 否则 UI 每隔几秒轮询一次 /status 就会推进 roundRobin 游标，把「展示」变成「分配」。
   * 网关真正转发时用 advance=true。
   * @param {{advance: boolean}} options - 是否推进轮转状态。
   * @returns {object|null} 监视器或 null。
   */
  const selectMonitor = ({ advance }) => {
    const s = settings();
    const floor = s.creditFloorPercent;
    let pool = [...monitors.values()];
    if (s.routing === 'roundRobin') {
      // 轮转时跳过正在冷却的账号：否则游标会推进到一个其实没被服务的账号（网关会把冷却的
      // 排到最后），导致轮转忽快忽慢。全在冷却时退回全体，交给网关按冷却顺序重试。
      let cooling = {};
      try { cooling = (gateway && gateway.status && gateway.status().cooling) || {}; } catch { cooling = {}; }
      const fresh = pool.filter((m) => !cooling[m.identity]);
      if (fresh.length > 0) pool = fresh;
    }
    const picked = pickByRouting(pool, {
      floorPercent: floor,
      routing: s.routing,
      rrLast,
    });
    if (advance) rrLast = picked.rrLast;
    return picked.monitor || null;
  };

  const pickMonitor = () => selectMonitor({ advance: true });

  /**
   * 首选之外、还能一试的备份账号。
   *
   * 用在一个账号刚被上游以 402 拒绝时：换一个还有额度的账号重试，
   * 比把 402 直接抛给用户有用得多 —— 这正是多账号的价值。
   * @param {object} exclude - 已经失败的监视器。
   * @returns {object[]} 按可用性排好序的其余账号。
   */
  const fallbacks = (exclude) => {
    const floor = settings().creditFloorPercent;
    return [...monitors.values()]
      .filter((monitor) => monitor !== exclude)
      // canServe 同时管了「可达」与「高于保底线」
      .filter((monitor) => canServe(monitor, floor))
      // 按可用性（额度多、未低于保底）排，避免换号时优先撞上额度更少的账号
      .sort((a, b) => {
        const A = availabilityOf(a, floor);
        const B = availabilityOf(b, floor);
        return A.tier - B.tier || B.left - A.left;
      });
  };

  // ---------- 网关 ----------
  //
  // 插件不再实现 LLM 协议层：那部分交给 DSH 官方的 pi-ai 供应商实现，
  // 这里只提供一个**地址永不改变**的 OpenAI 兼容端点，把会变的
  // 工作区地址、账号切换、额度换人都藏在后面。

  /**
   * 当前访问密钥：配置里有就用配置的，没有就用本次生成的。
   * 首次运行时生成并写回配置，重启不变；监听 0.0.0.0 时没有密钥
   * 等于把额度开放给整个局域网，所以必须有。
   * @returns {string} 密钥。
   */
  const accessKey = () => String(settings().gatewayKey || '').trim() || generatedKey;

  /**
   * 把生成的密钥写回配置，让它跨重启稳定。
   * @param {string} key - 密钥。
   * @returns {Promise<boolean>} 是否写成功。
   */
  async function persistKey(key) {
    const entry = ctx.fiber?.entry;
    const editor = service('configEditor');
    if (!entry || !editor || typeof editor.edit !== 'function') return false;
    await editor.edit(entry, (current) => ({ ...current, gatewayKey: key }));
    return true;
  }

  const gateway = createGateway({
    pickMonitor,
    fallbacks,
    getKey: accessKey,
    getHost: () => settings().gatewayHost,
    getPort: () => settings().gatewayPort,
    // 余额口径全部跟着设置走，免得插件里还有第二份「5%」被写死
    threshold: () => settings().lowCreditPercent,
    noticeTemplate: () => settings().lowCreditMessage,
    onRateLimit: () => settings().onRateLimit,
    getDefaultModel: () => modelsOf(settings())[0] || 'deepseek-v4.1-flash',
    unavailableReason: () => {
      if (monitors.size === 0) return '尚未配置 CNB 账号 · 在插件设置里添加一个';
      const list = [...monitors.values()];
      // 先分清「根本没工作区可用」与「额度不够」——前者让人去调保底线是误导。
      if (!list.some((monitor) => monitor.reachable === true)) {
        if (list.every((monitor) => monitor.broken === true)) {
          return '所有账号配置都有问题（仓库不存在或令牌无权）· 检查令牌与仓库';
        }
        return '没有账号的工作区可用（已停止或地址不通）· 先在插件页启动一个账号';
      }
      const floor = settings().creditFloorPercent;
      if (floor > 0) {
        return `所有账号余额均低于保底线 ${floor}% · 已停止使用以避免超用`
          + '（可在插件设置里调低保底线或补充额度）';
      }
      return '没有可接活的账号 · 额度可能已用尽 · 补足额度或检查工作区';
    },
    log,
  });

  /** 发布状态：界面要显示「已接入 / 需手动填 / 失败原因」。 */
  let published = { state: 'pending' };
  let publishedSignature = '';


  /**
   * 把当前网关发布成官方供应商。
   *
   * 只在「基址 / 密钥 / 模型清单」真的变了才写：每次巡检都写一遍会把
   * pi-ai 那条配置反复重载，正在进行的对话会被打断。
   * @returns {Promise<void>} 完成。
   */
  async function syncPublished() {
    const current = settings();
    if (!current.autoPublish) {
      // 关掉开关就把写进去的那条路由撤掉，别留一条指向已停网关的配置。
      //
      // 不能只看 `published.state === 'published'`：上次重写失败时状态是 `failed`，
      // 但设置里那条路由**可能已经写进去了**（比如写设置成功、随后的步骤失败）。
      // 那样关开关会跳过撤销，却把状态置成 `off` ——
      // 从此这条路径再也撤不掉它。所以只要还没标成 `off` 就撤一次，
      // 撤完立刻标 `off`，保证不重复调用。
      if (published.state === 'off') return;
      const removed = await publish({
        settingsController: service('settingsController'),
        credentials: service('credentials'),
        profile: null,
      });
      // 只有真正移除（或根本没有设置服务可撤）才标 off；失败则保留状态，下次 tick 再试，
      // 避免「撤销失败却标记已撤」导致遗留一条指向已停网关的路由再也撤不掉。
      if (removed?.state === 'removed' || removed?.state === 'unsupported') {
        published = { state: 'off' };
        publishedSignature = '';
        log('已移除「设置 → 模型」里的自动接入');
      } else if (removed?.state === 'failed') {
        published = { state: 'failed', reason: removed.reason };
      }
      return;
    }
    if (!gateway.status().listening) return;
    const baseURL = gateway.baseUrl('127.0.0.1');
    const models = modelsOf(current);
    // 签名要包含「模型能力开关」：否则用户切换支持图片/思考强度后签名不变，
    // syncPublished 会提前 return，供应商不会重写，开关迟迟不生效。
    const signature = JSON.stringify({
      baseURL, models, key: accessKey(),
      vision: current.modelVision, reasoning: current.modelReasoning,
    });
    if (signature === publishedSignature) return;
    // 写配置会开一个 HMR 事务。插件自己正在被 HMR 重载时（disable/enable、
    // 升级），那个事务还没结束，nested 写入会被拒绝 —— 等一会儿再试。
    const result = await publish({
      settingsController: service('settingsController'),
      credentials: service('credentials'),
      profile: routeProfile({
        baseURL,
        models,
        vision: current.modelVision,
        reasoning: current.modelReasoning,
      }),
      key: accessKey(),
    });
    if (result.state === 'failed' && /HMR transactions/i.test(result.reason || '')) {
      throw new Error(result.reason);
    }
    published = result;
    if (result.state === 'published') {
      publishedSignature = signature;
      log(`已接入「设置 → 模型」· ${PUBLISHED_ROUTE} · ${baseURL}`);
    } else if (result.state === 'failed' || result.state === 'unsupported') {
      log(`自动接入未完成 · ${result.reason}`);
    }
  }

  /**
   * 发布检查：把网关登记成一官方供应商。
   *
   * 由此刻的调用者发起 —— 状态接口的请求处理、或用户点保存。
   * **不能在 apply() 里发起**：写配置在 DSH 内部是 `hmr.runExclusive(...)`，
   * HMR 用 AsyncLocalStorage 标记「正在重载」的上下文，标记会沿整条异步链
   * 传播（实测连 apply 里创建的 setTimeout 回调都带着它），所以「延后一点」
   * 并不成立。而 HTTP 请求由网关服务在自己的上下文里发起，是干净的。
   * @returns {Promise<void>} 完成。
   */
  let publishing = false;
  async function ensurePublished() {
    if (publishing || !gateway.status().listening) return;
    publishing = true;
    try {
      if (!String(settings().gatewayKey || '').trim()) {
        await persistKey(generatedKey);
      }
      await syncPublished();
    } catch (error) {
      log(`自动接入失败 · ${error?.message || error}`);
    } finally {
      publishing = false;
    }
  }

  ctx.effect(() => {
    let stop = false;
    (async () => {
      try {
        await gateway.start();
      } catch (error) {
        // 监听局域网地址绑定失败（地址不可用 / 端口全被占）时，退回 127.0.0.1 让插件仍可用，
        // 并如实报出原因。注意：访问密钥是自动生成的、不可能是空，所以这里**不能**再拿
        // “密钥没生成”当理由（旧逻辑前提有误，且会把真正的绑定错误掩盖掉）。
        const wantsLan = !isLoopbackHost(String(settings().gatewayHost || DEFAULT_HOST));
        if (wantsLan) {
          try {
            await gateway.restartOn('127.0.0.1');
            log(`监听 ${settings().gatewayHost} 失败，已退回 127.0.0.1 · ${error?.message || error}（修正监听地址后保存可重试）`);
          } catch (retryError) {
            log(`网关启动失败 · ${retryError?.message || retryError}`);
            published = { state: 'failed', reason: String(retryError?.message || retryError) };
            return;
          }
        } else {
          log(`网关启动失败 · ${error?.message || error}`);
          published = { state: 'failed', reason: String(error?.message || error) };
          return;
        }
      }
      if (stop) return;
      const where = gateway.status();
      log(`网关地址固定为 http://127.0.0.1:${where.port}/v1 · 监听 ${where.host}`);
      // 写配置留到第一次状态查询：apply() 处在 HMR 事务里，任何从它发起的
      // 异步链都带着「正在重载」的标记，写配置会被拒。
    })();
    return () => {
      stop = true;
      gateway.stop().catch(() => {});
    };
  }, 'cnb2api gateway');

  /**
   * 组织候选 + 每个组织的额度，供「选组织」时一并显示。
   *
   * 用户不知道每个组织还有多少 AI credits，就没法判断该选哪个；把这步查询
   * 和候选一起返回，下拉里直接能看到「可用 / 总额」。
   * @param {string} token - CNB 访问令牌。
   * @param {object} [knownMe] - 调用方已经查到的身份，省掉一次 `/user`。
   * @returns {Promise<{orgs: string[], orgDetails: object[], username: string|null}>} 候选与额度。
   */
  async function describeOrgs(token, knownMe) {
    const me = knownMe ?? await cnb.whoAmI(token).catch(() => null);
    const username = me?.username || null;
    // 用户名已经知道了就传下去：listOrgs 内部只在没拿到时才自己查 `/user`。
    const orgs = await cnb.listOrgs(token, username);
    const orgDetails = await Promise.all(orgs.map(async (name) => {
      let credit = null;
      try {
        const raw = await cnb.readQuota(token, name, 6000);
        const ledger = settleQuota(raw, raw.failures);
        if (ledger.credit) {
          credit = {
            remain: ledger.credit.remain,
            total: ledger.credit.total,
            exhausted: ledger.credit.remain <= 0,
          };
        }
      } catch { /* 额度取不到不影响选组织 */ }
      return { name, personal: username !== null && name === username, credit };
    }));
    return { orgs, orgDetails, username };
  }

  // ---------- 路由 ----------

  /**
   * 状态快照：`/status` 路由与 dsh-Go 原生面板共用同一份构造，避免两处口径走散。
   *
   * 返回的是**明文** `gateway.key`，打码由调用方负责：HTTP 路由按请求来源决定，
   * dsh-Go 数据源直接置空（那份数据要跨进程送到手机 App）。
   * @param {boolean} probe - 是否轻推一次巡检。
   * @param {{publish?: boolean}} [options] - `publish:false` 时不推进「写密钥 + 登记供应商」。
   * @returns {Promise<object>} 状态对象。
   */
  async function statusSnapshot(probe = false, options = {}) {
    if (probe) {
      for (const monitor of monitors.values()) {
        if (Date.now() - monitor.lastCheckedAt > 5000) monitor.sync('probe').catch(() => {});
      }
    }
    // 额度：有缓存就先用（界面不该被三个接口拖住），同时后台补一次。
    // 每笔账都完整给出（已用/总额/可用/冻结/赠送/百分比），并带上取不到时的原因 ——
    // 只给一个 null，用户分不清是"没有额度"还是"查不到"。
    // 网关此刻会优先把请求交给谁 —— 界面上要能直接看到这件事，
    // 否则「四个账号但只有 qdirs 有额度」这件事只能靠逐个读数字推断。
    // 必须用与网关完全相同的判定（含保底线），否则界面会标「当前」
    // 而网关根本不派活给它。pickMonitor 就是这个判定。
    // 先补齐缺失的额度，再据此算「当前账号/state」：否则同一份响应里
    // 「当前账号/就绪」可能与刚取到的 credit.exhausted 自相矛盾，下一次轮询才纠正。
    // monitor.quota() 自带单飞去重（quotaInFlight），并发调用同一账号也只打一轮接口。
    await Promise.all([...monitors.values()]
      .filter((monitor) => !monitor.quotaCache?.ledger)
      .map((monitor) => monitor.quota().catch(() => {})));
    const active = selectMonitor({ advance: false });
    const cooling = gateway.status().cooling ?? {};
    /**
     * 这笔额度是否低于警戒线。
     * @param {object|null} ledger - 额度账目。
     * @returns {boolean} 低于警戒线时为 true。
     */
    function lowCreditOf(ledger) {
      // 用与保底线/网关同一个口径，避免三处各算一套后走散
      const pct = remainPercentOf(ledger?.credit);
      return pct !== null && pct < settings().lowCreditPercent;
    }

    const rows = [...monitors.values()].map((monitor) => ({ monitor, view: describe(monitor) }));
    const accountCfg = new Map(readAccounts(config).map((row) => [row.repo, row]));
    const accounts = [];
    for (const { monitor, view } of rows) {
      const cfgRow = accountCfg.get(parseRepo(view.repo)) || {};
      const ledger = monitor.quotaCache?.ledger ?? null;
      const quotaNote = ledger?.failures?.length ? ledger.failures[0] : null;
      const chill = cooling[monitor.identity] ?? null;
      accounts.push({
        label: view.label,
        repo: view.repo,
        state: view.state,
        badge: view.badge,
        action: view.action,
        detail: view.detail.join(' · '),
        note: view.lastError,
        lastCheckedAt: view.lastCheckedAt,
        // 这个账号现在能不能真接住请求（网关的判定，不是界面猜的）
        active: monitor === active,
        // 「能用」= 可达 && 未故障 && 不低于保底线。
        // 不含保底线的话，界面会说「可用」但网关根本不会派活给它。
        usable: canServe(monitor, settings().creditFloorPercent),
        cooling: chill ? { remainingMs: chill.remainingMs, reason: chill.reason } : null,
        // 低于警戒线：界面与对话提示共用这一个判定，避免两处口径不一
        lowCredit: lowCreditOf(ledger),
        // 低于保底线：网关不会再把这个账号派活
        belowFloor: creditStateOf(monitor, settings().creditFloorPercent).belowFloor,
        // 自定义文案的渲染结果；空串表示用界面内置的默认句子
        lowCreditText: lowCreditOf(ledger)
          ? renderNotice(settings().lowCreditMessage,
            noticeVars({ account: view.label, ledger, threshold: settings().lowCreditPercent }))
          : '',
        credit: ledger?.credit ? Object.assign(ledgerView(ledger.credit), trendOf(monitor)) : { unavailable: quotaNote || '还没有取到额度' },
        coreHours: ledger?.coreHours ? ledgerView(ledger.coreHours) : { unavailable: quotaNote || '还没有取到额度' },
        model: cfgRow.model || '',
        availableModels: cfgRow.availableModels || [],
        modelTotal: cfgRow.modelTotal || 0,
        modelsCheckedAt: cfgRow.modelsCheckedAt || 0,
      });
    }
    // 由请求处理 / dsh-Go 取数上下文推进「写密钥 + 登记供应商」。
    // dsh-Go 原生不轮询 /status，所以默认也发布（另有 8 秒补发布定时器兜底）；
    // 调用方若处于不适合写配置的场景，可传 publish:false 跳过。
    if (options.publish !== false) ensurePublished().catch(() => {});
    const status = gateway.status();
    const key = accessKey();
    // 网关密钥只对回环请求给明文：否则同源/直连 /status 就能拿到密钥绕过网关鉴权。
    // 只有「连接来自回环」且「请求 Host 也是本机」才给明文密钥：
    // 若前面挂了反向代理（remoteAddress 会统一成 127.0.0.1），Host 头会是公网域名，
    // 此时同样打码，避免把密钥泄露给远端访问者。
    const body = {
      configured: monitors.size > 0,
      // 自然月结算信息：界面据此提示「本月额度 <日期> 重置（还剩 N 天）」。
      period: monthPeriod(),
      backup: {
        everyHours: settings().autoBackupEveryHours,
        passwordSet: !!settings().backupPassword,
        lastAt: autoBackup.lastAt || null,
        state: autoBackup.lastState,
        error: autoBackup.lastError || null,
      },
      accounts,
      // 最近日志（最多 30 条，与 Android 的 /status 对齐）
      logs: RECENT_LOGS.slice(-30),
      // 网关：地址永不改变，客户端只用这一个基址
      gateway: {
        listening: status.listening,
        host: status.host,
        port: status.port,
        baseUrl: status.listening ? status.baseUrl : null,
        lan: status.listening ? status.lan : [],
        lanOnly: !isLoopbackHost(status.host),
        // 密钥只对回环给明文（见上）；非回环打码，避免 /status 泄露绕过网关鉴权
        key,
        keyGenerated: !String(settings().gatewayKey || '').trim(),
        requests: status.requests,
        refused: status.refused,
        failures: status.failures,
        failovers: status.failovers,
        // 冷却中的账号：排查「为什么这次慢」时能直接看到
        cooling: status.cooling,
      },
      // 官方供应商的接入状态：「已接入」/「只能手动填」/「失败原因」
      published,
      models: modelsOf(settings()),
      // 界面语言：让状态面板/悬浮球按插件设置里的语言显示（而不只是浏览器 lang）
      locale: settings().locale,
      autoPublish: settings().autoPublish,
      lowCreditPercent: settings().lowCreditPercent,
      lowCreditMessage: settings().lowCreditMessage,
      creditFloorPercent: settings().creditFloorPercent,
    };
    return body;
  }

  /**
   * 只读快照接口。界面按需拉，不推进巡检 —— 推进节奏由 checkSeconds 决定，
   * 但允许 `?probe=1` 轻推一次（有节流），否则点了「启动」要等满一个周期才看见变化。
   */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/status`,
    handler: async (request, response) => {
      let probe = false;
      try {
        probe = new URL(request.url || '/', 'http://localhost').searchParams.get('probe') === '1';
      } catch { /* 保持默认 */ }
      const body = await statusSnapshot(probe);
      // 网关密钥只对回环请求给明文：否则同源/直连 /status 就能拿到密钥绕过网关鉴权。
      // 只有「连接来自回环」且「请求 Host 也是本机」才给明文密钥：
      // 若前面挂了反向代理（remoteAddress 会统一成 127.0.0.1），Host 头会是公网域名，
      // 此时同样打码，避免把密钥泄露给远端访问者。
      const remote = String(request.socket?.remoteAddress || '');
      const remoteLoop = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      const hostOnly = String(request.headers?.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
      const hostLoop = hostOnly === '127.0.0.1' || hostOnly === '::1' || hostOnly === 'localhost';
      if (!(remoteLoop && hostLoop)) {
        body.gateway.key = body.gateway.key ? `${body.gateway.key.slice(0, 6)}…` : '';
      }
      sendJson(response, 200, body);
    },
  }), 'cnb2api status route');

  // dsh-Go 原生界面（状态条 + 面板）：复用同一份状态快照；
  // 桥接不存在时 ctx.inject 回调不会执行，桌面端行为完全不变。
  // 原生面板/状态条取数时也推进一次发布（另有 8 秒补发布定时器兜底）。
  // ---------- 账号 / 模型 的配置写入（dsh-Go 面板与网页版共用） ----------

  /** 当前 entry 的 configEditor（没有编辑器时 throw，调用方会兜住显示）。 */
  async function editAccounts(mutate) {
    const entry = ctx.fiber?.entry;
    const editor = service('configEditor');
    if (!entry || !editor || typeof editor.edit !== 'function') throw new Error('当前版本不能保存配置');
    await editor.edit(entry, (current) => {
      const list = Array.isArray(current?.accounts) ? current.accounts : [];
      return { ...current, accounts: mutate(list) };
    });
    // 配置改完立即对齐监视器（不等 1s 的 watcher），界面刷新就能看到新账号/新状态
    try { reconcile(); } catch (error) { log(`配置更新失败 · ${error.message}`); }
  }

   let historyTimer = null;
  /** 把 monitor.history 防抖写回 accounts[].creditSamples（30 秒一次，只写有变化的）。 */
  function schedulePersistHistory() {
    if (historyTimer) return;
    historyTimer = setTimeout(() => {
      historyTimer = null;
      const snaps = [...monitors.values()].map((m) => ({ repo: m.repo, raw: JSON.stringify(m.history || []) }));
      editAccounts((list) => list.map((row) => {
        const hit = snaps.find((s) => s.repo === parseRepo(row?.repo));
        if (!hit || String(row.creditSamples || '') === hit.raw) return row;
        return { ...row, creditSamples: hit.raw };
      })).catch(() => {});
    }, 30000);
    if (typeof historyTimer.unref === 'function') historyTimer.unref();
  }

  /** 追加一个账号（向导/面板用）。 */
  async function addAccountFromPanel(account) {
    const repo = parseRepo(account.repo);
    const token = String(account.token || '').trim();
    if (!repo || !token) throw new Error('仓库或令牌为空');
    await editAccounts((list) => {
      if (list.some((row) => parseRepo(row?.repo) === repo && String(row?.token || '').trim() === token)) {
        throw new Error('这个账号已存在');
      }
      const next = { repo, token };
      if (account.proxyKey) next.proxyKey = String(account.proxyKey).trim();
      if (account.branch) next.branch = String(account.branch).trim();
      if (Number.isFinite(Number(account.port)) && Number(account.port) > 0) next.port = Math.round(Number(account.port));
      if (account.model) next.model = String(account.model).trim();
      return [...list, next];
    });
  }

  /** 编辑账号的 token / proxyKey / branch / port（repo 是主键不可改）。 */
  async function editAccountFromPanel(repo, patch) {
    const slug = parseRepo(repo);
    await editAccounts((list) => {
      const at = list.findIndex((row) => parseRepo(row?.repo) === slug);
      if (at < 0) throw new Error('没找到这个账号');
      const row = { ...list[at] };
      if (patch.token !== undefined) row.token = String(patch.token).trim();
      if (patch.proxyKey !== undefined) row.proxyKey = String(patch.proxyKey).trim();
      if (patch.branch !== undefined) row.branch = String(patch.branch).trim();
      if (patch.port !== undefined && Number.isFinite(Number(patch.port)) && Number(patch.port) >= 0) row.port = Math.round(Number(patch.port)) || 0;
      if (!String(row.token || '').trim()) throw new Error('令牌不能为空');
      list[at] = row;
      return list;
    });
  }

  /** 删除一个账号（向导/面板用）。 */
  async function removeAccountFromPanel(repo) {
    const slug = parseRepo(repo);
    await editAccounts((list) => {
      const next = list.filter((row) => parseRepo(row?.repo) !== slug);
      if (next.length === list.length) throw new Error('没找到这个账号');
      return next;
    });
  }

  /** 保存某账号的模型探测结果；旧默认模型不在新列表时清空。 */
  async function saveAccountModels(repo, models, total = 0) {
    const slug = parseRepo(repo);
    const clean = [...new Set((models || []).map((x) => String(x).trim()).filter(Boolean))].slice(0, 200);
    await editAccounts((list) => list.map((row) => {
      if (parseRepo(row?.repo) !== slug) return row;
      return {
        ...row,
        availableModels: clean,
        modelTotal: Math.max(0, Math.round(Number(total) || 0)),
        modelsCheckedAt: Date.now(),
        model: clean.includes(String(row.model || '')) ? row.model : '',
      };
    }));
    return clean;
  }

  /** 设置某账号默认模型（必须在其 availableModels 里；空串=清除）。 */
  async function setAccountDefaultModel(repo, model) {
    const slug = parseRepo(repo);
    const chosen = String(model || '').trim();
    let ok = false;
    await editAccounts((list) => list.map((row) => {
      if (parseRepo(row?.repo) !== slug) return row;
      const avail = Array.isArray(row.availableModels) ? row.availableModels.map(String) : [];
      if (chosen && !avail.includes(chosen)) throw new Error('这个模型不在该账号的可用模型里');
      ok = true;
      return { ...row, model: chosen };
    }));
    if (!ok) throw new Error('没找到这个账号');
    return chosen;
  }

  /**
   * 对一个工作区 URL 探测模型：GET /v1/models 取目录，再逐个 max_tokens=1 chat 验证（200 才可用）。
   * @param {string} url - 工作区网关地址。
   * @param {string} proxyKey - PROXY_KEY。
   * @param {(msg: string) => void} [onProgress] - 进度。
   * @returns {Promise<{usable: string[], total: number}>}.
   */
  async function probeModelsAt(url, proxyKey, onProgress = () => {}) {
    const listRes = await fetch(`${url}/v1/models`, {
      headers: { authorization: `Bearer ${proxyKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
    });
    if (!listRes.ok) throw new Error(`获取模型列表失败 · ${explainUpstreamStatus(listRes.status, await listRes.text().catch(() => ''))}`);
    const payload = await listRes.json().catch(() => null);
    const listed = Array.isArray(payload?.data) ? payload.data.map((x) => String(x?.id || '')).filter(Boolean)
      : (Array.isArray(payload?.models) ? payload.models.map((x) => String(x?.id || x?.name || x || '')).filter(Boolean) : []);
    if (!listed.length) throw new Error('响应里没有模型');
    const usable = [];
    for (const model of listed) {
      onProgress(`探测中 · ${model}`);
      if (await verifyModelAt(url, proxyKey, model)) usable.push(model);
    }
    return { usable, total: listed.length };
  }

  /** 全账号共用的模型验证并发闸门（降到 6：10 并发时偶发验证异常导致掉模型）。 */
  let probeGateActive = 0;
  const probeGateQueue = [];
  async function withProbeGate(run) {
    if (probeGateActive >= 6) await new Promise((resolve) => probeGateQueue.push(resolve));
    probeGateActive += 1;
    try { return await run(); }
    finally {
      probeGateActive -= 1;
      const next = probeGateQueue.shift();
      if (next) next();
    }
  }

  /**
   * 验证一个模型是否可用：瞬时失败（429/5xx/超时/异常）350ms 后重试一次；
   * 403 MODEL_NOT_IN_LIST 等确定失败不重试。超时 20s（与 Android 对齐）。
   */
  async function verifyModelAt(url, proxyKey, model) {
    return withProbeGate(async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let transient = false;
        try {
          const reply = await fetch(`${url}/v1/chat/completions`, {
            method: 'POST',
            headers: { authorization: `Bearer ${proxyKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }),
            signal: AbortSignal.timeout(20000),
          });
          await reply.text().catch(() => '');
          if (reply.ok) return true;
          transient = reply.status === 429 || reply.status >= 500;
        } catch { transient = true; }
        if (!transient || attempt === 1) return false;
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      return false;
    });
  }

  /**
   * 探测某账号的可用模型（已保存的账号）。
   * @param {string} repo - org/repo。
   * @param {(msg: string) => void} [onProgress] - 进度回调。
   * @returns {Promise<{usable: string[], total: number}>} 探测结果。
   */
  /**
   * 探测某账号的可用模型：GET /v1/models 取目录，再逐个发 max_tokens=1 的最小
   * chat/completions，只有 200 的才记为可用。会消耗少量额度，只在用户点按时执行。
   * @param {string} repo - org/repo。
   * @param {(msg: string) => void} [onProgress] - 进度回调。
   * @returns {Promise<{usable: string[], total: number}>} 探测结果。
   */
  async function probeAccountModels(repo, onProgress = () => {}) {
    const slug = parseRepo(repo);
    const monitor = [...monitors.values()].find((m) => m.repo === slug);
    if (!monitor) throw new Error('找不到这个账号');
    if (!monitor.proxyKey) throw new Error('未配置 PROXY_KEY，无法探测模型');
    if (!monitor.url) await monitor.sync('model-probe').catch(() => {});
    if (!monitor.url) throw new Error('工作区地址未就绪 · 工作区可能未运行');
    const r = await probeModelsAt(monitor.url, monitor.proxyKey, onProgress);
    await saveAccountModels(slug, r.usable, r.total);
    return r;
  }

  /**
   * 添加账号向导用：还没保存的账号也能试探（临时 Monitor 拿地址，不自动启动）。
   * @param {string} token - 访问令牌。
   * @param {string} repo - org/repo。
   * @param {string} proxyKey - PROXY_KEY。
   * @returns {Promise<{usable: string[], total: number}>}.
   */
  async function probeModelsPreview(token, repo, proxyKey) {
    const slug = parseRepo(repo);
    const t = String(token || '').trim();
    const key = String(proxyKey || '').trim();
    if (!slug || !t) throw new Error('需要令牌与仓库');
    if (!key) throw new Error('未配置 PROXY_KEY，无法探测模型');
    const probe = new Monitor({ token: t, repo: slug, proxyKey: key }, { cnb, settings: () => ({ ...settings(), autoStart: false }), log: () => {} });
    await probe.sync('model-preview').catch(() => {});
    if (!probe.url) throw new Error('工作区地址未就绪 · 工作区可能未运行');
    return probeModelsAt(probe.url, key);
  }

  /** 全量探测：并发探测所有账号的模型（刷新并探测模型）。 */
  async function probeAllAccountModels() {
    const list = [...monitors.values()].map((m) => m.repo);
    return Promise.all(list.map(async (repo) => {
      try { const r = await probeAccountModels(repo); return { repo, ok: true, usable: r.usable.length, total: r.total }; }
      catch (error) { return { repo, ok: false, error: String(error?.message || error) }; }
    }));
  }

  attachDshGo(ctx, () => statusSnapshot(false, { publish: true }), {
    getLocale: () => settings().locale,
    getSettings: () => settings(),
    getAccount: (repo) => {
      const slug = parseRepo(repo);
      return readAccounts(config).find((a) => parseRepo(a.repo) === slug) || null;
    },
    describeOrgs: (token) => describeOrgs(token),
    listRepos: (token, org) => cnb.listOrgRepos(token, org),
    probeModelsPreview: (token, repo, proxyKey) => probeModelsPreview(token, repo, proxyKey),
    probeAll: () => probeAllAccountModels(),
    exportBackup: (scope) => {
      const sc = ['accounts', 'settings', 'all'].includes(String(scope)) ? String(scope) : 'all';
      const accounts = readAccounts(config);
      if (sc !== 'settings' && accounts.length === 0) throw new Error('没有账号可以备份');
      return JSON.stringify(buildBackup({
        scope: sc,
        accounts: sc === 'settings' ? [] : accounts,
        settings: sc === 'accounts' ? {} : settings(),
        password: String(settings().backupPassword || ''),
      }));
    },
    previewImport: (content, password) => {
      const parsed = parseBackup(String(content || ''), String(password || ''));
      const merged = mergeAccounts(readAccounts(config), parsed.accounts || []);
      return {
        scope: parsed.scope || 'all',
        exportedAt: String(parsed.exportedAt || ''),
        accountCount: Array.isArray(parsed.accounts) ? parsed.accounts.length : 0,
        settingsCount: parsed.settings && typeof parsed.settings === 'object' ? Object.keys(parsed.settings).length : 0,
        added: merged.added,
        replaced: merged.replaced,
      };
    },
    applyImport: async (content, password) => {
      const parsed = parseBackup(String(content || ''), String(password || ''));
      let added = 0;
      let replaced = 0;
      if (parsed.scope !== 'settings') {
        const merged = mergeAccounts(readAccounts(config), parsed.accounts || []);
        await editAccounts(() => merged.accounts);
        added = merged.added;
        replaced = merged.replaced;
      }
      if (parsed.scope !== 'accounts' && parsed.settings && typeof parsed.settings === 'object' && Object.keys(parsed.settings).length) {
        const entry = ctx.fiber?.entry;
        const editor = service('configEditor');
        if (!entry || !editor || typeof editor.edit !== 'function') throw new Error('当前版本不能保存配置');
        await editor.edit(entry, (current) => ({ ...current, ...parsed.settings }));
        try { reconcile(); } catch { /* ignore */ }
      }
      return { added, replaced, scope: parsed.scope || 'all' };
    },
    saveBackupFile: async (content) => {
      const [{ writeFile, mkdir }, path, os] = await Promise.all([import('node:fs/promises'), import('node:path'), import('node:os')]);
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const name = `cnb2api-backup-${stamp}.json`;
      const dirs = ['/storage/emulated/0/Download', '/sdcard/Download', path.join(os.homedir(), 'Download'), os.tmpdir()];
      let lastErr = null;
      for (const dir of dirs) {
        try {
          await mkdir(dir, { recursive: true });
          const file = path.join(dir, name);
          await writeFile(file, String(content || ''), 'utf8');
          return { path: file };
        } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error('写入文件失败');
    },
    webdavUpload: async (content) => {
      const st = settings();
      const url = String(st.webdavUrl || '').trim();
      if (!url) throw new Error('未设置 WebDAV 地址（去设置里填）');
      const r = await davPut({ url, username: st.webdavUser || '', password: st.webdavPassword || '', content: String(content || '') });
      return { url: r.url, bytes: r.bytes };
    },
    webdavDownload: async () => {
      const st = settings();
      const url = String(st.webdavUrl || '').trim();
      if (!url) throw new Error('未设置 WebDAV 地址（去设置里填）');
      const r = await davGet({ url, username: st.webdavUser || '', password: st.webdavPassword || '' });
      return String(r.content || '');
    },
    saveSettings: async (patch) => {
      const entry = ctx.fiber?.entry;
      const editor = service('configEditor');
      if (!entry || !editor || typeof editor.edit !== 'function') throw new Error('当前版本不能保存配置');
      await editor.edit(entry, (current) => ({ ...current, ...patch }));
    },
    addAccount: addAccountFromPanel,
    editAccount: editAccountFromPanel,
    removeAccount: removeAccountFromPanel,
    saveAccountModels,
    setAccountDefaultModel,
    probeAccountModels,
  });

  /**
   * 连接自检：逐项**主动**探测（不吃缓存），给出 ✓/✗/⚠ 清单，便于排障。
   *
   * 会真实调用 CNB（whoAmI / 权限探测 / 仓库 / 工作区列表），所以是手动触发、可能耗时数秒；
   * 只读，不启动工作区（不走 monitor.sync，避免 autostart 副作用）。
   */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/diagnose`,
    handler: async (request, response) => {
      const method = String(request.method).toUpperCase();
      if (method !== 'GET' && method !== 'POST') {
        sendJson(response, 405, { ok: false, reason: 'method' });
        return;
      }
      const list = [...monitors.values()];
      const accounts = await Promise.all(list.map(async (monitor) => {
        const token = monitor.token;
        const repo = monitor.repo;
        const org = orgOf(repo);
        const checks = [];
        // 令牌
        let me;
        try { me = await cnb.whoAmI(token); } catch (error) {
          checks.push({ key: 'token', ok: null, detail: `暂时无法连接 CNB · ${error?.message || error}` });
        }
        if (me !== undefined) {
          checks.push(me
            ? { key: 'token', ok: true, detail: `令牌有效 · ${me.username || me.id || ''}`.trim() }
            : { key: 'token', ok: false, detail: '令牌无效或已过期 · 重新生成' });
        }
        // 必需权限
        try {
          const probed = await cnb.probeScopes(token, { org });
          const missing = Array.isArray(probed.missing) ? probed.missing : [];
          checks.push({ key: 'scopes', ok: missing.length === 0, detail: missing.length ? `缺少 ${missing.join(', ')}` : 'account-engage:r / group-resource:r 正常' });
        } catch (error) {
          checks.push({ key: 'scopes', ok: null, detail: `探测失败 · ${error?.message || error}` });
        }
        // 仓库
        try {
          const exists = await cnb.repoExists(token, repo);
          checks.push({ key: 'repo', ok: exists, detail: exists ? '仓库可访问' : '仓库不存在或令牌无权' });
        } catch (error) {
          checks.push({ key: 'repo', ok: null, detail: `探测失败 · ${error?.message || error}` });
        }
        // 工作区
        try {
          const record = await cnb.pickWorkspace(token, repo);
          const lc = lifecycleOf(record);
          const map = { running: '运行中', stopped: '已停止（可点「启动」拉起）', absent: '还没有工作区', pending: '启动中' };
          checks.push({ key: 'workspace', ok: lc === 'running' ? true : 'warn', detail: map[lc] || lc });
        } catch (error) {
          checks.push({ key: 'workspace', ok: null, detail: `查询失败 · ${error?.message || error}` });
        }
        // 额度是否够用（用缓存，缺则现查一次）——补上「能不能真正接活」这一环
        try {
          const ledger = monitor.quotaCache?.ledger || await monitor.quota().catch(() => null);
          const credit = ledger?.credit;
          if (credit && Number.isFinite(Number(credit.remain)) && Number.isFinite(Number(credit.total))) {
            const remain = Number(credit.remain);
            const total = Number(credit.total);
            const pct = remainPercentOf(credit);
            const floor = Number(settings().creditFloorPercent) || 0;
            const exhausted = remain <= 0;
            const low = pct !== null && floor > 0 && pct < floor;
            checks.push({
              key: 'credit',
              ok: exhausted ? false : (low ? 'warn' : true),
              detail: `${remain} / ${total}${pct === null ? '' : `（${pct.toFixed(1)}%）`}`
                + (exhausted ? ' · 已用尽' : low ? ` · 低于保底 ${floor}%` : ''),
            });
          } else {
            checks.push({ key: 'credit', ok: null, detail: '还没取到额度' });
          }
        } catch (error) {
          checks.push({ key: 'credit', ok: null, detail: `查询失败 · ${error?.message || error}` });
        }
        // 网关可达（读监视器缓存，不额外打网关）
        checks.push({
          key: 'gateway',
          ok: monitor.reachable === true ? true : (monitor.url ? 'warn' : false),
          detail: monitor.reachable ? '可达' : (monitor.url ? '地址在但未探通/冷却中' : '暂无地址（工作区未运行）'),
        });
        // id 用账号身份（令牌指纹 + 仓库）做稳定键：label 是可显示名，可能重复或改名。
        return { id: monitor.identity, label: monitor.label, repo, checks };
      }));
      sendJson(response, 200, { ok: true, at: Date.now(), accounts });
    },
  }), 'cnb2api diagnose route');

  // ---------- 登录（令牌 → 组织 → 仓库） ----------
  //
  // 手填组织名与仓库名不现实：记不住，填错又不报错，只会静默接到别的工作区去。
  // 所以分成三步，每一步都拿真实数据回填下拉：
  //   POST /cnb2api/login/token   { token }        → 令牌是否可用，并给出可访问的组织
  //   POST /cnb2api/login/orgs    { token }        → 组织列表（含个人空间）
  //   POST /cnb2api/login/repos   { token, org }   → 该组织下的仓库，标出是否在运行
  //
  // 这三条只做查询，不写配置。写配置仍然由表单的「保存」完成 ——
  // 用户看到候选、选好、确认之后才落盘，中间不留半成品账号。

  /**
   * 备份相关路由的入口守卫。
   *
   * 这两件事值得单独做：`/backup/webdav` 会让 Host 代发任意 URL 请求，
   * 而 `text/plain` 的「简单请求」不触发预检 —— 恶意网页能盲发一次跨域 POST，
   * 让 Host 去访问用户没打算访问的地址。要求 `application/json` 能挡住这类请求
   * （带这个头的跨域请求必须先过 CORS 预检）。
   * @param {object} request - HTTP 请求。
   * @param {object} response - HTTP 响应。
   * @returns {boolean} 是否可以继续处理；false 表示已经回了错误。
   */
  function guardMutation(request, response) {
    const type = String(request.headers?.['content-type'] || '').toLowerCase();
    if (!type.includes('application/json')) {
      sendJson(response, 415, { ok: false, reason: '需要 Content-Type: application/json' });
      return false;
    }
    return true;
  }

  /**
   * 读请求体里的 JSON；空体、坏 JSON 或超限都返回空对象。
   *
   * 必须有大小上限：备份导入会把整份文件放进 body，而没有上限时一个畸形
   * 或恶意的请求就能把宿主进程的内存吃穿（这些路由监听在 Web UI 的端口上）。
   * 8MiB 足够容纳几千条账号的备份，同时是个明确的上界。
   *
   * 超限时**不销毁 socket**：销毁之后调用方再写响应会失败（ERR_STREAM_DESTROYED），
   * 用户看到的不是「太大了」而是连接中断。改为丢弃已收内容、把剩余数据读完
   * （不再累积），让响应能正常发出。
   */
  const MAX_ROUTE_BODY = 8 * 1024 * 1024;
  const readBody = async (request) => {
    const chunks = [];
    let size = 0;
    let overflow = false;
    try {
      for await (const chunk of request) {
        if (overflow) continue; // 已超限：继续读是为了让请求走完，但不再占内存
        size += chunk.length;
        if (size > MAX_ROUTE_BODY) {
          overflow = true;
          chunks.length = 0; // 立刻释放已收内容
          continue;
        }
        chunks.push(chunk);
      }
    } catch {
      // 请求被中断（客户端断开）时读取会抛错；返回空对象让调用方走「缺字段」分支，
      // 不要让整个 handler 变成未处理的 rejection（响应会挂在那里）。
      return {};
    }
    if (overflow) throw Object.assign(new Error(`请求体超过 ${Math.round(MAX_ROUTE_BODY / 1024 / 1024)}MiB 上限`), { tooLarge: true });
    if (chunks.length === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return {};
    }
  };

  /**
   * 读 body；超限时直接回 413 并返回 null，让调用方 `if (!body) return;`。
   *
   * 把「超限」收在一处，7 个路由就不必各写一遍 try/catch；
   * 语义上也终于和其他错误区分开（此前超限被降级成「缺字段 → 400」）。
   */
  const readBodyOr413 = async (request, response) => {
    try {
      return await readBody(request);
    } catch (error) {
      if (error?.tooLarge) {
        sendJson(response, 413, { ok: false, reason: error.message });
        return null;
      }
      throw error;
    }
  };

  /** 校验令牌：能读到身份就说明可用。 */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/login/token`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') {
        sendJson(response, 405, { ok: false, reason: 'method' });
        return;
      }
      const parsed = await readBodyOr413(request, response);
      if (!parsed) return;
      const { token } = parsed;
      const value = String(token || '').trim();
      if (!value) {
        sendJson(response, 400, { ok: false, reason: '令牌不能为空' });
        return;
      }
      if (/^sk-/.test(value)) {
        // 最常见的填错：把 PROXY_KEY 当令牌
        sendJson(response, 400, {
          ok: false,
          reason: '这个值以 sk- 开头，是 PROXY_KEY，不是 CNB 访问令牌',
        });
        return;
      }
      let me;
      try {
        me = await cnb.whoAmI(value);
      } catch (error) {
        // 网络/上游 5xx：不是令牌问题，别误导用户去重新生成令牌
        sendJson(response, 503, { ok: false, reason: `暂时无法连接 CNB · ${error?.message || error}` });
        return;
      }
      if (!me) {
        sendJson(response, 401, {
          ok: false,
          reason: '令牌无效或已过期 · 在 CNB 头像 → 访问令牌 重新生成',
        });
        return;
      }
      const orgs = await describeOrgs(value, me);
      // 验证令牌的同时探测关键权限：只用「无需选定仓库即可判定」的两项
      // （account-engage:r、group-resource:r）。缺失时在界面上提示，
      // 免得用户以为验证通过、后续却取不到地址或列不出工作区。
      let permissions = { checked: [], missing: [] };
      try {
        permissions = await cnb.probeScopes(value, { org: orgs.orgs[0] });
        if (permissions.missing.length > 0) permissions.message = explainScopes(permissions.missing);
      } catch { /* 探测失败不影响登录结论 */ }
      // /user 已通过 → 说明账号资料可读（account-profile:r）。把它计入「已具备」，
      // 免得权限表把这一项显示成未知/待验证、也让最小令牌清单更准确。
      if (Array.isArray(permissions.checked) && !permissions.checked.includes('account-profile:r')) {
        permissions.checked.push('account-profile:r');
      }
      sendJson(response, 200, {
        ok: true,
        username: me.username || null,
        userId: me.id || null,
        orgs: orgs.orgs,
        orgDetails: orgs.orgDetails,
        permissions,
      });
    },
  }), 'cnb2api login token');

  /** 组织列表（独立一步，便于刷新或令牌换了以后重取）。 */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/login/orgs`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') {
        sendJson(response, 405, { ok: false, reason: 'method' });
        return;
      }
      const parsed = await readBodyOr413(request, response);
      if (!parsed) return;
      const { token } = parsed;
      const value = String(token || '').trim();
      if (!value) {
        sendJson(response, 400, { ok: false, reason: '先填令牌' });
        return;
      }
      const orgs = await describeOrgs(value);
      sendJson(response, 200, { ok: true, orgs: orgs.orgs, orgDetails: orgs.orgDetails });
    },
  }), 'cnb2api login orgs');

  /**
   * 验证一个仓库的 PROXY_KEY 是否被网关接受。
   *
   * 这一步值得单独做：密钥填错不会在别处暴露 —— 账号状态看着正常、额度也读得到，
   * 只有真正发起一次模型请求才会 401。在这里先问一次，比等到对话失败再查便宜得多。
   *
   * 用 `/v1/models` 探测：它需要鉴权、但不需要额度，也不会消耗 token。
   * @returns {Promise<void>}
   */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/login/proxy-key`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') {
        sendJson(response, 405, { ok: false, reason: 'method' });
        return;
      }
      const parsed = await readBodyOr413(request, response);
      if (!parsed) return;
      const { token, repo, proxyKey } = parsed;
      const accessToken = String(token || '').trim();
      const slug = parseRepo(repo);
      const key = String(proxyKey || '').trim();
      if (!accessToken || !slug || !key) {
        sendJson(response, 400, { ok: false, reason: '需要令牌、仓库与 PROXY_KEY' });
        return;
      }
      // 借一个临时监视器现取地址：用它自己的解析链路，和真正请求时一致
      // 探测只读地址，绝不能因为 autoStart 真把工作区拉起来（烧核时）
      const probe = new Monitor({ token: accessToken, repo: slug }, { cnb, settings: () => ({ ...settings(), autoStart: false }), log: () => {} });
      await probe.sync('proxy-key-check').catch(() => {});
      if (!probe.url || !probe.reachable) {
        sendJson(response, 409, {
          ok: false,
          reason: probe.creditExhausted
            ? '工作区额度用尽，暂时无法验证密钥'
            : (probe.lastError || '工作区网关不可用，暂时无法验证密钥'),
        });
        return;
      }
      try {
        const upstream = await fetch(`${probe.url}/v1/models`, {
          headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
          signal: AbortSignal.timeout(12000),
        });
        if (upstream.ok) {
          sendJson(response, 200, { ok: true });
          return;
        }
        if (upstream.status === 401 || upstream.status === 403) {
          sendJson(response, 200, {
            ok: false,
            reason: '网关拒绝了这个密钥 · 核对仓库 .cnb.yml 里 env 的 PROXY_KEY',
          });
          return;
        }
        sendJson(response, 200, {
          ok: false,
          reason: explainUpstreamStatus(upstream.status, await upstream.text().catch(() => '')),
        });
      } catch (error) {
        sendJson(response, 200, { ok: false, reason: `无法连接网关 · ${error.message}` });
      }
    },
  }), 'cnb2api login proxy-key');

  /** 探测某账号的可用模型（网页版「探测模型」按钮）。 */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/models/probe`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') { sendJson(response, 405, { ok: false, reason: 'method' }); return; }
      const parsed = await readBodyOr413(request, response);
      if (!parsed) return;
      try {
        const r = await probeAccountModels(String(parsed.repo || ''));
        sendJson(response, 200, { ok: true, usable: r.usable, total: r.total });
      } catch (error) {
        sendJson(response, 200, { ok: false, reason: String(error?.message || error) });
      }
    },
  }), 'cnb2api models probe');

  /** 设置某账号的默认模型（网页版下拉）。 */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/models/default`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') { sendJson(response, 405, { ok: false, reason: 'method' }); return; }
      const parsed = await readBodyOr413(request, response);
      if (!parsed) return;
      try {
        const model = await setAccountDefaultModel(String(parsed.repo || ''), String(parsed.model || ''));
        sendJson(response, 200, { ok: true, model });
      } catch (error) {
        sendJson(response, 200, { ok: false, reason: String(error?.message || error) });
      }
    },
  }), 'cnb2api models default');

  /** 全量探测：并发探测所有账号的模型（网页版「全量探测」按钮）。 */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/models/probe-all`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') { sendJson(response, 405, { ok: false, reason: 'method' }); return; }
      try {
        const rows = await probeAllAccountModels();
        sendJson(response, 200, { ok: true, rows, summary: `${rows.filter((r) => r.ok).length}/${rows.length} 个账号已探测` });
      } catch (error) {
        sendJson(response, 200, { ok: false, reason: String(error?.message || error) });
      }
    },
  }), 'cnb2api models probe-all');

  /** 某组织下的仓库；标出哪些已经在运行，方便一眼选出真正在跑网关的那个。 */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/login/repos`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') {
        sendJson(response, 405, { ok: false, reason: 'method' });
        return;
      }
      const parsed = await readBodyOr413(request, response);
      if (!parsed) return;
      const { token, org } = parsed;
      const value = String(token || '').trim();
      const group = String(org || '').trim();
      if (!value) {
        sendJson(response, 400, { ok: false, reason: '先填令牌' });
        return;
      }
      if (!group) {
        sendJson(response, 400, { ok: false, reason: '先选组织' });
        return;
      }
      // 组织名合法才去查：非法名（带空格、以 . - _ 开头或结尾）发出去只会
      // 换回一个看不懂的 404，不如当场说清合法形态。
      if (!isOrgName(group)) {
        sendJson(response, 400, {
          ok: false,
          reason: '组织名只能用字母、数字、- _ .，且 - _ . 不能出现在开头或结尾',
        });
        return;
      }
      const repos = await cnb.listOrgRepos(value, group);
      sendJson(response, 200, { ok: true, repos });
    },
  }), 'cnb2api login repos');

  /**
   * 选定仓库后，就地校验该仓库的两条只读权限（读日志、工作区详情）。
   *
   * 令牌验证阶段查不了它们（要具体工作区编号）；选定一个已有工作区的仓库后才能试。
   * `repo-cnb-trigger:rw`（启动）是写操作，探测会真把工作区拉起，不在验证阶段试。
   */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/login/repo-scopes`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') {
        sendJson(response, 405, { ok: false, reason: 'method' });
        return;
      }
      const parsed = await readBodyOr413(request, response);
      if (!parsed) return;
      const { token, repo } = parsed;
      const value = String(token || '').trim();
      const slug = parseRepo(repo);
      if (!value || !slug || !slug.includes('/')) {
        sendJson(response, 400, { ok: false, reason: '需要令牌与 org/repo' });
        return;
      }
      let result = { checked: [], missing: [] };
      try {
        result = await cnb.probeRepoScopes(value, slug);
      } catch { /* 探测失败不影响选用 */ }
      sendJson(response, 200, { ok: true, checked: result.checked, missing: result.missing });
    },
  }), 'cnb2api login repo-scopes');

  /** 界面上的「启动」。只提交，不等冷启动 —— 进度由状态快照体现。 */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/start`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') {
        sendJson(response, 405, { ok: false, reason: 'method' });
        return;
      }
      // 与备份路由同样的守卫：启动会真烧核时，必须挡住 text/plain 的跨域盲发（CSRF）。
      // 只校验方法不够 —— 恶意页面一个不带 body 的简单 POST 就能把工作区拉起来。
      if (!guardMutation(request, response)) return;
      let wanted = '';
      try {
        wanted = new URL(request.url || '/', 'http://localhost').searchParams.get('account') || '';
      } catch { /* 保持空 */ }
      const list = pick(wanted);
      const monitor = list[0];
      if (!monitor) {
        sendJson(response, 404, { ok: false, reason: 'unknown-account' });
        return;
      }
      // startIfAllowed('manual', true) 内部已会强制现查额度，这里不再重复查一遍。
      const started = await monitor.startIfAllowed('manual', true);
      if (!started) {
        sendJson(response, 409, {
          ok: false,
          reason: monitor.lastStartBlockedReason || monitor.lastError || '启动失败',
        });
        return;
      }
      monitor.sync('after-start').catch(() => {});
      sendJson(response, 200, { ok: true, account: monitor.label });
    },
  }), 'cnb2api start route');

  // ---------- 备份与还原 ----------
  //
  // 界面把当前草稿发过来打包（导出），或把文件内容发过来解包（导入）。
  // 写配置仍由界面走它自己的 mutate 路径 —— 这里只做纯数据变换，
  // 避免在 Host 侧再造一条「写账号配置」的通路。

  /** 打包：{scope, password?, accounts?, settings?} → 备份文档。 */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/backup/export`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') {
        sendJson(response, 405, { ok: false, reason: 'method' });
        return;
      }
      if (!guardMutation(request, response)) return;
      // readBody 对空体/坏 JSON 返回 {}，不会抛错；只有「超过大小上限」会回 413
      const body = await readBodyOr413(request, response);
      if (!body) return;
      const scope = String(body?.scope || SCOPE.all);
      // hasOwn：否则 'constructor' / '__proto__' 这类原型键会被当成合法范围
      if (!Object.hasOwn(SCOPE, scope)) {
        sendJson(response, 400, { ok: false, reason: '未知的备份范围' });
        return;
      }
      try {
        const doc = buildBackup({
          scope,
          accounts: Array.isArray(body?.accounts) ? body.accounts : [],
          settings: body?.settings && typeof body.settings === 'object' ? body.settings : {},
          password: String(body?.password || ''),
        });
        sendJson(response, 200, { ok: true, doc, encrypted: doc.encrypted === true });
      } catch (error) {
        sendJson(response, 400, { ok: false, reason: String(error?.message || error) });
      }
    },
  }), 'cnb2api backup export');

  /**
   * 解包：{content, password?} → 账号与设置，并给出合并预览。
   *
   * 这里**不写配置**，只回报「会新增几条、覆盖几条」，让界面先确认再落盘。
   */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/backup/import`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') {
        sendJson(response, 405, { ok: false, reason: 'method' });
        return;
      }
      if (!guardMutation(request, response)) return;
      const body = await readBodyOr413(request, response);
      if (!body) return;
      try {
        const parsed = parseBackup(String(body?.content || ''), String(body?.password || ''));
        // 合并预览：拿界面传来的现有账号算，不读 Host 自己的配置（界面才是草稿的真相）
        const existing = Array.isArray(body?.existing) ? body.existing : [];
        const merged = mergeAccounts(existing, parsed.accounts);
        sendJson(response, 200, {
          ok: true,
          scope: parsed.scope,
          accounts: parsed.accounts,
          settings: parsed.settings,
          exportedAt: parsed.exportedAt,
          added: merged.added,
          replaced: merged.replaced,
          merged: merged.accounts,
        });
      } catch (error) {
        sendJson(response, 200, { ok: false, reason: String(error?.message || error) });
      }
    },
  }), 'cnb2api backup import');

  /**
   * WebDAV：{action: 'upload'|'download', url, username?, password?, content?}。
   *
   * 由 Host 代发请求：WebDAV 服务器普遍不带 CORS 头，浏览器直连会被拦。
   */
  ctx.effect(() => webServerOf()?.register({
    kind: 'exact',
    path: `${BASE}/backup/webdav`,
    handler: async (request, response) => {
      if (String(request.method).toUpperCase() !== 'POST') {
        sendJson(response, 405, { ok: false, reason: 'method' });
        return;
      }
      if (!guardMutation(request, response)) return;
      const body = await readBodyOr413(request, response);
      if (!body) return;
      const action = String(body?.action || '');
      const url = String(body?.url || '').trim();
      const username = String(body?.username || '');
      const password = String(body?.password || '');
      try {
        if (action === 'upload') {
          const result = await davPut({ url, username, password, content: String(body?.content || '') });
          sendJson(response, 200, { ok: true, url: result.url, bytes: result.bytes });
          return;
        }
        if (action === 'download') {
          const result = await davGet({ url, username, password });
          sendJson(response, 200, { ok: true, url: result.url, content: result.content });
          return;
        }
        sendJson(response, 400, { ok: false, reason: 'action 只能是 upload 或 download' });
      } catch (error) {
        sendJson(response, 200, { ok: false, reason: String(error?.message || error) });
      }
    },
  }), 'cnb2api backup webdav');

  // ---------- 定时自动备份（WebDAV） ----------
  // 与「保存后备份」不同：这里由 Host 按间隔自动上传，必须有持久化的加密口令，
  // 否则会把含令牌的备份明文传到远端 —— 没设口令就跳过并如实上报状态。
  const autoBackup = { lastAt: 0, lastState: 'idle', lastError: '', running: false };
  const AUTO_BACKUP_TICK_MS = 5 * 60 * 1000;

  async function runScheduledBackup() {
    const s = settings();
    if (!s.webdavUrl || !(s.autoBackupEveryHours > 0)) {
      // 定时备份没开：状态复位成 off，别让上一次的 skipped/failed 一直挂着，
      // 否则界面上分不清「关了」和「跳过」。
      if (autoBackup.lastState !== 'off') {
        autoBackup.lastState = 'off';
        autoBackup.lastError = '';
      }
      return;
    }
    if (autoBackup.running) return;
    const intervalMs = s.autoBackupEveryHours * 3600 * 1000;
    if (autoBackup.lastAt && Date.now() - autoBackup.lastAt < intervalMs) return;
    autoBackup.running = true;
    try {
      if (!s.backupPassword) {
        autoBackup.lastState = 'skipped';
        autoBackup.lastError = '未设置备份口令，已跳过（避免明文上传含令牌的备份）';
        // 不更新 lastAt：用户随后补上口令，下个 tick 就能开始，而不用等满一个间隔
        return;
      }
      const doc = buildBackup({ scope: 'all', accounts: readAccounts(config), settings: s, password: s.backupPassword });
      // 目录地址（尾斜杠，或末段无扩展名）→ 追加按「北京时间日期」命名的文件，保留每日副本；
      // 其余当作文件地址覆盖同一文件。
      const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      let url = s.webdavUrl;
      try {
        const u = new URL(url);
        const seg = u.pathname.split('/').pop() || '';
        if (u.pathname.endsWith('/') || !seg.includes('.')) {
          url = url.replace(/\/+$/, '') + `/cnb2api-backup-${day}.json`;
        }
      } catch { /* 非法 URL 交给 davPut 报错 */ }
      await davPut({ url, username: s.webdavUser, password: s.webdavPassword, content: JSON.stringify(doc) });
      autoBackup.lastAt = Date.now();
      autoBackup.lastState = 'ok';
      autoBackup.lastError = '';
      log(`定时备份已上传 · ${url}`);
    } catch (error) {
      // 失败做短退避（约 5 分钟后再试），而不是等满整个间隔
      autoBackup.lastAt = Date.now() - intervalMs + 5 * 60 * 1000;
      autoBackup.lastState = 'failed';
      autoBackup.lastError = String(error?.message || error);
      log(`定时备份失败 · ${autoBackup.lastError}`);
    } finally {
      autoBackup.running = false;
    }
  }

  ctx.effect(() => {
    const timer = setInterval(() => { runScheduledBackup().catch(() => {}); }, AUTO_BACKUP_TICK_MS);
    timer?.unref?.();
    // 启动 30s 后再跑一次（别和初始化抢资源）
    const first = setTimeout(() => { runScheduledBackup().catch(() => {}); }, 30_000);
    first?.unref?.();
    return () => { clearInterval(timer); clearTimeout(first); };
  });

  log(`已就绪 · ${monitors.size} 个账号 · 工具 cnb2api_status / cnb2api_start / cnb2api_quota`
    + ` · 网关 ${settings().gatewayHost}:${settings().gatewayPort}/v1 · 快照 ${BASE}/status`);
}

/**
 * 由监视器的额度采样算出一条轻量趋势（供 /status 给界面画线 + 预估用量）。
 * 只取「当前总额」这一段：跨自然月重置后 total 变化，旧样本不可比。
 * @param {object} monitor - 监视器。
 * @returns {{series?: object[], perDay?: number|null, etaDays?: number|null}} 趋势。
 */
function trendOf(monitor) {
  const hist = Array.isArray(monitor?.history) ? monitor.history : [];
  if (hist.length === 0) return {};
  const curTotal = hist[hist.length - 1].total;
  let start = 0;
  for (let i = hist.length - 1; i >= 0; i -= 1) {
    if (hist[i].total !== curTotal) { start = i + 1; break; }
  }
  const seg = hist.slice(start);
  if (seg.length === 0) return {};
  const round1 = (n) => Math.round(n * 10) / 10;
  const pct = (s) => (curTotal > 0 ? round1((s.consumed / curTotal) * 100) : 0);
  // 下采样到 <= 48 点：够画线，又不撑大响应
  const step = Math.max(1, Math.ceil(seg.length / 48));
  const series = [];
  for (let i = 0; i < seg.length; i += step) series.push({ t: seg[i].at, p: pct(seg[i]) });
  const lastPt = seg[seg.length - 1];
  if (series[series.length - 1].t !== lastPt.at) series.push({ t: lastPt.at, p: pct(lastPt) });
  let perDay = null;
  let etaDays = null;
  const first = seg[0];
  const spanMs = lastPt.at - first.at;
  if (spanMs >= 30 * 60 * 1000) {
    const delta = lastPt.consumed - first.consumed;
    if (delta > 0) {
      perDay = round1(delta / (spanMs / 86400000));
      if (perDay > 0 && Number.isFinite(lastPt.remain)) etaDays = round1(Math.max(0, lastPt.remain / perDay));
    }
  }
  return { series, perDay, etaDays };
}

/**
 * 把一笔额度转成界面要的形状。
 *
 * 数字原样给出（保留精度），由界面决定显示几位：后台四舍五入会让
 * 「1166.04 / 1166」这种真实情况变成看起来不可能的「1166 / 1166」。
 * @param {object} ledger - {@link settle} 的结果。
 * @returns {object} 界面消费的形状。
 */
function ledgerView(ledger) {
  const view = consumption(ledger);
  return {
    used: ledger.used,
    total: ledger.total,
    remain: ledger.remain,
    frozen: ledger.frozen,
    // 真实消耗 = 已用 + 冻结。冻结那一刻就从额度里扣掉了，
    // 进度条必须用它，否则会严重低估（实测 41% vs 真实 96%）。
    consumed: view.consumed,
    percent: ledger.usedPercent,
    bonus: ledger.bonus,
    exhausted: ledger.remain <= 0,
    note: describeBonus(ledger),
  };
}

/**
 * 发一段 JSON。
 * @param {object} response - node 响应。
 * @param {number} status - 状态码。
 * @param {object} value - 正文。
 */
function sendJson(response, status, value) {
  const text = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
}

