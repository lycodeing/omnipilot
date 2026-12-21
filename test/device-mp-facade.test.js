// 小程序设备门面：仅注入 CDP 替身，不启动或连接微信开发者工具。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDevice } from '../src/device/miniprogram/index.js';
import { planScrollDelta, SCROLL_TARGET_TOLERANCE_PX } from '../src/device/miniprogram/scroll-policy.js';
import { encodePng, decodePng } from '../src/image/png.js';
import { cleanupDir } from './helpers/cleanup.js';

const PNG = encodePng(2, 2, Buffer.alloc(16, 128));

function makeConnection(overrides = {}) {
  const calls = [];
  const state = {
    path: 'pages/home/home', value: '初始值', data: { filter: { type: 'all' } },
    scrollTop: 0, scrollLeft: 0, scrollDelta: null, navOk: true, nativeFails: false, disconnected: false,
    activeInput: { id: 'keyword', tagName: 'INPUT', bounds: { x: 20, y: 100, width: 200, height: 40 } },
  };
  const page = {
    get path() { return state.path; },
    query: {},
    async data(field) {
      let value = state.data;
      if (field) for (const key of field.split('.')) value = value?.[key];
      return value;
    },
    async scrollTop() { return state.pageScrollTop ? state.pageScrollTop() : state.scrollTop; },
    async scrollLeft() { return state.pageScrollLeft ? state.pageScrollLeft() : state.scrollLeft; },
    async size() { return { width: 390, height: 1600 }; },
  };
  const connection = {
    async currentPage() {
      calls.push(['currentPage']);
      if (state.path == null) throw new Error('empty page stack');
      return page;
    },
    async screenshot() { calls.push(['screenshot']); return PNG; },
    async screenshotNative() {
      calls.push(['screenshotNative']);
      if (state.nativeFails) throw new Error('原生窗口不可用');
      return PNG;
    },
    async systemInfo() { return { windowWidth: 390, windowHeight: 844 }; },
    async tapXY(x, y) { calls.push(['tapXY', x, y]); },
    async swipeXY(x, y, deltaX) { calls.push(['swipeXY', x, y, deltaX]); },
    async longpressXY(x, y, holdMs) { calls.push(['longpressXY', x, y, holdMs]); },
    async typeXY(x, y, value, options) { calls.push(['typeXY', x, y, value, options]); },
    async scrollAt(x, y, { deltaX = 0, deltaY = 0 } = {}) {
      calls.push(['scrollAt', x, y, { deltaX, deltaY }]);
      if (state.scrollAtImpl) return state.scrollAtImpl({ deltaX, deltaY });
      if (state.scrollDelta !== false) {
        state.scrollTop += deltaY;
        state.scrollLeft += deltaX;
      }
    },
    async pressEnter() { calls.push(['pressEnter']); },
    async reLaunch(path) { calls.push(['reLaunch', path]); if (state.navOk) state.path = path.replace(/^\//, ''); return state.navOk ? { ok: true } : { ok: false, msg: '页面不存在' }; },
    async switchTab(path) { calls.push(['switchTab', path]); if (state.navOk) state.path = path.replace(/^\//, ''); return state.navOk ? { ok: true } : { ok: false, msg: '切换失败' }; },
    async navigateBack() { calls.push(['navigateBack']); if (state.navOk) state.path = 'pages/home/home'; return state.navOk ? { ok: true } : { ok: false, msg: '已在首页' }; },
    async readTabBarConfig() { return { list: [{ text: '首页', pagePath: 'pages/home/home' }, { text: '我的', pagePath: 'pages/usercenter/index' }] }; },
    async evalRender(expression) {
      calls.push(['evalRender', expression]);
      if (state.evalRenderImpl) return state.evalRenderImpl(expression);
      if (expression.includes('__omnipilotInputValue')) return {
        __omnipilotInputValue: {
          found: Boolean(state.activeInput), value: state.value, password: state.value === '秘密值',
          ...state.activeInput,
        },
      };
      if (expression.includes('querySelectorAll') && expression.includes('tab-bar')) return null;
      if (expression.includes('performance.getEntriesByType')) return { count: 1, idleMs: 1000, imgPending: 0 };
      return { nodes: [], viewport: { width: 390, height: 844 } };
    },
    async disconnect() { state.disconnected = true; },
  };
  for (const [key, value] of Object.entries(overrides)) connection[key] = value;
  return { connection, calls, state };
}

async function makeDevice(options = {}, overrides = {}) {
  const harness = makeConnection(overrides);
  const device = await createDevice({ ...options, connect: async (endpoint) => {
    harness.calls.push(['connect', endpoint]);
    return harness.connection;
  } });
  return { device, ...harness };
}

const TREE = { nodes: [{ tag: 'view', id: 'root', bounds: { x: 0, y: 0, width: 390, height: 844 }, children: [
  { tag: 'text', id: 'welcome', text: '欢迎', bounds: { x: 10, y: 20, width: 100, height: 30 }, children: [] },
  { tag: 'input', id: 'keyword', text: '', type: 'text', bounds: { x: 20, y: 100, width: 200, height: 40 }, children: [] },
] }], viewport: { width: 390, height: 844 } };

test('注册表可注入连接工厂分发小程序，无真机依赖', async () => {
  const { createDevice: createRegisteredDevice, listDevicePlatforms } = await import('../src/device/index.js');
  const { connection } = makeConnection();
  const device = await createRegisteredDevice({ platform: 'miniprogram', serial: '127.0.0.1:9333', connect: async () => connection });
  assert.equal(device.serial, 'cdp:127.0.0.1:9333');
  assert.equal(device.platform, 'miniprogram', '门面必须自报平台，否则 recorder 回退标成 android');
  assert.ok(listDevicePlatforms().includes('miniprogram'));
  await device.close();
});

test('createDevice 解析 CDP serial，透传探测参数并返回完整门面', async () => {
  const { device, calls } = await makeDevice({ serial: 'cdp:127.0.0.1:9555', probeFile: 'probe.json', missDumpDir: 'misses' });
  assert.deepEqual(calls[0], ['connect', { host: '127.0.0.1', port: 9555 }]);
  assert.equal(device.serial, 'cdp:127.0.0.1:9555');
  assert.equal(device.platform, 'miniprogram', '门面必须自报 miniprogram，避免 run.json 回退 android');
  assert.ok(device.vlmCache instanceof Map);
  for (const method of ['screencap', 'dumpTree', 'locate', 'readText', 'screenDiffHash', 'tap', 'longPress', 'inputText', 'swipe', 'scroll', 'tapEachRow', 'scrollUntil', 'key', 'launch', 'terminate', 'foreground', 'screenSize', 'processAlive', 'waitIdle', 'waitForElement', 'waitForAnyElement', 'assertNoCrash', 'netSetProfile', 'netStatus', 'markDirty', 'invalidateCache', 'cacheStats', 'cachePeek', 'dumpToFile', 'close']) {
    assert.equal(typeof device[method], 'function', `缺少方法 ${method}`);
  }
  await assert.rejects(() => createDevice({ serial: 'bad', connect: async () => ({}) }), /host:port/);
  const { device: defaultDevice, calls: defaultCalls } = await makeDevice();
  assert.deepEqual(defaultCalls[0], ['connect', { host: '127.0.0.1', port: 9333 }]);
  await defaultDevice.close();
  await device.close();
});

test('screencap 优先原生截图，失败回退渲染层且坐标尺寸保持 CSS 视口', async () => {
  const { device, state, calls } = await makeDevice();
  assert.deepEqual(await device.screencap(), { buffer: PNG, size: { w: 390, h: 844 }, source: 'native' });
  state.nativeFails = true;
  assert.deepEqual(await device.screencap(), { buffer: PNG, size: { w: 390, h: 844 }, source: 'render' });
  assert.ok(calls.some(([name]) => name === 'screenshot'));
  await device.close();
});

test('动作失败或 invalid 输入不得把提交不确定的动作写成成功', async () => {
  const { device } = await makeDevice({}, {
    async tapXY() { const error = new Error('动作提交状态不确定(tap.press)'); error.code = 'ACTION_COMMIT_UNCERTAIN'; throw error; },
  });
  const tapped = await device.tap('bottom');
  assert.equal(tapped.ok, false);
  assert.match(tapped.error, /点位/);
  assert.equal((await device.tap([0, 0, 0, 0])).ok, false);
  assert.equal((await device.longPress('bottom')).ok, false);
  await device.close();
});

test('普通页面不合成虚构 tabBar，真实 DOM tab 点击改走 switchTab', async () => {
  const { device, calls } = await makeDevice({}, { async evalRender() { return TREE; } });
  const tree = await device.dumpTree({ fresh: true });
  assert.equal(tree.nodes.length, 1);
  assert.equal(tree.nodes.some((node) => node.isTabBar), false);
  await device.close();

  const tabHarness = makeConnection();
  const tabSnapshot = { tag: 't-tab-bar', bounds: { x: 0, y: 744, width: 390, height: 100 }, children: [
    { tag: 't-tab-bar-item', role: 'tab', text: '首页', bounds: { x: 0, y: 744, width: 195, height: 100 }, children: [] },
    { tag: 't-tab-bar-item', role: 'tab', text: '我的', bounds: { x: 195, y: 744, width: 195, height: 100 }, children: [] },
  ] };
  tabHarness.connection.evalRender = async (expression) => expression.includes('querySelectorAll') && expression.includes('tab-bar') ? tabSnapshot : TREE;
  const tabDevice = await createDevice({ connect: async () => tabHarness.connection });
  const hit = await tabDevice.locate('我的');
  assert.equal(hit.ok, true);
  const tapped = await tabDevice.tap(hit.bounds);
  assert.equal(tapped.ok, true);
  assert.deepEqual(tabHarness.calls.filter(([name]) => name === 'switchTab'), [['switchTab', '/pages/usercenter/index']]);
  assert.equal(tabHarness.calls.some(([name]) => name === 'tapXY'), false, '已关联 pagePath 的 tab 不得点猜测坐标');
  await tabDevice.close();
});

test('dumpTree 超时预算约束单次读取，失败后不缓存空树', async () => {
  const { device } = await makeDevice({}, { async evalRender() { return new Promise(() => {}); } });
  await assert.rejects(() => device.dumpTree({ timeoutMs: 5 }), /DOM 遍历超时/);
  assert.equal(device.cachePeek(), null);
  await device.close();
});

test('输入框回读无聚焦原生控件时不假成功', async () => {
  const { device } = await makeDevice({}, {
    async evalRender() { return { __omnipilotInputValue: { found: false } }; },
  });
  const result = await device.inputText([20, 100, 220, 140], '不会写入的文本');
  assert.equal(result.ok, false);
  assert.equal(result.readBack, null);
  assert.match(result.error, /未找到聚焦/);
  await device.close();
});

test('locate 使用共享策略链，missDumpDir 透传后落盘诊断', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'omnipilot-mp-facade-'));
  t.after(() => cleanupDir(dir));
  const { device } = await makeDevice({ missDumpDir: dir, probeFile: join(dir, 'probe.json') }, {
    async evalRender() { return TREE; },
  });
  const hit = await device.locate('欢迎');
  assert.equal(hit.ok, true);
  assert.equal(hit.strategy, 'exact_text');
  assert.deepEqual(hit.bounds, [10, 20, 110, 50]);
  const miss = await device.locate('不存在的控件');
  assert.equal(miss.ok, false);
  const files = await import('node:fs/promises').then(({ readdir }) => readdir(dir));
  assert.ok(files.some((file) => file.startsWith('locate-miss-')), 'MISS 树诊断应落盘');
  await device.close();
});

test('readText 支持树 selector 与 data= 点路径，区分零值与缺失', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  assert.deepEqual(await device.readText('text=欢迎'), { ok: true, value: '欢迎', error: null });
  assert.deepEqual(await device.readText('data=filter.type'), { ok: true, value: 'all', error: null, strategy: 'page-data' });
  state.data = { count: 0, enabled: false };
  assert.equal((await device.readText('data=count')).value, 0);
  assert.equal((await device.readText('data=enabled')).value, false);
  assert.equal((await device.readText('data=missing')).ok, false);
  assert.equal((await device.readText('data=')).ok, false);
  await device.close();
});

test('inputText 聚焦错误控件时即使值相同也必须失败', async () => {
  const { device, state } = await makeDevice();
  state.value = '相同文本';
  state.activeInput = { id: '另一个输入框', tagName: 'INPUT', bounds: { x: 20, y: 300, width: 200, height: 40 } };
  const result = await device.inputText([20, 100, 220, 140], '相同文本');
  assert.equal(result.ok, false);
  assert.match(result.error, /目标输入框|位置/);
  await device.close();
});

test('inputText 等待异步 value 与聚焦元素回读，密码值不进返回或错误', async () => {
  const { device, state, calls } = await makeDevice();
  const typing = device.inputText([20, 100, 220, 140], '混合 text', { clear: true });
  setTimeout(() => { state.value = '混合 text'; }, 20);
  assert.deepEqual(await typing, { ok: true, readBack: '混合 text', error: null });
  assert.deepEqual(calls.find(([name]) => name === 'typeXY'), ['typeXY', 120, 120, '混合 text', { clear: true }]);
  const mismatch = device.inputText([20, 100, 220, 140], '秘密值', { clear: false });
  const result = await mismatch;
  assert.equal(result.ok, false);
  assert.equal(JSON.stringify(result).includes('秘密值'), false);
  await device.close();
});

test('密码框回读按长度校验：长度不符必须失败且不泄漏明文', async () => {
  const passwordConnection = {
    async evalRender(expression) {
      if (expression.includes('__omnipilotInputValue')) return { __omnipilotInputValue: {
        found: true, value: 'abc', valueLength: 3, password: true, id: 'pwd', tag: 'INPUT',
        bounds: { x: 20, y: 100, width: 200, height: 40 },
        hostBounds: { x: 20, y: 100, width: 200, height: 40 },
      } };
      return TREE;
    },
  };
  const mismatch = await makeDevice({}, passwordConnection);
  const failed = await mismatch.device.inputText([20, 100, 220, 140], 'abcd');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /密码框回读长度/);
  assert.equal(JSON.stringify(failed).includes('abc'), false, '失败回读不得携带密码明文');
  await mismatch.device.close();

  const matching = await makeDevice({}, {
    async evalRender(expression) {
      if (expression.includes('__omnipilotInputValue')) return { __omnipilotInputValue: {
        found: true, value: 'abcd', valueLength: 4, password: true, id: 'pwd', tag: 'INPUT',
        bounds: { x: 20, y: 100, width: 200, height: 40 },
        hostBounds: { x: 20, y: 100, width: 200, height: 40 },
      } };
      return TREE;
    },
  });
  const passed = await matching.device.inputText([20, 100, 220, 140], 'abcd');
  assert.deepEqual(passed, { ok: true, readBack: '••••', error: null });
  await matching.device.close();
});

test('点位动作、缓存置脏与取证使用小程序坐标和 JSON 树', async (t) => {
  const { device, calls } = await makeDevice({}, { async evalRender() { return TREE; } });
  await device.dumpTree();
  const tapped = await device.tap([10, 20, 110, 50]);
  assert.equal(tapped.ok, true);
  assert.equal(tapped.error, null);
  assert.ok(Number.isInteger(tapped.latencyMs) && tapped.latencyMs >= 0);
  assert.equal((await device.dumpTree()).fromCache, false);
  const longPressed = await device.longPress([20, 100, 220, 140], 500);
  assert.equal(longPressed.ok, true);
  assert.equal(longPressed.error, null);
  assert.ok(Number.isInteger(longPressed.latencyMs) && longPressed.latencyMs >= 0);
  assert.deepEqual(calls.find(([name]) => name === 'longpressXY'), ['longpressXY', 120, 120, 500]);
  assert.equal(await device.screenDiffHash(), (await device.dumpTree()).hash);
  assert.equal(device.cachePeek().nodes.length, 1, '普通页面不得追加虚构 tabBar');
  assert.equal(device.cachePeek().nodes[0].isTabBar, undefined);
  const dumpDir = await mkdtemp(join(tmpdir(), 'omnipilot-mp-dump-'));
  t.after(() => cleanupDir(dumpDir));
  const path = join(dumpDir, 'tree.json');
  assert.equal(await device.dumpToFile(path), path);
  const dump = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(dump.hash, (await device.dumpTree()).hash);
  assert.ok(Array.isArray(dump.nodes));
  await device.close();
});

test('scroll 使用 scrollTop 与树 hash 双信号，scrollUntil 命中在屏元素即停', async () => {
  const { device, state, calls } = await makeDevice({}, { async evalRender() { return TREE; } });
  const first = await device.scroll('down', { max: 1, distancePct: 50 });
  assert.equal(first.scrolls, 1);
  assert.equal(first.changed, true);
  assert.equal(state.scrollTop, 422);
  assert.equal(calls.filter(([name]) => name === 'scrollAt').length, 1);
  state.scrollDelta = false;
  const stopped = await device.scroll('down', { max: 2 });
  assert.equal(stopped.changed, false);
  assert.equal(stopped.error, null);
  assert.deepEqual(await device.scrollUntil('text=欢迎'), { scrolls: 0, found: true, changed: false, error: null });
  assert.equal((await device.scrollUntil('')).error, 'scrollUntil 需要 selector');
  await device.close();
});

test('scroll 双信号任一变化都继续，dispatch unknown 不重放且返回 error', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  await device.dumpTree();
  state.scrollDelta = false;
  const withoutTreeChange = await device.scroll('up', { max: 1 });
  assert.equal(withoutTreeChange.changed, false, 'scrollTop 与树 hash 均不变才是无变化');
  state.scrollDelta = null;
  const moving = await device.scroll('down', { max: 1 });
  assert.equal(moving.changed, true, 'scrollTop 变化是独立变化信号');
  const failingHarness = makeConnection();
  failingHarness.connection.evalRender = async () => TREE;
  failingHarness.connection.scrollAt = async () => {
    failingHarness.calls.push(['scrollAt']);
    const error = new Error('滚轮提交未知');
    error.code = 'ACTION_COMMIT_UNCERTAIN';
    throw error;
  };
  const failingDevice = await createDevice({ connect: async () => failingHarness.connection });
  const failed = await failingDevice.scroll('down', { max: 3 });
  assert.equal(failed.scrolls, 0);
  assert.match(failed.error, /提交未知/);
  assert.equal(failingHarness.calls.filter(([name]) => name === 'scrollAt').length, 1);
  await failingDevice.close();
  await device.close();
});

test('scroll 等待延迟位移及连续两次相同读数，scrollUntil 不再提前退出', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  state.scrollAtImpl = ({ deltaY }) => {
    setTimeout(() => { state.scrollTop += Math.round(deltaY * 0.3); }, 30);
  };
  state.scrollTopReads = 0;
  state.pageScrollTop = async () => {
    state.scrollTopReads++;
    return state.scrollTop;
  };
  const result = await device.scroll('down', { max: 3 });
  assert.equal(result.changed, true);
  assert.ok(result.scrolls >= 2, '首步位移不足目标时必须派发补差');
  assert.ok(state.scrollTopReads >= 3, `必须读取到位移发生与连续稳定值，实际 ${state.scrollTopReads} 次`);
  assert.ok(Math.abs(state.scrollTop - 304) <= 60, `补差后应进入目标容差，实际 ${state.scrollTop}`);
  await device.close();
});

test('scrollUntil 等待延迟滚动后命中目标', async () => {
  const { device, state } = await makeDevice();
  const snapshots = [structuredClone(TREE), structuredClone(TREE), structuredClone(TREE), structuredClone(TREE)];
  snapshots[3].nodes[0].children[0].text = '延迟目标';
  let dumpIndex = 0;
  state.evalRenderImpl = async () => snapshots[Math.min(dumpIndex++, snapshots.length - 1)];
  state.scrollAtImpl = () => { setTimeout(() => { state.scrollTop = 60; }, 30); };
  state.pageScrollTop = async () => state.scrollTop;
  const result = await device.scrollUntil('text=延迟目标', { max: 2 });
  assert.deepEqual(result, { scrolls: 1, found: true, changed: true, error: null });
  await device.close();
});

test('scroll 无既有基线先取树，边界无变化即停', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  state.scrollDelta = false;
  const result = await device.scroll('down', { max: 3 });
  assert.deepEqual(result, {
    scrolls: 1,
    changed: false,
    error: null,
    warning: '滚动后树与 scrollTop 均未变化：可能已到边界，或滚动区域不在视口中心',
  });
  assert.equal(device.cacheStats().dumps, 2, '无基线时滚轮前一棵、滚动后一棵，双信号均无变化才停止');
  await device.close();
});

test('内层 scroll-view 页面：scrollTop 恒 0 但树在变化时不得提前停止补差', async () => {
  const { device, state } = await makeDevice({}, { async evalRender(expression) {
    if (expression.includes('performance.getEntriesByType')) return { count: 1, idleMs: 1000, imgPending: 0 };
    state.treeVersion = (state.treeVersion ?? 0) + 1;
    return { nodes: [{ tag: 'view', id: 'list', text: `第 ${state.treeVersion} 屏`, bounds: { x: 0, y: 0, width: 390, height: 844 }, children: [] }], viewport: { width: 390, height: 844 } };
  } });
  state.scrollDelta = false; // document.scrollTop 不动：真实滚动发生在外层 scroll-view 内部
  const result = await device.scroll('down', { max: 3 });
  assert.equal(result.changed, true);
  assert.equal(result.scrolls, 3, '树持续变化时必须继续派发补差轮');
  await device.close();
});

test('scroll right/left 横向按视口宽度派发 deltaX 并读取 scrollLeft', async () => {
  const { device, state, calls } = await makeDevice({}, { async evalRender() { return TREE; } });
  const right = await device.scroll('right', { max: 1, distancePct: 50 });
  assert.equal(right.error, null);
  assert.equal(right.changed, true);
  assert.equal(state.scrollLeft, 195);
  assert.deepEqual(calls.filter(([name]) => name === 'scrollAt').map(([, , , d]) => d), [{ deltaX: 195, deltaY: 0 }]);
  const left = await device.scroll('left', { max: 1, distancePct: 25 });
  assert.equal(left.error, null);
  assert.equal(left.changed, true);
  const last = calls.filter(([name]) => name === 'scrollAt').at(-1)[3];
  assert.equal(last.deltaX, -98);
  assert.equal(last.deltaY, 0);
  await device.close();
});

test('scroll 非法 direction 与 Android/Web 一致兜底 down', async () => {
  const { device, state, calls } = await makeDevice({}, { async evalRender() { return TREE; } });
  const result = await device.scroll('diagonal', { max: 1, distancePct: 50 });
  assert.equal(result.error, null);
  assert.equal(state.scrollTop, 422);
  const sent = calls.filter(([name]) => name === 'scrollAt').at(-1)[3];
  assert.deepEqual(sent, { deltaX: 0, deltaY: 422 });
  await device.close();
});

test('scroll 支持中文方向描述，不得静默兜底成 down', async () => {
  const { device, calls } = await makeDevice({}, { async evalRender() { return TREE; } });
  const sentDelta = () => calls.filter(([name]) => name === 'scrollAt').at(-1)[3];
  assert.equal((await device.scroll('向上翻', { max: 1, distancePct: 50 })).error, null);
  assert.ok(sentDelta().deltaY < 0, `向上翻应向上滚，实际 ${JSON.stringify(sentDelta())}`);
  assert.equal(sentDelta().deltaX, 0);
  assert.equal((await device.scroll('往下滚动', { max: 1, distancePct: 50 })).error, null);
  assert.ok(sentDelta().deltaY > 0, `往下滚动应向下滚，实际 ${JSON.stringify(sentDelta())}`);
  assert.equal((await device.scroll('向左滑动', { max: 1, distancePct: 50 })).error, null);
  assert.ok(sentDelta().deltaX < 0, `向左应横向负向滚动，实际 ${JSON.stringify(sentDelta())}`);
  assert.equal((await device.scroll('向右翻页', { max: 1, distancePct: 50 })).error, null);
  assert.ok(sentDelta().deltaX > 0, `向右应横向正向滚动，实际 ${JSON.stringify(sentDelta())}`);
  await device.close();
});

test('内层横向 scroll-view：scrollLeft 恒 0 但树在变化时不得提前停止补差', async () => {
  const { device, state, calls } = await makeDevice({}, { async evalRender(expression) {
    if (expression.includes('performance.getEntriesByType')) return { count: 1, idleMs: 1000, imgPending: 0 };
    state.treeVersion = (state.treeVersion ?? 0) + 1;
    return { nodes: [{ tag: 'view', id: 'list', text: `第 ${state.treeVersion} 屏`, bounds: { x: 0, y: 0, width: 390, height: 844 }, children: [] }], viewport: { width: 390, height: 844 } };
  } });
  state.scrollDelta = false; // document.scrollLeft 不动：真实滚动发生在内层 scroll-x scroll-view
  const result = await device.scroll('right', { max: 3 });
  assert.equal(result.changed, true);
  assert.equal(result.scrolls, 3, '树持续变化时必须继续派发补差轮');
  const sent = calls.filter(([name]) => name === 'scrollAt').map(([, , , d]) => d);
  assert.ok(sent.every((d) => d.deltaX > 0 && d.deltaY === 0), `横向补差必须同向水平，实际 ${JSON.stringify(sent)}`);
  await device.close();
});

test('横向滚动无变化时 warning 标注 scrollLeft', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  state.scrollDelta = false;
  const result = await device.scroll('right', { max: 2 });
  assert.deepEqual(result, {
    scrolls: 1,
    changed: false,
    error: null,
    warning: '滚动后树与 scrollLeft 均未变化：可能已到边界，或滚动区域不在视口中心',
  });
  await device.close();
});

test('横向位置测量持续失败必须报 scrollLeft 错误', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  let reads = 0;
  state.pageScrollLeft = async () => { reads++; if (reads > 1) throw new Error('scrollLeft 读取失败'); return state.scrollLeft; };
  const result = await device.scroll('right', { max: 2 });
  assert.ok(result.error, '测量持续失败必须返回可诊断 error');
  assert.match(result.error, /scrollLeft|测量|读取/);
  await device.close();
});

test('scrollUntil 横向方向派发 deltaX 并在下一屏命中', async () => {
  const { device, state, calls } = await makeDevice();
  state.evalRenderImpl = async () => {
    const tree = structuredClone(TREE);
    if (state.scrollLeft >= 100) tree.nodes[0].children[0].text = '右侧目标';
    return tree;
  };
  const result = await device.scrollUntil('text=右侧目标', { direction: 'right', max: 3, distancePct: 30 });
  assert.equal(result.found, true);
  assert.equal(result.error, null);
  assert.ok(result.scrolls >= 1);
  const sent = calls.filter(([name]) => name === 'scrollAt').map(([, , , d]) => d);
  assert.ok(sent.length >= 1, '必须至少派发一轮横向滚动');
  assert.ok(sent.every((d) => d.deltaX > 0 && d.deltaY === 0), `scrollUntil 横向必须派发 deltaX，实际 ${JSON.stringify(sent)}`);
  await device.close();
});

test('waitIdle 缺省参数必须使用默认超时而不是抛 RangeError', async () => {
  const { device } = await makeDevice();
  const result = await device.waitIdle();
  assert.deepEqual(result, { stable: true, dumps: 2 });
  await device.close();
});

test('waitIdle 必须等待资源加载静默，树未变但图片未完成时不能假稳定', async () => {
  const { device, state } = await makeDevice({}, { async evalRender(expression) {
    if (expression.includes('performance.getEntriesByType')) {
      state.resourceReads = (state.resourceReads ?? 0) + 1;
      return { count: 1, idleMs: 1000, imgPending: state.resourceReads < 4 ? 1 : 0 };
    }
    return TREE;
  } });
  const result = await device.waitIdle({ quiet: 2, intervalMs: 1, timeoutMs: 2000 });
  assert.deepEqual(result, { stable: true, dumps: 5 });
  await device.close();
});

test('waitIdle 在资源时间线增加时重新计算稳定次数', async () => {
  const { device, state } = await makeDevice({}, { async evalRender(expression) {
    if (expression.includes('performance.getEntriesByType')) {
      state.resourceReads = (state.resourceReads ?? 0) + 1;
      return { count: state.resourceReads < 3 ? state.resourceReads : 3, idleMs: 1000, imgPending: 0 };
    }
    return TREE;
  } });
  const result = await device.waitIdle({ quiet: 2, intervalMs: 1, timeoutMs: 2000 });
  assert.equal(result.stable, true);
  assert.equal(result.dumps, 5);
  await device.close();
});

test('waitIdle 资源时间线静止但 responseEnd 很新时必须继续等', async () => {
  const { device, state } = await makeDevice({}, { async evalRender(expression) {
    if (expression.includes('performance.getEntriesByType')) {
      state.resourceReads = (state.resourceReads ?? 0) + 1;
      return { count: 1, idleMs: state.resourceReads < 3 ? 0 : 1000, imgPending: 0 };
    }
    return TREE;
  } });
  const result = await device.waitIdle({ quiet: 2, intervalMs: 1, timeoutMs: 2000 });
  assert.equal(result.stable, true);
  assert.equal(result.dumps, 4, '资源第三轮才静默，之后还需连续两次静默读数');
  await device.close();
});

test('等待与状态读取来自页面栈；assertNoCrash 校验预期页面路径', async () => {
  const { device, state } = await makeDevice({}, { async evalRender(expression) {
    if (expression.includes('performance.getEntriesByType')) return { count: 1, idleMs: 1000, imgPending: 0 };
    return TREE;
  } });
  assert.deepEqual(await device.foreground(), { package: 'miniprogram', activity: 'pages/home/home', resumedActivity: 'miniprogram/pages/home/home' });
  assert.equal(await device.processAlive(), true);
  assert.deepEqual(await device.screenSize(), { w: 390, h: 844 });
  assert.deepEqual(await device.waitForElement('text=欢迎', { timeoutMs: 100, intervalMs: 0 }), { appeared: true, dumps: 1, matched: '欢迎', inWebView: false });
  assert.deepEqual(await device.waitForAnyElement(['text=无', 'text=欢迎'], { timeoutMs: 100, intervalMs: 0 }), { appeared: true, dumps: 1, matched: 'text=欢迎 → 欢迎', inWebView: false });
  assert.equal((await device.waitForElement('', { timeoutMs: 10 })).error, 'selector 为空');
  assert.deepEqual(await device.waitIdle({ quiet: 2, intervalMs: 0, timeoutMs: 100 }), { stable: true, dumps: 2 });
  assert.deepEqual(await device.assertNoCrash('pages/home/home'), { ok: true, alive: true, foreground: 'miniprogram', activity: 'pages/home/home', error: null });
  assert.equal((await device.assertNoCrash('pages/other/index')).ok, false);
  state.path = null;
  assert.equal(await device.processAlive(), false);
  assert.equal((await device.assertNoCrash()).alive, false);
  await device.close();
});

test('launch 是受限页面路径：tab 带 query/同 tab 重置走 reLaunch，普通 tab 走 switchTab', async () => {
  const { device, state, calls } = await makeDevice();
  assert.deepEqual(await device.launch('/pages/usercenter/index?from=test'), { ok: true, error: null });
  assert.deepEqual(await device.launch('pages/other/index'), { ok: true, error: null });
  assert.deepEqual(calls.filter(([name]) => name === 'switchTab' || name === 'reLaunch'), [
    ['reLaunch', '/pages/usercenter/index?from=test'], ['reLaunch', '/pages/other/index'],
  ]);
  // 普通 tab 切页仍走 switchTab 快路径；当前已在该 tab 时再用 launch 必须重建页面。
  state.path = 'pages/home/home';
  assert.deepEqual(await device.launch('/pages/usercenter/index'), { ok: true, error: null });
  state.path = 'pages/usercenter/index';
  assert.deepEqual(await device.launch('/pages/usercenter/index'), { ok: true, error: null });
  assert.deepEqual(calls.filter(([name]) => name === 'switchTab' || name === 'reLaunch').slice(-2), [
    ['switchTab', '/pages/usercenter/index'], ['reLaunch', '/pages/usercenter/index'],
  ]);
  for (const path of ['', 'home', 'pages/a', '/pages//index', '/pages/a/..', '/pages/a/index.html', '/pages/a/index;rm', '/pages/a/index?bad space=1']) {
    const result = await device.launch(path);
    assert.equal(result.ok, false, `应拒绝 ${path}`);
    assert.match(result.error, /页面路径/);
  }
  state.navOk = false;
  assert.deepEqual(await device.launch('pages/other/index'), { ok: false, error: '页面不存在' });
  await device.close();
});

test('key 仅支持 back/enter，明确拒绝 home/recent', async () => {
  const { device } = await makeDevice();
  assert.deepEqual(await device.key('back'), { ok: true, error: null });
  assert.deepEqual(await device.key('enter'), { ok: true, error: null });
  for (const name of ['home', 'recent', 'unknown']) {
    const result = await device.key(name);
    assert.equal(result.ok, false);
    assert.match(result.error, /不支持/);
  }
  await device.close();
});

test('不支持的进程语义结构化失败，网络档位不伪造支持', async () => {
  const { device } = await makeDevice();
  for (const result of [await device.terminate('miniprogram'), await device.clearAppData('miniprogram')]) {
    assert.equal(result.ok, false);
    assert.equal(result.code, 'UNSUPPORTED');
    assert.match(result.error, /不支持/);
  }
  assert.deepEqual(await device.netSetProfile('4g'), { ok: false, profile: '4g', error: '微信小程序平台不支持网络档位切换', code: 'UNSUPPORTED' });
  assert.deepEqual(await device.netStatus(), { profile: 'unknown' });
  await device.close();
});

test('swipe 派发横向拖拽手势，区域名解析为视口横轴端点', async () => {
  const { device, calls } = await makeDevice();
  // regionPoint：left=20% 宽（x=78）、right=80% 宽（x=312），deltaX=+234，y=屏幕中点
  const result = await device.swipe('left', 'right');
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.equal(result.changed, false, '滑动前后树完全相同 → changed=false');
  const swipeCall = calls.find(([name]) => name === 'swipeXY');
  assert.ok(swipeCall, '必须调用 swipeXY');
  assert.equal(swipeCall[3], 234, 'deltaX 应为 right(80%) - left(20%) 的区域跨度');
  assert.equal(swipeCall[1], 78, '起点 x 应为视口宽 20%');
  assert.equal(swipeCall[2], 422, '起点 y 应为视口高一半');
  await device.close();
});

test('swipe 滑动后树 hash 相对滑动前变化 → changed=true', async () => {
  const harness = makeConnection();
  const harnessTree = (label) => ({
    nodes: [{ tag: 'view', id: 'root', bounds: { x: 0, y: 0, width: 390, height: 844 }, children: [
      { tag: 'text', id: 'label', text: label, bounds: { x: 10, y: 20, width: 100, height: 30 }, children: [] },
    ] }],
    viewport: { width: 390, height: 844 },
  });
  harness.connection.swipeXY = async (x, y, deltaX) => {
    harness.calls.push(['swipeXY', x, y, deltaX]);
    harness.state.swiped = true;
  };
  harness.connection.evalRender = async (expression) => {
    if (expression.includes('performance.getEntriesByType')) return { count: 1, idleMs: 1000, imgPending: 0 };
    if (expression.includes('querySelectorAll') && expression.includes('tab-bar')) return null;
    return harnessTree(harness.state.swiped ? '第二页' : '第一页');
  };
  const device = await createDevice({ connect: async () => harness.connection });
  const result = await device.swipe('left', 'right');
  assert.equal(result.ok, true);
  assert.equal(result.changed, true, '滑动后 fresh 树 hash 与滑动前基线不同 → changed=true');
  await device.close();
});

test('swipe 起终点横向重合报参数错误，不派发手势', async () => {
  const { device, calls } = await makeDevice();
  const result = await device.swipe('left', 'left');
  assert.equal(result.ok, false);
  assert.match(result.error, /deltaX=0/);
  assert.equal(calls.find(([name]) => name === 'swipeXY'), undefined);
  await device.close();
});

test('swipe 起终点纵向偏差明显时报错，不静默按水平拖动', async () => {
  const { device, calls } = await makeDevice();
  const result = await device.swipe([20, 100, 220, 140], [300, 300, 500, 340]);
  assert.equal(result.ok, false);
  assert.match(result.error, /纵向|仅支持横向/);
  assert.equal(calls.find(([name]) => name === 'swipeXY'), undefined);
  await device.close();
});

test('swipe 前置读取失败返回结构化失败而非 reject', async () => {
  const { device } = await makeDevice({}, {
    async systemInfo() { throw new Error('视口探测失败'); },
  });
  const result = await device.swipe('left', 'right');
  assert.equal(result.ok, false);
  assert.match(result.error, /视口探测失败/);
  await device.close();
});

test('swipe 手势层返回失败时门面必须如实返回失败', async () => {
  const { device } = await makeDevice({}, {
    async swipeXY() { return { ok: false, error: '渲染层合成 touch 拖拽失败: 模拟失败' }; },
  });
  const result = await device.swipe('left', 'right');
  assert.equal(result.ok, false);
  assert.match(result.error, /模拟失败/);
  await device.close();
});

test('swipe 等待异步渲染变化，迟到的树更新仍判定 changed=true', async () => {
  const harness = makeConnection();
  const treeWith = (label) => ({
    nodes: [{ tag: 'view', id: 'root', bounds: { x: 0, y: 0, width: 390, height: 844 }, children: [
      { tag: 'text', id: 'label', text: label, bounds: { x: 10, y: 20, width: 100, height: 30 }, children: [] },
    ] }],
    viewport: { width: 390, height: 844 },
  });
  harness.state.swiped = false;
  harness.connection.swipeXY = async (x, y, deltaX) => {
    harness.calls.push(['swipeXY', x, y, deltaX]);
    setTimeout(() => { harness.state.swiped = true; }, 80);
  };
  harness.connection.evalRender = async (expression) => {
    if (expression.includes('performance.getEntriesByType')) return { count: 1, idleMs: 1000, imgPending: 0 };
    if (expression.includes('querySelectorAll') && expression.includes('tab-bar')) return null;
    return treeWith(harness.state.swiped ? '第二页' : '第一页');
  };
  const device = await createDevice({ connect: async () => harness.connection });
  const result = await device.swipe('left', 'right');
  assert.equal(result.ok, true);
  assert.equal(result.changed, true, '手势结束后异步渲染的树变化必须被 settle 轮询捕获');
  await device.close();
});

test('写动作后 lastTreeHash 基线失效，后续 scroll 不得把动作变化误算为滚动生效', async () => {
  const treeWith = (label) => ({
    nodes: [{ tag: 'view', id: 'root', bounds: { x: 0, y: 0, width: 390, height: 844 }, children: [
      { tag: 'text', id: 'label', text: label, bounds: { x: 10, y: 20, width: 100, height: 30 }, children: [] },
    ] }],
    viewport: { width: 390, height: 844 },
  });
  async function scenario(action) {
    const harness = makeConnection();
    const baseEvalRender = harness.connection.evalRender;
    harness.state.treeVersion = 0;
    harness.connection.evalRender = async (expression) => {
      if (expression.includes('__omnipilotInputValue')) return baseEvalRender(expression);
      if (expression.includes('performance.getEntriesByType')) return { count: 1, idleMs: 1000, imgPending: 0 };
      if (expression.includes('querySelectorAll') && expression.includes('tab-bar')) return null;
      return treeWith(`v${harness.state.treeVersion}`);
    };
    const device = await createDevice({ connect: async () => harness.connection });
    await device.dumpTree({ fresh: true });
    await action(harness, device);
    harness.state.scrollDelta = false;
    const result = await device.scroll('down', { max: 1 });
    await device.close();
    return result;
  }
  const longPress = await scenario(async (harness, device) => {
    harness.connection.longpressXY = async () => { harness.state.treeVersion += 1; };
    assert.equal((await device.longPress([20, 100, 220, 140], 50)).ok, true);
  });
  assert.equal(longPress.changed, false, 'longPress 后旧基线必须失效');
  const inputText = await scenario(async (harness, device) => {
    harness.connection.typeXY = async (x, y, value) => { harness.state.value = value; harness.state.treeVersion += 1; };
    assert.equal((await device.inputText([20, 100, 220, 140], '新文本')).ok, true);
  });
  assert.equal(inputText.changed, false, 'inputText 后旧基线必须失效');
  const enter = await scenario(async (harness, device) => {
    harness.connection.pressEnter = async () => { harness.state.treeVersion += 1; };
    assert.equal((await device.key('enter')).ok, true);
  });
  assert.equal(enter.changed, false, 'key(enter) 后旧基线必须失效');
  const swipeFailed = await scenario(async (harness, device) => {
    harness.connection.swipeXY = async () => {
      harness.state.treeVersion += 1;
      const error = new Error('动作提交状态不确定(swipe.touch)');
      error.code = 'ACTION_COMMIT_UNCERTAIN';
      throw error;
    };
    const failed = await device.swipe('left', 'right');
    assert.equal(failed.ok, false);
  });
  assert.equal(swipeFailed.changed, false, 'swipe 失败路径也必须清掉旧基线');
});

test('swipe 手势提交不确定时返回失败且不伪装成功', async () => {
  const { device } = await makeDevice({}, {
    async swipeXY() {
      const error = new Error('动作提交状态不确定(swipe.press)');
      error.code = 'ACTION_COMMIT_UNCERTAIN';
      throw error;
    },
  });
  const result = await device.swipe('right', 'left');
  assert.equal(result.ok, false);
  assert.match(result.error, /不确定/);
  await device.close();
});

test('waitIdle quiet=1 时无效快照不得假稳定，恢复有效后重新累计', async () => {
  const { device, state } = await makeDevice({}, { async evalRender(expression) {
    if (expression.includes('performance.getEntriesByType')) return { count: 1, idleMs: 1000, imgPending: 0 };
    state.treeReads = (state.treeReads ?? 0) + 1;
    // 前两轮返回缺 nodes 的无效快照（hash 为 undefined），第三轮起恢复有效树。
    return state.treeReads <= 2 ? { viewport: { width: 390, height: 844 } } : TREE;
  } });
  const result = await device.waitIdle({ quiet: 1, intervalMs: 1, timeoutMs: 500 });
  assert.equal(result.stable, true);
  assert.ok(result.dumps >= 3, `无效快照必须清零重计，至少第三轮才可能稳定，实际 dumps=${result.dumps}`);
  await device.close();
});

test('waitIdle 读取持续失败时 quiet=1 也不得 null/null 假稳定', async () => {
  const { device } = await makeDevice({}, { async evalRender() { throw new Error('渲染层暂不可读'); } });
  const result = await device.waitIdle({ quiet: 1, intervalMs: 1, timeoutMs: 60 });
  assert.deepEqual(result, { stable: false, dumps: result.dumps });
  assert.ok(result.dumps >= 1);
  await device.close();
});

test('markDirty 只置脏缓存，跨两次 scroll 调用保留树 hash 基线', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  await device.dumpTree();
  const baselineDumps = device.cacheStats().dumps;
  state.scrollDelta = false; // scrollTop 不动：变化检测只能靠树 hash 基线
  const first = await device.scroll('down', { max: 1 });
  assert.equal(first.changed, false);
  assert.equal(device.cacheStats().dumps, baselineDumps + 1, '有基线时滚动前不得重复取树');
  device.markDirty(); // 模拟动作后置脏：只 dirty TreeCache，不清滚动基线
  const second = await device.scroll('down', { max: 1 });
  assert.equal(second.changed, false);
  assert.equal(device.cacheStats().dumps, baselineDumps + 2, 'markDirty 后第二次 scroll 仍应复用 lastTreeHash 基线');
  device.invalidateCache(); // 明确 invalidate 才清基线
  const third = await device.scroll('down', { max: 1 });
  assert.equal(third.changed, false);
  assert.equal(device.cacheStats().dumps, baselineDumps + 4, 'invalidate 后无基线需滚前补一棵树');
  await device.close();
});

test('planScrollDelta 首轮请求目标距离，容差内停止', () => {
  assert.deepEqual(planScrollDelta({ deltaY: 300, startTop: 0, currentTop: 0, measuredRounds: 0 }), { action: 'dispatch', delta: 300 });
  assert.equal(planScrollDelta({ deltaY: 300, startTop: 0, currentTop: 280, measuredRounds: 1 }).action, 'stop');
  assert.equal(planScrollDelta({ deltaY: -300, startTop: 500, currentTop: 230, measuredRounds: 1 }).action, 'stop');
  assert.equal(planScrollDelta({ deltaY: 300, startTop: 0, currentTop: 300 + SCROLL_TARGET_TOLERANCE_PX, measuredRounds: 1 }).action, 'stop');
});

test('planScrollDelta 放大率>1 时不得 -gap 反向震荡', () => {
  // 目标 +300，实际倍率 2：首轮到 600。旧 -gap 策略会发 -300 → 回到 0，无限震荡。
  const overshoot = planScrollDelta({ deltaY: 300, startTop: 0, currentTop: 600, measuredRounds: 1 });
  assert.notEqual(overshoot.action === 'dispatch' && Math.sign(overshoot.delta), -1, '过冲后禁止反向补差');
  assert.equal(overshoot.action, 'stop');
});

test('planScrollDelta 欠调按实测位移保守有界同向补差', () => {
  // 目标 +300，倍率 0.3：首轮到 90，残差 210 → 请求 210/0.3=700，但必须被首轮距离约束（保守有界）。
  const under = planScrollDelta({ deltaY: 300, startTop: 0, currentTop: 90, measuredRounds: 1 });
  assert.equal(under.action, 'dispatch');
  assert.ok(under.delta > 0, '欠调必须同向');
  assert.ok(under.delta <= 300 * 2, `补差必须有界，实际 ${under.delta}`);
  assert.ok(under.delta >= 210, '按已测倍率估计应不小于残差本身');
});

test('planScrollDelta 回弹与无进展停止而非反复派发', () => {
  // 回弹：请求 +300 实际到了 -40（反向位移），不得再同向猛推或反向拉锯。
  const rebound = planScrollDelta({ deltaY: 300, startTop: 0, currentTop: -40, measuredRounds: 1 });
  assert.equal(rebound.action, 'stop');
  // 无进展：本轮读数与上轮相同且远离目标（边界卡死），停止。
  const stuck = planScrollDelta({ deltaY: 300, startTop: 0, currentTop: 100, previousRoundTop: 100, measuredRounds: 2 });
  assert.equal(stuck.action, 'stop');
});

test('scroll 集成：放大率>1 的页面不得反向震荡', async () => {
  const { device, state, calls } = await makeDevice({}, { async evalRender() { return TREE; } });
  state.scrollAtImpl = ({ deltaY }) => { state.scrollTop += deltaY * 2; };
  const result = await device.scroll('down', { max: 5, distancePct: 50 });
  assert.equal(result.error, null);
  const deltas = calls.filter(([name]) => name === 'scrollAt').map(([, , , d]) => d.deltaY);
  assert.ok(deltas.every((d) => d > 0), `所有派发必须同向，实际 ${JSON.stringify(deltas)}`);
  assert.ok(state.scrollTop >= 422 - SCROLL_TARGET_TOLERANCE_PX, '过冲即达标，不得拉回');
  await device.close();
});

test('scroll 测量持续失败不得把中间值当成功终态', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  // 首次基线读取成功后测量才开始失败：用计数器让首轮通过。
  let reads = 0;
  state.pageScrollTop = async () => { reads++; if (reads > 1) throw new Error('scrollTop 读取失败'); return state.scrollTop; };
  const result = await device.scroll('down', { max: 3 });
  assert.ok(result.error, '测量持续失败必须返回可诊断 error');
  assert.match(result.error, /scrollTop|测量|读取/);
  await device.close();
});

test('scroll 位移后读数永不收敛（settled=false）必须报错而非静默成功', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  let reads = 0;
  state.pageScrollTop = async () => { reads++; return reads === 1 ? 0 : reads * 7; }; // 每轮都不同：永远不稳定
  const result = await device.scroll('down', { max: 2 });
  assert.ok(result.error, '无收敛必须报可诊断错误');
  assert.match(result.error, /稳定|收敛|settled/);
  await device.close();
});

test('scroll 每轮核对页面路径，路由变化立即停止并报错', async () => {
  const { device, state, calls } = await makeDevice({}, { async evalRender() { return TREE; } });
  state.scrollAtImpl = ({ deltaY }) => {
    state.scrollTop += deltaY;
    state.path = 'pages/usercenter/index'; // 滚动副作用触发跳转
  };
  const result = await device.scroll('down', { max: 4 });
  assert.ok(result.error, '路由变化必须报错');
  assert.match(result.error, /路由|页面.*变化|pages\/usercenter/);
  assert.equal(calls.filter(([name]) => name === 'scrollAt').length, 1, '发现路由变化后不得继续派发');
  await device.close();
});

test('scroll 末轮 confirm 静默窗口内换页必须报路由变化，不得静默成功', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  // scrollTop 读取序列：基线 1 次 → settled 两读（2、3）→ confirm 两读（4、5）。
  // 第 4 读（confirm 首读）时模拟滚动副作用换页；此前 :354/:365 两处核对均已通过。
  let reads = 0;
  state.pageScrollTop = async () => {
    reads++;
    if (reads === 4) state.path = 'pages/usercenter/index';
    return state.scrollTop;
  };
  const result = await device.scroll('down', { max: 1 });
  assert.ok(result.error, 'confirm 窗口内换页必须报错而非 error=null');
  assert.match(result.error, /路由变化/);
  assert.equal(result.changed, true, '本轮确实发生位移，changed 必须如实');
  assert.equal(result.scrolls, 1);
  await device.close();
});

test('scrollUntil 途中路由变化不得沿用旧页命中或静默成功', async () => {
  const { device, state } = await makeDevice();
  let dumps = 0;
  state.evalRenderImpl = async () => {
    dumps++;
    if (dumps > 2) { state.path = 'pages/usercenter/index'; }
    return TREE;
  };
  const result = await device.scrollUntil('text=不存在目标', { max: 3 });
  assert.ok(result.error, '路由变化必须报错');
  assert.equal(result.found, false);
  await device.close();
});

test('close 幂等且释放三连接', async () => {
  const { device, state } = await makeDevice();
  await device.close();
  await device.close();
  assert.equal(state.disconnected, true);
});

// I-A 回归：locate VLM 兜底契约按裸 Buffer 消费 png（locate.js 直传 vlm，
// locate-factory 做 png.toString('base64')）。门面 screencap 返回 {buffer,size,source}，
// 注入 createLocator 时必须解包 .buffer（与 android 同构），否则模型收到 "[object Object]" 假图。
test('locate VLM 兜底收到的 png 必须是裸 Buffer 且字节等于截图 buffer', async () => {
  const { device } = await makeDevice({}, { async evalRender() { return TREE; } });
  let seenPng = null;
  const vlm = async ({ png }) => {
    seenPng = png;
    return { raw: [250, 300, 500, 600], family: 'glm' };
  };
  const result = await device.locate('不存在的控件', { vlm });
  assert.ok(Buffer.isBuffer(seenPng), `vlm 收到的 png 应为 Buffer，实际 ${typeof seenPng}`);
  const shot = await device.screencap();
  assert.deepEqual(seenPng, shot.buffer, 'png 字节必须等于 device.screencap().buffer');
  assert.equal(result.ok, true);
  assert.equal(result.strategy, 'vlm');
  await device.close();
});

test('tapEachRow 方法存在，缺参数返回结构化错误而不是 TypeError', async () => {
  const { device } = await makeDevice();
  assert.equal(typeof device.tapEachRow, 'function');
  const result = await device.tapEachRow({});
  assert.equal(result.rounds, 0);
  assert.match(result.error, /需要 rows 与 tap 参数/);
  await device.close();
});

test('waitIdle quiet=1 首帧资源未静默不得判稳定', async () => {
  const { device, state } = await makeDevice({}, { async evalRender(expression) {
    if (expression.includes('performance.getEntriesByType')) {
      state.resourceReads = (state.resourceReads ?? 0) + 1;
      return { count: 1, idleMs: 1000, imgPending: state.resourceReads < 3 ? 1 : 0 };
    }
    return TREE;
  } });
  const result = await device.waitIdle({ quiet: 1, intervalMs: 1, timeoutMs: 2000 });
  assert.equal(result.stable, true);
  assert.ok(result.dumps >= 3, '资源未静默时首帧不得直接 stable');
  await device.close();
});

test('waitIdle 资源读取失败不得当作空闲', async () => {
  const { device } = await makeDevice({}, { async evalRender(expression) {
    if (expression.includes('performance.getEntriesByType')) throw new Error('资源时间线不可用');
    return TREE;
  } });
  const result = await device.waitIdle({ quiet: 1, intervalMs: 1, timeoutMs: 80 });
  assert.equal(result.stable, false, '资源不可判读时不能宣称画面稳定');
  await device.close();
});

test('waitIdle 资源读取挂起时仍受 timeoutMs 预算约束', async () => {
  const { device } = await makeDevice({}, { async evalRender(expression) {
    if (expression.includes('performance.getEntriesByType')) return new Promise(() => {});
    return TREE;
  } });
  const startedAt = Date.now();
  const result = await device.waitIdle({ quiet: 1, intervalMs: 1, timeoutMs: 40 });
  assert.equal(result.stable, false);
  assert.ok(Date.now() - startedAt < 1000, '资源读取挂起不得把 waitIdle 拖过 timeoutMs');
  await device.close();
});

test('scroll 位置读取挂起时受单步超时约束并返回可诊断错误', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  let reads = 0;
  state.pageScrollTop = () => {
    reads++;
    return reads === 1 ? Promise.resolve(0) : new Promise(() => {});
  };
  const startedAt = Date.now();
  const result = await device.scroll('down', { max: 1 });
  assert.ok(result.error);
  assert.match(result.error, /scrollTop|超时|测量|读取/);
  assert.ok(Date.now() - startedAt < 4000, '位置读取挂起不得无限阻塞 scroll');
  await device.close();
});

test('滚动迟到位移 150ms 落地时不得提前判无变化', async () => {
  const { device, state } = await makeDevice({}, { async evalRender() { return TREE; } });
  state.scrollAtImpl = ({ deltaY }) => { setTimeout(() => { state.scrollTop += Math.round(deltaY * 0.3); }, 150); };
  const result = await device.scroll('down', { max: 1 });
  assert.equal(result.changed, true, '迟到位移必须计入本轮变化');
  assert.ok(state.scrollTop > 0);
  await device.close();
});

test('launch 接受分包多段页面路径', async () => {
  const { device, calls } = await makeDevice();
  assert.deepEqual(await device.launch('pages/goods/search/index'), { ok: true, error: null });
  assert.deepEqual(calls.find(([name]) => name === 'reLaunch'), ['reLaunch', '/pages/goods/search/index']);
  assert.deepEqual(await device.launch('packageA/foo/index'), { ok: true, error: null });
  assert.deepEqual(calls.filter(([name]) => name === 'reLaunch').at(-1), ['reLaunch', '/packageA/foo/index']);
  await device.close();
});

test('渲染层截图回退时按 dpr 缩回 CSS 视口空间', async () => {
  const dprPng = encodePng(780, 1688, Buffer.alloc(780 * 1688 * 4, 128));
  const { device } = await makeDevice({}, {
    async screenshotNative() { throw new Error('原生窗口不可用'); },
    async screenshot() { return dprPng; },
  });
  const shot = await device.screencap();
  assert.equal(shot.source, 'render');
  const decoded = decodePng(shot.buffer);
  assert.deepEqual([decoded.width, decoded.height], [390, 844], '回退截图必须与 CSS 视口同尺寸');
  await device.close();
});

test('并发写动作按设备级队列串行执行，不交错', async () => {
  const events = [];
  const { device } = await makeDevice({}, {
    async tapXY(x) {
      events.push(`start-${x}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push(`end-${x}`);
    },
  });
  await Promise.all([device.tap([1, 1]), device.tap([2, 2])]);
  assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2'], '两个 tap 不得交错 press/release');
  await device.close();
});

test('read data= 对敏感字段递归脱敏', async () => {
  const { device, state } = await makeDevice();
  state.data = { password: 'p', profile: { phone: '13800000000', nickname: 'n' }, token: 't' };
  const r = await device.readText('data=profile');
  assert.deepEqual(r.value, { phone: '[REDACTED]', nickname: 'n' });
  assert.equal(JSON.stringify(r).includes('13800000000'), false);
  await device.close();
});

test('read data= 深层对象不得原样泄露敏感字段，共享引用不误标为循环', async () => {
  const { device, state } = await makeDevice();
  state.data = {
    contact: { email: 'user@example.com', address: '某路 1 号', nickname: 'n' },
    level1: { level2: { level3: { level4: { level5: { level6: { level7: { level8: { token: 'deep-secret', safe: 'x' } } } } } } } },
  };
  const contact = await device.readText('data=contact');
  assert.deepEqual(contact.value, { email: '[REDACTED]', address: '[REDACTED]', nickname: 'n' });
  assert.equal(JSON.stringify(contact).includes('user@example.com'), false);

  const deep = await device.readText('data=level1');
  const serialized = JSON.stringify(deep);
  assert.equal(serialized.includes('deep-secret'), false, '超过深度上限的对象不得原样返回');
  assert.equal(serialized.includes('[Truncated]'), true, '超深部分应显式标记截断');

  const shared = { nickname: '共享节点' };
  state.data = { group: { left: shared, right: shared } };
  const d = await device.readText('data=group');
  assert.deepEqual(d.value, { left: { nickname: '共享节点' }, right: { nickname: '共享节点' } });
  await device.close();
});

test('渲染层高度为 0 时拒绝空树，不能缓存成稳定页', async () => {
  const { device } = await makeDevice({}, {
    async evalRender() { return { nodes: [], viewport: { width: 390, height: 0 } }; },
  });
  await assert.rejects(device.dumpTree({ fresh: true }), /视口无效/);
  assert.equal(device.cachePeek(), null, '无效视口不得写入缓存');
  await device.close();
});
