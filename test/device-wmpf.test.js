// WMPF 设备适配器离线测试：不依赖真实 WMPFDebugger / CDP 端点。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseWmpfSerial, WmpfCdpError, connectWmpfCdp } from '../src/device/wmpf/cdp/session.js';
import { appIdOf, createDevice, pickTarget } from '../src/device/wmpf/index.js';
import { createWmpfSession } from '../src/device/wmpf/session.js';
import { createGestures } from '../src/device/wmpf/gestures.js';
import { createInput } from '../src/device/wmpf/input.js';
import {
  buildViewportExpression, buildDomSnapshotScript, buildPressScript, buildSwipeScript,
  buildActiveElementExpression, buildFillValueExpression, buildWxHomeExpression, buildWxBackExpression,
} from '../src/device/wmpf/render-scripts.js';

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
    nodes: [{ tag: 'wx-view', text: '我的', placeholder: '搜索', bounds: { x: 287, y: 717, width: 44, height: 17 }, children: [] }],
    viewport: { width: 408, height: 774 },
    offset: { x: 0, y: 0 },
  };
  const evaluations = [];
  const viewport = { w: 408, h: 774 };
  return {
    closed: false,
    evaluations,
    viewport,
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
        if (expr.includes('innerWidth')) return { result: { value: JSON.stringify({ w: viewport.w, h: viewport.h }) } };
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
  const byPlaceholder = await device.locate('搜索');
  assert.equal(byPlaceholder.ok, true, '共享遍历脚本提取的 placeholder 必须参与 WMPF 定位');
  assert.equal((await device.dumpTree({ fresh: true })).nodes[0].placeholder, '搜索');
  const tapResult = await device.tap(located.bounds);
  assert.equal(tapResult.ok, true);
  const shot = await device.screencap();
  assert.equal(shot.buffer.toString(), 'fake-png');
  assert.deepEqual(shot.size, { w: 408, h: 774 });
  await device.close();
});

test('screenSize：每次从当前渲染 target 读取，页面切换后不复用旧视口', async () => {
  const cdp = fakeCdp();
  const device = await createDevice({ serial: '127.0.0.1:62000', appId: 'wx201f04ef8f8d6b7c', connect: async () => cdp });
  assert.deepEqual(await device.screenSize(), { w: 408, h: 774 });
  cdp.viewport.w = 600;
  cdp.viewport.h = 900;
  assert.deepEqual(await device.screenSize(), { w: 600, h: 900 }, '视口变化后必须读到新尺寸');
  await device.close();
});

test('门面暴露 vlmCache，invalidateCache 同步清空', async () => {
  const cdp = fakeCdp();
  const device = await createDevice({ serial: '127.0.0.1:62000', appId: 'wx201f04ef8f8d6b7c', connect: async () => cdp });
  assert.ok(device.vlmCache instanceof Map, '门面须暴露 vlmCache（批量视觉接地预取依赖）');
  device.vlmCache.set('hash::目标', { bounds: [0, 0, 1, 1], center: [0, 0], identity: {} });
  device.invalidateCache();
  assert.equal(device.vlmCache.size, 0, 'invalidateCache 应清空 VLM 接地缓存');
  await device.close();
});

test('screenDiffHash：必须 fresh 取树，缓存命中不得吞掉刚发生的画面变化', async () => {
  const cdp = fakeCdp();
  const device = await createDevice({ serial: '127.0.0.1:62000', appId: 'wx201f04ef8f8d6b7c', connect: async () => cdp });
  const snapshotReads = () => cdp.evaluations.filter((expr) => expr.includes('active.frame.contentWindow')).length;
  await device.dumpTree(); // 先建立缓存：默认 dumpTree 在 TTL 内会直接命中
  const before = snapshotReads();
  await device.screenDiffHash();
  assert.equal(snapshotReads(), before + 1, 'screenDiffHash 必须重新遍历 DOM，不得复用 TreeCache');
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

// —— 写命令重试守卫（fake WebSocket 直连真实传输层）——
// WMPF_CDP_TIMEOUT / 断连未确认：命令可能已执行、只是响应丢了，写命令不得自动重发；
// 只有 ws.send 抛异常（确认未发出）才允许重连重试（对齐 miniprogram cdp-client 的 delivery 三态）。

function createFakeWebSocket({ onSend = null } = {}) {
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0; // CONNECTING
      this.sent = [];
      this.listeners = new Map();
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return; // 先关闭的连接不再补发 open
        this.readyState = 1; // OPEN
        this.emit('open');
      });
    }

    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(handler);
    }

    removeEventListener(type, handler) {
      this.listeners.get(type)?.delete(handler);
    }

    emit(type, event = {}) {
      for (const handler of [...(this.listeners.get(type) ?? [])]) handler(event);
    }

    respond(id, payload) {
      queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id, ...payload }) }));
    }

    send(raw) {
      const message = JSON.parse(raw);
      this.sent.push(message);
      // onSend 返回 true 表示测试已接管（回应/静默/抛异常）；抛异常模拟 ws.send 失败（未发出）。
      const handled = onSend ? onSend({
        socket: this,
        message,
        respond: (payload) => this.respond(message.id, payload),
      }) : false;
      if (!handled) this.autoRespond(message);
    }

    autoRespond(message) {
      if (message.method === 'Target.getTargets') {
        this.respond(message.id, { result: { targetInfos: [{ type: 'page', url: PAGE_URL, targetId: 'A' }] } });
        return;
      }
      if (message.method === 'Target.attachToTarget') {
        this.respond(message.id, { result: { sessionId: 'SESSION' } });
        return;
      }
      this.respond(message.id, { result: {} });
    }

    close() {
      if (this.readyState === 3) return;
      this.readyState = 3; // CLOSED
      this.emit('close');
    }
  }
  return { FakeWebSocket, sockets };
}

async function makeSocketSession(FakeWebSocket, { connectionOptions = {}, log = { warn() {} } } = {}) {
  return createWmpfSession({
    endpoint: { host: '127.0.0.1', port: 62000 },
    appId: 'wx201f04ef8f8d6b7c',
    connect: (options) => connectWmpfCdp({ ...options, webSocketFactory: FakeWebSocket }),
    connectionOptions,
    log,
  });
}

test('写命令超时（投递未知）：不重发，抛 ACTION_COMMIT_UNCERTAIN', async () => {
  const { FakeWebSocket, sockets } = createFakeWebSocket({
    onSend: ({ message }) => message.method === 'Input.dispatchTouchEvent', // 接管但不回应 → 超时
  });
  const session = await makeSocketSession(FakeWebSocket, { connectionOptions: { commandTimeoutMs: 25 } });
  const inputSends = () => sockets
    .flatMap((socket) => socket.sent)
    .filter((message) => message.method === 'Input.dispatchTouchEvent').length;
  await assert.rejects(
    session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [] }),
    (error) => {
      assert.equal(error.code, 'ACTION_COMMIT_UNCERTAIN');
      assert.equal(error.delivery, 'unknown');
      assert.match(error.message, /不自动重发/);
      return true;
    },
  );
  assert.equal(inputSends(), 1, '写命令投递状态未知时只允许发出一次');
  assert.equal(sockets.length, 1, '写命令超时不得重连重发');
  session.close();
});

test('写命令断连未确认（WMPF_CDP_CLOSED）：不重发，抛 ACTION_COMMIT_UNCERTAIN', async () => {
  const { FakeWebSocket, sockets } = createFakeWebSocket({
    onSend: ({ socket, message }) => {
      if (message.method !== 'Input.dispatchKeyEvent') return false;
      setTimeout(() => socket.close(), 5); // 命令已发出后连接断开、响应丢失
      return true;
    },
  });
  const session = await makeSocketSession(FakeWebSocket, { connectionOptions: { commandTimeoutMs: 500 } });
  await assert.rejects(
    session.send('Input.dispatchKeyEvent', { type: 'keyUp' }),
    (error) => {
      assert.equal(error.code, 'ACTION_COMMIT_UNCERTAIN');
      assert.equal(error.delivery, 'unknown');
      return true;
    },
  );
  assert.equal(sockets.length, 1, '断连未确认时不得重连重发写命令');
  session.close();
});

test('写命令 send 抛异常（确认未发出）：允许重试一次', async () => {
  let attempts = 0;
  const { FakeWebSocket } = createFakeWebSocket({
    onSend: ({ message, respond }) => {
      if (message.method !== 'Input.insertText') return false;
      attempts++;
      if (attempts === 1) throw new Error('socket write failed'); // 模拟 ws.send 抛异常（未发出）
      respond({ result: {} });
      return true;
    },
  });
  const session = await makeSocketSession(FakeWebSocket, { connectionOptions: { commandTimeoutMs: 200 } });
  assert.deepEqual(await session.send('Input.insertText', { text: '你好' }), {});
  assert.equal(attempts, 2, '确认未发出的写命令应重试一次');
  session.close();
});

test('只读命令超时：重连后重试一次，不抛提交不确定', async () => {
  let evaluateAttempts = 0;
  const { FakeWebSocket, sockets } = createFakeWebSocket({
    onSend: ({ message, respond }) => {
      if (message.method !== 'Runtime.evaluate') return false;
      evaluateAttempts++;
      // CDP 响应形态：{ result: { result: { value } } }，传输层解开外层后 evaluate 取 .result.value
      if (evaluateAttempts > 1) respond({ result: { result: { value: '42' } } });
      return true; // 首次不回应 → 超时
    },
  });
  const log = {
    warn(message) {
      // 超时即视为连接已死：在重试前断开首条连接，验证真的走了「重连 → 重试」路径。
      if (message.includes('重连后重试一次')) sockets[0]?.close();
    },
  };
  const session = await makeSocketSession(FakeWebSocket, { connectionOptions: { commandTimeoutMs: 25 }, log });
  assert.equal(await session.evaluate('1 + 41', { timeoutMs: 25 }), '42');
  assert.equal(sockets.length, 2, '只读命令超时应重连');
  assert.equal(evaluateAttempts, 2, '重连后重试一次');
  session.close();
});

// —— 按下态收尾（press 的 unknown 补 release；release 的 unknown 不补）——
// cdpTouchTap 是「touchStart → touchEnd」两条独立 CDP 命令：press 投递未知时目标可能停在
// 按下态，必须尽力补一条 release；release 投递未知时补第二条会在同一坐标二次触发业务点击
// （与 miniprogram cdp-mp.dispatchPointerGesture 的 press/release 分支同口径）。

async function makeSocketGestures(FakeWebSocket, { connectionOptions = {} } = {}) {
  const session = await makeSocketSession(FakeWebSocket, { connectionOptions });
  const gestures = createGestures({ session, markDirty: () => {}, screenSize: async () => ({ w: 408, h: 774 }) });
  return { session, gestures };
}

function dispatchedTouchTypes(sockets) {
  return sockets
    .flatMap((socket) => socket.sent)
    .filter((message) => message.method === 'Input.dispatchTouchEvent')
    .map((message) => message.params.type);
}

test('cdpTouchTap：touchStart 投递未知 → 补发一次 touchEnd 释放按下态，原错误仍上报', async () => {
  const { FakeWebSocket, sockets } = createFakeWebSocket({
    onSend: ({ message, respond }) => {
      if (message.method !== 'Input.dispatchTouchEvent') return false;
      if (message.params.type === 'touchStart') return true; // 接管但不回应 → 超时（可能已送达）
      respond({ result: {} });
      return true;
    },
  });
  const { session, gestures } = await makeSocketGestures(FakeWebSocket, { connectionOptions: { commandTimeoutMs: 25 } });
  const result = await gestures.cdpTouchTap(100, 200);
  assert.deepEqual(dispatchedTouchTypes(sockets), ['touchStart', 'touchEnd'], 'press 不重发，且恰好补发一条 release');
  assert.equal(result.ok, false, '补发 release 不改变失败结论');
  assert.match(result.error, /touchStart 可能已送达，已尝试补发 touchEnd/);
  session.close();
});

test('cdpTouchTap：touchEnd 投递未知 → 不补发第二条 touchEnd', async () => {
  const { FakeWebSocket, sockets } = createFakeWebSocket({
    onSend: ({ message, respond }) => {
      if (message.method !== 'Input.dispatchTouchEvent') return false;
      if (message.params.type === 'touchEnd') return true; // 接管但不回应 → 超时
      respond({ result: {} });
      return true;
    },
  });
  const { session, gestures } = await makeSocketGestures(FakeWebSocket, { connectionOptions: { commandTimeoutMs: 25 } });
  const result = await gestures.cdpTouchTap(100, 200);
  assert.deepEqual(dispatchedTouchTypes(sockets), ['touchStart', 'touchEnd'], 'release 的 unknown 不得再补一条（重复 release = 二次点击）');
  assert.equal(result.ok, false);
  session.close();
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

// —— 分层模块单测（2026-12-18 重构：脚本库/手势层/输入层可独立验证）——

// 脚本库是字符串世界，语法错误只能在真机才炸——这里用 new Function 编译自检 + 注入
// 含引号/中文的值验证 JSON.stringify 转义，把「字符串拼错」挡在单测层。
test('render-scripts：所有产物均为合法 JS，且帧片段与 Touch 工厂单点不重复', () => {
  const scripts = [
    buildViewportExpression(),
    buildDomSnapshotScript('((w) => ({ nodes: [], viewport: { width: 1, height: 1 } }))'),
    buildPressScript({ x: 10.6, y: 20.2, holdMs: 800, label: '长按点' }),
    buildSwipeScript({ from: [1, 2], to: [30, 40], steps: 8, stepMs: 40 }),
    buildActiveElementExpression(),
    buildFillValueExpression('a"b\'c 中文值'),
    buildWxHomeExpression('/pages/homenew/uptodateindex'),
    buildWxBackExpression(),
  ];
  for (const src of scripts) {
    assert.doesNotThrow(() => new Function(src), `脚本语法非法：${src.slice(0, 80)}`);
  }
  const press = buildPressScript({ x: 1, y: 2 });
  assert.equal(press.split('const mk = (').length - 1, 1, 'Touch 工厂每脚本只应出现一次');
  assert.equal(press.split('const __pickActiveWrapper =').length - 1, 1, '帧定位片段每脚本只应出现一次');
  assert.ok(press.includes('点击点 (1,2)'), '默认 label 与坐标应写入脚本');
});

test('gestures：tap 优先渲染层合成触摸并置脏；合成失败回落 CDP 触摸', async () => {
  const written = [];
  let dirty = 0;
  const okSession = { runScript: async (body) => { written.push(body); return { ok: true }; } };
  const gestures = createGestures({ session: okSession, markDirty: () => { dirty++; }, screenSize: async () => ({ w: 100, h: 200 }) });
  const ok = await gestures.tap([0, 0, 10, 10]);
  assert.equal(ok.ok, true);
  assert.equal(written.length, 1, '合成通道命中即止');
  assert.ok(written[0].includes('touchstart') && written[0].includes('touchend'));
  assert.equal(dirty, 1, 'tap 后置脏树缓存');

  const fallbackCalls = [];
  const brokenSession = {
    runScript: async () => ({ ok: false, error: '不在任何元素上' }),
    send: async (method, params) => { fallbackCalls.push({ method, params }); return {}; },
  };
  const gestures2 = createGestures({ session: brokenSession, markDirty: () => {}, screenSize: async () => ({ w: 100, h: 200 }) });
  const fallback = await gestures2.tap([0, 0, 10, 10]);
  assert.equal(fallback.ok, true, 'CDP 兜底成功即整体成功');
  assert.deepEqual(fallbackCalls.map((c) => c.params.type), ['touchStart', 'touchEnd']);
});

test('gestures：longPress 时长钳制（≥200ms）并写入脚本', async () => {
  let body = '';
  const session = { runScript: async (script) => { body = script; return { ok: true }; } };
  const gestures = createGestures({ session, markDirty: () => {}, screenSize: async () => ({ w: 100, h: 200 }) });
  await gestures.longPress([0, 0, 10, 10], 100);
  assert.ok(body.includes('长按点'), '长按脚本应带长按 label');
  assert.ok(body.includes('setTimeout(r, 200)'), 'holdMs 应钳制到 200');
});

test('input：回读不一致 → ok:false（不假成功）', async () => {
  let evaluateCalls = 0;
  const session = {
    send: async () => ({}),
    evaluate: async () => {
      evaluateCalls++;
      // 第一次回读与输入不一致；兜底赋值后回读仍是「别的值」
      return JSON.stringify(evaluateCalls === 1 ? { tag: 'INPUT', value: '别的值' } : { ok: true, value: '别的值' });
    },
  };
  const input = createInput({ session, touch: { cdpTouchTap: async () => ({ ok: true }) }, markDirty: () => {} });
  const result = await input.inputText([0, 0, 10, 10], '目标值');
  assert.equal(result.ok, false);
  assert.match(result.error, /回读不一致/);
});

test('input：默认 clear=true 先全选 + Backspace 清空再插入；clear=false 不清空', async () => {
  const sends = [];
  const session = {
    send: async (method, params) => { sends.push({ method, params }); return {}; },
    evaluate: async () => JSON.stringify({ tag: 'INPUT', value: '目标值' }),
  };
  const input = createInput({ session, touch: { cdpTouchTap: async () => ({ ok: true }) }, markDirty: () => {} });

  const cleared = await input.inputText([0, 0, 10, 10], '目标值');
  assert.equal(cleared.ok, true);
  const keyEvents = sends.filter((call) => call.method === 'Input.dispatchKeyEvent').map((call) => call.params);
  assert.deepEqual(keyEvents.map((params) => `${params.type}:${params.key}`), [
    'keyDown:a', 'keyUp:a', 'keyDown:Backspace', 'keyUp:Backspace',
  ], 'clear=true 应先全选 a 再 Backspace');
  assert.equal(keyEvents[0].modifiers, process.platform === 'darwin' ? 4 : 2, '全选修饰键按宿主平台二选一');
  assert.equal(sends.at(-1).method, 'Input.insertText', '清空后再插入文本');

  sends.length = 0;
  const appended = await input.inputText([0, 0, 10, 10], '目标值', { clear: false });
  assert.equal(appended.ok, true);
  assert.deepEqual(sends.map((call) => call.method), ['Input.insertText'], 'clear=false 不得发送清空键盘事件');
});

test('input：密码框回读按等长掩码返回，明文不进入结果', async () => {
  const secret = 'secret123';
  const session = {
    send: async () => ({}),
    evaluate: async () => JSON.stringify({ tag: 'INPUT', value: secret, password: true }),
  };
  const input = createInput({ session, touch: { cdpTouchTap: async () => ({ ok: true }) }, markDirty: () => {} });
  const result = await input.inputText([0, 0, 10, 10], secret);
  assert.equal(result.ok, true);
  assert.equal(result.readBack, '•'.repeat(secret.length), '密码回读应按输入长度掩码');
  assert.ok(!String(result.error ?? '').includes(secret), '错误信息不得带明文');
  assert.ok(!result.readBack.includes(secret), 'readBack 不得带明文');
});

test('input：密码框回读不一致时同样掩码且 ok=false', async () => {
  let evaluateCalls = 0;
  const session = {
    send: async () => ({}),
    evaluate: async () => {
      evaluateCalls++;
      return JSON.stringify(evaluateCalls === 1
        ? { tag: 'INPUT', value: 'wrong', password: true }
        : { ok: true, value: 'wrong' });
    },
  };
  const input = createInput({ session, touch: { cdpTouchTap: async () => ({ ok: true }) }, markDirty: () => {} });
  const result = await input.inputText([0, 0, 10, 10], 'secret123');
  assert.equal(result.ok, false);
  assert.equal(result.readBack, '•••••');
  assert.ok(!result.error.includes('wrong') && !result.error.includes('secret123'), '错误信息不得暴露明文');
});

test('waitForElement/waitForAnyElement：超时保留最后一次读取错误（不吞成 null）', async () => {
  const cdp = fakeCdp();
  const originalSend = cdp.send.bind(cdp);
  cdp.send = async (method, params) => {
    if (method === 'Runtime.evaluate' && String(params.expression).includes('#page_stack')) {
      throw new Error('转场中 DOM 未就绪');
    }
    return originalSend(method, params);
  };
  const device = await createDevice({ serial: '127.0.0.1:62000', appId: 'wx201f04ef8f8d6b7c', connect: async () => cdp });
  const single = await device.waitForElement('text=我的', { timeoutMs: 5, intervalMs: 1 });
  assert.equal(single.appeared, false);
  assert.equal(single.error, '转场中 DOM 未就绪');
  const any = await device.waitForAnyElement(['text=我的', 'text=订单'], { timeoutMs: 5, intervalMs: 1 });
  assert.equal(any.appeared, false);
  assert.equal(any.error, '转场中 DOM 未就绪');
  await device.close();
});

test('scroll：distancePct 过大时拖拽终点钳制在视口内', async () => {
  const cdp = fakeCdp();
  const device = await createDevice({ serial: '127.0.0.1:62000', appId: 'wx201f04ef8f8d6b7c', connect: async () => cdp });
  await device.scroll('down', { max: 1, distancePct: 100, stopWhenNoChange: false });
  const swipeScript = cdp.evaluations.find((expr) => expr.includes('const ex = ') && expr.includes('touchstart'));
  assert.ok(swipeScript, '应发出渲染层拖拽脚本');
  assert.match(swipeScript, /const ex = 204 - ox, ey = 0 - oy;/, '视口 408x774 下起点 y=619、位移 774，终点应钳到 0');
  await device.close();
});

test('只读命令超时：调用方未手动断开时也能自动重连重试', async () => {
  let evaluateAttempts = 0;
  const { FakeWebSocket, sockets } = createFakeWebSocket({
    onSend: ({ message, respond }) => {
      if (message.method !== 'Runtime.evaluate') return false;
      evaluateAttempts++;
      if (evaluateAttempts > 1) respond({ result: { result: { value: '42' } } });
      return true; // 首次超时
    },
  });
  const session = await makeSocketSession(FakeWebSocket, { connectionOptions: { commandTimeoutMs: 25 } });
  assert.equal(await session.evaluate('1 + 41', { timeoutMs: 25 }), '42');
  assert.equal(sockets.length, 2, '超时后会话应主动断开旧连接并重连');
  assert.equal(evaluateAttempts, 2);
  session.close();
});
