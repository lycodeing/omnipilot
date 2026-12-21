import test from 'node:test';
import assert from 'node:assert/strict';
import { connectCdpMp } from '../src/device/miniprogram/cdp/cdp-mp.js';
import { buildProbeExpression, scrollablePointExpr } from '../src/device/miniprogram/cdp/cdp-scripts.js';
import { encodePng, decodePng } from '../src/image/png.js';

function transportError(code, delivery, method = 'Input.dispatchMouseEvent') {
  const error = new Error(`${code}:${delivery}`);
  error.code = code;
  error.delivery = delivery;
  error.method = method;
  return error;
}

function valueResult(value) {
  return { result: { value } };
}

function createHarness({ pressDelivery = null, releaseDelivery = null, failIdeReads = false } = {}) {
  const created = [];
  const ideEvents = [];
  const pendingIdeReads = [];
  let ideReadBarrier = null;
  let initialIdeReadPending = true;
  const state = { route: 'pages/home/index', options: { from: 'test' }, stackLength: 1 };
  const nativePng = encodePng(8, 8, Buffer.from(Array.from({ length: 64 }, (_, index) => [index, 2, 3, 255]).flat()));
  let rawRoute = state.route;
  let pressFailureRemaining = pressDelivery ? 1 : 0;
  let releaseFailureRemaining = releaseDelivery ? 1 : 0;
  let logicFails = false;
  let ideGeneration = 0;

  const discoverTargets = async () => ({
    ide: { id: 'ide-1' }, render: { id: 'render-1' }, logic: { id: 'logic-1' },
  });
  const fetchTargets = async () => [
    { id: 'ide-1', type: 'page', url: 'file:///electron-project.html' },
    { id: 'render-1', type: 'webview', title: 'Webview: pages/home/index', url: 'https://example.invalid/__pageframe__/pages/home/index' },
    { id: 'render-2', type: 'webview', title: 'Webview: pages/detail/index', url: 'https://example.invalid/__pageframe__/pages/detail/index' },
    { id: 'logic-1', type: 'webview', title: '小程序逻辑层', url: 'https://example.invalid/appservice' },
  ];

  const createCdpClient = async ({ targetId }) => {
    const record = { targetId, closed: false, calls: [], client: null };
    created.push(record);
    if (targetId === 'ide-1') ideGeneration += 1;
    const generation = ideGeneration;
    const client = {
      closed: false,
      on() {},
      async send(method, params = {}) {
        record.calls.push({ method, params });
        if (targetId.startsWith('ide')) {
          if (method === 'Runtime.evaluate') {
            if (failIdeReads && generation === 1 && params.expression.includes('querySelectorAll')) {
              if (initialIdeReadPending) {
                initialIdeReadPending = false;
                return valueResult({ bbox: { x: 1, y: 1, w: 2, h: 2 }, dpr: 2, matchedHint: true });
              }
              await new Promise((resolve) => {
                pendingIdeReads.push(resolve);
                if (pendingIdeReads.length >= 2) ideReadBarrier?.resolve();
              });
              throw transportError('CDP_CONNECTION_CLOSED', 'not_sent', method);
            }
            return valueResult({ bbox: { x: 1, y: 1, w: 2, h: 2 }, dpr: 2, matchedHint: true });
          }
          if (method === 'Page.captureScreenshot') return { data: nativePng.toString('base64') };
          if (method === 'Input.dispatchMouseEvent') {
            ideEvents.push({ generation, ...params });
            if (params.type === 'mousePressed' && pressFailureRemaining > 0) {
              pressFailureRemaining -= 1;
              throw transportError('CDP_COMMAND_TIMEOUT', pressDelivery, method);
            }
            if (params.type === 'mouseReleased' && releaseFailureRemaining > 0) {
              releaseFailureRemaining -= 1;
              throw transportError('CDP_COMMAND_TIMEOUT', releaseDelivery, method);
            }
          }
          return {};
        }
        if (targetId === 'logic-1' && method === 'Runtime.evaluate') {
          if (logicFails) throw transportError('CDP_CONNECTION_CLOSED', 'not_sent', method);
          if (params.expression.includes('__wxConfig')) return valueResult({ list: [{ text: '首页', pagePath: state.route }] });
          if (/wx\.(reLaunch|switchTab|navigateTo|navigateBack)/.test(params.expression)) return valueResult({ ok: true });
          if (params.expression.includes('p.data')) {
            return valueResult(params.expression.includes('["filter","type"]') ? 'all' : { filter: { type: 'all' } });
          }
          if (params.expression.includes('getCurrentPages')) return valueResult({ route: rawRoute, options: state.options, stackLength: state.stackLength });
          if (params.expression === 'getCurrentPages()') return valueResult({ route: rawRoute, options: state.options, stackLength: state.stackLength });
          return valueResult(undefined);
        }
        if (targetId.startsWith('render') && method === 'Runtime.evaluate') {
          if (params.expression.includes('scrollTop')) return valueResult(42);
          if (params.expression.includes('scrollLeft')) return valueResult(24);
          if (params.expression.includes('elementFromPoint')) return valueResult({ chain: [], neighbors: [] });
          if (params.expression.includes('scrollHeight')) {
            return valueResult({ innerWidth: 2, innerHeight: 3, clientHeight: 3, scrollHeight: 20 });
          }
          return valueResult({ targetId, ok: true });
        }
        if (targetId.startsWith('render') && method === 'Page.captureScreenshot') {
          return { data: nativePng.toString('base64') };
        }
        return {};
      },
      close() {
        record.closed = true;
        this.closed = true;
      },
    };
    record.client = client;
    return client;
  };

  return {
    created, ideEvents, state, nativePng, pendingIdeReads,
    failLogic(value = true) { logicFails = value; },
    barrierIdeReads() {
      let ready;
      ideReadBarrier = new Promise((resolve) => { ready = resolve; });
      ideReadBarrier.resolve = ready;
      return ideReadBarrier;
    },
    setRoute(value) { rawRoute = value; },
    setStackLength(value) { state.stackLength = value; },
    created,
    options: {
      host: 'localhost', port: 9333, viewport: { width: 2, height: 3 }, clickSettleMs: 0,
      discoverTargets, fetchTargets, createCdpClient,
    },
  };
}

function multiProjectTargets() {
  return [
    { id: 'ide-a', type: 'page', url: 'file:///electron-project-lite.html?projectPath=%2Fapps%2Fa' },
    { id: 'render-a', type: 'webview', parentId: 'ide-a', title: 'Webview: pages/home/index', url: '__pageframe__/pages/home/index' },
    { id: 'logic-a', type: 'webview', parentId: 'ide-a', title: '小程序逻辑层', url: 'appservice-a' },
    { id: 'ide-b', type: 'page', url: 'file:///electron-project-autotest.html?projectPath=%2Fapps%2Fb' },
    { id: 'render-b', type: 'webview', parentId: 'ide-b', title: 'Webview: pages/home/index', url: '__pageframe__/pages/home/index' },
    { id: 'logic-b', type: 'webview', parentId: 'ide-b', title: '小程序逻辑层', url: 'appservice-b' },
  ];
}

test('多项目首次发现、IDE 重连与 ensureRenderTarget 始终携带同一 projectPath', async () => {
  const harness = createHarness();
  const list = multiProjectTargets();
  const selectedIds = [];
  const originalFetch = harness.options.fetchTargets;
  harness.options.fetchTargets = async (options) => {
    assert.equal(options.projectPath, '/apps/b', '所有重连必须共用项目选择上下文');
    selectedIds.push(options.projectPath);
    return list;
  };
  harness.options.discoverTargets = async (options) => {
    assert.equal(options.projectPath, '/apps/b');
    selectedIds.push(options.projectPath);
    return { ide: { id: 'ide-b' }, render: { id: 'render-b' }, logic: { id: 'logic-b' } };
  };
  const originalCreate = harness.options.createCdpClient;
  harness.options.createCdpClient = (options) => originalCreate({ ...options, targetId: options.targetId.replace(/-[ab]$/, '-1') });
  harness.options.projectPath = '/apps/b';
  const mp = await connectCdpMp(harness.options);
  await mp.evalRender('test-expression');
  await mp.remeasure();
  assert.ok(selectedIds.length >= 2 && selectedIds.every((path) => path === '/apps/b'));
  await mp.disconnect();
});

test('ensureRenderTarget 路由与页面栈未变时短路 /json/list，变化后重新探测', async () => {
  const harness = createHarness();
  let listCalls = 0;
  const originalFetch = harness.options.fetchTargets;
  harness.options.fetchTargets = async (options) => {
    listCalls++;
    return originalFetch(options);
  };
  const mp = await connectCdpMp(harness.options);
  assert.deepEqual(await mp.evalRender('expr-1'), { targetId: 'render-1', ok: true });
  const confirmedCalls = listCalls;
  await mp.evalRender('expr-2');
  await mp.evalRender('expr-3');
  assert.equal(listCalls, confirmedCalls, '同路由同页面栈应复用已确认 target，不再重复拉 /json/list');
  harness.setStackLength(2);
  await mp.evalRender('expr-4');
  assert.equal(listCalls, confirmedCalls + 1, '同路由压入新页面实例必须重新拉取 target 列表');
  harness.setRoute('pages/detail/index');
  assert.deepEqual(await mp.evalRender('expr-5'), { targetId: 'render-2', ok: true });
  assert.equal(listCalls, confirmedCalls + 2, '路由变化后必须重新探测并切换渲染 target');
  await mp.reLaunch('/pages/detail/index');
  await mp.evalRender('expr-6');
  assert.equal(listCalls, confirmedCalls + 3, '导航 API 后必须作废缓存，即使路由未变也要重新探测 target');
  await mp.disconnect();
});

test('多项目同路由矩阵：reconnectRender 显式选 B 绝不连 A，未知路由多项目仍歧义', async () => {
  const harness = createHarness();
  const list = multiProjectTargets();
  // 列表里 A 在前：绕过项目选择的 .find(renderPagePath===wantPath) 会先命中 render-a。
  assert.equal(list.findIndex((t) => t.id === 'render-a') < list.findIndex((t) => t.id === 'render-b'), true);
  harness.options.fetchTargets = async (options) => {
    assert.equal(options.projectPath, '/apps/b', '重连拉取列表必须携带项目选择上下文');
    return list;
  };
  harness.options.discoverTargets = async (options) => {
    assert.equal(options.projectPath, '/apps/b');
    return { ide: { id: 'ide-b' }, render: { id: 'render-b' }, logic: { id: 'logic-b' } };
  };
  const originalCreate = harness.options.createCdpClient;
  // targetId 归一化仅用于复用替身行为，记录真实 id 供项目归属断言。
  harness.options.createCdpClient = (options) => {
    const realId = options.targetId;
    return originalCreate({ ...options, targetId: realId.replace(/-[ab]$/, '-1') }).then((client) => {
      harness.created[harness.created.length - 1].realTargetId = realId;
      return client;
    });
  };
  harness.options.projectPath = '/apps/b';
  const mp = await connectCdpMp(harness.options);

  // 已知路由（两项目同为 pages/home/index）：直接 reconnectRender 必须落在 render-b。
  await mp.reconnectRender();
  const reconnected = harness.created.filter((c) => c.realTargetId === 'render-b');
  assert.ok(reconnected.length >= 2, '必须新建到 render-b 的连接');
  assert.equal(harness.created.some((c) => c.realTargetId === 'render-a'), false, '绝不允许连接项目 A 的渲染层');
  assert.deepEqual(await mp.evalRender('test-expression'), { targetId: 'render-1', ok: true });

  // ensureRenderTarget 走同一选择上下文：路由不变时不切换、更不碰 A。
  await mp.evalRender('another-expression');
  assert.equal(harness.created.some((c) => c.realTargetId === 'render-a'), false);

  // 路由未知 + 多项目且未显式指定 projectPath：不得静默取第一个页面，必须报歧义。
  const ambiguousHarness = createHarness();
  ambiguousHarness.options.fetchTargets = async () => multiProjectTargets();
  ambiguousHarness.options.discoverTargets = async () => ({ ide: { id: 'ide-b' }, render: { id: 'render-b' }, logic: { id: 'logic-b' } });
  const ambiguousCreate = ambiguousHarness.options.createCdpClient;
  ambiguousHarness.options.createCdpClient = (options) => ambiguousCreate({ ...options, targetId: options.targetId.replace(/-[ab]$/, '-1') }).then((client) => {
    ambiguousHarness.created[ambiguousHarness.created.length - 1].realTargetId = options.targetId;
    return client;
  });
  const ambiguousMp = await connectCdpMp(ambiguousHarness.options);
  ambiguousHarness.setRoute('');
  await assert.rejects(ambiguousMp.reconnectRender(), /歧义/);
  assert.equal(ambiguousHarness.created.some((c) => c.realTargetId === 'render-a'), false);
  await mp.disconnect();
  await ambiguousMp.disconnect();
});

test('已知路由轮询耗尽必须报错，ensureRenderTarget 不得继续读旧 target', async () => {
  const harness = createHarness();
  harness.options.fetchTargets = async () => [
    { id: 'ide-1', type: 'page', url: 'file:///electron-project.html' },
    { id: 'render-1', type: 'webview', title: 'Webview: pages/old/index', url: '__pageframe__/pages/old/index' },
  ];
  harness.options.renderTargetPollTimeoutMs = 1;
  harness.options.renderTargetPollIntervalMs = 0;
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(mp.evalRender('test-expression'), /pages\/home\/index.*(?:未找到|超时)|(?:未找到|超时).*pages\/home\/index/);
  await mp.disconnect();
});

test('重连时已知路由找不到 target 不得回退第一个页面，路由未知才允许单项目回退', async () => {
  const harness = createHarness();
  harness.options.fetchTargets = async () => [
    { id: 'ide-1', type: 'page', url: 'file:///electron-project.html' },
    { id: 'render-2', type: 'webview', title: 'Webview: pages/other/index', url: '__pageframe__/pages/other/index' },
  ];
  harness.options.renderTargetPollTimeoutMs = 1;
  harness.options.renderTargetPollIntervalMs = 0;
  const mp = await connectCdpMp(harness.options);
  harness.created.find((client) => client.targetId === 'render-1').client.closed = true;
  await assert.rejects(mp.evalRender('test-expression'), /pages\/home\/index.*(?:未找到|失败)|(?:未找到|失败).*pages\/home\/index/);
  harness.setRoute('');
  await mp.reconnectRender();
  // 路由不可读时允许重连到唯一候选（单项目回退），但不得把该页内容当作「当前页」返回。
  await assert.rejects(() => mp.evalRender('test-expression'), /路由|页面栈/);
  await mp.disconnect();
});

test('I-2 reconnectRender 必须先读路由再拉列表，导航空窗短轮询等新 target', async () => {
  const harness = createHarness();
  const events = [];
  let route = 'pages/home/index';
  let listCalls = 0;
  const originalCreate = harness.options.createCdpClient;
  harness.options.createCdpClient = async (args) => {
    const client = await originalCreate(args);
    if (args.targetId === 'logic-1') {
      const send = client.send.bind(client);
      client.send = async (method, params) => {
        if (method === 'Runtime.evaluate' && params.expression?.includes('getCurrentPages')) {
          events.push('route');
          return valueResult({ route, options: {} });
        }
        return send(method, params);
      };
    }
    return client;
  };
  harness.options.fetchTargets = async () => {
    listCalls += 1;
    events.push('list');
    // 导航空窗：前两次拉取只有旧页 webview，第三次新页 target 才就绪。
    const targets = [
      { id: 'ide-1', type: 'page', url: 'file:///electron-project.html' },
      { id: 'render-1', type: 'webview', title: 'Webview: pages/home/index', url: '__pageframe__/pages/home/index' },
      { id: 'logic-1', type: 'webview', title: '小程序逻辑层', url: 'appservice' },
    ];
    if (listCalls >= 3) {
      targets.push({ id: 'render-2', type: 'webview', title: 'Webview: pages/detail/index', url: '__pageframe__/pages/detail/index' });
    }
    return targets;
  };
  harness.options.renderTargetPollTimeoutMs = 200;
  harness.options.renderTargetPollIntervalMs = 1;
  const mp = await connectCdpMp(harness.options);
  // 导航已生效（逻辑层报新路由），但 /json/list 尚未出现新 webview。
  route = 'pages/detail/index';
  events.length = 0;
  listCalls = 0;
  await mp.reconnectRender();
  assert.equal(events[0], 'route', '必须先读逻辑层路由，再拉 target 列表');
  assert.ok(listCalls >= 3, '空窗期必须短轮询等待新 target，而非用旧快照误报');
  assert.deepEqual(await mp.evalRender('test-expression'), { targetId: 'render-2', ok: true });
  await mp.disconnect();
});

test('I-3 渲染层建连失败不得关旧连接，恢复后必须重选新 target', async () => {
  const harness = createHarness();
  let failNextRenderConnect = false;
  let failHomeOnce = false;
  const originalCreate = harness.options.createCdpClient;
  // connectCdpMp 装配时捕获注入函数，之后替换 options.createCdpClient 不生效；
  // 两个失败开关都经由最初注入的这一个包装器控制。
  harness.options.createCdpClient = async (args) => {
    if (failNextRenderConnect && args.targetId === 'render-2') {
      failNextRenderConnect = false;
      throw new Error('模拟建连失败');
    }
    if (failHomeOnce && args.targetId === 'render-1') {
      failHomeOnce = false;
      throw new Error('模拟重连建连失败');
    }
    return originalCreate(args);
  };
  const mp = await connectCdpMp(harness.options);
  const oldRecord = harness.created.find((c) => c.targetId === 'render-1');

  // ensureRenderTarget 路径：切到 detail 需新建 render-2，建连失败时旧连接必须保持可用。
  harness.setRoute('pages/detail/index');
  failNextRenderConnect = true;
  await assert.rejects(mp.evalRender('test-expression'), /模拟建连失败/);
  assert.equal(oldRecord.closed, false, '新连接未建成前绝不允许关闭旧连接');

  // 失败后强制下次重选：路由回到 home 也要重新核对，且恢复后能成功切换。
  harness.setRoute('pages/home/index');
  assert.deepEqual(await mp.evalRender('test-expression'), { targetId: 'render-1', ok: true });
  harness.setRoute('pages/detail/index');
  assert.deepEqual(await mp.evalRender('test-expression'), { targetId: 'render-2', ok: true });
  assert.equal(oldRecord.closed, true, '新连接建成后旧连接才关闭');

  // reconnectRender 路径同样先建成功后关旧。
  const detailRecord = harness.created.filter((c) => c.targetId === 'render-2').pop();
  harness.setRoute('pages/home/index');
  // 先经 ensureRenderTarget 切回 render-1（关闭 detailRecord），再让下一次到 render-1
  // 的建连失败——此时当前连接是 render-1，reconnectRender 目标也是 render-1。
  assert.deepEqual(await mp.evalRender('test-expression'), { targetId: 'render-1', ok: true });
  assert.equal(detailRecord.closed, true);
  const homeRecord = harness.created.filter((c) => c.targetId === 'render-1').pop();
  failHomeOnce = true;
  await assert.rejects(mp.reconnectRender(), /模拟重连建连失败/);
  assert.equal(homeRecord.closed, false, 'reconnectRender 建连失败不得关闭当前连接');
  assert.deepEqual(await mp.evalRender('test-expression'), { targetId: 'render-1', ok: true });
  await mp.disconnect();
});

test('逻辑层不可读时 reconnectRender 单项目受限回退，多项目仍歧义', async () => {
  const harness = createHarness();
  const originalCreate = harness.options.createCdpClient;
  harness.options.createCdpClient = async (args) => {
    const client = await originalCreate(args);
    if (args.targetId === 'logic-1') {
      const send = client.send.bind(client);
      client.send = async (method, params) => {
        if (method === 'Runtime.evaluate' && params.expression?.includes('getCurrentPages')) {
          throw transportError('CDP_PROTOCOL_ERROR', 'acknowledged', method);
        }
        return send(method, params);
      };
    }
    return client;
  };
  // 列表只剩另一路由的渲染 webview：逻辑层不可读 → wantPath 空 → 允许单项目回退。
  harness.options.fetchTargets = async () => [
    { id: 'ide-1', type: 'page', url: 'file:///electron-project.html' },
    { id: 'render-2', type: 'webview', title: 'Webview: pages/other/index', url: '__pageframe__/pages/other/index' },
    { id: 'logic-1', type: 'webview', title: '小程序逻辑层', url: 'appservice' },
  ];
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(mp.evalLogic('getCurrentPages()'), /CDP_PROTOCOL_ERROR|acknowledged/);
  await mp.reconnectRender();
  await assert.rejects(() => mp.evalRender('test-expression'), /路由|页面栈/, '路由不可读不得返回旧页内容');
  await mp.disconnect();

  // 同样逻辑层不可读，但列表是多项目：回退不得取第一个，必须报歧义。
  const multi = createHarness();
  const multiCreate = multi.options.createCdpClient;
  multi.options.createCdpClient = async (args) => {
    const client = await multiCreate({ ...args, targetId: args.targetId.replace(/-[ab]$/, '-1') });
    if (args.targetId === 'logic-b') {
      const send = client.send.bind(client);
      client.send = async (method, params) => {
        if (method === 'Runtime.evaluate' && params.expression?.includes('getCurrentPages')) {
          throw transportError('CDP_PROTOCOL_ERROR', 'acknowledged', method);
        }
        return send(method, params);
      };
    }
    return client;
  };
  multi.options.fetchTargets = async () => multiProjectTargets();
  multi.options.discoverTargets = async () => ({ ide: { id: 'ide-b' }, render: { id: 'render-b' }, logic: { id: 'logic-b' } });
  const multiMp = await connectCdpMp(multi.options);
  await assert.rejects(multiMp.reconnectRender(), /歧义/);
  await multiMp.disconnect();
});

test('同路由多实例选最新 target，不因页面栈历史实例阻断整条链路', async () => {
  const harness = createHarness();
  harness.options.fetchTargets = async () => [
    { id: 'ide-1', type: 'page', url: 'file:///electron-project.html' },
    { id: 'render-1', type: 'webview', parentId: 'ide-1', title: 'Webview: pages/home/index', url: '__pageframe__/pages/home/index' },
    { id: 'render-dup', type: 'webview', parentId: 'ide-1', title: 'Webview: pages/home/index', url: '__pageframe__/pages/home/index?dup=1' },
    { id: 'logic-1', type: 'webview', parentId: 'ide-1', title: '小程序逻辑层', url: 'appservice' },
  ];
  harness.options.renderTargetPollTimeoutMs = 1;
  harness.options.renderTargetPollIntervalMs = 0;
  const mp = await connectCdpMp(harness.options);
  // 同路由双候选是页面栈历史实例，不是跨项目歧义：取列表末端（最新）实例。
  await assert.doesNotReject(mp.evalRender('test-expression'));
  await assert.doesNotReject(mp.reconnectRender());
  assert.ok(harness.created.some((record) => record.targetId === 'render-dup'), '应连接到最新的同路由 target');
  await mp.disconnect();
});

test('I-1 动作坐标探测：逻辑层不可读时 tapXY/scrollAt/screenshotNative 必须失败，不得用旧页几何', async () => {
  const harness = createHarness();
  // IDE 替身真实执行 buildProbeExpression：模拟器里只有旧页 pageframe。
  // 若 routeHint 被静默转 ''，无 hint 回退会取旧页最大面积几何——正是要堵的洞。
  const frames = [
    { src: '__pageframe__/pages/old/index', x: 1, y: 2, width: 400, height: 600 },
  ];
  let logicReadable = true;
  const originalCreate = harness.options.createCdpClient;
  harness.options.createCdpClient = async (args) => {
    const client = await originalCreate(args);
    if (args.targetId === 'logic-1') {
      const send = client.send.bind(client);
      client.send = async (method, params) => {
        if (!logicReadable && method === 'Runtime.evaluate' && params.expression?.includes('getCurrentPages')) {
          throw transportError('CDP_PROTOCOL_ERROR', 'acknowledged', method);
        }
        return send(method, params);
      };
    }
    if (args.targetId === 'ide-1') {
      const send = client.send.bind(client);
      client.send = async (method, params) => {
        if (method === 'Runtime.evaluate' && params.expression?.includes('querySelectorAll')) {
          const document = {
            querySelectorAll() {
              return frames.map((frame) => ({
                getAttribute: () => frame.src,
                getBoundingClientRect: () => ({ x: frame.x, y: frame.y, width: frame.width, height: frame.height }),
              }));
            },
          };
          const window = { devicePixelRatio: 2, innerWidth: 1000, innerHeight: 800 };
          return valueResult(Function('document', 'window', `return (${params.expression})`)(document, window));
        }
        return send(method, params);
      };
    }
    return client;
  };
  // connect 初始化兼容：路由可读时正常建连（hint 命中前 frames 需含当前页）。
  frames.push({ src: '__pageframe__/pages/home/index', x: 10, y: 20, width: 200, height: 300 });
  const mp = await connectCdpMp(harness.options);
  // 动作期逻辑层不可读 + 当前页 pageframe 消失（只剩旧页）：三个入口都必须失败。
  logicReadable = false;
  frames.pop();
  await assert.rejects(mp.tapXY(1, 1), /路由|routeHint|逻辑层|bbox/);
  await assert.rejects(mp.scrollAt(1, 1, { deltaY: 120 }), /路由|routeHint|逻辑层|bbox/);
  await assert.rejects(mp.screenshotNative(), /路由|routeHint|逻辑层|bbox/);
  assert.equal(harness.ideEvents.length, 0, '探测失败绝不允许派发任何输入事件');
  await mp.disconnect();
});

test('I-1 空栈/__err 同样视为 routeHint 不可用，动作探测不得静默回退', async () => {
  const harness = createHarness();
  const frames = [
    { src: '__pageframe__/pages/old/index', x: 1, y: 2, width: 400, height: 600 },
    { src: '__pageframe__/pages/home/index', x: 10, y: 20, width: 200, height: 300 },
  ];
  let emptyStack = false;
  const originalCreate = harness.options.createCdpClient;
  harness.options.createCdpClient = async (args) => {
    const client = await originalCreate(args);
    if (args.targetId === 'logic-1') {
      const send = client.send.bind(client);
      client.send = async (method, params) => {
        if (emptyStack && method === 'Runtime.evaluate' && params.expression?.includes('getCurrentPages')) {
          return valueResult({ __err: 'empty page stack' });
        }
        return send(method, params);
      };
    }
    if (args.targetId === 'ide-1') {
      const send = client.send.bind(client);
      client.send = async (method, params) => {
        if (method === 'Runtime.evaluate' && params.expression?.includes('querySelectorAll')) {
          const document = {
            querySelectorAll() {
              return frames.map((frame) => ({
                getAttribute: () => frame.src,
                getBoundingClientRect: () => ({ x: frame.x, y: frame.y, width: frame.width, height: frame.height }),
              }));
            },
          };
          const window = { devicePixelRatio: 2, innerWidth: 1000, innerHeight: 800 };
          return valueResult(Function('document', 'window', `return (${params.expression})`)(document, window));
        }
        return send(method, params);
      };
    }
    return client;
  };
  const mp = await connectCdpMp(harness.options);
  emptyStack = true;
  frames.pop();
  await assert.rejects(mp.tapXY(1, 1), /路由|routeHint|逻辑层|空|bbox/);
  assert.equal(harness.ideEvents.length, 0);
  await mp.disconnect();
});

test('routeHint 未命中时 mapper 探测必须失败，tapXY 不得用旧页几何派发', async () => {
  const harness = createHarness();
  // IDE 替身改为真实执行 buildProbeExpression：模拟器里只有旧页 pageframe，
  // routeHint（当前路由 pages/home/index）无对应 webview → bbox=null。
  const frames = [
    { src: '__pageframe__/pages/old/index', x: 1, y: 2, width: 400, height: 600 },
  ];
  const originalCreate = harness.options.createCdpClient;
  harness.options.createCdpClient = async (args) => {
    const client = await originalCreate(args);
    if (args.targetId === 'ide-1') {
      const send = client.send.bind(client);
      client.send = async (method, params) => {
        if (method === 'Runtime.evaluate' && params.expression?.includes('querySelectorAll')) {
          const document = {
            querySelectorAll() {
              return frames.map((frame) => ({
                getAttribute: () => frame.src,
                getBoundingClientRect: () => ({ x: frame.x, y: frame.y, width: frame.width, height: frame.height }),
              }));
            },
          };
          const window = { devicePixelRatio: 2, innerWidth: 1000, innerHeight: 800 };
          const value = Function('document', 'window', `return (${params.expression})`)(document, window);
          return valueResult(value);
        }
        return send(method, params);
      };
    }
    return client;
  };
  await assert.rejects(connectCdpMp(harness.options), /bbox 为空|定位模拟器/);
  assert.equal(harness.ideEvents.length, 0, '探测失败绝不允许派发任何输入事件');
});

test('坐标探测指定 routeHint 时绝不读取其它 pageframe 几何', () => {
  const frames = [
    { src: '__pageframe__/pages/old/index', x: 1, y: 2, width: 400, height: 600 },
    { src: '__pageframe__/pages/current/index', x: 10, y: 20, width: 200, height: 300 },
  ];
  const evaluate = (routeHint) => {
    const document = {
      querySelectorAll() {
        return frames.map((frame) => ({
          getAttribute: () => frame.src,
          getBoundingClientRect: () => ({ x: frame.x, y: frame.y, width: frame.width, height: frame.height }),
        }));
      },
    };
    const window = { devicePixelRatio: 2, innerWidth: 1000, innerHeight: 800 };
    return Function('document', 'window', `return (${buildProbeExpression(routeHint)})`)(document, window);
  };
  assert.deepEqual(JSON.parse(evaluate('pages/current/index')).bbox, { x: 10, y: 20, w: 200, h: 300 });
  assert.equal(JSON.parse(evaluate('pages/missing/index')).bbox, null);
  assert.deepEqual(JSON.parse(evaluate('')).bbox, { x: 1, y: 2, w: 400, h: 600 });
});

test('连接三 target，并读取页面、data、scrollTop/scrollLeft、tabBar 与渲染层状态', async () => {
  const harness = createHarness();
  const mp = await connectCdpMp(harness.options);
  assert.deepEqual(harness.created.map((client) => client.targetId), ['ide-1', 'render-1', 'logic-1']);
  const page = await mp.currentPage();
  assert.equal(page.path, 'pages/home/index');
  assert.deepEqual(page.query, { from: 'test' });
  assert.deepEqual(await page.data(), { filter: { type: 'all' } });
  assert.equal(await page.data('filter.type'), 'all');
  assert.equal(await page.scrollTop(), 42);
  assert.equal(await page.scrollLeft(), 24);
  assert.deepEqual(await page.size(), { width: 2, height: 20 });
  assert.deepEqual(await mp.readTabBarConfig(), { list: [{ text: '首页', pagePath: 'pages/home/index' }] });
  assert.deepEqual(await mp.evalRender('test-expression'), { targetId: 'render-1', ok: true });
  assert.deepEqual(await mp.systemInfo(), { windowHeight: 3, windowWidth: 2 });
  await mp.disconnect();
  assert.ok(harness.created.every((client) => client.closed));
});

test('导航 API 走逻辑层，页面切换后主动重连对应渲染 target', async () => {
  const harness = createHarness();
  const mp = await connectCdpMp(harness.options);
  assert.deepEqual(await mp.reLaunch('/pages/home/index'), { ok: true });
  assert.deepEqual(await mp.switchTab('/pages/home/index'), { ok: true });
  assert.deepEqual(await mp.navigateTo('/pages/detail/index'), { ok: true });
  assert.deepEqual(await mp.navigateBack(), { ok: true });
  harness.setRoute('pages/detail/index');
  assert.deepEqual(await mp.evalRender('test-expression'), { targetId: 'render-2', ok: true });
  assert.ok(harness.created.find((client) => client.targetId === 'render-1').closed);
  assert.ok(harness.created.some((client) => client.targetId === 'render-2'));
  await mp.disconnect();
});

test('截图、DOM 求值和点击探测在当前页渲染 target 执行，点击前再次核对路由', async () => {
  const harness = createHarness();
  harness.setRoute('pages/detail/index');
  let reads = 0;
  let routeReads = 0;
  const originalCreate = harness.options.createCdpClient;
  harness.options.createCdpClient = async (args) => {
    const client = await originalCreate(args);
    if (args.targetId === 'logic-1') {
      const send = client.send.bind(client);
      client.send = async (method, params) => {
        if (params.expression?.includes('getCurrentPages')) routeReads++;
        return send(method, params);
      };
    }
    if (args.targetId.startsWith('render')) {
      const send = client.send.bind(client);
      client.send = async (method, params) => {
        reads++;
        assert.equal(args.targetId, 'render-2', '读操作不得落到旧页 target');
        return send(method, params);
      };
    }
    return client;
  };
  const mp = await connectCdpMp(harness.options);
  await mp.screenshot();
  await mp.evalRender('dom-expression');
  await mp.tapXY(1, 1);
  assert.ok(reads >= 4);
  assert.ok(routeReads >= 7, '截图、DOM、吸附与坐标映射均须实时核对当前页面');
  await mp.disconnect();
});

test('press unknown 时不重放 press，只在新连接补 release', async () => {
  const harness = createHarness({ pressDelivery: 'unknown' });
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(mp.tapXY(1, 1), (error) => (
    error.code === 'ACTION_COMMIT_UNCERTAIN' && error.delivery === 'unknown'
      && error.retryable === false && error.phase === 'tap.press'
  ));
  const presses = harness.ideEvents.filter((event) => event.type === 'mousePressed');
  const releases = harness.ideEvents.filter((event) => event.type === 'mouseReleased');
  assert.equal(presses.length, 1);
  assert.ok(releases.length >= 1);
  assert.ok(releases.every((event) => event.generation > presses[0].generation));
  await mp.disconnect();
});

test('press not_sent 时重连后只补发一次并完成点击', async () => {
  const harness = createHarness({ pressDelivery: 'not_sent' });
  const mp = await connectCdpMp(harness.options);
  const result = await mp.tapXY(1, 1);
  const presses = harness.ideEvents.filter((event) => event.type === 'mousePressed');
  assert.equal(presses.length, 2);
  assert.notEqual(presses[0].generation, presses[1].generation);
  assert.equal(result.delivery, 'acknowledged');
  await mp.disconnect();
});

test('release unknown 时绝不补发第二次 release', async () => {
  const harness = createHarness({ releaseDelivery: 'unknown' });
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(mp.longpressXY(1, 1, 50), (error) => error.phase === 'longpress.release');
  assert.equal(harness.ideEvents.filter((event) => event.type === 'mouseReleased').length, 1);
  await mp.disconnect();
});

test('长按同时派发渲染层合成 TouchEvent 与 IDE 鼠标长按', async () => {
  const harness = createHarness();
  const mp = await connectCdpMp(harness.options);
  const result = await mp.longpressXY(10, 20, 70);
  assert.equal(result.touchOk, true);
  const renderCalls = harness.created.find((client) => client.targetId === 'render-1').calls;
  const touchScript = renderCalls.find((call) => call.method === 'Runtime.evaluate'
    && String(call.params.expression).includes('TouchEvent')
    && String(call.params.expression).includes('setTimeout(r, 70)'));
  assert.ok(touchScript, '必须向渲染层派发 touchstart → hold → touchend 合成脚本');
  assert.equal(harness.ideEvents.filter((event) => event.type === 'mousePressed').length, 1);
  assert.equal(harness.ideEvents.filter((event) => event.type === 'mouseReleased').length, 1);
  await mp.disconnect();
});

test('渲染层合成长按投递未知不补发 IDE 鼠标长按（防二次触发）', async () => {
  const harness = createHarness();
  let attempts = 0;
  const originalCreate = harness.options.createCdpClient;
  harness.options.createCdpClient = async (options) => {
    const client = await originalCreate(options);
    if (options.targetId !== 'render-1') return client;
    const send = client.send.bind(client);
    client.send = async (method, params = {}) => {
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('TouchEvent') && expr.includes('setTimeout(r, 70)') && attempts++ === 0) {
        throw transportError('CDP_COMMAND_TIMEOUT', 'unknown', method);
      }
      return send(method, params);
    };
    return client;
  };
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(
    mp.longpressXY(10, 20, 70),
    (error) => error.code === 'ACTION_COMMIT_UNCERTAIN' && error.phase === 'touch.longpress',
  );
  assert.equal(attempts, 1, '合成长按 unknown 不得重放');
  assert.equal(harness.ideEvents.filter((event) => event.type === 'mousePressed').length, 0, 'unknown 后不得继续发 IDE 长按');
  await mp.disconnect();
});

test('渲染层合成长按普通失败时仍回退 IDE 鼠标长按', async () => {
  const harness = createHarness();
  const originalCreate = harness.options.createCdpClient;
  harness.options.createCdpClient = async (options) => {
    const client = await originalCreate(options);
    if (options.targetId !== 'render-1') return client;
    const send = client.send.bind(client);
    client.send = async (method, params = {}) => {
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('TouchEvent') && expr.includes('setTimeout(r, 70)')) {
        throw new Error('合成触摸脚本不可用');
      }
      return send(method, params);
    };
    return client;
  };
  const mp = await connectCdpMp(harness.options);
  const result = await mp.longpressXY(10, 20, 70);
  assert.equal(result.touchOk, false);
  assert.equal(harness.ideEvents.filter((event) => event.type === 'mousePressed').length, 1);
  await mp.disconnect();
});

test('并发 IDE 读恢复合并为一次重连并转发到新 client', async () => {
  const harness = createHarness({ failIdeReads: true });
  const mp = await connectCdpMp(harness.options);
  const first = mp.remeasure();
  const barrier = harness.barrierIdeReads();
  const second = mp.remeasure();
  await barrier;
  for (const release of harness.pendingIdeReads.splice(0)) release();
  await Promise.all([first, second]);
  const ideConnections = harness.created.filter((client) => client.targetId === 'ide-1');
  assert.equal(ideConnections.length, 2);
  assert.equal(ideConnections[0].closed, true);
  assert.equal(ideConnections[1].calls.filter((call) => call.method === 'Runtime.evaluate').length, 2);
  await mp.disconnect();
});

test('输入、清场、回车走渲染层目标，滚轮命令走 IDE 顶层输入通道', async () => {
  const harness = createHarness();
  const mp = await connectCdpMp(harness.options);
  assert.deepEqual(await mp.typeXY(1, 1, '混合 text', { clear: true }), { ok: true, delivery: 'acknowledged' });
  await mp.pressEnter();
  await mp.scrollAt(1, 1, { deltaY: 120 });
  await mp.scrollAt(2, 3, { deltaX: 80 });
  const ideCalls = harness.created.find((c) => c.targetId === 'ide-1').calls;
  const renderCalls = harness.created.find((c) => c.targetId === 'render-1').calls;
  const selectAllModifier = process.platform === 'darwin' ? 4 : 2;
  const selectAllKeys = renderCalls.filter((call) => call.method === 'Input.dispatchKeyEvent' && call.params.key === 'a');
  assert.equal(selectAllKeys.length, 2, '全选只发一对按键，不能同时发 Meta+A 与 Ctrl+A');
  assert.equal(selectAllKeys[0].params.modifiers, selectAllModifier);
  assert.equal(selectAllKeys[1].params.modifiers, selectAllModifier);
  assert.ok(renderCalls.some((call) => call.method === 'Input.insertText' && call.params.text === '混合 text'));
  // 回车三连：rawKeyDown + char + keyUp（只发 keyDown/keyUp 不触发小程序 input 的 confirm）
  const enterCalls = renderCalls.filter((call) => call.method === 'Input.dispatchKeyEvent' && call.params.key === 'Enter');
  assert.deepEqual(enterCalls.map((call) => call.params.type), ['rawKeyDown', 'char', 'keyUp']);
  assert.equal(ideCalls.filter((call) => call.method === 'Input.insertText').length, 0, '文本输入不经 IDE 通道（到不了渲染层原生 input）');
  assert.equal(ideCalls.filter((call) => call.params.key === 'Enter').length, 0, '回车不经 IDE 通道');
  assert.ok(harness.ideEvents.some((event) => event.type === 'mouseWheel' && event.deltaY === 120 && event.deltaX === 0));
  assert.ok(harness.ideEvents.some((event) => event.type === 'mouseWheel' && event.deltaX === 80 && event.deltaY === 0));
  await mp.disconnect();
});

test('scrollablePointExpr 按轴探测可滚动容器：横向认 overflowX/scrollWidth，纵向不误认', () => {
  const rect = { x: 0, y: 0, width: 390, height: 200, left: 0, top: 0, right: 390, bottom: 200 };
  const horizontalBox = {
    nodeType: 1, parentElement: null,
    scrollWidth: 800, clientWidth: 390, scrollHeight: 200, clientHeight: 200,
    getBoundingClientRect: () => rect,
  };
  const child = { nodeType: 1, parentElement: horizontalBox, getBoundingClientRect: () => rect };
  const document = { body: {}, elementFromPoint: () => child, querySelectorAll: () => [horizontalBox] };
  const window = {
    getComputedStyle: (el) => el === horizontalBox
      ? { overflowX: 'auto', overflowY: 'visible' }
      : { overflowX: 'visible', overflowY: 'visible' },
  };
  const evaluate = (expr) => Function('document', 'window', `return (${expr})`)(document, window);

  assert.deepEqual(evaluate(scrollablePointExpr(100, 100, 'x')), { x: 195, y: 100 });
  assert.equal(evaluate(scrollablePointExpr(100, 100)), null, '默认纵向不得误认仅横向可滚动容器');
  assert.equal(evaluate(scrollablePointExpr(100, 100, 'y')), null);
});

test('原生截图不依赖 sharp，按 bbox×dpr 裁剪并任意比例缩放', async () => {
  const harness = createHarness();
  const mp = await connectCdpMp(harness.options);
  const buffer = await mp.screenshotNative();
  const decoded = decodePng(buffer);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 3);
  const topLeft = [...decoded.pixels.subarray(0, 4)];
  const bottomRight = [...decoded.pixels.subarray(-4)];
  assert.deepEqual(topLeft, [20, 2, 3, 255]);
  assert.deepEqual(bottomRight, [43, 2, 3, 255]);
  const rendered = await mp.screenshot();
  assert.ok(Buffer.isBuffer(rendered));
  assert.deepEqual(decodePng(rendered).pixels, decodePng(harness.nativePng).pixels);
  await mp.disconnect();
});

test('逻辑层不可读时拒绝返回旧页面内容，不静默放行', async () => {
  const harness = createHarness();
  const mp = await connectCdpMp(harness.options);
  harness.failLogic();
  await assert.rejects(() => mp.evalRender('document.body'), /路由|过期|页面栈/, '不得静默读取旧页');
  await assert.rejects(() => mp.screenshot(), /路由|过期|页面栈/);
  await mp.disconnect();
});

test('逻辑层/渲染层读命令遇 CDP_SEND_FAILED / CDP_SOCKET_NOT_OPEN 也会重连重试', async () => {
  for (const code of ['CDP_SEND_FAILED', 'CDP_SOCKET_NOT_OPEN']) {
    // 逻辑层读
    const logicHarness = createHarness();
    const logicCreate = logicHarness.options.createCdpClient;
    let logicArmed = false;
    let logicFailed = false;
    logicHarness.options.createCdpClient = async (options) => {
      const client = await logicCreate(options);
      if (options.targetId !== 'logic-1') return client;
      const send = client.send.bind(client);
      client.send = async (method, params = {}) => {
        if (logicArmed && !logicFailed && method === 'Runtime.evaluate' && String(params.expression).includes('getCurrentPages')) {
          logicFailed = true;
          throw transportError(code, 'not_sent', method);
        }
        return send(method, params);
      };
      return client;
    };
    const logicMp = await connectCdpMp(logicHarness.options);
    logicArmed = true;
    const page = await logicMp.currentPage();
    assert.equal(page.path, 'pages/home/index', `${code} 后逻辑层读必须重试成功`);
    assert.equal(logicHarness.created.filter((client) => client.targetId === 'logic-1').length, 2);
    await logicMp.disconnect();

    // 渲染层读
    const renderHarness = createHarness();
    const renderCreate = renderHarness.options.createCdpClient;
    let renderFailed = false;
    renderHarness.options.createCdpClient = async (options) => {
      const client = await renderCreate(options);
      if (options.targetId !== 'render-1') return client;
      const send = client.send.bind(client);
      client.send = async (method, params = {}) => {
        if (!renderFailed && method === 'Runtime.evaluate' && String(params.expression).includes('dom-expression')) {
          renderFailed = true;
          throw transportError(code, 'not_sent', method);
        }
        return send(method, params);
      };
      return client;
    };
    const renderMp = await connectCdpMp(renderHarness.options);
    assert.deepEqual(await renderMp.evalRender('dom-expression'), { targetId: 'render-1', ok: true }, `${code} 后渲染层读必须重试成功`);
    assert.equal(renderHarness.created.filter((client) => client.targetId === 'render-1').length, 2);
    await renderMp.disconnect();
  }
});

test('逻辑层重连时 Network.enable 失败必须重置 logicNetAvailable', async () => {
  const harness = createHarness();
  let networkEnables = 0;
  const originalCreate = harness.options.createCdpClient;
  harness.options.createCdpClient = async (options) => {
    const client = await originalCreate(options);
    if (options.targetId !== 'logic-1') return client;
    const send = client.send.bind(client);
    client.send = async (method, params = {}) => {
      if (method === 'Network.enable') {
        networkEnables++;
        if (networkEnables > 1) throw new Error('模拟 Network.enable 不可用');
      }
      return send(method, params);
    };
    return client;
  };
  const mp = await connectCdpMp(harness.options);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(mp.logicNetworkState().available, true);
  harness.failLogic(true);
  await assert.rejects(() => mp.evalLogic('getCurrentPages()'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(mp.logicNetworkState().available, false, '新连接 enable 失败后不得沿用旧 available=true');
  await mp.disconnect();
});

test('并发 reconnectRender 合并为一次建连，旧连接被关闭且不泄漏', async () => {
  const harness = createHarness();
  const mp = await connectCdpMp(harness.options);
  const before = harness.created.filter((client) => client.targetId === 'render-1');
  assert.equal(before.length, 1);
  const [first, second] = await Promise.all([mp.reconnectRender(), mp.reconnectRender()]);
  assert.equal(first, second, '并发调用必须共享同一个重连结果');
  const after = harness.created.filter((client) => client.targetId === 'render-1');
  assert.equal(after.length, 2, '并发重连只允许新建一条连接');
  assert.equal(before[0].closed, true, '旧连接必须关闭');
  await mp.disconnect();
});

test('逻辑层导航超时 unknown：不重放，返回 ACTION_COMMIT_UNCERTAIN', async () => {
  const harness = createHarness();
  const originalCreate = harness.options.createCdpClient;
  let navAttempts = 0;
  harness.options.createCdpClient = async (options) => {
    const client = await originalCreate(options);
    if (options.targetId !== 'logic-1') return client;
    const send = client.send.bind(client);
    client.send = async (method, params = {}) => {
      if (method === 'Runtime.evaluate' && /navigateBack/.test(params.expression) && navAttempts++ === 0) {
        const error = transportError('CDP_COMMAND_TIMEOUT', 'unknown', method);
        throw error;
      }
      return send(method, params);
    };
    return client;
  };
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(mp.navigateBack(), (error) => error.code === 'ACTION_COMMIT_UNCERTAIN');
  assert.equal(navAttempts, 1, 'unknown 提交不得重放导航');
  await mp.disconnect();
});

// 渲染层写命令/写脚本的提交语义：unknown 不重放（可能已送达），not_sent 才重连重试。
function failRenderOnce(harness, match, { code = 'CDP_COMMAND_TIMEOUT', delivery = 'unknown' } = {}) {
  const originalCreate = harness.options.createCdpClient;
  const stats = { attempts: 0 };
  harness.options.createCdpClient = async (options) => {
    const client = await originalCreate(options);
    if (options.targetId !== 'render-1') return client;
    const send = client.send.bind(client);
    client.send = async (method, params = {}) => {
      if (match(method, params) && ++stats.attempts === 1) {
        throw transportError(code, delivery, method);
      }
      return send(method, params);
    };
    return client;
  };
  return stats;
}

test('渲染层输入 insertText 投递未知：不重放，抛 ACTION_COMMIT_UNCERTAIN', async () => {
  const harness = createHarness();
  const stats = failRenderOnce(harness, (method) => method === 'Input.insertText');
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(
    mp.typeXY(1, 1, '秘密文本', { clear: false }),
    (error) => error.code === 'ACTION_COMMIT_UNCERTAIN'
      && error.phase === 'input.insert_text'
      && error.delivery === 'unknown'
      && error.retryable === false,
  );
  assert.equal(stats.attempts, 1, 'unknown 后不得重发 insertText');
  await mp.disconnect();
});

test('渲染层输入 insertText 确认未发出（not_sent）：重连后重试一次并成功', async () => {
  const harness = createHarness();
  const stats = failRenderOnce(
    harness,
    (method) => method === 'Input.insertText',
    { code: 'CDP_SEND_FAILED', delivery: 'not_sent' },
  );
  const mp = await connectCdpMp(harness.options);
  assert.deepEqual(await mp.typeXY(1, 1, '重试文本', { clear: false }), { ok: true, delivery: 'acknowledged' });
  assert.equal(stats.attempts, 2, 'not_sent 重连后应重试一次');
  await mp.disconnect();
});

test('渲染层清空按键投递未知：不重放，抛 ACTION_COMMIT_UNCERTAIN', async () => {
  const harness = createHarness();
  const stats = failRenderOnce(
    harness,
    (method, params) => method === 'Input.dispatchKeyEvent' && params.key === 'a' && params.type === 'keyDown',
  );
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(
    mp.typeXY(1, 1, '文本', { clear: true }),
    (error) => error.code === 'ACTION_COMMIT_UNCERTAIN' && error.phase === 'input.select_all_down',
  );
  assert.equal(stats.attempts, 1, 'unknown 后不得重发清空按键');
  await mp.disconnect();
});

test('渲染层回车投递未知：不重放，抛 ACTION_COMMIT_UNCERTAIN', async () => {
  const harness = createHarness();
  const stats = failRenderOnce(
    harness,
    (method, params) => method === 'Input.dispatchKeyEvent' && params.key === 'Enter' && params.type === 'rawKeyDown',
  );
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(
    mp.pressEnter(),
    (error) => error.code === 'ACTION_COMMIT_UNCERTAIN' && error.phase === 'enter.key_down',
  );
  assert.equal(stats.attempts, 1, 'unknown 后不得重发回车');
  await mp.disconnect();
});

test('渲染层合成点击投递未知：不补发 IDE click（防二次点击）', async () => {
  const harness = createHarness();
  const stats = failRenderOnce(
    harness,
    (method, params) => method === 'Runtime.evaluate'
      && String(params.expression).includes('touchstart')
      && String(params.expression).includes('TouchEvent'),
  );
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(
    mp.tapXY(1, 1),
    (error) => error.code === 'ACTION_COMMIT_UNCERTAIN' && error.phase === 'touch.tap',
  );
  assert.equal(stats.attempts, 1, '合成触摸脚本 unknown 不得重放');
  assert.equal(
    harness.ideEvents.filter((event) => event.type === 'mousePressed').length,
    0,
    '合成点击 unknown 后不得继续发 IDE click',
  );
  await mp.disconnect();
});

test('渲染层合成滑动投递未知：不重放，抛 ACTION_COMMIT_UNCERTAIN', async () => {
  const harness = createHarness();
  const stats = failRenderOnce(
    harness,
    (method, params) => method === 'Runtime.evaluate' && String(params.expression).includes('mkTouch'),
  );
  const mp = await connectCdpMp(harness.options);
  await assert.rejects(
    mp.swipeXY(10, 10, 100),
    (error) => error.code === 'ACTION_COMMIT_UNCERTAIN' && error.phase === 'swipe.touch',
  );
  assert.equal(stats.attempts, 1, '合成滑动脚本 unknown 不得重放');
  await mp.disconnect();
});
