// WMPF 设备适配器离线测试：不依赖真实 WMPFDebugger / CDP 端点。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseWmpfSerial } from '../src/device/wmpf/cdp/session.js';
import { appIdOf, createDevice, pickTarget } from '../src/device/wmpf/index.js';

const PAGE_URL = 'https://servicewechat.com/wx201f04ef8f8d6b7c/322/page-frame.html';

test('parseWmpfSerial：host:port / cdp: 前缀 / 缺省值 / 非法值', () => {
  assert.deepEqual(parseWmpfSerial('127.0.0.1:62000'), { host: '127.0.0.1', port: 62000 });
  assert.deepEqual(parseWmpfSerial('cdp:10.0.0.2:9333'), { host: '10.0.0.2', port: 9333 });
  assert.deepEqual(parseWmpfSerial(''), { host: '127.0.0.1', port: 62000 });
  assert.throws(() => parseWmpfSerial('http://x'), /host:port/);
  assert.throws(() => parseWmpfSerial('127.0.0.1:70000'), /端口非法/);
});

test('appIdOf/pickTarget：单个自动选中、按 appId 匹配、多候选与空候选报错', () => {
  const targets = [
    { type: 'page', url: PAGE_URL, targetId: 'A' },
    { type: 'page', url: 'https://servicewechat.com/wx4a32120965cfa2bf/58/page-frame.html', targetId: 'B' },
    { type: 'worker', url: '', targetId: 'C' },
  ];
  assert.equal(appIdOf(PAGE_URL), 'wx201f04ef8f8d6b7c');
  assert.equal(pickTarget([targets[0], targets[2]], null).targetId, 'A');
  assert.equal(pickTarget(targets, 'wx4a32120965cfa2bf').targetId, 'B');
  assert.throws(() => pickTarget(targets, null), /ASK_WMPF_APPID/);
  assert.throws(() => pickTarget([targets[2]], null), /未找到小程序页面 target/);
});

function fakeCdp() {
  const snapshot = {
    nodes: [{ tag: 'wx-view', text: '我的', bounds: { x: 287, y: 717, width: 44, height: 17 }, children: [] }],
    viewport: { width: 408, height: 774 },
    offset: { x: 0, y: 0 },
  };
  return {
    closed: false,
    targets: async () => [{ type: 'page', url: PAGE_URL, targetId: 'A' }],
    attach: async () => 'SESSION',
    send: async (method, params) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression);
        if (expr.includes('elementFromPoint')) return { result: { value: JSON.stringify({ ok: true }) } };
        if (expr.includes('#page_stack')) return { result: { value: JSON.stringify(snapshot) } };
        if (expr.includes('innerWidth')) return { result: { value: JSON.stringify({ w: 408, h: 774 }) } };
        return { result: { value: 'null' } };
      }
      if (method === 'Page.captureScreenshot') return { data: Buffer.from('fake-png').toString('base64') };
      return {};
    },
    close() { this.closed = true; },
  };
}

test('createDevice：树/定位/点击/截图走门面契约', async () => {
  const cdp = fakeCdp();
  const device = await createDevice({ serial: '127.0.0.1:62000', appId: 'wx201f04ef8f8d6b7c', connect: async () => cdp });
  assert.equal(device.platform, 'wmpf');
  assert.equal(device.appId, 'wx201f04ef8f8d6b7c');
  assert.deepEqual(await device.screenSize(), { w: 408, h: 774 });
  const tree = await device.dumpTree({ fresh: true });
  assert.equal(tree.nodes.length, 1);
  const located = await device.locate('我的');
  assert.equal(located.ok, true);
  assert.equal(located.strategy, 'exact_text');
  const tapResult = await device.tap(located.bounds);
  assert.equal(tapResult.ok, true);
  const shot = await device.screencap();
  assert.equal(shot.buffer.toString(), 'fake-png');
  assert.deepEqual(shot.size, { w: 408, h: 774 });
  await device.close();
});
