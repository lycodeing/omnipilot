// 进度事件流测试：事件顺序与 seq、字段形状、secret 脱敏、sink 失败不阻断 run、
// 不传 sink 时行为不变、jsonl-file 落盘、模式校验。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunRecorder } from '../src/recorder/index.js';
import { createEventSink, EVENTS_PROTOCOL_VERSION, EVENT_SINK_MODES } from '../src/recorder/events.js';
import { cleanupDirAsync } from './helpers/cleanup.js';

function tmpRuns(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-events-'));
  t.after(() => cleanupDirAsync(dir));
  return dir;
}

// 内存 sink：收集事件，供顺序/形状断言
function memorySink() {
  const events = [];
  return {
    events,
    write(e) { events.push(e); },
    async close() {},
  };
}

// 收集器工厂：适配 recorder 的 eventSinkFactory 签名
const sinkOf = (sink) => () => sink;

test('事件顺序与 seq 单调：run_start → step → assert → run_end', async (t) => {
  const runsDir = tmpRuns(t);
  const sink = memorySink();
  const rec = new RunRecorder({ runsDir, caseName: 'c.yaml', eventSinkFactory: sinkOf(sink) });
  const h1 = rec.startStep('aiTap', '热榜');
  h1.end({ result: 'ok', locate: { strategy: 'exact_text', bounds: [1, 2, 3, 4] } });
  rec.addAssertion({ text: '列表非空', passed: true, reason: '有内容' });
  await rec.finish('pass', { exitCode: 0 });

  assert.deepEqual(sink.events.map((e) => e.type), ['run_start', 'step_start', 'step_end', 'assert', 'run_end']);
  // seq 从 0 起严格递增，平台据此发现丢行
  assert.deepEqual(sink.events.map((e) => e.seq), [0, 1, 2, 3, 4]);
  // 公共字段齐备
  for (const e of sink.events) {
    assert.equal(e.v, EVENTS_PROTOCOL_VERSION);
    assert.equal(e.runId, rec.runId);
    assert.equal(typeof e.at, 'number');
  }
});

test('run_start 带 case 与 stepCount（来自 caseSnapshot）', async (t) => {
  const runsDir = tmpRuns(t);
  const sink = memorySink();
  const rec = new RunRecorder({
    runsDir,
    caseName: 's1.yaml',
    caseSnapshot: { source: 's1.yaml', sha: 'abcdef0123', stepCount: 5, steps: [] },
    eventSinkFactory: sinkOf(sink),
  });
  await rec.finish('pass');
  assert.equal(sink.events[0].type, 'run_start');
  assert.equal(sink.events[0].case, 's1.yaml');
  assert.equal(sink.events[0].stepCount, 5);
});

test('step_start / step_end 字段形状', async (t) => {
  const runsDir = tmpRuns(t);
  const sink = memorySink();
  const rec = new RunRecorder({ runsDir, caseName: 'c.yaml', eventSinkFactory: sinkOf(sink) });
  const h = rec.startStep('aiTap', '热榜');
  h.end({ result: 'failed', error: 'LOCATE_MISS', locate: { strategy: 'vlm', bounds: [10, 20, 30, 40] } });
  await rec.finish('fail', { exitCode: 1 });

  const start = sink.events.find((e) => e.type === 'step_start');
  const end = sink.events.find((e) => e.type === 'step_end');
  assert.equal(start.index, 0);
  assert.equal(start.stepType, 'aiTap');
  assert.equal(start.target, '热榜');
  assert.equal(end.index, 0);
  assert.equal(end.result, 'failed');
  assert.equal(end.error, 'LOCATE_MISS');
  assert.equal(end.strategy, 'vlm');
  assert.deepEqual(end.bounds, [10, 20, 30, 40]);
  assert.equal(typeof end.durationMs, 'number');
});

test('locate 缺省时 strategy/bounds 为 null，不抛错', async (t) => {
  const runsDir = tmpRuns(t);
  const sink = memorySink();
  const rec = new RunRecorder({ runsDir, caseName: 'c.yaml', eventSinkFactory: sinkOf(sink) });
  rec.startStep('sleep', '1s').end({ result: 'ok' });
  await rec.finish('pass');
  const end = sink.events.find((e) => e.type === 'step_end');
  assert.equal(end.strategy, null);
  assert.equal(end.bounds, null);
});

test('secret 脱敏：step_end 不含明文，result 为 REDACTED 标记', async (t) => {
  const runsDir = tmpRuns(t);
  const sink = memorySink();
  const rec = new RunRecorder({ runsDir, caseName: 'c.yaml', eventSinkFactory: sinkOf(sink) });
  const h = rec.startStep('secret_get', '账号密码');
  h.end({ result: 'ok', secret: { provider: 'vault', key: 'pwd', value: 'SuperSecret123' } });
  await rec.finish('pass');

  const end = sink.events.find((e) => e.type === 'step_end');
  assert.equal(end.result, '[REDACTED:vault:pwd]');
  // 整条事件序列化后不得出现明文（target/error 等字段同样过 redactDeep 兜底）
  const serialized = JSON.stringify(sink.events);
  assert.equal(serialized.includes('SuperSecret123'), false);
});

test('secret 值夹带在 error 里同样被兜底脱敏', async (t) => {
  const runsDir = tmpRuns(t);
  const sink = memorySink();
  const rec = new RunRecorder({ runsDir, caseName: 'c.yaml', eventSinkFactory: sinkOf(sink) });
  // 先登记 secret（模拟前一步 secret_get 已登记），再让后续步骤的 error 夹带明文
  rec.registerSecret({ provider: 'vault', key: 'pwd', value: 'LeakMe999' });
  rec.startStep('aiInput', '密码框').end({ result: 'failed', error: '输入失败：LeakMe999' });
  await rec.finish('fail', { exitCode: 1 });

  const end = sink.events.find((e) => e.type === 'step_end');
  assert.equal(end.error.includes('LeakMe999'), false);
  assert.match(end.error, /\[REDACTED:vault:pwd\]/);
});

test('sink 抛错不影响 run：finish 仍返回完整 doc，run.json 正常落盘', async (t) => {
  const runsDir = tmpRuns(t);
  const throwingSink = {
    write() { throw new Error('EPIPE 模拟'); },
    async close() { throw new Error('close 也炸'); },
  };
  const rec = new RunRecorder({ runsDir, caseName: 'c.yaml', eventSinkFactory: sinkOf(throwingSink) });
  rec.startStep('aiTap', '热榜').end({ result: 'ok' });
  // 不应抛错
  const doc = await rec.finish('pass', { exitCode: 0 });
  assert.equal(doc.status, 'pass');
  assert.equal(doc.steps.length, 1);
  assert.ok(fs.existsSync(rec.jsonPath));
});

test('sink 工厂抛错：降级为无事件，不中断 run', async (t) => {
  const runsDir = tmpRuns(t);
  const rec = new RunRecorder({
    runsDir,
    caseName: 'c.yaml',
    eventSinkFactory: () => { throw new Error('建 sink 失败'); },
  });
  rec.startStep('aiTap', '热榜').end({ result: 'ok' });
  const doc = await rec.finish('pass');
  assert.equal(doc.steps.length, 1);
});

test('不传 eventSinkFactory：行为与旧版一致，无事件副作用', async (t) => {
  const runsDir = tmpRuns(t);
  const rec = new RunRecorder({ runsDir, caseName: 'c.yaml' });
  rec.startStep('aiTap', '热榜').end({ result: 'ok' });
  const doc = await rec.finish('pass');
  assert.equal(doc.steps.length, 1);
  assert.equal(doc.runId, rec.runId);
});

test('network / rollback 事件', async (t) => {
  const runsDir = tmpRuns(t);
  const sink = memorySink();
  const rec = new RunRecorder({ runsDir, caseName: 'c.yaml', eventSinkFactory: sinkOf(sink) });
  rec.addNetworkEvent({ at: 100, profile: '3g' });
  rec.addRollback({ stepIndex: 2, reason: 'locate_miss_x3', recovered: true });
  await rec.finish('pass');
  const net = sink.events.find((e) => e.type === 'network');
  const rb = sink.events.find((e) => e.type === 'rollback');
  assert.equal(net.profile, '3g');
  assert.equal(rb.stepIndex, 2);
  assert.equal(rb.reason, 'locate_miss_x3');
  assert.equal(rb.recovered, true);
});

test('run_end 在 run.json 落盘之后发出（平台收到即可读完整结果）', async (t) => {
  const runsDir = tmpRuns(t);
  const sink = memorySink();
  const rec = new RunRecorder({ runsDir, caseName: 'c.yaml', eventSinkFactory: sinkOf(sink) });
  rec.startStep('aiTap', '热榜').end({ result: 'ok' });
  await rec.finish('pass', { exitCode: 0 });

  const end = sink.events.find((e) => e.type === 'run_end');
  assert.equal(end.status, 'pass');
  assert.equal(end.exitCode, 0);
  assert.equal(typeof end.durationMs, 'number');
  // run_end 发出时 run.json 必须已可读
  assert.ok(fs.existsSync(rec.jsonPath));
  const onDisk = JSON.parse(fs.readFileSync(rec.jsonPath, 'utf8'));
  assert.equal(onDisk.status, 'pass');
});

test('jsonl-file 模式：每行一个可解析 JSON，close 后完整落盘', async (t) => {
  const runsDir = tmpRuns(t);
  const filePath = path.join(runsDir, 'events.jsonl');
  const rec = new RunRecorder({
    runsDir,
    caseName: 'c.yaml',
    eventSinkFactory: (runId) => createEventSink({ mode: 'jsonl-file', filePath: path.join(runsDir, `${runId}.events.jsonl`) }),
  });
  rec.startStep('aiTap', '热榜').end({ result: 'ok' });
  await rec.finish('pass');

  const lines = fs.readFileSync(path.join(runsDir, `${rec.runId}.events.jsonl`), 'utf8').trim().split('\n');
  const parsed = lines.map((l) => JSON.parse(l));
  // run_start + step_start + step_end + run_end
  assert.deepEqual(parsed.map((e) => e.type), ['run_start', 'step_start', 'step_end', 'run_end']);
  assert.ok(parsed.every((e) => e.v === EVENTS_PROTOCOL_VERSION));
});

test('createEventSink：未知模式响亮失败（不得静默退化成 noop）', () => {
  assert.throws(() => createEventSink({ mode: 'bogus' }), /未知事件模式/);
  assert.throws(() => createEventSink({ mode: 'jsonl-file' }), /需要 filePath/);
  assert.throws(() => createEventSink({}), /未知事件模式/);
});

test('EVENT_SINK_MODES 白名单与实际支持的模式一致', () => {
  assert.deepEqual(EVENT_SINK_MODES, ['ndjson-stdout', 'ndjson-stderr', 'jsonl-file']);
});
