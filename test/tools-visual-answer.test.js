// parseVisualReply 特征测试（表驱动）：锁定 VLM 回复解析的现有行为——
// done/scroll/answer/invalid 四态、代码围栏与前后杂文容忍、平衡截断扫描兜底。
// 纯函数零依赖，重构（平衡截断扫描独立成函数）前后本文件必须全绿且不改断言。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVisualReply } from '../src/tools/visual-answer.js';

const INVALID = { kind: 'invalid', row: '', option: '', bbox: null };
const answer = (row, option, bbox) => ({ kind: 'answer', row, option, bbox });
const scroll = (row = '') => ({ kind: 'scroll', row, option: '', bbox: null });
const DONE = { kind: 'done', row: '', option: '', bbox: null };

// [说明, 输入, 期望输出]
const CASES = [
  // —— 空与非法输入 → invalid ——
  ['null', null, INVALID],
  ['undefined', undefined, INVALID],
  ['空串', '', INVALID],
  ['纯空白', '   \n\t ', INVALID],
  ['非 JSON 杂文', '我无法确定答案', INVALID],
  ['无花括号', 'done: true', INVALID],
  ['JSON 数组顶层：typeof object 且无 bbox → scroll（现状锁定）', '[1,2,3]', scroll()],
  ['JSON 字符串顶层', '"ok"', INVALID],
  ['JSON 数字顶层', '42', INVALID],
  ['JSON null 顶层', 'null', INVALID],
  ['JSON 布尔顶层', 'true', INVALID],
  ['未闭合对象', '{"done":true', INVALID],
  ['非法 JSON 且无平衡对象', '{oops}', INVALID],
  ['非字符串入参按 String 化', 42, INVALID],

  // —— done：严格 === true，且先于 bbox/scroll 判定 ——
  ['done:true', '{"done":true}', DONE],
  ['done:true 带其余字段仍 done', '{"done":true,"row":"r","option":"o","bbox":[1,2,3,4]}', DONE],
  ['done:"true" 字符串不算 done → 无 bbox → scroll', '{"done":"true"}', scroll()],
  ['done:1 不算 done → scroll', '{"done":1}', scroll()],
  ['done:false + 合法 bbox → answer', '{"done":false,"row":"r","option":"o","bbox":[0,0,10,10]}', answer('r', 'o', [0, 0, 10, 10])],

  // —— scroll：显式 scroll:true 或 bbox 缺失/非法 ——
  ['scroll:true', '{"scroll":true}', scroll()],
  ['scroll:true 保留 row', '{"scroll":true,"row":"第2题"}', scroll('第2题')],
  ['scroll:true 优先于合法 bbox', '{"scroll":true,"row":"r","bbox":[1,2,3,4]}', scroll('r')],
  ['scroll:"true" 字符串不算 scroll，但无 bbox 仍 scroll', '{"scroll":"true"}', scroll()],
  ['空对象 → 无 bbox → scroll', '{}', scroll()],
  ['bbox:null → scroll 且保留 row', '{"row":"题干","bbox":null}', scroll('题干')],
  ['bbox 非数组 → scroll', '{"bbox":"1,2,3,4"}', scroll()],
  ['bbox 含非数字 → scroll', '{"bbox":[1,2,"3",4]}', scroll()],
  ['bbox 含 NaN → scroll', '{"bbox":[0,0,null,10]}', scroll()],
  ['row 数字化为字符串', '{"row":7,"bbox":[1,2,3,4],"option":9}', answer('7', '9', [1, 2, 3, 4])],
  ['row/option 缺省为空串', '{"bbox":[1,2,3,4]}', answer('', '', [1, 2, 3, 4])],

  // —— answer：bbox 必须是全有限数字数组 ——
  ['标准 answer', '{"done":false,"scroll":false,"row":"你的性别","option":"男","bbox":[100,200,300,260]}', answer('你的性别', '男', [100, 200, 300, 260])],
  ['bbox 空数组视为有 bbox（every 空真）', '{"row":"r","option":"o","bbox":[]}', answer('r', 'o', [])],
  ['bbox 负数与小数合法', '{"bbox":[-1.5,0.25,3,4]}', answer('', '', [-1.5, 0.25, 3, 4])],
  ['bbox 含 Infinity → scroll', '{"bbox":[0,0,1e999,10]}', scroll()],

  // —— 围栏与前后杂文容忍 ——
  ['json 代码围栏', '```json\n{"done":true}\n```', DONE],
  ['裸代码围栏', '```\n{"done":true}\n```', DONE],
  ['围栏大写 JSON', '```JSON\n{"done":true}\n```', DONE],
  ['围栏前后带杂文', '好的，结果如下：\n```json\n{"done":true}\n```\n以上。', DONE],
  ['JSON 前带解释性杂文', '我认为全部已答 {"done":true}', DONE],
  ['JSON 后带解释性杂文', '{"done":true} 因为提交按钮可见', DONE],
  ['前后都有杂文', '分析：{"done":true} 完毕', DONE],
  ['杂文含空对象 {}：首末切片非法 → 平衡扫描取第一个可解析对象（{} → scroll，现状锁定）', '例如 {} 这样，实际 {"done":true}', scroll()],
  ['杂文含非 JSON 花括号片段：平衡扫描跳过非法起点', '例如 {oops} 这样，实际 {"done":true}', DONE],
  ['首对象非法 JSON，次对象合法', '{"done":oops} 然后 {"done":true}', DONE],
  ['嵌套对象平衡截断', '前缀 {"row":"r","option":"o","bbox":[1,2,3,4],"meta":{"x":1}} 后缀', answer('r', 'o', [1, 2, 3, 4])],
  ['字符串值内含花括号不干扰配对', '{"row":"选{项}","option":"o{\\"}","bbox":[1,2,3,4]}', answer('选{项}', 'o{"}', [1, 2, 3, 4])],
  ['字符串值内含转义引号', '{"row":"a\\\\\\"b","option":"o","bbox":[1,2,3,4]}', answer('a\\"b', 'o', [1, 2, 3, 4])],
  ['多个对象取第一个可解析的', '{"scroll":true} 之后 {"done":true}', scroll()],
  ['首个 { 到末个 } 切片恰为合法 JSON（主路径直接成功）', '杂文 {"done":true} 杂文', DONE],
];

test('parseVisualReply 表驱动特征：四态归一与容错提取', () => {
  for (const [name, raw, expected] of CASES) {
    assert.deepEqual(parseVisualReply(raw), expected, `用例「${name}」失败，输入: ${JSON.stringify(raw)}`);
  }
});

test('parseVisualReply 返回的 bbox 与源数组同引用（现状锁定）', () => {
  const reply = parseVisualReply('{"row":"r","option":"o","bbox":[1,2,3,4]}');
  assert.deepEqual(reply.bbox, [1, 2, 3, 4]);
});

test('parseVisualReply 每次调用返回独立对象（invalid 不复用同一引用）', () => {
  const a = parseVisualReply('bad');
  const b = parseVisualReply('worse');
  assert.deepEqual(a, INVALID);
  assert.deepEqual(b, INVALID);
  a.row = 'mutated';
  assert.equal(b.row, '');
});
// —— 模块5：profile.strategy 注入视觉定位 prompt（有则附加，无则逐字节不变）——
// runVisualAnswer 的 deps.scenarioStrategy 与坐标策略 strategy 是两回事：
// 前者是场景共性策略提示（字符串数组），后者是 coord registry 策略对象。

import { runVisualAnswer } from '../src/tools/visual-answer.js';
import { encodePng } from '../src/image/png.js';
import { resolveStrategyForModel } from '../src/device/coord/registry.js';

function vaPng(w = 64, h = 128) {
  const pixels = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) { pixels[i * 3] = 200; pixels[i * 3 + 1] = 200; pixels[i * 3 + 2] = 200; }
  return encodePng(w, h, pixels, 2);
}

function vaDevice() {
  return {
    screencap: async () => ({ buffer: vaPng(), size: { w: 64, h: 128 } }),
    screenSize: async () => ({ w: 64, h: 128 }),
    tap: async () => ({ ok: true, latencyMs: 1, error: null }),
    scroll: async () => ({ scrolls: 1, changed: true }),
  };
}

test('scenarioStrategy 有值：prompt 末尾附加「场景策略」段（逐条 - 前缀）', async () => {
  const prompts = [];
  const chat = async (p) => { prompts.push(p); return '{"done":true}'; };
  const r = await runVisualAnswer({
    device: vaDevice(), chat,
    strategy: resolveStrategyForModel('', 'qwen2.5-vl-72b-instruct'),
    maxRounds: 2, verify: false, settleMs: 1,
    scenarioStrategy: ['下拉先展开再选', '翻页前确认必填已答完'],
  });
  assert.equal(r.done, true);
  assert.match(prompts[0], /场景策略（必须遵守）：\n- 下拉先展开再选\n- 翻页前确认必填已答完/);
});

test('scenarioStrategy 缺省/空数组：prompt 与旧版逐字节一致（行为不变）', async () => {
  const prompts = [];
  const chat = async (p) => { prompts.push(p); return '{"done":true}'; };
  const base = { device: vaDevice(), chat, strategy: resolveStrategyForModel('', 'qwen2.5-vl-72b-instruct'), maxRounds: 2, verify: false, settleMs: 1 };
  await runVisualAnswer({ ...base });
  await runVisualAnswer({ ...base, scenarioStrategy: [] });
  await runVisualAnswer({ ...base, scenarioStrategy: null });
  assert.equal(prompts.length, 3);
  assert.ok(!prompts[0].includes('场景策略'), '缺省不得出现策略段');
  assert.equal(prompts[0], prompts[1], '空数组与缺省逐字节一致');
  assert.equal(prompts[0], prompts[2], 'null 与缺省逐字节一致');
  // 旧版 prompt 锚点（首行与末行原话仍在，未被改写）
  assert.match(prompts[0], /^你是问卷自动作答引擎的视觉定位器。/);
  assert.match(prompts[0], /只输出 JSON，不要解释。$/);
});
