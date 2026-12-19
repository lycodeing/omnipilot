// Web 门面单测（无浏览器）：方法集齐全性 / 降级口径 / 工厂缝注册 / browser 入口签名。
// 注入假 playwright 模块（createDevice 的 playwright 参数仅测试用），不起真浏览器。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDevice, listDevicePlatforms } from '../src/device/index.js';
import { createBrowser, DEFAULT_VIEWPORT } from '../src/device/web/browser.js';
import { cleanupDir } from './helpers/cleanup.js';

// —— 假 playwright：只实现门面装配用到的最小面 ——
// hangEvaluateMs：evaluate 悬挂时长（模拟 busy 页面 JS 长任务，测预算竞速）
// readInfo：inputText 回读 evaluate 的返回（null=焦点不在输入控件；coversPoint=false=焦点被转移）
// goBackError：goBack 抛错（模拟导航真失败）；gotoError：goto 抛错（模拟 launch 导航失败）
// redirectAfterGoto：goto 后把 state.url 改成该值（模拟站点客户端重定向，launch 观察窗检测）
function makeFakePlaywright({ url = 'https://example.com/app', ariaNodes = null, hangEvaluateMs = 0, readInfo = { value: '', isPassword: false, coversPoint: true }, goBackError = null, gotoError = null, redirectAfterGoto = null } = {}) {
  const calls = [];
  const state = { url, closed: false };
  const defaultAria = [
    { role: 'heading', name: '示例标题', ref: 'e1', box: { x: 8, y: 8, width: 300, height: 40 } },
    { role: 'button', name: '确定', ref: 'e2', box: { x: 8, y: 60, width: 60, height: 28 } },
  ];
  const page = {
    isClosed: () => state.closed,
    viewportSize: () => ({ width: 1280, height: 800 }),
    url: () => state.url,
    async goto(u, opts) { calls.push(['goto', u, opts]); if (gotoError) throw new Error(gotoError); state.url = u; if (redirectAfterGoto) state.url = redirectAfterGoto; },
    async goBack() { calls.push(['goBack']); if (goBackError) throw new Error(goBackError); return null; },
    async screenshot() { calls.push(['screenshot']); return Buffer.from('fake-png'); },
    async ariaSnapshotJSON(opts) { calls.push(['ariaSnapshotJSON', opts]); return ariaNodes ?? defaultAria; },
    async evaluate(fn, arg) {
      calls.push(['evaluate', arg]);
      // busy 页面模拟：DOM 锚点采集悬挂（Page.evaluate 无 timeout 参数，靠 withDeadline 竞速）
      if (hangEvaluateMs > 0 && String(fn).includes('querySelectorAll')) {
        await new Promise((resolve) => setTimeout(resolve, hangEvaluateMs));
      }
      // collectDomAnchorsInPage 在假 DOM 上不可执行；按函数名/来源识别返回锚点空表
      if (String(fn).includes('querySelectorAll')) return [];
      // foreground/processAlive/browserFacts/inputText 回读用的页面内函数
      const src = String(fn);
      if (src.includes('location.origin')) {
        const u = new URL(state.url === 'about:blank' ? 'http://blank.invalid/' : state.url);
        return state.url === 'about:blank'
          ? { origin: 'null', pathname: 'blank', href: 'about:blank' }
          : { origin: u.origin, pathname: u.pathname, href: u.href };
      }
      if (src.includes('navigator.userAgent')) return { userAgent: 'FakeChrome/158.0' };
      if (src.includes('document.activeElement')) return readInfo;
      return true; // processAlive 探针
    },
    async waitForTimeout(ms) { calls.push(['waitForTimeout', ms]); },
    mouse: {
      async click(x, y) { calls.push(['click', x, y]); },
      async move(x, y) { calls.push(['move', x, y]); },
      async down() { calls.push(['down']); },
      async up() { calls.push(['up']); },
      async wheel(dx, dy) { calls.push(['wheel', dx, dy]); },
    },
    keyboard: {
      async press(k) { calls.push(['press', k]); },
      async insertText(t) { calls.push(['insertText', t]); },
    },
  };
  const context = { async newPage() { return page; } };
  const browser = {
    version: () => '158.0.8127.88',
    async newContext(opts) { calls.push(['newContext', opts]); return context; },
    async close() { calls.push(['browser.close']); state.closed = true; },
  };
  const pw = { chromium: { async launch(opts) { calls.push(['launch', opts]); return browser; } } };
  return { pw, calls, pageState: state };
}

async function makeDevice(opts = {}) {
  const fake = makeFakePlaywright(opts);
  const device = await createDevice({ platform: 'web', playwright: fake.pw, ...opts.deviceOpts });
  return { device, ...fake };
}

// —— 契约 §1.1 方法集齐全性 ——
const CONTRACT_METHODS = [
  'screencap', 'dumpTree', 'locate', 'readText', 'screenDiffHash',
  'tap', 'longPress', 'inputText', 'swipe', 'scroll', 'scrollUntil', 'tapEachRow', 'key', 'launch', 'terminate',
  'foreground', 'screenSize', 'processAlive', 'waitIdle', 'waitForElement', 'waitForAnyElement', 'assertNoCrash',
  'netSetProfile', 'netStatus',
  'markDirty', 'invalidateCache', 'cacheStats', 'cachePeek', 'dumpToFile', 'close',
];

test('门面方法集：契约 §1.1 全部方法存在且为函数', async () => {
  const { device } = await makeDevice();
  try {
    for (const method of CONTRACT_METHODS) {
      assert.equal(typeof device[method], 'function', `缺方法 ${method}`);
    }
    assert.ok(device.vlmCache instanceof Map, 'vlmCache 须暴露（批量预取接地写入）');
  } finally { await device.close(); }
});

test('Android 专有附加方法不实现（undefined，消费方 typeof 探测降级）', async () => {
  const { device } = await makeDevice();
  try {
    for (const method of ['getProp', 'getProps', 'dumpsysPackage', 'packageVersion', 'pmGrant', 'readSms']) {
      assert.equal(device[method], undefined, `${method} 不应实现`);
    }
  } finally { await device.close(); }
});

test('工厂缝：FACTORIES 注册 web，listDevicePlatforms 含 web/android', async () => {
  assert.ok(listDevicePlatforms().includes('web'));
  assert.ok(listDevicePlatforms().includes('android'));
  await assert.rejects(() => createDevice({ platform: 'ios' }), /未知设备平台/);
});

test('工厂缝：platform 大小写归一（WEB → web）', async () => {
  const fake = makeFakePlaywright();
  const device = await createDevice({ platform: 'WEB', playwright: fake.pw });
  assert.equal(typeof device.dumpTree, 'function');
  await device.close();
});

// —— 降级口径（设计 §3 表 / §7 明确不做）——
test('netSetProfile：预期降级 ok:false 附原因；netStatus 守契约形状 {profile:"unknown"}（与 Android 无 net 设备同口径）', async () => {
  const { device } = await makeDevice();
  try {
    const set = await device.netSetProfile('weak-2g');
    assert.equal(set.ok, false);
    assert.match(set.error, /暂不支持弱网档位/);
    const status = await device.netStatus();
    assert.deepEqual(status, { profile: 'unknown' }); // 契约 §1.1 Promise<{profile}>，不带 ok:false
  } finally { await device.close(); }
});

test('tapEachRow：响亮报错（不静默返回，设计 §7）', async () => {
  const { device } = await makeDevice();
  try {
    await assert.rejects(() => device.tapEachRow({}), /暂不支持 tapEachRow/);
  } finally { await device.close(); }
});

test('key：home/recent 返回 ok:false 附原因；enter/back 支持', async () => {
  const { device, calls } = await makeDevice();
  try {
    const home = await device.key('home');
    assert.equal(home.ok, false);
    assert.match(home.error, /不支持按键 home/);
    const recent = await device.key('recent');
    assert.equal(recent.ok, false);
    assert.match(recent.error, /不支持按键 recent/);
    assert.equal((await device.key('enter')).ok, true);
    assert.ok(calls.some(([name, key]) => name === 'press' && key === 'Enter'));
    assert.equal((await device.key('back')).ok, true);
    assert.ok(calls.some(([name]) => name === 'goBack'));
    const unknown = await device.key('power');
    assert.equal(unknown.ok, false);
  } finally { await device.close(); }
});

test('launch：appId 即 URL，仅 http/https 协议放行（包名白名单替换为 URL 校验）', async () => {
  const { device, calls } = await makeDevice();
  try {
    assert.equal((await device.launch('https://juejin.cn')).ok, true);
    assert.ok(calls.some(([name, u]) => name === 'goto' && u === 'https://juejin.cn'));
    const badProtocol = await device.launch('file:///etc/passwd');
    assert.equal(badProtocol.ok, false);
    assert.match(badProtocol.error, /http\/https/);
    const notUrl = await device.launch('com.android.settings');
    assert.equal(notUrl.ok, false);
    const empty = await device.launch('');
    assert.equal(empty.ok, false);
  } finally { await device.close(); }
});

// —— S1 验收复盘回归：站点客户端重定向检测（登录墙实证 tmp/probe-s1-redirect.mjs）——
test('launch：goto 后页面被站点重定向 → ok:true 附 warning（不静默吞掉）', async () => {
  const { device } = await makeDevice({ redirectAfterGoto: 'https://juejin.cn/' });
  try {
    const result = await device.launch('https://juejin.cn/hot/articles');
    assert.equal(result.ok, true, 'launch 语义=导航送达，站点重定向不判失败');
    assert.match(result.warning, /重定向/);
    assert.match(result.warning, /hot\/articles/);
    assert.match(result.warning, /落地 https:\/\/juejin\.cn\//);
  } finally { await device.close(); }
});

test('launch：未重定向无 warning；tracking 参数/hash 差异不算离开目标', async () => {
  const { device } = await makeDevice();
  try {
    const plain = await device.launch('https://example.com/app');
    assert.equal(plain.ok, true);
    assert.equal(plain.warning, undefined);
  } finally { await device.close(); }
  // 落地 URL 带查询参数（站点追加 tracking）：origin+pathname 相同 → 不算重定向
  const { device: d2 } = await makeDevice({ redirectAfterGoto: 'https://example.com/app?utm_source=x#sec' });
  try {
    const r = await d2.launch('https://example.com/app');
    assert.equal(r.ok, true);
    assert.equal(r.warning, undefined, '查询参数/hash 差异不得误报重定向');
  } finally { await d2.close(); }
});

test('terminate：goto about:blank 不 close page（句柄保持有效，后续 launch 可复用）', async () => {
  const { device, calls, pageState } = await makeDevice();
  try {
    const result = await device.terminate('anything');
    assert.equal(result.ok, true);
    assert.ok(calls.some(([name, u]) => name === 'goto' && u === 'about:blank'));
    assert.ok(!calls.some(([name]) => name === 'browser.close'), 'terminate 不得关浏览器');
    assert.equal(pageState.closed, false);
    // terminate 后 launch 仍可用
    assert.equal((await device.launch('https://example.com/next')).ok, true);
  } finally { await device.close(); }
});

test('foreground：字段语义映射 package→origin / activity→pathname / resumedActivity→href', async () => {
  const { device } = await makeDevice({ url: 'https://juejin.cn/post/123' });
  try {
    const fg = await device.foreground();
    assert.equal(fg.package, 'https://juejin.cn');
    assert.equal(fg.activity, '/post/123');
    assert.equal(fg.resumedActivity, 'https://juejin.cn/post/123');
    await device.terminate();
    const blank = await device.foreground();
    assert.equal(blank.package, null); // about:blank origin='null' → 三字段 null
  } finally { await device.close(); }
});

test('screenSize：viewport 1280×800 会话级缓存', async () => {
  const { device } = await makeDevice();
  try {
    assert.deepEqual(await device.screenSize(), { w: 1280, h: 800 });
    assert.deepEqual(await device.screenSize(), { w: 1280, h: 800 });
  } finally { await device.close(); }
});

test('dumpTree：三态缓存（首轮 fresh、二轮命中、markDirty 后重取）', async () => {
  const { device } = await makeDevice();
  try {
    const first = await device.dumpTree();
    assert.equal(first.fromCache, false);
    assert.ok(first.nodes.length > 0);
    assert.match(first.hash, /^[0-9a-f]{16}$/);
    const second = await device.dumpTree();
    assert.equal(second.fromCache, true);
    assert.equal(second.hash, first.hash);
    device.markDirty();
    const third = await device.dumpTree();
    assert.equal(third.fromCache, false);
    const stats = device.cacheStats();
    assert.ok(stats.hits >= 1 && stats.dumps >= 2 && stats.dirtyResets >= 1);
    // fresh 强制重取
    const forced = await device.dumpTree({ fresh: true });
    assert.equal(forced.fromCache, false);
  } finally { await device.close(); }
});

test('dumpTree：a11y 快照为空时抛错（页面未加载，不静默落空树）', async () => {
  const { device } = await makeDevice({ ariaNodes: [] });
  try {
    await assert.rejects(() => device.dumpTree({ fresh: true }), /a11y 快照为空/);
  } finally { await device.close(); }
});

test('screenDiffHash：当前树 hash（变化判定口径，禁止截图 hash）', async () => {
  const { device } = await makeDevice();
  try {
    const hash = await device.screenDiffHash();
    assert.equal(hash, (await device.dumpTree()).hash);
  } finally { await device.close(); }
});

test('screenDiffHash：必须 fresh 取树，缓存命中不得吞掉刚发生的画面变化', async () => {
  const { device, calls } = await makeDevice();
  try {
    await device.dumpTree(); // 先建立缓存：默认 dumpTree 在 TTL 内会直接命中
    calls.length = 0;
    const hash = await device.screenDiffHash();
    assert.equal(calls.filter(([name]) => name === 'ariaSnapshotJSON').length, 1, 'screenDiffHash 必须忽略缓存重新取树');
    assert.equal(device.cacheStats().dumps, 2, 'screenDiffHash 应产生一次新的 fresh dump');
    assert.equal(hash, (await device.dumpTree()).hash, 'hash 口径仍是当前树 hash');
  } finally { await device.close(); }
});

test('readText：共享 selector 语法求值（text=/id=/resourceId= 归一/class=#index=），零模型调用', async () => {
  const { device } = await makeDevice({
    ariaNodes: [
      { role: 'heading', name: '示例标题', ref: 'e1', box: { x: 8, y: 8, width: 300, height: 40 } },
      { role: 'button', name: '确定', ref: 'e2', box: { x: 8, y: 60, width: 60, height: 28 } },
    ],
  });
  try {
    assert.deepEqual(await device.readText('text=示例标题'), { ok: true, value: '示例标题', error: null });
    const byClass = await device.readText('class=web.button#index=0');
    assert.equal(byClass.ok, true);
    assert.equal(byClass.value, '确定');
    const miss = await device.readText('text=不存在');
    assert.equal(miss.ok, false);
    assert.match(miss.error, /未匹配/);
  } finally { await device.close(); }
});

// —— 评审修复回归：resourceId= 前缀归一（同一 DSL 不得三种行为）——
test('normalizeSelector：resourceId= → id=（含 #index 后缀与 within 两段），其余形态原样', async () => {
  const { normalizeSelector } = await import('../src/device/web/index.js');
  assert.equal(normalizeSelector('resourceId=btn-ok'), 'id=btn-ok');
  assert.equal(normalizeSelector('resourceId=btn-ok#index=1'), 'id=btn-ok#index=1');
  assert.equal(normalizeSelector('id=btn-ok'), 'id=btn-ok');
  assert.equal(normalizeSelector('text=确定'), 'text=确定');
  assert.equal(normalizeSelector('within=resourceId=row::resourceId=btn'), 'within=id=row::id=btn');
  assert.equal(normalizeSelector(''), '');
  assert.equal(normalizeSelector(null), '');
});

test('readText/waitForElement：resourceId= 与 id= 行为一致（门面归一后不再恒未匹配/恒超时）', async () => {
  // 假 evaluate 锚点为空表 → 树中无 resourceId：两种前缀须同样未匹配（行为一致，不再分叉）。
  // resourceId= 的真实命中由集成测试（真 DOM 锚点）覆盖。
  const { device } = await makeDevice();
  try {
    const byCamel = await device.readText('resourceId=btn-ok');
    const byId = await device.readText('id=btn-ok');
    assert.equal(byCamel.ok, byId.ok);
    // 错误文案回显各自原始 selector（用户写什么报什么），匹配行为一致即可
    assert.match(byCamel.error, /未匹配/);
    assert.match(byId.error, /未匹配/);
    const waitCamel = await device.waitForElement('resourceId=不存在', { timeoutMs: 200, intervalMs: 50 });
    const waitId = await device.waitForElement('id=不存在', { timeoutMs: 200, intervalMs: 50 });
    assert.equal(waitCamel.appeared, waitId.appeared);
  } finally { await device.close(); }
});

test('locate：共享 createLocator 策略链（exact_text 命中，形状守契约）', async () => {
  const { device } = await makeDevice();
  try {
    const result = await device.locate('确定');
    assert.equal(result.ok, true);
    assert.equal(result.strategy, 'exact_text');
    assert.deepEqual(result.bounds, [8, 60, 68, 88]);
    assert.deepEqual(result.center, [38, 74]);
    for (const field of ['ok', 'bounds', 'center', 'strategy', 'treeCacheHit', 'vlmCacheHit', 'dumpMs', 'identity', 'error']) {
      assert.ok(field in result, `locate 结果缺字段 ${field}`);
    }
    const miss = await device.locate('没有这个目标');
    assert.equal(miss.ok, false);
    assert.ok(Array.isArray(miss.candidates));
  } finally { await device.close(); }
});

// —— 评审修复回归（W1）：VLM 兜底收到的必须是 PNG Buffer，不是 {buffer,size} 对象 ——
// runVlmFallback（locate.js:674-681）把 screencap() 返回值原样当 png 传给 vlm；
// Android 门面在 createLocator 注入处解包（android/index.js:873），web 侧须同口径。
// 门面 device.screencap() 契约形状 {buffer,size} 不变（tools/recorder 消费 .buffer）。

test('locate VLM 兜底：vlm 收到 PNG Buffer（W1：不得把 {buffer,size} 对象当图传模型）', async () => {
  const { device } = await makeDevice();
  try {
    let captured;
    const result = await device.locate('树里没有的目标', {
      vlm: async ({ png }) => { captured = png; return { raw: 'NOT_FOUND', family: 'qwen-vl' }; },
    });
    assert.ok(Buffer.isBuffer(captured), `vlm 的 png 须是 Buffer，实际 typeof=${typeof captured} keys=${captured && typeof captured === 'object' ? JSON.stringify(Object.keys(captured)) : '-'}`);
    assert.equal(captured.toString(), 'fake-png', '须是 page.screenshot 产出的原始字节');
    // NOT_FOUND → 结构化失败（不抛错），证明兜底链路完整走通
    assert.equal(result.ok, false);
    assert.match(result.error, /VLM 返回无法解析/);
  } finally { await device.close(); }
});

test('locate VLM 兜底：真实 buildVlmLocate 全链路发给模型的 image.data 是合法 PNG base64（W1 端到端）', async () => {
  const { encodePng } = await import('../src/image/png.js');
  const { buildVlmLocate } = await import('../src/vlm/locate-factory.js');
  // 8×8 真 PNG：假 playwright 缺省 'fake-png' 非合法 PNG，包一层 pw 让 screenshot 产出真图，
  // 走 device.locate → runVlmFallback → buildVlmLocate → chat 的完整生产链路。
  const realPng = encodePng(8, 8, Buffer.alloc(8 * 8 * 4).fill(200), 6);
  const fake = makeFakePlaywright();
  const pw = { chromium: { async launch(opts) {
    const browser = await fake.pw.chromium.launch(opts);
    const origNewContext = browser.newContext.bind(browser);
    browser.newContext = async (ctxOpts) => {
      const context = await origNewContext(ctxOpts);
      const page = await context.newPage();
      page.screenshot = async () => realPng;
      return { newPage: async () => page };
    };
    return browser;
  } } };
  const device = await createDevice({ platform: 'web', playwright: pw });
  try {
    const sent = [];
    const chat = async (prompt, opts = {}) => { sent.push(opts.images?.[0]); return 'NOT_FOUND'; };
    const vlm = await buildVlmLocate({ chat }, { family: 'qwen-vl', name: 'qwen3-vl-plus', url: 'https://example.invalid/v1' });
    const result = await device.locate('树里没有的目标', { vlm });
    assert.equal(sent.length, 1, '模型应被调用一次');
    const decoded = Buffer.from(sent[0].data, 'base64');
    assert.notEqual(sent[0].data.slice(0, 24), Buffer.from('[object Object]').toString('base64').slice(0, 24), '不得出现 [object Object] 序列化产物');
    assert.equal(decoded.subarray(1, 4).toString('latin1'), 'PNG', `解码后须是 PNG 魔数，实际头=${decoded.subarray(0, 8).toString('hex')}`);
    assert.equal(result.ok, false); // NOT_FOUND → 结构化失败，链路完整
    assert.match(result.error, /VLM 返回无法解析/);
  } finally { await device.close(); }
});

test('screencap：门面契约形状 {buffer,size} 保持不变（tools/recorder 消费 .buffer）', async () => {
  const { device } = await makeDevice();
  try {
    const shot = await device.screencap();
    assert.ok(Buffer.isBuffer(shot.buffer));
    assert.deepEqual(shot.size, { w: 1280, h: 800 });
  } finally { await device.close(); }
});

// —— 评审修复回归（W2 门面级端到端）：密码明文不得经 readText / dumpToFile / uitree 同源树带出 ——
// repro-06 实锤的三个泄露面都消费 dumpTree 产物；tree.js 映射层掩码后，此处验证门面链路整体不漏。

/** 登录页 fixture：password 框（DOM 锚点对齐）+ 普通账号框 + 按钮 */
const LOGIN_ARIA = [
  { role: 'textbox', name: '密码', ref: 'e1', box: { x: 10, y: 10, width: 150, height: 20 } },
  { role: 'textbox', name: '账号', ref: 'e2', box: { x: 10, y: 40, width: 150, height: 20 } },
  { role: 'button', name: '登录', ref: 'e3', box: { x: 10, y: 70, width: 60, height: 28 } },
];
const LOGIN_ANCHORS = [
  { id: 'pwd', testid: '', ariaLabel: '密码', password: true, value: 'S3cret!Pwd#2026', textContent: '', box: { x: 10, y: 10, width: 150, height: 20 } },
  { id: 'user', testid: '', ariaLabel: '账号', password: false, value: 'alice', textContent: '', box: { x: 10, y: 40, width: 150, height: 20 } },
];
const PLAINTEXT_PWD = 'S3cret!Pwd#2026';

/** 假 playwright 包装：evaluate 的 DOM 锚点采集返回登录页锚点表（其余路由沿用原 fake） */
function withLoginAnchors(fake) {
  const origLaunch = fake.pw.chromium.launch.bind(fake.pw.chromium);
  return { chromium: { async launch(opts) {
    const browser = await origLaunch(opts);
    const origNewContext = browser.newContext.bind(browser);
    browser.newContext = async (ctxOpts) => {
      const context = await origNewContext(ctxOpts);
      const page = await context.newPage();
      const origEvaluate = page.evaluate.bind(page);
      page.evaluate = async (fn, arg) => {
        if (String(fn).includes('querySelectorAll')) return LOGIN_ANCHORS;
        return origEvaluate(fn, arg);
      };
      return { newPage: async () => page };
    };
    return browser;
  } } };
}

test('readText：password 框返回等长掩码，账号框不受影响（W2：凭据读取面脱敏）', async () => {
  const fake = makeFakePlaywright({ ariaNodes: LOGIN_ARIA });
  const device = await createDevice({ platform: 'web', playwright: withLoginAnchors(fake) });
  try {
    // id= 命中返回 resourceId（共享 matchSelector 语义，跨端一致）；读值走 text=/class= 形态
    const pwdNode = (await device.dumpTree()).nodes.find((n) => n.resourceId === 'pwd');
    assert.equal(pwdNode.password, true);
    const byClass = await device.readText(`class=${pwdNode.cls}#index=${pwdNode.index}`);
    assert.equal(byClass.ok, true);
    assert.equal(byClass.value, '•'.repeat(PLAINTEXT_PWD.length), 'password 框 readText 须是等长掩码');
    assert.ok(!byClass.value.includes('S3cret'), 'readText 结果不得含明文');
    const userNode = (await device.dumpTree()).nodes.find((n) => n.resourceId === 'user');
    const user = await device.readText(`class=${userNode.cls}#index=${userNode.index}`);
    assert.deepEqual({ ok: user.ok, value: user.value }, { ok: true, value: 'alice' }, '非密码框不受影响');
    // 包含兜底路径同样不得带出明文（text= 严格 MISS → contains-fallback）
    const fallback = await device.readText('text=•••');
    if (fallback.ok) assert.ok(!String(fallback.value).includes('S3cret'), '包含兜底命中也不得含明文');
  } finally { await device.close(); }
});

test('dumpToFile：落盘取证文件不含明文密码（W2：ui_dump 泄露面，repro-06 同源）', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readFile } = await import('node:fs/promises');
  const fake = makeFakePlaywright({ ariaNodes: LOGIN_ARIA });
  const device = await createDevice({ platform: 'web', playwright: withLoginAnchors(fake) });
  try {
    const dir = mkdtempSync(join(tmpdir(), 'ask-web-w2-'));
    t.after(() => cleanupDir(dir));
    const p = join(dir, 'ui-dump.json');
    assert.equal(await device.dumpToFile(p), p);
    const saved = await readFile(p, 'utf8');
    assert.ok(!saved.includes(PLAINTEXT_PWD), '落盘 JSON 不得含明文密码');
    assert.ok(saved.includes('•'.repeat(PLAINTEXT_PWD.length)), '落盘 JSON 须含等长掩码（长度信息保留）');
    assert.ok(saved.includes('alice'), '非密码框值正常落盘');
  } finally { await device.close(); }
});

test('uitree 工具：返回给模型的 content 不含明文密码（W2：模型上下文泄露面，repro-06 同源）', async () => {
  const { buildPerceptionTools } = await import('../src/tools/perception.js');
  const fake = makeFakePlaywright({ ariaNodes: LOGIN_ARIA });
  const device = await createDevice({ platform: 'web', playwright: withLoginAnchors(fake) });
  try {
    const ctx = { device, store: null, opts: { yes: true }, locateWithCache: { flush: async () => {} } };
    const uitree = buildPerceptionTools(ctx).find((t) => t.name === 'uitree');
    const out = await uitree.execute('t', {});
    assert.ok(!out.content[0].text.includes(PLAINTEXT_PWD), 'uitree content 不得含明文密码');
    assert.ok(out.content[0].text.includes('•'.repeat(PLAINTEXT_PWD.length)), 'uitree content 须含等长掩码');
  } finally { await device.close(); }
});

test('tap：mouse.click 中心点 + 动作后置脏 + 延迟确认（不即时 dump/截图，§5.4.3）', async () => {
  const { device, calls } = await makeDevice();
  try {
    await device.dumpTree();
    const dumpsBefore = device.cacheStats().dumps;
    calls.length = 0; // 清掉前置 dump 的调用记录，只观察 tap 本身
    const result = await device.tap([8, 60, 68, 88]);
    assert.equal(result.ok, true);
    assert.ok(result.latencyMs >= 0);
    assert.equal(result.error, null);
    assert.ok(calls.some(([name, x, y]) => name === 'click' && x === 38 && y === 74));
    assert.equal(device.cachePeek(), null, 'tap 后缓存置脏（peek 仅 fresh 态返回）');
    // 延迟确认：tap 本身不得触发 fresh dump / 截图 / 固定等待（成本保持页面切换量级）
    assert.equal(device.cacheStats().dumps, dumpsBefore, 'tap 不得即时 dump');
    assert.ok(!calls.some(([name]) => name === 'screenshot'), 'tap 不得即时截图');
    assert.ok(!calls.some(([name]) => name === 'ariaSnapshotJSON'), 'tap 不得即时取快照');
    assert.ok(!calls.some(([name]) => name === 'waitForTimeout'), 'tap 不得固定盲等');
    assert.equal(result.changed, undefined, 'changed 即时判定已移除（留给下次读树比对）');
  } finally { await device.close(); }
});

test('longPress：mouse.down → 延时 durationMs → mouse.up 时序与时长传递', async () => {
  const { device, calls } = await makeDevice();
  try {
    const result = await device.longPress([8, 60, 68, 88], 800);
    assert.equal(result.ok, true);
    assert.ok(result.latencyMs >= 0);
    const downIdx = calls.findIndex(([name]) => name === 'down');
    const upIdx = calls.findIndex(([name]) => name === 'up');
    assert.ok(downIdx >= 0 && upIdx > downIdx, 'down 必须先于 up');
    const between = calls.slice(downIdx + 1, upIdx);
    assert.deepEqual(between, [['waitForTimeout', 800]], 'down/up 之间恰为 durationMs 延时');
    // 缺省时长 800ms；自定义时长透传
    calls.length = 0;
    await device.longPress([8, 60, 68, 88]);
    assert.ok(calls.some(([name, ms]) => name === 'waitForTimeout' && ms === 800));
    calls.length = 0;
    await device.longPress([8, 60, 68, 88], 1500);
    assert.ok(calls.some(([name, ms]) => name === 'waitForTimeout' && ms === 1500));
    assert.equal(device.cachePeek(), null, 'longPress 成功后置脏');
  } finally { await device.close(); }
});

test('inputText：全选清空用 ControlOrMeta+A（Playwright driver 按自身平台解析，launch 本机即浏览器平台）', async () => {
  const { device, calls } = await makeDevice();
  try {
    await device.inputText([8, 60, 68, 88], '测试');
    const pressKeys = calls.filter(([name]) => name === 'press').map(([, key]) => key);
    assert.ok(pressKeys.includes('ControlOrMeta+A'), `全选键须为 ControlOrMeta+A，实际: ${pressKeys.join(',')}`);
    assert.ok(!pressKeys.includes('Meta+A') && !pressKeys.includes('Control+A'), '不得在适配器内硬选修饰键（交给 Playwright ControlOrMeta 解析）');
    assert.ok(calls.some(([name, text]) => name === 'insertText' && text === '测试'));
    // clear:false 不发全选
    calls.length = 0;
    await device.inputText([8, 60, 68, 88], '追加', { clear: false });
    assert.ok(!calls.some(([name, key]) => name === 'press' && String(key).includes('+A')));
  } finally { await device.close(); }
});

test('swipe：区域名按 viewport 换算 + durationMs 为整段手势时长（分步延时凑足）', async () => {
  const { device, calls } = await makeDevice();
  try {
    const result = await device.swipe('bottom', 'top', { durationMs: 300 });
    assert.equal(result.ok, true);
    const downIdx = calls.findIndex(([name]) => name === 'down');
    const upIdx = calls.findIndex(([name]) => name === 'up');
    assert.ok(downIdx >= 0 && upIdx > downIdx);
    // bottom=[640,640] top=[640,160]（regionPoint 0.8h/0.2h）
    assert.ok(calls.some(([name, x, y]) => name === 'move' && x === 640 && y === 640));
    // down/up 之间：12 步 move，deadline 调度（每步延时=目标进度时刻-当前时刻，
    // 扣除 RPC 耗时）：fake page 的 move 即时返回，各步延时≈300*progress 递进，
    // 最后一步延时收敛到 ≈300ms（整段手势时长语义；真实 RPC 负载下自动压缩，
    // 集成测试 integration-web「swipe 拖拽整段手势时长」按页面侧计时验证）。
    const between = calls.slice(downIdx + 1, upIdx);
    const delays = between.filter(([name]) => name === 'waitForTimeout').map(([, ms]) => ms);
    const moves = between.filter(([name]) => name === 'move');
    assert.equal(moves.length, 12, '分 12 步移动');
    assert.equal(delays.length, 12, '每步后延时');
    assert.ok(delays.every((ms) => ms >= 0 && ms <= 300), '各步延时在 [0, durationMs] 内');
    assert.ok(Math.abs(delays[delays.length - 1] - 300) < 50, '末步延时收敛到 ≈durationMs（deadline 调度）');
    // 终点到达 to 区域
    assert.deepEqual(moves[moves.length - 1].slice(1), [640, 160]);
  } finally { await device.close(); }
});

test('scroll：内容语义 direction（down=deltaY 正），形状 {scrolls,changed}', async () => {
  const { device, calls } = await makeDevice();
  try {
    const result = await device.scroll('down', { max: 2 });
    assert.ok(typeof result.scrolls === 'number' && result.scrolls >= 1);
    assert.ok(typeof result.changed === 'boolean');
    // 假页面树不变 → stopWhenNoChange 第一步即停
    assert.equal(result.scrolls, 1);
    assert.equal(result.changed, false);
    const wheels = calls.filter(([name]) => name === 'wheel');
    assert.ok(wheels.length >= 1);
    assert.ok(wheels[0][2] > 0, 'down=前进=deltaY 正');
    const up = await device.scroll('up', { max: 1 });
    assert.ok(up.scrolls >= 1);
    const upWheels = calls.filter(([name]) => name === 'wheel');
    assert.ok(upWheels[upWheels.length - 1][2] < 0, 'up=deltaY 负');
  } finally { await device.close(); }
});

test('waitForElement：空 selector 结构化报错；命中返回 appeared/matched/inWebView:false', async () => {
  const { device } = await makeDevice();
  try {
    const empty = await device.waitForElement('');
    assert.equal(empty.appeared, false);
    assert.match(empty.error, /selector 为空/);
    const hit = await device.waitForElement('text=确定', { timeoutMs: 1000 });
    assert.equal(hit.appeared, true);
    assert.equal(hit.matched, '确定');
    assert.equal(hit.inWebView, false); // Web 本身就是 web，恒 false
    const miss = await device.waitForElement('text=不存在', { timeoutMs: 300, intervalMs: 50 });
    assert.equal(miss.appeared, false);
    assert.equal(miss.matched, null);
  } finally { await device.close(); }
});

test('waitForAnyElement：多 selector 任一命中；matched 带 selector 前缀', async () => {
  const { device } = await makeDevice();
  try {
    const hit = await device.waitForAnyElement(['text=不存在', 'text=确定'], { timeoutMs: 1000 });
    assert.equal(hit.appeared, true);
    assert.match(hit.matched, /^text=确定 → /);
    const empty = await device.waitForAnyElement([]);
    assert.equal(empty.appeared, false);
    assert.match(empty.error, /selectors 为空/);
  } finally { await device.close(); }
});

test('waitIdle：静态页连续 quiet 次同 hash 即 stable', async () => {
  const { device } = await makeDevice();
  try {
    const result = await device.waitIdle({ quiet: 2, intervalMs: 10, timeoutMs: 2000 });
    assert.equal(result.stable, true);
    assert.ok(result.dumps >= 2);
  } finally { await device.close(); }
});

// —— 契约时间语义：waitFor*/waitIdle 剩余预算下传 + evaluate 悬挂竞速 ——
test('waitForElement：busy 页面 evaluate 悬挂不得穿透 timeoutMs（withDeadline 竞速）', async () => {
  // evaluate 悬挂 5s，调用方预算 1.2s：必须在 ~1.2s+下限保护内返回 appeared:false，而非等满 5s
  const { device } = await makeDevice({ hangEvaluateMs: 5000 });
  try {
    const startedAt = Date.now();
    const result = await device.waitForElement('text=不存在', { timeoutMs: 1200, intervalMs: 50 });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.appeared, false);
    // MIN_DUMP_BUDGET_MS=1000 下限保护：首轮 fresh dump 至少给 1s，总耗时上界≈2.5s（远小于悬挂 5s）
    assert.ok(elapsed < 3000, `waitForElement 被 evaluate 悬挂穿透: ${elapsed}ms`);
  } finally { await device.close(); }
});

test('waitIdle：busy 页面 evaluate 悬挂不得穿透 timeoutMs', async () => {
  const { device } = await makeDevice({ hangEvaluateMs: 5000 });
  try {
    const startedAt = Date.now();
    const result = await device.waitIdle({ quiet: 2, intervalMs: 50, timeoutMs: 1200 });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.stable, false);
    assert.ok(elapsed < 3000, `waitIdle 被 evaluate 悬挂穿透: ${elapsed}ms`);
  } finally { await device.close(); }
});

test('dumpTree：timeoutMs 下传 ariaSnapshotJSON；timeouts.dump 接线默认预算', async () => {
  const { device, calls } = await makeDevice({ deviceOpts: { timeouts: { dump: 2500 } } });
  try {
    await device.dumpTree({ fresh: true, timeoutMs: 1500 });
    const snapCall = calls.filter(([name]) => name === 'ariaSnapshotJSON').pop();
    assert.equal(snapCall[1].timeout, 1500, '显式 timeoutMs 优先');
    calls.length = 0;
    await device.dumpTree({ fresh: true });
    const defaultCall = calls.filter(([name]) => name === 'ariaSnapshotJSON').pop();
    assert.equal(defaultCall[1].timeout, 2500, '缺省走 timeouts.dump');
  } finally { await device.close(); }
});

test('timeouts.command 接线 launch/terminate 导航超时', async () => {
  const { device, calls } = await makeDevice({ deviceOpts: { timeouts: { command: 4000 } } });
  try {
    assert.equal((await device.launch('https://example.com')).ok, true);
    const launchGoto = calls.filter(([name, u]) => name === 'goto' && u === 'https://example.com').pop();
    assert.equal(launchGoto[2].timeout, 4000, 'launch 导航超时走 timeouts.command');
    assert.equal((await device.terminate()).ok, true);
    const blankGoto = calls.filter(([name, u]) => name === 'goto' && u === 'about:blank').pop();
    assert.equal(blankGoto[2].timeout, 4000, 'terminate 导航超时走 timeouts.command');
  } finally { await device.close(); }
});

test('assertNoCrash：页面存活 + origin 匹配 expected（URL 或 origin 形态）', async () => {
  const { device } = await makeDevice({ url: 'https://juejin.cn/post/1' });
  try {
    const ok = await device.assertNoCrash('https://juejin.cn');
    assert.equal(ok.ok, true);
    assert.equal(ok.alive, true);
    assert.equal(ok.foreground, 'https://juejin.cn');
    const byUrl = await device.assertNoCrash('https://juejin.cn/post/1');
    assert.equal(byUrl.ok, true); // 完整 URL 取 origin 比对
    const wrong = await device.assertNoCrash('https://other.com');
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /前台已离开/);
    const noExpected = await device.assertNoCrash();
    assert.equal(noExpected.ok, true); // 缺省退化为页面存活
  } finally { await device.close(); }
});

test('processAlive：page 存活 true；close 后 false', async () => {
  const { device } = await makeDevice();
  assert.equal(await device.processAlive('ignored-pkg'), true);
  await device.close();
  assert.equal(await device.processAlive(), false);
});

test('cachePeek/invalidateCache：只读缓存不触发 dump；invalidate 清空树与 VLM 缓存', async () => {
  const { device } = await makeDevice();
  try {
    assert.equal(device.cachePeek(), null);
    await device.dumpTree();
    assert.ok(device.cachePeek()?.nodes?.length > 0);
    device.vlmCache.set('k', { bounds: [0, 0, 1, 1] });
    device.invalidateCache();
    assert.equal(device.cachePeek(), null);
    assert.equal(device.vlmCache.size, 0);
  } finally { await device.close(); }
});

test('browserFacts：附加方法返回 {browserVersion,viewport,userAgent}（CLI facts web 分支用）', async () => {
  const { device } = await makeDevice();
  try {
    const facts = await device.browserFacts();
    assert.equal(facts.browserVersion, '158.0.8127.88');
    assert.deepEqual(facts.viewport, { w: 1280, h: 800 });
    assert.equal(facts.userAgent, 'FakeChrome/158.0');
  } finally { await device.close(); }
});

test('close：释放浏览器（browser.close 被调）', async () => {
  const { device, calls } = await makeDevice();
  await device.close();
  assert.ok(calls.some(([name]) => name === 'browser.close'));
});

// —— browser.js 入口签名（§3.1 / §4.4 cdp 留缝）——
test('createBrowser：mode=cdp 首期抛「暂未实现」（接口留缝，不静默回退 launch）', async () => {
  await assert.rejects(() => createBrowser({ mode: 'cdp', cdpUrl: 'http://localhost:9222' }), /暂未实现/);
  await assert.rejects(() => createBrowser({ mode: 'cdp' }), /暂未实现/);
});

test('createBrowser：未知 mode 响亮报错', async () => {
  await assert.rejects(() => createBrowser({ mode: 'firefox' }), /未知浏览器模式/);
});

test('createBrowser：launch 用 chrome channel + viewport 1280×800 + deviceScaleFactor:1', async () => {
  const fake = makeFakePlaywright();
  const session = await createBrowser({ playwright: fake.pw });
  try {
    const launchCall = fake.calls.find(([name]) => name === 'launch');
    assert.equal(launchCall[1].channel, 'chrome');
    assert.equal(launchCall[1].headless, true);
    const ctxCall = fake.calls.find(([name]) => name === 'newContext');
    assert.deepEqual(ctxCall[1].viewport, { width: 1280, height: 800 });
    assert.equal(ctxCall[1].deviceScaleFactor, 1);
    assert.deepEqual(DEFAULT_VIEWPORT, { width: 1280, height: 800 });
  } finally { await session.close(); }
});

test('createBrowser：chrome channel 失败回退 chromium；两者皆败提示安装命令', async () => {
  const attempts = [];
  const pw = {
    chromium: {
      async launch(opts) {
        attempts.push(opts);
        if (opts.channel === 'chrome') throw new Error('chrome not found');
        return {
          async newContext() { return { async newPage() { return {}; } }; },
          async close() {},
        };
      },
    },
  };
  const session = await createBrowser({ playwright: pw });
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].channel, undefined);
  await session.close();

  const pwBothFail = { chromium: { async launch() { throw new Error('no binary'); } } };
  await assert.rejects(() => createBrowser({ playwright: pwBothFail }), /npx playwright install chromium/);
});

// —— 评审修复回归：inputText 置脏按动作发出判定（R1）+ 回读校验目标位置 ——

test('inputText：回读不一致（ok:false）仍置脏——click 已发出页面可能已变（R1 对齐 Android）', async () => {
  const { device } = await makeDevice({ readInfo: { value: '被脚本改写的值', isPassword: false, coversPoint: true } });
  try {
    await device.dumpTree();
    assert.ok(device.cachePeek(), '前置：缓存 fresh');
    const result = await device.inputText([8, 60, 68, 88], '期望文本');
    assert.equal(result.ok, false);
    assert.match(result.error, /回读不一致/);
    assert.equal(device.cachePeek(), null, 'ok:false 也必须置脏（动作已发出）');
    assert.ok(device.cacheStats().dirtyResets >= 1);
  } finally { await device.close(); }
});

test('inputText：焦点不在输入控件（ok:false）仍置脏', async () => {
  const { device } = await makeDevice({ readInfo: null });
  try {
    await device.dumpTree();
    const result = await device.inputText([8, 60, 68, 88], '文本');
    assert.equal(result.ok, false);
    assert.match(result.error, /焦点不在输入控件/);
    assert.equal(device.cachePeek(), null, 'ok:false 也必须置脏');
  } finally { await device.close(); }
});

test('inputText：焦点转移但回读值一致 → ok:true 并附 warning', async () => {
  // 页面脚本把焦点转到包装层（coversPoint=false）但值已正确写入：以「值」为准判成功，
  // 否则 agent 会重输覆盖已填内容。
  const { device, calls } = await makeDevice({ readInfo: { value: '期望文本', isPassword: false, coversPoint: false } });
  try {
    const result = await device.inputText([8, 60, 68, 88], '期望文本');
    assert.equal(result.ok, true);
    assert.equal(result.readBack, '期望文本');
    assert.match(result.warning, /回读值与预期一致/);
    // 回读 evaluate 须收到目标点位参数（供页面内 rect 覆盖判定）
    const readCall = calls.filter(([name, arg]) => name === 'evaluate' && Array.isArray(arg)).pop();
    assert.deepEqual(readCall[1], [38, 74], '回读须传点击点位');
  } finally { await device.close(); }
});

test('inputText：焦点转移且回读值不一致 → ok:false 如实报错', async () => {
  const { device } = await makeDevice({ readInfo: { value: '别的值', isPassword: false, coversPoint: false } });
  try {
    const result = await device.inputText([8, 60, 68, 88], '期望文本');
    assert.equal(result.ok, false);
    assert.match(result.error, /焦点已不在目标输入框/);
  } finally { await device.close(); }
});

test('inputText：回读一致 ok:true 正常置脏', async () => {
  const { device } = await makeDevice({ readInfo: { value: '期望文本', isPassword: false, coversPoint: true } });
  try {
    await device.dumpTree();
    const result = await device.inputText([8, 60, 68, 88], '期望文本');
    assert.equal(result.ok, true);
    assert.equal(result.readBack, '期望文本');
    assert.equal(device.cachePeek(), null);
  } finally { await device.close(); }
});

// —— 评审修复回归：key back 区分无历史与导航异常 ——

test('key back：goBack 抛错（导航真失败）返回 ok:false 附原因，不吞异常', async () => {
  const { device } = await makeDevice({ goBackError: '导航失败' });
  try {
    await device.dumpTree();
    const result = await device.key('back');
    assert.equal(result.ok, false);
    assert.match(result.error, /back 导航失败/);
    assert.match(result.error, /导航失败/);
    assert.ok(device.cachePeek(), 'ok:false 不置脏（页面未确认变化）');
  } finally { await device.close(); }
});

test('key back：无历史可退（goBack 返回 null）仍 ok:true', async () => {
  const { device } = await makeDevice(); // 假 goBack 缺省返回 null
  try {
    const result = await device.key('back');
    assert.equal(result.ok, true);
    assert.equal(result.error, null);
  } finally { await device.close(); }
});

// —— 评审修复回归：launch 失败不动缓存；显式 0 时长语义 ——

test('launch：goto 失败（ok:false）不作废基线不置脏（页面未变，省一次 dump）', async () => {
  const { device } = await makeDevice({ gotoError: 'net::ERR_CONNECTION_REFUSED' });
  try {
    await device.dumpTree();
    assert.ok(device.cachePeek(), '前置：缓存 fresh');
    const result = await device.launch('https://unreachable.invalid');
    assert.equal(result.ok, false);
    assert.match(result.error, /ERR_CONNECTION_REFUSED/);
    assert.ok(device.cachePeek(), 'launch 失败不得丢缓存');
    assert.equal(device.cacheStats().dirtyResets, 0);
  } finally { await device.close(); }
});

test('launch：协议校验失败（goto 未发出）同样不动缓存', async () => {
  const { device } = await makeDevice();
  try {
    await device.dumpTree();
    const result = await device.launch('file:///etc/passwd');
    assert.equal(result.ok, false);
    assert.ok(device.cachePeek());
  } finally { await device.close(); }
});

test('longPress/swipe：显式 durationMs=0 是瞬时手势，不落缺省 300/800ms', async () => {
  const { device, calls } = await makeDevice();
  try {
    calls.length = 0;
    const lp = await device.longPress([8, 60, 68, 88], 0);
    assert.equal(lp.ok, true);
    const downIdx = calls.findIndex(([name]) => name === 'down');
    const upIdx = calls.findIndex(([name]) => name === 'up');
    const between = calls.slice(downIdx + 1, upIdx);
    assert.deepEqual(between, [['waitForTimeout', 0]], '显式 0 → 延时 0，不得落 800');
    calls.length = 0;
    const sw = await device.swipe('bottom', 'top', { durationMs: 0 });
    assert.equal(sw.ok, true);
    const swDown = calls.findIndex(([name]) => name === 'down');
    const swUp = calls.findIndex(([name]) => name === 'up');
    const delays = calls.slice(swDown + 1, swUp).filter(([name]) => name === 'waitForTimeout');
    assert.equal(delays.length, 0, '显式 0 → 每步延时 0 不发 waitForTimeout');
  } finally { await device.close(); }
});