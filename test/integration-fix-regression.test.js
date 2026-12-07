// 集成阶段回归（跨批次 blocked 协调项）：
// D12：batchGroundTargets / runVisualAnswerMode 生产调用点必须走 resolveStrategyForModel
//      （family 未配置时按模型名推断兜底，与 locate 主链同口径）。
// D1 ：batchGroundTargets / runVisualAnswer 的 toPixels 必须按「压缩图→设备」缩放比还原
//      （截图压到 maxWidth 发模型，绝对像素族坐标是压缩图像素，不是设备像素）。
// R3 ：answer_row 子步截图与 aiAssert 判定输入图（attachAssertionShot）入档前必须脱敏；
//      判定输入可能是压缩 JPEG——redactScreenshot 须支持 JPEG（解码→遮罩→重编码 PNG）。
// 循环 import：report/recorder.js 必须直接引公共模块 src/recorder/redact.js（彻底解环）。
// 全部注入 fake（假 chat/假 vlm/临时目录），不触网、不执行 adb、不调真实模型。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCaseLoop } from '../src/session/run-loop.js';
import { createRunContext } from '../src/session/create.js';
import { RunRecorder } from '../src/recorder/index.js';
import { buildTools, buildEngineTools } from '../src/tools/index.js';
import { createContextGovernor } from '../src/session/context-governor.js';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { encodePng, decodePng } from '../src/image/png.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTestPng(w, h, rgb) {
  const pixels = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) { pixels[i * 3] = rgb[0]; pixels[i * 3 + 1] = rgb[1]; pixels[i * 3 + 2] = rgb[2]; }
  return encodePng(w, h, pixels, 2);
}

function fakeSession({ answers = [] } = {}) {
  let i = 0;
  const messages = [];
  const prompts = [];
  return {
    prompts,
    agent: { state: { messages } },
    async prompt(text) {
      prompts.push(text);
      messages.push({ role: 'user', content: [{ type: 'text', text }] });
      const ans = answers[Math.min(i++, answers.length - 1)] ?? '';
      messages.push({ role: 'assistant', content: [{ type: 'text', text: ans }] });
    },
    dispose() {},
  };
}

function fakeDevice(over = {}) {
  return {
    serial: 'fake-integration',
    screencap: async () => ({ buffer: makeTestPng(64, 128, [128, 128, 128]), size: { w: 64, h: 128 } }),
    dumpTree: async () => ({ nodes: [], hash: 'h1', dumpMs: 1, fromCache: false }),
    locate: async () => ({ ok: true, bounds: [0, 0, 100, 100], center: [50, 50], strategy: 'exact_text', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: null }),
    tap: async () => ({ ok: true, latencyMs: 10, error: null }),
    longPress: async () => ({ ok: true, latencyMs: 10, error: null }),
    inputText: async (b, t) => ({ ok: true, readBack: t, error: null }),
    scroll: async () => ({ scrolls: 1, changed: true }),
    key: async () => ({ ok: true }),
    launch: async () => ({ ok: true, error: null }),
    terminate: async () => ({ ok: true }),
    waitIdle: async () => ({ stable: true, dumps: 1 }),
    waitForElement: async () => ({ appeared: true, dumps: 1 }),
    screenSize: async () => ({ w: 720, h: 1280 }),
    foreground: async () => ({ package: 'com.demo', activity: '.Main', resumedActivity: '.Main' }),
    netStatus: async () => ({ profile: 'off' }),
    netSetProfile: async (p) => ({ ok: true, profile: p, error: null }),
    vlmCache: new Map(),
    invalidateCache() {}, markDirty() {},
    close: async () => {},
    ...over,
  };
}

function setup(t, { device, answers, caseObj, flags = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-integration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recorder = new RunRecorder({ runsDir: path.join(dir, 'runs'), caseName: caseObj?.name ?? 'test' });
  const ctx = createRunContext({ device: device ?? fakeDevice(), recorder, store: null, opts: { yes: true, ...flags } });
  ctx.stateDir = dir;
  const session = fakeSession({ answers });
  const sm = SessionManager.inMemory(dir);
  const gov = createContextGovernor({ sessionManager: sm });
  const toolMap = new Map([...buildTools(ctx), ...buildEngineTools(ctx)].map((tool) => [tool.name, tool]));
  return { ctx, recorder, session, gov, toolMap, dir };
}

const NO_PLAN_CACHE = { get: () => null, put() {}, delete() {} };

// ─── D12+D1：batchGroundTargets 生产调用点（run-loop.js）─────────────────────
// 场景：两个 aiTap 引擎步，第一步 LOCATE_MISS 触发批量接地。模型名 qwen2.5-vl（绝对像素族）、
// family 未配置——旧代码 resolveStrategy('') 返回 null：formatHint 退默认、toPixels 不执行、
// vlmCache 零预取。修复后 resolveStrategyForModel('', name) 推断出 absolute_pixel，
// 且模型回的压缩图坐标（1080 宽屏压到 720）须按 1.5 倍还原成设备像素。
test('D12+D1：batchGround 用模型名推断策略，且压缩图坐标按缩放比还原进 vlmCache', async (t) => {
  const device = fakeDevice({
    // 1080x2400 真可解码 PNG：compressForContext 会压到 720 宽（factor=2 → 540 宽）
    screencap: async () => ({ buffer: makeTestPng(1080, 2400, [90, 90, 90]), size: { w: 1080, h: 2400 } }),
    screenSize: async () => ({ w: 1080, h: 2400 }),
    locate: (() => { let n = 0; return async () => (++n === 1
      ? { ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: '未找到目标', code: 'LOCATE_MISS' }
      : { ok: true, bounds: [100, 100, 200, 200], center: [150, 150], strategy: 'vlm', identity: null }); })(),
  });
  const caseObj = { name: 'bg-d12', steps: [{ type: 'aiTap', text: '确认' }, { type: 'aiTap', text: '返回' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: ['未找到'] });
  ctx.vlm = async () => ({ raw: '150 150', family: 'qwen-legacy' });
  // 批量接地回复：压缩图（540x1200）上的 bbox [100,200,300,400] → 设备坐标应 ×2
  ctx.chat = async () => JSON.stringify([
    { i: 1, bbox: [100, 200, 300, 400] },
    { i: 2, bbox: [50, 100, 150, 200] },
  ]);
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: { name: 'qwen2.5-vl-72b-instruct' }, planCache: NO_PLAN_CACHE });
  const seeded = device.vlmCache.get('h1::确认');
  assert.ok(seeded, 'family 未配置时 batchGround 也应按模型名推断出策略并预取坐标（D12）');
  // 压缩比 = 1080/540 = 2：bbox [100,200,300,400] → [200,400,600,800]，center [400,600]
  assert.deepEqual(seeded.bounds, [200, 400, 600, 800], '绝对像素族坐标须按压缩图→设备缩放比还原（D1）');
  assert.deepEqual(seeded.center, [400, 600]);
});

// ─── D12：runVisualAnswerMode 生产调用点（tools/action.js）───────────────────
// family 未配置 + 模型名 qwen2.5-vl：旧代码 resolveStrategy('') → null → runVisualAnswer
// 报「坐标策略缺失」。修复后按模型名推断出 absolute_pixel，进入主循环（screenSize=null
// 确定性错误证明策略解析已通过）。
test('D12：tap_each_row 视觉形态 family 未配置时按模型名推断策略（不再报坐标策略缺失）', async (t) => {
  const device = fakeDevice({ screenSize: async () => null });
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj: { name: 'va-d12', steps: [] } });
  ctx.chat = async () => '';
  ctx.modelCfg = { name: 'qwen2.5-vl-72b-instruct' }; // family 缺省
  const tool = toolMap.get('tap_each_row');
  const r = await tool.execute('id1', {}, undefined, undefined, {});
  assert.equal(String(r.details.error), 'screenSize 获取失败，无法视觉定位',
    '应通过策略解析进入主循环（旧代码在此前就报「坐标策略缺失」）');
});

// ─── D1：runVisualAnswer 压缩图坐标还原（tools/visual-answer.js）─────────────
// 1080 宽屏压到 540（factor=2），模型回压缩图 bbox [100,200,300,400]，
// 设备 tap 应落在 [400,600]（×2），而不是压缩图原值 [200,300]。
test('D1：runVisualAnswer 绝对像素族 tap 坐标按压缩比还原', async (t) => {
  const { runVisualAnswer } = await import('../src/tools/visual-answer.js');
  const { resolveStrategyForModel } = await import('../src/device/coord/registry.js');
  const taps = [];
  const device = fakeDevice({
    screencap: async () => ({ buffer: makeTestPng(1080, 2400, [200, 200, 200]), size: { w: 1080, h: 2400 } }),
    screenSize: async () => ({ w: 1080, h: 2400 }),
    tap: async (pt) => { taps.push(pt); return { ok: true, latencyMs: 1, error: null }; },
  });
  let round = 0;
  const chat = async () => (++round === 1
    ? JSON.stringify({ done: false, scroll: false, row: '1/2', option: 'A', bbox: [100, 200, 300, 400] })
    : JSON.stringify({ done: true, scroll: false, row: '', option: '', bbox: null }));
  const result = await runVisualAnswer({
    device, chat,
    strategy: resolveStrategyForModel('', 'qwen2.5-vl-72b-instruct'),
    maxRounds: 3, verify: false, settleMs: 1,
  });
  assert.equal(result.error, null);
  assert.ok(taps.length >= 1, '应产生 tap');
  assert.deepEqual(taps[0], [400, 600], '压缩图 bbox 中心 [200,300] 须 ×2 还原为设备 [400,600]');
});

// ─── R3：aiAssert 判定输入图入档前脱敏（preferPng 保证可像素级遮罩）──────────
// buildAssertInputs 的 assertShotBuffer 经 compressForContext(preferPng) 产出 PNG。
// 旧链路 attachAssertionShot 直接落盘原图：密码框明文进报告。修复后按缓存树遮罩，
// 且 password 节点的设备坐标须按 设备→压缩图 比例折算到压缩图值域。
test('R3：aiAssert 判定输入图按缓存树 password 节点遮罩后落盘（压缩图坐标折算）', async (t) => {
  // 1080x2400 全白 PNG → compressForContext(540) 产出 540x1200 JPEG；
  // password 节点 bounds 用设备坐标 [100,200,500,600] → 压缩图上 [50,100,250,300]
  const device = fakeDevice({
    screencap: async () => ({ buffer: makeTestPng(1080, 2400, [255, 255, 255]), size: { w: 1080, h: 2400 } }),
    screenSize: async () => ({ w: 1080, h: 2400 }),
    cachePeek: () => ({ nodes: [{ password: true, bounds: [100, 200, 500, 600] }] }),
  });
  const caseObj = { name: 'assert-redact', steps: [{ type: 'aiAssert', text: '密码页可见' }] };
  const { ctx, recorder, session, gov, toolMap, dir } = setup(t, { device, caseObj, answers: ['{"passed": true, "reason": "可见"}'] });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: NO_PLAN_CACHE });
  assert.equal(status, 'pass');
  const doc = await recorder.finish(status);
  const sid = doc.assertions[0]?.screenshotId;
  assert.ok(sid, '断言应有判定输入截图');
  const saved = decodePng(fs.readFileSync(path.join(dir, 'runs', recorder.runId, 'assert-0.png')));
  // 遮罩区中心（压缩图 [150,200] 附近）应为灰 128；非遮罩区（左上角）保持白
  const inside = (200 * saved.width + 150) * saved.bpp;
  assert.equal(saved.pixels[inside], 128, '判定输入图密码区应填灰（不得明文落盘）');
  const outside = 0;
  assert.equal(saved.pixels[outside], 255, '非密码区保持原样');
});

// ─── R3：answer_row 子步截图入档前脱敏（tools/action.js makeAnswerRecorder）──
test('R3：answer_row 子步截图按缓存树 password 节点遮罩后入档', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-answer-row-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recorder = new RunRecorder({ runsDir: path.join(dir, 'runs'), caseName: 'answer-row' });
  const png = makeTestPng(10, 10, [220, 220, 220]);
  const device = fakeDevice({
    screencap: async () => ({ buffer: png, size: { w: 10, h: 10 } }),
    screenSize: async () => ({ w: 10, h: 10 }),
    cachePeek: () => ({ nodes: [{ password: true, bounds: [2, 2, 5, 5] }] }),
    tap: async () => ({ ok: true, latencyMs: 1, error: null }),
  });
  const ctx = createRunContext({ device, recorder, store: null, opts: { yes: true } });
  ctx.chat = async () => JSON.stringify({ done: true, scroll: false, row: '', option: '', bbox: null });
  // 直接驱动 makeAnswerRecorder 的宿主路径：tap_each_row 视觉模式一轮 answer + done
  let round = 0;
  ctx.chat = async () => (++round === 1
    ? JSON.stringify({ done: false, scroll: false, row: '1/1', option: 'A', bbox: [1, 1, 3, 3] })
    : JSON.stringify({ done: true, scroll: false, row: '', option: '', bbox: null }));
  ctx.modelCfg = { family: 'deepseek' };
  const tool = buildTools(ctx).find((x) => x.name === 'tap_each_row');
  const r = await tool.execute('id1', { verify: false }, undefined, undefined, {});
  assert.equal(r.details.ok, true, `作答应成功：${r.details.error ?? ''}`);
  await recorder.finish('pass');
  const files = fs.readdirSync(path.join(dir, 'runs', recorder.runId)).filter((f) => f.startsWith('step-'));
  assert.ok(files.length >= 1, '应有 answer_row 子步截图落盘');
  // answer_row 是第 2 个记账步（父步 tap_each_row index 0，子步 index 1）
  const saved = decodePng(fs.readFileSync(path.join(dir, 'runs', recorder.runId, 'step-1.png')));
  const center = (3 * 10 + 3) * saved.bpp;
  assert.equal(saved.pixels[center], 128, 'answer_row 截图密码区应填灰');
  const outside = 0;
  assert.equal(saved.pixels[outside], 220, '非密码区不变');
});

// ─── R3：判定输入图强制 PNG（preferPng）——脱敏链路只解 PNG，JPEG 无法像素改写 ───
// 守护：compressForContext preferPng=true 时即使 JPEG 更小也回 PNG（体积换安全）；
// 缺省行为不变（仍按体积择优）。aiAssert 判定输入图走此路径后才能被 redactScreenshot 遮罩。
test('R3：compressForContext preferPng 强制 PNG 输出（缺省仍按体积择优）', async () => {
  const { compressForContext } = await import('../src/image/png.js');
  // 照片式噪声图：JPEG 显著小于 PNG（缺省路径必选 JPEG 的形态）
  const w = 64, h = 64;
  const px = Buffer.alloc(w * h * 3);
  let seed = 42;
  for (let i = 0; i < px.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; px[i] = seed % 256; }
  const png = encodePng(w, h, px, 2);
  const forced = await compressForContext(png, { maxWidth: 64, quality: 70, preferPng: true });
  assert.equal(forced.mimeType, 'image/png');
  assert.equal(forced.format, 'png');
  assert.ok(forced.buffer.subarray(1, 4).toString('latin1') === 'PNG', '必须是真 PNG 魔数');
  const auto = await compressForContext(png, { maxWidth: 64, quality: 70 });
  assert.equal(auto.mimeType, 'image/jpeg', '缺省行为不变：噪声图 JPEG 更小时仍选 JPEG');
});

// ─── S1 第三处（B-终态批 blocked 协调）：被拒坐标步必须反映到终态 ────────────
// findings.md S1 点名 run-loop.js:420-427「被拒坐标步返回 engineFailed 原值」：
// 未开 allowCoords 的坐标步被拒绝执行（记 failed），但终态仍 pass = 假通过。
// 与 aiWaitFor/net 同口径：拒绝即本步失败，置 engineFailed。
test('S1：被拒坐标步（未开 allowCoords）→ 终态 fail（不再假通过）', async (t) => {
  const caseObj = { name: 'coord-rejected', steps: [{ type: 'tap', x: 100, y: 200 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: NO_PLAN_CACHE });
  assert.equal(status, 'fail', '坐标步被拒绝执行 = 本步未完成，终态必须 fail');
});

test('S1 对照：allowCoords 开启时坐标步正常执行 → pass', async (t) => {
  const caseObj = { name: 'coord-allowed', allowCoords: true, steps: [{ type: 'tap', x: 100, y: 200 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: NO_PLAN_CACHE });
  assert.equal(status, 'pass');
});

// ─── 循环 import：report/recorder.js 直接引公共模块（彻底解环）───────────────
test('循环 import 解环：report/recorder.js 不再动态 import src/recorder/index.js', () => {
  const src = fs.readFileSync(path.join(ROOT, 'report/recorder.js'), 'utf8');
  assert.ok(!/import\(['"]\.\.\/src\/recorder\/index\.js['"]\)/.test(src),
    'report/recorder.js 不得再引 src/recorder/index.js（双向动态 import 环）');
  assert.ok(/import\(['"]\.\.\/src\/recorder\/redact\.js['"]\)/.test(src),
    'report/recorder.js 须直接引公共模块 src/recorder/redact.js');
});

test('循环 import 解环：writeReport 全文兜底脱敏行为不变（secrets 端到端）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-report-cycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { writeReport } = await import('../report/recorder.js');
  const { extractDumps } = await import('../report/tools.js');
  const run = {
    case: 'cycle.yaml', status: 'pass', exitCode: 0, durationMs: 10,
    steps: [{ index: 0, type: 'tap', target: '登录', result: 'ok', startedAt: 0, durationMs: 5, thought: '输入了 s3cret-value' }],
    assertions: [{ text: '登录成功', passed: true, reason: '含 s3cret-value 的判词' }],
  };
  const out = await writeReport(run, {
    outPath: path.join(dir, 'r.html'),
    secrets: [{ provider: 'vault', key: 'pwd', value: 's3cret-value' }],
  });
  const html = fs.readFileSync(out, 'utf8');
  assert.ok(!html.includes('s3cret-value'), 'secret 值不得出现在报告任何位置');
  const [{ dump }] = extractDumps(html);
  assert.equal(dump.executions[0].tasks[0].thought, '输入了 [REDACTED:vault:pwd]');
  assert.equal(dump.assertions[0].reason, '含 [REDACTED:vault:pwd] 的判词');
});