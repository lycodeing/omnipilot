// stableJson 语义测试：键序稳定 + undefined/函数/symbol 按 JSON.stringify 口径处理，
// 且任何输入都必须产出合法 JSON（不能出现 `[1,,2]` 或 `{"a":undefined}`）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stableJson } from '../src/store/stable-json.js';

test('stableJson：对象键按 code unit 排序，嵌套与数组保序', () => {
  assert.equal(stableJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(stableJson([{ z: 1, a: 2 }, { y: 1 }]), '[{"a":2,"z":1},{"y":1}]');
  assert.equal(stableJson({ b: 1, a: 2 }), stableJson({ a: 2, b: 1 }), '同内容同哈希');
});

test('stableJson：对象内省略 undefined/函数/symbol，数组内转 null，结果始终合法 JSON', () => {
  const value = { a: 1, b: undefined, c: () => {}, d: Symbol('x'), e: { keep: 1, drop: undefined } };
  const json = stableJson(value);
  assert.equal(json, '{"a":1,"e":{"keep":1}}');
  assert.deepEqual(JSON.parse(json), JSON.parse(JSON.stringify(value)), '与 JSON.stringify 结果语义一致');

  const arr = stableJson([1, undefined, 2, () => {}, Symbol('y')]);
  assert.equal(arr, '[1,null,2,null,null]');
  assert.deepEqual(JSON.parse(arr), JSON.parse(JSON.stringify([1, undefined, 2, () => {}, Symbol('y')])));
});

test('stableJson：顶层 undefined/函数/symbol 与 JSON.stringify 一致返回 undefined', () => {
  assert.equal(stableJson(undefined), undefined);
  assert.equal(stableJson(() => {}), undefined);
  assert.equal(stableJson(Symbol('x')), undefined);
});

test('stableJson：toJSON（如 Date）按 JSON.stringify 口径展开', () => {
  const date = new Date('2026-12-21T00:00:00.000Z');
  assert.equal(stableJson({ d: date }), JSON.stringify({ d: date }));
  assert.equal(stableJson([date]), JSON.stringify([date]));
});

test('stableJson：null/布尔/数字/字符串与 JSON.stringify 一致', () => {
  assert.equal(stableJson(null), 'null');
  assert.equal(stableJson(true), 'true');
  assert.equal(stableJson('中文'), JSON.stringify('中文'));
  assert.equal(stableJson(Number.NaN), 'null');
});
