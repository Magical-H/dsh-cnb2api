import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, frozenMessage, pipelinePrepareError } from '../lib/cnb.mjs';
import { coreHoursShortage, PRE_FREEZE_CORE_HOURS } from '../lib/quota.mjs';
import { retryAfterSeconds } from '../lib/gateway.mjs';

test('冻结 403：errcode 10002/10005 给出人话，权限错误不受影响', () => {
  assert.match(frozenMessage('{"errcode":10002,"errmsg":"This user has been frozen."}'), /用户已被冻结/);
  assert.match(frozenMessage('{"errcode":10005,"errmsg":"The root group of ikoude has been frozen."}'), /根组织已被冻结/);
  assert.equal(frozenMessage('{"errcode":10001,"errmsg":"Missing required scopes: account-engage:r"}'), null);
});

test('/workspace/start 200 + Pipeline prepare error 识别为错误', () => {
  const m = pipelinePrepareError('done\nPipeline prepare error: pre-freezing needs 10 min and 0.33 core-hours');
  assert.match(m, /核时不足/);
  assert.match(m, /10 分钟/);
  assert.match(m, /0\.33/);
  assert.equal(pipelinePrepareError('done'), null);
});

test('coreHours 预检：剩 < 0.33 核时提前拦', () => {
  assert.equal(PRE_FREEZE_CORE_HOURS, 0.33);
  assert.match(coreHoursShortage({ coreHours: { total: 100, remain: 0.2 } }), /核时不足/);
  assert.equal(coreHoursShortage({ coreHours: { total: 100, remain: 1 } }), null);
  assert.equal(coreHoursShortage({ coreHours: { total: 0, remain: 0 } }), null);
  assert.equal(coreHoursShortage(null), null);
});

test('429 retry_after 解析', () => {
  assert.equal(retryAfterSeconds('{"retry_policy":{"retry":true,"retry_after":30}}'), 30);
  assert.equal(retryAfterSeconds('too many requests'), null);
});

test('cnb client：冻结 403 抛 frozen 错误；startWorkspace 读到 Pipeline prepare error 抛错', async () => {
  const frozen = createClient({
    baseUrl: 'https://api.test',
    fetch: async () => new Response('{"errcode":10002,"errmsg":"This user has been frozen."}', { status: 403 }),
  });
  await assert.rejects(() => frozen.listWorkspaces('t', 'o/r'), (e) => e.frozen === true && /用户已被冻结/.test(e.message));
  const prep = createClient({
    baseUrl: 'https://api.test',
    fetch: async () => new Response('done\nPipeline prepare error: pre-freezing 10 min 0.33 core-hours', { status: 200 }),
  });
  await assert.rejects(() => prep.startWorkspace('t', 'o/r', 'main'), /核时不足/);
});
