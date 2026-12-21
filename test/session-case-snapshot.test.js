// 用例快照指纹测试：指纹稳定性（注释/空行/键序无关、内容变则 sha 变）、
// 深拷贝隔离、非法输入兜底。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildCaseSnapshot, caseSha } from '../src/session/case-snapshot.js';
import { stableJson } from '../src/store/stable-json.js';
import { parseCaseText, caseFromText } from '../src/session/case.js';

const YAML = [
  'name: 热榜速览',
  'steps:',
  '  - ai: 启动稀土掘金App',
  '  - aiTap: 热榜',
  '  - aiScroll: down',
  '    distancePct: 80',
].join('\n');

test('指纹稳定：注释/空行/缩进差异不影响 sha', () => {
  const a = parseCaseText(YAML, { source: 'cases/a.yaml' });
  const b = parseCaseText([
    '# 顶部注释',
    'name: 热榜速览',
    '',
    'steps:',
    '',
    '  - ai: 启动稀土掘金App   # 行尾注释',
    '  - aiTap: 热榜',
    '  - aiScroll: down',
    '    distancePct: 80',
  ].join('\n'), { source: 'cases/b.yaml' });
  assert.equal(caseSha(a.steps), caseSha(b.steps));
});

test('指纹敏感：步骤文本/参数/顺序变化则 sha 变', () => {
  const base = caseSha(parseCaseText(YAML).steps);
  // 注意：YAML 里「热榜」在 name 行与步骤行各出现一次，String.replace 只替第一处（name 行），
  // 而 name 不参与指纹——所以必须精确替换步骤那一行，否则断言的是「改名不改 sha」。
  const changedText = caseSha(parseCaseText(YAML.replace('- aiTap: 热榜', '- aiTap: 沸榜')).steps);
  const changedParam = caseSha(parseCaseText(YAML.replace('distancePct: 80', 'distancePct: 50')).steps);
  const reordered = caseSha(parseCaseText([
    'name: 热榜速览',
    'steps:',
    '  - aiTap: 热榜',
    '  - ai: 启动稀土掘金App',
    '  - aiScroll: down',
    '    distancePct: 80',
  ].join('\n')).steps);
  assert.notEqual(base, changedText);
  assert.notEqual(base, changedParam);
  assert.notEqual(base, reordered);
});

test('指纹与键插入顺序无关（stableJson 保证）', () => {
  assert.equal(caseSha([{ type: 'aiTap', text: 'x' }]), caseSha([{ text: 'x', type: 'aiTap' }]));
});

test('指纹算法：stableJson + sha256 前 10 位', () => {
  const steps = [{ type: 'aiTap', text: 'x' }];
  const expected = createHash('sha256').update(stableJson(steps)).digest('hex').slice(0, 10);
  assert.equal(caseSha(steps), expected);
});

test('用例改名不改变 sha（name/source 不参与指纹）', () => {
  const a = buildCaseSnapshot(parseCaseText(YAML, { source: 'cases/a.yaml' }));
  const b = buildCaseSnapshot(parseCaseText(YAML.replace('热榜速览', '改名后的用例'), { source: 'cases/b.yaml' }));
  assert.equal(a.sha, b.sha);
  assert.equal(a.source, 'cases/a.yaml');
  assert.equal(b.source, 'cases/b.yaml');
});

test('snapshot 形状：source/sha/stepCount/steps 齐备', () => {
  const snap = buildCaseSnapshot(parseCaseText(YAML, { source: 'cases/s1.yaml' }));
  assert.equal(snap.source, 'cases/s1.yaml');
  assert.match(snap.sha, /^[0-9a-f]{10}$/);
  assert.equal(snap.stepCount, 3);
  assert.equal(snap.steps.length, 3);
  assert.deepEqual(snap.steps[1], { type: 'aiTap', text: '热榜' });
});

test('深拷贝隔离：改快照不改原 caseObj，反之亦然', () => {
  const caseObj = parseCaseText(YAML);
  const snap = buildCaseSnapshot(caseObj);
  snap.steps[1].text = 'MUTATED';
  assert.equal(caseObj.steps[1].text, '热榜');
  caseObj.steps[0].text = 'LATE_MUTATION';
  assert.equal(snap.steps[0].text, '启动稀土掘金App');
});

test('do/纯文本形态同样产出快照（无文件原文也统一口径）', () => {
  const snap = buildCaseSnapshot(caseFromText('打开掘金看看热榜前3名'));
  assert.equal(snap.source, 'inline');
  assert.match(snap.sha, /^[0-9a-f]{10}$/);
  assert.equal(snap.stepCount, 1);
  assert.equal(snap.steps[0].type, 'ai');
});

test('非法输入兜底：非对象返回 null，非数组 steps 返回空串 sha', () => {
  assert.equal(buildCaseSnapshot(null), null);
  assert.equal(buildCaseSnapshot(undefined), null);
  assert.equal(buildCaseSnapshot('text'), null);
  assert.equal(caseSha(null), '');
  assert.equal(caseSha(undefined), '');
  // steps 缺省按空数组处理，不抛错
  const snap = buildCaseSnapshot({ source: 'x' });
  assert.equal(snap.stepCount, 0);
  assert.deepEqual(snap.steps, []);
  assert.equal(snap.sha, caseSha([]));
});
