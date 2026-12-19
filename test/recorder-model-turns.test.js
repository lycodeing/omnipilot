// 模型往返耗时记账测试：recordModelTurn 的归属规则、run.json 落键（缺省不落键），
// 以及两条采集接线的记账形状——agent 主循环（subscribeModelTurns）与小模型 HTTP（createChatClient）。
//
// 背景：报告的「模型往返」按步骤类型汇总 ai* 步骤的耗时，而 agent 每轮调工具前的模型耗时
// 不落在任何步骤上。实测一次 117 秒的运行里模型往返 62.8 秒（24 轮），报告显示 0。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunRecorder } from '../src/recorder/index.js';
import { createChatClient } from '../src/tools/ai.js';
import { subscribeModelTurns, subscribeAgentTranscript } from '../src/recorder/transcript.js';
import { cleanupDirAsync } from './helpers/cleanup.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeRecorder(t, caseName = 'model.yaml') {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-model-'));
  const rec = new RunRecorder({ runsDir, caseName });
  t.after(() => cleanupDirAsync(runsDir, [rec]));
  return rec;
}

describe('recordModelTurn 归属规则', () => {
  test('步骤打开期间发生的模型轮次记到该步：modelMs 累加，run 级总账同步', async (t) => {
    const rec = makeRecorder(t);
    const handle = rec.startStep('aiAssert', '页面已加载');
    rec.recordModelTurn({ durationMs: 1200, toolCalls: 0 });
    rec.recordModelTurn({ durationMs: 300, toolCalls: 0 });
    handle.end();
    const doc = await rec.finish('pass');
    assert.equal(doc.steps[0].modelMs, 1500);
    assert.equal('modelOutsideMs' in doc.steps[0], false, '窗口内发生的模型耗时已计入 durationMs，不标为窗口外');
    assert.deepEqual(doc.modelStats, { turns: 2, totalMs: 1500, maxMs: 1200 });
  });

  test('步骤外且带工具调用的轮次：耗时挂给紧随其后开始的步骤，只挂一次，并标出在计时窗口之外', async (t) => {
    const rec = makeRecorder(t);
    rec.recordModelTurn({ durationMs: 2200, toolCalls: 2 });
    rec.startStep('read', '匹配结果').end();
    rec.startStep('data_store', 'hotlist').end();
    const doc = await rec.finish('pass');
    assert.equal(doc.steps[0].modelMs, 2200, '模型决定工具调用的时间记在首个工具步上');
    assert.equal(doc.steps[0].modelOutsideMs, 2200, '这一轮发生在步骤计时开始之前，不计入 durationMs');
    assert.equal('modelMs' in doc.steps[1], false, '同一轮的第二个工具步不重复认领');
    assert.equal('modelOutsideMs' in doc.steps[1], false);
    assert.equal(doc.modelStats.totalMs, 2200);
  });

  test('步骤外且无工具调用的轮次（收尾文本轮）：只进 run 级总账，不挂到后续步骤', async (t) => {
    const rec = makeRecorder(t);
    rec.recordModelTurn({ durationMs: 1700, toolCalls: 0 });
    rec.startStep('sleep', '1s').end();
    const doc = await rec.finish('pass');
    assert.equal('modelMs' in doc.steps[0], false, '无工具调用的轮次不属于下一个步骤');
    assert.deepEqual(doc.modelStats, { turns: 1, totalMs: 1700, maxMs: 1700 });
  });

  test('嵌套：断言步打开期间模型调用工具，轮次归断言步，被嵌套的工具步不认领', async (t) => {
    const rec = makeRecorder(t);
    const outer = rec.startStep('aiAssert', '列表可见');
    rec.recordModelTurn({ durationMs: 900, toolCalls: 1 });
    rec.startStep('screen', '取证').end();
    rec.recordModelTurn({ durationMs: 600, toolCalls: 0 });
    outer.end();
    const doc = await rec.finish('pass');
    assert.equal(doc.steps[0].modelMs, 1500, '断言步内的模型轮次都归断言步');
    assert.equal('modelOutsideMs' in doc.steps[0], false);
    assert.equal('modelMs' in doc.steps[1], false, '被嵌套的工具步不重复认领');
    assert.equal(doc.modelStats.totalMs, 1500);
  });

  test('从未记过模型轮次：steps 不落 modelMs，doc 不落 modelStats（旧 run.json 形状不变）', async (t) => {
    const rec = makeRecorder(t);
    rec.startStep('tap', '热榜').end();
    const doc = await rec.finish('pass');
    assert.equal('modelMs' in doc.steps[0], false);
    assert.equal('modelStats' in doc, false);
  });

  test('未计时的轮次（durationMs 缺失/非法）不记账；收尾后调用不抛错', async (t) => {
    const rec = makeRecorder(t);
    rec.recordModelTurn({ durationMs: undefined, toolCalls: 1 });
    rec.recordModelTurn({ durationMs: NaN, toolCalls: 1 });
    rec.recordModelTurn({ durationMs: -5, toolCalls: 0 });
    rec.startStep('tap', '热榜').end();
    const doc = await rec.finish('pass');
    assert.equal('modelStats' in doc, false);
    assert.equal('modelMs' in doc.steps[0], false, '未计时轮次不得给步骤挂 0 值键');
    assert.equal('modelOutsideMs' in doc.steps[0], false);
    assert.doesNotThrow(() => rec.recordModelTurn({ durationMs: 100, toolCalls: 0 }));
  });
});

describe('createChatClient 模型往返记账', () => {
  test('每次 HTTP 尝试记一轮（失败也记），耗时为本次尝试的墙钟时间', async (t) => {
    const rec = makeRecorder(t);
    let calls = 0;
    const fetchImpl = async () => {
      await sleep(15);
      calls += 1;
      if (calls === 1) return { ok: false, status: 500, text: async () => 'boom' };
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"ok":1}' } }] }) };
    };
    const chat = createChatClient({ url: 'http://offline.invalid', key: 'k', model: 'm', fetchImpl, recorder: rec });
    assert.equal(await chat('判定'), '{"ok":1}');
    const doc = await rec.finish('pass');
    assert.equal(doc.modelStats.turns, 2, '首次 500 + 重试成功 = 2 次模型往返');
    assert.ok(doc.modelStats.totalMs >= 20, `两轮合计应不少于 20ms（每轮 sleep 15ms，定时器粒度允许 ±5ms 抖动），实际 ${doc.modelStats.totalMs}ms`);
  });

  test('小模型调用发生在工具步执行期间：耗时记到该工具步', async (t) => {
    const rec = makeRecorder(t);
    const chat = createChatClient({
      url: 'http://offline.invalid', key: 'k', model: 'm', recorder: rec,
      fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"ok":1}' } }] }) }),
    });
    const handle = rec.startStep('tap', '热榜'); // 模拟定位 MISS → 步内 VLM 兜底
    await chat('找出热榜');
    handle.end();
    const doc = await rec.finish('pass');
    assert.equal(doc.steps[0].modelMs, doc.modelStats.totalMs, '步内小模型调用全部记到该步');
    assert.equal('modelOutsideMs' in doc.steps[0], false, '步内调用在计时窗口内');
    assert.equal(doc.modelStats.turns, 1);
  });

  test('不传 recorder 时行为不变', async () => {
    const chat = createChatClient({
      url: 'http://offline.invalid', key: 'k', model: 'm',
      fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }),
    });
    assert.equal(await chat('判定'), 'ok');
  });
});

describe('subscribeModelTurns', () => {
  function fakeAgentSession() {
    const listeners = new Set();
    return {
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      emit(event) { for (const listener of [...listeners]) listener(event); },
    };
  }

  test('assistant 的 message_end → recordModelTurn（透传耗时与工具调用数），其他事件忽略', async (t) => {
    const rec = makeRecorder(t);
    const session = fakeAgentSession();
    subscribeModelTurns(session, rec);
    session.emit({ type: 'turn_start' });
    session.emit({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'x' }] } });
    session.emit({
      type: 'message_end',
      message: { role: 'assistant', durationMs: 800, content: [{ type: 'text', text: '' }, { type: 'toolCall', name: 'tap', arguments: {} }] },
    });
    session.emit({ type: 'message_end', message: { role: 'assistant', durationMs: 400, content: [{ type: 'text', text: '完成' }] } });
    rec.startStep('tap', '热榜').end();
    const doc = await rec.finish('pass');
    assert.deepEqual(doc.modelStats, { turns: 2, totalMs: 1200, maxMs: 800 });
    assert.equal(doc.steps[0].modelMs, 800, '带工具调用的那一轮由随后的工具步认领');
    assert.equal(doc.steps[0].modelOutsideMs, 800);
  });

  test('退订后不再记账；缺 session.subscribe 或缺 recorder 时是空操作', async (t) => {
    const rec = makeRecorder(t);
    const session = fakeAgentSession();
    const unsubscribe = subscribeModelTurns(session, rec);
    unsubscribe();
    session.emit({ type: 'message_end', message: { role: 'assistant', durationMs: 700, content: [] } });
    assert.equal(typeof subscribeModelTurns(null, rec), 'function');
    assert.equal(typeof subscribeModelTurns({}, rec), 'function');
    assert.equal(typeof subscribeModelTurns(session, null), 'function');
    const doc = await rec.finish('pass');
    assert.equal('modelStats' in doc, false);
  });

  test('监听器内异常不外抛到 agent 事件流', (t) => {
    const rec = makeRecorder(t);
    const session = fakeAgentSession();
    subscribeModelTurns(session, { recordModelTurn() { throw new Error('记账故障'); } });
    assert.doesNotThrow(() => session.emit({ type: 'message_end', message: { role: 'assistant', durationMs: 1, content: [] } }));
  });
});

describe('subscribeAgentTranscript', () => {
  test('接口报错的轮次把 stopReason 与 errorMessage 写进 transcript', () => {
    const listeners = new Set();
    const session = { subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, emit(e) { for (const fn of [...listeners]) fn(e); } };
    const entries = [];
    subscribeAgentTranscript(session, (e) => entries.push(e), { currentStepIndex: 2 });
    session.emit({ type: 'turn_start' });
    session.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP 403：Token 额度不足', durationMs: 210, usage: null, model: 'm' } });
    session.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '完成' }], stopReason: 'stop', durationMs: 90, usage: null, model: 'm' } });
    assert.equal(entries.length, 2);
    assert.equal(entries[0].stopReason, 'error');
    assert.equal(entries[0].errorMessage, 'HTTP 403：Token 额度不足', '报错原因进 transcript');
    assert.equal(entries[1].errorMessage, null, '正常轮次为 null');
    assert.equal(entries[0].stepIndex, 2);
  });
});
