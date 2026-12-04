// 地址与仓库：纯字符串变换。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fillPort, findGatewayUrl, findGatewayUrlInLog, findPairInStageLog, findProxyKeyInLog, hostOf, maskHost, maskUrl, parseRepo } from '../lib/address.mjs';

test('模板端口会被替换成真实端口', () => {
  assert.equal(fillPort('https://abc-{{port}}.cnb.run', 9001), 'https://abc-9001.cnb.run');
  assert.equal(fillPort('https://abc-{{ PORT }}.cnb.run', 8080), 'https://abc-8080.cnb.run');
  assert.equal(fillPort('', 9001), null);
  assert.equal(fillPort(null, 9001), null);
});

test('从文本里认网关地址，且不会误认 cnb.cool 的控制台地址', () => {
  // 只取到主机，不带路径：调用方要的是网关根地址，自己拼 /v1
  assert.equal(findGatewayUrl('https://abc123-9001.cnb.run/v1', 9001), 'https://abc123-9001.cnb.run');
  // 详情接口返回的控制台地址不含 cnb.run 子域
  assert.equal(findGatewayUrl('https://cnb.cool/acme/gw/-/workspace/vscode-web/sn-001', 9001), null);
  assert.equal(findGatewayUrl('', 9001), null);
  assert.equal(findGatewayUrl(null, 9001), null);
});

test('日志里取最后一条地址（热重启会打印多次）', () => {
  const log = [
    'starting...',
    'PROXY_URI=https://first111-9001.cnb.run',
    'restart',
    'PROXY_URI="https://second22-9001.cnb.run"',
  ].join('\n');
  assert.equal(findGatewayUrlInLog(log, 9001), 'https://second22-9001.cnb.run');
});

test('日志里的模板端口也会被替换，且忽略不像网关的地址', () => {
  assert.equal(findGatewayUrlInLog('PROXY_URI=https://abc-{{port}}.cnb.run', 9001), 'https://abc-9001.cnb.run');
  assert.equal(findGatewayUrlInLog('PROXY_URI=https://not-a-gateway.example.com', 9001), null);
  assert.equal(findGatewayUrlInLog('no address here', 9001), null);
  assert.equal(findGatewayUrlInLog('', 9001), null);
});

test('主机名打码保留前四位、端口与域名', () => {
  assert.equal(maskHost('860lo2zlkf-9001.cnb.run'), '860l****-9001.cnb.run');
  assert.equal(maskHost('a.cnb.run'), 'a.cnb.run');
  assert.equal(maskHost(''), '');
  assert.equal(maskUrl('https://860lo2zlkf-9001.cnb.run/v1'), '860l****-9001.cnb.run');
  assert.equal(maskUrl(null), '');
  assert.equal(hostOf('https://860lo2zlkf-9001.cnb.run/v1'), '860lo2zlkf-9001.cnb.run');
});

test('仓库写法归一成 org/repo', () => {
  const cases = [
    ['https://cnb.cool/acme/gateway', 'acme/gateway'],
    ['https://cnb.cool/acme/gateway/-/tree/main', 'acme/gateway'],
    ['git@cnb.cool:acme/gateway.git', 'acme/gateway'],
    ['cnb.cool/acme/gateway', 'acme/gateway'],
    ['/acme/gateway', 'acme/gateway'],
    ['acme/gateway.git', 'acme/gateway'],
    ['gateway', 'gateway'],
    ['', ''],
    ['   ', ''],
  ];
  for (const [input, want] of cases) {
    assert.equal(parseRepo(input), want, `parseRepo(${JSON.stringify(input)})`);
  }
});

test('日志解析兼容：冒号写法、ANSI 颜色码、直接打印地址', () => {
  // PROXY_URI: 冒号写法（仓库 .cnb.yml 被改过也认）
  assert.equal(findGatewayUrlInLog('PROXY_URI: https://abc-{{port}}.cnb.run', 41729),
    'https://abc-41729.cnb.run');
  // PROXY_URI = 带空格
  assert.equal(findGatewayUrlInLog('PROXY_URI = https://abc-{{port}}.cnb.run', 41729),
    'https://abc-41729.cnb.run');
  // 整行被终端颜色码包住
  assert.equal(findGatewayUrlInLog('\u001b[32mPROXY_URI=https://abc-{{port}}.cnb.run\u001b[0m', 41729),
    'https://abc-41729.cnb.run');
  // 没有 PROXY_URI 前缀，日志里直接打印完整地址
  assert.equal(findGatewayUrlInLog('访问地址 https://abc-41729.cnb.run 已就绪', 41729),
    'https://abc-41729.cnb.run');
  // 只打印裸主机名（没有协议）
  assert.equal(findGatewayUrlInLog('gateway at abc-{{port}}.cnb.run', 41729),
    'https://abc-41729.cnb.run');
  // 多处出现时取最后一条（热重启）
  const two = 'https://old111-41729.cnb.run\n...\nhttps://new222-41729.cnb.run';
  assert.equal(findGatewayUrlInLog(two, 41729), 'https://new222-41729.cnb.run');
});

test('日志地址解析边界：PROXY_URI 带路径/尾字符时不污染基址', () => {
  // 带 /v1 路径：只取主机名，不能把 /v1 带进基址（否则上游会拼成 /v1/v1/models）
  assert.equal(findGatewayUrlInLog('PROXY_URI=https://foo-9001.cnb.run/v1', 9001),
    'https://foo-9001.cnb.run');
  // 尾部杂字符 ']'：GATEWAY_HOST 的负向前瞻允许 ']'，必须靠取命中主机名来规避
  assert.equal(findGatewayUrlInLog('PROXY_URI=https://br-9001.cnb.run]', 9001),
    'https://br-9001.cnb.run');
});

test('fillPort 端口缺省时不写出 undefined 主机名', () => {
  assert.equal(fillPort('https://x-{{port}}.cnb.run'), 'https://x-{{port}}.cnb.run');
  assert.equal(fillPort('https://x-{{port}}.cnb.run', 9001), 'https://x-9001.cnb.run');
});

test('从日志里取与最后一条 PROXY_URI 配对的 PROXY_KEY', () => {
  const log = [
    'PROXY_KEY=oldkey111',
    'PROXY_URI=https://old-9001.cnb.run',
    '===== restart =====',
    'PROXY_KEY=sk-newkey222',
    'PROXY_URI=https://new-9001.cnb.run',
  ].join('\n');
  // 取最后 URI 之前最近的那条 KEY，不能拿第一组的旧 KEY
  assert.equal(findProxyKeyInLog(log), 'sk-newkey222');
  assert.equal(findGatewayUrlInLog(log, 9001), 'https://new-9001.cnb.run');
});

test('日志没有 KEY 行时返回 null；KEY 在 URI 之后也不算配对', () => {
  assert.equal(findProxyKeyInLog('PROXY_URI=https://x-9001.cnb.run'), null);
  // KEY 出现在 URI 之后（异常顺序）：不算这一组的 KEY
  assert.equal(findProxyKeyInLog('PROXY_URI=https://x-9001.cnb.run\nPROXY_KEY=late'), null);
  assert.equal(findProxyKeyInLog(''), null);
});

test('stage 日志行数组同时取到配对的 URI 与 KEY', () => {
  const content = [
    'PROXY_KEY=35f451dcdeadbeef',
    '===== proxy self-check: health OK =====',
    'PROXY_URI=https://ray4yl0f2q-{{port}}.cnb.run',
  ];
  assert.deepEqual(findPairInStageLog(content, 9001), {
    url: 'https://ray4yl0f2q-9001.cnb.run',
    key: '35f451dcdeadbeef',
  });
  assert.deepEqual(findPairInStageLog([], 9001), { url: null, key: null });
});
