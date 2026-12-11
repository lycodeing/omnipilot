// Web 平台包缝合测试（spec §5.1/§5.2）：注册 / lint 并集 / facts 键与采集分支 / pregrant 跳过 / L2 提示词。
// 无浏览器依赖：browserFacts 用 mock 门面注入；playwright 未安装也不影响本文件。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolvePlatform, listPlatforms } from '../src/platform/index.js';
import { webPlatform } from '../src/platform/web.js';
import { androidPlatform } from '../src/platform/android.js';
import { lintCaseText } from '../src/lint/rules.js';
import { collectDeviceFacts } from '../src/cli/device-facts.js';
import { pregrantPackage } from '../src/cli/pregrant.js';
import { assemblePrompt, PROJECT_ROOT } from '../src/session/prompt.js';
import { buildTools } from '../src/tools/index.js';

// —— 平台包注册与形状（spec §5.1）——
test('resolvePlatform：web 已注册，大小写不敏感', () => {
  assert.equal(resolvePlatform('web'), webPlatform);
  assert.equal(resolvePlatform('WEB').name, 'web');
  assert.ok(listPlatforms().includes('web'));
});

test('webPlatform：知识表形状对齐 spec §5.1', () => {
  assert.equal(webPlatform.name, 'web');
  assert.equal(webPlatform.displayName, 'Web');
  assert.equal(webPlatform.l2PromptFile, 'prompts/system.web.md');
  assert.deepEqual(webPlatform.factsProps, [], '无 getprop，factsProps 空表');
  assert.deepEqual(webPlatform.factsKeys, ['browserVersion', 'viewport', 'userAgent']);
  assert.deepEqual(webPlatform.grantablePermissions, [], 'pregrant 跳过依据');
  assert.deepEqual(webPlatform.systemDialogPackages, []);
  assert.deepEqual(webPlatform.residentSystemPackages, []);
  assert.equal(webPlatform.systemDialogPackagePattern, null, '弹窗自愈按 null 跳过');
  assert.equal(webPlatform.toolDescriptionExamples.read, 'class=web.button#index=1');
});

// —— lint 并集（rules.js 取全部注册平台 lintPlatformFragments 并集，零改自动纳入）——
test('lint：web 包片段表与 android 同表，并集不因注册翻倍', () => {
  assert.deepEqual(webPlatform.lintPlatformFragments, androidPlatform.lintPlatformFragments);
  const r = lintCaseText('steps:\n  - ai: x\nandroid: 1\nios: 1\nweb: 1\ndesktop: 1\ntasks: []');
  const hits = r.filter((i) => i.rule === 'platform-fragment');
  assert.equal(hits.length, 5, '五个平台片段各命中一次（并集去重）');
  assert.ok(hits.every((i) => i.level === 'error'));
});

test('lint：顶层 platform: web 是合法路径，不触发平台片段规则', () => {
  const r = lintCaseText('name: web 示例\nplatform: web\nsteps:\n  - aiTap: 热榜');
  assert.equal(r.filter((i) => i.rule === 'platform-fragment').length, 0);
});

// —— facts 采集 web 分支（mock 门面，无浏览器）——
const mockWebDevice = (over = {}) => ({
  browserFacts: async () => ({
    browserVersion: '142.0.7444.175',
    viewport: { w: 1280, h: 800 },
    userAgent: 'Mozilla/5.0 (Macintosh) HeadlessChrome/142.0.0.0',
  }),
  ...over,
});

test('collectDeviceFacts：web 分支调 browserFacts，factsKeys 全填充', async () => {
  const f = await collectDeviceFacts(mockWebDevice(), { platform: webPlatform });
  assert.equal(f.browserVersion, '142.0.7444.175');
  assert.deepEqual(f.viewport, { w: 1280, h: 800 });
  assert.ok(String(f.userAgent).includes('HeadlessChrome'));
  assert.deepEqual(f.screenSize, { w: 1280, h: 800 }, 'viewport 兜底为 screenSize（L2 占位符消费方零改）');
  assert.equal(f.netSupported, null, 'web 无 netStatus → 未探测（三态 null，不误判为不支持）');
});

test('collectDeviceFacts：web 门面缺 browserFacts 能力不抛错（typeof 探测降级）', async () => {
  const f = await collectDeviceFacts({}, { platform: webPlatform });
  assert.equal(f, null, '全部未采集 → null 走 assemblePrompt 缺省降级');
});

test('collectDeviceFacts：browserFacts 失败降级为 null 键，不阻断', async () => {
  const f = await collectDeviceFacts(mockWebDevice({
    browserFacts: async () => { throw new Error('浏览器启动失败'); },
  }), { platform: webPlatform });
  assert.equal(f, null, '全部未采集 → null 走 assemblePrompt 缺省降级');
});

test('collectDeviceFacts：browserFacts 失败但 screenSize 可用 → 部分降级不丢分辨率', async () => {
  const f = await collectDeviceFacts(mockWebDevice({
    screenSize: async () => ({ w: 1280, h: 800 }),
    browserFacts: async () => { throw new Error('浏览器启动失败'); },
  }), { platform: webPlatform });
  assert.deepEqual(f.screenSize, { w: 1280, h: 800 });
  assert.equal(f.browserVersion, null);
  assert.equal(f.viewport, null);
  assert.equal(f.userAgent, null);
});

test('collectDeviceFacts：android 路径不受 web 分支影响（回归）', async () => {
  const dev = {
    screenSize: async () => ({ w: 1080, h: 2400 }),
    getProp: async (k) => ({ 'ro.build.version.release': '15', 'ro.product.model': 'Pixel' }[k] ?? ''),
    netStatus: async () => ({ profile: 'unknown' }),
    browserFacts: async () => { throw new Error('android 不应调用'); },
  };
  const f = await collectDeviceFacts(dev);
  assert.equal(f.androidVersion, '15');
  assert.equal(f.deviceModel, 'Pixel');
  assert.equal(f.browserVersion, undefined, 'android facts 不含浏览器键');
});

// —— pregrant：grantablePermissions 为空的平台整体跳过 ——
test('pregrantPackage：web 平台跳过，不触碰设备', async () => {
  const device = {
    dumpsysPackage: async () => { throw new Error('web 不应调用 dumpsysPackage'); },
    pmGrant: async () => { throw new Error('web 不应调用 pmGrant'); },
  };
  const r = await pregrantPackage(device, 'https://juejin.cn', webPlatform);
  assert.deepEqual(r, { granted: [], failed: [] });
  const byName = await pregrantPackage(device, 'https://juejin.cn', 'web');
  assert.deepEqual(byName, { granted: [], failed: [] });
});

test('pregrantPackage：缺省 android 行为不变（回归）', async () => {
  const granted = [];
  const device = {
    dumpsysPackage: async () => 'requested permissions:\n      android.permission.CAMERA',
    pmGrant: async (perm) => { granted.push(perm); return { ok: true, error: null }; },
  };
  const r = await pregrantPackage(device, 'com.demo');
  assert.deepEqual(granted, ['android.permission.CAMERA']);
  assert.equal(r.failed.length, 0);
});

// —— L2 提示词（system.web.md 存在、占位符可填充、篇幅相称）——
test('system.web.md：文件存在且篇幅与 system.android.md 相称', () => {
  const web = fs.readFileSync(path.join(PROJECT_ROOT, 'prompts/system.web.md'), 'utf8');
  const android = fs.readFileSync(path.join(PROJECT_ROOT, 'prompts/system.android.md'), 'utf8');
  assert.ok(web.length > 0);
  assert.ok(web.length >= android.length * 0.5 && web.length <= android.length * 2,
    `篇幅相称（web ${web.length} vs android ${android.length} 字符）`);
  for (const ph of ['{{SCREEN_SIZE}}', '{{NET_PROFILE_SECTION}}', '{{TARGET_PACKAGE}}']) {
    assert.ok(web.includes(ph), `含占位符 ${ph}`);
  }
  assert.ok(!web.includes('{{ANDROID_VERSION}}'), '不得残留安卓专有占位符');
  assert.ok(!web.includes('{{DEVICE_MODEL}}'), '不得残留安卓专有占位符');
});

test('assemblePrompt：web 平台选 L2-web，facts 填充 viewport 与 net 降级段', () => {
  const r = assemblePrompt({
    mode: 'append',
    projectRoot: PROJECT_ROOT,
    platform: webPlatform,
    facts: {
      screenSize: { w: 1280, h: 800 },
      browserVersion: '142.0.7444.175',
      viewport: { w: 1280, h: 800 },
      userAgent: 'Mozilla/5.0 HeadlessChrome/142.0.0.0',
      netSupported: false,
      targetPackage: 'https://juejin.cn',
    },
  });
  assert.ok(r.contextLayers.some((l) => l.name === 'L2-web'), 'L2 层名为 L2-web');
  assert.ok(r.systemPrompt.includes('当前平台：Web'), 'web L2 内容在');
  assert.ok(r.systemPrompt.includes('1280×800'), 'viewport 经 SCREEN_SIZE 占位符填充');
  assert.ok(r.systemPrompt.includes('本平台不支持 `net` 命令'), 'net 不支持降级段（web 文案：平台性不支持）');
  assert.ok(r.systemPrompt.includes('https://juejin.cn'), '目标 URL 经 TARGET_PACKAGE 填充');
  assert.ok(!r.systemPrompt.includes('{{'), '占位符全部替换');
});

test('assemblePrompt：web facts 全缺时降级为查询提示，不虚构事实', () => {
  const r = assemblePrompt({ mode: 'append', projectRoot: PROJECT_ROOT, platform: webPlatform, facts: null });
  assert.ok(r.systemPrompt.includes('未预读，先用 screen 工具获取实际分辨率'));
  assert.ok(r.warnings.some((w) => w.includes('设备事实未采集完整')));
});

// —— 评审回归①：applyPregrant 接线（bin/ask.js 作用域内无 ctx，平台须显式传参）——
// applyPregrant 未导出且 bin/ask.js import 即执行 main()，无法直接单测调用；
// 按项目既有守护模式（cli-support.test.js 的 fail/releaseHeldSharedLock 源码断言）提取真实函数体执行。
const ASK_SRC = fs.readFileSync(path.join(PROJECT_ROOT, 'bin/ask.js'), 'utf8');

function extractAskFunction(name) {
  const start = ASK_SRC.indexOf(`async function ${name}(`);
  assert.ok(start > 0, `找到 ${name}`);
  const end = ASK_SRC.indexOf('\n}', start);
  assert.ok(end > start, `找到 ${name} 函数体结束`);
  return ASK_SRC.slice(start, end + 2);
}

test('applyPregrant：android --pregrant 真实函数体执行，terminate→pmGrant 全链不被静默吞掉', async () => {
  const body = extractAskFunction('applyPregrant');
  assert.ok(!/\bctx\./.test(body), 'applyPregrant 作用域内不得引用 ctx（runOne 局部变量，ReferenceError 会被外层 catch 吞掉）');
  const order = [];
  const device = {
    terminate: async (pkg) => { order.push(`terminate:${pkg}`); return { ok: true }; },
    dumpsysPackage: async () => 'requested permissions:\n      android.permission.CAMERA',
    pmGrant: async (perm) => { order.push(`grant:${perm}`); return { ok: true, error: null }; },
  };
  const resolveTargetPackage = (c) => c.targetPackage ?? null;
  // 函数体内 await import('../src/cli/pregrant.js') 是动态 import：new Function 无模块上下文，
  // 把该表达式文本替换为注入的 __loadPregrant（返回真实模块，不 mock pregrantPackage 本体）。
  const patched = body.replace("await import('../src/cli/pregrant.js')", 'await __loadPregrant()');
  assert.ok(patched.includes('__loadPregrant'), '动态 import 表达式已替换');
  const realModule = await import('../src/cli/pregrant.js');
  const fn = new Function('resolveTargetPackage', 'console', '__loadPregrant',
    `${patched}; return applyPregrant;`)(resolveTargetPackage, { warn: () => {} }, async () => realModule);
  await fn({ targetPackage: 'com.demo' }, device, { pregrant: true }, androidPlatform);
  assert.deepEqual(order, ['terminate:com.demo', 'grant:android.permission.CAMERA'],
    'terminate 后必须真正执行 pmGrant（旧 bug：ctx.platform ReferenceError 被吞，granted=[]）');
});

test('applyPregrant：web 平台整体跳过（不 terminate 不 grant）', async () => {
  const body = extractAskFunction('applyPregrant');
  const device = {
    terminate: async () => { throw new Error('web 不应 terminate'); },
    dumpsysPackage: async () => { throw new Error('web 不应 dumpsys'); },
    pmGrant: async () => { throw new Error('web 不应 grant'); },
  };
  const realModule = await import('../src/cli/pregrant.js');
  const patched = body.replace("await import('../src/cli/pregrant.js')", 'await __loadPregrant()');
  const fn = new Function('resolveTargetPackage', 'console', '__loadPregrant',
    `${patched}; return applyPregrant;`)((c) => c.targetPackage ?? null, { warn: () => {} }, async () => realModule);
  await fn({ targetPackage: 'https://juejin.cn' }, device, { pregrant: true }, webPlatform);
});

test('runOne 调用点：applyPregrant/collectAppVersion 显式传 ctx.platform（源码守护）', () => {
  assert.ok(/await applyPregrant\(caseObj, (?:runHandle\.)?device, flags, ctx\.platform\)/.test(ASK_SRC),
    'applyPregrant 调用点须传 ctx.platform');
  assert.ok(/await collectAppVersion\(caseObj, (?:runHandle\.)?device, ctx\.platform\)/.test(ASK_SRC),
    'collectAppVersion 调用点须传 ctx.platform');
  // app-init 平台守卫：web 目标是 URL，不得走 force-stop/pm clear
  assert.ok(/initPackageName\s*=\s*ctx\.platform\?\.name === 'android' \? resolveTargetPackage\(caseObj\) : null/.test(ASK_SRC),
    'initializeApp 仅 android 平台执行');
});

test('collectAppVersion：web 平台返回 null 不触碰设备（真实函数体执行）', async () => {
  const body = extractAskFunction('collectAppVersion');
  const device = { packageVersion: async () => { throw new Error('web 不应查 packageVersion'); } };
  const fn = new Function('resolveTargetPackage', `${body}; return collectAppVersion;`)((c) => c.targetPackage ?? null);
  assert.equal(await fn({ targetPackage: 'https://juejin.cn' }, device, webPlatform), null);
  // android 路径不变
  const androidDevice = { packageVersion: async (pkg) => (pkg === 'com.demo' ? '9.9.9' : null) };
  assert.equal(await fn({ targetPackage: 'com.demo' }, androidDevice, androidPlatform), '9.9.9');
});

// —— 评审回归②：launch/terminate 工具层按平台分支（web=URL 协议校验）——
const makeWebCtx = (deviceOver = {}) => ({
  device: {
    launch: async () => ({ ok: true, error: null }),
    terminate: async () => ({ ok: true }),
    tap: async () => ({ ok: true, latencyMs: 1, error: null }),
    locate: async () => ({ ok: true, bounds: [0, 0, 10, 10], center: [5, 5], strategy: 'exact_text', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: null }),
    dumpTree: async () => ({ nodes: [], hash: 'h', dumpMs: 1, fromCache: false }),
    foreground: async () => ({ package: 'https://juejin.cn', activity: '/', resumedActivity: 'https://juejin.cn/' }),
    waitIdle: async () => ({ stable: true }),
    key: async () => ({ ok: true }),
    ...deviceOver,
  },
  platform: webPlatform,
  recorder: null,
  store: null,
  vars: new Map(),
  opts: { yes: true },
  secretCalls: [],
  mcp: null, confirm: null, chat: null, vlm: null,
  runStartMs: Date.now(), currentStepIndex: 0, assertions: [],
});
const contentOf = (r) => JSON.parse(r.content.find((c) => c.type === 'text').text);

test('launch 工具：web 平台放行 http/https URL（不再被 android 包名白名单误拦）', async () => {
  let launched = null;
  const ctx = makeWebCtx({ launch: async (id) => { launched = id; return { ok: true, error: null }; } });
  const tool = buildTools(ctx).find((t) => t.name === 'launch');
  const r = await tool.execute('id1', { appId: 'https://juejin.cn' }, undefined, undefined, {});
  assert.equal(contentOf(r).ok, true);
  assert.equal(launched, 'https://juejin.cn');
});

test('launch/terminate 工具：web 平台拒非 http/https 协议与非法 URL，不触达设备', async () => {
  let touched = 0;
  const ctx = makeWebCtx({
    launch: async () => { touched++; return { ok: true }; },
    terminate: async () => { touched++; return { ok: true }; },
  });
  const tools = buildTools(ctx);
  const launch = tools.find((t) => t.name === 'launch');
  const terminate = tools.find((t) => t.name === 'terminate');
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', '不是URL']) {
    const r = await launch.execute('id1', { appId: bad }, undefined, undefined, {});
    assert.equal(contentOf(r).ok, false, `launch 应拒 ${bad}`);
    const r2 = await terminate.execute('id2', { packageName: bad }, undefined, undefined, {});
    assert.equal(contentOf(r2).ok, false, `terminate 应拒 ${bad}`);
  }
  assert.equal(touched, 0, '非法目标不得触达设备层');
  const ok = await terminate.execute('id3', { packageName: 'https://juejin.cn' }, undefined, undefined, {});
  assert.equal(contentOf(ok).ok, true, '合法 URL terminate 放行');
});

test('launch/terminate 工具：android 包名白名单行为不变（回归）', async () => {
  const ctx = makeWebCtx();
  ctx.platform = androidPlatform;
  const tools = buildTools(ctx);
  const r = await tools.find((t) => t.name === 'launch').execute('id1', { appId: 'com.x; rm -rf /' }, undefined, undefined, {});
  assert.equal(contentOf(r).ok, false);
  assert.match(contentOf(r).error, /包名非法/);
  const ok = await tools.find((t) => t.name === 'launch').execute('id2', { appId: 'com.normal.app' }, undefined, undefined, {});
  assert.equal(contentOf(ok).ok, true);
});

// —— 评审回归③：写动作前弹窗预检的平台守卫（web 页面「同意」按钮不得被引擎抢点）——
test('handlePopupBeforeAction：web 平台跳过 android 弹窗扫描（cookie 条不被自动点掉/back 导航走）', async () => {
  let tapped = 0; let keyed = 0; let dumped = 0;
  const cookieNode = { index: 1, text: '同意', cls: 'web.button', resourceId: '', contentDesc: '', clickable: true, bounds: [0, 0, 100, 40], center: [50, 20], children: [] };
  const ctx = makeWebCtx({
    dumpTree: async () => { dumped++; return { nodes: [{ ...cookieNode, index: 0, text: 'root', children: [cookieNode] }], hash: 'h', dumpMs: 1, fromCache: false }; },
    tap: async () => { tapped++; return { ok: true, latencyMs: 1, error: null }; },
    key: async () => { keyed++; return { ok: true }; },
    locate: async (t) => (t === '同意' || t === '热榜'
      ? { ok: true, bounds: [0, 0, 100, 40], center: [50, 20], strategy: 'exact_text', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: null }
      : { ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: 'miss' }),
  });
  const tool = buildTools(ctx).find((t) => t.name === 'tap');
  const r = await tool.execute('id1', { target: '热榜' }, undefined, undefined, {});
  assert.equal(contentOf(r).ok, true);
  assert.equal(tapped, 1, '只点用例目标一次；弹窗预检不得抢点「同意」');
  assert.equal(keyed, 0, '不得盲按 back（web=历史后退，把页面导航走）');
});

test('handlePopupBeforeAction：android 弹窗自愈行为不变（回归）', async () => {
  let dismissed = 0;
  const ctx = makeWebCtx({
    foreground: async () => ({ package: 'com.google.android.permissioncontroller', activity: 'Grant' }),
    dumpTree: async () => ({ nodes: [], hash: 'h', dumpMs: 1, fromCache: false }),
    locate: async (t) => (t === '允许' || t === '热榜'
      ? { ok: true, bounds: [0, 0, 10, 10], center: [5, 5], strategy: 'exact_text', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: null }
      : { ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: 'miss' }),
    tap: async () => { dismissed++; return { ok: true, latencyMs: 1, error: null }; },
  });
  ctx.platform = androidPlatform;
  const tool = buildTools(ctx).find((t) => t.name === 'tap');
  await tool.execute('id1', { target: '热榜' }, undefined, undefined, {});
  assert.ok(dismissed >= 2, 'android 写动作前仍先关弹窗再点目标');
});

// —— 评审回归④：静态 facts 缓存跨平台串用 ——
test('collectDeviceFacts：同一 serial 先 android 后 web 不串用缓存', async () => {
  const serial = `cache-cross-${Date.now()}`;
  const androidDev = {
    screenSize: async () => ({ w: 1080, h: 2400 }),
    getProp: async (k) => ({ 'ro.build.version.release': '15', 'ro.product.model': 'Pixel' }[k] ?? ''),
    netStatus: async () => ({ profile: 'unknown' }),
  };
  const fa = await collectDeviceFacts(androidDev, { serial, platform: androidPlatform });
  assert.deepEqual(fa.screenSize, { w: 1080, h: 2400 });
  const fw = await collectDeviceFacts(mockWebDevice(), { serial, platform: webPlatform });
  assert.deepEqual(fw.screenSize, { w: 1280, h: 800 }, 'web 不得命中 android 缓存');
  assert.equal(fw.browserVersion, '142.0.7444.175');
  assert.deepEqual(fw.viewport, { w: 1280, h: 800 });
  assert.ok(fw.userAgent, 'userAgent 不得丢失');
  // 同平台同 serial 仍命中缓存（第二次不再调门面）
  let calls = 0;
  const counting = mockWebDevice({ browserFacts: async () => { calls++; return { browserVersion: 'x', viewport: { w: 1, h: 1 }, userAgent: 'y' }; } });
  await collectDeviceFacts(counting, { serial: `${serial}-w`, platform: webPlatform });
  await collectDeviceFacts(counting, { serial: `${serial}-w`, platform: webPlatform });
  assert.equal(calls, 1, '同平台同 serial 缓存仍生效');
});

// —— 评审回归⑤：web facts 审计/net 段/浏览器键显式填充 ——
test('assemblePrompt：web 完整 facts 不报安卓键缺失警告，browserVersion/userAgent 显式填充', () => {
  const r = assemblePrompt({
    mode: 'append', projectRoot: PROJECT_ROOT, platform: webPlatform,
    facts: {
      screenSize: { w: 1280, h: 800 },
      browserVersion: '142.0.7444.175',
      viewport: { w: 1280, h: 800 },
      userAgent: 'Mozilla/5.0 HeadlessChrome/142.0.0.0',
      netSupported: null,
      targetPackage: 'https://juejin.cn',
    },
  });
  assert.ok(!r.warnings.some((w) => w.includes('设备事实未采集完整')), '完整采集不得误报缺失');
  assert.ok(r.systemPrompt.includes('142.0.7444.175'), 'browserVersion 经 BROWSER_VERSION 占位符显式填充');
  assert.ok(r.systemPrompt.includes('HeadlessChrome/142.0.0.0'), 'userAgent 经 USER_AGENT 占位符显式填充');
  assert.ok(r.systemPrompt.includes('本平台不支持 `net` 命令'), 'web netSupported=null → 不支持段（非未探测段）');
  assert.ok(!r.systemPrompt.includes('先用 `net_status` 确认'), '不得指引模型调必然失败的 net_status');
});

test('assemblePrompt：web 残缺 facts 按 web 键审计（不拿 androidVersion/deviceModel 误报）', () => {
  const r = assemblePrompt({
    mode: 'append', projectRoot: PROJECT_ROOT, platform: webPlatform,
    facts: { screenSize: { w: 1280, h: 800 }, browserVersion: null, userAgent: null, netSupported: null },
  });
  const warn = r.warnings.find((w) => w.includes('设备事实未采集完整'));
  assert.ok(warn, '残缺仍 warn');
  assert.ok(warn.includes('browserVersion') && warn.includes('userAgent'));
  assert.ok(!warn.includes('androidVersion') && !warn.includes('deviceModel'), '不得按安卓键审计');
});

test('assemblePrompt：web TARGET_PACKAGE 缺省文案是 URL 语义；裁剪标签平台化', () => {
  const r = assemblePrompt({ mode: 'append', projectRoot: PROJECT_ROOT, platform: webPlatform, facts: null });
  assert.ok(r.systemPrompt.includes('确认当前页面 URL'), 'web 缺省文案不得说「前台包名」');
  assert.ok(!r.systemPrompt.includes('确认前台包名'));
  // 预算压到只裁 L2：标签须自述 Web 段而非「安卓段」
  const trimmed = assemblePrompt({ mode: 'none', projectRoot: PROJECT_ROOT, platform: webPlatform, facts: null, budget: 200 });
  assert.ok(trimmed.systemPrompt.includes('Web 段过长'), 'L2-web 裁剪标签平台化');
  assert.ok(!trimmed.systemPrompt.includes('安卓段'));
});

test('net_status/net_profile 工具：门面无 netStatus/netSetProfile 时返回预期 ok:false 不抛异常', async () => {
  const ctx = makeWebCtx(); // mock web 门面无 netStatus/netSetProfile
  const tools = buildTools(ctx);
  const st = await tools.find((t) => t.name === 'net_status').execute('id1', {}, undefined, undefined, {});
  assert.equal(contentOf(st).ok, false);
  assert.match(contentOf(st).error, /不支持 net/);
  const pf = await tools.find((t) => t.name === 'net_profile').execute('id2', { profile: '3g' }, undefined, undefined, {});
  assert.equal(contentOf(pf).ok, false);
  assert.match(contentOf(pf).error, /不支持 net/);
});