// run 循环编排测试（fake session + fake device，不真连）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCaseLoop } from '../src/session/run-loop.js';
import { makeAttachStepShot, lastAssistantFailure, assertModelOk, subscribeTurnToolCalls } from '../src/session/run-loop-helpers.js';
import { encodePng, decodePng } from '../src/image/png.js';
import { createRunContext } from '../src/session/create.js';
import { RunRecorder } from '../src/recorder/index.js';
import { buildTools, buildEngineTools } from '../src/tools/index.js';
import { createContextGovernor } from '../src/session/context-governor.js';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { cleanupDirAsync } from './helpers/cleanup.js';
import { fakeDevice, fakeSession, makeTestPng } from './helpers/fakes.js';

// timeout 终态逻辑由 runCaseLoop 承载；此处同时守护 recorder 支持 timeout 状态
test('timeout 终态：超预算 break 后 status 必须是 timeout 而非 pass', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-timeout-'));
  t.after(() => cleanupDirAsync(dir, [rec]));
  const rec = new RunRecorder({ runsDir: dir, caseName: 'timeout.yaml' });
  rec.startStep('tap', 'x').end();
  const doc = await rec.finish('timeout', { exitCode: 2 });
  assert.equal(doc.status, 'timeout');
  assert.equal(doc.exitCode, 2);
});

// 终态判定由 runCaseLoop 的 engineFailed 承载；此处守护 recorder 侧 engineLog 形状
test('引擎步失败终态：engineFailed 标记使零断言 run 判 fail', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-engine-'));
  t.after(() => cleanupDirAsync(dir, [rec]));
  const rec = new RunRecorder({ runsDir: dir, caseName: 'engine.yaml' });
  rec.setEngineLog([{ step: 0, type: 'aiTap', tool: 'tap', ok: false, error: 'LOCATE_MISS' }]);
  const doc = await rec.finish('fail', { exitCode: 1 });
  assert.equal(doc.status, 'fail');
  assert.equal(doc.engineLog[0].ok, false);
});

function setup(t, { device, answers, caseObj, flags = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-loop-'));
  t.after(() => cleanupDirAsync(dir, [recorder]));
  const recorder = new RunRecorder({ runsDir: path.join(dir, 'runs'), caseName: caseObj?.name ?? 'test' });
  const ctx = createRunContext({ device: device ?? fakeDevice(), recorder, store: null, opts: { yes: true, ...flags } });
  ctx.stateDir = dir;
  const session = fakeSession({ answers });
  const sm = SessionManager.inMemory(dir);
  const gov = createContextGovernor({ sessionManager: sm });
  const toolMap = new Map([...buildTools(ctx), ...buildEngineTools(ctx)].map((tool) => [tool.name, tool]));
  return { ctx, recorder, session, gov, toolMap, dir };
}

test('runCaseLoop：纯引擎步用例（aiTap）零模型往返，终态 pass', async (t) => {
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj: { name: 'engine', steps: [{ type: 'aiTap', text: '热榜' }] } });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true }, caseObj: { name: 'engine', steps: [{ type: 'aiTap', text: '热榜' }] }, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(session.prompts.length, 0, '引擎步零模型往返');
});

test('runCaseLoop：引擎步失败（降级也失败）→ 终态 fail', async (t) => {
  const device = fakeDevice({ locate: async () => ({ ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: 'LOCATE_MISS' }) });
  const caseObj = { name: 'engine-fail', steps: [{ type: 'aiTap', text: '不存在' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: ['未找到'] });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
});

test('runCaseLoop：aiAssert 数据类断言注入数据集事实', async (t) => {
  const caseObj = { name: 'assert', steps: [{ type: 'aiAssert', text: '数据集 hotlist 中至少有3条记录' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj, answers: ['{"passed": true, "reason": "7条"}'] });
  ctx.datasetWrites = new Map([['hotlist', 7]]);
  // _run 对齐 recorder.runId：断言事实按本 run 过滤（跨 run 残留不作证据），
  // fake 行须带本 run 元信息才能进样本。
  ctx.store = { read: async () => [{ title: 'A', _run: recorder.runId }, { title: 'B', _run: recorder.runId }, { title: 'C', _run: recorder.runId }] };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.ok(session.prompts[0].includes('数据集事实'), '断言提示词应注入数据集事实');
});

test('runCaseLoop：timeout 到点 → 终态 timeout', async (t) => {
  const caseObj = { name: 'timeout', steps: [{ type: 'aiTap', text: '热榜' }, { type: 'aiTap', text: '推荐' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true }, caseObj, runDeadline: Date.now() - 1000, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'timeout');
});

test('runCaseLoop：plan-cache 回放截图挂到最后一步（M6 回归）', async (t) => {
  const caseObj = { name: 'replay', steps: [{ type: 'ai', text: '点击热榜' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj, answers: [''] });
  const planCache = {
    get: () => ({ tool: 'tap', params: { target: '热榜' }, plan: [{ tool: 'tap', params: { target: '热榜' } }] }),
    put() {}, delete() {},
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache });
  assert.equal(status, 'pass');
  const doc = await recorder.finish('pass');
  const last = doc.steps[doc.steps.length - 1];
  assert.ok(last.screenshot, '回放最后一步应有截图（不再孤儿）');
});

// 守护：树不可用（uia2 槽冲突/busy）时跳过 waitIdle——它内部同样是 fresh dump，
// 在槽冲突下必超时空耗；普通 MISS 仍走 90s 等待（等 idle 后目标回到 a11y 树）。
test('runCaseLoop：LOCATE_MISS 降级不再 waitIdle（直接 VLM）', async (t) => {
  const missResult = (code) => ({ ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: '未找到目标', code });
  for (const code of ['TREE_UNAVAILABLE', null]) {
    let waitIdleCalls = 0;
    const device = fakeDevice({
      locate: async () => missResult(code),
      waitIdle: async () => { waitIdleCalls++; return { stable: true, dumps: 1 }; },
    });
    const caseObj = { name: 'gate', steps: [{ type: 'aiTap', text: '确认' }] };
    const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: ['未找到'] });
    await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
    assert.equal(waitIdleCalls, 0, `code=${code ?? 'null'} 时 MISS 降级不应调 waitIdle`);
  }
});

// 守护：VLM 降级点击后记录 verified（点击前后截屏差异），但不改终态判定——
// 画面变化≠点对了，槽冲突时 fresh dump 也不可用，只能作为证据不能当硬门槛。
test('runCaseLoop：VLM 降级记录 verified 且不因「无画面变化」改判 fail', async (t) => {
  const png = makeTestPng(100, 200, [128, 128, 128]);
  const device = fakeDevice({
    locate: (() => { let n=0; return async()=>(++n===1?{ok:false,bounds:null,center:null,strategy:'none',treeCacheHit:false,vlmCacheHit:false,dumpMs:1,identity:null,error:'LOCATE_MISS'}:{ok:true,bounds:[100,100,200,200],center:[150,150],strategy:'vlm',identity:null}); })(),
    screencap: async () => ({ buffer: png, size:{w:100,h:200} }),
  });
  const caseObj = { name:'v-verified', steps:[{type:'aiTap',text:'确认'}] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers:['未找到'] });
  ctx.vlm = async()=>({raw:'150 150',family:'deepseek'}); ctx.modelCfg={family:'deepseek'};
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags:{yes:true,quiet:true}, caseObj, runDeadline:0, modelCfg:{family:'deepseek'}, planCache:{get:()=>null,put(){},delete(){}} });
  assert.equal(status, 'pass', 'verified 不应改判终态');
  const log = (ctx.engineLog||[]).find(e=>String(e.type).includes('vlm-fallback'));
  assert.ok(log, 'engineLog 应有 VLM 降级记录');
  // 点击前后 screencap 返回同一张 PNG → screenSignature 相等 → verified 必须为 false。
  // 原断言 `typeof === 'boolean' || === null` 恒真（字段本身就是 boolean|null），改为
  // 断言具体值，真正锁住「画面无变化留证据」的语义。
  assert.equal(log.verified, false, '点击前后画面相同 → verified=false（证据可判定，不得为 null）');
});


// 守护：树不可用时跳过 batchGround——它首句就是 device.dumpTree()（无超时参数），槽冲突下
// 会阻塞到 dump 抛错（实测 30-60s）才进 catch，是 waitIdle 之外的另一处空耗来源；
// 且它写 vlmCache 的键依赖 tree.hash，树不可用时本就无意义。
// 判据：两个 aiTap 步，tap 固有的弹窗检测（handlePopupBeforeAction → detectDialog，
// dump 失败时 treeScan 还会回退重扫）实测恰好 3 次 dumpTree；batchGround 若被调用会再多 1 次。
// 用 dumpTree 调用次数守护，且必须做反向验证（还原修复应变红），否则是假绿。
test('runCaseLoop：locateCode=TREE_UNAVAILABLE 时跳过 batchGround（不多付 dumpTree）', async (t) => {
  let dumpCalls = 0;
  const device = fakeDevice({
    locate: (() => { let n = 0; return async () => (++n === 1
      ? { ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: '获取 UI 树失败', code: 'TREE_UNAVAILABLE' }
      : { ok: true, bounds: [100, 100, 200, 200], center: [150, 150], strategy: 'vlm', identity: null }); })(),
    dumpTree: async () => { dumpCalls++; throw new Error('uia2 busy'); },
    screencap: async () => ({ buffer: Buffer.from([1]), size: { w: 720, h: 1280 } }),
  });
  const caseObj = { name: 'gate-bg', steps: [{ type: 'aiTap', text: '确认' }, { type: 'aiTap', text: '返回' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: ['未找到'] });
  ctx.vlm = async () => ({ raw: '150 150', family: 'deepseek' });
  ctx.chat = async () => '';
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: { family: 'deepseek' }, planCache: { get: () => null, put() {}, delete() {} } });
  // 契约是「不过度 dump」：batchGround 被跳过时，dumpTree 次数只应来自弹窗检测固有序列。
  // 精确等于 3 会把弹窗检测的内部实现次数钉死成契约（实现一变就假红），故取上界：
  // >3 即说明 batchGround 被触发多付了一次 dump；下界 1 确保弹窗检测确实跑过
  // （若检测整体失效、计数为 0，则本守护是假绿）。反向验证：还原修复后 batchGround
  // 触发 → 计数 4 → 必红。
  assert.ok(dumpCalls >= 1 && dumpCalls <= 3, `应为弹窗检测固有的 ≤3 次 dump，多出说明 batchGround 被触发（实际 ${dumpCalls}）`);
});

// —— S1 回归：引擎直记账步（aiWaitFor/net）失败必须反映到终态 ——
// 评审 repro-04：单步 aiWaitFor 超时只写记账 failed、不置 engineFailed → run 假通过（exit 0）。

test('S1：单步 aiWaitFor 树等待超时 → 终态 fail（不再假通过）', async (t) => {
  const device = fakeDevice({ waitForElement: async () => ({ appeared: false, dumps: 1 }) });
  const caseObj = { name: 'wait-fail', steps: [{ type: 'aiWaitFor', text: '等待「结果页」出现', timeout: 300 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
});

test('S1：aiWaitFor 超时 + stopOnFailure 缺省 → fail-fast 终止后续步骤', async (t) => {
  const device = fakeDevice({ waitForElement: async () => ({ appeared: false, dumps: 1 }) });
  const caseObj = { name: 'wait-fail-fast', steps: [
    { type: 'aiWaitFor', text: '等待「结果页」出现', timeout: 300 },
    { type: 'aiTap', text: '热榜' },
  ] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
  const doc = await recorder.finish(status);
  assert.ok(!doc.steps.some((s) => s.type === 'tap'), 'fail-fast 后不应执行后续 aiTap');
});

test('S1：stopOnFailure:false 时 aiWaitFor 失败继续执行但终态仍 fail', async (t) => {
  const device = fakeDevice({ waitForElement: async () => ({ appeared: false, dumps: 1 }) });
  const caseObj = { name: 'wait-continue', stopOnFailure: false, steps: [
    { type: 'aiWaitFor', text: '等待「结果页」出现', timeout: 300 },
    { type: 'aiTap', text: '热榜' },
  ] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '显式允许继续 ≠ 允许假通过');
  const doc = await recorder.finish(status);
  assert.ok(doc.steps.some((s) => s.type === 'tap'), 'stopOnFailure:false 应继续执行后续步骤');
});

test('S1：web 平台无 selector aiWaitFor 树未稳定 → 终态 fail', async (t) => {
  const device = fakeDevice({ waitIdle: async () => ({ stable: false, dumps: 1 }) });
  const caseObj = { name: 'wait-web', steps: [{ type: 'aiWaitFor', text: '页面加载完毕', timeout: 300 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  ctx.platform = { name: 'web' };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
});

test('S1：net 步切网失败 → 终态 fail', async (t) => {
  const device = fakeDevice({ netSetProfile: async () => ({ ok: false, error: '设备不支持档位切换' }) });
  const caseObj = { name: 'net-fail', steps: [{ type: 'net', profile: 'weak-2g' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
});

test('S1 对照：aiWaitFor 成功 / net 成功不影响 pass 终态', async (t) => {
  const caseObj = { name: 'wait-ok', steps: [
    { type: 'aiWaitFor', text: '等待「结果页」出现', timeout: 300 },
    { type: 'net', profile: 'off' },
  ] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
});

test('S1：坐标步被拒（未开 allowCoords）→ 终态 fail（不再假通过）', async (t) => {
  const caseObj = { name: 'coord-rejected', steps: [{ type: 'tap', x: 100, y: 200 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '被拒绝执行 = 本步未完成，零断言也不能判 pass');
  const doc = await recorder.finish(status);
  assert.equal(doc.steps[0].result, 'failed');
});

// —— S3 回归：视觉确认空响应不得判「可见」 ——
// 评审 repro-04：WebView 命中后模型两次回空文本/只调工具 → answerText 空 → !explicitNo → confirmed=true。

test('S3：视觉确认模型两次回空文本 → aiWaitFor 记 failed 且终态 fail', async (t) => {
  const device = fakeDevice({ waitForElement: async () => ({ appeared: true, dumps: 1, inWebView: true }) });
  const caseObj = { name: 'visual-empty', steps: [{ type: 'aiWaitFor', text: '等待「支付确认页」出现', timeout: 5000 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: [''] });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '空响应不是「可见」的证据');
  const doc = await recorder.finish(status);
  assert.equal(doc.steps[0].result, 'failed');
});

test('S3：视觉确认模型只回工具调用（无文本）→ 终态 fail', async (t) => {
  const device = fakeDevice({ waitForElement: async () => ({ appeared: true, dumps: 1, inWebView: true }) });
  const caseObj = { name: 'visual-toolonly', steps: [{ type: 'aiWaitFor', text: '等待「支付确认页」出现', timeout: 5000 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  // 覆写 prompt：assistant 消息只含 toolCall，无 text part
  session.prompt = async (text) => {
    session.prompts.push(text);
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'screen', arguments: {} }] });
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
});

test('S3：视觉确认 NOT_VISIBLE 耗尽预算 → 终态 fail（叠加 S1 的对照）', async (t) => {
  const device = fakeDevice({ waitForElement: async () => ({ appeared: true, dumps: 1, inWebView: true }) });
  const caseObj = { name: 'visual-no', steps: [{ type: 'aiWaitFor', text: '等待「支付确认页」出现', timeout: 800 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: ['NOT_VISIBLE'] });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
});

test('S3 对照：视觉确认回 VISIBLE → pass；非 WebView 命中不做视觉确认', async (t) => {
  const caseObj = { name: 'visual-yes', steps: [{ type: 'aiWaitFor', text: '等待「支付确认页」出现', timeout: 5000 }] };
  const webHit = fakeDevice({ waitForElement: async () => ({ appeared: true, dumps: 1, inWebView: true }) });
  const a = setup(t, { device: webHit, caseObj, answers: ['VISIBLE'] });
  const ra = await runCaseLoop({ ctx: a.ctx, session: a.session, recorder: a.recorder, toolMap: a.toolMap, gov: a.gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(ra.status, 'pass');
  const nativeHit = fakeDevice({ waitForElement: async () => ({ appeared: true, dumps: 1, inWebView: false }) });
  const b = setup(t, { device: nativeHit, caseObj, answers: [''] });
  const rb = await runCaseLoop({ ctx: b.ctx, session: b.session, recorder: b.recorder, toolMap: b.toolMap, gov: b.gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(rb.status, 'pass');
  assert.equal(b.session.prompts.length, 0, '非 WebView 元素树命中即放行，零模型往返');
});

// —— S7 回归：计划缓存回放中工具抛错必须删缓存条目 ——
// withRecording 会把工具异常转成结构化失败，但 instrumentToolCalls 包装层/自定义工具
// 仍可能直接抛错；不删条目则中毒计划永久回放失败。

test('S7：回放中 tool.execute 抛错 → 删除缓存条目并回退模型路径', async (t) => {
  const caseObj = { name: 'replay-throw', steps: [{ type: 'ai', text: '点击热榜' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj, answers: ['完成'] });
  const tapTool = toolMap.get('tap');
  tapTool.execute = async () => { throw new Error('设备断连'); };
  const deleted = [];
  const planCache = {
    get: () => ({ tool: 'tap', params: { target: '热榜' }, plan: [{ tool: 'tap', params: { target: '热榜' } }] }),
    put() {},
    delete(key) { deleted.push(key); },
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache });
  assert.equal(deleted.length, 1, '抛错必须删除中毒缓存条目');
  assert.ok(session.prompts.length >= 1, '删条目后应回退模型规划路径');
  assert.notEqual(status, 'error', '回放抛错不应把整 run 打成 error');
});

// —— R3 回归：makeAttachStepShot（aiWaitFor/sleep/net 直记账步截图）必须与工具步同款脱敏 ——

test('R3：makeAttachStepShot 按缓存树 password 节点遮罩后入档', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-redact-'));
  t.after(() => cleanupDirAsync(dir, [recorder]));
  const recorder = new RunRecorder({ runsDir: path.join(dir, 'runs'), caseName: 'redact' });
  recorder.startStep('aiWaitFor', '等密码页').end({ result: 'ok' });
  // 10x10 全红 RGBA PNG，password 节点覆盖 [2,2,5,5]
  const png = encodePng(10, 10, Buffer.alloc(10 * 10 * 4).fill(0).map((_, i) => (i % 4 === 3 ? 255 : 220)), 6);
  const device = {
    screencap: async () => ({ buffer: png, size: { w: 10, h: 10 } }),
    cachePeek: () => ({ nodes: [{ password: true, bounds: [2, 2, 5, 5] }] }),
  };
  const attach = makeAttachStepShot(device, recorder);
  attach(0);
  await recorder.finish('pass'); // finish 前排空后台写盘
  const saved = decodePng(fs.readFileSync(path.join(dir, 'runs', recorder.runId, 'step-0.png')));
  const center = (3 * 10 + 3) * saved.bpp;
  assert.equal(saved.pixels[center], 128, '密码区应填灰（与工具步 redactShot 同口径）');
  const outside = (0 * 10 + 0) * saved.bpp;
  assert.equal(saved.pixels[outside], 220, '非密码区不变');
});

test('R3：无缓存树时 makeAttachStepShot 原图入档（尽力而为不阻断）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-redact-none-'));
  t.after(() => cleanupDirAsync(dir, [recorder]));
  const recorder = new RunRecorder({ runsDir: path.join(dir, 'runs'), caseName: 'redact-none' });
  recorder.startStep('sleep', '1s').end({ result: 'ok' });
  const png = encodePng(4, 4, Buffer.alloc(4 * 4 * 4, 200), 6);
  const device = { screencap: async () => ({ buffer: png, size: { w: 4, h: 4 } }) };
  makeAttachStepShot(device, recorder)(0);
  await recorder.finish('pass');
  const saved = fs.readFileSync(path.join(dir, 'runs', recorder.runId, 'step-0.png'));
  assert.deepEqual(saved, png, '无 cachePeek 时用原图');
});

// —— 特征测试：空轮重试（retryEmptyRound）与 VLM 降级动作分派（attemptVlmFallback）——
// 这两条路径此前零行为覆盖，重构（话术查表 / performGroundedAction 抽取）前先锁住现行为。
// 均经 runCaseLoop 间接触达：fake session 记录每轮 prompt 的文本与 images。

// 带 images 记录的 fake session：answers 按轮消费，耗尽后回 ''（模拟持续空响应）
function recordingSession({ answers = [] } = {}) {
  let i = 0;
  const messages = [];
  const calls = [];
  return {
    calls,
    agent: { state: { messages } },
    async prompt(text, opts) {
      calls.push({ text, images: opts?.images ?? [] });
      messages.push({ role: 'user', content: [{ type: 'text', text }] });
      const ans = i < answers.length ? answers[i++] : '';
      messages.push({ role: 'assistant', content: [{ type: 'text', text: ans }] });
    },
    dispose() {},
  };
}

test('特征：ai 步空轮重试三轮——首轮附屏、次轮去图、第三轮换措辞重发任务文本', async (t) => {
  const caseObj = { name: 'empty-retry', steps: [{ type: 'aiQuery', text: '点击热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] }); // 全程空响应
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass', 'ai 步无文本属正常（工具调用即交付），空轮不改终态');
  assert.equal(session.calls.length, 4, '1 次初始 prompt + 3 次空轮重试');
  assert.equal(session.calls[0].text, '点击热榜');
  assert.ok(session.calls[0].images.length > 0, '初始 prompt 附当前屏压缩图');
  assert.ok(session.calls[1].text.includes('（随附当前屏幕截图；直接调用工具执行，不要只描述意图）'), '第 1 次重试话术');
  assert.ok(session.calls[1].images.length > 0, '第 1 次重试附屏');
  assert.ok(session.calls[2].text.includes('（第二次重试。你必须现在调用至少一个工具执行上述任务；若确实无法执行，回复一行：BLOCKED: <原因>）'), '第 2 次重试话术');
  assert.equal(session.calls[2].images.length, 0, '第 2 次重试去图');
  assert.ok(session.calls[3].text.includes('（第三次重试，换一种说法）请执行：点击热榜。直接调用工具；无法执行则回复 BLOCKED: 原因'), '第 3 次重试换措辞并重发任务文本');
  assert.equal(session.calls[3].images.length, 0, '第 3 次重试去图');
});

test('特征：空轮重试拿到回答即停（不多催）', async (t) => {
  const caseObj = { name: 'empty-retry-stop', steps: [{ type: 'aiQuery', text: '点击热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['', '已完成操作'] });
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(session.calls.length, 2, '初始空轮 + 1 次重试拿到回答即停');
  assert.equal(ctx.lastThought, '已完成操作');
});

// —— 伪工具调用纠偏（实测回归：WMPF 重置步被模型"写"掉）——
// 上下文治理把历史工具轮折叠为「[调用工具 name {…}]」纯文本；小模型会照抄该格式进正文
// 并宣称已执行（零工具调用）。不纠偏则步骤假完成、后续步骤读到旧页面状态。

test('特征：动作步零工具调用 + 正文含伪调用 → 纠偏催促后真实执行', async (t) => {
  const caseObj = { name: 'fake-echo', steps: [{ type: 'ai', text: '点击「重置」按钮' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  let round = 0;
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (++round === 1) {
      // 首轮：把折叠历史的渲染格式当调用写进正文，实际零工具执行
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '[调用工具 tap {"target":"text=重置"}][调用工具 read {"selector":"text*=匹配结果："}] 已点击「重置」，统计刷新为 11 场。' }] });
    } else {
      // 纠偏后：真实调用 tap 工具再收尾
      await toolMap.get('tap').execute('c1', { target: '重置' });
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '已点击「重置」' }] });
    }
  };
  const { status, engineFailed } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass', '纠偏成功不应改终态');
  assert.equal(engineFailed, false);
  assert.equal(session.calls.length, 2, '初始 prompt + 1 次纠偏');
  assert.ok(session.calls[1].text.includes('没有实际调用任何工具'), '纠偏话术点破伪调用');
  assert.ok(session.calls[1].images.length > 0, '纠偏首轮附当前屏图');
  const doc = await recorder.finish(status);
  assert.ok(doc.steps.some((step) => step.type === 'tap'), '纠偏后应有真实 tap 记账');
});

test('特征：伪调用纠偏耗尽仍零执行 → 终态 fail 且 engineLog 留证（不假通过）', async (t) => {
  const caseObj = { name: 'fake-echo-unfixed', steps: [{ type: 'ai', text: '点击「重置」按钮' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  // 每轮都照抄伪调用、始终零工具执行
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '[调用工具 tap {"target":"text=重置"}] 已点击「重置」' }] });
  };
  const { status, engineFailed } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '动作步零执行不得判 pass');
  assert.equal(engineFailed, true);
  assert.equal(session.calls.length, 4, '1 次初始 + 3 次纠偏催促');
  const log = ctx.engineLog.find((entry) => entry.tool === 'hallucinated-tool-call');
  assert.ok(log, 'engineLog 应有伪调用记录');
  assert.equal(log.ok, false);
});

test('特征：真实工具调用与伪调用文本并存 → 不触发纠偏（本步已执行）', async (t) => {
  const caseObj = { name: 'fake-echo-mixed', steps: [{ type: 'ai', text: '点击「重置」按钮' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  let round = 0;
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (++round === 1) {
      await toolMap.get('tap').execute('c1', { target: '重置' });
      // 正文里带伪调用文本但本轮确实执行了工具 → 不得触发纠偏
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '[调用工具 tap {"target":"text=重置"}] 已点击「重置」' }] });
    } else {
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '不应到达' }] });
    }
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(session.calls.length, 1, '已执行工具即收尾，不多催');
});

test('特征：aiAssert 空响应不走空轮重试，走专用催答（话术为 JSON 判定）', async (t) => {
  const caseObj = { name: 'assert-nudge', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '断言无输出判 failed');
  assert.equal(session.calls.length, 4, '1 次判定 prompt + 3 轮会话催答（无 chat 兜底）');
  for (const call of session.calls.slice(1)) {
    assert.ok(call.text.includes('不要再调用工具。直接输出一行 JSON'), 'aiAssert 用专用催答话术而非空轮重试话术');
  }
  assert.equal(session.calls[1].images.length, 0, '催答第 1 轮不附图');
  assert.ok(session.calls[2].images.length > 0, '催答第 2 轮起附当前屏图');
});

// VLM 降级动作分派：long_press 走 device.longPress（durationMs 缺省 800），tap 走 device.tap。
// locate 首次 MISS（引擎步）、二次命中（VLM 降级），与既有 verified 用例同构。
function vlmFallbackDevice(over = {}) {
  let n = 0;
  const longPressCalls = [];
  const tapCalls = [];
  const device = fakeDevice({
    locate: async () => (++n === 1
      ? { ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: 'LOCATE_MISS' }
      : { ok: true, bounds: [100, 100, 200, 200], center: [150, 150], strategy: 'vlm', identity: null }),
    longPress: async (bounds, durationMs) => { longPressCalls.push({ bounds, durationMs }); return { ok: true, latencyMs: 10, error: null }; },
    tap: async (bounds) => { tapCalls.push({ bounds }); return { ok: true, latencyMs: 10, error: null }; },
    ...over,
  });
  return { device, longPressCalls, tapCalls };
}

test('特征：aiLongPress 引擎 MISS → VLM 降级调 longPress，durationMs 缺省 800', async (t) => {
  const { device, longPressCalls, tapCalls } = vlmFallbackDevice();
  const caseObj = { name: 'lp-default', steps: [{ type: 'aiLongPress', text: '确认' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: ['未找到'] });
  ctx.vlm = async () => ({ raw: '150 150', family: 'deepseek' });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: { family: 'deepseek' }, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(longPressCalls.length, 1, 'VLM 降级应调 device.longPress');
  assert.deepEqual(longPressCalls[0].bounds, [100, 100, 200, 200]);
  assert.equal(longPressCalls[0].durationMs, 800, '未声明 durationMs 时缺省 800');
  assert.equal(tapCalls.length, 0, 'long_press 不得走 tap');
  const log = ctx.engineLog.find((e) => String(e.type).includes('vlm-fallback'));
  assert.equal(log.tool, 'long_press');
  assert.equal(log.ok, true);
});

test('特征：aiLongPress 显式 durationMs 透传给 VLM 降级长按', async (t) => {
  const { device, longPressCalls } = vlmFallbackDevice();
  const caseObj = { name: 'lp-explicit', steps: [{ type: 'aiLongPress', text: '确认', durationMs: 1500 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: ['未找到'] });
  ctx.vlm = async () => ({ raw: '150 150', family: 'deepseek' });
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: { family: 'deepseek' }, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(longPressCalls.length, 1);
  assert.equal(longPressCalls[0].durationMs, 1500);
});

test('特征：aiTap 引擎 MISS → VLM 降级调 tap（不触 longPress）', async (t) => {
  const { device, longPressCalls, tapCalls } = vlmFallbackDevice();
  const caseObj = { name: 'tap-fallback', steps: [{ type: 'aiTap', text: '确认' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: ['未找到'] });
  ctx.vlm = async () => ({ raw: '150 150', family: 'deepseek' });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: { family: 'deepseek' }, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(tapCalls.length, 1, 'VLM 降级应调 device.tap');
  assert.deepEqual(tapCalls[0].bounds, [100, 100, 200, 200]);
  assert.equal(longPressCalls.length, 0);
});

test('特征：VLM 降级动作失败 → engineFailed 保留，终态 fail', async (t) => {
  const { device } = vlmFallbackDevice({ tap: async () => ({ ok: false, error: '注入失败' }) });
  const caseObj = { name: 'tap-fallback-fail', steps: [{ type: 'aiTap', text: '确认' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: ['未找到'] });
  ctx.vlm = async () => ({ raw: '150 150', family: 'deepseek' });
  const { status, engineFailed } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: { family: 'deepseek' }, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
  assert.equal(engineFailed, true);
  const log = ctx.engineLog.find((e) => String(e.type).includes('vlm-fallback'));
  assert.equal(log.ok, false);
  assert.equal(log.error, '注入失败');
});

// —— 特征测试：runCaseLoop 主循环调度（finally 三职责拆分前锁行为）——

test('特征：sleep/net 直记账步也产生消息 delta 记账（finally 全路径覆盖）', async (t) => {
  const caseObj = { name: 'delta-direct', steps: [{ type: 'sleep', seconds: 0 }, { type: 'net', profile: 'off' }, { type: 'aiQuery', text: '随便说点什么' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['好的'] });
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.deepEqual(ctx.stepMsgCounts, [0, 0, 2], 'sleep/net 无会话消息记 0；ai 步 user+assistant 记 2');
});

test('特征：断言失败优先于引擎失败归因，fail-fast 终止后续步骤', async (t) => {
  const caseObj = { name: 'assert-first', steps: [
    { type: 'aiAssert', text: '页面显示热榜' },
    { type: 'aiTap', text: '热榜' },
  ] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj, answers: ['{"passed": false, "reason": "未见热榜"}'] });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
  assert.equal(ctx.assertions.length, 1);
  assert.equal(ctx.assertions[0].passed, false);
  const doc = await recorder.finish(status);
  assert.ok(!doc.steps.some((s) => s.type === 'tap'), '断言失败后 fail-fast 不执行后续 aiTap');
});

test('特征：stopOnFailure:false 时断言失败继续执行但终态仍 fail', async (t) => {
  const caseObj = { name: 'assert-continue', stopOnFailure: false, steps: [
    { type: 'aiAssert', text: '页面显示热榜' },
    { type: 'aiTap', text: '热榜' },
  ] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj, answers: ['{"passed": false, "reason": "未见热榜"}'] });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
  const doc = await recorder.finish(status);
  assert.ok(doc.steps.some((s) => s.type === 'tap'), 'stopOnFailure:false 应继续执行后续步骤');
});

test('特征：步骤异常 → 终态 error 且终止后续步骤', async (t) => {
  const caseObj = { name: 'step-error', steps: [{ type: 'aiTap', text: '热榜' }, { type: 'aiTap', text: '推荐' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  // startStep 抛错发生在 executeEngineStep 之前/之中，穿透到步骤级 catch
  const origStartStep = recorder.startStep.bind(recorder);
  let n = 0;
  recorder.startStep = (...args) => { if (++n === 1) throw new Error('记账故障'); return origStartStep(...args); };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'error');
  assert.equal(session.prompts.length, 0, '异常后不执行后续步骤');
});

test('特征：aiQuery 带 name 时 prompt 追加落库提示；无工具无文本走空轮重试而非催报', async (t) => {
  const caseObj = { name: 'query-store', steps: [{ type: 'aiQuery', text: '提取热榜标题', name: 'hotlist' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.ok(session.calls[0].text.includes('（把结果用 data_extract 或 data_store 落到数据集「hotlist」'), 'aiQuery 落库提示');
  assert.ok(session.calls[0].text.includes('final: true'), '落库提示带 final 约定');
  assert.ok(session.calls[1].text.includes('（随附当前屏幕截图；直接调用工具执行，不要只描述意图）'), '无工具调用的空轮走重试话术');
});

test('特征：ai/aiAct 计划缓存写入——全部调用成功才 put，含非幂等工具不 put', async (t) => {
  const caseObj = { name: 'plan-write', steps: [{ type: 'ai', text: '点击热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['完成'] });
  const puts = [];
  const planCache = { get: () => null, put(key, value) { puts.push({ key, value }); }, delete() {} };
  // 模型路径真实调一次 tap 工具：必须在 runCaseLoop 启动后取 execute——
  // instrumentToolCalls 在循环入口就地包装 toolMap，提前捕获会绕过记账层。
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    await toolMap.get('tap').execute('c1', { target: '热榜' });
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '完成' }] });
  };
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache });
  assert.equal(puts.length, 1, '全部调用成功的 ai 步应写计划缓存');
  assert.equal(puts[0].value.tool, 'tap');
  assert.deepEqual(puts[0].value.plan, [{ tool: 'tap', params: { target: '热榜' } }]);
});

// —— 特征测试：三级催答分派与输入装配（settleAgentAnswer / buildStepInputs 拆分前锁行为）——

test('特征：aiQuery 已调工具但无收尾文本 → 催报话术（非落库形态）', async (t) => {
  const caseObj = { name: 'query-report', steps: [{ type: 'aiQuery', text: '查询当前网络档位' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  let round = 0;
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (++round === 1) {
      // 首轮：真实调一次只读工具（产生记账）但无文本 → 触发催报而非空轮重试
      await toolMap.get('net_status').execute('c1', {});
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'net_status', arguments: {} }] });
    } else {
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '当前档位 off' }] });
    }
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(session.calls.length, 2, '初始 prompt + 1 轮催报');
  assert.equal(session.calls[1].text, '不要再调用工具。用一句话报告你刚才查询/提取到的结果。');
  assert.equal(ctx.lastThought, '当前档位 off');
});

test('特征：aiQuery 带 name 且未落库 → 催报先放行落库再汇报', async (t) => {
  const caseObj = { name: 'query-store-nudge', steps: [{ type: 'aiQuery', text: '提取热榜标题', name: 'hotlist' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  let round = 0;
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (++round === 1) {
      await toolMap.get('net_status').execute('c1', {}); // 有工具步但不是 data_extract/data_store
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'net_status', arguments: {} }] });
    } else {
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '已落库 3 条' }] });
    }
  };
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(session.calls.length, 2);
  assert.equal(session.calls[1].text, '还没把结果落到数据集「hotlist」。现在就调用一次 data_extract（或 data_store）完成落库，然后用一句话报告结果。');
});

test('特征：aiAssert 会话催答耗尽仍空 → 无状态 chat 兜底判定，nudges 计 4', async (t) => {
  const caseObj = { name: 'assert-chat', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  const chatCalls = [];
  ctx.chat = async (text, opts) => { chatCalls.push({ text, images: opts?.images ?? [] }); return '{"passed": true, "reason": "热榜可见"}'; };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass', 'chat 兜底判定 passed:true');
  assert.equal(session.calls.length, 4, '1 次判定 + 3 轮会话催答');
  assert.equal(chatCalls.length, 1, '催答耗尽后单发 chat 兜底');
  assert.ok(chatCalls[0].text.includes('【断言】页面显示热榜'));
  const doc = await recorder.finish(status);
  assert.equal(doc.assertions[0].nudges, 4, '3 轮会话催答 + 1 次 chat 兜底');
  assert.equal(doc.assertions[0].passed, true);
});

test('特征：ai 步续作循环——短回复含「完成」即停，催促话术按 batch 分流', async (t) => {
  const caseObj = { name: 'marathon', steps: [{ type: 'ai', text: '逐题作答直到全部完成', maxRounds: 3, batch: true }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const answers = ['继续中', '完成'];
  const session = recordingSession({ answers: [] });
  let round = 0;
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    // 续作步每轮真实执行一次工具（动作步零工具会被判未完成）；答案按轮消费
    await toolMap.get('tap').execute(`c${++round}`, { target: '题目' });
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: answers[Math.min(round - 1, answers.length - 1)] }] });
  };
  const puts = [];
  const planCache = { get: () => null, put(k, v) { puts.push(v); }, delete() {} };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache });
  assert.equal(status, 'pass');
  assert.equal(session.calls.length, 2, '初始 prompt + 1 轮催促；第 2 轮回复「完成」即停');
  assert.ok(session.calls[1].text.includes('一轮并行 tap'), 'batch:true 用并行话术');
  assert.ok(session.calls[1].text.includes('继续执行：逐题作答直到全部完成'), '催促重发任务文本');
  assert.ok(session.calls[1].text.includes('先点开触发、待选项展开后再选'), 'batch 话术含状态控件时序护栏（防下拉触发与选项并行点空）');
  assert.ok(session.calls[1].text.includes('不要重复空点翻页'), 'batch 话术含翻页前校验护栏（防必填漏答反复空点翻页）');
  assert.equal(puts.length, 0, '发生过续作催促的步不写计划缓存');
});

test('特征：ai 步续作循环——batch 缺省（显式 maxRounds）用逐个处理话术', async (t) => {
  const caseObj = { name: 'marathon-seq', steps: [{ type: 'ai', text: '处理待办', maxRounds: 2 }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['继续中', 'BLOCKED: 无法继续'] });
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(session.calls.length, 2, 'BLOCKED 同义结束');
  assert.ok(session.calls[1].text.includes('逐个处理：每轮只处理**一个**待办项'), '显式声明 batch 缺省 = 逐个处理');
  assert.ok(session.calls[1].text.includes('先点开触发、待选项展开后再选'), '逐个话术含状态控件时序护栏');
  assert.ok(session.calls[1].text.includes('不要重复空点翻页'), '逐个话术含翻页前校验护栏');
});

test('特征：${var} 逐步插值——运行期写入的变量对后续步骤生效', async (t) => {
  const caseObj = { name: 'interp', steps: [{ type: 'aiQuery', text: '第一步' }, { type: 'aiQuery', text: '点击${target}' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['好的', '完成'] });
  const origPrompt = session.prompt.bind(session);
  let round = 0;
  session.prompt = async (text, opts) => {
    if (++round === 1) ctx.vars.set('target', '热榜'); // 模拟 data_extract 运行期写变量
    return origPrompt(text, opts);
  };
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(session.calls[1].text, '点击热榜', '第二步 prompt 应取到运行期变量');
});

test('特征：引擎步 ${var} 插值——rows/tap 等字符串字段同样生效', async (t) => {
  const caseObj = { name: 'engine-interp', steps: [{ type: 'aiTap', text: '点击${target}' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  ctx.vars.set('target', '热榜');
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  const doc = await recorder.finish(status);
  assert.equal(doc.steps[0].target, '点击热榜', '引擎步定位目标应已插值（target 取整段 step.text）');
});

// —— 评审修复：aiWaitFor web 不得以「页面稳定」冒充条件成立 ——
// 旧实现：启发式 selector 失败 → webStableFallback 判页面稳定即通过。登录失败页/错误弹窗页
// 同样稳定，于是假通过。现改为：树里找到条件的关键词证据才算成立；无证据判未确认（fail）。

test('aiWaitFor(web)：页面稳定但条件证据不存在 → 终态 fail（不以稳定冒充通过）', async (t) => {
  // dumpTree 返回一棵稳定但无「登录成功」字样的树；waitIdle 恒稳定（旧实现会因此假通过）
  const stableTree = [{ index: 0, text: '账号或密码错误', cls: 'web.div', resourceId: '', contentDesc: '', clickable: false, bounds: [0, 0, 100, 40], center: [50, 20], children: [] }];
  const device = fakeDevice({
    waitIdle: async () => ({ stable: true, dumps: 1 }),
    dumpTree: async () => ({ nodes: stableTree, hash: 'stable', dumpMs: 1, fromCache: false }),
    waitForElement: async () => ({ appeared: false, dumps: 1 }),
  });
  const caseObj = { name: 'wait-web-false-pass', steps: [{ type: 'aiWaitFor', text: '等待登录完成', timeout: 300 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '无「登录」成功类证据时不得判通过（旧实现会假通过）');
});

test('aiWaitFor(web)：树里出现条件关键词 → pass（树证据确认成立）', async (t) => {
  const tree = [{ index: 0, text: '登录成功，正在跳转', cls: 'web.div', resourceId: '', contentDesc: '', clickable: false, bounds: [0, 0, 100, 40], center: [50, 20], children: [] }];
  const device = fakeDevice({
    waitIdle: async () => ({ stable: true, dumps: 1 }),
    dumpTree: async () => ({ nodes: tree, hash: 'ok', dumpMs: 1, fromCache: false }),
    waitForElement: async () => ({ appeared: false, dumps: 1 }),
  });
  const caseObj = { name: 'wait-web-pass', steps: [{ type: 'aiWaitFor', text: '等待登录完成', timeout: 300 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
});

// —— 修复 P0：webEvidenceCheck 关键词抽取误判（否定类动词残留 / 词尾只剥一个 / 失败页假通过） ——
// 旧实现三处缺陷：
//   1. 「弹窗关闭」整串去树里找 → 永远找不到 → misses===keywords → 误判条件成立
//   2. 「页面加载完成」只剥尾部一个词 → 「页面加载」树里不存在 → 假失败
//   3. 「等待登录完成」在登录失败页命中「登录」→ 假通过（PR 自称修掉的问题）

test('aiWaitFor(web)：弹窗仍开着时「等待弹窗关闭」不得假通过', async (t) => {
  // 树里弹窗元素俱在（标题/正文/按钮），但没有「弹窗」这个字面词。
  // 旧实现抽「弹窗关闭」整串 → 找不到 → 判条件成立（假通过）。
  const dialogOpen = [
    { index: 0, text: '确认删除', cls: 'web.div', resourceId: '', contentDesc: '', clickable: false, bounds: [0, 0, 100, 40], center: [50, 20], children: [] },
    { index: 1, text: '此操作不可恢复', cls: 'web.div', resourceId: '', contentDesc: '', clickable: false, bounds: [0, 40, 100, 80], center: [50, 60], children: [] },
    { index: 2, text: '确定', cls: 'web.button', resourceId: '', contentDesc: '', clickable: true, bounds: [0, 80, 100, 120], center: [50, 100], children: [] },
  ];
  const device = fakeDevice({
    waitIdle: async () => ({ stable: true, dumps: 1 }),
    dumpTree: async () => ({ nodes: dialogOpen, hash: 'dialog', dumpMs: 1, fromCache: false }),
    waitForElement: async () => ({ appeared: false, dumps: 1 }),
  });
  const caseObj = { name: 'wait-dialog-close', steps: [{ type: 'aiWaitFor', text: '等待弹窗关闭', timeout: 300 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '弹窗还开着时不得判条件成立（旧实现假通过）');
});

test('aiWaitFor(web)：登录失败页「等待登录完成」不得假通过', async (t) => {
  // 树里既有「登录」字样（命中关键词）、又有错误文案（说明登录其实失败了）。
  // 旧实现只看关键词命中 → 判通过；现用失败标志一票否决。
  const loginFailed = [
    { index: 0, text: '登录', cls: 'web.h2', resourceId: '', contentDesc: '', clickable: false, bounds: [0, 0, 100, 40], center: [50, 20], children: [] },
    { index: 1, text: '用户名或密码错误', cls: 'web.div', resourceId: '', contentDesc: '', clickable: false, bounds: [0, 40, 100, 80], center: [50, 60], children: [] },
  ];
  const device = fakeDevice({
    waitIdle: async () => ({ stable: true, dumps: 1 }),
    dumpTree: async () => ({ nodes: loginFailed, hash: 'failed', dumpMs: 1, fromCache: false }),
    waitForElement: async () => ({ appeared: false, dumps: 1 }),
  });
  const caseObj = { name: 'wait-login-failed', steps: [{ type: 'aiWaitFor', text: '等待登录完成', timeout: 300 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '失败页有错误文案时不得判通过');
});

test('aiWaitFor(web)：步骤本身在等失败提示时不被失败标志否决（引号证据）', async (t) => {
  // 「等待「登录失败」提示出现」——引号短语是高置信字面证据，且步骤本身在等失败，
  // 树里的错误文案正是所等证据，不能被失败标志一票否决。
  const loginFailed = [
    { index: 0, text: '登录失败', cls: 'web.div', resourceId: '', contentDesc: '', clickable: false, bounds: [0, 0, 100, 40], center: [50, 20], children: [] },
  ];
  const device = fakeDevice({
    waitIdle: async () => ({ stable: true, dumps: 1 }),
    dumpTree: async () => ({ nodes: loginFailed, hash: 'failed', dumpMs: 1, fromCache: false }),
    waitForElement: async () => ({ appeared: false, dumps: 1 }),
  });
  const caseObj = { name: 'wait-login-fail-hint', steps: [{ type: 'aiWaitFor', text: '等待「登录失败」提示出现', timeout: 300 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass', '等的就是失败提示，不应被失败标志否决');
});

test('aiWaitFor(web)：启发式关键词树里不存在时判未确认（不猜、不硬匹配）', async (t) => {
  // 「登录失败提示出现」剥词尾得「登录失败提示」，树里只有「登录失败」——
  // 描述性后缀（提示/弹窗/按钮）无法穷举，此时判未确认 → fail 是诚实行为。
  // 想要确定性判定，用例应写成「等待「登录失败」提示出现」（引号短语）。
  const loginFailed = [
    { index: 0, text: '登录失败', cls: 'web.div', resourceId: '', contentDesc: '', clickable: false, bounds: [0, 0, 100, 40], center: [50, 20], children: [] },
  ];
  const device = fakeDevice({
    waitIdle: async () => ({ stable: true, dumps: 1 }),
    dumpTree: async () => ({ nodes: loginFailed, hash: 'failed', dumpMs: 1, fromCache: false }),
    waitForElement: async () => ({ appeared: false, dumps: 1 }),
  });
  const caseObj = { name: 'wait-heuristic-miss', steps: [{ type: 'aiWaitFor', text: '等待登录失败提示出现', timeout: 300 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '抽不出可靠证据时判未确认，不得猜通过');
});

test('aiWaitFor(web)：「搜索结果加载完成」循环剥词尾后能命中（假失败修复）', async (t) => {
  // 旧实现只剥尾部一个词 → 「搜索结果加载」树里不存在 → 假失败。
  const loadedList = [
    { index: 0, text: '搜索结果', cls: 'web.h2', resourceId: '', contentDesc: '', clickable: false, bounds: [0, 0, 100, 40], center: [50, 20], children: [] },
    { index: 1, text: '共 12 条', cls: 'web.div', resourceId: '', contentDesc: '', clickable: false, bounds: [0, 40, 100, 80], center: [50, 60], children: [] },
  ];
  const device = fakeDevice({
    waitIdle: async () => ({ stable: true, dumps: 1 }),
    dumpTree: async () => ({ nodes: loadedList, hash: 'loaded', dumpMs: 1, fromCache: false }),
    waitForElement: async () => ({ appeared: false, dumps: 1 }),
  });
  const caseObj = { name: 'wait-search-loaded', steps: [{ type: 'aiWaitFor', text: '等待搜索结果加载完成', timeout: 300 }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  ctx.platform = { name: 'web', systemDialogPackagePattern: null };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass', '循环剥词尾后「搜索结果」应命中');
});

// 行为化替换原「读生产源码做正则断言」（重构即假红）：断言相关截图必须在真实链路里是
// 900 宽 PNG——2 的幂缩放（320）丢小字、JPEG 有损也丢小字，模型会误判「未见」。
// 覆盖三个落点：判定输入（首轮 prompt）、催答第 2 轮起的附屏、会话耗尽后的 chat 兜底图。
test('aiAssert 图：判定输入/催答/chat 兜底统一 900 上限 PNG（行为断言）', async (t) => {
  // 源图 1440 宽：900 上限按 2 的幂缩到 720；若回退到通用 540 上限会缩到 360——
  // 720 vs 360 是这条契约的判别力所在（1080 源在两种上限下都落 540，测不出差异）。
  const png = makeTestPng(1440, 2560, [90, 90, 90]);
  const device = fakeDevice({ screencap: async () => ({ buffer: png, size: { w: 1440, h: 2560 } }) });
  const caseObj = { name: 'assert-img', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { device, caseObj });
  const session = recordingSession({ answers: [] }); // 全程空响应 → 3 轮会话催答 + chat 兜底
  const chatCalls = [];
  ctx.chat = async (text, opts) => { chatCalls.push({ text, images: opts?.images ?? [] }); return '{"passed": true, "reason": "热榜可见"}'; };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');

  const widthOf = (data) => Buffer.from(data, 'base64').readUInt32BE(16); // PNG IHDR 宽（字节 16-19）
  const assertInput = session.calls[0].images;
  const nudgeShots = session.calls.slice(2).flatMap((call) => call.images);
  const fallbackShots = chatCalls[0]?.images ?? [];
  assert.equal(assertInput.length, 1, '判定输入随首轮 prompt 附屏');
  assert.ok(nudgeShots.length >= 1, '会话催答第 2 轮起应附屏');
  assert.equal(fallbackShots.length, 1, 'chat 兜底也应附屏');
  for (const img of [...assertInput, ...nudgeShots, ...fallbackShots]) {
    assert.equal(img.mimeType, 'image/png', '断言相关截图必须 PNG，JPEG 会丢小字');
    assert.equal(widthOf(img.data), 720, '900 上限下 1440 源应缩到 720（540 上限会缩到 360）');
  }
});

// 断言必须基于当前屏幕截图判定：拿不到截图直接报错（步骤 error），不得无图让模型凭文本猜。
test('aiAssert：截图失败 → 步骤 error 且不发起模型判定（不得无图断言）', async (t) => {
  for (const screencap of [
    async () => { throw new Error('CDP 截图超时'); },
    async () => ({ buffer: Buffer.alloc(0), size: { w: 64, h: 128 } }),
  ]) {
    const device = fakeDevice({ screencap });
    const caseObj = { name: 'assert-shot-fail', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
    const { ctx, recorder, gov, toolMap } = setup(t, { device, caseObj });
    const session = recordingSession({ answers: ['{"passed": true, "reason": "热榜可见"}'] });
    const origError = console.error;
    const errors = [];
    console.error = (...args) => { errors.push(args.join(' ')); };
    let status;
    try {
      ({ status } = await runCase(session, recorder, ctx, gov, toolMap, caseObj));
    } finally {
      console.error = origError;
    }
    assert.equal(status, 'error', '截图失败必须报错，不能无图判定为通过');
    assert.equal(session.calls.length, 0, '拿不到截图不得发起断言判定');
    assert.equal(ctx.assertions.length, 0, '无截图不得写入断言结论');
    const doc = await recorder.finish('error');
    const step = doc.steps.find((s) => s.type === 'aiAssert');
    assert.equal(step?.result, 'error');
    assert.match(step?.error ?? '', /断言判定必须先取得当前屏幕截图/);
    assert.match(errors.join('\n'), /断言判定必须先取得当前屏幕截图/);
  }
});

// 会话催答耗尽后的无状态 chat 兜底同样必须附截图，拿不到图不得发起无图判定。
test('aiAssert：会话催答耗尽后 chat 兜底截图失败 → 报错，不无图让 chat 判定', async (t) => {
  let caps = 0;
  const device = fakeDevice({
    screencap: async () => {
      caps++;
      if (caps > 1) throw new Error('兜底截图失败');
      return { buffer: makeTestPng(64, 128, [128, 128, 128]), size: { w: 64, h: 128 } };
    },
  });
  const caseObj = { name: 'assert-fallback-shot-fail', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { device, caseObj });
  const session = recordingSession({ answers: [] }); // 全程空响应 → 会话催答耗尽走 chat 兜底
  const chatCalls = [];
  ctx.chat = async (text, opts) => { chatCalls.push({ text, images: opts?.images ?? [] }); return '{"passed": true, "reason": "可见"}'; };
  const origError = console.error;
  const errors = [];
  console.error = (...args) => { errors.push(args.join(' ')); };
  let status;
  try {
    ({ status } = await runCase(session, recorder, ctx, gov, toolMap, caseObj));
  } finally {
    console.error = origError;
  }
  assert.equal(status, 'error', 'chat 兜底拿不到截图必须报错，不能无图判定为通过');
  assert.equal(chatCalls.length, 0, '拿不到截图不得发起 chat 兜底判定');
  const doc = await recorder.finish('error');
  const step = doc.steps.find((s) => s.type === 'aiAssert');
  assert.equal(step?.result, 'error');
  assert.match(step?.error ?? '', /chat 兜底截图失败/);
  assert.match(errors.join('\n'), /chat 兜底截图失败/);
});

// —— 模型耗时的记账窗口 ——
// aiAssert 此前等模型判定完成才 startStep，中间只包住同步的判定文本解析：真实运行里一次
// 3.8 秒的断言在 run.json 里记 1ms，报告耗时分析的「模型往返」因此恒为 0。记账步必须在
// 步骤开头开记，覆盖判定输入截图、模型判定与催答兜底，与 sleep/net/aiWaitFor 同口径。
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runCase(session, recorder, ctx, gov, toolMap, caseObj) {
  return runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
}

test('aiAssert 记账步覆盖模型判定全程（耗时不再恒为 0）', async (t) => {
  const caseObj = { name: 'assert-span', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['{"passed": true, "reason": "热榜可见"}'] });
  const basePrompt = session.prompt.bind(session);
  session.prompt = async (text, opts) => { await sleepMs(60); return basePrompt(text, opts); }; // 模型往返 60ms
  assert.equal((await runCase(session, recorder, ctx, gov, toolMap, caseObj)).status, 'pass');
  const doc = await recorder.finish('pass');
  const step = doc.steps.find((s) => s.type === 'aiAssert');
  assert.ok(step, 'aiAssert 应有记账步');
  assert.ok(step.durationMs >= 50, `记账步应覆盖模型判定耗时，实际 ${step.durationMs}ms`);
  assert.equal(step.result, 'ok');
});

test('aiAssert 打开期间的模型轮次记到该步的 modelMs，并进 run 级总账', async (t) => {
  const caseObj = { name: 'assert-model', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['{"passed": true, "reason": "热榜可见"}'] });
  const basePrompt = session.prompt.bind(session);
  session.prompt = async (text, opts) => { recorder.recordModelTurn({ durationMs: 60, toolCalls: 0 }); return basePrompt(text, opts); };
  assert.equal((await runCase(session, recorder, ctx, gov, toolMap, caseObj)).status, 'pass');
  const doc = await recorder.finish('pass');
  const step = doc.steps.find((s) => s.type === 'aiAssert');
  assert.equal(step.modelMs, 60, '判定轮的模型耗时应归 aiAssert 记账步');
  assert.equal('modelOutsideMs' in step, false, '判定轮发生在 aiAssert 计时窗口内');
  assert.deepEqual(doc.modelStats, { turns: 1, totalMs: 60, maxMs: 60 });
});

test('aiAssert 判定过程抛错：记账步以 error 收口并带原因，不是没有记录', async (t) => {
  const caseObj = { name: 'assert-throw', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  session.prompt = async () => { throw new Error('模型网关 502'); };
  assert.equal((await runCase(session, recorder, ctx, gov, toolMap, caseObj)).status, 'error');
  const doc = await recorder.finish('error');
  const step = doc.steps.find((s) => s.type === 'aiAssert');
  assert.ok(step, '判定抛错也应留下 aiAssert 记账步');
  assert.equal(step.result, 'error');
  assert.match(step.error, /模型网关 502/);
});

test('agent 步：模型决定工具调用的轮次挂到该工具步，步骤外的收尾轮只进 run 级总账', async (t) => {
  const caseObj = { name: 'agent-model', steps: [{ type: 'ai', text: '点开热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['已点开热榜'] });
  const basePrompt = session.prompt.bind(session);
  session.prompt = async (text, opts) => {
    recorder.recordModelTurn({ durationMs: 100, toolCalls: 1 });
    await toolMap.get('tap').execute('c1', { target: '热榜' }); // 本轮模型决定调用 tap
    recorder.recordModelTurn({ durationMs: 250, toolCalls: 0 }); // 收尾文本轮：不产生步骤
    return basePrompt(text, opts);
  };
  assert.equal((await runCase(session, recorder, ctx, gov, toolMap, caseObj)).status, 'pass');
  const doc = await recorder.finish('pass');
  assert.deepEqual(doc.steps.map((s) => s.type), ['tap']);
  assert.equal(doc.steps[0].modelMs, 100, '模型决定 tap 的那一轮记在 tap 步上');
  assert.equal(doc.steps[0].modelOutsideMs, 100, '那一轮发生在 tap 步计时开始之前');
  assert.deepEqual(doc.modelStats, { turns: 2, totalMs: 350, maxMs: 250 });
});

// —— 评审 M4：BLOCKED 逃生口只认行首 ——
// 正文里夹带「BLOCKED」字样（如解释页面没有该提示）不能豁免零工具判定，否则动作步零执行也能静默通过。
test('只说不做：BLOCKED 只认行首——正文夹带「BLOCKED」的零工具动作步仍判失败', async (t) => {
  const caseObj = { name: 'blocked-inline', steps: [{ type: 'ai', text: '点开热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: Array(4).fill('页面上没有 BLOCKED 提示，无需操作') });
  const { status, engineFailed } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '非行首的 BLOCKED 不是逃生口');
  assert.equal(engineFailed, true);
  assert.equal(session.calls.length, 4, '1 次初始 + 3 次纠偏');
  assert.ok(ctx.engineLog.some((entry) => entry.tool === 'zero-tool-action' && entry.ok === false));
});

// —— 上下文治理攒批：攒到两倍窗口才改写历史（减少提示词缓存未命中）——
test('上下文治理攒批：步数未超两倍窗口不折叠，超了才一次折到位；图片阈值同步放宽', async (t) => {
  const steps = Array.from({ length: 11 }, (_, i) => ({ type: 'aiQuery', text: `动作${i + 1}` }));
  const caseObj = { name: 'gov-batch', steps };
  const { ctx, recorder, session, toolMap } = setup(t, { caseObj, answers: ['已处理'] });
  // 治理看到的是 sessionManager 的投影（真实运行里 SDK 写同一份）；假会话的 prompt 同步回放消息进去
  const sm = SessionManager.inMemory(os.tmpdir());
  const gov = createContextGovernor({ sessionManager: sm });
  const basePrompt = session.prompt.bind(session);
  session.prompt = async (text, opts) => {
    await basePrompt(text, opts);
    const msgs = session.agent.state.messages;
    sm.appendMessage(msgs[msgs.length - 2]);
    sm.appendMessage(msgs[msgs.length - 1]);
  };
  const windowCalls = [];
  const imageCalls = [];
  const origWindow = gov.pruneStepHistory.bind(gov);
  gov.pruneStepHistory = (counts, opts) => { windowCalls.push({ k: counts.length, opts }); return origWindow(counts, opts); };
  const origImages = gov.pruneImages.bind(gov);
  gov.pruneImages = (opts) => { imageCalls.push(opts); return origImages(opts); };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  // 保留步数计数：第 7 步（7 > 6）折一次后已保留 3 步；到第 11 步（3+4=7 > 6）再折一次。
  // 不能按 stepMsgCounts.length 判断——它只增不减（第 7 步折完长度仍是 7，下一步又会超阈值）。
  assert.deepEqual(windowCalls.map((c) => c.k), [7, 11], '只在第 7、11 步各触发一次窗口折叠');
  assert.equal(windowCalls[0].opts.keepSteps, 3);
  assert.equal(imageCalls.length, 11, '每步仍执行图片治理（阈值内为空操作）');
  assert.ok(imageCalls.every((o) => o.keepRecent === 3 && o.threshold === 6), '图片治理阈值同样放宽到两倍');
});

// —— final 提前结束本步（第 3 项）：成功即完成，不跑收尾/催报/续作 ——
// 真实 SDK 里工具结果全部带 terminate 时循环直接结束（不再发下一轮请求）；假会话模拟
//「prompt 返回后无收尾文本」，验证 run-loop 不因缺少收尾文本而催报/续作。
test('final：aiQuery 的 data_store(final) 成功 → 不催报，不发起收尾轮', async (t) => {
  const caseObj = { name: 'final-query', steps: [{ type: 'aiQuery', text: '当前匹配结果多少场？', name: 'initial' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  ctx.store = { clear: async () => {}, append: async () => ({ written: 1 }), upsert: async () => ({ written: 1 }), read: async () => [] };
  for (const tool of buildTools(ctx)) toolMap.set(tool.name, tool); // 工具闭包捕获 build 时的 store，补设后重建
  const session = recordingSession({ answers: [] });
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    const r = await toolMap.get('data_store').execute('c1', { name: 'initial', action: 'upsert', key: 'v', rows: [{ v: '13' }], final: true });
    assert.equal(r.terminate, true);
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'data_store', arguments: {} }] });
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(session.calls.length, 1, 'final 命中后不再催报（原先必多一轮「一句话报告结果」）');
  assert.ok(String(ctx.lastThought ?? '').includes('data_store'), '合成 thought 记下 final 命中的工具');
});

test('final：带续作关键词的 ai 步命中 final → 不跑续作催促', async (t) => {
  const caseObj = { name: 'final-marathon', steps: [{ type: 'ai', text: '逐题作答直到完成' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    const r = await toolMap.get('wait_element').execute('c1', { selectors: ['text=完成'], final: true });
    assert.equal(r.terminate, true);
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'wait_element', arguments: {} }] });
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(session.calls.length, 1, '命中 final 的续作步不再被催促继续');
});

test('final：未命中 final 的 aiQuery 仍按原逻辑催报（不误伤）', async (t) => {
  const caseObj = { name: 'no-final-query', steps: [{ type: 'aiQuery', text: '当前匹配结果多少场？', name: 'initial' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  ctx.store = { clear: async () => {}, append: async () => ({ written: 1 }), upsert: async () => ({ written: 1 }), read: async () => [] };
  for (const tool of buildTools(ctx)) toolMap.set(tool.name, tool);
  const session = recordingSession({ answers: [''] });
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (session.calls.length === 1) await toolMap.get('data_store').execute('c1', { name: 'initial', action: 'clear' });
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '' }] });
  };
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(session.calls.length, 2, '没有 final 命中时照常催报一轮');
  assert.equal(session.calls[1].text, '不要再调用工具。用一句话报告你刚才查询/提取到的结果。');
});

// —— 第 8 项：步骤开始的附图复用最近一次观察（足够新才复用）——
test('步首附图复用：上一步刚附过画面（≤1.5s）→ 直接复用，不再截屏', async (t) => {
  const caseObj = { name: 'reuse-shot', steps: [{ type: 'ai', text: '点开热榜' }] };
  let caps = 0;
  const device = fakeDevice({ screencap: async () => { caps++; return { buffer: makeTestPng(64, 128, [128, 128, 128]), size: { w: 64, h: 128 } }; } });
  const { ctx, recorder, gov, toolMap } = setup(t, { device, caseObj });
  ctx.lastObservation = { data: 'TEFUTA9CU0VS', mimeType: 'image/jpeg', at: Date.now() };
  const session = recordingSession({ answers: ['BLOCKED: 无需操作'] });
  await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(caps, 0, '复用了最近一次观察：步骤开始不再截屏');
  assert.equal(session.calls[0].images[0].data, 'TEFUTA9CU0VS', '附的是那张观察图');
});

test('步首附图复用：观察图已过期（>1.5s）→ 重新截屏取新图；aiAssert 永不复用', async (t) => {
  const staleCase = { name: 'stale-shot', steps: [{ type: 'ai', text: '点开热榜' }] };
  let caps = 0;
  const device = fakeDevice({ screencap: async () => { caps++; return { buffer: makeTestPng(64, 128, [10, 20, 30]), size: { w: 64, h: 128 } }; } });
  const s1 = setup(t, { device, caseObj: staleCase });
  s1.ctx.lastObservation = { data: 'TEFUTA9CU0VS', mimeType: 'image/jpeg', at: Date.now() - 5000 };
  const session = recordingSession({ answers: ['BLOCKED: 无需操作'] });
  await runCaseLoop({ ctx: s1.ctx, session, recorder: s1.recorder, toolMap: s1.toolMap, gov: s1.gov, flags: { yes: true, quiet: true }, caseObj: staleCase, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(caps, 1, '过期观察图不复用：重新截屏');
  assert.notEqual(session.calls[0].images[0].data, 'TEFUTA9CU0VS');
  // aiAssert：判定输入图必须当场截（证据要准），即使刚有观察图也重新截
  let assertCaps = 0;
  const device2 = fakeDevice({ screencap: async () => { assertCaps++; return { buffer: makeTestPng(64, 128, [128, 128, 128]), size: { w: 64, h: 128 } }; } });
  const assertCase = { name: 'assert-shot', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
  const s2 = setup(t, { device: device2, caseObj: assertCase });
  s2.ctx.lastObservation = { data: 'TEFUTA9CU0VS', mimeType: 'image/jpeg', at: Date.now() };
  const session2 = recordingSession({ answers: ['{"passed":true,"reason":"可见"}'] });
  await runCaseLoop({ ctx: s2.ctx, session: session2, recorder: s2.recorder, toolMap: s2.toolMap, gov: s2.gov, flags: { yes: true, quiet: true }, caseObj: assertCase, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.ok(assertCaps >= 1, 'aiAssert 当场截屏，不复用观察图');
  assert.notEqual(session2.calls[0].images[0].data, 'TEFUTA9CU0VS');
});

// —— 第 9 项：断言输入图发给模型的那份用压缩率更高的格式，入档仍是 PNG ——
test('断言附图：发给模型的是 JPEG（噪点画面），入档的仍是可解码的 PNG', async (t) => {
  // 噪点画面：PNG 明显大于 JPEG，压缩器按体积选 JPEG；纯色小图 PNG 更小会保持 PNG（正常）
  const w = 120; const h = 90; const rgba = Buffer.alloc(w * h * 4); let seed = 7;
  for (let i = 0; i < w * h; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; rgba[i * 4] = seed & 255; rgba[i * 4 + 1] = (seed >> 8) & 255; rgba[i * 4 + 2] = (seed >> 16) & 255; rgba[i * 4 + 3] = 255; }
  const noisy = encodePng(w, h, rgba, 6);
  const device = fakeDevice({ screencap: async () => ({ buffer: noisy, size: { w, h } }) });
  const caseObj = { name: 'assert-jpeg', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { device, caseObj });
  const session = recordingSession({ answers: ['{"passed":true,"reason":"可见"}'] });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(session.calls[0].images[0].mimeType, 'image/jpeg', '断言输入图给模型用 JPEG');
  const doc = await recorder.finish('pass');
  const shotRel = doc.assertions[0].screenshotId || doc.assertions[0].screenshot;
  assert.ok(shotRel, '断言证据图已入档');
  const saved = fs.readFileSync(path.isAbsolute(shotRel) ? shotRel : path.join(recorder.dir, shotRel));
  assert.deepEqual([...saved.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], '入档仍是 PNG（可解码、可遮罩）');
  assert.doesNotThrow(() => decodePng(saved));
});

// —— 显示：控制台逐步耗时用本步墙钟 ——
// logStepResult 原先打印「本步内最后一个被记账的工具步」的耗时：一个实际 24 秒的 ai 步显示成
// 最后那个 screen 工具步的 337ms，aiQuery 显示 4ms（data_store 的耗时），严重误导排查。
test('控制台逐步日志：耗时是本步墙钟时长，不是最后一个工具步的耗时', async (t) => {
  const caseObj = { name: 'wall-log', steps: [{ type: 'ai', text: '点开热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    await sleepMs(120); // 模拟模型往返耗时（墙钟的大头）
    await toolMap.get('tap').execute('c1', { target: '热榜' }); // tap 本身 ~0ms
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '已点开' }] });
  };
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  t.after(() => { console.log = origLog; });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  console.log = origLog;
  assert.equal(status, 'pass');
  const line = logs.find((l) => /^\[step 1\/1\] ✓ ai \(/.test(l));
  assert.ok(line, `有逐步结果日志：\n${logs.join('\n')}`);
  const m = line.match(/\((\d+(?:\.\d+)?)(ms|s)\)/);
  assert.ok(m, `日志带耗时：${line}`);
  const ms = m[2] === 's' ? Number(m[1]) * 1000 : Number(m[1]);
  assert.ok(ms >= 100, `逐步耗时应为本步墙钟（≥100ms 含模型往返），实际 ${ms}ms：${line}`);
});

// —— 诊断：模型接口报错显式落日志并快速失败 ——
// SDK 把接口错误编码成 stopReason:'error' 的 assistant 消息（errorMessage 带原因）。不读它，
// 引擎会把报错当「模型空轮」重试 3 次后继续下一步，最终以断言失败收场——真实原因（如 403
// Token 额度不足）在日志/run.json/transcript 里都看不到。
test('模型接口报错（stopReason=error）：显式打日志并判 error，不再当空轮重试', async (t) => {
  const caseObj = { name: 'model-error', steps: [{ type: 'ai', text: '点开热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  session.prompt = async (text) => {
    session.calls.push({ text, images: [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    session.agent.state.messages.push({ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 403：Token 额度不足' });
  };
  const errors = [];
  const origErr = console.error;
  console.error = (...a) => { errors.push(a.join(' ')); };
  t.after(() => { console.error = origErr; });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  console.error = origErr;
  assert.equal(status, 'error', '接口报错 → run 终态 error（不是继续跑下一断言）');
  assert.equal(session.calls.length, 1, '不再空轮重试（原先会重试到 4 次 prompt）');
  assert.ok(errors.some((e) => e.includes('Token 额度不足')), `真实错误原因进日志：\n${errors.join('\n')}`);
});

test('lastAssistantFailure：识别本轮报错消息，正常轮次/工具结果在前时不误报', () => {
  const mk = (msgs) => ({ agent: { state: { messages: msgs } } });
  const u = { role: 'user', content: [{ type: 'text', text: 'q' }] };
  const errMsg = { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 403：Token 额度不足' };
  const okMsg = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' };
  const toolRes = { role: 'toolResult', content: [{ type: 'text', text: '{}' }] };
  assert.deepEqual(lastAssistantFailure(mk([u, errMsg])), { stopReason: 'error', error: 'HTTP 403：Token 额度不足' });
  assert.equal(lastAssistantFailure(mk([u, okMsg])), null);
  assert.equal(lastAssistantFailure(mk([u, errMsg, u, okMsg])), null, '上一步的报错不带到下一步');
  assert.equal(lastAssistantFailure(mk([u, okMsg, toolRes])), null, '截断在 user 之前');
  assert.equal(lastAssistantFailure(null), null);
});

// —— 「只说不做」彻底治理：措辞无关的零工具伪执行判定 ——
test('只说不做：动作步零工具 + 纯文本（无调用写法、无声称）→ 纠偏后仍零工具 → 判失败', async (t) => {
  const caseObj = { name: 'zero-tool-text', steps: [{ type: 'ai', text: '点开热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['页面已经处理好了'] }); // 纯文本、无调用写法
  const { status, engineFailed } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '动作步零工具执行不得静默通过');
  assert.equal(engineFailed, true);
  assert.equal(session.calls.length, 4, '1 次初始 + 3 次纠偏催促');
  const log = ctx.engineLog.find((entry) => entry.tool === 'zero-tool-action');
  assert.ok(log, 'engineLog 应留 zero-tool-action 记录');
  assert.equal(log.ok, false);
});

test('只说不做：声称「已点击…」但零工具 → 纠偏后真实调用 → 通过', async (t) => {
  const caseObj = { name: 'claim-then-act', steps: [{ type: 'ai', text: '点击「重置」按钮' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  let round = 0;
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (++round === 1) {
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '好的，已点击「重置」按钮并清空了筛选。' }] });
    } else {
      await toolMap.get('tap').execute('c1', { target: '重置' });
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '已点击「重置」' }] });
    }
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(session.calls.length, 2, '声称型零工具触发一次纠偏，随后真实调用');
  assert.ok(session.calls[1].text.includes('没有实际调用任何工具'), '纠偏话术点破声称不是执行');
});

test('只说不做：纠偏后仍零工具且仍声称 → 判失败（hallucinated-tool-call）', async (t) => {
  const caseObj = { name: 'claim-unfixed', steps: [{ type: 'ai', text: '点击「重置」按钮' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: Array(4).fill('已点击「重置」按钮') }); // 每轮都声称、始终零工具
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
  assert.ok(ctx.engineLog.some((entry) => entry.tool === 'hallucinated-tool-call' && entry.ok === false));
});

test('只说不做：任意写法的调用文本（tap({"target":"x"}) 无方括号）同样触发纠偏', async (t) => {
  const caseObj = { name: 'call-like-text', steps: [{ type: 'ai', text: '点击「重置」按钮' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  let round = 0;
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (++round === 1) {
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '好的，tap({"target":"重置"})' }] });
    } else {
      await toolMap.get('tap').execute('c1', { target: '重置' });
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '已点击「重置」' }] });
    }
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(session.calls.length, 2, '无方括号的调用写法同样被识别为伪调用');
  assert.ok(session.calls[1].text.includes('没有实际调用任何工具'));
});

test('只说不做：BLOCKED 回复零工具是合法逃生口，不判失败', async (t) => {
  const caseObj = { name: 'blocked-ok', steps: [{ type: 'ai', text: '如果弹窗出现就关闭它' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['BLOCKED: 当前页面没有弹窗，无需操作'] });
  const { status, engineFailed } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(engineFailed, false);
  assert.equal(session.calls.length, 1, 'BLOCKED 不触发纠偏');
});

test('只说不做：aiQuery 带 name 催报后仍未落库 → 判失败（query-not-stored）', async (t) => {
  const caseObj = { name: 'query-no-store', steps: [{ type: 'aiQuery', text: '当前匹配结果多少场？', name: 'initial' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: ['当前显示 13 场。'] }); // 只说结果，从不落库
  const { status, engineFailed } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '声明要落库的查询步没有落库不得静默通过');
  assert.equal(engineFailed, true);
  assert.equal(session.calls.length, 2, '初始 + 1 轮催报');
  assert.ok(ctx.engineLog.some((entry) => entry.tool === 'query-not-stored' && entry.ok === false));
});

test('final：纠偏轮的 prompt 里命中 final → 不再催报（v3 实测多花一轮的回归）', async (t) => {
  const caseObj = { name: 'final-after-nudge', steps: [{ type: 'aiQuery', text: '当前匹配结果多少场？', name: 'filtered' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  ctx.store = { clear: async () => {}, append: async () => ({ written: 1 }), upsert: async () => ({ written: 1 }), read: async () => [] };
  for (const tool of buildTools(ctx)) toolMap.set(tool.name, tool); // 工具闭包捕获 build 时的 store，补设后重建
  const session = recordingSession({ answers: [] });
  let round = 0;
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (++round === 1) {
      // 首轮：把调用写成文本（零工具）
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '此前已执行的工具调用：data_store（{"name":"filtered"}）' }] });
    } else {
      // 纠偏轮：真实调用 data_store 且带 final（成功 → SDK 循环终止，无收尾文本）
      const r = await toolMap.get('data_store').execute('c1', { name: 'filtered', action: 'upsert', key: 'v', rows: [{ v: '1' }], final: true });
      assert.equal(r.terminate, true);
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'data_store', arguments: {} }] });
    }
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.equal(session.calls.length, 2, '纠偏轮命中 final 后不再多催一轮报告');
  assert.ok(String(ctx.lastThought ?? '').includes('data_store'));
});

// —— 评审回归：窗口折叠在真实工具步下仍准确（Critical）——
// 每步 4 条消息（user + assistant(toolCall) + toolResult + assistant(text)），步尾折叠删掉
// toolCall/toolResult 后投影每步只剩 2 条；旧算法按原始 delta（4×3=12）算 tail 会越界，
// 整个窗口折叠边界算错（tail=12 → keepFrom=2，只删 2 条、保留 6 步原文）。按 stepIdSets 的
// 幸存条数（tail=6）应恰在第 7、11 步各删掉最旧 8 条。
test('窗口折叠（工具步）：折叠删掉 toolCall/toolResult 后仍按投影幸存条数正确折叠', async (t) => {
  const steps = Array.from({ length: 11 }, (_, i) => ({ type: 'ai', text: `动作${i + 1}` }));
  const caseObj = { name: 'gov-window-tool', steps };
  const { ctx, recorder, session, toolMap } = setup(t, { caseObj });
  session.calls = [];
  const sm = SessionManager.inMemory(os.tmpdir());
  const gov = createContextGovernor({ sessionManager: sm });
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    const idx = session.calls.length;
    await toolMap.get('tap').execute(`c${idx}`, { target: '热榜' });
    const ts = Date.now();
    const msgs = [
      { role: 'user', content: [{ type: 'text', text }], timestamp: ts },
      { role: 'assistant', content: [{ type: 'toolCall', id: `c${idx}`, name: 'tap', arguments: { target: '热榜' } }], timestamp: ts, provider: 'p', model: 'm', api: 'openai-completions', usage, stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: `c${idx}`, toolName: 'tap', content: [{ type: 'text', text: '{"ok":true}' }], isError: false, timestamp: ts },
      { role: 'assistant', content: [{ type: 'text', text: '已处理' }], timestamp: ts, provider: 'p', model: 'm', api: 'openai-completions', usage, stopReason: 'stop' },
    ];
    for (const m of msgs) { session.agent.state.messages.push(m); sm.appendMessage(m); }
  };
  const windowCalls = [];
  const origWindow = gov.pruneStepHistory.bind(gov);
  gov.pruneStepHistory = (counts, opts) => {
    const r = origWindow(counts, opts);
    windowCalls.push({ k: counts.length, removed: r.removed, idSets: Array.isArray(opts.stepIdSets) ? opts.stepIdSets.length : 0 });
    return r;
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  assert.deepEqual(windowCalls.map((c) => c.k), [7, 11], '只在第 7、11 步各触发一次窗口折叠');
  assert.deepEqual(windowCalls.map((c) => c.idSets), [7, 11], '每次折叠都带齐各步 id 集');
  assert.deepEqual(windowCalls.map((c) => c.removed), [8, 8], '每次删掉最旧 4 步幸存的 8 条消息（旧算法按 delta 算 tail 越界，第 7 步只删 2 条）');
});

// —— 评审 I2：aiQuery(name) 落库目标必须与 name 一致 ——
// 只按「本步调过 data_store/data_extract」判落库，会放过写错 name / 漏传 name 的情况（数据集仍缺失）。
test('只说不做：aiQuery(name) 落库到错误数据集（data_store 写错名）→ 仍判 query-not-stored', async (t) => {
  const caseObj = { name: 'query-wrong-name', steps: [{ type: 'aiQuery', text: '当前匹配结果多少场？', name: 'filtered' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  ctx.store = { clear: async () => {}, append: async () => ({ written: 1 }), upsert: async () => ({ written: 1 }), read: async () => [] };
  for (const tool of buildTools(ctx)) toolMap.set(tool.name, tool); // 工具闭包捕获 build 时的 store，补设后重建
  const session = recordingSession({ answers: [] });
  let round = 0;
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    // 两轮都落到了另一个数据集（name 写错），目标数据集 filtered 始终为空
    await toolMap.get('data_store').execute(`c${++round}`, { name: 'initial', action: 'upsert', key: 'v', rows: [{ v: '13' }] });
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '当前显示 13 场。' }] });
  };
  const { status, engineFailed } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '落库目标写错 → 数据集仍缺失，不得静默通过');
  assert.equal(engineFailed, true);
  assert.equal(session.calls.length, 2, '初始 + 1 轮催报');
  assert.ok(session.calls[1].text.includes('还没把结果落到数据集「filtered」'), '催报仍要求落到正确数据集');
  assert.ok(ctx.engineLog.some((entry) => entry.tool === 'query-not-stored' && entry.ok === false));
});

// —— 评审 M5：final 不能绕过断言判定与落库校验 ——
test('final：aiAssert 不走 final 提前结束（工具成功不代表断言已判）', async (t) => {
  const caseObj = { name: 'assert-no-final', steps: [{ type: 'aiAssert', text: '页面显示热榜' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (session.calls.length === 1) {
      const r = await toolMap.get('wait_element').execute('c1', { selectors: ['text=热榜'], final: true });
      assert.equal(r.terminate, true);
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'wait_element', arguments: {} }] });
    } else {
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '' }] });
    }
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', '没有判定文本 → 断言失败（不得被 synthetic 说明当成判定）');
  const doc = await recorder.finish(status);
  assert.equal(doc.assertions.length, 1);
  assert.equal(doc.assertions[0].passed, false);
  assert.equal(doc.assertions[0].nudges, 3, '仍走完 3 轮断言催答');
  assert.equal(session.calls.length, 4, '1 次初始 + 3 次催答');
});

test('final：aiQuery(name) 的 final 由只读 wait_element 命中 → 仍校验落库（query-not-stored）', async (t) => {
  const caseObj = { name: 'query-final-readonly', steps: [{ type: 'aiQuery', text: '当前匹配结果多少场？', name: 'initial' }] };
  const { ctx, recorder, gov, toolMap } = setup(t, { caseObj });
  const session = recordingSession({ answers: [] });
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    const r = await toolMap.get('wait_element').execute('c1', { selectors: ['text=13'], final: true });
    assert.equal(r.terminate, true);
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'wait_element', arguments: {} }] });
  };
  const { status, engineFailed } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail', 'wait_element 成功不等于已落库');
  assert.equal(engineFailed, true);
  assert.equal(session.calls.length, 1, 'final 命中后不再催报（但落库缺失仍判失败）');
  assert.ok(ctx.engineLog.some((entry) => entry.tool === 'query-not-stored' && entry.ok === false));
});

// —— 评审 I5 / M10：模型报错检查与批次订阅 ——
test('assertModelOk：本轮报错 → 打 error 日志并抛错；正常轮次不抛', (t) => {
  const errors = [];
  const orig = console.error;
  console.error = (...a) => { errors.push(a.join(' ')); };
  t.after(() => { console.error = orig; });
  const withMsgs = (msgs) => ({ agent: { state: { messages: msgs } } });
  const user = { role: 'user', content: [{ type: 'text', text: 'q' }] };
  const errMsg = { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 403：Token 额度不足' };
  const okMsg = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' };
  assert.throws(() => assertModelOk(withMsgs([user, errMsg])), /模型调用失败：HTTP 403：Token 额度不足/);
  assert.ok(errors.some((e) => e.includes('模型调用失败') && e.includes('额度不足')), '日志含真实原因');
  assert.doesNotThrow(() => assertModelOk(withMsgs([user, okMsg])));
  assert.doesNotThrow(() => assertModelOk(null));
});

test('subscribeTurnToolCalls：记录本轮工具调用清单，新轮次清掉 final 命中；无 subscribe 时为空操作', () => {
  const ctx = {};
  let cb = null;
  const u = subscribeTurnToolCalls({ subscribe: (fn) => { cb = fn; return () => {}; } }, ctx);
  assert.equal(typeof u, 'function');
  cb({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'tap' }, { type: 'text', text: 'x' }, { type: 'toolCall', id: 'c2', name: 'screen' }] } });
  assert.deepEqual(ctx._turnToolCalls, [{ id: 'c1', name: 'tap' }, { id: 'c2', name: 'screen' }]);
  ctx.stepFinalHit = { stepIndex: 0, tool: 'wait_element' };
  cb({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
  assert.deepEqual(ctx._turnToolCalls, [], '纯文本轮：本轮无工具调用');
  assert.equal(ctx.stepFinalHit, null, '新批次开始清掉上一批 final 命中');
  ctx.stepFinalHit = { stepIndex: 1, tool: 'data_store' };
  cb({ type: 'message_end', message: { role: 'toolResult', content: [] } });
  assert.deepEqual(ctx.stepFinalHit, { stepIndex: 1, tool: 'data_store' }, '非 assistant 事件不动状态');
  assert.equal(typeof subscribeTurnToolCalls({}, {}), 'function');
  assert.equal(subscribeTurnToolCalls({}, {})(), undefined);
  assert.equal(subscribeTurnToolCalls(null, {})(), undefined);
});

// —— 评审 M10：控制台逐步标记按步骤最终结果（步内工具失败但已恢复 → ✓）——
test('控制台逐步日志：标记按步骤最终结果——最后一个工具步失败但步骤 pass → 仍标 ✓', async (t) => {
  const caseObj = { name: 'mark-recovered', steps: [{ type: 'ai', text: '等目标出现' }] };
  const device = fakeDevice({ waitForElement: async () => ({ appeared: false, dumps: 1 }) });
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  const recording = recordingSession({ answers: [] });
  session.calls = recording.calls;
  session.prompt = async (text, opts) => {
    session.calls.push({ text, images: opts?.images ?? [] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    // 最后一个工具步是失败的等待（记 failed），随后模型直接用文本收尾；整步最终 pass
    const miss = await toolMap.get('wait_element').execute('c1', { selectors: ['text=不存在'] });
    assert.equal(miss.details.ok, false);
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '目标未出现，等待超时。' }] });
  };
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  t.after(() => { console.log = origLog; });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  console.log = origLog;
  assert.equal(status, 'pass');
  const line = logs.find((l) => /^\[step 1\/1\] [✓✗]/.test(l));
  assert.ok(line, `有逐步结果日志：\n${logs.join('\n')}`);
  assert.ok(line.includes('✓ ai'), `步骤已恢复应标 ✓，实际：${line}`);
  assert.ok(!line.includes('✗'), '旧实现取最后一个工具步（failed）会误标 ✗');
});

// —— YAML 步级结果（caseStepResults，报告契约 §2.2）与 ctx.lastThought 清理 ——

test('caseStepResults：引擎步/agent 步/断言步各落一条；未执行步（timeout 跳过）不落', async (t) => {
  const caseObj = { name: 'yaml-steps', steps: [
    { type: 'aiTap', text: '热榜' },
    { type: 'ai', text: '点开第一篇文章' },
    { type: 'aiAssert', text: '能看到详情' },
    { type: 'aiTap', text: '不会执行' },
  ] };
  const device = fakeDevice({
    locate: (() => { let n = 0; return async () => (++n <= 2
      ? { ok: true, bounds: [0, 0, 10, 10], center: [5, 5], strategy: 'exact_text', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: null }
      : { ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: 'LOCATE_MISS', code: 'LOCATE_MISS' }); })(),
  });
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj });
  // ai 步必须真实调工具（零工具的动作步会判失败）：第 1 轮调 tap 并带文本收尾
  session.prompt = async (text, opts) => {
    session.prompts.push(text);
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (text.includes('点开第一篇文章')) {
      await toolMap.get('tap').execute('c1', { target: '第一篇' });
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '已点开第一篇文章' }] });
    } else {
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '{"passed": false, "reason": "未看到详情"}' }] });
    }
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
  const doc = await recorder.finish(status);
  const results = doc.caseStepResults;
  assert.ok(Array.isArray(results), '应落 caseStepResults');
  assert.deepEqual(results.map((r) => r.index), [0, 1, 2], '未执行的步骤 3 不落条目（缺省=未执行）');
  assert.equal(results[0].status, 'finished');
  assert.equal(results[0].answer, null, '引擎步没有 AI 回答');
  assert.ok(results[0].durationMs >= 0);
  assert.equal(results[1].status, 'finished');
  assert.equal(results[1].answer, '已点开第一篇文章', 'ai 步记最终回答');
  assert.equal(results[2].status, 'failed', '断言失败 → failed');
  assert.equal(results[2].answer, '{"passed": false, "reason": "未看到详情"}');
  assert.equal(results[2].error, '未看到详情', 'error 取断言判词 reason');
});

test('ctx.lastThought 在步首清理：上一步回答不串进下一步的工具步 thought', async (t) => {
  const caseObj = { name: 'thought-clean', steps: [
    { type: 'ai', text: '点开第一篇文章' },
    { type: 'aiTap', text: '热榜' },
  ] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  session.prompt = async (text) => {
    session.prompts.push(text);
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    await toolMap.get('tap').execute('c1', { target: '第一篇' });
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '已点开第一篇文章' }] });
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  const doc = await recorder.finish(status);
  const tapSteps = doc.steps.filter((s) => s.type === 'tap');
  assert.equal(tapSteps.length, 2, 'agent 步一次 + 引擎步一次');
  assert.notEqual(tapSteps[1].thought, '已点开第一篇文章', '上一步的 AI 回答不得串进引擎步 thought');
  assert.equal(tapSteps[1].caseStepIndex, 1, '引擎步带所属 YAML 步索引');
});

test('caseStepResults：引擎步失败 error 取 engineLog 首个 !ok 的原因', async (t) => {
  const device = fakeDevice({ locate: async () => ({ ok: false, bounds: null, center: null, strategy: 'none', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: 'LOCATE_MISS', code: 'LOCATE_MISS' }) });
  const caseObj = { name: 'engine-fail-result', steps: [{ type: 'aiTap', text: '不存在' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { device, caseObj, answers: ['未找到'] });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'fail');
  const doc = await recorder.finish(status);
  assert.equal(doc.caseStepResults.length, 1);
  assert.equal(doc.caseStepResults[0].status, 'failed');
  assert.ok(String(doc.caseStepResults[0].error).length > 0, '失败步 error 非空');
});

test('caseStepResults：步骤异常 → error 状态并带异常信息', async (t) => {
  const caseObj = { name: 'step-error', steps: [{ type: 'aiTap', text: '热榜' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  // 让工具记账包装的 recorder.startStep 抛异常（在 withRecording 的 try 之外 → 穿透到步骤级 catch）
  recorder.startStep = () => { throw new Error('boom'); };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'error');
  const doc = await recorder.finish(status);
  assert.equal(doc.caseStepResults.length, 1);
  assert.equal(doc.caseStepResults[0].status, 'error');
  assert.equal(doc.caseStepResults[0].error, 'boom');
});

test('caseStepResults：recorder 未实现 recordCaseStep（旧假 recorder）不阻断 run', async (t) => {
  const caseObj = { name: 'no-record-method', steps: [{ type: 'aiTap', text: '热榜' }] };
  const { ctx, session, gov, toolMap, recorder } = setup(t, { caseObj });
  const fakeRecorder = {
    stepCount: 0, stepsSince: () => [], startStep: () => ({ index: 0, end() {} }),
    addRollback() {}, attachScreenshot() {}, addAssertion() {}, addNetworkEvent() {}, recordModelTurn() {},
  };
  const { status } = await runCaseLoop({ ctx, session, recorder: fakeRecorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  await recorder.finish(status);
});

// —— AI 回答只记最终收尾文本（实测回归：aiQuery 以 data_store 纯工具调用收尾，
//    中间推理「I need to scroll to the top…」曾被 lastAssistantText 误当最终回答） ——
test('caseStepResults.answer：纯工具调用收尾的 aiQuery 不把中间推理记为 AI 回答', async (t) => {
  const caseObj = { name: 'query-tool-end', steps: [{ type: 'aiQuery', text: '提取榜单前3条标题', name: 'hotlist' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  ctx.store = { clear: async () => {}, append: async () => ({ written: 3 }), upsert: async () => ({ written: 3 }), read: async () => [] };
  for (const tool of buildTools(ctx)) toolMap.set(tool.name, tool);
  session.prompt = async (text) => {
    session.prompts.push(text);
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    // 中间推理轮：带文本但下一轮还有工具调用
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'I need to scroll to the top first.' }] });
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text: '继续' }] });
    // 收尾轮：只调工具（data_store），无文本
    await toolMap.get('data_store').execute('c1', { name: 'hotlist', action: 'append', rows: [{ title: 'A' }], final: true });
    session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'data_store', arguments: {} }] });
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  const doc = await recorder.finish(status);
  assert.equal(doc.caseStepResults.length, 1);
  assert.equal(doc.caseStepResults[0].answer, null, '纯工具调用收尾 → 没有最终 AI 回答（不得记中间推理）');
});

test('caseStepResults.answer：模型有收尾文本时正常记录最终回答', async (t) => {
  const caseObj = { name: 'query-text-end', steps: [{ type: 'aiQuery', text: '查询当前档位' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  const session2 = session;
  session2.prompt = async (text) => {
    session2.prompts.push(text);
    session2.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    session2.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '中间推理' }] });
    session2.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: '当前档位 off' }] });
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  const doc = await recorder.finish(status);
  assert.equal(doc.caseStepResults[0].answer, '当前档位 off', '记最后一条含文本的 assistant 消息');
});

// —— 提取结果（datasets）：写到数据集里的行按 _run+_step 归属 YAML 步 ——

test('caseStepResults.datasets：本步写入的数据集行被收集（只含本 run 本步写入）', async (t) => {
  const caseObj = { name: 'extract-ds', steps: [
    { type: 'aiQuery', text: '提取榜单前2条标题', name: 'hotlist' },
    { type: 'aiTap', text: '热榜' },
  ] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  // 内存假 store（支持 read/append/clear，行带 _run/_step 元信息，与真实 store 口径一致）
  const data = new Map();
  data.set('hotlist', [
    { _id: 'old1', _run: 'run-old', _step: 5, title: '旧 run 的行' },
    { _id: 'old2', _run: 'run-old', _step: 0, title: '旧 run 的行2' },
  ]);
  ctx.store = {
    append: async (name, rows, meta = {}) => {
      const list = data.get(name) || [];
      let written = 0;
      for (const r of rows) { list.push({ ...r, _run: meta.run ?? null, _step: meta.step ?? null }); written++; }
      data.set(name, list);
      return { written };
    },
    upsert: async () => ({ written: 0, merged: 0 }),
    read: async (name) => (data.get(name) || []).map((r) => ({ ...r })),
    clear: async (name) => { data.delete(name); },
  };
  for (const tool of buildTools(ctx)) toolMap.set(tool.name, tool);
  session.prompt = async (text) => {
    session.prompts.push(text);
    session.agent.state.messages.push({ role: 'user', content: [{ type: 'text', text }] });
    if (text.includes('提取榜单')) {
      await toolMap.get('data_store').execute('c1', {
        name: 'hotlist', action: 'clear', final: true,
        rows: [{ title: 'Claude won\'t finish' }, { title: 'DeepSeek prices' }],
      });
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'data_store', arguments: {} }] });
    } else {
      session.agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] });
    }
  };
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  const doc = await recorder.finish(status);
  const r0 = doc.caseStepResults.find((r) => r.index === 0);
  assert.ok(Array.isArray(r0.datasets), 'aiQuery 步应带 datasets');
  assert.equal(r0.datasets.length, 1);
  assert.equal(r0.datasets[0].name, 'hotlist');
  assert.equal(r0.datasets[0].count, 2, '只计本 run 本步写入的 2 行（不混旧 run 2 行）');
  assert.equal(r0.datasets[0].total, 2, 'clear 后数据集总行数为 2');
  assert.deepEqual(r0.datasets[0].rows.map((x) => x.title), ["Claude won't finish", 'DeepSeek prices']);
  assert.equal('_id' in r0.datasets[0].rows[0], false, '不带内部元信息字段');
  assert.equal('_run' in r0.datasets[0].rows[0], false);
  // 未写入数据集的 aiTap 步不落 datasets
  const r1 = doc.caseStepResults.find((r) => r.index === 1);
  assert.equal('datasets' in r1, false);
});

test('caseStepResults.datasets：无 store 或无写入时不落键（旧形状兼容）', async (t) => {
  const caseObj = { name: 'no-extract', steps: [{ type: 'aiTap', text: '热榜' }] };
  const { ctx, recorder, session, gov, toolMap } = setup(t, { caseObj });
  const { status } = await runCaseLoop({ ctx, session, recorder, toolMap, gov, flags: { yes: true, quiet: true }, caseObj, runDeadline: 0, modelCfg: {}, planCache: { get: () => null, put() {}, delete() {} } });
  assert.equal(status, 'pass');
  const doc = await recorder.finish(status);
  assert.equal('datasets' in doc.caseStepResults[0], false);
});
