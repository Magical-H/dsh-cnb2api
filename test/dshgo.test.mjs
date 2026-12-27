import assert from 'node:assert/strict';
import test from 'node:test';
import { attachDshGo, clampStrip, creditText, consoleData, consoleView, panelData, panelView, stripData, words } from '../lib/dshgo.mjs';

const STATUS = {
  period: { daysLeft: 21 },
  gateway: { listening: true, baseUrl: 'http://127.0.0.1:41729/v1', host: '0.0.0.0', port: 41729 },
  accounts: [
    { label: 'alice | acme/gw', state: 'ready', usable: true, credit: { remain: 766, total: 1166, percent: 65.7 }, coreHours: { remain: 12.5, total: 40 } },
    { label: 'bob | acme/gw2', state: 'noCredit', usable: false, credit: { remain: 0, total: 500, percent: 0 }, coreHours: { unavailable: 'x' } },
  ],
};

test('dsh-Go 状态条：可用数 + 汇总额度（剩余/已用）', () => {
  assert.equal(stripData(STATUS, 'zh-CN').text, '可用 1/2 · 900/1666 cr');
  assert.equal(stripData(STATUS, 'en-US').text, '1/2 · 900/1666 cr');
  assert.equal(stripData({ accounts: [] }, 'zh').text, '可用 0/0');
});

test('dsh-Go 面板数据：账号行含额度/核时/状态', () => {
  const data = panelData(STATUS, 'zh-CN');
  assert.equal(data.usableText, '1 / 2');
  assert.equal(data.monthEndText, '21 天');
  assert.match(data.gatewayText, /41729/);
  assert.equal(data.rows.length, 2);
  assert.equal(data.rows[0][0], 'alice | acm…');
  assert.equal(data.rows[0].length, 3);
  assert.equal(data.rows[0][1], '400/1166·66%');
  assert.equal(data.rows[0][2], '28/40');
  assert.equal(data.rows[1][2], '额度未知');
});

test('dsh-Go 面板视图：数字全部走绑定', () => {
  const view = panelView('zh');
  const text = JSON.stringify(view);
  assert.match(text, /\$.*data\.rows/);
  assert.match(text, /table/);
});

test('额度文字：缺失时给兜底', () => {
  assert.equal(creditText(null, '额度未知'), '额度未知');
  assert.equal(creditText({ unavailable: 'x' }, '额度未知'), '额度未知');
  assert.equal(creditText({ remain: 766, total: 1166, consumed: 400, percent: 34.3 }, ''), '400/1166·34%');
});

test('语言兜底为中文', () => {
  assert.equal(words('zh-CN').usable, '可用');
  assert.equal(words(undefined).usable, '可用');
  assert.equal(words('en').usable, 'Usable');
});

test('桥接不存在时 attachDshGo 不注册任何东西', () => {
  let injected = null;
  const ctx = { inject: (deps, cb) => { injected = { deps, cb }; } };
  attachDshGo(ctx, async () => STATUS);
  assert.deepEqual(injected.deps, ['dshGo'], '只依赖 dshGo（非可选语法）');
  // 回调只在桥接存在时执行；这里模拟有桥接
  const registered = [];
  injected.cb({ dshGo: {
    strip: (id, fn) => registered.push(['strip', id, fn]),
    panel: (id, spec) => registered.push(['panel', id, spec]),
  } });
  assert.deepEqual(registered.map((r) => `${r[0]}:${r[1]}`), ['strip:cnb2api-strip', 'panel:cnb2api-status']);
  // 数据函数必须同步返回取消函数（返回 Promise 时桥接取不到，数据源无法释放）
  const stripFn = registered[0][2];
  const cancel = stripFn({}, () => {}, { locale: 'zh' });
  assert.equal(typeof cancel, 'function', 'strip 数据函数应同步返回取消函数');
  assert.equal(registered[1][2].view({}, { locale: 'zh' }).type, 'stack');
});

test('清单 id 与宿主注册 id 一致且不重名（dsh-Go 要求）', async () => {
  const { readFileSync } = await import('node:fs');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const strip = pkg.dshGo.contributes['composer.strip'];
  const panels = pkg.dshGo.contributes.panels;
  const ids = [...strip.map((s) => s.id), ...panels.map((p) => p.id)];
  assert.equal(new Set(ids).size, ids.length, 'contribute id 不能重复（strip 与 panel 共用命名空间）');
  for (const s of strip) assert.ok(panels.some((p) => p.id === s.panel), 'strip 指向的面板必须存在');

  const src = readFileSync(new URL('../lib/dshgo.mjs', import.meta.url), 'utf8');
  for (const id of ids) assert.ok(src.includes(`'${id}'`), `宿主应注册清单里的 id: ${id}`);
  // 图标校验依赖 dsh-Go SDK，本机没有该路径时跳过而不是失败（CI/其他机器）
  const sdk = process.env.DSH_GO_SDK || '/tmp/dshgo/sdk/plugin-kit';
  try {
    const ICONS = new Set(JSON.parse(readFileSync(`${sdk}/schema/view.schema.json`, 'utf8')).$defs.icon.anyOf[0].enum);
    for (const item of [...strip, ...panels]) assert.ok(ICONS.has(item.icon), `图标必须是 App 认识的: ${item.icon}`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
});

test('可用数只认显式 usable===true（字段缺失不算可用）', () => {
  const status = { accounts: [{ label: 'a', usable: true }, { label: 'b', usable: false }, { label: 'c' }] };
  assert.equal(panelData(status, 'zh').usableText, '1 / 3');
  assert.equal(stripData(status, 'zh').text, '可用 1/3');
});

test('状态条不超过 24 字（超出主动截断）', () => {
  const many = { accounts: Array.from({ length: 99 }, () => ({ usable: true })), period: { daysLeft: 31 } };
  assert.ok(stripData(many, 'zh').text.length <= 24, '状态条应被收在 24 字内');
  assert.ok(stripData(many, 'en').text.length <= 24);
});

test('面板网关地址：仅监听局域网时给局域网地址，仅本机监听时给 127.0.0.1', () => {
  // 监听局域网（lanOnly=true）→ 用局域网地址，手机能连
  const lan = { gateway: { listening: true, lanOnly: true, baseUrl: 'http://127.0.0.1:41729/v1', lan: ['http://192.168.1.9:41729/v1'] }, accounts: [] };
  assert.equal(panelData(lan, 'zh').gatewayText, 'http://192.168.1.9:41729/v1');
  // 仅本机监听（lanOnly=false）→ 即使 lan 列表有值也不该给（手机连不上）
  const loop = { gateway: { listening: true, lanOnly: false, baseUrl: 'http://127.0.0.1:41729/v1', lan: ['http://192.168.1.9:41729/v1'] }, accounts: [] };
  assert.equal(panelData(loop, 'zh').gatewayText, 'http://127.0.0.1:41729/v1');
  const off = { gateway: { listening: false }, accounts: [] };
  assert.equal(panelData(off, 'zh').gatewayText, '未运行');
});

test('额度为 0/缺失时回落「额度未知」而不是 0 / 0', () => {
  const status = { accounts: [{ label: 'a', usable: false, credit: { remain: 0, total: 0, percent: null } }] };
  assert.equal(panelData(status, 'zh').rows[0][1], '额度未知');
});

test('面板表格的每一列标题都是字符串（防止 state 之类键重复覆盖成对象）', () => {
  for (const loc of ['zh', 'en']) {
    const view = panelView(loc);
    const tables = (view.children || []).filter((c) => c.type === 'table');
    assert.ok(tables.length >= 1, '应有表格');
    for (const tb of tables) {
      assert.ok(Array.isArray(tb.columns), 'columns 应是数组');
      for (const col of tb.columns) {
        assert.equal(typeof col, 'string', `列标题必须是字符串，实际: ${JSON.stringify(col)}`);
      }
    }
  }
});

test('状态词映射与列标题分开（w.states 是对象、w.stateLabel 是字符串）', () => {
  const w = words('zh');
  assert.equal(typeof w.states, 'object');
  assert.equal(w.states.ready, '就绪');
  assert.equal(typeof w.stateLabel, 'string');
});

test('状态条按码点截断：超长必截断、不切代理对', () => {
  // 1) 恰好 24 码点：原样返回
  const exact = 'A'.repeat(24);
  assert.equal(clampStrip(exact), exact, '等于上限不截断');
  // 2) 25 码点：截断成 23 + 省略号（共 24）
  const over = 'A'.repeat(25);
  const cut = clampStrip(over);
  assert.equal([...cut].length, 24, '截断后应为 24 码点');
  assert.ok(cut.endsWith('…'));
  // 3) 关键用例：22 个 BMP 字符后接 emoji（代理对）。
  //    按**码元** slice(0,23) 会切在 emoji 高位代理上，留下孤立 \ud83d；
  //    按**码点**截断则不会。这条能真正区分两种实现。
  const withEmoji = `${'A'.repeat(22)}${'😀'}${'C'.repeat(5)}`;
  const emojiCut = clampStrip(withEmoji);
  assert.ok([...emojiCut].length <= 24, '按码点计数应 <= 24');
  // 孤立代理（高/低位代理单独出现）即为切坏的证据
  const broken = [...emojiCut].some((ch) => {
    const code = ch.codePointAt(0);
    return code >= 0xD800 && code <= 0xDFFF;
  });
  assert.equal(broken, false, `不能切出孤立代理字符，实际: ${JSON.stringify(emojiCut)}`);
  assert.equal(emojiCut.includes('\uFFFD'), false, '不能切出替换字符');
  assert.ok(emojiCut.endsWith('…'));
  // 4) 空值安全
  assert.equal(clampStrip(null), '');
  assert.equal(clampStrip(''), '');
});



test('控制台：各页 view 都是 v2 且不崩', () => {
  for (const page of ['home', 'settings', 'acct', 'edit', 'models', 'del', 'add', 'add-org', 'add-repo', 'add-detail']) {
    const v = consoleView({ page, repo: 'acme/gw' }, 'zh');
    assert.equal(v.v, 2);
    assert.equal(v.type, 'stack');
  }
  const home = consoleView({ page: 'home' }, 'zh');
  assert.ok(JSON.stringify(home).includes('data.acctItems'));
  const settings = consoleView({ page: 'settings' }, 'zh');
  const js = JSON.stringify(settings);
  for (const k of ['apiBase', 'locale', 'routing', 'onRateLimit', 'backupPassword', 'lowCreditMessage']) assert.ok(js.includes('data.form.' + k), k);
  assert.equal(settings.children.find((c) => c.type === 'form').submit, 'con:save');
});

test('控制台：home 的账号列表带 action → con:acct；settings 的 form 初值来自 getSettings', () => {
  const st = { ...STATUS, accounts: STATUS.accounts.map((a, i) => ({ ...a, repo: i ? 'acme/gw2' : 'acme/gw' })) };
  const h = consoleData({ page: 'home' }, st, 'zh');
  assert.equal(h.acctItems.length, 2);
  assert.equal(h.acctItems[0].action.id, 'con:acct');
  assert.equal(h.acctItems[0].action.args.repo, 'acme/gw');
  const sdata = consoleData({ page: 'settings' }, st, 'zh', { settings: { apiBase: 'https://x', locale: 'en' } });
  assert.equal(sdata.form.apiBase, 'https://x');
  assert.equal(sdata.form.locale, 'en');
  const a = consoleData({ page: 'acct', repo: 'acme/gw' }, st, 'zh');
  assert.ok(Array.isArray(a.acctKeyValues) && a.acctKeyValues.length > 0);
});

test('控制台：attachDshGo 的 panel 有 actions（con:settings 等），view 直接用 consoleView', () => {
  const registered = [];
  const ctx = { inject: (deps, cb) => cb({ dshGo: { strip: () => {}, panel: (id, spec) => registered.push([id, spec]), refresh: () => {} } }) };
  attachDshGo(ctx, async () => STATUS, { getSettings: () => ({ apiBase: 'x' }) });
  const spec = registered.find((r) => r[0] === 'cnb2api-status')[1];
  assert.ok(spec.actions && typeof spec.actions['con:settings'] === 'function');
  assert.ok(spec.actions['con:save'] && spec.actions['con:probe']);
  assert.equal(spec.view({}, { locale: 'zh' }).v, 2);
});

test('控制台：每个 view 的 action/id/submit/onChange 都有同名 actions handler', () => {
  const registered = [];
  const ctx = { inject: (deps, cb) => cb({ dshGo: { strip: () => {}, panel: (id, spec) => registered.push([id, spec]), refresh: () => {} } }) };
  attachDshGo(ctx, async () => STATUS, { getSettings: () => ({}), getAccount: () => null });
  const spec = registered.find((r) => r[0] === 'cnb2api-status')[1];
  const pages = ['home', 'settings', 'acct', 'edit', 'models', 'del', 'add', 'add-org', 'add-repo', 'add-detail', 'transfer', 'import-preview', 'webdav'];
  const miss = [];
  const walk = (o, page) => {
    if (Array.isArray(o)) { o.forEach((x) => walk(x, page)); return; }
    if (!o || typeof o !== 'object') return;
    for (const k of ['action', 'id', 'submit', 'onChange']) {
      const val = o[k];
      if (typeof val === 'string' && val && !spec.actions[val]) miss.push(`${page}:${k}=${val}`);
    }
    Object.values(o).forEach((x) => walk(x, page));
  };
  for (const page of pages) walk(consoleView({ page, repo: 'acme/gw' }, 'zh', ['files']), page);
  assert.deepEqual(miss, []);
});
