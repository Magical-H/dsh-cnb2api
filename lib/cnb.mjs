// cnb2api · CNB OpenAPI
//
// 一层薄封装：发请求、把错误翻成人话、把响应收成调用方要的形状。
// 不持有账号状态 —— 令牌与仓库都由调用方传入，所以这里没有闭包里的"当前账号"。
//
// 三条实测得出的口径（写错任何一条都会得到错误结论）：
//
// 1. `/workspace/list` 的 `slug` 参数会**漏记录**。实测某仓库在平台上共 5 条
//    （1 running + 4 closed），带 slug 只回 1 条 —— 那 4 条的 repo_url 指向别的
//    组织，被服务端当成"不属于这个 slug"滤掉了。所以拉全量、本地按仓库筛。
// 2. `/{repo}` 对存在的私有仓库可能回 403（缺详情权限），所以**只有 404 才代表
//    仓库不存在**，403 说明仓库在、只是看不了。
// 3. 只有 403 且带 `Missing required scopes:` 才是权限问题；其余 403 是业务拒绝。

import { findGatewayUrlInLog, findPairInStageLog, findProxyKeyInLog, parseRepo } from './address.mjs';

/** 默认 API 地址。 */
export const API_BASE = 'https://api.cnb.cool';

/**
 * 权限不足。单独一个类型，因为调用方处理方式完全不同：
 * 读日志缺权限 = 插件不可用；启动缺权限 = 只损失自动重启。
 */
export class ScopeError extends Error {
  /**
   * @param {string} message - 人话描述。
   * @param {string[]} scopes - 缺少的 scope 列表。
   */
  constructor(message, scopes) {
    super(message);
    this.name = 'ScopeError';
    this.scopes = scopes;
    this.permission = true;
  }
}

/**
 * 插件实际用到的 CNB 权限 → 用途与后果。
 *
 * 四项逐一对应 swagger 里插件真正调用的接口（见 README 权限表）：
 *   - repo-cnb-trigger：stage / Runner 日志取 URI+KEY（r），启动工作区（w）
 *   - account-profile：/user 身份、/user/token/introspect 权限范围
 *   - account-engage：/workspace/list、/user/repos、/user/groups
 *   - group-resource：额度接口
 * 不使用的 repo-cnb-history / repo-cnb-detail 不在此列，也不会出现在配置页。
 */
export const SCOPES = {
  'repo-cnb-trigger': {
    scope: 'repo-cnb-trigger',
    access: 'rw',
    what: '读写构建触发',
    why: '读取 Runner/stage 日志取 PROXY_URI / PROXY_KEY（r），启动已停止的工作区（w）。',
    without: '取不到地址，插件不可用；停了也不会自动拉起',
  },
  'account-profile': {
    scope: 'account-profile',
    access: 'r',
    what: '读个人资料',
    why: '读取 /user 拿到令牌身份、/user/token/introspect 读取权限范围。',
    without: '显示名退化为 org/repo，不显示权限明细；不影响取地址与转发',
  },
  'account-engage': {
    scope: 'account-engage',
    access: 'rw',
    what: '读写工作区',
    why: '列出工作区（/workspace/list）、仓库与组织（/user/repos、/user/groups）。',
    without: '找不到工作区，插件不可用',
  },
  'group-resource': {
    scope: 'group-resource',
    access: 'r',
    what: '读组织额度',
    why: '显示 AI credits 与核时，并在额度用尽时拦住不必要的启动。',
    without: '不显示额度；启动前不再拦截（查不到即放行）',
  },
};

/**
 * 关键权限：缺了这两项插件就无法工作。
 * stage 与 Runner 日志接口都只要 `repo-cnb-trigger:r`；rw 只影响自动启动。
 */
export const REQUIRED_SCOPES = ['repo-cnb-trigger:r', 'account-engage:r'];

/**
 * 从 403 响应体里取出缺哪些 scope。
 * @param {string} body - 响应正文。
 * @returns {string[]|null} scope 列表；不是权限报文时返回 null。
 */
export function parseMissingScopes(body) {
  const hit = String(body || '').match(/Missing required scopes?:\s*([a-z0-9:,\s_-]+)/i);
  if (!hit) return null;
  return hit[1].split(/[,\s]+/).map((scope) => scope.trim()).filter(Boolean);
}

/**
 * 把缺少的 scope 组成一句可执行的说明。
 * @param {string[]} scopes - 缺少的 scope。
 * @returns {string} 人话。
 */
/**
 * 按 scope 名（可能带 `:r` / `:rw` 后缀）取权限条目。
 * @param {string} scope - 原始 scope，如 `repo-cnb-trigger:r`。
 * @returns {object|undefined} SCOPES 里的条目。
 */
export function scopeInfo(scope) {
  const name = String(scope || '').replace(/:(r|rw)$/i, '');
  return SCOPES[name];
}

export function explainScopes(scopes) {
  const known = scopes.map((scope) => {
    const info = scopeInfo(scope);
    return info ? `${scope}（${info.what}）：${info.without}` : scope;
  });
  return `令牌缺少权限 · ${known.join('；')} · 在 CNB 头像 → 访问令牌 → 编辑 中勾选后重试`;
}

/**
 * 建一个绑定到某个 API 地址的客户端。
 * @param {object} [options] - 客户端选项。
 * @param {string} [options.baseUrl] - API 根地址。
 * @param {typeof fetch} [options.fetch] - 注入用（测试）。
 * @returns {object} 客户端方法集。
 */
export function createClient({ baseUrl = API_BASE, fetch = globalThis.fetch } = {}) {
  const root = String(baseUrl || API_BASE).replace(/\/+$/, '');

  /**
   * 发一个带令牌的请求，非 2xx 抛错。
   * @param {string} token - CNB 访问令牌。
   * @param {string} path - 以 `/` 开头的路径。
   * @param {object} [init] - fetch 选项，另支持 `timeout`。
   * @returns {Promise<Response>} 响应。
   */
  async function request(token, path, init = {}) {
    if (!token) throw new Error('尚未填写 CNB 访问令牌');
    const { timeout, ...rest } = init;
    const response = await fetch(`${root}${path}`, {
      ...rest,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(rest.body ? { 'Content-Type': 'application/json' } : {}),
        ...(rest.headers || {}),
      },
      signal: rest.signal || AbortSignal.timeout(timeout || 20000),
    });
    if (response.ok) return response;
    const body = await response.text().catch(() => '');
    if (response.status === 403) {
      const missing = parseMissingScopes(body);
      if (missing) throw new ScopeError(explainScopes(missing), missing);
    }
    const error = new Error(`${path} → HTTP ${response.status}${body ? ` · ${body.slice(0, 120)}` : ''}`);
    error.status = response.status;
    throw error;
  }

  /**
   * 把异常翻成一句人话。
   * @param {unknown} error - 捕获到的异常。
   * @returns {string} 人话。
   */
  function describe(error) {
    const message = String(error?.message ?? error ?? '');
    if (error?.permission) return message;
    if (error?.status === 401 || /HTTP 401/.test(message)) return '令牌无效或已过期 · 在 CNB 头像 → 访问令牌 重新生成';
    if (error?.status === 404) return '不存在或令牌无权访问';
    if (/timeout|aborted|operation was aborted/i.test(message)) return '请求超时 · 稍后自动重试';
    return message;
  }

  /**
   * 拉全部工作区记录，本地按仓库筛。
   * 刷新必须看完整历史：running 可能在很后面的页，早期只看第一页会把
   * 新启用的实例误判成 stopped。
   * @param {string} token - 令牌。
   * @param {string} [repo] - 只保留该仓库的记录；省略返回全部。
   * @returns {Promise<object[]>} 工作区记录。
   */
  async function listWorkspaces(token, repo = '') {
    const pageSize = 100;
    const maxPages = 1000;
    const all = [];
    const pageOf = (body, fallback) => {
      const candidate = body?.pageInfo?.page ?? body.page;
      const num = Number(candidate);
      return Number.isFinite(num) && num > 0 ? num : fallback;
    };
    let page = 0;
    let total = Infinity;
    while (page < maxPages) {
      const next = page + 1;
      const query = new URLSearchParams({ page: String(next), page_size: String(pageSize) });
      const response = await request(token, `/workspace/list?${query}`);
      const body = await response.json();
      const raw = body.list ?? body.data ?? body.items ?? [];
      const rows = Array.isArray(raw) ? raw : [];
      all.push(...rows);
      const declaredTotal = Number(body.total);
      if (Number.isFinite(declaredTotal)) total = declaredTotal;
      const at = pageOf(body, next);
      page = Math.max(at, next);
      if (page * pageSize >= total) break;
      // hasMore / has_more 都见过；没给时用 total 或「这一页不满」判断，
      // 只认一个字段会在字段改名后悄悄只取第一页，进而选错工作区。
      const hasMore = body.hasMore ?? body.has_more;
      if (hasMore === false) break;
      if (hasMore === undefined && rows.length === 0) break;
      if (hasMore === undefined && !Number.isFinite(declaredTotal) && rows.length < pageSize) break;
    }
    if (!repo) return all;
    return all.filter((row) => repoOfRecord(row) === repo);
  }

  /**
   * 工作区记录归属哪个仓库：`slug` 优先，缺了才退回 `repo_url`。
   * @param {object} record - 工作区记录。
   * @returns {string} `org/repo`。
   */
  function repoOfRecord(record) {
    const normalize = (value) => String(value || '')
      .replace(/^https?:\/\/[^/]+\//, '')
      .replace(/\.git$/, '')
      .replace(/^\/+|\/+$/g, '')
      .split('/').filter(Boolean).slice(0, 2).join('/');
    const slug = normalize(record?.slug ?? record?.full_name ?? record?.repo?.path);
    if (slug) return slug;
    // 只取前两段：repo_url 可能带 `/-/tree/main` 之类的尾巴，
    // 不截断会让按仓库相等过滤失败，整条记录被漏掉。
    return normalize(record?.repo_url ?? record?.repo_url_without_scheme);
  }

  /**
   * 挑要用的那条工作区记录。
   *
   * 同一仓库会攒下多条（每次启停各留一条，实测能到 9 条）。优先 running，
   * 其次 pending，再按时间取最新 closed —— 旧 closed 不能压过当前 running。
   * @param {string} token - 令牌。
   * @param {string} repo - 仓库。
   * @returns {Promise<object|null>} 记录，或 null 表示该仓库没有工作区。
   */
  async function pickWorkspace(token, repo) {
    const rows = await listWorkspaces(token, repo);
    if (rows.length === 0) return null;
    const timeOf = (record) => {
      for (const key of ['create_time', 'createTime', 'created_at', 'updated_at']) {
        const parsed = Date.parse(record?.[key] || '');
        if (Number.isFinite(parsed)) return parsed;
      }
      return 0;
    };
    const statusOf = (row) => String(row?.status ?? row?.state ?? '').toLowerCase();
    const rank = (row) => {
      const status = statusOf(row);
      if (status === 'running') return 3;
      if (status === 'building' || status === 'pending' || status === 'starting') return 2;
      return 1;
    };
    return rows.slice().sort((a, b) => rank(b) - rank(a) || timeOf(b) - timeOf(a))[0];
  }

  /**
   * 仓库是否存在。只有 404 才判否 —— 403 表示仓库在、只是无权看详情。
   * @param {string} token - 令牌。
   * @param {string} repo - 仓库。
   * @returns {Promise<boolean>} 是否存在。
   */
  async function repoExists(token, repo) {
    if (!repo || !repo.includes('/')) return false;
    try {
      await request(token, `/${repo}`, { timeout: 12000 });
      return true;
    } catch (error) {
      return error?.status !== 404;
    }
  }

  /**
   * 从 start-ai-proxy 阶段的日志里同时取配对的 URI 与 KEY（首选路径）。
   *
   * 这个 stage 是 cnb2api 的 .cnb.yml 里启动代理的那一步，日志只有几百字节，
   * 且 PROXY_URI / PROXY_KEY 由 start.sh 相邻打印，天然配对。
   * stage id 固定为 stage-0（该 stage 是唯一一个）；取不到就交给 runner 兜底，
   * 不猜 id —— 上游日后在前面插了别的 stage，id 漂移时宁可回退也不读错日志。
   * @param {string} token - 令牌。
   * @param {string} repo - 仓库。
   * @param {string} workspaceId - 工作区编号（sn）。
   * @param {number} port - 网关端口。
   * @returns {Promise<{url: string|null, key: string|null}>} 配对结果。
   */
  async function endpointFromStage(token, repo, workspaceId, port) {
    const empty = { url: null, key: null };
    if (!workspaceId) return empty;
    try {
      const response = await request(
        token,
        `/${repo}/-/build/logs/stage/${encodeURIComponent(workspaceId)}`
          + `/${encodeURIComponent(`${workspaceId}-001`)}/stage-0`,
        { timeout: 15000 },
      );
      const body = await response.json();
      const pair = findPairInStageLog(body?.content, port);
      // 至少要拿到 URI 才算这次读取有效；只有 KEY 没有 URI 说明不是代理日志
      return pair.url ? pair : empty;
    } catch {
      // stage 接口缺权限 / stage id 漂移 / 接口故障：静默回退到 runner 全文日志
      // （runner 路径的权限错误会在下面冒泡，不会漏掉真正的权限问题）
      return empty;
    }
  }

  /**
   * 从 runner 全文日志里取配对的 URI 与 KEY（兜底路径）。
   * @param {string} token - 令牌。
   * @param {string} repo - 仓库。
   * @param {string} workspaceId - 工作区编号。
   * @param {number} port - 网关端口。
   * @returns {Promise<{url: string|null, key: string|null}>} 配对结果。
   */
  async function urlFromLog(token, repo, workspaceId, port) {
    try {
      const response = await request(
        token,
        `/${repo}/-/build/runner/download/log/${encodeURIComponent(workspaceId)}-001`,
        { timeout: 30000 },
      );
      // 上游可能返回字节数组（fetch 的 arrayBuffer），Response.text() 已解码；
      // 测试里注入的假 fetch 也可能直接给字符串，两种都能解析
      const raw = await response.text();
      const text = typeof raw === 'string' ? raw : String(raw);
      return { url: findGatewayUrlInLog(text, port), key: findProxyKeyInLog(text) };
    } catch (error) {
      // 权限问题必须冒泡：这是取地址的最后一条可靠路径
      if (error?.permission) throw error;
      return { url: null, key: null };
    }
  }

  /**
   * 解析工作区的 URI 与 KEY：stage 日志优先，runner 日志兜底。
   *
   * 工作区详情接口（/workspace/detail）返回的是 IDE 接入地址（cnb.cool 域），
   * 不含 cnb.run 子域，实测拿不到网关地址，因此已移除这条快路径。
   * @param {string} token - 令牌。
   * @param {string} repo - 仓库。
   * @param {string} workspaceId - 工作区编号。
   * @param {number} port - 网关端口。
   * @returns {Promise<{url: string|null, key: string|null}>} 配对结果。
   */
  async function resolveUrl(token, repo, workspaceId, port) {
    const fromStage = await endpointFromStage(token, repo, workspaceId, port);
    return fromStage.url ? fromStage : await urlFromLog(token, repo, workspaceId, port);
  }

  /**
   * 网关自身的健康检查：200 且带 `"status":"ok"`。
   * @param {string} baseUrl - 网关地址。
   * @param {number} [timeoutMs] - 超时。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async function healthy(baseUrl, timeoutMs = 12000) {
    try {
      const response = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
      if (response.status !== 200) return false;
      return /"status"\s*:\s*"ok"/.test(await response.text());
    } catch {
      return false;
    }
  }

  /**
   * 提交启动。
   * @param {string} token - 令牌。
   * @param {string} repo - 仓库。
   * @param {string} branch - 分支。
   * @returns {Promise<void>}
   */
  async function startWorkspace(token, repo, branch) {
    await request(token, `/${repo}/-/workspace/start`, {
      method: 'POST',
      body: JSON.stringify({ branch }),
      timeout: 60000,
    });
  }

  /**
   * 关闭指定工作区。
   * @param {string} token - 令牌。
   * @param {string} sn - 工作区编号（monitor.workspaceId）。
   * @returns {Promise<void>}
   */
  async function stopWorkspace(token, sn) {
    if (!sn) throw new Error('没有工作区编号，无法关闭');
    await request(token, '/workspace/stop', {
      method: 'POST',
      body: JSON.stringify({ sn: String(sn) }),
      timeout: 60000,
    });
  }

  /**
   * 查组织额度。三个接口并行，各自失败只记原因，不影响另外两个。
   * @param {string} token - 令牌。
   * @param {string} org - 组织。
   * @param {number} [timeoutMs] - 单接口超时。
   * @returns {Promise<{quota: object|null, volume: object|null, special: object|null, failures: string[]}>}
   */
  async function readQuota(token, org, timeoutMs = 20000) {
    const failures = [];
    const grab = async (suffix) => {
      try {
        const response = await request(token, `/${org}/-/charge/${suffix}`, { timeout: timeoutMs });
        return await response.json();
      } catch (error) {
        failures.push(describe(error));
        return null;
      }
    };
    const [quota, volume, special] = await Promise.all([
      grab('quota'),
      grab('volume'),
      grab('special-amount'),
    ]);
    return { quota, volume, special, failures };
  }

  /**
   * 列出令牌可访问的仓库。
   * @param {string} token - 令牌。
   * @returns {Promise<string[]|null>} `org/repo` 列表；请求失败返回 null。
   */
  async function listRepos(token) {
    try {
      const response = await request(token, '/user/repos?page=1&page_size=100', { timeout: 15000 });
      const body = await response.json();
      const rows = Array.isArray(body) ? body : (body?.list || []);
      const out = [];
      for (const row of rows) {
        const path = String(row?.path || '').trim()
          || (row?.name && row?.owner ? `${row.owner}/${row.name}` : '')
          || String(row?.name || '');
        const repo = parseRepo(path);
        if (repo && !out.includes(repo)) out.push(repo);
      }
      return out;
    } catch {
      return null;
    }
  }

  /**
   * 列出令牌属于或加入的组织。
   *
   * 合并三处来源，因为单看任何一个都会漏：`/user/repos` 只覆盖有仓库的、
   * `/user` 只有个人空间、`/user/groups` 有时缺个人空间。
   * @param {string} token - 令牌。
   * @param {string} [knownUsername] - 调用方已知的用户名；给了就跳过内部的 `/user` 查询。
   * @returns {Promise<string[]>} 组织名（可能为空）。
   */
  async function listOrgs(token, knownUsername = '') {
    const orgs = new Set();
    const repos = await listRepos(token);
    for (const repo of repos || []) {
      const org = repo.split('/')[0];
      if (org) orgs.add(org);
    }
    // 用户名只在它自己名下有仓库时才当作一个命名空间列出。
    // 无条件把 /user 的 username 塞进来，会让一个没有任何仓库、也查不到额度的
    // 「个人空间」混在组织列表里，用户看到只会困惑。
    try {
      // 调用方已经查过 `/user` 就别再打一次：登录路径上每次多余的请求
      // 都会叠加成限流风险。
      let username = String(knownUsername || '').trim();
      if (!username) {
        const response = await request(token, '/user', { timeout: 12000 });
        const me = await response.json();
        username = String(me?.username || '').trim();
      }
      const ownsRepos = username !== '' && (repos || []).some((repo) => repo.startsWith(`${username}/`));
      if (ownsRepos) orgs.add(username);
    } catch { /* 没有 /user 权限也不致命 */ }
    try {
      const response = await request(token, '/user/groups?page=1&page_size=50', { timeout: 12000 });
      const body = await response.json();
      for (const row of (Array.isArray(body) ? body : (body?.list || []))) {
        const name = row?.path || row?.name;
        if (name) orgs.add(String(name));
      }
    } catch { /* 忽略 */ }
    return [...orgs];
  }

  /**
   * 某个组织下看起来在跑 cnb2api 的仓库。
   *
   * 判断依据是「该仓库有工作区」——不看仓库名。名字不必叫 cnb2api 也能跑网关，
   * 反过来叫 cnb2api 的仓库未必在跑。有工作区的一律列出，并标出是否在运行，
   * 由用户确认哪一个，不替他猜。
   * @param {string} token - 令牌。
   * @param {string} org - 组织名。
   * @returns {Promise<Array<{repo: string, running: boolean}>>} 候选仓库。
   */
  async function listOrgRepos(token, org) {
    const wanted = String(org || '').trim();
    if (!wanted) return [];
    let rows = [];
    try {
      rows = await listWorkspaces(token, '');
    } catch {
      rows = [];
    }
    const byRepo = new Map();
    for (const row of rows) {
      const repo = repoOfRecord(row);
      if (!repo || repo.split('/')[0] !== wanted) continue;
      const running = String(row?.status ?? row?.state ?? '').toLowerCase() === 'running';
      const current = byRepo.get(repo);
      // 同一仓库多条记录时，running 优先，其次最新的那条
      if (!current || (running && !current.running)) byRepo.set(repo, { repo, running });
    }
    const out = [...byRepo.values()].sort((a, b) => Number(b.running) - Number(a.running));
    // 组织里还有哪些仓库（哪怕没工作区）也要能看到：新建的仓库可能还没跑过
    const known = await listRepos(token);
    for (const repo of known || []) {
      if (repo.split('/')[0] !== wanted) continue;
      if (out.some((row) => row.repo === repo)) continue;
      out.push({ repo, running: false });
    }
    return out;
  }

  /**
   * 校验令牌并给出**精确**的失败原因，供配置页提示。
   *
   * CNB 对无效/过期/吊销令牌统一回 401 空 body，无法从服务端再细分，
   * 所以这里按「本地可判 + HTTP 状态 + 错误类型」给出能确定的结论：
   *   - sk- 开头：填成了 PROXY_KEY（在路由层先拦，这里也兜底）
   *   - 401：无效 / 已过期 / 已吊销（三者服务端不区分，如实说明）
   *   - 403 + Missing scopes：身份可读但权限不足
   *   - 超时 / 网络错误：连不上 CNB，与令牌无关
   * @param {string} token - 令牌。
   * @returns {Promise<{ok: boolean, me?: object, reason?: string, kind?: string, status?: number}>}
   */
  async function verifyToken(token) {
    if (!token) return { ok: false, kind: 'empty', reason: '尚未填写 CNB 访问令牌' };
    if (/^sk-/i.test(token.trim())) {
      return { ok: false, kind: 'proxy-key', reason: '这个值以 sk- 开头，是 PROXY_KEY，不是 CNB 访问令牌' };
    }
    try {
      const response = await request(token, '/user', { timeout: 12000 });
      const body = await response.json().catch(() => ({}));
      return {
        ok: true,
        me: { id: body?.id ? String(body.id) : '', username: String(body?.username || '') },
      };
    } catch (error) {
      if (error instanceof ScopeError) {
        return { ok: false, kind: 'scope', reason: error.message, status: 403, scopes: error.scopes };
      }
      if (error?.status === 401 || /HTTP 401/.test(String(error?.message))) {
        return {
          ok: false,
          kind: 'invalid',
          status: 401,
          reason: '令牌无效、已过期或已吊销 · CNB 对这三种情况统一返回 401，请到 CNB 重新生成或检查令牌状态',
        };
      }
      if (error?.status === 403) {
        return { ok: false, kind: 'forbidden', status: 403, reason: '令牌无权读取身份 · 检查令牌的资源范围' };
      }
      if (/timeout|aborted|operation was aborted/i.test(String(error?.message))) {
        return { ok: false, kind: 'timeout', reason: '连接 CNB 超时 · 网络问题，与令牌无关，请稍后重试' };
      }
      return { ok: false, kind: 'network', reason: `无法连接 CNB · ${String(error?.message || error)}` };
    }
  }

  /**
   * 查询当前令牌的权限范围（GET /user/token/introspect）。
   *
   * 一次请求拿到精确的 scopes 数组，比逐个调用接口试 403 更准、也没有副作用。
   * 平台令牌不支持该接口，失败返回 null，调用方退回「不显示权限表」。
   * @param {string} token - 令牌。
   * @returns {Promise<{tokenType: string, scopes: string[]}|null>} 令牌信息。
   */
  async function introspect(token) {
    try {
      const response = await request(token, '/user/token/introspect', { timeout: 12000 });
      const body = await response.json();
      return {
        tokenType: String(body?.token_type || ''),
        scopes: Array.isArray(body?.scopes) ? body.scopes.map((s) => String(s)) : [],
      };
    } catch {
      return null;
    }
  }

  /**
   * 读取令牌身份。
   * @param {string} token - 令牌。
   * @returns {Promise<{id: string, username: string}|null>} 身份，失败返回 null。
   */
  async function whoAmI(token) {
    try {
      const response = await request(token, '/user', { timeout: 12000 });
      const body = await response.json();
      return { id: body?.id ? String(body.id) : '', username: body?.username || '' };
    } catch {
      return null;
    }
  }

  return {
    request,
    describe,
    listWorkspaces,
    repoOfRecord,
    pickWorkspace,
    repoExists,
    endpointFromStage,
    urlFromLog,
    resolveUrl,
    healthy,
    startWorkspace,
    stopWorkspace,
    readQuota,
    verifyToken,
    introspect,
    whoAmI,
    listRepos,
    listOrgs,
    listOrgRepos,
  };
}
