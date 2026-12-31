// cnb2api · 一个账号的监视器
//
// 每个账号一个实例，负责三件事，别的一概不管：
//   1. 周期性查明工作区的三项事实：在不在跑、地址是多少、额度还剩多少；
//   2. 停掉了就拉起来（先查额度，用尽则不拉）；
//   3. 对外提供一份只读快照，界面与工具都读它。
//
// 与上一版最大的区别：快照里是**原始事实**（lifecycle / reachable / creditExhausted /
// broken / starting），不是拼好的字符串。结论由 lib/state.mjs 从事实推出，
// 所以界面、工具、日志三处说同一件事，不会各算一套。

import { hostOf, maskHost, orgOf } from './address.mjs';
import { coreHoursShortage, isExhausted, remainPercentOf, settleQuota } from './quota.mjs';
import { LIFECYCLE, lifecycleOf } from './state.mjs';

/** 巡检最小间隔：再密也不会有新信息，只会给 CNB 接口压力。 */
const MIN_INTERVAL_SECONDS = 30;

/** 启动提交后的冷却：工作区从提交到 running 要几十秒，不设冷却会打成连发。 */
export const START_COOLDOWN_MS = 60_000;

/** 同一份额度结论的复用期，避免一次巡检里重复打三个接口。 */
const QUOTA_TTL_MS = 60_000;

/** 就绪后多久重新探一次地址健康（避免每读一次界面就打一次网关）。 */
const HEALTH_TTL_MS = 15_000;

/** 额度趋势采样：最多保留多少个点、两点最小间隔（内存环形缓冲，重启清空）。 */
const HISTORY_MAX = 288;
const HISTORY_MIN_GAP_MS = 5 * 60 * 1000;

/**
 * 一个账号的监视器。
 *
 * 状态字段直接放在实例上（不做 Proxy、不用 AsyncLocalStorage）：一个实例只服务
 * 一个账号，调用方拿到实例就拿到了它的全部状态，没有"当前账号"这种隐式上下文。
 */
export class Monitor {
  /**
   * @param {object} account - 账号配置。
   * @param {string} account.token - CNB 访问令牌。
   * @param {string} account.repo - `org/repo`。
   * @param {string} [account.proxyKey] - 该仓库网关的 PROXY_KEY。
   * @param {string} [account.branch] - 启动用的分支。
   * @param {number} [account.port] - 网关端口。
   * @param {object} deps - 依赖。
   * @param {object} deps.cnb - lib/cnb.mjs 的客户端。
   * @param {object} deps.settings - 取当前设置的回调集合。
   * @param {(line: string) => void} [deps.log] - 日志。
   */
  constructor(account, deps) {
    this.token = String(account.token || '').trim();
    this.repo = String(account.repo || '').trim();
    this.proxyKey = String(account.proxyKey || '').trim();
    this.branch = String(account.branch || '').trim();
    this.port = Number(account.port) || 0;

    this.cnb = deps.cnb;
    this.settings = deps.settings || (() => ({}));
    this.log = deps.log || (() => {});
    this.onHistoryChange = typeof deps.onHistoryChange === 'function' ? deps.onHistoryChange : null;

    /** 身份：令牌指纹 + 仓库，配置热更新时用它判断是不是同一个账号。 */
    this.identity = `${fingerprint(this.token)}@${this.repo}`;

    // ---- 事实与展示素材 ----
    this.resetFacts();
    // 用量趋势采样持久化（accounts[].creditSamples）——重启后仍能画趋势
    try {
      const raw = JSON.parse(String(account.creditSamples || '[]'));
      if (Array.isArray(raw)) this.history = raw.filter((x) => x && Number(x.at) > 0 && Number.isFinite(Number(x.total)) && Number.isFinite(Number(x.remain))).slice(-HISTORY_MAX);
    } catch { /* 坏数据忽略 */ }

    // ---- 内部节流 ----
    this.lastStartAt = 0;
    this.lastStartBlockedReason = null;
    // 该阻断是否为「终态」（额度用尽 / 低于保底线）：终态让 waitUntilReady 立即放弃；
    // 而「刚刚已提交过启动」的冷却只是临时状态，不能据此判定启动失败。
    this.startBlockTerminal = false;
    this.quotaCache = null;
    this.lastHealthAt = 0;
    this.timer = null;
    this.inFlight = null;
    this.startInFlight = null;
    this.quotaInFlight = null;
    this.warned = new Set();
  }

  /**
   * 把「查出来的结论」全部清空。
   *
   * 构造器和「换凭据」共用同一份清单 —— 之前换凭据只清了 url/quotaCache，
   * 留下了 creditExhausted、lifecycle 等旧账号的结论，切换瞬间界面会显示
   * 上一个账号的状态。
   * @returns {void}
   */
  resetFacts() {
    this.lifecycle = LIFECYCLE.absent;
    this.url = null;
    this.reachable = false;
    this.creditExhausted = false;
    this.broken = false;
    this.starting = false;
    this.noWorkspace = false;
    this.username = '';
    // 健康缓存的时间戳也要一起清：换凭据/换仓库后它属于上一个账号，
    // 留着会让「这个 URL 刚探测过」的 TTL 判断失去意义。
    this.lastHealthAt = 0;
    this.workspaceId = null;
    this.workspaceBranch = '';
    this.runningSince = 0;
    this.lastError = null;
    this.lastCheckedAt = 0;
    this.warned = new Set();
    // 额度趋势采样（用量看板）——换账号/换凭据时一并清空
    this.history = [];
  }

  /**
   * 记录一次额度采样，用于用量趋势。同一总额且距上次不足最小间隔时只更新最后一点，
   * 避免巡检频繁时把缓冲刷爆；总额变化（如自然月重置）则另起一点。
   * @param {{total?:number, remain?:number}|null} credit - 额度账目。
   * @returns {void}
   */
  recordCreditSample(credit) {
    const rawTotal = credit?.total;
    const rawRemain = credit?.remain;
    // null/undefined 不能交给 Number()（Number(null)=0 会被当成合法总额）
    if (rawTotal === null || rawTotal === undefined || rawRemain === null || rawRemain === undefined) return;
    const total = Number(rawTotal);
    const remain = Number(rawRemain);
    if (!Number.isFinite(total) || !Number.isFinite(remain) || total <= 0) return;
    const now = Date.now();
    const consumed = Math.max(0, total - remain);
    const last = this.history[this.history.length - 1];
    if (last && last.total === total && now - last.at < HISTORY_MIN_GAP_MS) {
      last.at = now;
      last.remain = remain;
      last.consumed = consumed;
      this.onHistoryChange?.();
      return;
    }
    this.history.push({ at: now, total, remain, consumed });
    if (this.history.length > HISTORY_MAX) this.history.splice(0, this.history.length - HISTORY_MAX);
    this.onHistoryChange?.();
  }

  /** 界面上显示的账号名：`用户 | 组织/仓库`。 */
  get label() {
    return this.username ? `${this.username} | ${this.repo}` : this.repo || '未配置';
  }

  /** 巡检间隔（秒），受 30 秒下限保护。 */
  get intervalSeconds() {
    return Math.max(MIN_INTERVAL_SECONDS, Number(this.settings()?.checkSeconds) || 120);
  }

  /** 工作区停止后是否自动拉起。 */
  get autoStart() {
    return this.settings()?.autoStart !== false;
  }

  /** 网关端口：账号上没写就用全局设置。 */
  get gatewayPort() {
    // 0 是合法值（让内核分配端口），不能用 `||` 兜底把它吞成默认值。
    // 账号级与全局级都按「是否有有限数」判断，与 lib/index.mjs 的 finiteOr 同口径。
    if (Number.isFinite(Number(this.port)) && Number(this.port) > 0) return Number(this.port);
    const global = Number(this.settings()?.port);
    if (Number.isFinite(global) && global >= 0) return global;
    return 9001;
  }

  /** 启动用的分支：账号上没写就用全局设置。 */
  get startBranch() {
    return this.branch || String(this.settings()?.branch || '') || 'main';
  }

  /**
   * 只记一次同一类警告。
   *
   * **键和文案分开**：之前去重键就是整条消息，而保底线提示把实时百分比
   * 拼在消息里，每轮都不一样 → 去重形同虚设，每两分钟刷一行。
   * @param {string} key - 稳定标识（同一类问题始终相同）。
   * @param {string} [message] - 要打印的文案，默认同 key。
   */
  warnOnce(key, message) {
    const text = message === undefined ? key : message;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.log(`[${this.label}] ${text}`);
  }

  /** 清掉去重记录，让下一次警告能再出现（状态恢复后调用）。 */
  clearWarnings() {
    this.warned.clear();
  }

  /**
   * 同步一轮：查明事实、必要时拉起工作区。并发调用合并成一次。
   * @param {string} [reason] - 触发原因，只用于日志。
   * @returns {Promise<void>}
   */
  async sync(reason = 'tick') {
    if (this.inFlight) return this.inFlight;
    const run = this.runSync(reason);
    const wrapped = run.finally(() => {
      // 只清自己那份：换凭据时 replaceCredentials 会把 inFlight 置空并让新 sync 起跑，
      // 旧一轮结束时不能把新的 inFlight 也抹掉，否则去重短暂失效。
      if (this.inFlight === wrapped) this.inFlight = null;
    });
    this.inFlight = wrapped;
    return this.inFlight;
  }

  /**
   * 一轮巡检的实际内容。
   * @param {string} reason - 触发原因。
   * @returns {Promise<void>}
   */
  async runSync(reason) {
    this.lastCheckedAt = Date.now();
    if (!this.token) {
      this.broken = true;
      this.lastError = '尚未填写 CNB 访问令牌';
      return;
    }
    if (!this.repo.includes('/')) {
      this.broken = true;
      this.lastError = this.repo ? `仓库名不完整 · 需要 org/repo，当前是 ${this.repo}` : '尚未填写仓库';
      return;
    }

    // 这一轮的账号身份。途中若 replaceCredentials 换了账号，旧请求回来时
    // 写回的所有事实都属于上一个账号 —— 尤其是 workspaceId，它会被拿去
    // 取地址，于是新账号的流量会被导到旧工作区。
    const generation = this.identity;

    try {
      const record = await this.cnb.pickWorkspace(this.token, this.repo);
      if (generation !== this.identity) return;
      this.lifecycle = lifecycleOf(record);

      if (!record) {
        this.clearWorkspace();
        const repoExists = await this.cnb.repoExists(this.token, this.repo);
        // 换凭据竞态：旧账号的探测结果不能写进新账号
        if (generation !== this.identity) return;
        if (!repoExists) {
          this.broken = true;
          this.lastError = `仓库 ${this.repo} 不存在，或令牌无权访问`;
          return;
        }
        this.broken = false;
        // 先记下「本来就没有工作区」这个事实；启动成功会改写 lastError 成「已提交启动」，
        // 但界面上的 note 要能回答问题本身，所以在启动前把原因留在 noWorkspace 里。
        this.lastError = '该仓库还没有工作区';
        if (this.autoStart) {
          this.noWorkspace = true;
          const started = await this.startIfAllowed('create');
          if (generation !== this.identity) return;
          // 没拉起来时把原因说出来（额度用尽 / 缺权限 / 冷却中）。
          // 与「已停止」分支保持同一套处理：用户看到「还没有工作区」
          // 会以为点一下就能建，实际可能是额度没了。
          if (!started) this.lastError = this.lastStartBlockedReason || this.lastError;
        }
        return;
      }

      this.noWorkspace = false;
      this.workspaceId = record.sn || null;
      this.workspaceBranch = record.branch || this.startBranch;
      this.runningSince = parseStartTime(record);
      this.broken = false;

      // 刚提交启动、平台还在 building：等它就绪，**绝不再提交一次**。
      // 之前这里落进了「已停止」分支，60 秒冷却一过就重复建工作区。
      if (this.lifecycle === LIFECYCLE.pending) {
        this.starting = true;
        this.url = null;
        this.reachable = false;
        this.lastError = '已提交启动 · 等待工作区就绪';
        // 等待期间也要刷额度：`stateOf` 在 starting 时优先报「启动中」，
        // 而额度可能在等待这几分钟里被同组织别的仓库用尽 —— 不刷的话
        // 界面会一直说「启动中」，实际上等下去也是白等（额度已归零）。
        await this.quota().catch(() => {});
        if (generation !== this.identity) return;
        if (this.starting && this.creditExhausted) {
          this.lastError = 'AI credits 已用尽 · 启动无法完成，额度恢复后会自动重试';
        }
        return;
      }

      if (this.lifecycle !== LIFECYCLE.running) {
        this.url = null;
        this.reachable = false;
        this.starting = false;
        this.lastError = '工作区已停止';
        if (this.autoStart) {
          // 没拉起来（额度用尽/缺权限）时，原因比「已停止」有用得多 ——
          // 用户看到「已停止」会以为点一下就能起来，实际是额度没了。
          const started = await this.startIfAllowed('restart');
          if (generation !== this.identity) return;
          if (!started) this.lastError = this.lastStartBlockedReason || this.lastError;
        } else {
          // 关了自动启动不代表不用查额度：面板要能回答「为什么起不来」，
          // 「额度用尽」和「缺权限」是两种完全不同的处置。
          await this.quota().catch(() => {});
        }
        return;
      }

      // 在跑：取地址并确认可用
      this.starting = false;
      const url = await this.cnb.resolveUrl(this.token, this.repo, record.sn, this.gatewayPort);
      // 换号后旧请求回来：这个 url 属于上一个账号的工作区，写进 this.url
      // 会让网关把新账号的流量打到旧工作区。
      if (generation !== this.identity) return;
      if (!url) {
        this.reachable = false;
        // 取不到地址有两种原因：日志还没打印 PROXY_URI，或日志接口本身 5xx/超时
        // （urlFromLog 对非权限错误回 null）。文案要把两种都说上，否则
        // 接口故障会被误看成「再等等就好」。
        this.lastError = '工作区在运行，但取不到网关地址 · 日志可能尚未输出，或日志接口暂时不可用';
        return;
      }
      const changed = url !== this.url;
      this.url = url;
      // 地址变了立刻采用，哪怕这会儿还没探通：新工作区起来时代理要几十秒才监听，
      // 因为「暂时不健康」丢掉新地址，会一直卡在已经失效的旧地址上。
      if (changed) this.lastHealthAt = 0;
      const reachable = await this.probe();
      if (generation !== this.identity) return;
      this.reachable = reachable;
      this.lastError = reachable ? null : '工作区在运行，但网关地址连不上';
      if (reachable) this.clearWarnings();
      // 在跑也要刷额度：额度耗尽的事实只在 quota() 里更新，而状态结论
      // （stateOf 的 noCredit）依赖它。不刷的话工作区一直跑着时界面会一直
      // 显示「就绪」，直到用户手动点开面板去查。按 TTL 低频刷新即可。
      if (!this.quotaCache || Date.now() - this.quotaCache.at >= QUOTA_TTL_MS) {
        await this.quota().catch(() => {});
      }
    } catch (error) {
      const message = this.cnb.describe(error);
      this.reachable = false;
      this.lastError = message;
      // 查不到状态就不再是「启动中」：否则接口一故障，界面会一直显示
      // 「启动中」且不给启动按钮（actionOf 在 starting 时返回 none），
      // 用户连手动介入的机会都没有。
      this.starting = false;
      // 去重键用稳定标识，不要拿装配了动态内容的整条消息当键：
      // 那样每次内容略有不同就重新打印一遍，去重形同虚设。
      if (error?.permission || error?.status === 401 || error?.frozen) {
        this.broken = true;
        this.warnOnce('sync:auth', message);
      }
    }
  }

  /** 清掉与具体工作区有关的一切（仓库下一条记录都没有时用）。 */
  clearWorkspace() {
    this.workspaceId = null;
    this.workspaceBranch = '';
    this.runningSince = 0;
    this.url = null;
    this.reachable = false;
    this.starting = false;
  }

  /**
   * 探活，带短期缓存：界面可能频繁读，不必每次都打网关。
   * @param {boolean} [force] - 忽略缓存。
   * @returns {Promise<boolean>} 是否可达。
   */
  async probe(force = false) {
    if (!this.url) return false;
    if (!force && this.reachable && Date.now() - this.lastHealthAt < HEALTH_TTL_MS) return true;
    const ok = await this.cnb.healthy(this.url, 8000);
    this.lastHealthAt = Date.now();
    return ok;
  }

  /**
   * 查额度，带短期缓存。
   * @param {boolean} [force] - 忽略缓存。
   * @returns {Promise<object>} {@link settleQuota} 的结果。
   */
  async quota(force = false) {
    const org = orgOf(this.repo);
    if (!org || !this.token) return { failures: ['令牌或仓库尚未配置'] };
    const cached = this.quotaCache;
    if (!force && cached && cached.org === org && Date.now() - cached.at < QUOTA_TTL_MS) {
      return cached.ledger;
    }
    // 同一时刻只允许一次在途查询：一次 miss 会被多个入口同时触发
    // （面板读、工具读、启动闸门读），否则会各打三遍接口、互相覆盖结果。
    if (this.quotaInFlight) return this.quotaInFlight;
    // 记下发起时的账号身份：途中若 replaceCredentials 换了账号，
    // 旧请求回来不能把上一个账号的额度写进缓存（同组织下尤其隐蔽）。
    const generation = this.identity;
    const flight = (async () => {
      const raw = await this.cnb.readQuota(this.token, org, force ? 20000 : 8000);
      const ledger = settleQuota(raw, raw.failures);
      if (generation !== this.identity) return ledger;
      this.quotaCache = { org, at: Date.now(), ledger };
      // 额度归零会改变状态结论，这里顺手更新事实
      this.creditExhausted = isExhausted(ledger.credit);
      this.recordCreditSample(ledger.credit);
      return ledger;
    })().finally(() => {
      // 只在「还是自己」时才清空：换号后新查询可能已把引用换成自己的 Promise，
      // 旧查询的 finally 不能把新查询一并清掉，否则单飞去重会短暂失效、多打接口。
      if (this.quotaInFlight === flight) this.quotaInFlight = null;
    });
    this.quotaInFlight = flight;
    return flight;
  }

  /**
   * 拉起工作区：先查额度，用尽则不启动。
   *
   * 「查不到就放行」是刻意的：缺 group-resource:r、接口偶尔抽风，都不能当成额度用尽。
   * 拦住一个本来能用的工作区，比放过一个注定被 402 拒绝的更糟。
   * @param {'create'|'restart'|'manual'} intent - 意图，只用于日志。
   * @param {boolean} [forceQuota] - 不信额度缓存。
   * @returns {Promise<boolean>} 是否已提交启动。
   */
  async startIfAllowed(intent, forceQuota = false) {
    this.lastStartBlockedReason = null;
    this.startBlockTerminal = false;
    // 两道闸都要**同步**占位：冷却检查与 lastStartAt 写入之间隔着两个 await，
    // 并发进入（自动巡检 + 手动工具 + waitUntilReady）会双双看到旧值 → 双发启动。
    if (this.startInFlight) return this.startInFlight;
    if (Date.now() - this.lastStartAt < START_COOLDOWN_MS) {
      // **返回 false 而不是 true**：true 的约定是「已提交启动」。
      // 冷却期内什么都没提交，回 true 会让 /start 回 200 ok:true、
      // 让工具等满 90 秒后报告「已提交」——用户失去唯一的补救手段，
      // 还被系统告知成功了。
      const left = Math.ceil((START_COOLDOWN_MS - (Date.now() - this.lastStartAt)) / 1000);
      this.lastStartBlockedReason = `刚刚已提交过启动 · ${left} 秒后可重试`;
      this.startBlockTerminal = false; // 冷却只是临时：正在启动的那次还可能成功
      return false;
    }
    return this.beginStart(intent, forceQuota);
  }

  /**
   * 真正执行一次启动；由 {@link startIfAllowed} 串行化。
   * @param {string} intent - 触发原因。
   * @param {boolean} forceQuota - 是否强制刷新额度。
   * @returns {Promise<boolean>} 是否已提交启动。
   */
  async beginStart(intent, forceQuota) {
    const generation = this.identity;
    const run = (async () => {
    const ledger = await this.quota(forceQuota).catch(() => null);
    // 换凭据竞态：旧账号的额度结论不能写进新账号
    if (generation !== this.identity) return false;
    if (isExhausted(ledger?.credit)) {
      this.creditExhausted = true;
      this.lastStartBlockedReason = 'AI credits 已用尽 · 额度恢复后会自动启动';
      this.startBlockTerminal = true;
      this.warnOnce('start-blocked:exhausted', this.lastStartBlockedReason);
      return false;
    }
    // 保底硬停：低于保底线就不再启动。启动本身要烧核时，
    // 而起起来也没多少额度可用 —— 不如把余量留着。
    const floor = Number(this.settings().creditFloorPercent) || 0;
    const ratioPct = remainPercentOf(ledger?.credit);
    if (floor > 0 && ratioPct !== null) {
      if (ratioPct < floor) {
        this.lastStartBlockedReason =
          `余额低于保底线 ${floor}% · 停止使用这个账号（可用 ${ratioPct.toFixed(2)}%）`;
        this.startBlockTerminal = true;
        this.warnOnce('start-blocked:floor', this.lastStartBlockedReason);
        return false;
      }
    }
    const frozenFailure = (ledger?.failures || []).find((x) => String(x).includes('冻结'));
    if (frozenFailure) {
      this.lastStartBlockedReason = frozenFailure;
      this.startBlockTerminal = true;
      this.warnOnce('start-blocked:frozen', frozenFailure);
      return false;
    }
    const coreShort = coreHoursShortage(ledger);
    if (coreShort) {
      this.lastStartBlockedReason = coreShort;
      this.startBlockTerminal = true;
      this.warnOnce('start-blocked:corehours', coreShort);
      return false;
    }

    try {
      this.log(`[${this.label}] ${intent === 'create' ? '正在创建工作区' : '工作区已停止 · 正在启动'}`);
      await this.cnb.startWorkspace(this.token, this.repo, this.startBranch);
      if (generation !== this.identity) return false;
      this.lastStartAt = Date.now();
      this.starting = true;
      this.lastError = '已提交启动 · 网关通常 30–90 秒内就绪';
      return true;
    } catch (error) {
      if (generation !== this.identity) return false;
      // 失败也要记一次时间：否则每轮巡检都重发一次写请求（日志被 warnOnce
      // 去重了，看起来风平浪静，实际每 2 分钟打一次 CNB 的写接口）。
      this.lastStartAt = Date.now();
      if (error?.permission) {
        this.lastError = '无法自动启动 · 令牌缺少启动权限';
        this.warnOnce('start-failed:permission', `${this.lastError} · 地址仍会跟随 · 需要 repo-cnb-trigger:rw`);
      } else {
        this.lastError = `启动失败 · ${this.cnb.describe(error)}`;
        // 每轮 tick 都打一行同样的话没有意义，与其他警告一样去重
        this.warnOnce('start-failed', this.lastError);
      }
      return false;
    }
    })();
    const wrapped = run.finally(() => {
      // 只清自己那份：换凭据会作废旧 flight 并让新启动起跑，旧一轮结束不能把新的抹掉
      if (this.startInFlight === wrapped) this.startInFlight = null;
    });
    this.startInFlight = wrapped;
    return this.startInFlight;
  }

  /**
   * 等到就绪：退避轮询，直到拿到可用地址或预算耗尽。
   * @param {number} budgetMs - 预算。
   * @param {AbortSignal} [signal] - 取消信号。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async waitUntilReady(budgetMs, signal) {
    const deadline = Date.now() + budgetMs;
    let gap = 700;
    while (Date.now() < deadline) {
      if (signal?.aborted) return false;
      await this.sync('wait');
      if (this.url && this.reachable) return true;
      if (this.broken) return false;
      if (this.startBlockTerminal) return false;
      const left = deadline - Date.now();
      if (left <= 0) break;
      // 可取消的退避：signal 一 abort 就立刻返回，且定时器一定被清掉
      const aborted = await new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          // 正常返回时也要摘掉监听，否则每等一轮就挂一个 listener，
          // 长预算下会堆到 MaxListenersExceededWarning。
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const timer = setTimeout(() => finish(false), Math.min(gap, left));
        const onAbort = () => finish(true);
        if (signal) {
          if (signal.aborted) { finish(true); return; }
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
      if (aborted) return false;
      gap = Math.min(5000, Math.round(gap * 1.7));
    }
    return false;
  }

  /** 启动周期巡检。首次启动时立刻跑一轮，不等第一个周期。 */
  /**
   * 按当前巡检间隔装上周期定时器。
   *
   * `start()` 与 `reschedule()` 共用这一处，免得两边的建定时器代码各自漂移。
   * @returns {void}
   */
  arm() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.sync('interval').catch(() => {});
    }, this.intervalSeconds * 1000);
    this.timer.unref?.();
  }

  start() {
    if (this.timer) return this.inFlight || undefined;
    this.arm();
    return this.sync('initial');
  }

  /** 停掉周期巡检。 */
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 配置改了巡检间隔后，按新值重建周期定时器（monitor 不重建，已开的会话不受影响）。 */
  reschedule() {
    if (!this.timer) return;
    this.arm();
  }

  /**
   * 快照：只读、纯数据，界面与工具都读它。
   * @returns {object} 快照。
   */
  snapshot() {
    return {
      label: this.label,
      repo: this.repo,
      lifecycle: this.lifecycle,
      url: this.url,
      host: this.url ? maskHost(hostOf(this.url)) : null,
      reachable: this.reachable,
      creditExhausted: this.creditExhausted,
      broken: this.broken,
      noWorkspace: this.noWorkspace,
      starting: this.starting,
      workspaceId: this.workspaceId,
      branch: this.workspaceBranch || null,
      runningSince: this.runningSince || null,
      lastError: this.lastError,
      // 启动被拦的具体原因（额度用尽 / 保底线 / 冷却中）。
      // 以前它只存在于实例字段里、不进快照，界面只能看到一个更模糊的 lastError。
      startBlockedReason: this.lastStartBlockedReason || null,
      lastCheckedAt: this.lastCheckedAt || null,
    };
  }

  /**
   * 换凭据后作废旧结论。
   * @param {object} account - 新配置。
   */
  replaceCredentials(account) {
    // 只有在「CNB 侧身份真变了」时才重置启动冷却。
    // 端口 / 分支 / PROXY_KEY 的改动不影响平台侧的工作区状态，重置冷却会让
    // 「刚提交启动、平台还在 building」时又提交一次，重复创建工作区。
    const sameAccount = `${fingerprint(String(account.token || '').trim())}@${String(account.repo || '').trim()}` === this.identity;
    this.token = String(account.token || '').trim();
    this.repo = String(account.repo || '').trim();
    this.identity = `${fingerprint(this.token)}@${this.repo}`;
    this.proxyKey = String(account.proxyKey || '').trim();
    this.branch = String(account.branch || '').trim();
    this.port = Number(account.port) || 0;
    // 换凭据 = 换了一个账号：所有「查出来的结论」都要作废。
    // 之前只清了 url/quotaCache，creditExhausted、lifecycle 仍是旧账号的，
    // 切换瞬间界面会显示上一个账号的状态。
    this.resetFacts();
    // resetFacts 会清空 history；从持久化的 creditSamples 里放回来（换凭据不该让趋势凭空消失）
    try {
      const raw = JSON.parse(String(account.creditSamples || '[]'));
      if (Array.isArray(raw)) this.history = raw.filter((x) => x && Number(x.at) > 0 && Number.isFinite(Number(x.total)) && Number.isFinite(Number(x.remain))).slice(-HISTORY_MAX);
    } catch { /* 坏数据忽略 */ }
    this.quotaCache = null;
    // 作废在途查询：新账号的 sync 不该复用旧账号的 Promise。
    // `inFlight` 同样要清 —— 否则新一轮 sync 直接返回旧账号那个 Promise，
    // 新账号这一轮根本不会被巡检（runSync 的 generation 守卫会拦下写回，
    // 但那样这一轮就是空跑）。
    this.quotaInFlight = null;
    this.inFlight = null;
    this.startInFlight = null;
    // 同一个账号（只改了端口/分支/密钥）时保留冷却；真换了账号才归零
    if (!sameAccount) this.lastStartAt = 0;
    this.lastStartBlockedReason = null;
    this.startBlockTerminal = false;
  }
}

/**
 * 令牌指纹。不直接存令牌，避免它出现在日志、键名或调试输出里。
 * @param {string} token - 令牌。
 * @returns {string} 稳定短标识。
 */
export function fingerprint(token) {
  const value = String(token || '').trim();
  if (!value) return 'anonymous';
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b + code, 0x85ebca6b) >>> 0;
  }
  return `k${a.toString(36)}${b.toString(36)}`;
}

/**
 * 解析平台时间，取不到返回 0。
 * @param {unknown} value - 时间字段。
 * @returns {number} 毫秒时间戳。
 */
function parseTime(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 工作区的启动时间：优先明确的启动时间字段（create_time 是工作区创建时间，不能当运行时长）。
 * 与 android-cnb2api 的 parseStartTime 同口径。
 * @param {object} record - 工作区记录。
 * @returns {number} 毫秒时间戳（取不到 0）。
 */
function parseStartTime(record) {
  for (const key of ['start_time', 'startTime', 'started_at', 'startedAt', 'last_start_time', 'lastStartedAt', 'create_time', 'createTime']) {
    const v = parseTime(record?.[key]);
    if (v > 0) return v;
  }
  return 0;
}
