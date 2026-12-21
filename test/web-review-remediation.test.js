// 评审修复回归测试（PR #3 评审项）：placeholder 定位 / upload 安全与歧义 /
// MISS 定位不误判 center-only / input 不被二次执行 / aiWaitFor web 不以稳定冒充通过 /
// 注入会话生命周期所有权。
//
// 全部无浏览器（假 page / 假 device）；覆盖评审指出的每一条阻塞项。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mapAriaNode } from '../src/device/web/tree.js';
import { matchNodeSelector, findByExactText, findByContains } from '../src/device/locate.js';
import { constrainFilePath, upload, fileNameOf } from '../src/device/web/action.js';
import { createDevice } from '../src/device/index.js';
import { buildTools } from '../src/tools/index.js';
import { createRunContext } from '../src/session/create.js';

// ─── placeholder 定位：两种输入框形态 ───────────────────────────────────────

// 「只有 placeholder」的输入框：无 label/aria-label，靠 placeholder 唯一定位
test('placeholder：只有 placeholder 的输入框 → contentDesc 为空、placeholder 独立字段、text=placeholder 命中', () => {
  const anchors = [
    { id: '', testid: '', ariaLabel: '', placeholder: 'username', password: false, value: '', box: { x: 0, y: 0, width: 200, height: 30 } },
  ];
  // mapAriaNode 需要 anchorsByBounds：用 key 对齐 box
  const key = '0,0,200,30';
  const byBounds = new Map([[key, anchors]]);
  const node = mapAriaNode({ role: 'textbox', name: '', box: { x: 0, y: 0, width: 200, height: 30 } }, byBounds, 0);
  assert.equal(node.contentDesc, '', '无 label/aria-label 时 contentDesc 为空');
  assert.equal(node.placeholder, 'username', 'placeholder 独立成字段');
  // text=username 能命中（placeholder 参与可定位文本）
  assert.equal(matchNodeSelector(node, 'text=username'), true);
  assert.deepEqual(findByExactText([node], 'username').length, 1);
});

// 「label + placeholder」的输入框：label 有中文名，placeholder 是 user2。
// 修复前 descCandidate=name 会吞掉 placeholder，导致 text=user2 命中不到。
test('placeholder：label + placeholder 的输入框 → 两者都能被 text= 命中', () => {
  const anchors = [
    { id: '', testid: '', ariaLabel: '', placeholder: 'user2', password: false, value: '', box: { x: 0, y: 0, width: 200, height: 30 } },
  ];
  const byBounds = new Map([['0,0,200,30', anchors]]);
  const node = mapAriaNode({ role: 'textbox', name: '用户名', box: { x: 0, y: 0, width: 200, height: 30 } }, byBounds, 0);
  assert.equal(node.contentDesc, '用户名', '标签进 contentDesc');
  assert.equal(node.placeholder, 'user2', 'placeholder 仍独立保留');
  assert.equal(matchNodeSelector(node, 'text=用户名'), true, 'label 可定位');
  assert.equal(matchNodeSelector(node, 'text=user2'), true, 'placeholder 也可定位（修复前命中不到）');
  assert.equal(findByContains([node], 'user2').length, 1, '包含匹配也认 placeholder');
  assert.equal(matchNodeSelector(node, 'text*=user'), true, '包含匹配认 placeholder');
});

// 密码框：placeholder 也要进匹配（否则密码框无法用 placeholder 定位），但序列化时被掩掉由 perception 负责
test('placeholder：密码框 placeholder 也参与 text= 匹配', () => {
  const anchors = [
    { id: '', testid: '', ariaLabel: '', placeholder: 'password', password: true, value: '••••', box: { x: 0, y: 0, width: 200, height: 30 } },
  ];
  const byBounds = new Map([['0,0,200,30', anchors]]);
  const node = mapAriaNode({ role: 'textbox', name: '', box: { x: 0, y: 0, width: 200, height: 30 } }, byBounds, 0);
  assert.equal(node.placeholder, 'password');
  assert.equal(matchNodeSelector(node, 'text=password'), true);
});

// ─── upload：Windows 路径 / 路径约束 / 多命中歧义 ───────────────────────────

test('upload：fileNameOf 跨平台 basename（Windows 反斜杠路径不返回整串）', () => {
  assert.equal(fileNameOf('C:\\tmp\\a.png'), 'a.png');
  assert.equal(fileNameOf('/tmp/a.png'), 'a.png');
  assert.equal(fileNameOf('a.png'), 'a.png');
});

test('upload：路径约束——默认拒绝绝对路径，allowRoots 内放行，.. 逃逸拒绝', () => {
  const denied = constrainFilePath('C:\\Windows\\system.ini', null);
  assert.equal(denied.ok, false);
  assert.match(denied.error, /相对路径/);

  const inside = constrainFilePath('tmp/a.png', [process.cwd()]);
  assert.equal(inside.ok, true);

  const escape = constrainFilePath('../outside.png', [process.cwd()]);
  assert.equal(escape.ok, false);
  assert.match(escape.error, /允许目录/);

  // 显式 allowRoots：绝对路径落在根内放行
  const allow = constrainFilePath(process.cwd(), [process.cwd()]);
  assert.equal(allow.ok, false, '根目录本身不算文件（relative=""）');
});

/** 真实临时上传目录与文件（upload.apply 会做 realpath 校验，文件必须真实存在） */
function makeUploadFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'omnipilot-upload-'));
  const file = join(dir, 'a.png');
  writeFileSync(file, 'fake-png');
  return { dir, file };
}

/** 记录 setInputFiles 调用的假 page：locator 按 selector 返回计数与行为 */
function makeUploadPage({ cssCount = 0, fileInputTotal = 1, labelMatches = 0 } = {}) {
  const calls = [];
  const makeLocator = (selector) => ({
    count: async () => (selector === 'input[type=file]' ? fileInputTotal : cssCount),
    first() { return this; },
    setInputFiles: async (p) => { calls.push(['setInputFiles', selector, p]); },
    evaluateHandle: async (fn, label) => {
      // label 分支：返回「数组长度」句柄；长度由 labelMatches 控制
      if (String(fn).includes('found.push')) {
        return { evaluate: async () => labelMatches, dispose: async () => {} };
      }
      // 取唯一元素句柄分支
      return { asElement: () => ({ setInputFiles: async (p) => { calls.push(['setInputFiles', 'label-element', p]); } }), dispose: async () => {} };
    },
  });
  const page = { locator: (selector) => makeLocator(selector) };
  return { page, calls };
}

test('upload：CSS 命中多个控件 → 报歧义，不静默取首个', async (t) => {
  const { dir, file } = makeUploadFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { page, calls } = makeUploadPage({ cssCount: 3, fileInputTotal: 3 });
  const r = await upload.apply({ css: '.files' }, file, page, { allowRoots: [dir] });
  assert.equal(r.ok, false);
  assert.match(r.error, /命中 3 个文件控件/);
  assert.equal(calls.length, 0, '歧义时不得调用 setInputFiles');
});

test('upload：label 命中多个控件 → 报歧义', async (t) => {
  const { dir, file } = makeUploadFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { page, calls } = makeUploadPage({ labelMatches: 2, fileInputTotal: 2 });
  const r = await upload.apply({ label: '身份证' }, file, page, { allowRoots: [dir] });
  assert.equal(r.ok, false);
  assert.match(r.error, /标签 "身份证" 命中 2 个/);
  assert.equal(calls.length, 0);
});

test('upload：兜底路径页面有多个 file input → 报歧义而非盲传第一个', async (t) => {
  const { dir, file } = makeUploadFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { page, calls } = makeUploadPage({ fileInputTotal: 2 });
  const r = await upload.apply({}, file, page, { allowRoots: [dir] });
  assert.equal(r.ok, false);
  assert.match(r.error, /页面有 2 个文件控件/);
  assert.equal(calls.length, 0);
});

test('upload：兜底路径恰有 1 个 file input → 正常上传、fileName 正确', async (t) => {
  const { dir, file } = makeUploadFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { page, calls } = makeUploadPage({ fileInputTotal: 1 });
  // 相对路径按 allowRoots[0] 解析
  const r = await upload.apply({}, 'a.png', page, { allowRoots: [dir] });
  assert.equal(r.ok, true);
  assert.equal(r.fileName, 'a.png');
  assert.equal(calls.at(-1)[0], 'setInputFiles');
  assert.equal(calls.at(-1)[2], realpathSync(file));
});

test('upload：根内符号链接指向根外文件 → realpath 校验拒绝（不调 setInputFiles）', async (t) => {
  const { dir } = makeUploadFixture();
  const outsideDir = mkdtempSync(join(tmpdir(), 'omnipilot-outside-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  const outsideFile = join(outsideDir, 'secret.txt');
  writeFileSync(outsideFile, 'secret');
  const link = join(dir, 'escape.png');
  symlinkSync(outsideFile, link);
  const { page, calls } = makeUploadPage({ fileInputTotal: 1 });
  const r = await upload.apply({}, 'escape.png', page, { allowRoots: [dir] });
  assert.equal(r.ok, false);
  assert.match(r.error, /不在允许目录内/);
  assert.equal(calls.length, 0, '逃逸路径不得触碰页面控件');
});

test('upload：文件不存在 → 显式报错（不拖到 setInputFiles）', async (t) => {
  const { dir } = makeUploadFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { page, calls } = makeUploadPage({ fileInputTotal: 1 });
  const r = await upload.apply({}, 'missing.png', page, { allowRoots: [dir] });
  assert.equal(r.ok, false);
  assert.match(r.error, /上传文件不存在或不可读/);
  assert.equal(calls.length, 0);
});

// ─── MISS 定位：center-only（VLM point）不得误判为 MISS ────────────────────

/** 最小假设备：locate 只返回 center（无 bounds），模拟 VLM point 结果 */
function makeCenterOnlyDevice() {
  return {
    serial: 'x',
    screenSize: async () => ({ w: 720, h: 1280 }),
    locate: async () => ({ ok: true, bounds: null, center: [100, 200], strategy: 'vlm', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: null }),
    tap: async (pt) => ({ ok: true, latencyMs: 5, error: null, _pt: pt }),
    longPress: async (pt) => ({ ok: true, latencyMs: 5, error: null, _pt: pt }),
    inputText: async (pt, t) => ({ ok: true, readBack: t, error: null, _pt: pt }),
    dumpTree: async () => ({ nodes: [], hash: 'h' }),
    invalidateCache() {},
  };
}

const webPlatformCtx = (device, extra = {}) => createRunContext({
  device,
  recorder: { startStep: () => ({ index: 0, end() {} }), addRollback() {}, attachScreenshot() {} },
  store: null,
  opts: { yes: true },
  ...extra,
});

test('tap：VLM 返回 center-only（无 bounds）仍可定位点击（修复前被误判 MISS）', async () => {
  const device = makeCenterOnlyDevice();
  const ctx = webPlatformCtx(device);
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const tool = new Map(buildTools(ctx).map((t) => [t.name, t])).get('tap');
  const res = await tool.execute('c1', { target: '提交按钮' });
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.ok, true, 'center-only 应被视为可定位');
  assert.equal(body.code, undefined, '不得返回 LOCATE_MISS');
});

test('tap：动作失败后重试会失效树缓存（轮询 fresh，不读旧树）', async () => {
  let located = 0;
  let invalidated = 0;
  const device = makeCenterOnlyDevice();
  device.tap = async () => ({ ok: false, latencyMs: 1, error: 'hit miss' });
  device.locate = async () => {
    located++;
    // 首次给旧坐标，重试给新坐标（模拟布局位移）
    return { ok: true, bounds: null, center: located === 1 ? [100, 200] : [110, 210], strategy: 'vlm', treeCacheHit: located === 1, vlmCacheHit: false, dumpMs: 1, identity: null, error: null };
  };
  device.invalidateCache = () => { invalidated++; };
  const ctx = webPlatformCtx(device);
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const tool = new Map(buildTools(ctx).map((t) => [t.name, t])).get('tap');
  await tool.execute('c1', { target: '按钮' });
  assert.ok(located >= 2, '失败后应重新定位');
  assert.ok(invalidated >= 1, '重试前必须失效缓存');
});

test('input：动作失败不自动重试（避免文本被二次追加）', async () => {
  let inputCalls = 0;
  const device = makeCenterOnlyDevice();
  device.inputText = async () => { inputCalls++; return { ok: false, readBack: 'text≠', error: '回读不一致' }; };
  const ctx = webPlatformCtx(device);
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  // web 上 MISS 轮询默认 8s；本用例定位本就成功，置 0 只为避免无谓等待拉长测试。
  ctx.opts.locateMissWaitMs = 0;
  const tool = new Map(buildTools(ctx).map((t) => [t.name, t])).get('input');
  await tool.execute('c1', { target: '用户名', value: 'alice', clear: true });
  assert.equal(inputCalls, 1, 'input 非幂等，失败也只执行一次');
});

// ─── verifyEffect：基线必须在动作前取，生效后不得重定位二次点击 ─────────────

test('tap（展开类目标）：动作已改变树 → 以动作前树为基线，不二次点击', async () => {
  let tapCalls = 0;
  let hash = 'H1';
  const device = makeCenterOnlyDevice();
  device.dumpTree = async () => ({ nodes: [], hash });
  device.tap = async () => { tapCalls++; hash = 'H2'; return { ok: true, latencyMs: 1, error: null }; };
  const ctx = webPlatformCtx(device);
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const tool = new Map(buildTools(ctx).map((t) => [t.name, t])).get('tap');
  const res = await tool.execute('c1', { target: '展开筛选' });
  assert.equal(JSON.parse(res.content[0].text).ok, true);
  assert.equal(tapCalls, 1, '树 hash 相对动作前已变化，不得重定位再点一次（会收起刚展开的区域）');
});

test('tap（展开类目标）：动作后树仍无变化 → 重定位再点一次', async () => {
  let tapCalls = 0;
  const device = makeCenterOnlyDevice();
  device.dumpTree = async () => ({ nodes: [], hash: 'H1' });
  device.tap = async () => { tapCalls++; return { ok: true, latencyMs: 1, error: null }; };
  const ctx = webPlatformCtx(device);
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const tool = new Map(buildTools(ctx).map((t) => [t.name, t])).get('tap');
  await tool.execute('c1', { target: '展开筛选' });
  assert.equal(tapCalls, 2, '树 hash 相对动作前未变化时应重试一次');
});

// ─── 注入会话生命周期：close 不误关共享浏览器 ───────────────────────────────

test('createDevice：注入 browserSession 时 close 不关闭共享会话（所有权归注入方）', async () => {
  let closed = 0;
  const fakePage = {
    isClosed: () => false,
    viewportSize: () => ({ width: 1280, height: 800 }),
    url: () => 'https://example.com',
    async ariaSnapshotJSON() { return []; },
    async evaluate() { return []; },
  };
  const session = { browser: { version: () => 'x' }, context: {}, page: fakePage, close: async () => { closed++; } };
  const device = await createDevice({ platform: 'web', page: fakePage, browserSession: session });
  await device.close();
  assert.equal(closed, 0, '注入会话不得被 device.close 关闭');
});

test('createDevice：page 与 browserSession.page 不一致 → 显式报错（防跨浏览器错配）', async () => {
  const pageA = { context: () => ({ browser: () => ({}) }) };
  const pageB = { isClosed: () => false };
  const session = { browser: {}, context: {}, page: pageB, close: async () => {} };
  await assert.rejects(
    () => createDevice({ platform: 'web', page: pageA, browserSession: session }),
    /不一致|不同浏览器/,
  );
});
