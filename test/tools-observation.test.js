// 工具层的调用优化：动作后观察附图、平台工具面裁剪、等待默认超时。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunRecorder } from '../src/recorder/index.js';
import { createRunContext } from '../src/session/create.js';
import { buildTools, visibleToolsForPlatform, actionShotEnabled } from '../src/tools/index.js';
import { cleanupDirAsync } from './helpers/cleanup.js';
import { fakeDevice, makeTestPng } from './helpers/fakes.js';

function setup(t, { platform = 'wmpf', device, store = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-observe-'));
  const recorder = new RunRecorder({ runsDir: path.join(dir, 'runs'), caseName: 'observe' });
  t.after(() => cleanupDirAsync(dir, [recorder]));
  const ctx = createRunContext({ device: device ?? fakeDevice(), recorder, store, opts: { yes: true, platform } });
  const tools = new Map(buildTools(ctx).map((tool) => [tool.name, tool]));
  return { ctx, recorder, tools };
}
const hasImage = (res) => (res?.content ?? []).some((c) => c?.type === 'image');
const countingDevice = (counter) => fakeDevice({
  screencap: async () => {
    counter.caps++;
    return { buffer: makeTestPng(64, 128, [128, 128, 128]), size: { w: 64, h: 128 } };
  },
});
const withEnv = (t, key, value) => {
  const prev = process.env[key];
  process.env[key] = value;
  t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
};

// —— 动作后观察（附图）——

test('动作后观察：WMPF 下 tap 结果附一张动作后截图，取证截图复用同一次截屏', async (t) => {
  const counter = { caps: 0 };
  const { recorder, tools } = setup(t, { platform: 'wmpf', device: countingDevice(counter) });
  const res = await tools.get('tap').execute('call-1', { target: '热榜' });
  const img = (res.content ?? []).find((c) => c.type === 'image');
  assert.ok(img, 'tap 结果应附动作后截图（模型不必再调 screen）');
  assert.ok(img.data && /^image\//.test(img.mimeType), '图片带 base64 与 mimeType');
  assert.equal(counter.caps, 1, '取证与观察共用同一次截屏（不再各截一次）');
  assert.equal('_rawShot' in (res.details ?? {}), false, '原始截图 buffer 不得留在 details 里进会话');
  const doc = await recorder.finish('pass');
  assert.ok(doc.steps[0].screenshot, '取证截图照常入档');
});

test('动作后观察：wait_element 成功与失败都附动作后截图', async (t) => {
  const okEnv = setup(t, { platform: 'wmpf' });
  const okRes = await okEnv.tools.get('wait_element').execute('call-1', { selectors: ['text=重置'] });
  assert.ok(hasImage(okRes), '等待成功：附画面');
  const failEnv = setup(t, { platform: 'wmpf', device: fakeDevice({ waitForElement: async () => ({ appeared: false, dumps: 3 }) }) });
  const failRes = await failEnv.tools.get('wait_element').execute('call-1', { selectors: ['text=不存在'], final: false });
  assert.ok(hasImage(failRes), '等待超时失败：同样附当前画面（模型据画面判断是否 selector 不对）');
});

test('动作后观察：Android 默认不附（adb 截屏 0.5~1.5s），ASK_ACTION_SHOT=1 可打开；Web 默认附', async (t) => {
  const android = setup(t, { platform: 'android' });
  const res = await android.tools.get('tap').execute('call-1', { target: '热榜' });
  assert.equal(hasImage(res), false, 'android 默认不附图');
  assert.equal(actionShotEnabled({ name: 'android' }), false);
  assert.equal(actionShotEnabled({ name: 'wmpf', fastUi: true }), true);
  assert.equal(actionShotEnabled({ name: 'web', fastUi: true }), true);
  withEnv(t, 'ASK_ACTION_SHOT', '1');
  assert.equal(actionShotEnabled({ name: 'android' }), true, '环境变量可强制打开');
  const forced = setup(t, { platform: 'android' });
  const res2 = await forced.tools.get('tap').execute('call-1', { target: '热榜' });
  assert.ok(hasImage(res2), 'ASK_ACTION_SHOT=1 时 android 也附图');
  withEnv(t, 'ASK_ACTION_SHOT', '0');
  assert.equal(actionShotEnabled({ name: 'wmpf', fastUi: true }), false, '环境变量可强制关闭');
});

test('动作后观察：同轮并行多个动作只给最后一个会附图的调用附图（中间态不要）', async (t) => {
  const { ctx, tools } = setup(t, { platform: 'wmpf' });
  ctx._turnToolCalls = [{ id: 'a', name: 'tap' }, { id: 'b', name: 'tap' }];
  const first = await tools.get('tap').execute('a', { target: 'x' });
  const second = await tools.get('tap').execute('b', { target: 'y' });
  assert.equal(hasImage(first), false, '同批后面还有动作 → 中间态不附图');
  assert.ok(hasImage(second), '批次里最后一个动作附图');
  ctx._turnToolCalls = [{ id: 'c', name: 'tap' }, { id: 'd', name: 'data_store' }];
  const action = await tools.get('tap').execute('c', { target: 'x' });
  assert.ok(hasImage(action), '后面只有不附图的调用（data_store）→ 动作仍附图');
});

test('动作后观察：引擎直执行与计划回放（engine-/plan- 前缀 id）不附图', async (t) => {
  const { tools } = setup(t, { platform: 'wmpf' });
  assert.equal(hasImage(await tools.get('tap').execute('engine-3', { target: 'x' })), false);
  assert.equal(hasImage(await tools.get('tap').execute('plan-3', { target: 'x' })), false);
});

test('动作后观察：screen 工具入档复用自己截的图，不再二次截屏', async (t) => {
  const counter = { caps: 0 };
  const { recorder, tools } = setup(t, { platform: 'wmpf', device: countingDevice(counter) });
  const res = await tools.get('screen').execute('call-1', { label: 'after_back' });
  assert.ok(hasImage(res), 'screen 返回截图');
  assert.equal(counter.caps, 1, 'screen 只截屏一次（原实现工具内一次 + 入档再一次）');
  const doc = await recorder.finish('pass');
  assert.ok(doc.steps[0].screenshot, '取证截图照常入档');
});

// —— 平台工具面裁剪 ——

test('工具面按平台裁剪：只去掉该平台上必然失败或明确不支持的工具', (t) => {
  const { tools } = setup(t, { platform: 'android' });
  const all = [...tools.values()];
  const names = (platform) => visibleToolsForPlatform(all, platform).map((tool) => tool.name);
  const android = names('android');
  assert.ok(!android.includes('web_form_flow'), 'web_form_flow 只支持 web');
  assert.ok(android.includes('net_profile') && android.includes('sms_read') && android.includes('launch'), 'android 保留全部平台能力');
  const web = names('web');
  assert.ok(web.includes('web_form_flow'), 'web 保留 web_form_flow');
  assert.ok(!web.includes('net_profile') && !web.includes('sms_read'), 'web 不支持弱网档位与短信读取');
  assert.ok(web.includes('launch') && web.includes('terminate'), 'web 支持 launch/terminate（导航/关闭页面）');
  const wmpf = names('wmpf');
  for (const gone of ['web_form_flow', 'launch', 'terminate', 'net_profile', 'sms_read']) assert.ok(!wmpf.includes(gone), `wmpf 不给 ${gone}`);
  assert.ok(wmpf.includes('wait_element') && wmpf.includes('tap') && wmpf.includes('screen'), 'wmpf 保留常规工具');
  const mp = names('miniprogram');
  assert.ok(!mp.includes('terminate') && !mp.includes('net_profile') && !mp.includes('sms_read') && !mp.includes('web_form_flow'));
  assert.ok(mp.includes('launch'), '小程序支持 launch');
  assert.equal(names('ios').length, all.length, '未知平台不裁剪（保守）');
});

// —— wait_element 默认超时按平台 ——

test('wait_element 默认超时：轻量平台 6 秒，Android 保持 10 秒，显式 timeoutMs 优先', async (t) => {
  const calls = [];
  const spyDevice = () => fakeDevice({ waitForElement: async (selector, opts) => { calls.push(opts?.timeoutMs); return { appeared: true, dumps: 1 }; } });
  await setup(t, { platform: 'wmpf', device: spyDevice() }).tools.get('wait_element').execute('c1', { selectors: ['text=a'] });
  await setup(t, { platform: 'web', device: spyDevice() }).tools.get('wait_element').execute('c1', { selectors: ['text=a'] });
  await setup(t, { platform: 'android', device: spyDevice() }).tools.get('wait_element').execute('c1', { selectors: ['text=a'] });
  await setup(t, { platform: 'wmpf', device: spyDevice() }).tools.get('wait_element').execute('c1', { selectors: ['text=a'], timeoutMs: 2500 });
  assert.deepEqual(calls, [6000, 6000, 10_000, 2500]);
});
