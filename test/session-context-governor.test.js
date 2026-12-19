// 上下文治理执行后端（appendContextEdit）：删除/替换/digest 注入三语义
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createContextGovernor } from '../src/session/context-governor.js';

function makeSession() {
  const sm = SessionManager.inMemory('/tmp');
  return sm;
}
const u = (t) => ({ role: 'user', content: [{ type: 'text', text: t }], timestamp: Date.now() });
const a = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }], timestamp: Date.now() });
const tc = { type: 'toolCall', id: 'c1', name: 'tap', arguments: { target: 'x' } };
const atc = () => ({ role: 'assistant', content: [tc], timestamp: Date.now(), provider: 'p', model: 'm', api: 'openai-completions', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, stopReason: 'toolUse' });
const tr = () => ({ role: 'toolResult', toolCallId: 'c1', toolName: 'tap', content: [{ type: 'text', text: '{"ok":true}' }], isError: false, timestamp: Date.now() });

test('governor.foldToolHistory：旧工具轮折叠后投影无 toolCall 块、无 toolResult role', () => {
  const sm = makeSession();
  sm.appendMessage(u('q1'));
  sm.appendMessage(atc());
  sm.appendMessage(tr());
  sm.appendMessage(u('q2'));
  const gov = createContextGovernor({ sessionManager: sm });
  const r = gov.foldToolHistory();
  assert.ok(r.folded >= 2);
  const proj = sm.buildSessionProjection();
  assert.ok(!proj.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'toolCall')), '折叠后无 toolCall 块');
  assert.ok(!proj.messages.some((m) => m.role === 'toolResult'), '折叠后无 toolResult role');
});

test('governor.pruneStepHistory：超窗口删除最旧段 + digest 注入', () => {
  const sm = makeSession();
  sm.appendMessage(u('s1')); sm.appendMessage(a('r1'));
  sm.appendMessage(u('s2')); sm.appendMessage(a('r2'));
  sm.appendMessage(u('s3')); sm.appendMessage(a('r3'));
  sm.appendMessage(u('s4')); sm.appendMessage(a('r4'));
  const gov = createContextGovernor({ sessionManager: sm });
  const r = gov.pruneStepHistory([2, 2, 2, 2], { keepSteps: 3, digest: 'DIGEST' });
  assert.equal(r.changed, true);
  assert.equal(r.removed, 2);
  const proj = sm.buildSessionProjection();
  const texts = proj.messages.map((m) => Array.isArray(m.content) ? m.content.map((b) => b.text ?? '').join('') : String(m.content ?? ''));
  assert.ok(texts.some((t) => t.includes('DIGEST')), 'digest 已注入');
  assert.ok(!texts.includes('s1'), '最旧段已删除');
  assert.ok(texts.includes('s4'), '最近段保留');
});

test('governor.pruneImages：保留最近 N 张，更早替换为占位符', () => {
  const sm = makeSession();
  const img = (kb) => ({ type: 'image', mimeType: 'image/png', data: 'A'.repeat(kb * 1024) });
  sm.appendMessage({ role: 'user', content: [img(10), { type: 'text', text: 'q1' }], timestamp: Date.now() });
  sm.appendMessage({ role: 'user', content: [img(10), { type: 'text', text: 'q2' }], timestamp: Date.now() });
  sm.appendMessage({ role: 'user', content: [img(10), { type: 'text', text: 'q3' }], timestamp: Date.now() });
  sm.appendMessage({ role: 'user', content: [img(10), { type: 'text', text: 'q4' }], timestamp: Date.now() });
  const gov = createContextGovernor({ sessionManager: sm });
  const r = gov.pruneImages({ keepRecent: 3 });
  assert.equal(r.replaced, 1);
  const proj = sm.buildSessionProjection();
  const images = proj.messages.flatMap((m) => Array.isArray(m.content) ? m.content.filter((b) => b.type === 'image') : []);
  assert.equal(images.length, 3, '只保留最近 3 张');
});

test('governor 幂等：重复执行不重复删除/注入', () => {
  const sm = makeSession();
  sm.appendMessage(u('s1')); sm.appendMessage(a('r1'));
  sm.appendMessage(u('s2')); sm.appendMessage(a('r2'));
  const gov = createContextGovernor({ sessionManager: sm });
  gov.pruneStepHistory([2, 2], { keepSteps: 1, digest: 'D' });
  const n1 = sm.buildSessionProjection().messages.length;
  gov.pruneStepHistory([2, 2], { keepSteps: 1, digest: 'D' });
  const n2 = sm.buildSessionProjection().messages.length;
  assert.equal(n1, n2, '重复执行消息数不变');
});

// —— 上下文治理守护（brief 四测试之上追加）——
// 有 edit 的 entry 每次投影返回新对象，按引用匹配找不到 id 会让折叠 omit 静默失败 →
// 投影残留 role:toolResult → 请求侧 role:"tool" → 网关 400。以下用真实 finally 顺序覆盖。

const atcN = (id, name) => ({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: {} }], timestamp: Date.now(), provider: 'p', model: 'm', api: 'openai-completions', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, stopReason: 'toolUse' });
const trN = (id, name, text, extra = []) => ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }, ...extra], isError: false, timestamp: Date.now() });
const BIG = JSON.stringify({ tree: 'x'.repeat(20 * 1024) }); // uitree 常态体量 >300 字符，必触发截断
const residueOf = (sm) => {
  const msgs = sm.buildSessionProjection().messages;
  return {
    trs: msgs.filter((m) => m.role === 'toolResult').length,
    tcs: msgs.filter((m) => Array.isArray(m.content) && m.content.some((b) => b?.type === 'toolCall')).length,
  };
};
const foldedSummaries = (sm) => sm.buildSessionProjection().messages
  .filter((m) => m.role === 'custom' && m.customType === 'ask-folded-tool-result')
  .map((m) => (Array.isArray(m.content) ? m.content.map((b) => b.text ?? '').join('') : String(m.content)));

test('governor C1：截断+折叠组合（单步两轮 uitree→tap，真实 finally 顺序）零残留', () => {
  const sm = makeSession();
  sm.appendMessage(u('步骤1'));
  sm.appendMessage(atcN('c1', 'uitree'));
  sm.appendMessage(trN('c1', 'uitree', BIG));
  sm.appendMessage(atcN('c2', 'tap'));
  sm.appendMessage(trN('c2', 'tap', '{"ok":true}'));
  const gov = createContextGovernor({ sessionManager: sm });
  const pr2 = gov.pruneToolResults({ keepRecent: 1, keepChars: 300 }); // 先截断：uitree tr 成为已 edit entry
  const pr3 = gov.pruneToolHistory({ keepRecent: 0 }); // 再折叠：omit 须对已 edit entry 生效
  assert.ok(pr2.replaced >= 1, '长工具结果确实被截断');
  assert.ok(pr3.folded >= 4, '两条 assistant + 两条 toolResult 全部折叠');
  const r = residueOf(sm);
  assert.equal(r.trs, 0, '投影零 toolResult 残留');
  assert.equal(r.tcs, 0, '投影零 toolCall 块');
  assert.equal(foldedSummaries(sm).length, 2, '两条工具结果摘要都注入');
});

test('governor C1：多步多轮序列（4 步 uitree+tap）残留恒 0 不累积', () => {
  const sm = makeSession();
  const gov = createContextGovernor({ sessionManager: sm });
  for (let step = 1; step <= 4; step++) {
    sm.appendMessage(u(`步骤${step}`));
    sm.appendMessage(atcN(`u${step}`, 'uitree'));
    sm.appendMessage(trN(`u${step}`, 'uitree', BIG));
    sm.appendMessage(atcN(`t${step}`, 'tap'));
    sm.appendMessage(trN(`t${step}`, 'tap', '{"ok":true}'));
    gov.pruneImages({ keepRecent: 3 });
    gov.pruneToolResults({ keepRecent: 1, keepChars: 300 });
    gov.pruneToolHistory({ keepRecent: 0 });
    const r = residueOf(sm);
    assert.equal(r.trs, 0, `步${step} 零 toolResult 残留`);
    assert.equal(r.tcs, 0, `步${step} 零 toolCall 块`);
  }
  assert.equal(foldedSummaries(sm).length, 8, '8 条工具结果摘要增量保留（不丢不重）');
});

test('governor C1：pruneImages 先 edit 带图 tr 后折叠零残留', () => {
  const sm = makeSession();
  const img = { type: 'image', mimeType: 'image/png', data: 'A'.repeat(8 * 1024) };
  sm.appendMessage(u('看图步骤'));
  sm.appendMessage(atcN('c1', 'uitree'));
  sm.appendMessage(trN('c1', 'uitree', BIG, [img]));
  sm.appendMessage(atcN('c2', 'screenshot'));
  sm.appendMessage(trN('c2', 'screenshot', '截图完成', [img]));
  sm.appendMessage(atcN('c3', 'tap'));
  sm.appendMessage(trN('c3', 'tap', '{"ok":true}', [img]));
  sm.appendMessage({ role: 'user', content: [img, { type: 'text', text: '最新问题' }], timestamp: Date.now() });
  const gov = createContextGovernor({ sessionManager: sm });
  const pr1 = gov.pruneImages({ keepRecent: 1 }); // 先 edit 带图 tr（c1/c2 图被替换 → 已 edit entry）
  gov.pruneToolResults({ keepRecent: 1, keepChars: 300 });
  gov.pruneToolHistory({ keepRecent: 0 });
  assert.ok(pr1.replaced >= 2, '图片治理确实发生');
  const r = residueOf(sm);
  assert.equal(r.trs, 0, '投影零 toolResult 残留');
  assert.equal(r.tcs, 0, '投影零 toolCall 块');
});

test('governor C1：截断+折叠组合重复执行幂等（残留仍 0、消息数/摘要数稳定）', () => {
  const sm = makeSession();
  sm.appendMessage(u('步骤1'));
  sm.appendMessage(atcN('c1', 'uitree'));
  sm.appendMessage(trN('c1', 'uitree', BIG));
  sm.appendMessage(atcN('c2', 'tap'));
  sm.appendMessage(trN('c2', 'tap', '{"ok":true}'));
  const gov = createContextGovernor({ sessionManager: sm });
  const run = () => {
    gov.pruneImages({ keepRecent: 3 });
    gov.pruneToolResults({ keepRecent: 1, keepChars: 300 });
    gov.pruneToolHistory({ keepRecent: 0 });
  };
  run();
  const n1 = sm.buildSessionProjection().messages.length;
  const s1 = foldedSummaries(sm).length;
  run();
  const n2 = sm.buildSessionProjection().messages.length;
  const s2 = foldedSummaries(sm).length;
  const r = residueOf(sm);
  assert.equal(r.trs, 0, '重复执行残留仍 0');
  assert.equal(r.tcs, 0, '重复执行零 toolCall 块');
  assert.equal(n1, n2, '消息数稳定不累积');
  assert.equal(s1, s2, '摘要数稳定不重复注入');
  assert.equal(s2, 2, '恰好两条摘要');
});

// —— S5 回归：投影混有 custom 注入（折叠摘要）时 keepFrom 不得错位 ——
// stepCounts 按 state.messages 的步内 delta 记账，治理注入的 ask-folded-tool-result
// 摘要不在其中（注入发生在步尾治理/refreshContext 之后）。旧实现只剔除 digest、
// 不剔除折叠摘要 → keepFrom = 投影总数 - tail 偏大，多删保留段头部原文。

// 模拟生产时序：步尾 foldToolHistory 注入摘要后，下一步的真实消息追加在摘要之后
// （state.messages 经 refreshContext 同步投影，含摘要；delta 只计真实消息）。
test('governor S5：历史含折叠摘要时，pruneStepHistory 只删最旧段、保留段完整', () => {
  const sm = makeSession();
  // 步1：u + atc + tr（3 条真实消息），步尾治理折叠 → tr 删除 + 注入 1 条摘要
  sm.appendMessage(u('s1'));
  sm.appendMessage(atcN('c1', 'uitree'));
  sm.appendMessage(trN('c1', 'uitree', BIG));
  const gov = createContextGovernor({ sessionManager: sm });
  gov.foldToolHistory();
  // 步2/3/4：各 2 条真实消息（追加在摘要之后，与生产 refreshContext 后时序一致）
  sm.appendMessage(u('s2')); sm.appendMessage(a('r2'));
  sm.appendMessage(u('s3')); sm.appendMessage(a('r3'));
  sm.appendMessage(u('s4')); sm.appendMessage(a('r4'));
  // stepCounts 按真实步消息 delta 记账：步1=3，步2/3/4 各 2（摘要不计）
  const r = gov.pruneStepHistory([3, 2, 2, 2], { keepSteps: 3, digest: 'DIGEST-S5' });
  assert.equal(r.changed, true);
  assert.equal(r.removed, 1, '只删步1 残留的 1 条原文（toolCall 消息与 tr 已被折叠删除，摘要不算步消息）');
  const texts = sm.buildSessionProjection().messages
    .map((m) => Array.isArray(m.content) ? m.content.map((b) => b.text ?? '').join('') : String(m.content ?? ''));
  assert.ok(!texts.includes('s1'), '最旧段已删除');
  for (const t of ['s2', 'r2', 's3', 'r3', 's4', 'r4']) {
    assert.ok(texts.includes(t), `保留段消息 ${t} 不得被误删`);
  }
  assert.ok(texts.some((t) => t.includes('DIGEST-S5')), 'digest 已注入');
});

test('governor S5：多条折叠摘要累积时同样不多删（马拉松长 run 形态）', () => {
  const sm = makeSession();
  const gov = createContextGovernor({ sessionManager: sm });
  // 步1/步2 各带一轮工具调用并在步尾折叠 → 各注入 1 条摘要（增量保留）
  sm.appendMessage(u('s1'));
  sm.appendMessage(atcN('c1', 'read'));
  sm.appendMessage(trN('c1', 'read', '答案A'));
  gov.foldToolHistory();
  sm.appendMessage(u('s2'));
  sm.appendMessage(atcN('c2', 'read'));
  sm.appendMessage(trN('c2', 'read', '答案B'));
  gov.foldToolHistory();
  // 步3/4/5：各 2 条真实消息
  sm.appendMessage(u('s3')); sm.appendMessage(a('r3'));
  sm.appendMessage(u('s4')); sm.appendMessage(a('r4'));
  sm.appendMessage(u('s5')); sm.appendMessage(a('r5'));
  const r = gov.pruneStepHistory([3, 3, 2, 2, 2], { keepSteps: 3, digest: 'D2' });
  assert.equal(r.removed, 2, '只删步1/步2 残留原文（各 1 条），两条摘要不得计入 keepFrom');
  const texts = sm.buildSessionProjection().messages
    .map((m) => Array.isArray(m.content) ? m.content.map((b) => b.text ?? '').join('') : String(m.content ?? ''));
  for (const t of ['s3', 'r3', 's4', 'r4', 's5', 'r5']) {
    assert.ok(texts.includes(t), `保留段消息 ${t} 不得被误删`);
  }
});

test('governor S5：带摘要场景重复执行幂等（消息数稳定、保留段不抖动）', () => {
  const sm = makeSession();
  sm.appendMessage(u('s1'));
  sm.appendMessage(atcN('c1', 'uitree'));
  sm.appendMessage(trN('c1', 'uitree', BIG));
  const gov = createContextGovernor({ sessionManager: sm });
  gov.foldToolHistory();
  sm.appendMessage(u('s2')); sm.appendMessage(a('r2'));
  sm.appendMessage(u('s3')); sm.appendMessage(a('r3'));
  sm.appendMessage(u('s4')); sm.appendMessage(a('r4'));
  const counts = [3, 2, 2, 2];
  gov.pruneStepHistory(counts, { keepSteps: 3, digest: 'D3' });
  const n1 = sm.buildSessionProjection().messages.length;
  const r2 = gov.pruneStepHistory(counts, { keepSteps: 3, digest: 'D3' });
  const n2 = sm.buildSessionProjection().messages.length;
  assert.equal(n1, n2, '重复执行消息数不变');
  assert.equal(r2.removed, 0, '第二次无原文可删');
  const texts = sm.buildSessionProjection().messages
    .map((m) => Array.isArray(m.content) ? m.content.map((b) => b.text ?? '').join('') : String(m.content ?? ''));
  for (const t of ['s2', 's3', 's4']) assert.ok(texts.includes(t), `保留段 ${t} 稳定`);
});

test('governor I1：跨步折叠早期摘要保留（步1 A 折叠 → 步3 B 折叠，A/B 都在投影）', () => {
  const sm = makeSession();
  const gov = createContextGovernor({ sessionManager: sm });
  sm.appendMessage(u('第1题问卷'));
  sm.appendMessage(atcN('a1', 'read'));
  sm.appendMessage(trN('a1', 'read', '答案A：42'));
  gov.foldToolHistory(); // 马拉松轮 foldForGateway：折叠 A
  sm.appendMessage(u('第3题引用第1题'));
  sm.appendMessage(atcN('b1', 'read'));
  sm.appendMessage(trN('b1', 'read', '答案B：7'));
  gov.foldToolHistory(); // 再折叠 B：早期轮摘要 A 不得被清掉（永久丢失）
  const texts = foldedSummaries(sm);
  assert.equal(texts.length, 2, '摘要恰好 2 条（不丢不重）');
  assert.ok(texts.some((t) => t.includes('答案A：42')), '早期轮摘要 A 仍在投影');
  assert.ok(texts.some((t) => t.includes('答案B：7')), '新轮摘要 B 也在投影');
  const r = residueOf(sm);
  assert.equal(r.trs, 0, '零 toolResult 残留');
  assert.equal(r.tcs, 0, '零 toolCall 块');
});

// —— 缓存友好：攒批改写 ——
// 治理经 appendContextEdit 改写的是历史深处的消息；提示词缓存按前缀命中，历史里改一处，
// 其后所有内容的缓存都失效（实测未命中轮平均 3.34s、命中轮 2.46s）。旧逻辑每步都改：
// 图片每多 1 张就剪 1 张、步骤窗口每多 1 步就折 1 步。改为攒到阈值再一次性处理。

test('governor.pruneImages：给了 threshold 时攒到阈值才一次性剪，阈值内不动', () => {
  const sm = makeSession();
  const img = { type: 'image', mimeType: 'image/png', data: 'A'.repeat(10 * 1024) };
  const appendImage = (label) => sm.appendMessage({ role: 'user', content: [img, { type: 'text', text: label }], timestamp: Date.now() });
  for (let i = 1; i <= 6; i++) appendImage(`q${i}`);
  const gov = createContextGovernor({ sessionManager: sm });
  const imageCount = () => sm.buildSessionProjection().messages.flatMap((m) => Array.isArray(m.content) ? m.content.filter((b) => b.type === 'image') : []).length;
  const r1 = gov.pruneImages({ keepRecent: 3, threshold: 6 });
  assert.equal(r1.changed, false, '6 张未超阈值：不动');
  assert.equal(imageCount(), 6);
  appendImage('q7');
  const r2 = gov.pruneImages({ keepRecent: 3, threshold: 6 });
  assert.equal(r2.replaced, 4, '第 7 张到来时一次剪掉最旧 4 张');
  assert.equal(imageCount(), 3, '剪后只留最近 3 张');
});

test('governor.pruneStepHistory：stepIdSets 按投影幸存条数取边界——折叠删掉工具轮后仍准确折叠', () => {
  const sm = makeSession();
  const gov = createContextGovernor({ sessionManager: sm });
  const stepIds = [];
  for (let i = 1; i <= 7; i++) {
    sm.appendMessage(u(`s${i}`));
    sm.appendMessage(atcN(`c${i}`, 'tap'));
    sm.appendMessage(trN(`c${i}`, 'tap', `{"ok":true,"i":${i}}`));
    gov.foldToolHistory(); // 步尾折叠：删掉 toolCall 与 toolResult，投影里本步只剩 user
    const seen = new Set(stepIds.flat());
    stepIds.push(gov.stepMessageIds().filter((id) => id && !seen.has(id)));
  }
  const counts = Array(7).fill(3); // 原始 delta 每步 3 条
  const texts = () => sm.buildSessionProjection().messages
    .map((m) => Array.isArray(m.content) ? m.content.map((b) => b.text ?? '').join('') : String(m.content ?? ''));
  // 旧算法（无 stepIdSets）：tail = 3×3 = 9 > 投影幸存 7 条 → keepFrom 越界 → 不折（Critical 复现）
  const withDelta = gov.pruneStepHistory(counts, { keepSteps: 3, digest: 'D' });
  assert.equal(withDelta.removed, 0, '原始 delta 在工具步下会算崩：复现「不折叠」');
  // 新算法：tail = 最后 3 步实际幸存的 3 条 → keepFrom = 7−3 = 4 → 删步 1–4 的 4 条
  const r = gov.pruneStepHistory(counts, { keepSteps: 3, digest: 'DIGEST', stepIdSets: stepIds });
  assert.equal(r.removed, 4, '按幸存条数删掉最旧 4 步的 4 条原文');
  const t = texts();
  for (const old of ['s1', 's2', 's3', 's4']) assert.ok(!t.includes(old), `${old} 已删除`);
  for (const kept of ['s5', 's6', 's7']) assert.ok(t.includes(kept), `保留段 ${kept} 不得被误删`);
  assert.ok(t.some((x) => x.includes('DIGEST')), 'digest 已注入');
});

// —— 折叠摘要的写法 ——
// 旧摘要把历史工具轮写成「[调用工具 tap {…}]」：模型会把这个渲染格式当调用语法照抄进正文
//（实测一次运行 3 次，全发生在折叠后的步骤开头），本步零工具执行，白付一轮纠偏往返。

test('governor.foldToolHistory：折叠掉的工具轮不再留下可照抄的调用样式文本', () => {
  const sm = makeSession();
  sm.appendMessage(u('点重置'));
  sm.appendMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'tap', arguments: { target: '重置' } }], timestamp: Date.now(), provider: 'p', model: 'm', api: 'openai-completions', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, stopReason: 'toolUse' });
  sm.appendMessage(trN('c1', 'tap', '{"ok":true,"target":"重置"}'));
  const gov = createContextGovernor({ sessionManager: sm });
  gov.foldToolHistory();
  const texts = sm.buildSessionProjection().messages
    .map((m) => Array.isArray(m.content) ? m.content.map((b) => b.text ?? '').join('') : String(m.content ?? ''));
  assert.ok(!texts.some((t) => t.includes('[调用工具')), '不得出现方括号调用写法');
  assert.ok(!texts.some((t) => t.includes('此前已执行的工具调用')), '不再把 toolCall 转写成「此前已执行…」文本（模型会照抄）');
  assert.ok(!texts.some((t) => /tap\s*[（({]/.test(t)), '投影里不得留下「工具名+参数括号/花括号」的可照抄样式');
  assert.ok(texts.some((t) => t.includes('{"ok":true')), '工具结果摘要保留原文开头');
});
