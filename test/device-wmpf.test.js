// WMPF 设备适配器离线测试：不依赖真实 WMPFDebugger / CDP 端点。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseWmpfSerial, WmpfCdpError } from '../src/device/wmpf/cdp/session.js';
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
  const evaluations = [];
  return {
    closed: false,
    evaluations,
    targets: async () => [{ type: 'page', url: PAGE_URL, targetId: 'A' }],
    attach: async () => 'SESSION',
    send: async (method, params) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression);
        evaluations.push(expr);
        // 分支顺序：先匹配「更具体的动作表达式」——所有渲染层表达式都含 ACTIVE_FRAME_SNIPPET
        // 里的 #page_stack，若先匹配 #page_stack 会把 wx.reLaunch/navigateBack 一并吞掉。
        if (expr.includes('elementFromPoint')) return { result: { value: JSON.stringify({ ok: true }) } };
        if (expr.includes('wx.reLaunch')) return { result: { value: JSON.stringify({ ok: true, url: '/pages/home/index' }) } };
        if (expr.includes('wx.navigateBack')) return { result: { value: JSON.stringify({ ok: true }) } };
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

// —— 断线重连（实测回归）——
// 小程序重载 / 调试器随 WMPF 主进程重启会关闭根连接（miniapp 重连替换旧连接，
// 代理连带关闭客户端 ws，实测 2026-12-18 点开活动详情页期间发生）。
// 长链路用例必须透明恢复，否则一次断链整条 run 报 WMPF_CDP_CLOSED 中止。

function reconnectableCdp({ failOnceWith = null, sharedState = { failed: false } } = {}) {
  const cdp = {
    closed: false,
    targets: async () => [{ type: 'page', url: PAGE_URL, targetId: 'A' }],
    attach: async () => 'SESSION',
    send: async (method) => {
      if (failOnceWith && !sharedState.failed && method === 'Page.captureScreenshot') {
        sharedState.failed = true;
        cdp.closed = true; // 与 session.js 行为一致：ws close 后置 closed
        throw new WmpfCdpError('CDP 连接已关闭', { code: failOnceWith, method });
      }
      if (method === 'Runtime.evaluate') return { result: { value: JSON.stringify({ w: 408, h: 774 }) } };
      if (method === 'Page.captureScreenshot') return { data: Buffer.from('re-png').toString('base64') };
      return {};
    },
    close() { this.closed = true; },
  };
  return cdp;
}

test('createDevice：连接已关闭 → 下一次命令自动重连（重挑 target + 重 attach）', async () => {
  const created = [];
  const device = await createDevice({
    serial: '127.0.0.1:62000',
    appId: 'wx201f04ef8f8d6b7c',
    connect: async () => { const cdp = reconnectableCdp(); created.push(cdp); return cdp; },
  });
  created[0].closed = true; // 模拟小程序重载导致根连接关闭
  const shot = await device.screencap();
  assert.equal(shot.buffer.toString(), 're-png');
  assert.equal(created.length, 2, '断链后应重连');
  await device.close();
});

test('createDevice：命令中途 WMPF_CDP_CLOSED → 重连后重试一次', async () => {
  const created = [];
  const flakyState = { failed: false };
  const device = await createDevice({
    serial: '127.0.0.1:62000',
    appId: 'wx201f04ef8f8d6b7c',
    connect: async () => { const cdp = reconnectableCdp({ failOnceWith: 'WMPF_CDP_CLOSED', sharedState: flakyState }); created.push(cdp); return cdp; },
  });
  const shot = await device.screencap();
  assert.equal(shot.buffer.toString(), 're-png');
  assert.equal(created.length, 2, '命令级断链应重连一次并重发命令');
  await device.close();
});

test('createDevice：显式 close 后不再重连（响亮报错）', async () => {
  const created = [];
  const device = await createDevice({
    serial: '127.0.0.1:62000',
    appId: 'wx201f04ef8f8d6b7c',
    connect: async () => { const cdp = reconnectableCdp(); created.push(cdp); return cdp; },
  });
  await device.close();
  await assert.rejects(async () => device.screencap(), /已关闭|关闭/);
  assert.equal(created.length, 1, 'close 后不得再建连接');
});

// —— 一键回首页（key: home）——
// 研究结论（微信官方路由语义）：回首页/重置页面栈的正确 API 是 wx.reLaunch（关闭所有页面
// 后打开首页，tabBar 页也可达）；渲染层 wx 无 getLaunchOptionsSync，首页路径需显式配置。
// 实测 2026-12-18：深链路页面上一次 reLaunch 即回首页，页面栈与筛选状态一并重置。

test('key(home)：配置 homePath → 渲染层 wx.reLaunch 到绝对路径', async () => {
  const cdp = fakeCdp();
  const device = await createDevice({ serial: '127.0.0.1:62000', appId: 'wx201f04ef8f8d6b7c', homePath: 'pages/homenew/uptodateindex', connect: async () => cdp });
  const result = await device.key('home');
  assert.equal(result.ok, true);
  const relaunchExpr = cdp.evaluations.find((expr) => expr.includes('wx.reLaunch'));
  assert.ok(relaunchExpr, '应调用渲染层 wx.reLaunch');
  assert.ok(relaunchExpr.includes('/pages/homenew/uptodateindex'), '路径应归一为绝对路径（补前导斜杠）');
  await device.close();
});

test('key(home)：未配置首页路径 → 响亮失败且不发起导航', async () => {
  const cdp = fakeCdp();
  const device = await createDevice({ serial: '127.0.0.1:62000', appId: 'wx201f04ef8f8d6b7c', homePath: '', connect: async () => cdp });
  const result = await device.key('home');
  assert.equal(result.ok, false);
  assert.match(result.error, /ASK_WMPF_HOME/);
  assert.equal(cdp.evaluations.filter((expr) => expr.includes('wx.reLaunch')).length, 0, '未配置时不得发起 reLaunch');
  await device.close();
});
