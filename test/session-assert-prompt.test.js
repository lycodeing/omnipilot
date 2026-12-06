// 断言提示词分流：屏幕类 vs 数据类（C-P2 修复守护）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAssertPrompt, collectDatasetFacts, extractDatasetNames } from '../src/session/assert-prompt.js';

test('extractDatasetNames：从断言文本提取数据集名', () => {
  assert.deepEqual(extractDatasetNames('数据集 hotlist 中至少有3条记录且每条标题文本非空'), ['hotlist']);
  assert.deepEqual(extractDatasetNames('数据集 c4_hot_all 至少 5 条，数据集 c4_digest 非空'), ['c4_hot_all', 'c4_digest']);
  assert.deepEqual(extractDatasetNames('列表按时间倒序'), []);
});

test('extractDatasetNames：连字符数据集名不截断', () => {
  assert.deepEqual(extractDatasetNames('数据集 hotlist-v2 至少3条'), ['hotlist-v2']);
});

test('collectDatasetFacts：注入行数与样本', async () => {
  const writes = new Map([['hotlist', 7]]);
  const store = { read: async (name) => name === 'hotlist' ? [{ title: 'A' }, { title: 'B' }] : [] };
  const facts = await collectDatasetFacts('数据集 hotlist 中至少有3条', writes, store);
  assert.ok(facts.includes('hotlist'));
  assert.ok(facts.includes('7'));
  assert.ok(facts.includes('样本'));
});

test('collectDatasetFacts：无数据集引用 → null', async () => {
  const facts = await collectDatasetFacts('列表按时间倒序', new Map(), { read: async () => [] });
  assert.equal(facts, null);
});

test('collectDatasetFacts：runId 过滤跨 run 残留（旧脏行不作本次断言证据）', async () => {
  const store = { read: async () => [
    { title: null, _run: 'run-old' },
    { title: '旧书', _run: 'run-old' },
    { title: '新书', _run: 'run-new' },
  ] };
  // 本 run 写入计数缺失（提取被内容去重 written=0）时按过滤后行数报 1 条，
  // 样本只含本 run 行——旧 null 脏行不得进证据。
  const facts = await collectDatasetFacts('数据集 books 至少1条且标题非空', new Map(), store, 'run-new');
  assert.ok(facts.includes('books=1条'), '按本 run 行数计');
  assert.ok(facts.includes('新书'), '本 run 行在样本');
  assert.ok(!facts.includes('null'), '旧 run null 脏行被过滤');
  assert.ok(!facts.includes('旧书'), '旧 run 正常行也不作本次证据');
  // 不传 runId 保持旧口径（向后兼容既有调用）
  const legacy = await collectDatasetFacts('数据集 books 至少1条', new Map(), store);
  assert.ok(legacy.includes('books=3条'), '缺省不过滤');
});

// —— R1 回归：计数与样本同口径（只算本 run 写入行），旧 run 累积数不得进证据 ——
test('collectDatasetFacts：datasetWrites 记了旧 run 全量数，本 run 0 行 → 如实报 0 条', async () => {
  const store = { read: async () => Array.from({ length: 7 }, (_, i) => ({ title: `旧数据${i}`, _run: 'run-old' })) };
  // 复现 repro-05：recordDatasetWriteCount 曾把全量行数 7 记进 datasetWrites
  const writes = new Map([['hotlist', 7]]);
  const facts = await collectDatasetFacts('数据集 hotlist 至少有3条记录', writes, store, 'run-new');
  assert.ok(facts.includes('hotlist=0条'), '本 run 无写入必须报 0，不得沿用旧 run 的 7');
  assert.ok(!facts.includes('旧数据'), '旧 run 行不得进样本');
});

test('collectDatasetFacts：本 run 部分写入时计数=本 run 行数，不用全量 count', async () => {
  const store = { read: async () => [
    { title: '旧书', _run: 'run-old' },
    { title: '新书A', _run: 'run-new' },
    { title: '新书B', _run: 'run-new' },
  ] };
  const writes = new Map([['books', 3]]); // 全量口径的 3 不得压过本 run 的 2
  const facts = await collectDatasetFacts('数据集 books 至少2条', writes, store, 'run-new');
  assert.ok(facts.includes('books=2条'), '计数与样本同口径（本 run 2 行）');
  assert.ok(facts.includes('新书A') && !facts.includes('旧书'));
});

test('buildAssertPrompt：屏幕类断言保持原口径', () => {
  const p = buildAssertPrompt({ stepText: '列表按时间倒序', fgNote: '', datasetFacts: null });
  assert.ok(p.includes('只依据随附的当前屏幕截图'));
  assert.ok(p.includes('不要调用任何工具'));
});

test('buildAssertPrompt：数据类断言注入数据集事实', () => {
  const p = buildAssertPrompt({ stepText: '数据集 hotlist 至少3条', fgNote: '', datasetFacts: '【数据集事实】hotlist=7条，样本：[{"title":"A"}]' });
  assert.ok(p.includes('数据集事实'));
  assert.ok(p.includes('hotlist=7条'));
  assert.ok(p.includes('不要调用任何工具'));
});
