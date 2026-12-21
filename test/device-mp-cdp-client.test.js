import test from 'node:test';
import assert from 'node:assert/strict';
import { CdpClient, CdpTransportError, createCdpClient } from '../src/device/miniprogram/cdp/cdp-client.js';
import { selectTargets, renderPagePath, discoverTargets } from '../src/device/miniprogram/cdp/target-discovery.js';
import { createMapper, createCoordMapper } from '../src/device/miniprogram/cdp/coord-mapping.js';
import { pickTapPoint, pageDataExpr, invokeNavExpr, buildProbeExpression } from '../src/device/miniprogram/cdp/cdp-scripts.js';

class FakeWebSocket {
  static OPEN = 1;
  static instances = [];

  constructor() {
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    this.closeCalls = 0;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }

  emit(type, event = {}) {
    for (const handler of this.listeners.get(type) || []) handler(event);
  }

  open() {
    this.readyState = 1;
    this.emit('open');
  }

  send(payload) {
    this.sent.push(JSON.parse(payload));
  }

  close() {
    this.closeCalls += 1;
    this.readyState = 3;
  }
}

async function makeClient(options = {}) {
  FakeWebSocket.instances.length = 0;
  const client = new CdpClient({
    webSocketUrl: 'ws://localhost/devtools/page/test',
    commandTimeoutMs: 15,
    connectTimeoutMs: 15,
    webSocketFactory: FakeWebSocket,
    ...options,
  });
  const connecting = client.connect();
  const socket = FakeWebSocket.instances[0];
  socket.open();
  await connecting;
  return { client, socket };
}

test('命令超时标记 unknown 并废弃连接，后续命令不得复用', async () => {
  const { client, socket } = await makeClient({ commandTimeoutMs: 5 });
  await assert.rejects(client.send('Input.dispatchMouseEvent', { type: 'mousePressed' }), (error) => {
    assert.ok(error instanceof CdpTransportError);
    assert.equal(error.code, 'CDP_COMMAND_TIMEOUT');
    assert.equal(error.delivery, 'unknown');
    return true;
  });
  assert.equal(client.closed, true);
  assert.equal(socket.closeCalls, 1);
  await assert.rejects(client.send('Runtime.evaluate'), (error) => error.delivery === 'not_sent');
  assert.equal(socket.sent.length, 1);
});

test('WebSocket 非 OPEN 时拒绝发送，连接关闭时未发送命令为 not_sent', async () => {
  const { client, socket } = await makeClient();
  socket.readyState = 2;
  await assert.rejects(client.send('Runtime.evaluate'), (error) => (
    error.code === 'CDP_SOCKET_NOT_OPEN' && error.delivery === 'not_sent'
  ));
  assert.equal(socket.sent.length, 0);
});

test('协议错误标记 acknowledged 且连接保持可用', async () => {
  const { client, socket } = await makeClient();
  const pending = client.send('Runtime.evaluate');
  socket.emit('message', { data: JSON.stringify({ id: socket.sent[0].id, error: { code: -1, message: '失败' } }) });
  await assert.rejects(pending, (error) => (
    error.code === 'CDP_PROTOCOL_ERROR' && error.delivery === 'acknowledged'
  ));
  assert.equal(client.closed, false);
});

test('发送异常与连接关闭分别保护 not_sent 和 unknown 提交边界', async () => {
  const { client, socket } = await makeClient();
  socket.send = () => { throw new Error('写入失败'); };
  await assert.rejects(client.send('Input.insertText'), (error) => (
    error.code === 'CDP_SEND_FAILED' && error.delivery === 'not_sent'
  ));
  const healthy = await makeClient();
  const pending = healthy.client.send('Input.insertText');
  healthy.socket.emit('close');
  await assert.rejects(pending, (error) => (
    error.code === 'CDP_CONNECTION_CLOSED' && error.delivery === 'unknown'
  ));
});

test('普通 WebSocket 工厂函数也可注入，不要求构造器', async () => {
  const socket = new FakeWebSocket();
  const client = new CdpClient({
    webSocketUrl: 'ws://localhost/devtools/page/factory',
    webSocketFactory: () => socket,
  });
  const connecting = client.connect();
  socket.open();
  assert.equal(await connecting, client);
  client.close();
});

test('WebSocket 构造失败保留原错误，包装只留一层 cause', async () => {
  const original = new Error('URL 非法');
  const cause = new Error('底层解析失败');
  original.cause = cause;
  const client = new CdpClient({
    webSocketUrl: 'ws://localhost/devtools/page/bad',
    webSocketFactory: class {
      constructor() { throw original; }
    },
  });
  await assert.rejects(client.connect(), (error) => {
    assert.equal(error.code, 'CDP_CONNECT_FAILED');
    assert.equal(error.cause, original);
    assert.equal(original.cause, cause);
    assert.notEqual(error.cause, error);
    return true;
  });
});

test('构造与降级调用抛同一 Error 时 cause 链不得自引用，真实原因保留', async () => {
  // 工厂两次调用（new 与普通调用）抛出同一个 Error 对象：Object.assign(factoryError,{cause:constructError})
  // 会令 error.cause === error 形成环，诊断序列化/遍历 cause 链时死循环或栈溢出。
  const shared = new TypeError("Class constructor BrokenFactory cannot be invoked without 'new'");
  const client = new CdpClient({
    webSocketUrl: 'ws://localhost/devtools/page/shared-error',
    webSocketFactory: function BrokenFactory() { throw shared; },
  });
  await assert.rejects(client.connect(), (error) => {
    assert.equal(error.code, 'CDP_CONNECT_FAILED');
    assert.equal(error.delivery, 'not_sent');
    // 沿整条 cause 链行走：不得出现任何环（含间接环），且真实原因仍在链上。
    const seen = new Set();
    let node = error;
    let sawShared = false;
    while (node != null) {
      assert.ok(!seen.has(node), 'cause 链存在环');
      seen.add(node);
      if (node === shared) sawShared = true;
      node = node.cause;
    }
    assert.ok(sawShared, '真实构造失败原因必须保留在 cause 链上');
    return true;
  });
});

test('连接握手超时关闭 Socket 并返回 not_sent 错误', async () => {
  FakeWebSocket.instances.length = 0;
  const client = new CdpClient({
    webSocketUrl: 'ws://localhost/devtools/page/timeout',
    connectTimeoutMs: 5,
    webSocketFactory: FakeWebSocket,
  });
  await assert.rejects(client.connect(), (error) => (
    error.code === 'CDP_CONNECT_TIMEOUT' && error.delivery === 'not_sent'
  ));
  assert.equal(FakeWebSocket.instances[0].closeCalls, 1);
});

test('createCdpClient 使用 target 对应的 WebSocket 地址', async () => {
  FakeWebSocket.instances.length = 0;
  const pending = createCdpClient({
    host: 'localhost', port: 9333, targetId: 'render-1', webSocketFactory: FakeWebSocket,
  });
  FakeWebSocket.instances[0].open();
  const client = await pending;
  assert.equal(client.webSocketUrl, 'ws://localhost:9333/devtools/page/render-1');
  client.close();
});

test('target 发现兼容原生 Electron 与 Linux NW.js 三形态', () => {
  const selected = selectTargets([
    { id: 'nw-ide', type: 'page', title: '开发者工具', url: 'chrome-extension://id/html/index.html?projectpath=%2Fdemo&devtype=miniprogram' },
    { id: 'nw-render', type: 'webview', parentId: 'nw-ide', title: 'wechat-devtools', url: 'http://localhost/__pageframe__/pages/home/home' },
    { id: 'nw-logic', type: 'webview', parentId: 'nw-ide', title: 'wechat-devtools', url: 'http://localhost/appservice' },
    { id: 'native-ide', type: 'page', title: '项目', url: 'file:///electron-project.html' },
    { id: 'native-render', type: 'webview', parentId: 'native-ide', title: 'Webview: pages/detail/detail', url: 'file:///devtools/pageframe' },
  ], { projectPath: '/demo' });
  assert.equal(selected.ideWindow.id, 'nw-ide');
  assert.equal(selected.renderWebview.id, 'nw-render');
  assert.equal(selected.logicLayer.id, 'nw-logic');
  assert.equal(renderPagePath({ type: 'webview', title: 'wechat-devtools', url: '__pageframe__/instanceframe.html?pageName=pages%2Fdetail%2Fdetail' }), 'pages/detail/detail');
  assert.equal(renderPagePath({ type: 'webview', title: 'wechat-devtools', url: '__pageframe__/instanceframe.html' }), null);
});

test('新版 Electron 项目窗口全部识别，URL 查询正确解码并按 parentId 选择三 target', () => {
  for (const file of ['electron-project.html', 'electron-project-lite.html', 'electron-project-autotest.html', 'electron-project-eval.html', 'electron-project-hybird.html']) {
    const list = [
      { id: `${file}-other`, type: 'page', url: `file:///${file}?projectPath=%2Fother` },
      { id: `${file}-ide`, type: 'page', url: `file:///${file}?projectPath=${encodeURIComponent('/项目/测试')}` },
      { id: `${file}-render`, type: 'webview', parentId: `${file}-ide`, title: 'Webview: pages/home/home' },
      { id: `${file}-logic`, type: 'webview', parentId: `${file}-ide`, title: '小程序逻辑层' },
    ];
    const selected = selectTargets(list, { projectPath: '/项目/测试' });
    assert.equal(selected.ideWindow.id, `${file}-ide`, file);
    assert.equal(selected.renderWebview.id, `${file}-render`, file);
    assert.equal(selected.logicLayer.id, `${file}-logic`, file);
  }
  const nw = selectTargets([
    { id: 'nw-ide', type: 'page', url: `chrome-extension://id/html/index.html?projectpath=${encodeURIComponent('/项目/测试')}&devtype=miniprogram` },
    { id: 'nw-render', type: 'webview', parentId: 'nw-ide', url: '__pageframe__/pages/home/home' },
    { id: 'nw-logic', type: 'webview', parentId: 'nw-ide', title: '小程序逻辑层' },
  ], { projectPath: '/项目/测试' });
  assert.equal(nw.ideWindow.id, 'nw-ide');
});

test('多项目无 projectPath 必须报歧义，显式选择绝不混入其它项目 target', async () => {
  const list = [
    { id: 'ide-a', type: 'page', url: 'file:///electron-project-lite.html?projectPath=%2Fapps%2Fa' },
    { id: 'render-a', type: 'webview', parentId: 'ide-a', title: 'Webview: pages/home/home' },
    { id: 'logic-a', type: 'webview', parentId: 'ide-a', title: '小程序逻辑层' },
    { id: 'ide-b', type: 'page', url: 'file:///electron-project-autotest.html?projectPath=%2Fapps%2Fb' },
    { id: 'render-b', type: 'webview', parentId: 'ide-b', title: 'Webview: pages/home/home' },
    { id: 'logic-b', type: 'webview', parentId: 'ide-b', title: '小程序逻辑层' },
  ];
  assert.throws(() => selectTargets(list), /多个项目|歧义/);
  assert.throws(() => selectTargets(list, { projectPath: '/apps/missing' }), /项目.*(?:找不到|未找到)|未找到.*项目/);
  const selected = selectTargets(list, { projectPath: '/apps/b' });
  assert.deepEqual([selected.ideWindow.id, selected.renderWebview.id, selected.logicLayer.id], ['ide-b', 'render-b', 'logic-b']);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, async json() { return list; } });
  try {
    await assert.rejects(discoverTargets({ host: 'localhost', port: 9333, timeoutMs: 5, intervalMs: 0 }), /多个项目|歧义/);
    const found = await discoverTargets({ host: 'localhost', port: 9333, projectPath: '/apps/a', timeoutMs: 5, intervalMs: 0 });
    assert.deepEqual([found.ide.id, found.render.id, found.logic.id], ['ide-a', 'render-a', 'logic-a']);
  } finally { globalThis.fetch = originalFetch; }
});

test('旧单项目无 parentId 仍可回退，但同项目 render/logic 多候选必须报歧义', () => {
  const single = selectTargets([
    { id: 'ide', type: 'page', url: 'file:///electron-project.html' },
    { id: 'render', type: 'webview', title: 'Webview: pages/home/home' },
    { id: 'logic', type: 'webview', title: '小程序逻辑层' },
  ]);
  assert.equal(single.renderWebview.id, 'render');
  const list = [
    { id: 'ide', type: 'page', url: 'file:///electron-project.html?projectPath=%2Fdemo' },
    { id: 'render-1', type: 'webview', parentId: 'ide', title: 'Webview: pages/home/home' },
    { id: 'render-2', type: 'webview', parentId: 'ide', title: 'Webview: pages/detail/detail' },
    { id: 'logic-1', type: 'webview', parentId: 'ide', title: '小程序逻辑层' },
    { id: 'logic-2', type: 'webview', parentId: 'ide', title: '小程序逻辑层', url: 'appservice-2' },
  ];
  assert.throws(() => selectTargets(list), /渲染层.*歧义|逻辑层.*歧义/);
});

test('target 发现支持只读注入并等待三 target 齐全', async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      async json() {
        return [
          { id: 'ide', type: 'page', url: 'electron-project.html' },
          { id: 'render', type: 'webview', title: 'Webview: pages/home/home', url: '__pageframe__/pages/home/home' },
          { id: 'logic', type: 'webview', title: '小程序逻辑层', url: 'appservice' },
        ];
      },
    };
  };
  try {
    const targets = await discoverTargets({ host: 'localhost', port: 9333, timeoutMs: 20, intervalMs: 1 });
    assert.equal(targets.ide.id, 'ide');
    assert.equal(targets.render.id, 'render');
    assert.equal(targets.logic.id, 'logic');
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('坐标映射按实时 bbox 和视口缩放并 clamp 到模拟器内', () => {
  const mapper = createMapper({ bbox: { x: 100, y: 50, w: 200, h: 300 }, viewport: { width: 400, height: 600 } });
  assert.deepEqual(mapper.toIde(200, 300), { x: 200, y: 200 });
  assert.deepEqual(mapper.toIde(-10, 900), { x: 100, y: 350 });
  assert.equal(mapper.scaleX, 0.5);
  const edgeMapper = createMapper({ bbox: { x: 0, y: 0, w: 9, h: 12 }, viewport: { width: 3, height: 4 } });
  assert.deepEqual(edgeMapper.toIde(999, 999), { x: 6, y: 9 }, 'clamp 上界应为 vw-1 / vh-1，不得落出 bbox 外');
});

test('每次坐标转换都重探 routeHint、视口与 bbox，不沿用旧几何', async () => {
  const hints = [];
  const viewports = [{ width: 200, height: 300 }, { width: 200, height: 300 }, { width: 200, height: 600 }];
  let viewportIndex = 0;
  const probes = [
    { bbox: { x: 10, y: 20, w: 200, h: 300 }, dpr: 1, matchedHint: true },
    { bbox: { x: 30, y: 40, w: 400, h: 600 }, dpr: 2, matchedHint: true },
  ];
  let probeIndex = 0;
  const ideClient = {
    async evaluate(expression) {
      assert.ok(expression.includes('pages/current/index'));
      return JSON.stringify(probes[Math.min(probeIndex++, probes.length - 1)]);
    },
  };
  const mapper = await createCoordMapper({
    ideClient,
    viewport: { width: 200, height: 300 },
    getRouteHint: async () => {
      hints.push('pages/current/index');
      return 'pages/current/index';
    },
    getViewport: async () => viewports[Math.min(viewportIndex++, viewports.length - 1)],
  });
  assert.equal(probeIndex, 1);
  assert.deepEqual(await mapper.toIdeCoord(100, 150), { ideX: 230, ideY: 340 });
  assert.equal(probeIndex, 2);
  const geometry = await mapper.geometry();
  assert.equal(geometry.dpr, 2);
  assert.deepEqual(hints, ['pages/current/index', 'pages/current/index', 'pages/current/index']);
});

test('snap 选择阈值内最大祖先中心，必要时才用半径内邻域', () => {
  const viewport = { width: 430, height: 834 };
  const picked = pickTapPoint({ x: 385, y: 787 }, { chain: [
    { x: 354, y: 775, w: 44, h: 15 },
    { x: 323, y: 746, w: 108, h: 45 },
    { x: 0, y: 746, w: 430, h: 45 },
  ] }, viewport);
  assert.deepEqual(picked, { x: 377, y: 769, snapped: true });
  const neighbor = pickTapPoint({ x: 391, y: 792 }, {
    chain: [{ x: 0, y: 737, w: 430, h: 97 }],
    neighbors: [{ cx: 376, cy: 769, dist: 26 }, { cx: 269, cy: 769, dist: 122 }],
  }, viewport);
  assert.deepEqual(neighbor, { x: 376, y: 769, snapped: true, viaNeighbor: true });
});

test('状态表达式安全序列化字段与导航参数', () => {
  const data = pageDataExpr('filter.type');
  assert.ok(data.includes('["filter","type"]'));
  const nav = invokeNavExpr('reLaunch', '/pages/home/home?from="test"');
  assert.ok(nav.includes('wx.reLaunch'));
  assert.ok(nav.includes('url: "/pages/home/home?from=\\"test\\""'));
});

function probeInFakeIde(webviews, routeHint) {
  const document = { querySelectorAll: (selector) => (selector === 'webview' ? webviews : []) };
  const window = { devicePixelRatio: 1, innerWidth: 900, innerHeight: 700 };
  const expression = buildProbeExpression(routeHint);
  return JSON.parse(new Function('document', 'window', `return ${expression}`)(document, window));
}

function webview(src, rect = { x: 0, y: 0, width: 390, height: 800 }) {
  return { getAttribute: (name) => (name === 'src' ? src : null), getBoundingClientRect: () => rect };
}

test('bbox 探测按解析后的页面路径精确匹配，兼容 instanceframe 且不误命中前缀页', () => {
  const instance = probeInFakeIde([
    webview('https://ide.invalid/__pageframe__/pages/home/home'),
    webview('http://127.0.0.1:31451/__pageframe__/instanceframe.html?pageName=pages%2Fdetail%2Findex', { x: 10, y: 20, width: 390, height: 932 }),
  ], 'pages/detail/index');
  assert.deepEqual(instance.bbox, { x: 10, y: 20, w: 390, h: 932 }, 'Linux 版 navigateTo 页必须能定位 bbox');
  assert.equal(instance.matchedHint, true);

  const prefix = probeInFakeIde([
    webview('https://ide.invalid/__pageframe__/pages/foo-bar/index', { x: 1, y: 1, width: 500, height: 900 }),
    webview('https://ide.invalid/__pageframe__/pages/foo', { x: 2, y: 2, width: 300, height: 600 }),
  ], 'pages/foo');
  assert.deepEqual(prefix.bbox, { x: 2, y: 2, w: 300, h: 600 }, 'pages/foo 不得命中 pages/foo-bar/index');
  assert.equal(prefix.matchedHint, true);
});

test('动作期视口探测失败必须报错，不得沿用连接期旧视口', async () => {
  let viewportCalls = 0;
  const ideClient = {
    async evaluate() {
      return JSON.stringify({ bbox: { x: 0, y: 0, w: 390, h: 932 }, dpr: 1, matchedHint: true });
    },
  };
  const mapper = await createCoordMapper({
    ideClient,
    viewport: { width: 390, height: 834 },
    getRouteHint: async () => 'pages/detail/index',
    getViewport: async () => {
      viewportCalls += 1;
      if (viewportCalls > 2) throw new Error('render target 不可用');
      return { width: 390, height: 932 };
    },
  });
  assert.deepEqual(await mapper.toIdeCoord(195, 466), { ideX: 195, ideY: 466 });
  await assert.rejects(() => mapper.toIdeCoord(195, 466), /视口|旧页几何/, '动作期不得静默回退旧视口');
});

test('同项目多 pageframe 的初始发现允许先建连，随后按路由校正', async () => {
  const list = [
    { id: 'ide-1', type: 'page', url: 'file:///electron-project.html' },
    { id: 'render-1', type: 'webview', parentId: 'ide-1', title: 'Webview: pages/home/home' },
    { id: 'render-2', type: 'webview', parentId: 'ide-1', title: 'Webview: pages/detail/detail' },
    { id: 'logic-1', type: 'webview', parentId: 'ide-1', title: '小程序逻辑层' },
  ];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, async json() { return list; } });
  try {
    await assert.rejects(
      () => discoverTargets({ host: 'localhost', port: 9333, timeoutMs: 50, intervalMs: 1 }),
      /歧义/,
      '默认语义仍是严格唯一',
    );
    assert.throws(() => selectTargets(list), /歧义/);
    const relaxed = await discoverTargets({ host: 'localhost', port: 9333, timeoutMs: 50, intervalMs: 1, allowRenderAmbiguity: true });
    assert.equal(relaxed.render.id, 'render-2', '初始化允许先取一个候选');
    assert.equal(relaxed.logic.id, 'logic-1');
  } finally { globalThis.fetch = originalFetch; }
});
