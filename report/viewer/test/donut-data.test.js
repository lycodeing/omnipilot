import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateDurationByNature } from '../src/utils/donut-data.js';

// 与 OverviewPanel.vue 的口径常量保持一致
const MODEL_TYPES = new Set(['aiAssert', 'aiWaitFor', 'tap_each_row', 'aiTap', 'aiInput', 'aiScroll', 'ai']);
const WAIT_TYPES = new Set(['sleep', 'wait_idle']);
// modelMs：本步关联的模型往返合计；modelOutsideMs：其中发生在本步计时窗口之外的部分
const task = (type, durationMs, modelMs, modelOutsideMs) => {
  const timing = { durationMs };
  if (modelMs != null) timing.modelMs = modelMs;
  if (modelOutsideMs != null) timing.modelOutsideMs = modelOutsideMs;
  return { type, timing };
};
const byLabel = (segments) => Object.fromEntries(segments.map((s) => [s.label, s.value]));

test('旧报告（无 modelMs、无总账、无总时长）：按步骤类型归类，不产出其他开销分段', () => {
  const segs = aggregateDurationByNature([task('aiWaitFor', 3000), task('tap', 400), task('sleep', 1000), task('wait_idle', 500)], MODEL_TYPES, WAIT_TYPES);
  assert.deepEqual(byLabel(segs), { 模型往返: 3000, 引擎操作: 400, 等待: 1500 });
});

test('有总时长时，不在任何步骤计时里的时间归入其他开销（环图加起来等于标题总时长）', () => {
  const segs = aggregateDurationByNature([task('tap', 400), task('sleep', 1000)], MODEL_TYPES, WAIT_TYPES, 10000);
  assert.deepEqual(byLabel(segs), { 引擎操作: 400, 等待: 1000, 其他开销: 8600 });
});

test('工具步：决定调用它的那一轮（计时窗口外）计入模型往返，工具自身的执行时间仍是引擎操作', () => {
  const segs = aggregateDurationByNature([task('tap', 400, 2200, 2200), task('wait_element', 2000)], MODEL_TYPES, WAIT_TYPES);
  assert.deepEqual(byLabel(segs), { 模型往返: 2200, 引擎操作: 2400 });
});

test('直记账步（aiAssert / aiWaitFor）：窗口内的模型耗时计入模型往返，剩余部分仍按类型归类', () => {
  const segs = aggregateDurationByNature([task('aiAssert', 3800, 3100), task('aiWaitFor', 9000, 3000)], MODEL_TYPES, WAIT_TYPES);
  // aiAssert 3100 + 700；aiWaitFor 3000 + 6000
  assert.deepEqual(byLabel(segs), { 模型往返: 12800 });
});

test('run 级总账里未落到步骤上的部分计入模型往返；其他开销 = 总时长 − 各步耗时 − 窗口外模型往返 − 未归属模型往返', () => {
  const segs = aggregateDurationByNature([task('tap', 400, 2200, 2200), task('aiAssert', 3800, 3100)], MODEL_TYPES, WAIT_TYPES, 20000, 10000);
  // 各步认领 2200 + 3100 = 5300，总账 10000 → 未归属 4700；模型往返 = 5300 + aiAssert 剩余 700 + 4700
  // 引擎操作 = tap 自身执行 400；其他开销 = 20000 − 4200 − 2200 − 4700。三者之和 = 总时长 20000
  assert.deepEqual(byLabel(segs), { 模型往返: 10700, 引擎操作: 400, 其他开销: 8900 });
});

test('钳位：总账小于步骤已认领的模型耗时不产生负值，总时长小于已记账时间之和不产出其他开销', () => {
  const segs = aggregateDurationByNature([task('tap', 400, 2200, 2200)], MODEL_TYPES, WAIT_TYPES, 100, 1000);
  assert.deepEqual(byLabel(segs), { 模型往返: 2200, 引擎操作: 400 });
});

test('窗口内归属的模型耗时超过步骤耗时（旧数据的窗口错位）：超出部分按窗口外处理，各段之和仍等于总时长', () => {
  // aiAssert 耗时 1ms 却认领了 3000ms：只有 1ms 算窗口内，其余 2999ms 不得造成重复计数
  const segs = aggregateDurationByNature([task('tap', 2000), task('aiAssert', 1, 3000)], MODEL_TYPES, WAIT_TYPES, 10000, 3000);
  const sum = segs.reduce((n, s) => n + s.value, 0);
  assert.equal(sum, 10000, '各段之和应等于总时长');
  assert.deepEqual(byLabel(segs), { 模型往返: 3000, 引擎操作: 2000, 其他开销: 5000 });
});
