// 网关：固定地址的 OpenAI 兼容端点，把会变的工作区地址藏在后面。
//
// 这一层决定「官方供应商标里填的那个地址还能不能用」，所以测试盯着三件事：
// 鉴权（局域网暴露不能裸奔）、流式（不能整体缓冲）、换账号（额度用尽要能兜住）。

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { classifyFailure, createGateway, isLoopbackHost, lanAddresses , anthropicToOpenAI, openAIToAnthropic, anthropicSseFromOpenAI } from '../lib/gateway.mjs';

/**
 * 一个假工作区网关。
 * @param {object} options - 行为开关。
 * @returns {Promise<{url: string, close: Function, hits: object[]}>} 上游。
 */
async function upstreamServer({ models = ['deepseek-v4.1-flash'], status = 200, gapMs = 80 } = {}) {
  const hits = [];
  const server = http.createServer((request, response) => {
    hits.push({ url: request.url, auth: request.headers.authorization, headers: { ...request.headers } });
    if (status !== 200) {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end('{"error":"nope"}');
      return;
    }
    if (request.url.startsWith('/v1/models')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: models.map((id) => ({ id })) }));
      return;
    }
    // 分两块发，中间停一下：一次性发完就看不出有没有缓冲。
    // 记下真实发送时刻：并行跑测试时 Node 定时器会被调度抖动拉长，
    // 断言要用「上游实际隔了多久」而不是「设定值」，才不会偶发误报。
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    server.__firstAt = Date.now();
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'A' } }] })}\n\n`);
    setTimeout(() => {
      server.__secondAt = Date.now();
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'B' } }] })}\n\n`);
      response.write('data: [DONE]\n\n');
      response.end();
    }, gapMs);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    hits,
    /** 上游两块之间的真实间隔（毫秒）；还没发第二块时返回 null。 */
    get gap() { return server.__secondAt && server.__firstAt ? server.__secondAt - server.__firstAt : null; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * 造一个能用的监视器桩。
 * @param {string} url - 上游地址。
 * @param {object} extra - 覆盖字段。
 * @returns {object} 监视器。
 */
function monitorStub(url, extra = {}) {
  // identity 跟着上游地址走：同一份测试里造多个账号时，它们必须在
  // 冷却簿里是不同条目，否则一个的成功会把另一个的失败记录清掉。
  const identity = extra.identity ?? new URL(url).port;
  return {
    identity,
    label: `acme-${identity}/cnb2api`,
    repo: `acme-${identity}/cnb2api`,
    url,
    reachable: true,
    broken: false,
    starting: false,
    creditExhausted: false,
    lastError: null,
    proxyKey: 'sk-upstream',
    async probe() { return true; },
    async sync() {},
    async waitUntilReady() { return true; },
    ...extra,
  };
}

/**
 * 起一个网关。
 * @param {object} options - 监视器与密钥等。
 * @returns {Promise<object>} 网关。
 */
async function gatewayOn(options) {
  const gateway = createGateway({
    pickMonitor: options.pickMonitor ?? (() => options.monitor),
    fallbacks: options.fallbacks ?? (() => []),
    getKey: () => options.key ?? 'sk-local',
    getHost: options.getHost ?? (() => '127.0.0.1'),
    getPort: options.getPort ?? (() => 0),
    ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
    ...(options.noticeTemplate === undefined ? {} : { noticeTemplate: options.noticeTemplate }),
    ...(options.threshold === undefined ? {} : { threshold: options.threshold }),
    ...(options.unavailableReason === undefined ? {} : { unavailableReason: options.unavailableReason }),
    ...(options.upstreamTimeoutMs === undefined ? {} : { upstreamTimeoutMs: options.upstreamTimeoutMs }),
    ...(options.upstreamIdleMs === undefined ? {} : { upstreamIdleMs: options.upstreamIdleMs }),
    ...(options.onRateLimit === undefined ? {} : { onRateLimit: options.onRateLimit }),
    ...(options.getDefaultModel === undefined ? {} : { getDefaultModel: options.getDefaultModel }),
    log: () => {},
  });
  await gateway.start();
  return gateway;
}

test('鉴权：不带密钥、带错密钥都拒绝', async () => {
  const upstream = await upstreamServer();
  const gateway = await gatewayOn({ monitor: monitorStub(upstream.url) });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const bare = await fetch(`${base}/v1/models`);
    assert.equal(bare.status, 401);
    assert.match((await bare.json()).reason, /密钥/);

    const wrong = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);

    const right = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(right.status, 200);
    assert.deepEqual((await right.json()).data.map((row) => row.id), ['deepseek-v4.1-flash']);
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

test('密钥用 x-api-key 也能给', async () => {
  const upstream = await upstreamServer();
  const gateway = await gatewayOn({ monitor: monitorStub(upstream.url) });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/models`, { headers: { 'x-api-key': 'sk-local' } });
    assert.equal(response.status, 200);
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

test('转发：客户端密钥不往上游带，上游拿工作区自己的 PROXY_KEY', async () => {
  const upstream = await upstreamServer();
  const gateway = await gatewayOn({ monitor: monitorStub(upstream.url) });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(upstream.hits.at(-1).auth, 'Bearer sk-upstream');
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

test('流式：边收边发，不整体缓冲', async () => {
  // 整体缓冲会让流式输出变成「全生成完才一次性显示」，对话看起来像卡住。
  // 上游两块间隔给到 200ms（默认 80ms 在整套测试并行、CPU 争用时可能被调度抖动挤压），
  // 判据仍是「首块明显早于末块」，阈值 100ms 留足余量又不至于把缓冲漏掉。
  const upstream = await upstreamServer({ gapMs: 200 });
  const gateway = await gatewayOn({ monitor: monitorStub(upstream.url) });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const started = Date.now();
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-local', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, messages: [] }),
    });
    // 按 SSE 事件计，而不是按 TCP 分块计：两块可能被合进同一个包，
    // 那不代表服务端缓冲了 —— 真正的判据是「首块是否早于末块到达」。
    const arrivals = [];
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += Buffer.from(chunk).toString();
      const events = buffer.split('\n\n').filter((part) => part.trim().length > 0);
      buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2);
      for (const event of events) arrivals.push({ at: Date.now() - started, text: event });
    }
    assert.ok(arrivals.length >= 2, `至少收到两个 SSE 事件，实际 ${arrivals.length}`);
    // 判据是「首块明显早于末块」，而不是固定阈值：整条链路只要不缓冲，
    // 首块就会贴着 t=0 到达。上游两块间隔 200ms，首块若被缓冲会一起等，
    // 两者的差就趋近于 0。
    //
    // 间隔取上游设定值的一半（100ms）：并行跑测试时 Node 定时器会被调度抖动
    // 拉长，按 200ms 硬判会偶发误报「被缓冲」；减半后既抓得住真缓冲
    // （差趋近 0），又不会被抖动误伤。
    const spread = arrivals.at(-1).at - arrivals[0].at;
    // 阈值跟着上游实际间隔走（取其一半），避免调度抖动把测试判红
    const upstreamGap = upstream.gap ?? 200;
    assert.ok(
      spread >= Math.min(100, upstreamGap / 2),
      `首块与末块间隔过小（${spread}ms，上游间隔 ${upstreamGap}ms），说明被整体缓冲了`,
    );
    assert.match(arrivals.at(-1).text, /\[DONE\]/);
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

test('换账号：上游 402 时自动换一个还有额度的', async () => {
  // 多账号的典型情形：首选刚被上游以 402 拒绝，另一个账号是好的。
  const dead = await upstreamServer({ status: 402 });
  const alive = await upstreamServer();
  const primary = monitorStub(dead.url);
  const backup = monitorStub(alive.url, {
    identity: 'other/cnb2api', label: 'other/cnb2api', repo: 'other/cnb2api', proxyKey: 'sk-2',
  });
  const gateway = await gatewayOn({
    monitor: primary,
    pickMonitor: () => primary,
    fallbacks: () => [backup],
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(response.status, 200);
    assert.equal(dead.hits.length, 1, '先试了首选');
    assert.equal(alive.hits.length, 1, '失败后换了账号');
  } finally {
    await gateway.stop();
    await dead.close();
    await alive.close();
  }
});

test('换账号：其它错误不盲目重试', async () => {
  // 400 是请求本身的问题，换个账号也一样，重试只会把同一个错误放大成两份。
  const bad = await upstreamServer({ status: 400 });
  const alive = await upstreamServer();
  const primary = monitorStub(bad.url);
  const gateway = await gatewayOn({
    monitor: primary,
    pickMonitor: () => primary,
    fallbacks: () => [monitorStub(alive.url)],
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(response.status, 400);
    assert.equal(alive.hits.length, 0, '400 不该换账号');
  } finally {
    await gateway.stop();
    await bad.close();
    await alive.close();
  }
});

test('没有可用账号时给出可读原因', async () => {
  const gateway = await gatewayOn({ monitor: null, pickMonitor: () => null });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(response.status, 503);
    assert.match((await response.json()).reason, /账号/);
  } finally {
    await gateway.stop();
  }
});

test('端口被占用时顺延，不直接失败', async () => {
  const squatter = http.createServer((_request, response) => response.end('x'));
  const port = await new Promise((resolve) => {
    squatter.listen(0, '127.0.0.1', () => resolve(squatter.address().port));
  });
  const upstream = await upstreamServer();
  const gateway = createGateway({
    pickMonitor: () => monitorStub(upstream.url),
    getKey: () => 'sk-local',
    getHost: () => '127.0.0.1',
    getPort: () => port,
  });
  try {
    await gateway.start();
    // 顺延不等于「+1」：中间那个端口可能被别的进程占着，只要换了、而且更大就行
    assert.notEqual(gateway.status().port, port, '应该换了一个端口');
    assert.ok(gateway.status().port > port, `应从 ${port} 之后顺延，实际 ${gateway.status().port}`);
    assert.ok(gateway.status().port <= port + 10, '不该一路跑太远');
  } finally {
    await gateway.stop();
    await upstream.close();
    await new Promise((resolve) => squatter.close(resolve));
  }
});

test('监听局域网却没有密钥时拒绝启动', async () => {
  // 没有鉴权的 0.0.0.0 等于把用户的额度开放给整个局域网。
  const gateway = createGateway({
    pickMonitor: () => null,
    getKey: () => '',
    getHost: () => '0.0.0.0',
    getPort: () => 0,
  });
  await assert.rejects(() => gateway.start(), /密钥/);
});

test('监听地址判定与局域网地址', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  for (const address of lanAddresses()) {
    assert.match(address, /^\d+\.\d+\.\d+\.\d+$/);
  }
});

test('状态里的 lan 用当前端口拼出完整基址', async () => {
  const upstream = await upstreamServer();
  const gateway = await gatewayOn({ monitor: monitorStub(upstream.url) });
  try {
    const status = gateway.status();
    assert.equal(status.baseUrl, `http://127.0.0.1:${status.port}/v1`);
    for (const lan of status.lan) assert.equal(lan, `http://${new URL(lan).hostname}:${status.port}/v1`);
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

// —— 一次请求内的故障转移 ——

test('分类：哪些失败值得换账号', () => {
  // 账号本身的问题 → 换人有用
  for (const status of [401, 402, 403, 429, 500, 502, 503, 504, 522, 524]) {
    assert.equal(classifyFailure({ status }).retry, true, `${status} 应当可重试`);
  }
  // 请求本身的问题 → 换人只会把同一个错误放大成几份
  for (const status of [400, 404, 422]) {
    assert.equal(classifyFailure({ status }).retry, false, `${status} 不该重试`);
  }
  // 连接层错误：请求还没拿到响应，换人安全
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'UND_ERR_SOCKET']) {
    assert.equal(classifyFailure({ cause: { code } }).retry, true, `${code} 应当可重试`);
  }
  assert.equal(classifyFailure({ name: 'AbortError' }).retry, false);
});

test('连接被重置时换一个账号', async () => {
  // 除了 402，网关卡死/拔线也应该换人 —— 否则一个账号抽风就把整轮对话打断。
  const resets = http.createServer((request) => request.socket.destroy());
  await new Promise((resolve) => resets.listen(0, '127.0.0.1', resolve));
  const alive = await upstreamServer();
  const broken = monitorStub(`http://127.0.0.1:${resets.address().port}`);
  const gateway = await gatewayOn({
    monitor: broken,
    pickMonitor: () => broken,
    fallbacks: () => [monitorStub(alive.url)],
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(response.status, 200);
    assert.equal(gateway.status().failovers, 1);
    assert.equal(alive.hits.length, 1);
  } finally {
    await gateway.stop();
    await alive.close();
    await new Promise((resolve) => resets.close(resolve));
  }
});

test('失败的账号进入冷却，下个请求不再先撞它', async () => {
  // 额度用尽的账号会一直失败，每个请求都先试它一遍等于每轮多一次往返。
  const dead = await upstreamServer({ status: 402 });
  const alive = await upstreamServer();
  const primary = monitorStub(dead.url);
  const backup = monitorStub(alive.url);
  const gateway = await gatewayOn({
    monitor: primary,
    pickMonitor: () => primary,
    fallbacks: () => [backup],
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const call = () => fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });

    assert.equal((await call()).status, 200);
    assert.equal(dead.hits.length, 1, '第一次先试首选');
    assert.ok(gateway.status().cooling[primary.identity], '首选应进入冷却');

    assert.equal((await call()).status, 200);
    assert.equal(dead.hits.length, 1, '第二次不该再撞它');
  } finally {
    await gateway.stop();
    await dead.close();
    await alive.close();
  }
});

test('冷却只降权不排除：恢复后还能用', async () => {
  // 额度可能刚好补上、令牌可能刚好修好。永久拉黑会让「修好了却不用」
  // 变成一个没法解释的故障。
  const flaky = await upstreamServer({ status: 402 });
  const primary = monitorStub(flaky.url);
  const gateway = await gatewayOn({
    monitor: primary,
    pickMonitor: () => primary,
    fallbacks: () => [],
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const call = () => fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal((await call()).status, 503);
    // 冷却期内它仍然是唯一候选，所以照样会被试
    assert.equal((await call()).status, 503);
    assert.equal(flaky.hits.length, 2, '冷却不等于排除');
  } finally {
    await gateway.stop();
    await flaky.close();
  }
});

test('流中途断开要销毁连接，不能悄悄截断', async () => {
  // 正常 end() 会让调用方以为「回答就这么短」，而实际是被截断的。
  const half = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"a":1}\n\n');
    setTimeout(() => request.socket.destroy(), 30);
  });
  await new Promise((resolve) => half.listen(0, '127.0.0.1', resolve));
  const gateway = await gatewayOn({ monitor: monitorStub(`http://127.0.0.1:${half.address().port}`) });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/s`, { headers: { authorization: 'Bearer sk-local' } });
    let broke = false;
    try {
      for await (const _chunk of response.body) { /* 读到断为止 */ }
    } catch { broke = true; }
    assert.equal(broke, true, '调用方必须看到流提前结束');
  } finally {
    await gateway.stop();
    await new Promise((resolve) => half.close(resolve));
  }
});

test('请求本身有错：返回原状态码并带上上游的原话', async () => {
  const bad = http.createServer((request, response) => {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'unknown model: foo' } }));
  });
  await new Promise((resolve) => bad.listen(0, '127.0.0.1', resolve));
  const never = await upstreamServer();
  const primary = monitorStub(`http://127.0.0.1:${bad.address().port}`);
  const gateway = await gatewayOn({
    monitor: primary,
    pickMonitor: () => primary,
    fallbacks: () => [monitorStub(never.url)],
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/chat`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(response.status, 400, '不能改写成 503 —— 那会让调用方去重试一个注定失败的请求');
    assert.match((await response.json()).reason, /unknown model/);
    assert.equal(never.hits.length, 0, '400 不该换账号');
  } finally {
    await gateway.stop();
    await new Promise((resolve) => bad.close(resolve));
    await never.close();
  }
});

test('显式点名账号时不因冷却改变顺序', async () => {
  // 用户的意思是「就用这个」，比启发式更准。
  const first = await upstreamServer();
  const second = await upstreamServer();
  const a = monitorStub(first.url, { identity: 'a', label: 'a', repo: 'a' });
  const b = monitorStub(second.url, { identity: 'b', label: 'b', repo: 'b' });
  const gateway = await gatewayOn({
    monitor: a,
    pickMonitor: () => a,
    fallbacks: () => [b],
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    await fetch(`${base}/v1/models`, {
      headers: { authorization: 'Bearer sk-local', 'x-cnb2api-account': 'b' },
    });
    assert.equal(second.hits.length, 1, '点名 b 就该走 b');
    assert.equal(first.hits.length, 0);
  } finally {
    await gateway.stop();
    await first.close();
    await second.close();
  }
});

test('内部路由头不泄漏给上游', async () => {
  // x-cnb2api-account 是本网关的选账号约定，上游不认识它，不该收到。
  const upstream = await upstreamServer();
  const monitor = monitorStub(upstream.url);
  const gateway = await gatewayOn({ monitor });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    // 用这个账号自己的 label 点名，否则会被「点名账号不可用」挡下（另有测试覆盖）
    await fetch(`${base}/v1/models`, {
      headers: { authorization: 'Bearer sk-local', 'x-cnb2api-account': monitor.label },
    });
    const received = upstream.hits.at(-1).headers;
    assert.equal('x-cnb2api-account' in received, false, '不该转发内部路由头');
    assert.equal(received.authorization, 'Bearer sk-upstream');
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

test('请求体超限时返回 413 而不是吃穿内存', async () => {
  const upstream = await upstreamServer();
  const gateway = await gatewayOn({ monitor: monitorStub(upstream.url), maxBodyBytes: 1024 });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/chat`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-local', 'content-type': 'application/json' },
      body: 'x'.repeat(4096),
    });
    assert.equal(response.status, 413);
    assert.match((await response.json()).reason, /上限/);
    assert.equal(upstream.hits.length, 0, '超限请求不该打到上游');
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

test('超时归入可重试，调用方取消则不重试', () => {
  // AbortSignal.timeout() 抛 TimeoutError；换一个账号是合理的。
  assert.equal(classifyFailure(Object.assign(new Error('t'), { name: 'TimeoutError' })).retry, true);
  // 调用方主动取消不该被当成账号故障
  assert.equal(classifyFailure(Object.assign(new Error('a'), { name: 'AbortError' })).retry, false);
});

test('余额低于警戒线时，自定义文案随响应头下发', async () => {
  // 文案里有中文，HTTP 头只能是 ASCII，所以做 percent-encoding。
  const upstream = await upstreamServer();
  const monitor = monitorStub(upstream.url);
  // settleQuota 的形状：ledger.credit.{used,frozen,remain,total}
  monitor.quotaCache = {
    ledger: {
      credit: { used: 1157.7, frozen: 0, remain: 8.3, total: 1166 },
    },
  };
  const gateway = await gatewayOn({
    monitor,
    threshold: () => 5,
    noticeTemplate: () => '{account} 只剩 {remain} {unit}',
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(response.headers.get('x-cnb2api-credit-low'), '1');
    const notice = decodeURIComponent(response.headers.get('x-cnb2api-credit-notice') || '');
    assert.match(notice, /只剩 8\.3 cr/);
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

test('余额充足时不下发提醒头', async () => {
  const upstream = await upstreamServer();
  const monitor = monitorStub(upstream.url);
  monitor.quotaCache = { ledger: { credit: { used: 100, frozen: 0, remain: 1066, total: 1166 } } };
  const gateway = await gatewayOn({
    monitor,
    threshold: () => 5,
    noticeTemplate: () => 'x {remain}',
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(response.headers.get('x-cnb2api-credit-low'), null);
    assert.equal(response.headers.get('x-cnb2api-credit-notice'), null);
  } finally {
    await gateway.stop();
    await upstream.close();
  }
});

test('全部账号低于保底线时明确拒绝，不偷偷花钱', async () => {
  // 保底线是硬停：宁可拒绝，也不让任务跑到一半把余额吃穿。
  const gateway = await gatewayOn({
    pickMonitor: () => null,
    monitor: null,
    unavailableReason: () => '所有账号余额均低于保底线 1% · 已停止使用以避免超用',
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.match(body.reason, /保底线/);
    assert.match(body.reason, /超用/);
  } finally {
    await gateway.stop();
  }
});

test('长回答不会被「总时长」切断（超时只管响应头）', async () => {
  // 这是真 bug：AbortSignal.timeout 会连流一起 abort，模型回答超过 180 秒
  // 就会被拦腰切断。现在超时只管拿到响应头，之后只看「空闲」。
  const slow = http.createServer(async (request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    // 首块立刻写出（关键：头超时只管到首块为止），之后 3 块共 ~360ms。
    // 头超时给 400ms 而不是 100ms：这个用例要验证的是「总时长不切断流」，
    // 而 100ms 在慢机器/高负载下会赶在首块之前触发，造成偶发失败。
    for (let i = 0; i < 3; i += 1) {
      response.write(`data: {"i":${i}}\n\n`);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    response.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve));
  const gateway = await gatewayOn({
    monitor: monitorStub(`http://127.0.0.1:${slow.address().port}`),
    upstreamTimeoutMs: 400,
    upstreamIdleMs: 1000,
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/s`, { headers: { authorization: 'Bearer sk-local' } });
    let text = '';
    for await (const chunk of response.body) text += Buffer.from(chunk).toString();
    assert.match(text, /\[DONE\]/, '流应当完整走完，不该被头超时切断');
  } finally {
    await gateway.stop();
    await new Promise((resolve) => slow.close(resolve));
  }
});

test('上游拿到头之后卡住：空闲超时中断，不无限挂着', async () => {
  const stuck = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"i":0}\n\n');
    // 之后既不写也不断开
  });
  await new Promise((resolve) => stuck.listen(0, '127.0.0.1', resolve));
  const gateway = await gatewayOn({
    monitor: monitorStub(`http://127.0.0.1:${stuck.address().port}`),
    upstreamTimeoutMs: 500,
    upstreamIdleMs: 120,
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/s`, { headers: { authorization: 'Bearer sk-local' } });
    let broke = false;
    try {
      for await (const _chunk of response.body) { /* 读到断 */ }
    } catch { broke = true; }
    assert.equal(broke, true, '空闲超时应让调用方看到流中断');
  } finally {
    await gateway.stop();
    await new Promise((resolve) => stuck.close(resolve));
  }
});

test('显式点名一个不可用账号时如实拒绝，不悄悄改用别的账号', async () => {
  // 否则调用方以为走了 A，实际写到了 B 的额度里。
  const alive = await upstreamServer();
  const only = monitorStub(alive.url, { identity: 'a', label: 'a', repo: 'a' });
  const gateway = await gatewayOn({
    monitor: only,
    pickMonitor: () => only,
    fallbacks: () => [],
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/models`, {
      headers: { authorization: 'Bearer sk-local', 'x-cnb2api-account': 'b/not-configured' },
    });
    assert.equal(response.status, 503);
    assert.match((await response.json()).reason, /b\/not-configured/);
    assert.equal(alive.hits.length, 0, '不该把请求发给别的账号');
  } finally {
    await gateway.stop();
    await alive.close();
  }
});

test('响应头已发出后流中断：不再换账号重试（否则会写两份内容）', async () => {
  const half = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"i":0}\n\n');
    setTimeout(() => request.socket.destroy(), 30);
  });
  await new Promise((resolve) => half.listen(0, '127.0.0.1', resolve));
  const backup = await upstreamServer();
  const primary = monitorStub(`http://127.0.0.1:${half.address().port}`);
  const gateway = await gatewayOn({
    monitor: primary,
    pickMonitor: () => primary,
    fallbacks: () => [monitorStub(backup.url)],
  });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const response = await fetch(`${base}/v1/s`, { headers: { authorization: 'Bearer sk-local' } });
    let broke = false;
    try { for await (const _c of response.body) { /* 读到断 */ } } catch { broke = true; }
    assert.equal(broke, true, '调用方应看到流中断');
    assert.equal(backup.hits.length, 0, '头已发出，不能改用备份账号重写一份');
  } finally {
    await gateway.stop();
    await new Promise((resolve) => half.close(resolve));
    await backup.close();
  }
});

test('restart()：从未监听状态重启也能正常监听（不被上一轮 stop 的 wantStop 标记关掉）', async () => {
  const gateway = createGateway({
    pickMonitor: () => null,
    getKey: () => 'sk-local',
    getHost: () => '127.0.0.1',
    getPort: () => 0,
    log: () => {},
  });
  try {
    // 先 stop 一次：模拟「当前未监听」并置起 wantStop（stop-during-start 的产物）。
    // 旧实现里 restart() 不会清掉它，随后 listen 回调会立刻把刚建好的监听关掉。
    await gateway.stop();
    await gateway.restart();
    assert.equal(gateway.status().listening, true, 'restart 后必须处于监听状态');
    assert.ok(gateway.status().port > 0, 'restart 后应拿到真实端口');
  } finally {
    await gateway.stop();
  }
});

test('错误正文读取受超时保护：上游回了 500 却卡住不发正文时不挂死', async () => {
  // 回归：headTimer 曾在 fetch 返回后立刻清掉，随后 `upstream.text()` 无超时，
  // 一个只发半个 body 的 500 就能把请求永久挂住。
  const stuck = http.createServer((request, response) => {
    response.writeHead(500, { 'content-type': 'application/json', 'content-length': '1000' });
    response.write('{"partial":'); // 只发一半，既不 end 也不断开
  });
  await new Promise((r) => stuck.listen(0, '127.0.0.1', r));
  const gateway = await gatewayOn({
    monitor: monitorStub(`http://127.0.0.1:${stuck.address().port}`),
    upstreamTimeoutMs: 300,
    upstreamIdleMs: 300,
  });
  try {
    const started = Date.now();
    const reply = await fetch(`http://127.0.0.1:${gateway.status().port}/v1/chat`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-local' },
      body: '{}',
    });
    const elapsed = Date.now() - started;
    assert.equal(reply.status, 503, '超时后应返回不可用，而不是挂起');
    assert.ok(elapsed < 3000, `应在超时后很快返回，实际 ${elapsed}ms`);
  } finally {
    stuck.closeAllConnections?.();
    stuck.close();
    await gateway.stop().catch(() => {});
  }
});

test('上游发头后零字节：换到备份账号，而不是给客户端一个空响应', async () => {
  // 回归：writeHead 一旦发出就只能销毁连接、不能换账号。改成本网关等到
  // 首个 chunk 才写头，于是「上游回了 200 却卡住」能安全地 failover。
  const stuck = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.flushHeaders();
    // 发完头什么都不发
  });
  const good = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: hello\n\n');
  });
  await new Promise((r) => stuck.listen(0, '127.0.0.1', r));
  await new Promise((r) => good.listen(0, '127.0.0.1', r));
  const dead = monitorStub(`http://127.0.0.1:${stuck.address().port}`, { identity: 'stuck' });
  const live = monitorStub(`http://127.0.0.1:${good.address().port}`, { identity: 'good' });
  const gateway = await gatewayOn({
    pickMonitor: () => dead,
    fallbacks: () => [live],
    upstreamIdleMs: 400,
    // 「发完头一个字节都不给」由 headTimer 管（首字节之前的兜底），
    // 不设的话要等默认的 180 秒，测试会被拖到三分钟。
    upstreamTimeoutMs: 500,
  });
  try {
    const reply = await fetch(`http://127.0.0.1:${gateway.status().port}/v1/chat`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-local' },
      body: '{}',
    });
    const text = await reply.text();
    assert.equal(reply.status, 200);
    assert.match(text, /hello/, '应拿到备份账号的完整回答');
    assert.ok(gateway.status().failovers >= 1, '这次切换应计入 failovers');
  } finally {
    stuck.closeAllConnections?.();
    good.closeAllConnections?.();
    stuck.close();
    good.close();
    await gateway.stop().catch(() => {});
  }
});

test('有活跃 SSE 流时 stop() 也能返回（改监听地址不能卡死）', async () => {
  // 回归：server.close() 要等所有既有连接结束，SSE 长流会让 restart() 永久悬挂。
  const upstream = await upstreamServer({ gapMs: 20 });
  const gateway = await gatewayOn({ monitor: monitorStub(upstream.url) });
  const controller = new AbortController();
  const stream = fetch(`http://127.0.0.1:${gateway.status().port}/v1/chat`, {
    method: 'POST',
    headers: { authorization: 'Bearer sk-local' },
    body: '{}',
    signal: controller.signal,
  }).catch(() => null);
  await new Promise((r) => setTimeout(r, 120));
  const started = Date.now();
  await gateway.stop();
  assert.ok(Date.now() - started < 2000, `stop() 不该被长连接卡住，实际 ${Date.now() - started}ms`);
  controller.abort();
  await stream;
  upstream.close();
});

test('绝对形式请求行被拒绝，不能改写上游路径', async () => {
  // 回归：`new URL(url, base)` 对绝对 URI 会丢掉 base，pathname 变成外部路径，
  // 于是「只能访问 /v1」这条隐含约束失效。
  const upstream = await upstreamServer();
  const gateway = await gatewayOn({ monitor: monitorStub(upstream.url) });
  try {
    const port = gateway.status().port;
    const { connect } = await import('node:net');
    const raw = await new Promise((resolve) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write('GET http://evil.example/internal/admin?x=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer sk-local\r\nConnection: close\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('close', () => resolve(data));
      socket.on('error', () => resolve(data));
    });
    assert.match(raw, /^HTTP\/1\.1 400/, `应拒绝绝对形式请求行，实际：${raw.slice(0, 40)}`);
    assert.equal(upstream.hits.some((hit) => hit.url.includes('internal/admin')), false, '不该打到上游');
  } finally {
    upstream.close();
    await gateway.stop().catch(() => {});
  }
});

test('警戒线设为 0 时不再下发 low 标记（与界面口径一致）', async () => {
  // 回归：`Number(threshold()) || 5` 把 0 变成 5，用户关掉提醒后网关仍在提示。
  const upstream = await upstreamServer({ status: 200 });
  const monitor = monitorStub(upstream.url, {
    quotaCache: { ledger: { credit: { remain: 3, total: 100, used: 97 } } },
  });
  for (const [threshold, want] of [[0, undefined], [5, '1']]) {
    const gateway = await gatewayOn({ monitor, threshold: () => threshold });
    try {
      const reply = await fetch(`http://127.0.0.1:${gateway.status().port}/v1/chat`, {
        method: 'POST',
        headers: { authorization: 'Bearer sk-local' },
        body: '{}',
      });
      await reply.text();
      assert.equal(reply.headers.get('x-cnb2api-credit-low') ?? undefined, want, `警戒线 ${threshold}% 时`);
    } finally {
      await gateway.stop().catch(() => {});
    }
  }
  upstream.close();
});

test('最终 503 的文案把底层异常翻成人话，不透传 "fetch failed"', async () => {
  // 回归：网关直接把 lastError.message 拼进响应，而 fetch 的网络失败
  // 统一是 `TypeError: fetch failed` —— 用户看不出是连不上、超时还是密钥问题。
  const { describeGatewayError } = await import('../lib/gateway.mjs');
  const boom = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  assert.match(describeGatewayError(boom), /拒绝连接|连不上/);
  assert.equal(/fetch failed/.test(describeGatewayError(boom)), false);

  const timeout = Object.assign(new Error('x'), { name: 'TimeoutError' });
  assert.match(describeGatewayError(timeout), /超时/);

  const reset = Object.assign(new Error('x'), { code: 'ECONNRESET' });
  assert.match(describeGatewayError(reset), /断开/);

  // 没有可识别信息的错误原样返回，不吞掉
  assert.equal(describeGatewayError(new Error('upstream 402')), 'upstream 402');
});

test('端口被占用顺延时，被放弃的 server 不会残留', async () => {
  // 回归：EADDRINUSE 时没有 close 掉失败的 candidate，每跳过一个端口
  // 就泄漏一个 server 句柄（默认端口常被占用，是常态路径）。
  const blocker = http.createServer((request, response) => response.end('x'));
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const busy = blocker.address().port;
  const upstream = await upstreamServer();
  const monitor = monitorStub(upstream.url);
  const before = process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length;
  const gateway = await gatewayOn({ monitor, getPort: () => busy });
  await new Promise((r) => setTimeout(r, 80));
  const after = process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length;
  try {
    // 网关本身占 1 个；被放弃的端口不该再挂着一个
    assert.ok(after - before <= 1, `句柄从 ${before} 增到 ${after}，说明失败的 server 没被释放`);
  } finally {
    await gateway.stop().catch(() => {});
    blocker.closeAllConnections?.();
    blocker.close();
    upstream.close();
  }
});

test('改监听地址绑定失败时，网关回退到原地址继续服务', async () => {
  // 回归：restart() 是 stop() 后 start()，新地址绑不上时旧监听已被销毁，
  // 网关切底停摆 —— 所有对话立刻失败，且不会自动恢复。
  let host = '127.0.0.1';
  const upstream = await upstreamServer();
  const gateway = await gatewayOn({ monitor: monitorStub(upstream.url), getHost: () => host });
  try {
    host = '10.255.255.1'; // 本机不存在的地址
    // 回退成功时不抛错（网关仍可用），只是日志里记一笔
    await gateway.restart().catch(() => {});
    assert.equal(gateway.status().listening, true, '绑不上新地址时应回退到原地址继续监听');
    // 端口用 0 时由内核重分配，所以只断言「还能连上」，不比对端口号
    const reply = await fetch(`http://127.0.0.1:${gateway.status().port}/v1/models`, {
      headers: { authorization: 'Bearer sk-local' },
    });
    assert.equal(reply.status, 200, '回退后仍应能服务请求');
  } finally {
    await gateway.stop().catch(() => {});
    upstream.close();
  }
});

test('慢客户端下不无界缓冲：写入遵循背压', async () => {
  // 回归：转发循环忽略 response.write() 的返回值，上游推得比客户端读得快时
  // 数据全堆在网关进程内存里 —— 实测 160MiB 流 + 只读 64KiB 的客户端，
  // RSS 涨了 224MiB。局域网内一个慢消费者就能吃穿宿主进程。
  const CHUNK = Buffer.alloc(64 * 1024, 'a');
  const total = 96 * 1024 * 1024;
  let sent = 0;
  const up = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const pump = () => {
      while (sent < total) {
        sent += CHUNK.length;
        if (!response.write(CHUNK)) { response.once('drain', pump); return; }
      }
      response.end();
    };
    pump();
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const gateway = await gatewayOn({ monitor: monitorStub(`http://127.0.0.1:${up.address().port}`) });
  const rss = () => Math.round(process.memoryUsage().rss / 1024 / 1024);
  const before = rss();
  const request = http.request({
    host: '127.0.0.1', port: gateway.status().port, path: '/v1/x', method: 'POST',
    headers: { authorization: 'Bearer sk-local' },
  }, (response) => {
    let got = 0;
    response.on('data', (chunk) => {
      got += chunk.length;
      if (got > 64 * 1024) response.pause(); // 读满就停：模拟慢消费者
    });
  });
  request.on('error', () => {});
  request.end('{}');
  await new Promise((r) => setTimeout(r, 900));
  const grew = rss() - before;
  // 先停网关再断开客户端：网关的写出循环此时正等 drain，只有连接断开
  // 才会返回。留到最后会一直挂到 node --test 的退出阶段，把整套测试拖慢。
  await gateway.stop().catch(() => {});
  request.destroy();
  up.closeAllConnections?.();
  up.close();
  assert.ok(grew < 120, `慢客户端下内存不该无界增长，实际 +${grew}MiB`);
});

test('上游首字节很慢但正常时，不误判失败、不给账号记冷却', async () => {
  // 回归：idle 计时从拿到响应头就开始，而「上游排队生成首个 token」的耗时
  // 远超 idle 阈值时，健康账号会被判 502 并打入冷却。
  const up = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.flushHeaders();
    setTimeout(() => { response.end('data: slow-but-fine\n\n'); }, 250);
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const gateway = await gatewayOn({
    monitor: monitorStub(`http://127.0.0.1:${up.address().port}`),
    upstreamIdleMs: 150, // 故意比首字节延迟小
  });
  try {
    const reply = await fetch(`http://127.0.0.1:${gateway.status().port}/v1/x`, {
      method: 'POST', headers: { authorization: 'Bearer sk-local' }, body: '{}',
    });
    const text = await reply.text();
    assert.equal(reply.status, 200, '慢首字节不该被判失败');
    assert.match(text, /slow-but-fine/);
    assert.equal(Object.keys(gateway.status().cooling || {}).length, 0, '健康账号不该进冷却');
  } finally {
    up.closeAllConnections?.();
    up.close();
    await gateway.stop().catch(() => {});
  }
});

test('上游返回 200 但空 body 时换到备份账号', async () => {
  // 回归：零字节响应当作成功直接 end()，客户端拿到空 200，备份账号一次没试。
  const empty = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': '0' });
    response.end();
  });
  const good = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: hello\n\n');
  });
  await new Promise((r) => empty.listen(0, '127.0.0.1', r));
  await new Promise((r) => good.listen(0, '127.0.0.1', r));
  const dead = monitorStub(`http://127.0.0.1:${empty.address().port}`, { identity: 'empty' });
  const live = monitorStub(`http://127.0.0.1:${good.address().port}`, { identity: 'good' });
  const gateway = await gatewayOn({ pickMonitor: () => dead, fallbacks: () => [live] });
  try {
    const reply = await fetch(`http://127.0.0.1:${gateway.status().port}/v1/x`, {
      method: 'POST', headers: { authorization: 'Bearer sk-local' }, body: '{}',
    });
    assert.match(await reply.text(), /hello/, '应拿到备份账号的回答');
    assert.ok(gateway.status().failovers >= 1);
  } finally {
    empty.closeAllConnections?.();
    good.closeAllConnections?.();
    empty.close();
    good.close();
    await gateway.stop().catch(() => {});
  }
});

test('被限流「保持原位」：429 原样返回，不换账号', async () => {
  const up = await upstreamServer({ status: 429 });
  const gateway = await gatewayOn({ monitor: monitorStub(up.url), onRateLimit: () => 'stay' });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const res = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(res.status, 429, '保持原位应把 429 交回调用方');
    assert.equal(up.hits.length, 1, '不应换账号重试');
  } finally { await gateway.stop(); await up.close(); }
});

test('被限流默认「换账号」：429 后换到可用账号', async () => {
  const up1 = await upstreamServer({ status: 429 });
  const up2 = await upstreamServer();
  const first = monitorStub(up1.url);
  const second = monitorStub(up2.url);
  const gateway = await gatewayOn({ monitor: first, fallbacks: () => [second] });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const res = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(res.status, 200, '换账号后应拿到成功响应');
    assert.ok(up2.hits.length >= 1, '应换到第二个账号');
  } finally { await gateway.stop(); await up1.close(); await up2.close(); }
});

test('全部账号都 429 时返回 429（保持限流语义，不改成 503）', async () => {
  const up = await upstreamServer({ status: 429 });
  const gateway = await gatewayOn({ monitor: monitorStub(up.url) });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const res = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-local' } });
    assert.equal(res.status, 429);
  } finally { await gateway.stop(); await up.close(); }
});


test('Anthropic 转换：claude-* 映射到配置模型；system/图片/stop 均转 OpenAI', () => {
  const o = anthropicToOpenAI({ model: 'claude-3-5-sonnet', system: 'sys', max_tokens: 100, stream: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }] }],
    stop_sequences: ['x'] }, 'deepseek-v4.1-flash');
  assert.equal(o.model, 'deepseek-v4.1-flash');
  assert.equal(o.messages[0].role, 'system');
  assert.ok(Array.isArray(o.messages[1].content));
  assert.equal(o.messages[1].content[1].type, 'image_url');
  assert.equal(o.stop[0], 'x');
  assert.equal(o.stream, true);
});

test('Anthropic 转换：OpenAI 响应 → Anthropic Message；SSE 事件序列', () => {
  const msg = openAIToAnthropic({ id: 'abc', choices: [{ finish_reason: 'stop', message: { content: 'hello' } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }, 'm');
  assert.equal(msg.type, 'message');
  assert.equal(msg.content[0].text, 'hello');
  assert.equal(msg.usage.output_tokens, 4);
  const sse = anthropicSseFromOpenAI('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n', 'm');
  assert.ok(sse.includes('event: message_start') && sse.includes('event: content_block_delta') && sse.includes('event: message_stop'));
});


test('/v1/messages 非流式：OpenAI JSON 上游 → Anthropic message JSON', async () => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ id: 'c1', choices: [{ finish_reason: 'stop', message: { content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const gateway = await gatewayOn({ monitor: monitorStub(`http://127.0.0.1:${server.address().port}`), getDefaultModel: () => 'deepseek-v4.1-flash' });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-local', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-3-5-sonnet', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.type, 'message');
    assert.equal(body.content[0].text, 'hi');
  } finally { await gateway.stop(); await new Promise((resolve) => server.close(resolve)); }
});

test('/v1/messages 流式：边到边翻 Anthropic SSE（不整体缓冲）', async () => {
  const upstream = await upstreamServer({ gapMs: 200 });
  const gateway = await gatewayOn({ monitor: monitorStub(upstream.url), getDefaultModel: () => 'deepseek-v4.1-flash' });
  try {
    const base = `http://127.0.0.1:${gateway.status().port}`;
    const started = Date.now();
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-local', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-3-5-sonnet', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    const arrivals = [];
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += Buffer.from(chunk).toString();
      while (buffer.includes('\n\n')) {
        const idx = buffer.indexOf('\n\n');
        arrivals.push({ at: Date.now() - started, text: buffer.slice(0, idx) });
        buffer = buffer.slice(idx + 2);
      }
    }
    const all = arrivals.map((x) => x.text).join('\n');
    assert.ok(all.includes('event: message_start'));
    assert.ok(all.includes('content_block_delta'));
    assert.ok(all.includes('"text":"A"') && all.includes('"text":"B"'));
    assert.ok(all.includes('event: message_stop'));
    const firstDelta = arrivals.find((x) => x.text.includes('content_block_delta'));
    const lastAt = arrivals[arrivals.length - 1].at;
    assert.ok(firstDelta && firstDelta.at < lastAt - 100, `首块应明显早于末块（${firstDelta && firstDelta.at} vs ${lastAt}）`);
  } finally { await gateway.stop(); await upstream.close(); }
});
