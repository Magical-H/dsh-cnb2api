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

import { findGatewayUrl, findGatewayUrlInLog, isOrgName, orgOf, parseRepo } from './address.mjs';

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

/** scope → 用途与后果。缺权限时据此说清「该勾哪个、会影响什么」。 */
export const SCOPES = {
  'account-profile:r': {
    what: '账号资料',
    why: '登录时用 /user 校验令牌并显示用户名。',
    without: '无法登录校验（会被误报为令牌无效）',
  },
  'account-engage:r': {
    what: '列出工作区',
    why: '要先知道有哪些工作区，才能读对应日志。',
    without: '找不到工作区，插件不可用',
  },
  'repo-cnb-trigger:r': {
    what: '读取启动日志（只读）',
    why: '工作区地址只能从启动日志的 PROXY_URI= 一行取到。与 repo-cnb-trigger:rw 二选一：不自动启动就选这个。',
    without: '取不到地址，插件不可用',
  },
  'repo-cnb-trigger:rw': {
    what: '启动工作区（读写）',
    why: '工作区被平台停掉后自动拉起。与 repo-cnb-trigger:r 二选一：需要自动启动就选这个（含读）。',
    without: '地址仍可跟随，但停了不会自动启动',
  },
  'group-resource:r': {
    what: '组织额度',
    why: '显示 AI credits 与核时，并在额度用尽时拦住不必要的启动。',
    without: '不显示额度；启动前不再拦截（查不到即放行）',
  },
  'repo-cnb-detail:r': {
    what: '工作区详情',
    why: '优先从详情取地址，比读整份日志快。',
    without: '回退到读日志，略慢',
  },
};

/** 缺了就不能工作的 scope。 */
export const REQUIRED_SCOPES = ['account-profile:r', 'account-engage:r', 'repo-cnb-trigger:r'];

/**
 * 从 403 响应体里取出缺哪些 scope。
 * @param {string} body - 响应正文。
 * @returns {string[]|null} scope 列表；不是权限报文时返回 null。
 */
export function parseMissingScopes(body) {
  // 用 [ \t] 而不是 \\s：\\s 含换行，会把下一行也吞进 scope 列表，
  // 于是界面上出现一堆假 scope。
  const hit = String(body || '').match(/Missing required scopes?:[ \t]*([a-z0-9:,_ -]+)/i);
  if (!hit) return null;
  return hit[1].split(/[,\s]+/).map((scope) => scope.trim()).filter(Boolean);
}

/**
 * 把缺少的 scope 组成一句可执行的说明。
 * @param {string[]} scopes - 缺少的 scope。
 * @returns {string} 人话。
 */
export function explainScopes(scopes) {
  const known = scopes.map((scope) => {
    const info = SCOPES[scope];
    return info ? `${scope}（${info.what}）：${info.without}` : scope;
  });
  return `令牌缺少权限 · ${known.join('；')} · 在 CNB 头像 → 访问令牌 → 编辑 中勾选后重试`;
}

/** CNB 403 冻结错误（errcode 10002/10005 等）→ 人话；不是冻结报文返回 null。 */
export function frozenMessage(text) {
  let j = null;
  try { j = JSON.parse(String(text || '').trim()); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const msg = String(j.errmsg || '');
  const code = Number(j.errcode) || 0;
  const lower = msg.toLowerCase();
  if (code === 10005 || (lower.includes('root group') && lower.includes('frozen'))) {
    return `根组织已被冻结（${msg}）· 请联系根组织管理员解冻`;
  }
  if (code === 10002 || lower.includes('user has been frozen') || (lower.includes('user') && lower.includes('frozen'))) {
    return `CNB 用户已被冻结（${msg}）· 请联系管理员解冻`;
  }
  if (lower.includes('frozen') || msg.includes('冻结')) return `账号相关资源已被冻结（${msg}）· 请联系管理员`;
  return null;
}

/** /workspace/start 可能 HTTP 200 但 body 是 `done\nPipeline prepare error: ...`：解析成可读错误。 */
export function pipelinePrepareError(text) {
  const t = String(text || '').replace(/\r/g, ' ').trim();
  if (!/pipeline prepare error/i.test(t)) return null;
  if (/pre-?freezing|预冻结/i.test(t)) {
    const nums = /([0-9]+(?:\.[0-9]+)?)\s*min/i.exec(t);
    const h = /([0-9]+(?:\.[0-9]+)?)\s*core-hours/i.exec(t) || /([0-9]+(?:\.[0-9]+)?)\s*核时/i.exec(t);
    const p = [nums ? `冻结 ${nums[1]} 分钟` : '', h ? `约 ${h[1]} 核时` : ''].filter(Boolean).join('，');
    return `根组织 CPU 核时不足，无法预冻结工作区（${p}）· 请联系根组织管理员提升配额`;
  }
  const detail = t.split(/pipeline prepare error/i)[1] || t;
  return `平台准备失败 · ${detail.trim().replace(/^[:：]\s*/, '').replace(/\s+/g, ' ').slice(0, 200)}`;
}

/**
 * 建一个绑定到某个 API 地址的客户端。
 * @param {object} [options] - 客户端选项。
 * @param {string} [options.baseUrl] - API 根地址。
 * @param {typeof fetch} [options.fetch] - 注入用（测试）。
 * @returns {object} 客户端方法集。
 */
export function createClient({ baseUrl = API_BASE, fetch = globalThis.fetch } = {}) {
  // baseUrl 允许传函数：设置里改 apiBase 后无需重建客户端即可生效。
  const resolveRoot = () => String((typeof baseUrl === 'function' ? baseUrl() : baseUrl) || API_BASE).replace(/\/+$/, '');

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
    const response = await fetch(`${resolveRoot()}${path}`, {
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
      const frozen = frozenMessage(body);
      if (frozen) {
        const error = new Error(frozen);
        error.status = 403;
        error.frozen = true;
        throw error;
      }
      const missing = parseMissingScopes(body);
      if (missing) {
        const scopeError = new ScopeError(explainScopes(missing), missing);
        scopeError.status = 403;
        throw scopeError;
      }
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
   * @param {string} token - 令牌。
   * @param {string} [repo] - 只保留该仓库的记录；省略返回全部。
   * @returns {Promise<object[]>} 工作区记录。
   */
  async function listWorkspaces(token, repo = '') {
    const pageSize = 100;
    const maxPages = 10;
    const all = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const query = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
      const response = await request(token, `/workspace/list?${query}`);
      const body = await response.json();
      // 上游形状不统一：可能是裸数组，也可能把 list 包成对象。裸数组要给
      // listRepos 同款兼容；包成对象时不能直接 spread（会抛 not iterable），
      // 否则整轮巡检中断。
      const rows = Array.isArray(body)
        ? body
        : (Array.isArray(body?.list) ? body.list : (Array.isArray(body?.data) ? body.data : []));
      all.push(...rows);
      if (rows.length === 0) break;
      // 上游字段名不统一：hasMore / has_more 都见过；两者都没给时，
      // 用「这一页不满」作为终止条件。只认 hasMore 会在字段改名后
      // 悄悄只取第一页，进而选错工作区。
      const hasMore = body?.hasMore ?? body?.has_more;
      if (hasMore === false) break;
      if (hasMore === undefined && rows.length < pageSize) break;
      const total = Number(body?.total);
      if (Number.isFinite(total) && all.length >= total) break;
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
    const slug = String(record?.slug || '').replace(/^\/+|\/+$/g, '');
    if (slug) return slug;
    const rest = String(record?.repo_url || '')
      .replace(/^https?:\/\/[^/]+\//, '')
      .replace(/\.git$/, '')
      .replace(/\/+$/, '');
    // 只取前两段：repo_url 可能带 `/-/tree/main` 之类的尾巴，
    // 不截断会让按仓库相等过滤失败，整条记录被漏掉。
    return rest.split('/').filter(Boolean).slice(0, 2).join('/');
  }

  /**
   * 挑要用的那条工作区记录。
   *
   * 同一仓库会攒下多条（每次启停各留一条，实测能到 9 条）。优先 running，
   * 其次最新的 —— 最新的重启最快，环境也最接近上次。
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
    const running = rows.filter((row) => row.status === 'running');
    const pool = running.length > 0 ? running : rows;
    return pool.sort((a, b) => timeOf(b) - timeOf(a))[0];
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
      const res = await request(token, `/${repo}`, { timeout: 12000 });
      res.body?.cancel?.().catch(() => {});
      return true;
    } catch (error) {
      // 只有 404 才判「不存在」；403 表示仓库在、只是看不了详情，不能当成不存在。
      return error?.status !== 404;
    }
  }

  /**
   * 从工作区详情里找地址（快路径）。多数情况下拿不到：详情返回的是
   * cnb.cool 控制台地址，不含 cnb.run 子域。保留它是因为上游可能调整字段。
   * @param {string} token - 令牌。
   * @param {string} repo - 仓库。
   * @param {string} workspaceId - 工作区编号。
   * @param {number} port - 网关端口。
   * @returns {Promise<string|null>} 地址。
   */
  async function urlFromDetail(token, repo, workspaceId, port) {
    try {
      const response = await request(token, `/${repo}/-/workspace/detail/${encodeURIComponent(workspaceId)}`, {
        timeout: 12000,
      });
      const body = await response.json();
      for (const field of ['webide', 'jumpUrl', 'codebuddyweb', 'remoteSsh']) {
        const url = findGatewayUrl(body?.[field], port);
        if (url) return url;
      }
    } catch {
      // 刚启动时详情可能 404，交给日志兜底
    }
    return null;
  }

  /**
   * 从启动日志里找地址（唯一可靠路径）。
   * @param {string} token - 令牌。
   * @param {string} repo - 仓库。
   * @param {string} workspaceId - 工作区编号。
   * @param {number} port - 网关端口。
   * @returns {Promise<string|null>} 地址。
   */
  async function urlFromLog(token, repo, workspaceId, port) {
    try {
      const response = await request(
        token,
        `/${repo}/-/build/runner/download/log/${encodeURIComponent(workspaceId)}-001`,
        { timeout: 30000 },
      );
      return findGatewayUrlInLog(await response.text(), port);
    } catch (error) {
      // 权限问题必须冒泡：这是唯一能取到地址的路子
      if (error?.permission) throw error;
      return null;
    }
  }

  /**
   * 解析工作区地址，快路径优先。
   * @param {string} token - 令牌。
   * @param {string} repo - 仓库。
   * @param {string} workspaceId - 工作区编号。
   * @param {number} port - 网关端口。
   * @returns {Promise<string|null>} 地址。
   */
  async function resolveUrl(token, repo, workspaceId, port) {
    return (await urlFromDetail(token, repo, workspaceId, port))
      || (await urlFromLog(token, repo, workspaceId, port));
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
    const res = await request(token, `/${repo}/-/workspace/start`, {
      method: 'POST',
      body: JSON.stringify({ branch }),
      timeout: 60000,
    });
    const text = await res.text().catch(() => '');
    const prep = pipelinePrepareError(text);
    if (prep) throw new Error(`启动被平台拒绝 · ${prep}`);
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
      const out = [];
      const seen = new Set();
      // 必须翻页：只取第一页会让「超过 100 个仓库」的账号在组织下拉与
      // 仓库选择里漏掉条目（listWorkspaces 一直是翻页的，这里曾漏了）。
      const pageSize = 100;
      for (let page = 1; page <= 20; page += 1) {
        const query = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
        const response = await request(token, `/user/repos?${query}`, { timeout: 15000 });
        const body = await response.json();
        const rows = Array.isArray(body)
          ? body
          : (Array.isArray(body?.list) ? body.list : (Array.isArray(body?.data) ? body.data : []));
        for (const row of rows) {
          const path = String(row?.path || '').trim()
            || (row?.name && row?.owner ? `${row.owner}/${row.name}` : '')
            || String(row?.name || '');
          const repo = parseRepo(path);
          if (repo && !seen.has(repo)) { seen.add(repo); out.push(repo); }
        }
        if (rows.length === 0) break;
        const hasMore = body?.hasMore ?? body?.has_more;
        if (hasMore === false) break;
        if (hasMore === undefined && rows.length < pageSize) break;
        const total = Number(body?.total);
        if (Number.isFinite(total) && out.length >= total) break;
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
   *
   * 三处来源的形状不统一（仓库是 `org/repo`，组织接口给的是裸名字），所以
   * 统一用 {@link isOrgName} 校验：非法名字混进下拉只会在选它时白白失败一轮，
   * 而把合法名字（`acme.com`）误当域名剥掉则会让组织整个消失。
   * @param {string} token - 令牌。
   * @param {string} [knownUsername] - 调用方已知的用户名；给了就跳过内部的 `/user` 查询。
   * @returns {Promise<string[]>} 组织名（可能为空）。
   */
  async function listOrgs(token, knownUsername = '') {
    const orgs = new Set();
    const repos = await listRepos(token);
    for (const repo of repos || []) {
      const org = orgOf(repo);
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
      const ownsRepos = username !== '' && (repos || []).some((repo) => orgOf(repo) === username);
      if (ownsRepos && isOrgName(username)) orgs.add(username);
    } catch { /* 没有 /user 权限也不致命 */ }
    try {
      // 翻页：加入的组织超过一页时，只取第一页会让组织下拉漏项。
      const pageSize = 50;
      for (let page = 1; page <= 20; page += 1) {
        const query = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
        const response = await request(token, `/user/groups?${query}`, { timeout: 12000 });
        const body = await response.json();
        const rows = Array.isArray(body)
          ? body
          : (Array.isArray(body?.list) ? body.list : (Array.isArray(body?.data) ? body.data : []));
        for (const row of rows) {
          // 组织接口给的名字可能带前导斜杠；只认单段、且形状合法的名字
          const name = String(row?.path || row?.name || '').replace(/^\/+|\/+$/g, '');
          if (!name || name.includes('/')) continue;
          if (isOrgName(name)) orgs.add(name);
        }
        if (rows.length === 0) break;
        const hasMore = body?.hasMore ?? body?.has_more;
        if (hasMore === false) break;
        if (hasMore === undefined && rows.length < pageSize) break;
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
      if (!repo || orgOf(repo) !== wanted) continue;
      const running = row.status === 'running';
      const current = byRepo.get(repo);
      // 同一仓库多条记录时，running 优先，其次最新的那条
      if (!current || (running && !current.running)) byRepo.set(repo, { repo, running });
    }
    const out = [...byRepo.values()].sort((a, b) => Number(b.running) - Number(a.running));
    // 组织里还有哪些仓库（哪怕没工作区）也要能看到：新建的仓库可能还没跑过
    const known = await listRepos(token);
    for (const repo of known || []) {
      if (orgOf(repo) !== wanted) continue;
      if (out.some((row) => row.repo === repo)) continue;
      out.push({ repo, running: false });
    }
    return out;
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
    } catch (error) {
      // 只有 401/403 才是「令牌无效」；网络错误/5xx 属于暂时不可用，
      // 不能让用户误以为令牌过期、跑去重新生成。
      if (Number(error?.status) === 401 || Number(error?.status) === 403 || error?.permission) return null;
      throw error;
    }
  }

  /**
   * 探测令牌是否具备关键权限。
   *
   * CNB 没有「查询令牌已授权 scope」的接口（`/config/token/scope` 返回 404），
   * 只能对受权限保护的端点试一次：缺权限时服务端回 403，响应体带
   * `Missing required scopes: ...`，由 {@link request} 转成 {@link ScopeError}。
   * 据此报告缺失项。
   *
   * 只覆盖「无需选定仓库即可判定」的权限：
   * - `account-engage:r`：`/workspace/list`（缺了插件完全不可用）
   * - `group-resource:r`：`/{org}/-/charge/quota`（可选权限，缺了只影响额度显示）
   *
   * 仓库级权限（`repo-cnb-trigger:r`/`:rw`、`repo-cnb-detail:r`）必须选定仓库、
   * 并真正读取该仓库工作区的日志/详情时才可能判定，因此不在此处探测。
   * @param {string} token - 令牌。
   * @param {object} [options] - 选项。
   * @param {string} [options.org] - 用于测试额度权限的组织；给了才测 group-resource:r。
   * @returns {Promise<{checked: string[], missing: string[]}>} 已判定项与缺失项。
   */
  async function probeScopes(token, { org } = {}) {
    const checked = [];
    const missing = [];
    const attempt = async (label, path) => {
      try {
        const res = await request(token, path, { timeout: 10000 });
        // 只需状态码：取消响应体，别占着连接/流。
        res.body?.cancel?.().catch(() => {});
        checked.push(label);
      } catch (error) {
        // 只有「明确的权限拒绝」才能判定；网络错误/超时属于未知，不误报。
        if (error?.permission && Array.isArray(error.scopes)) {
          checked.push(label);
          for (const scope of error.scopes) if (!missing.includes(scope)) missing.push(scope);
        }
      }
    };
    await attempt('account-engage:r', '/workspace/list?page=1&page_size=1');
    if (org) await attempt('group-resource:r', `/${org}/-/charge/quota`);
    return { checked, missing };
  }

  /**
   * 探测某个仓库相关权限（需要该仓库已有工作区）。
   *
   * 令牌验证阶段查不了这三项，因为：
   * - `repo-cnb-trigger:r`（读启动日志）、`repo-cnb-detail:r`（工作区详情）要
   *   具体的工作区编号才能真正请求到受保护端点；
   * - `repo-cnb-trigger:rw`（启动）是写操作，探测会真的把工作区拉起来，有副作用，
   *   不能在验证阶段试。
   * 这里只探测两条只读权限；无工作区时返回空（无从判定）。
   *
   * 读日志用 GET 拿到响应头后立刻取消响应体 —— 只验证权限，不真的下载整份日志。
   * @param {string} token - 令牌。
   * @param {string} repo - `org/repo`。
   * @returns {Promise<{checked: string[], missing: string[]}>} 已判定项与缺失项。
   */
  async function probeRepoScopes(token, repo) {
    const checked = [];
    const missing = [];
    if (!token || !repo || !repo.includes('/')) return { checked, missing };
    let record = null;
    try { record = await pickWorkspace(token, repo); } catch { record = null; }
    const sn = record?.sn;
    if (!sn) return { checked, missing }; // 没有工作区：无法判定，留给运行时
    const attempt = async (label, path, cancelBody) => {
      try {
        const response = await request(token, path, { timeout: 12000 });
        if (cancelBody) response.body?.cancel?.().catch(() => {});
        checked.push(label);
      } catch (error) {
        if (error?.permission && Array.isArray(error.scopes)) {
          checked.push(label);
          for (const scope of error.scopes) if (!missing.includes(scope)) missing.push(scope);
        }
      }
    };
    await attempt('repo-cnb-detail:r', `/${repo}/-/workspace/detail/${encodeURIComponent(sn)}`, true);
    await attempt('repo-cnb-trigger:r', `/${repo}/-/build/runner/download/log/${encodeURIComponent(sn)}-001`, true);
    return { checked, missing };
  }

  return {
    request,
    describe,
    listWorkspaces,
    repoOfRecord,
    pickWorkspace,
    repoExists,
    urlFromDetail,
    urlFromLog,
    resolveUrl,
    healthy,
    startWorkspace,
    readQuota,
    whoAmI,
    listRepos,
    listOrgs,
    listOrgRepos,
    probeScopes,
    probeRepoScopes,
  };
}
