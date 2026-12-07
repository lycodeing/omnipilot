// 断言判词解析（src/tools/ai.js parseVerdict）：run 的 assert 步骤 → 退出码 1 的依据

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict } from '../src/tools/ai.js';

test('JSON 判词优先', () => {
  assert.deepEqual(parseVerdict('{"passed": true, "reason": "列表按时间倒序"}'),
    { passed: true, reason: '列表按时间倒序' });
  assert.equal(parseVerdict('{"passed": false, "reason": "白屏"}').passed, false);
  assert.equal(parseVerdict('true').passed, true);
});

test('中文关键词判词：不通过优先于通过字样', () => {
  assert.equal(parseVerdict('断言不通过，页面白屏').passed, false);
  assert.equal(parseVerdict('未通过：列表为空').passed, false);
  assert.equal(parseVerdict('列表按时间倒序展示，验证通过').passed, true);
  assert.equal(parseVerdict('页面显示正常，断言成立').passed, true);
});

test('英文与兜底', () => {
  assert.equal(parseVerdict('Assertion failed: element not found').passed, false);
  assert.equal(parseVerdict('assertion passed').passed, true);
  assert.equal(parseVerdict('模型输出无法判断成败的一长段话').passed, false, '无法判定时保守判失败');
  assert.equal(parseVerdict('').passed, false);
  assert.equal(parseVerdict(null).passed, false);
});

// S2 回归：fail 词表必须覆盖「不正确/不正常」等否定形态——
// 此前 fail 正则缺这些词，pass 正则的「正确/正常」子串命中 → 否定判词被误判通过（假通过 P0）。
test('S2 表驱动：否定判词一律判失败（含「正确/正常」子串的否定形态）', () => {
  const cases = [
    // [判词, 期望 passed]
    ['密码输入不正确', false],
    ['页面显示不正常', false],
    ['校验结果不正确，余额不符', false],
    ['结果不成立', false],
    ['校验失败', false],
    ['断言不通过，页面白屏', false],
    ['未通过：列表为空', false],
    ['弹窗未出现', false],
    ['目标元素未找到', false],
    ['数据不符合预期', false],
    ['验证不通过', false],
    ['测试未通过', false],
    ['页面正常，没有崩溃', true],
    ['列表按时间倒序展示，验证通过', true],
    ['页面显示正常，断言成立', true],
    ['密码输入正确', true],
    ['页面显示正常', true],
    ['结果成立', true],
    ['assertion passed', true],
    ['Assertion failed: element not found', false],
    // 混合判词：fail 优先（二者同时命中保守判失败）
    ['页面正常但校验不通过', false],
    ['显示正确，然而结果不成立', false],
  ];
  for (const [text, expected] of cases) {
    assert.equal(parseVerdict(text).passed, expected, `判词「${text}」应判 passed=${expected}`);
  }
});

test('S2 JSON {passed} 优先路径不受关键词修复影响', () => {
  // JSON 明确 passed=true 时即使 reason 含否定词也尊重 JSON（权威路径不变）
  assert.deepEqual(parseVerdict('{"passed": true, "reason": "无不正确项"}'),
    { passed: true, reason: '无不正确项' });
  assert.equal(parseVerdict('{"passed": false, "reason": "页面正常"}').passed, false);
  assert.equal(parseVerdict('false').passed, false);
});
