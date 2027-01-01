// 工具层测试：buildTools 注册表完整性（§10 清单）+ 假 device/store/recorder 注入的主链路
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { buildTools, buildEngineTools, EXPECTED_TOOLS } from '../src/tools/index.js';
import { flattenNodes, matchSelector } from '../src/tools/perception.js';
import { repairJson, createChatClient, extractJson } from '../src/tools/ai.js';

// —— 假件（§16.3 单元层允许 mock） ——

function makeNode(index, text, cls, resourceId, bounds, clickable = false, contentDesc = '', children = []) {
  const center = bounds ? [Math.round((bounds[0] + bounds[2]) / 2), Math.round((bounds[1] + bounds[3]) / 2)] : null;
  return { index, text, cls, resourceId, contentDesc, clickable, bounds, center, children };
}

function makeFakeDevice(overrides = {}) {
  return {
    screencap: async () => ({ buffer: Buffer.from('89504e47', 'hex'), size: { w: 720, h: 1280 } }),
    dumpTree: async () => ({
      nodes: [makeNode(0, 'root', 'android.widget.FrameLayout', '', [0, 0, 720, 1280], true, '', [
        makeNode(1, '童年记忆', 'android.widget.TextView', '', [0, 100, 200, 160]),
        makeNode(2, '电子相册', 'android.widget.TextView', 'com.example:id/album', [0, 200, 200, 300]),
      ])],
      hash: 'abc123',
      dumpMs: 2,
      fromCache: false,
    }),
    locate: async (target, hints) => ({ ok: true, bounds: [512, 760, 704, 880], center: [608, 820], strategy: 'exact_text', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: null, ...(overrides.locate || {}) }),
    readText: async (sel) => ({ ok: true, value: '电子相册', error: null }),
    screenDiffHash: async () => 'abc123',
    tap: async (bounds) => ({ ok: true, latencyMs: 123, error: null }),
    longPress: async (bounds, d) => ({ ok: true, latencyMs: 300, error: null }),
    inputText: async (bounds, text) => ({ ok: true, readBack: text, error: null }),
    swipe: async () => ({ ok: true }),
    scroll: async (dir, o) => ({ scrolls: 1, changed: true }),
    key: async (n) => ({ ok: true }),
    launch: async () => ({ ok: true, error: null }),
    terminate: async () => ({ ok: true }),
    foreground: async () => ({ package: 'com.example.app', activity: '.MainActivity', resumedActivity: '.MainActivity' }),
    screenSize: async () => ({ w: 720, h: 1280 }),
    processAlive: async () => true,
    waitIdle: async (o) => ({ stable: true, dumps: 2 }),
    assertNoCrash: async (p) => ({ ok: true, alive: true, foreground: 'com.example.app', error: null }),
    netSetProfile: async (name) => ({ ok: true, profile: name, error: null }),
    netStatus: async () => ({ profile: 'off' }),
    markDirty: () => {},
    invalidateCache: () => {},
    cacheStats: () => ({ dumps: 1, hits: 0, misses: 1, dirtyResets: 0 }),
    dumpToFile: async (p) => p,
    close: async () => {},
    ...overrides,
  };
}

function makeFakeStore() {
  const data = new Map();
  return {
    append(name, rows, meta = {}) {
      const list = data.get(name) || [];
      let written = 0;
      for (const r of rows) { list.push({ _id: String(list.length + 1), _run: meta.run ?? null, _step: meta.step ?? null, ...r }); written++; }
      data.set(name, list);
      return { written };
    },
    upsert(name, key, rows, meta = {}) {
      const list = data.get(name) || [];
      let written = 0, merged = 0;
      for (const r of rows) {
        const i = list.findIndex((x) => x[key] === r[key]);
        // 与真实 store.upsert 对齐：finalizeRow 每次写入都刷新 _run/_step 元信息
        if (i >= 0) { list[i] = { ...list[i], ...r, _run: meta.run ?? null, _step: meta.step ?? null }; merged++; } else { list.push({ _run: meta.run ?? null, _step: meta.step ?? null, ...r }); written++; }
      }
      data.set(name, list);
      return { written, merged };
    },
    read: (name) => data.get(name) || [],
    clear: (name) => data.delete(name),
    query: (name, opts = {}) => {
      let rows = data.get(name) || [];
      if (opts.where) rows = rows.filter(() => true);
      return rows;
    },
    _data: data,
  };
}

function makeFakeRecorder() {
  return {
    runId: 'run-20261027-000000-abcd',
    dir: '/tmp/fake-run',
    get jsonPath() { return '/tmp/fake-run.json'; },
    startStep(type, target) { return { end() {} }; },
    addAssertion() {},
    addNetworkEvent() {},
    addRollback() {},
    setContextLayers() {},
    attachScreenshot() {},
    trackPending() {},
    finish() {},
  };
}

function makeCtx(overrides = {}) {
  const device = overrides.device || makeFakeDevice();
  const ctx = {
    device,
    recorder: overrides.recorder !== undefined ? overrides.recorder : makeFakeRecorder(),
    store: overrides.store !== undefined ? overrides.store : makeFakeStore(),
    vars: new Map(),
    opts: { yes: true, timeoutMs: 60000, vlmLocate: false, freshLocate: false, rollback: 'on', ...(overrides.opts || {}) },
    secretCalls: [],
    mcp: overrides.mcp ?? null,
    confirm: overrides.confirm ?? null,
    chat: overrides.chat ?? null,
    platform: overrides.platform ?? { name: 'android' },
    vlm: null,
    runStartMs: Date.now(),
    currentStepIndex: 0,
    assertions: [],
  };
  return ctx;
}

function getContent(toolResult) {
  return JSON.parse(toolResult.content.find((c) => c.type === 'text').text);
}

// —— 注册表完整性（§10 清单逐一断言） ——
describe('tools registry', () => {
  const ctx = makeCtx();
  const tools = buildTools(ctx);
  const names = new Set(tools.map((t) => t.name));

  test('§10 清单 + 场景工具 + 基础工具逐一存在（26 契约 + auto_flow/web_form_flow + 基础 4）', () => {
    for (const name of EXPECTED_TOOLS) {
      assert.ok(names.has(name), `缺少工具: ${name}`);
    }
    assert.equal(EXPECTED_TOOLS.length, 41, '感知5+操作9+环境6+数据扩展6+场景2（auto_flow/web_form_flow）+基础4（get_time/random/uuid/calc）+Web能力9（hover/dialog/pages/upload/download/viewport/route/storage_state/frames）');
  });

  test('每个工具都有 name/label/description/parameters/execute', () => {
    for (const t of tools) {
      assert.equal(typeof t.name, 'string');
      assert.ok(t.label);
      assert.ok(t.description);
      assert.ok(t.parameters, `${t.name} 缺 parameters schema`);
      assert.equal(typeof t.execute, 'function');
    }
  });

  test('MCP 桥为空时无 MCP 工具、缺桥不崩', () => {
    assert.equal(tools.filter((t) => t.name.includes('__')).length, 0);
  });
});

// —— 主链路 1：tap 成功 / 定位失败回退 ——
describe('action tools', () => {
  // —— 坐标点击（allowCoords 逃生口）：只在引擎专用工具面，模型侧不可见 ——
  test('point_tap 不进契约工具面（模型仍禁止像素坐标，2026-09-24 裁定）', () => {
    const ctx = makeCtx();
    const names = buildTools(ctx).map((t) => t.name);
    assert.ok(!names.includes('point_tap'), 'buildTools 不应含引擎专用工具');
    assert.ok(!EXPECTED_TOOLS.includes('point_tap'), 'point_tap 不在契约清单');
    assert.deepEqual(buildEngineTools(ctx).map((t) => t.name), ['point_tap'], '引擎工具面只有 point_tap');
  });

  test('point_tap：跳过定位直点坐标，locate.strategy=coords', async () => {
    const device = makeFakeDevice();
    const calls = [];
    device.tap = async (b) => { calls.push(b); return { ok: true, latencyMs: 7, error: null }; };
    let located = 0;
    device.locate = async () => { located++; return { ok: true, bounds: [0, 0, 1, 1] }; };
    const ctx = makeCtx({ device });
    const pt = buildEngineTools(ctx).find((t) => t.name === 'point_tap');
    const body = getContent(await pt.execute('id1', { x: 405, y: 2115 }, undefined, undefined, {}));
    assert.equal(body.ok, true);
    assert.equal(body.strategy, 'coords');
    assert.deepEqual(body.center, [405, 2115]);
    assert.deepEqual(calls, [[405, 2115]], '直接把坐标交给 device.tap');
    assert.equal(located, 0, '坐标步不做语义定位');
  });

  test('point_tap：设备 tap 失败时透传错误（不静默成功）', async () => {
    const device = makeFakeDevice();
    device.tap = async () => ({ ok: false, latencyMs: 1, error: 'adb 命令超时' });
    const ctx = makeCtx({ device });
    const pt = buildEngineTools(ctx).find((t) => t.name === 'point_tap');
    const r = await pt.execute('id1', { x: 1, y: 2 }, undefined, undefined, {});
    assert.equal(getContent(r).ok, false);
    assert.equal(r.details.locate.strategy, 'coords');
    assert.equal(r.details.locate.error, 'adb 命令超时');
  });

  test('tap 成功：定位 → 点击，返回策略与 bounds', async () => {
    const device = makeFakeDevice();
    const calls = [];
    device.tap = async (b) => { calls.push(b); return { ok: true, latencyMs: 42, error: null }; };
    const ctx = makeCtx({ device });
    const tap = buildTools(ctx).find((t) => t.name === 'tap');
    const r = await tap.execute('id1', { target: '电子相册' }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, true);
    assert.equal(body.strategy, 'exact_text');
    assert.deepEqual(body.bounds, [512, 760, 704, 880]);
    assert.equal(body.latencyMs, 42);
    assert.equal(calls.length, 1);
  });

  test('tap 定位失败：LOCATE_MISS + 补救建议，不点击', async () => {
    const device = makeFakeDevice({
      locate: async () => ({ ok: false, bounds: null, center: null, strategy: '', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: '未命中' }),
    });
    let tapped = 0;
    device.tap = async () => { tapped++; return { ok: true, latencyMs: 1, error: null }; };
    const ctx = makeCtx({ device });
    const tap = buildTools(ctx).find((t) => t.name === 'tap');
    const r = await tap.execute('id1', { target: '不存在的东西' }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'LOCATE_MISS');
    assert.ok(body.hint.includes('uitree'));
    assert.equal(tapped, 0, '定位失败不应点击');
  });

  test('tap 定位失败：details.locateCode 透传结构化原因，code 锚仍为 LOCATE_MISS', async () => {
    const device = makeFakeDevice({
      locate: async () => ({ ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: '获取 UI 树失败: uia2 busy', code: 'TREE_UNAVAILABLE' }),
    });
    const ctx = makeCtx({ device });
    const tap = buildTools(ctx).find((t) => t.name === 'tap');
    const r = await tap.execute('id1', { target: '确认' }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.code, 'LOCATE_MISS', '模型可见的 code 锚不变');
    assert.equal(r.details.code, 'LOCATE_MISS', 'run-loop 的 isLocateMiss 锚不变');
    assert.equal(r.details.locateCode, 'TREE_UNAVAILABLE', '结构化原因必须透传到 details');
    assert.match(r.details.error, /uia2 busy/, '降级 prompt 应拿得到具体错误');
  });

  test('input 前置定位并回读', async () => {
    const ctx = makeCtx();
    const input = buildTools(ctx).find((t) => t.name === 'input');
    const r = await input.execute('id1', { target: '搜索框', value: '你好 world' }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, true);
    assert.equal(body.readBack, '你好 world');
    // 正常回读：不应带 verified:false / strategy（不污染模型上下文）
    assert.equal(body.verified, undefined, '正常回读不带 verified:false');
    assert.equal(body.strategy, undefined, '正常回读不带 strategy');
    assert.equal(r.details.verified, true);
  });

  test('input 焦点兜底：ok=true 但必须让模型看到 verified=false', async () => {
    // uni-app WebView：树里读不到文字，ok=true 全靠焦点证据。
    // 不透传 verified/strategy 的话，模型看到 {ok:true, readBack:""} 无法区分
    // "读到了且一致"与"什么都没读到"。
    const ctx = makeCtx({
      device: makeFakeDevice({
        inputText: async () => ({ ok: true, readBack: '', verified: false, error: null, strategy: 'focus-readback-fallback' }),
      }),
    });
    const input = buildTools(ctx).find((t) => t.name === 'input');
    const r = await input.execute('id1', { target: '搜索框', value: '中文' }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, true);
    assert.equal(body.readBack, '');
    assert.equal(body.verified, false, '焦点兜底必须让模型看到未核实');
    assert.equal(body.strategy, 'focus-readback-fallback');
    assert.equal(r.details.verified, false, 'details 也要带，供报告/诊断');
    assert.equal(r.details.strategy, 'focus-readback-fallback');
  });

  test('key 校验按键名', async () => {
    const ctx = makeCtx();
    const key = buildTools(ctx).find((t) => t.name === 'key');
    const bad = await key.execute('id1', { name: 'menu' }, undefined, undefined, {});
    assert.equal(getContent(bad).ok, false);
    const good = await key.execute('id1', { name: 'back' }, undefined, undefined, {});
    assert.equal(getContent(good).ok, true);
  });

  test('小程序 launch：合法页面路径原样透传，clean 不触发 Android 弹窗与前台检查', async () => {
    const calls = [];
    const device = makeFakeDevice({
      launch: async (target) => { calls.push(['launch', target]); return { ok: true, error: null }; },
      foreground: async () => { calls.push(['foreground']); throw new Error('不得调用 Android 前台检查'); },
    });
    const ctx = makeCtx({ device });
    ctx.platform = { name: 'miniprogram', systemDialogPackagePattern: null };
    const launch = buildTools(ctx).find((tool) => tool.name === 'launch');
    const result = await launch.execute('id1', { appId: 'pages/home/home', clean: true }, undefined, undefined, {});
    assert.equal(getContent(result).ok, true);
    assert.deepEqual(calls, [['launch', 'pages/home/home']]);
    const nested = await launch.execute('id1', { appId: 'packageA/foo/index' }, undefined, undefined, {});
    assert.equal(getContent(nested).ok, true, '不含字面 pages/ 的分包路径应允许');
    assert.deepEqual(calls.at(-1), ['launch', 'packageA/foo/index']);
  });

  test('小程序 key/launch 工具描述按平台对齐，不误导为 Android 语义', () => {
    const ctx = makeCtx({ device: makeFakeDevice() });
    ctx.platform = { name: 'miniprogram', systemDialogPackagePattern: null };
    const tools = buildTools(ctx);
    const key = tools.find((tool) => tool.name === 'key');
    const launch = tools.find((tool) => tool.name === 'launch');
    assert.match(key.description, /返回上一页/);
    assert.match(key.description, /home\/recent 不支持/);
    assert.doesNotMatch(key.description, /按系统键/);
    assert.match(launch.description, /页面路径/);
    assert.doesNotMatch(launch.description, /冷启动应用/);
  });

  test('小程序 launch：Android 包名和非法路径在触达设备前拦截', async () => {
    let launches = 0;
    const device = makeFakeDevice({ launch: async () => { launches++; return { ok: true }; } });
    const ctx = makeCtx({ device });
    ctx.platform = { name: 'miniprogram', systemDialogPackagePattern: null };
    const launch = buildTools(ctx).find((tool) => tool.name === 'launch');
    for (const target of ['com.example.app', '../pages/home/home', 'pages/home/home;rm']) {
      const result = await launch.execute('id1', { appId: target }, undefined, undefined, {});
      assert.equal(getContent(result).ok, false);
      assert.match(getContent(result).error, /页面路径/);
    }
    assert.equal(launches, 0);
  });

  test('小程序点按与 point_tap 跳过 Android 弹窗/前台预检', async () => {
    let foregroundCalls = 0;
    const device = makeFakeDevice({
      foreground: async () => { foregroundCalls++; return { package: 'miniprogram', activity: 'pages/home/home' }; },
    });
    const ctx = makeCtx({ device });
    ctx.platform = { name: 'miniprogram', systemDialogPackagePattern: null };
    const tap = buildTools(ctx).find((tool) => tool.name === 'tap');
    const pointTap = buildEngineTools(ctx).find((tool) => tool.name === 'point_tap');
    assert.equal(getContent(await tap.execute('id1', { target: '电子相册' }, undefined, undefined, {})).ok, true);
    assert.equal(getContent(await pointTap.execute('id2', { x: 1, y: 2 }, undefined, undefined, {})).ok, true);
    assert.equal(foregroundCalls, 0);
  });

  test('cleanLaunchPopups 在小程序平台完全不读取 Android 前台', async () => {
    const { cleanLaunchPopups } = await import('../src/tools/action.js');
    let foregroundCalls = 0;
    const ctx = { platform: { name: 'miniprogram', systemDialogPackagePattern: null } };
    const device = { foreground: async () => { foregroundCalls++; return { package: 'miniprogram' }; } };
    await cleanLaunchPopups(ctx, device);
    assert.equal(foregroundCalls, 0);
  });
});

// —— 主链路 2：data_extract ui 模式（零模型调用） ——
describe('data tools', () => {
  test('ui 模式：容器 + 字段提取，写数据集与变量表', async () => {
    const device = makeFakeDevice();
    device.dumpTree = async () => ({
      nodes: [makeNode(0, 'page', 'android.widget.FrameLayout', '', [0, 0, 720, 1280], true, '', [
        makeNode(1, 'card1', 'android.view.ViewGroup', '', [0, 0, 720, 200], true, '', [
          makeNode(2, '春游', 'android.widget.TextView', '', [0, 0, 300, 60]),
          makeNode(3, '2025-09-16', 'android.widget.TextView', '', [0, 60, 300, 120]),
        ]),
        makeNode(4, 'card2', 'android.view.ViewGroup', '', [0, 200, 720, 400], true, '', [
          makeNode(5, '秋游', 'android.widget.TextView', '', [0, 200, 300, 260]),
          makeNode(6, '2025-10-01', 'android.widget.TextView', '', [0, 260, 300, 320]),
        ]),
      ])],
      hash: 'h1', dumpMs: 2, fromCache: false,
    });
    const store = makeFakeStore();
    const ctx = makeCtx({ device, store });
    const tool = buildTools(ctx).find((t) => t.name === 'data_extract');
    const r = await tool.execute('id1', {
      name: 'album_list', mode: 'ui', container: 'class=android.view.ViewGroup',
      fields: [
        { name: 'album_name', from: 'text', selector: 'index=0' },
        { name: 'album_date', from: 'text', selector: 'index=1' },
      ],
    }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, true);
    assert.equal(body.count, 2);
    assert.deepEqual(body.sample[0], { album_name: '春游', album_date: '2025-09-16' });
    assert.equal(store.read('album_list').length, 2);
    assert.deepEqual(ctx.vars.get('album_list')[0], { album_name: '春游', album_date: '2025-09-16' });
  });

  test('ai 模式：注入 chat mock，JSON 容错', async () => {
    const ctx = makeCtx({
      chat: async () => '```json\n[{"name": "相册A", "price": 1}]\n```',
    });
    const tool = buildTools(ctx).find((t) => t.name === 'data_extract');
    const r = await tool.execute('id1', { mode: 'ai', query: '返回 {name: string, price: number}[]' }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, true);
    assert.deepEqual(body.sample[0], { name: '相册A', price: 1 });
  });

  test('data_query 委托 store', async () => {
    const store = makeFakeStore();
    store.append('t', [{ a: 1 }, { a: 2 }]);
    const ctx = makeCtx({ store });
    const tool = buildTools(ctx).find((t) => t.name === 'data_query');
    const r = await tool.execute('id1', { name: 't' }, undefined, undefined, {});
    assert.equal(getContent(r).count, 2);
  });

  // —— M1 验收实锤回归：data_store clear+rows 静默丢 rows（第 3 轮致败主因）——
  test('data_store clear+rows＝替换语义：先清空再写入，不得只清不写', async () => {
    const store = makeFakeStore();
    store.append('web_search_rust', [{ title: '旧脏行', author: null }]);
    const ctx = makeCtx({ store });
    const tool = buildTools(ctx).find((t) => t.name === 'data_store');
    const rows = [{ title: 'Rust 入门', author: '甲' }, { title: 'Rust 进阶', author: '乙' }, { title: 'Rust 实战', author: '丙' }];
    const r = await tool.execute('id1', { name: 'web_search_rust', action: 'clear', rows }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, true);
    assert.equal(body.written, 3, '携 rows 必须真实写入');
    const stored = store.read('web_search_rust');
    assert.equal(stored.length, 3, '旧行被清、新行落库（替换）');
    assert.deepEqual(stored.map((x) => x.title), ['Rust 入门', 'Rust 进阶', 'Rust 实战']);
    assert.equal(ctx.datasetWrites.get('web_search_rust'), 3, '留痕计数=回读现状');
  });

  test('data_store 纯 clear（无 rows）保持原语义：清空且留痕 0', async () => {
    const store = makeFakeStore();
    store.append('t', [{ a: 1 }]);
    const ctx = makeCtx({ store });
    const tool = buildTools(ctx).find((t) => t.name === 'data_store');
    const r = await tool.execute('id1', { name: 't', action: 'clear' }, undefined, undefined, {});
    assert.equal(getContent(r).ok, true);
    assert.equal(store.read('t').length, 0);
    assert.equal(ctx.datasetWrites.get('t'), 0);
  });

  test('data_store clear+空 rows 数组＝纯 clear（不误写）', async () => {
    const store = makeFakeStore();
    store.append('t', [{ a: 1 }]);
    const ctx = makeCtx({ store });
    const tool = buildTools(ctx).find((t) => t.name === 'data_store');
    const r = await tool.execute('id1', { name: 't', action: 'clear', rows: [] }, undefined, undefined, {});
    assert.equal(getContent(r).ok, true);
    assert.equal(store.read('t').length, 0);
    assert.equal(ctx.datasetWrites.get('t'), 0);
  });

  test('secret_get 记账 ctx.secretCalls（§19.7）', async () => {
    const ctx = makeCtx();
    const tool = buildTools(ctx).find((t) => t.name === 'secret_get');
    const r = await tool.execute('id1', { provider: 'vault', key: 'password' }, undefined, undefined, {});
    assert.equal(ctx.secretCalls.length, 1);
    assert.deepEqual(ctx.secretCalls[0], { tool: 'secret_get', provider: 'vault', key: 'password', stepIndex: 0 });
    // 无凭据文件时返回 SECRET_UNAVAILABLE（值绝不硬编码）
    const body = getContent(r);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'SECRET_UNAVAILABLE');
  });

  test('test_account：读 ASK_TEST_ACCOUNTS，非密级不走确认闸', async () => {
    const old = process.env.ASK_TEST_ACCOUNTS;
    process.env.ASK_TEST_ACCOUNTS = JSON.stringify({ juejin: { phone: '13800000000' } });
    try {
      let confirmCalls = 0;
      const ctx = makeCtx({ opts: { yes: false }, confirm: async () => { confirmCalls++; return false; } });
      const tool = buildTools(ctx).find((t) => t.name === 'test_account');
      assert.ok(tool, 'test_account 应注册');
      const r = await tool.execute('id1', { key: 'juejin' }, undefined, undefined, {});
      const body = getContent(r);
      assert.equal(body.ok, true);
      assert.equal(body.accounts.phone, '13800000000');
      assert.equal(confirmCalls, 0, '非密级不走确认闸');
      assert.equal(ctx.secretCalls.length, 0);
    } finally {
      if (old === undefined) delete process.env.ASK_TEST_ACCOUNTS; else process.env.ASK_TEST_ACCOUNTS = old;
    }
  });

  // —— R1 回归：datasetWrites 留痕口径 = 本 run 写入行（与断言样本同口径） ——
  test('data_extract：旧 run 已有 7 行、本 run 提取 0 行 → 留痕计数 0（不记全量）', async () => {
    const store = makeFakeStore();
    store.append('hotlist', Array.from({ length: 7 }, (_, i) => ({ title: `旧数据${i}` })), { run: 'run-old' });
    const device = makeFakeDevice({ dumpTree: async () => ({ nodes: [], hash: 'h-empty', dumpMs: 1, fromCache: false }) });
    const ctx = makeCtx({ device, store });
    const tool = buildTools(ctx).find((t) => t.name === 'data_extract');
    const r = await tool.execute('id1', { name: 'hotlist', mode: 'ui', fields: [{ name: 'title', selector: 'text=不存在' }] }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.count, 0);
    assert.equal(body.written, 0);
    assert.equal(ctx.datasetWrites.get('hotlist'), 0, '本 run 无写入如实记 0，不得回读全量 7');
  });

  test('data_store append：留痕按本 run 累计，不混入旧 run 行数', async () => {
    const store = makeFakeStore();
    store.append('t', [{ a: 0 }, { a: 9 }], { run: 'run-old' });
    const ctx = makeCtx({ store });
    const tool = buildTools(ctx).find((t) => t.name === 'data_store');
    await tool.execute('id1', { name: 't', rows: [{ a: 1 }] }, undefined, undefined, {});
    assert.equal(ctx.datasetWrites.get('t'), 1, '第一次本 run 写 1 行');
    await tool.execute('id2', { name: 't', rows: [{ a: 2 }, { a: 3 }] }, undefined, undefined, {});
    assert.equal(ctx.datasetWrites.get('t'), 3, '本 run 累计 3 行（store 全量是 5）');
  });

  test('data_store upsert：本 run 已写行被原位合并时留痕不回退成 0', async () => {
    const store = makeFakeStore();
    const ctx = makeCtx({ store });
    const tool = buildTools(ctx).find((t) => t.name === 'data_store');
    await tool.execute('id1', { name: 't', action: 'upsert', key: 'k', rows: [{ k: 'a', v: 1 }] }, undefined, undefined, {});
    assert.equal(ctx.datasetWrites.get('t'), 1);
    // 第二次 upsert 同主键：written=0 merged=1，但该行仍是本 run 写的 → 留痕保持 1
    const r = await tool.execute('id2', { name: 't', action: 'upsert', key: 'k', rows: [{ k: 'a', v: 2 }] }, undefined, undefined, {});
    assert.equal(getContent(r).written, 0);
    assert.equal(ctx.datasetWrites.get('t'), 1, '本 run 写过且仍在库的行不因 merged 归零');
  });

  // —— D4 回归：sms_read 的 sender 过滤参数必须透传到设备层 ——
  test('sms_read：sender/contains 原样透传 device.readSms（schema 声明的参数不得丢弃）', async () => {
    let received = null;
    const device = makeFakeDevice({ readSms: async (params) => { received = params; return { ok: true, messages: [{ address: '10086', body: '验证码 2222' }], error: null }; } });
    const ctx = makeCtx({ device });
    const tool = buildTools(ctx).find((t) => t.name === 'sms_read');
    const r = await tool.execute('id1', { sender: '10086', contains: '2222' }, undefined, undefined, {});
    assert.equal(getContent(r).ok, true);
    assert.equal(received.sender, '10086', 'sender 必须传给设备层');
    assert.equal(received.contains, '2222');
  });

  test('sms_read：设备层忽略 sender 时工具侧兜底过滤，只返回匹配发送方的短信', async () => {
    // 模拟未升级的设备层（G 批接口就绪前）：只按 contains 过滤、无视 sender
    const device = makeFakeDevice({ readSms: async (params) => {
      let msgs = [
        { address: '10010', body: '您的验证码 1111', date: 2 },
        { address: '10086', body: '您的验证码 2222', date: 1 },
      ];
      if (params.contains) msgs = msgs.filter((m) => m.body.includes(params.contains));
      return { ok: true, messages: msgs, error: null };
    } });
    const ctx = makeCtx({ device });
    const tool = buildTools(ctx).find((t) => t.name === 'sms_read');
    const r = await tool.execute('id1', { sender: '10086' }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, true);
    assert.deepEqual(body.messages.map((m) => m.address), ['10086'], 'sender=10086 不得混入 10010 的短信');
  });
});

// —— 主链路 3：wait_idle / env ——
describe('env tools', () => {
    test('wait_element：透传 waitForElement，appeared 映射 ok', async () => {
    let gotSel = null;
    const device = makeFakeDevice();
    device.waitForElement = async (sel, o) => { gotSel = sel; return { appeared: true, dumps: 2, matched: sel }; };
    const ctx = makeCtx({ device });
    const tool = buildTools(ctx).find((t) => t.name === 'wait_element');
    assert.ok(tool, 'wait_element 已注册');
    const r = await tool.execute('id', { selector: 'text=热榜', timeoutMs: 5000 }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(gotSel, 'text=热榜');
    assert.equal(body.ok, true);
    assert.equal(body.appeared, true);
    assert.equal(body.dumps, 2);
  });
test('wait_idle 用树 hash 静默判定（参数透传门面）', async () => {
    const seen = [];
    const device = makeFakeDevice();
    device.waitIdle = async (o) => { seen.push(o); return { stable: true, dumps: 2 }; };
    const ctx = makeCtx({ device });
    const tool = buildTools(ctx).find((t) => t.name === 'wait_idle');
    const r = await tool.execute('id1', { timeoutMs: 15000 }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, true);
    assert.equal(body.stable, true);
    assert.equal(seen[0].quiet, 2, '默认 quiet=2（§10）');
    assert.equal(seen[0].intervalMs, undefined, '间隔改用门面默认（200ms，§16 优化：原 600ms 每次多等约 0.4s）');
    assert.equal(seen[0].timeoutMs, 15000);
  });

  test('wait_idle 未稳定时必须返回 ok:false 而不是包装成成功', async () => {
    const device = makeFakeDevice();
    device.waitIdle = async () => ({ stable: false, dumps: 3 });
    const ctx = makeCtx({ device });
    const tool = buildTools(ctx).find((t) => t.name === 'wait_idle');
    const r = await tool.execute('id1', { timeoutMs: 500 }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'WAIT_IDLE_TIMEOUT');
    assert.match(body.error, /未在 500ms 内稳定/);
    assert.equal(r.details.ok, false);
  });

  test('net_profile 校验档位并记账', async () => {
    const events = [];
    const recorder = makeFakeRecorder();
    recorder.addNetworkEvent = (e) => events.push(e);
    const ctx = makeCtx({ recorder });
    const tool = buildTools(ctx).find((t) => t.name === 'net_profile');
    const bad = await tool.execute('id1', { profile: '5.5g' }, undefined, undefined, {});
    assert.equal(getContent(bad).ok, false);
    const good = await tool.execute('id1', { profile: '3g' }, undefined, undefined, {});
    assert.equal(getContent(good).ok, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].profile, '3g');
  });

  test('assert_no_crash 结果进 ctx.assertions', async () => {
    const ctx = makeCtx();
    const tool = buildTools(ctx).find((t) => t.name === 'assert_no_crash');
    const r = await tool.execute('id1', { expectedPackage: 'com.example.app' }, undefined, undefined, {});
    assert.equal(getContent(r).passed, true);
    assert.equal(ctx.assertions.length, 1);
  });
});

// —— screen 工具返回图片 ——
describe('perception tools', () => {
  test('screen 返回 image + 前台 + 分辨率', async () => {
    const ctx = makeCtx();
    const tool = buildTools(ctx).find((t) => t.name === 'screen');
    const r = await tool.execute('id1', {}, undefined, undefined, {});
    const img = r.content.find((c) => c.type === 'image');
    assert.ok(img, '包含图片内容');
    assert.equal(img.mimeType, 'image/png');
    const meta = JSON.parse(r.content.find((c) => c.type === 'text').text);
    assert.deepEqual(meta.size, { w: 720, h: 1280 });
    assert.equal(meta.foreground.package, 'com.example.app');
  });

  test('uitree 支持 clickableOnly 过滤与截断', async () => {
    const ctx = makeCtx();
    const tool = buildTools(ctx).find((t) => t.name === 'uitree');
    const r = await tool.execute('id1', { clickableOnly: true, maxNodes: 10 }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, true);
    assert.ok(body.nodes.every((n) => n.clickable));
  });

  test('locate 走坐标缓存 upsert（§1.5，新键=步骤身份）', async () => {
    const store = makeFakeStore();
    const ctx = makeCtx({ store });
    ctx.currentStepKey = { caseId: 'c1', stepIndex: 3 };
    ctx.locateOrdinal = 0;
    const tool = buildTools(ctx).find((t) => t.name === 'locate');
    const r = await tool.execute('id1', { target: '电子相册' }, undefined, undefined, {});
    const body = getContent(r);
    assert.equal(body.ok, true);
    await ctx.locateWithCache.flush(); // 攒批写盘后断言
    const rows = store.read('locate_cache');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, 'c1::3::0::电子相册', '新键 = caseId::stepIndex::locateOrdinal::target');
    assert.deepEqual(rows[0].bounds, [512, 760, 704, 880]);
    assert.equal(rows[0].caseId, 'c1');
    assert.equal(rows[0].locateOrdinal, 0);
  });

  test('动作工具（tap/long_press/input）也走坐标缓存，不再绕过（真机验证：曾致命中率仅 3%）', async () => {
    const store = makeFakeStore();
    const ctx = makeCtx({ store });
    // 模拟"同一步骤内重跑"：步骤身份固定、ordinal 归零 → 第二次应命中 hint
    ctx.currentStepKey = { caseId: 'c1', stepIndex: 0 };
    const tools = buildTools(ctx);
    let locateCalls = 0;
    let lastHints = null;
    ctx.device.locate = async (target, hints) => {
      locateCalls++;
      lastHints = hints;
      return { ok: true, bounds: [512, 760, 704, 880], center: [608, 820], strategy: hints?.hintBounds ? 'cache' : 'exact_text', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: { text: '电子相册', resourceId: '', contentDesc: '', cls: 'C', clickable: true }, error: null };
    };
    const tap = tools.find((t) => t.name === 'tap');
    ctx.locateOrdinal = 0;
    await tap.execute('id1', { target: '电子相册' }, undefined, undefined, {});
    ctx.locateOrdinal = 0;   // 重跑同一步骤，ordinal 归零 → 键相同 → 命中
    await tap.execute('id2', { target: '电子相册' }, undefined, undefined, {});
    assert.equal(locateCalls, 2);
    assert.ok(lastHints.hintBounds, '【关键】同一步骤重跑时应带上缓存 hint');
    assert.deepEqual(lastHints.hintBounds, [512, 760, 704, 880]);
  });

  test('locate 与 tap 共享同一缓存实例（ctx.locateWithCache）', async () => {
    const store = makeFakeStore();
    const ctx = makeCtx({ store });
    buildTools(ctx);
    assert.equal(typeof ctx.locateWithCache, 'function', 'buildTools 应注入共享定位函数');
  });

  test('flattenNodes 深度优先 + matchSelector', () => {
    const tree = [makeNode(0, 'a', 'C1', '', [0, 0, 1, 1], true, '', [makeNode(1, 'b', 'C2', 'r:id/1', [0, 1, 2, 2])])];
    const flat = flattenNodes(tree);
    assert.equal(flat.length, 2);
    assert.equal(matchSelector(flat[1], 'text=b'), true);
    assert.equal(matchSelector(flat[1], 'resourceId=r:id/1'), true);
    assert.equal(matchSelector(flat[0], 'class=C1'), true);
    assert.equal(matchSelector(flat[0], 'text=z'), false);
  });
});

// —— ai.js 单测（mock fetch，不真连） ——
describe('ai helper', () => {
  test('repairJson：剥围栏/截大括号/尾逗号', () => {
    assert.deepEqual(repairJson('```json\n[{"a":1},]\n```'), [{ a: 1 }]);
    assert.deepEqual(repairJson('前置说明 {"a": {"b": 2}} 后缀'), { a: { b: 2 } });
  });

  test('createChatClient 注入 fetchImpl（不真连）', async () => {
    let called = 0;
    const chat = createChatClient({
      url: 'https://mock.api/v1', key: 'k', model: 'm',
      fetchImpl: async (url, init) => {
        called++;
        assert.equal(url, 'https://mock.api/v1/chat/completions');
        assert.ok(init.headers.authorization.includes('k'));
        return { ok: true, json: async () => ({ choices: [{ message: { content: '{"ok":1}' } }] }) };
      },
    });
    const text = await chat('hi');
    assert.equal(text, '{"ok":1}');
    assert.equal(called, 1);
  });

  test('extractJson 失败重试 1 次后标 partial', async () => {
    let n = 0;
    const chat = async () => { n++; return n === 1 ? '不是JSON' : '[{"v":2}]'; };
    const r = await extractJson(chat, 'q');
    assert.equal(r.partial, false);
    assert.deepEqual(r.data, [{ v: 2 }]);
    const chat2 = async () => '仍然不是JSON';
    const r2 = await extractJson(chat2, 'q');
    assert.equal(r2.partial, true);
    assert.equal(r2.data, null);
  });
});

// —— path 冒烟：recorder 契约形状 ——
describe('contract shapes', () => {
  test('recorder 步骤 handle.end 契约', async () => {
    const ended = [];
    const recorder = {
      ...makeFakeRecorder(),
      startStep(type, target) { return { end(o = {}) { ended.push({ type, target, ...o }); } }; },
    };
    const ctx = makeCtx({ recorder });
    const tool = buildTools(ctx).find((t) => t.name === 'terminate');
    const r = await tool.execute('id1', { packageName: 'com.x' }, undefined, undefined, {});
    // 断言被测对象本身：terminate 结果形状 + 记账链路
    const body = JSON.parse(r.content[0].text);
    assert.equal(body.ok, true);
    assert.deepEqual(ended.map((e) => e.type), ['terminate']);
    assert.equal(ended[0].result, 'ok');
  });
});

test('net_profile 工具切网后 ctx.stateMutations 有记录（§2.6）', async () => {
  const ctx = makeCtx({});
  ctx.stateMutations = [];
  const tool = buildTools(ctx).find((t) => t.name === 'net_profile');
  await tool.execute('id1', { profile: '2g' }, undefined, undefined, {});
  assert.equal(ctx.stateMutations.length, 1);
  assert.equal(ctx.stateMutations[0].to, '2g');
  assert.equal(ctx.stateMutations[0].kind, 'net');
});

test('net_profile：记账失败（netStatus 抛错）→ 告警 + addRollback，不静默', async () => {
  const rollbacks = [];
  const warns = [];
  const device = makeFakeDevice();
  // 同步抛错：recordNetMutation 内 `netStatus().catch(...)` 只吞异步 reject，
  // 同步抛错才能让记账失败真正冒泡到消费点的 catch，触发告警与 addRollback
  device.netStatus = () => { throw new Error('net status boom'); };
  const recorder = { ...makeFakeRecorder(), addRollback: (r) => rollbacks.push(r) };
  const ctx = makeCtx({ device, recorder });
  ctx.stateMutations = [];
  const origWarn = console.warn;
  console.warn = (m) => warns.push(String(m));
  try {
    const tool = buildTools(ctx).find((t) => t.name === 'net_profile');
    await tool.execute('id1', { profile: '2g' }, undefined, undefined, {});
  } finally {
    console.warn = origWarn;
  }
  assert.equal(rollbacks.length, 1, '记账失败应记 rollback');
  assert.match(rollbacks[0].reason, /记账|netStatus/);
  assert.ok(warns.some((m) => /记账/.test(m)), '记账失败应显式告警，不静默');
});

test('tap 无弹窗时不误触授权按钮（弹窗检查零副作用）', async () => {
  const store = makeFakeStore();
  const ctx = makeCtx({ store });
  ctx.opts = { yes: true };
  let allowTouched = false;
  ctx.device.foreground = async () => ({ package: 'com.droidcust', activity: 'Main' });
  ctx.device.dumpTree = async () => ({ nodes: [], hash: 'h', dumpMs: 1, fromCache: false });
  const origLocate = ctx.device.locate;
  ctx.device.locate = async (t) => { if (t === '允许' || t === '始终允许') allowTouched = true; return origLocate(t); };
  const tap = buildTools(ctx).find((t) => t.name === 'tap');
  const r = await tap.execute('id1', { target: '首页' }, undefined, undefined, {});
  assert.equal(allowTouched, false, '无弹窗时不应触碰授权按钮');
  const body = JSON.parse(r.content[0].text);
  assert.equal(body.ok, true, '正常点击仍成功');
});

test('tap 遇系统弹窗：先关闭弹窗，再执行原点击', async () => {
  const store = makeFakeStore();
  const ctx = makeCtx({ store });
  ctx.opts = { yes: true };
  let fgCalls = 0;
  let dismissTapped = null;
  ctx.device.foreground = async () => {
    fgCalls++;
    return fgCalls === 1
      ? { package: 'com.google.android.permissioncontroller', activity: 'GrantPermissionsActivity' }
      : { package: 'com.droidcust', activity: 'Main' };
  };
  ctx.device.dumpTree = async () => ({ nodes: [], hash: 'h', dumpMs: 1, fromCache: false });
  // locate：只有"允许"命中弹窗按钮；其余（含 dismissDialog 先试的"始终允许"）都不命中，
  // 从而走优先级链到"允许"（避免测试桩因默认 locate 返回 bounds 而假命中）
  ctx.device.locate = async (t) => (t === '允许'
    ? { ok: true, bounds: [0, 0, 10, 10], center: [5, 5], strategy: 'exact_text', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: null }
    : { ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: '未命中' });
  ctx.device.tap = async (b) => { dismissTapped = b; return { ok: true, latencyMs: 1, error: null }; };
  const tool = buildTools(ctx).find((t) => t.name === 'tap');
  await tool.execute('id1', { target: '电子相册' }, undefined, undefined, {});
  assert.deepEqual(dismissTapped, [0, 0, 10, 10], '应先点"允许"关闭弹窗');
});

test('scroll 工具 until=edge：走边界跳转（不传 distancePct）', async () => {
  const ctx = makeCtx({});
  ctx.opts = { yes: true };
  const seen = [];
  ctx.device.scroll = async (dir, o) => { seen.push({ dir, o }); return { scrolls: o.max ?? 5, changed: true }; };
  const tool = buildTools(ctx).find((t) => t.name === 'scroll');
  const r = await tool.execute('id1', { direction: 'down', until: 'edge' }, undefined, undefined, {});
  const body = JSON.parse(r.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].dir, 'down');
  assert.equal(seen[0].o.max, 20, 'until 时 max 默认 20');
});

test('scroll 工具 distancePct：透传给 device.scroll', async () => {
  const ctx = makeCtx({});
  ctx.opts = { yes: true };
  let captured = null;
  ctx.device.scroll = async (dir, o) => { captured = { dir, o }; return { scrolls: 1, changed: true }; };
  const tool = buildTools(ctx).find((t) => t.name === 'scroll');
  await tool.execute('id1', { direction: 'down', distancePct: 75 }, undefined, undefined, {});
  assert.equal(captured.o.distancePct, 75);
});

test('buildCacheKey：caseId::stepIndex::locateOrdinal::target（§2.1 评审 C1 重设计）', async () => {
  const { buildCacheKey } = await import('../src/tools/locate-cache.js');
  assert.equal(
    buildCacheKey({ caseId: 's2-profile', stepIndex: 3, locateOrdinal: 0, target: '热榜' }),
    's2-profile::3::0::热榜',
  );
});

test('locate 用步骤身份做键：连续两次同 target 得到两行不同键（ordinal 递增）', async () => {
  const store = makeFakeStore();
  const ctx = makeCtx({ store });
  ctx.currentStepKey = { caseId: 'c1', stepIndex: 0 };
  ctx.locateOrdinal = 0;
  const locate = buildTools(ctx).find((t) => t.name === 'locate');
  await locate.execute('a', { target: '热榜' }, undefined, undefined, {});
  await locate.execute('b', { target: '热榜' }, undefined, undefined, {});
  await ctx.locateWithCache.flush(); // 攒批写盘后断言
  const rows = store.read('locate_cache');
  assert.equal(rows.length, 2, '两次定位应两行（不互相覆盖）');
  assert.notEqual(rows[0].key, rows[1].key);
  assert.ok(rows[0].key.includes('c1::0::0::热榜'), `第一行键应为 c1::0::0::热榜，实际 ${rows[0].key}`);
  assert.ok(rows[1].key.includes('c1::0::1::热榜'), `第二行键应为 c1::0::1::热榜，实际 ${rows[1].key}`);
});

test('locate 缓存：screenSize 不一致 → 判 miss（跨设备失效防护）', async () => {
  const store = makeFakeStore();
  // 预置一行：不同分辨率
  store.upsert('locate_cache', 'key', [{
    key: 'c1::0::0::热榜', bounds: [1, 2, 3, 4], identity: { text: '热榜' }, screenSize: { w: 999, h: 999 }, hits: 1, lastHitAt: 1,
  }], {});
  const ctx = makeCtx({ store });
  ctx.currentStepKey = { caseId: 'c1', stepIndex: 0 };
  ctx.locateOrdinal = 0;
  let hintsPassed = 'UNSET';
  const orig = ctx.device.locate;
  ctx.device.locate = async (t, hints) => { hintsPassed = hints?.hintBounds; return orig(t, hints); };
  const locate = buildTools(ctx).find((t) => t.name === 'locate');
  await locate.execute('a', { target: '热榜' }, undefined, undefined, {});
  assert.equal(hintsPassed, null, '分辨率不符时不应传 hint（判 miss）');
});

test('scroll 工具 until=<selector>：透传 scrollUntil，found=false 转 error', async () => {
  const ctx = makeCtx({});
  ctx.opts = { yes: true };
  let captured = null;
  ctx.device.scrollUntil = async (sel, o) => { captured = { sel, o }; return { scrolls: 3, found: true, changed: true }; };
  const tool = buildTools(ctx).find((t) => t.name === 'scroll');
  const r = await tool.execute('id1', { direction: 'down', until: 'text*=搜索', max: 6 }, undefined, undefined, {});
  const body = JSON.parse(r.content[0].text);
  assert.equal(captured.sel, 'text*=搜索');
  assert.equal(captured.o.max, 6);
  assert.equal(body.ok, true);
  assert.equal(body.found, true);
  // found=false → ok:false + error（调用方可区分"到底未见"）
  ctx.device.scrollUntil = async () => ({ scrolls: 12, found: false, changed: true });
  const r2 = await tool.execute('id2', { until: 'text*=不存在' }, undefined, undefined, {});
  const b2 = JSON.parse(r2.content[0].text);
  assert.equal(b2.ok, false);
  assert.match(b2.error, /仍不可见/);
});

test('tap_each_row 工具：参数透传 + maxRounds 交由设备层/profile 兜底 + device 抛错转结构化', async () => {
  const ctx = makeCtx({});
  ctx.opts = { yes: true };
  let captured = null;
  ctx.device.tapEachRow = async (o) => { captured = o; return { rounds: 1, taps: 1, verified: 1, unverified: 0, done: true, bottom: false, error: null, skipped: [] }; };
  const tool = buildTools(ctx).find((t) => t.name === 'tap_each_row');
  await tool.execute('id1', { rows: 're:Q', tap: 'text=opt', verifyColor: '#FF0000' }, undefined, undefined, {});
  // 工具层不钉死 maxRounds：缺省交给设备层（profile 可提供），显式值原样透传
  assert.equal(captured.maxRounds, undefined, '未传时不得覆盖设备层/profile 默认');
  assert.equal(captured.profile, undefined, '未传 profile 时不得注入');
  assert.equal(captured.verifyColor, '#FF0000');
  assert.equal(captured.verify, undefined);
  await tool.execute('id1b', { rows: 're:Q', tap: 'text=opt', maxRounds: 12, profile: 'questionnaire' }, undefined, undefined, {});
  assert.equal(captured.maxRounds, 12, '显式 maxRounds 原样透传');
  assert.equal(captured.profile, 'questionnaire', 'profile 原样透传（按需加载在设备层）');
  // device 抛错（冷启动 getSize 未就绪等）→ ok:false 结构化，不上抛
  ctx.device.tapEachRow = async () => { throw new Error('屏幕尺寸未就绪'); };
  const r = await tool.execute('id2', { rows: 're:Q', tap: 'text=opt' }, undefined, undefined, {});
  const body = JSON.parse(r.content[0].text);
  assert.equal(body.ok, false);
  assert.match(body.error, /屏幕尺寸未就绪/);
});

// —— 视觉形态接 profile（两形态共用 profiles.resolveTiming，缺省值不分叉） ——
test('tap_each_row 视觉形态：未知 profile 报结构化错误（不静默忽略拼写）', async () => {
  const ctx = makeCtx({ chat: async () => '' });
  ctx.modelCfg = { family: 'deepseek' };
  const tool = buildTools(ctx).find((t) => t.name === 'tap_each_row');
  const r = await tool.execute('id1', { profile: 'questinnaire' }, undefined, undefined, {});
  assert.equal(r.details.ok, false);
  assert.match(String(r.details.error), /未知 profile/);
});

test('tap_each_row 视觉形态：合法 profile 通过加载与 strategy 解析（进入主循环前置）', async () => {
  // screenSize 置 null → runVisualAnswer 在 profile 加载/timing 解析之后、首轮截图前
  // 以确定性错误返回；以此证明 profile 接线通路完好。
  const device = makeFakeDevice();
  device.screenSize = async () => null;
  const ctx = makeCtx({ device, chat: async () => '' });
  ctx.modelCfg = { family: 'deepseek' };
  const tool = buildTools(ctx).find((t) => t.name === 'tap_each_row');
  const r = await tool.execute('id1', { profile: 'questionnaire' }, undefined, undefined, {});
  assert.equal(String(r.details.error), 'screenSize 获取失败，无法视觉定位');
});

// —— 模块5：web 拦截文案指引场景工具 + profile.strategy 透传视觉 prompt ——
test('tap_each_row web 平台：拦截文案指引 web_form_flow/auto_flow（不再说"二期交付"）', async () => {
  const { resolvePlatform } = await import('../src/platform/index.js');
  const ctx = makeCtx({ chat: async () => '' });
  ctx.platform = resolvePlatform('web');
  const tool = buildTools(ctx).find((t) => t.name === 'tap_each_row');
  // 视觉/selector 两模式同口径拦截
  for (const params of [{}, { rows: 're:Q', tap: 'text=opt' }]) {
    const r = await tool.execute('id1', params, undefined, undefined, {});
    assert.equal(r.details.ok, false);
    assert.match(String(r.details.error), /web_form_flow/);
    assert.match(String(r.details.error), /auto_flow/);
    assert.ok(!String(r.details.error).includes('二期交付'), '旧文案应已替换');
  }
});

test('tap_each_row 视觉形态：profile.strategy 注入 VLM prompt（questionnaire 预设含护栏话术）', async () => {
  const { encodePng } = await import('../src/image/png.js');
  const pixels = Buffer.alloc(64 * 128 * 3).fill(200);
  const png = encodePng(64, 128, pixels, 2);
  const device = makeFakeDevice();
  device.screencap = async () => ({ buffer: png, size: { w: 64, h: 128 } });
  device.screenSize = async () => ({ w: 64, h: 128 });
  const prompts = [];
  const ctx = makeCtx({ device, chat: async (p) => { prompts.push(p); return '{"done":true}'; } });
  ctx.modelCfg = { name: 'qwen2.5-vl-72b-instruct' };
  const tool = buildTools(ctx).find((t) => t.name === 'tap_each_row');
  const r = await tool.execute('id1', { profile: 'questionnaire', verify: false }, undefined, undefined, {});
  assert.equal(r.details.ok, true);
  assert.equal(r.details.done, true);
  assert.match(prompts[0], /场景策略（必须遵守）/, 'profile.strategy 应注入 prompt');
  assert.match(prompts[0], /先点开触发、待选项展开后再选/, 'questionnaire 预设的下拉护栏话术');
});

// —— 评审发现：BUILTIN 新增 doneTexts 改变既有 tap_each_row 视觉模式 done 判定参考词 ——
// 设计 §5 明文列出 questionnaire.doneTexts:['提交','下一部分','完成']（授权来源），
// §9「不改既有 26 工具行为」与之存在张力。裁定：按 §5 保留新值，此处显式锁定
// 新旧行为对照（无 profile 时旧缺省逐字节不变；有 profile 时按 §5 新值），不再回避声明。
test('tap_each_row 视觉形态：doneTexts 行为对照——无 profile 旧缺省不变，questionnaire 按设计 §5 新值', async () => {
  const { encodePng } = await import('../src/image/png.js');
  const pixels = Buffer.alloc(64 * 128 * 3).fill(200);
  const png = encodePng(64, 128, pixels, 2);
  const device = makeFakeDevice();
  device.screencap = async () => ({ buffer: png, size: { w: 64, h: 128 } });
  device.screenSize = async () => ({ w: 64, h: 128 });
  const prompts = [];
  const ctx = makeCtx({ device, chat: async (p) => { prompts.push(p); return '{"done":true}'; } });
  ctx.modelCfg = { name: 'qwen2.5-vl-72b-instruct' };
  const tool = buildTools(ctx).find((t) => t.name === 'tap_each_row');
  // 无 profile：旧缺省措辞逐字节不变（HEAD visual-answer.js 原话）
  await tool.execute('id1', { verify: false }, undefined, undefined, {});
  assert.match(prompts[0], /提交\/下一页按钮（如"立即提交"）/, '无 profile 时保持内置中文缺省');
  assert.ok(!prompts[0].includes('场景策略'), '无 profile 不注入策略段');
  // profile:questionnaire：doneTexts 按设计 §5 新值（行为变化显式锁定）
  await tool.execute('id2', { profile: 'questionnaire', verify: false }, undefined, undefined, {});
  assert.match(prompts[1], /完成判定参考按钮：提交、下一部分、完成/, '设计 §5 授权的 doneTexts 新值');
});

// —— 写操作确认闸（全局安全机制） ——

describe('写操作确认闸', () => {
  test('data_extract collection 模式走确认闸：用户拒绝时不滚动设备', async () => {
    // 守护：collection 模式会滚动设备（写操作：改变屏幕状态），须走确认闸——
    // 用户明确拒绝时不得滚动。
    let scrolls = 0;
    const device = makeFakeDevice();
    device.scroll = async () => { scrolls += 1; return { scrolls: 1, changed: true }; };
    let confirmCalls = 0;
    const ctx = makeCtx({
      device,
      opts: { yes: false },
      confirm: async () => { confirmCalls += 1; return false; },
    });
    const tool = buildTools(ctx).find((t) => t.name === 'data_extract');
    const r = await tool.execute('id1', { mode: 'collection', fields: [] }, undefined, undefined, {});
    assert.equal(confirmCalls, 1, 'collection 模式必须经过确认');
    assert.equal(scrolls, 0, '用户拒绝后不得滚动设备');
    assert.equal(r.details.denied, true);
  });

  test('denied 的 details 带 error 原因（记录进 run.json 而非笼统 failed）', async () => {
    const ctx = makeCtx({ opts: { yes: false }, confirm: async () => false });
    const tool = buildTools(ctx).find((t) => t.name === 'tap');
    const r = await tool.execute('id1', { target: '登录' }, undefined, undefined, {});
    assert.equal(r.details.denied, true);
    assert.match(r.details.error, /用户拒绝/, '应带明确原因');
  });

  test('非交互环境（无 confirm、无 --yes）放行但告警一次', async () => {
    // 告警标志挂在 ctx 上（模块级标志会跨 run 互相抑制）
    const ctx = makeCtx({ opts: { yes: false }, confirm: null });
    const tool = buildTools(ctx).find((t) => t.name === 'tap');
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      await tool.execute('id1', { target: 'A' }, undefined, undefined, {});
      await tool.execute('id2', { target: 'B' }, undefined, undefined, {});
    } finally {
      console.warn = origWarn;
    }
    assert.equal(warnings.length, 1, '同一 ctx 只告警一次');
    assert.match(warnings[0], /未启用操作确认/);   // 文案已覆盖写操作与敏感读取
  });
});

// —— 包名注入：工具层第一道防线 ——

describe('包名白名单（工具层）', () => {
  test('launch：非法包名被工具层拦下，不触达设备', async () => {
    let launched = null;
    const ctx = makeCtx({
      device: { ...makeFakeDevice(), launch: async (id) => { launched = id; return { ok: true, error: null }; } },
    });
    const tool = buildTools(ctx).find((t) => t.name === 'launch');
    const r = await tool.execute('id1', { appId: 'com.x; rm -rf /sdcard' }, undefined, undefined, {});
    assert.equal(getContent(r).ok, false, '非法包名应被拒绝');
    assert.match(getContent(r).error, /包名非法/);
    assert.equal(launched, null, '不得触达设备层');
  });

  test('terminate：非法包名被工具层拦下，不触达设备', async () => {
    let terminated = null;
    const ctx = makeCtx({
      device: { ...makeFakeDevice(), terminate: async (p) => { terminated = p; return { ok: true }; } },
    });
    const tool = buildTools(ctx).find((t) => t.name === 'terminate');
    const r = await tool.execute('id1', { packageName: 'com.y|cat' }, undefined, undefined, {});
    assert.equal(getContent(r).ok, false);
    assert.equal(terminated, null, '不得触达设备层');
  });

  test('launch：合法包名正常放行', async () => {
    let launched = null;
    const ctx = makeCtx({
      device: { ...makeFakeDevice(), launch: async (id) => { launched = id; return { ok: true, error: null }; } },
    });
    const tool = buildTools(ctx).find((t) => t.name === 'launch');
    const r = await tool.execute('id1', { appId: 'com.normal.app' }, undefined, undefined, {});
    assert.equal(getContent(r).ok, true);
    assert.equal(launched, 'com.normal.app');
  });
});

// —— Task 19：launch clean 清弹窗 + extractUi 容器自动发现 ——
test('launch clean:true：启动后清弹窗（detectDialog → dismissDialog）', async () => {
  let dismissed = 0;
  const device = makeFakeDevice();
  device.foreground = async () => ({ package: 'com.google.android.permissioncontroller', activity: 'Grant' });
  device.locate = async (t) => t === '允许'
    ? { ok: true, bounds: [0, 0, 10, 10], center: [5, 5], strategy: 'exact_text', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: null }
    : { ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: 'miss' };
  device.tap = async () => { dismissed++; return { ok: true, latencyMs: 1, error: null }; };
  device.dumpTree = async () => ({ nodes: [], hash: 'h', dumpMs: 1, fromCache: false });
  const ctx = makeCtx({ device });
  const tool = buildTools(ctx).find((t) => t.name === 'launch');
  const r = await tool.execute('id1', { appId: 'com.demo', clean: true }, undefined, undefined, {});
  assert.equal(getContent(r).ok, true);
  assert.ok(dismissed >= 1, 'clean 应触发弹窗关闭');
});

test('extractUi 无 container：重复卡片结构自动发现，多行提取', async () => {
  const device = makeFakeDevice();
  device.dumpTree = async () => ({
    nodes: [makeNode(0, 'page', 'android.widget.FrameLayout', '', [0, 0, 720, 1280], true, '', [
      makeNode(1, 'card1', 'android.view.ViewGroup', 'com.x:id/card', [0, 0, 720, 200], true, '', [
        makeNode(2, '春游', 'android.widget.TextView', 'com.x:id/title', [0, 0, 300, 60]),
      ]),
      makeNode(3, 'card2', 'android.view.ViewGroup', 'com.x:id/card', [0, 200, 720, 400], true, '', [
        makeNode(4, '秋游', 'android.widget.TextView', 'com.x:id/title', [0, 200, 300, 260]),
      ]),
    ])],
    hash: 'h1', dumpMs: 2, fromCache: false,
  });
  const ctx = makeCtx({ device, store: makeFakeStore() });
  const tool = buildTools(ctx).find((t) => t.name === 'data_extract');
  const fields = [{ name: 'title', from: 'text', selector: 'resourceId=com.x:id/title' }];
  const r = await tool.execute('id1', { name: 'list', mode: 'ui', fields }, undefined, undefined, {});
  const body = getContent(r);
  assert.equal(body.count, 2, '无 container 也应发现 2 张卡片');
  // 守护：两行字段值正确（内容正确），card1/card2 不重叠仍 GREEN
  assert.deepEqual(body.sample, [{ title: '春游' }, { title: '秋游' }], '自动发现的两行内容正确');
  // 守护（评审 I1）：显式传 container 但 selector 失配时不得触发自动发现，应回退整屏 1 行
  const rMiss = await tool.execute('id2', { name: 'list2', mode: 'ui', container: 'class=不存在', fields }, undefined, undefined, {});
  assert.equal(getContent(rMiss).count, 1, 'container 显式失配应走整屏 1 行回退，而非自动发现 2 行');
});
