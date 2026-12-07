// 场景知识包扩展单测（设计 §5/§8-4）：新字段加载/钳制/形状拒绝、
// $ASK_PROFILE_DIR 自定义含新字段、matchScenario 命中与未命中。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfile } from '../src/device/profiles/index.js';
import { matchScenario, resetScenarioRegistry } from '../src/device/profiles/scenarios.js';

// —— 内置预设新字段加载 ——

test('questionnaire：identify/strategy/terminal/platforms/doneTexts 按设计 §5 加载', async () => {
  const p = await loadProfile('questionnaire');
  assert.deepEqual(p.identify, ['问卷', '调查', '表单', 'survey', 'questionnaire']);
  assert.equal(p.strategy.length, 4);
  assert.match(p.strategy[0], /先点开触发/);
  assert.match(p.strategy[1], /勿空点翻页/);
  assert.match(p.strategy[3], /已勾选.*勿再点/);
  // 终态只放完成页共性文案：中间页（提交成功后还有追评段）与 App 专有奖励文案不得入列
  assert.deepEqual(p.terminal, { text: ['全部完成', '问卷已完成', '感谢参与'] });
  assert.deepEqual(p.platforms, ['web', 'android']);
  assert.deepEqual(p.doneTexts, ['提交', '下一部分', '完成']);
  // 既有时序字段不受影响（向后兼容）
  assert.equal(p.settleMs, 700);
  assert.equal(p.maxRounds, 80);
  assert.equal(p.readyTimeoutMs, 45_000);
});

test('form：新字段齐备且时序保持既有值', async () => {
  const p = await loadProfile('form');
  assert.ok(Array.isArray(p.identify) && p.identify.length > 0);
  assert.ok(Array.isArray(p.strategy) && p.strategy.length > 0);
  assert.ok(Array.isArray(p.terminal.text) && p.terminal.text.length > 0);
  assert.deepEqual(p.platforms, ['web', 'android']);
  assert.equal(p.settleMs, 400);
  assert.equal(p.maxRounds, 60);
  assert.equal(p.readyTimeoutMs, 15_000);
});

// —— 字符串数组截断（identify/strategy/doneTexts/terminal.text 统一上限 8）——

test('字符串数组截断：超过 8 项被截到 8，空白项被剔除', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-trunc-'));
  const many = Array.from({ length: 12 }, (_, i) => `词${i}`);
  writeFileSync(join(dir, 'trunc.js'), `export default ${JSON.stringify({
    identify: [...many, '  ', ''],
    strategy: many,
    doneTexts: many,
    terminal: { text: many },
  })};\n`);
  const p = await loadProfile('trunc', { dir });
  assert.equal(p.identify.length, 8);
  assert.equal(p.strategy.length, 8);
  assert.equal(p.doneTexts.length, 8);
  assert.equal(p.terminal.text.length, 8);
  assert.deepEqual(p.identify, many.slice(0, 8));
});

test('非数组标量包一层：identify/doneTexts 传单字符串仍可用（与 doneTexts 既有行为一致）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-scalar-'));
  writeFileSync(join(dir, 'scalar.js'), `export default { identify: '签到', doneTexts: 'Submit', platforms: 'web' };\n`);
  const p = await loadProfile('scalar', { dir });
  assert.deepEqual(p.identify, ['签到']);
  assert.deepEqual(p.doneTexts, ['Submit']);
  assert.deepEqual(p.platforms, ['web']);
});

// —— 形状拒绝 ——

test('形状拒绝：identify/strategy 元素为对象时报错（新字段）；doneTexts 保持旧宽容口径', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-badshape-'));
  for (const field of ['identify', 'strategy']) {
    writeFileSync(join(dir, `bad_${field}.js`), `export default { ${field}: [{ selector: '#q1' }] };\n`);
    await assert.rejects(() => loadProfile(`bad_${field}`, { dir }), /必须是字符串/, `${field} 对象元素应拒绝`);
  }
  // doneTexts 是既有字段（HEAD 已存在）：设计 §5 只授权新字段形状校验，
  // 旧字段保持 String() 化宽容（评审发现：收紧会破坏旧自定义 profile，§9 边界）
  writeFileSync(join(dir, 'legacy_done.js'), `export default { doneTexts: ['Submit', { toString() { return 'Next'; } }] };\n`);
  const p = await loadProfile('legacy_done', { dir });
  assert.deepEqual(p.doneTexts, ['Submit', 'Next']);
});

test('形状拒绝：strategy 单条超长（>300 字）报错，防病态 prompt 注入', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-longstrat-'));
  writeFileSync(join(dir, 'longstrat.js'), `export default { strategy: [${JSON.stringify('长'.repeat(301))}] };\n`);
  await assert.rejects(() => loadProfile('longstrat', { dir }), /单条超过 300 字/);
});

test('形状拒绝：terminal 非对象或 terminal.text 元素非法时报错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-badterm-'));
  writeFileSync(join(dir, 'term_str.js'), `export default { terminal: '完成' };\n`);
  await assert.rejects(() => loadProfile('term_str', { dir }), /terminal 必须是对象/);
  writeFileSync(join(dir, 'term_arr.js'), `export default { terminal: ['完成'] };\n`);
  await assert.rejects(() => loadProfile('term_arr', { dir }), /terminal 必须是对象/);
  writeFileSync(join(dir, 'term_badtext.js'), `export default { terminal: { text: [{}] } };\n`);
  await assert.rejects(() => loadProfile('term_badtext', { dir }), /必须是字符串/);
});

test('形状拒绝：platforms 含枚举外的端（ios/desktop/乱写）报错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-badplat-'));
  for (const bad of ['ios', 'desktop', 'harmony', '']) {
    writeFileSync(join(dir, `plat.js`), `export default { platforms: [${JSON.stringify(bad)}] };\n`);
    await assert.rejects(() => loadProfile('plat', { dir }), /platforms 含不支持的端/, `应拒绝: ${JSON.stringify(bad)}`);
  }
});

test('platforms 归一：大小写不敏感 + 去重', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-platok-'));
  writeFileSync(join(dir, 'platok.js'), `export default { platforms: ['Web', 'ANDROID', 'web'] };\n`);
  const p = await loadProfile('platok', { dir });
  assert.deepEqual(p.platforms, ['web', 'android']);
});

// —— 自定义目录加载含新字段（$ASK_PROFILE_DIR 机制完全复用）——

test('自定义目录：含全套新字段的场景模块可加载，时序钳制仍生效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-custom-'));
  writeFileSync(join(dir, 'checkin.js'), `export default {
    settleMs: 999999, maxRounds: 30,
    identify: ['签到', '打卡', 'check-in'],
    strategy: ['先点签到按钮再确认弹窗'],
    terminal: { text: ['签到成功', '+10 金币'] },
    platforms: ['android'],
    doneTexts: ['已签到'],
  };\n`);
  const p = await loadProfile('checkin', { dir });
  assert.equal(p.settleMs, 5000, '既有时序钳制不被新字段破坏');
  assert.deepEqual(p.identify, ['签到', '打卡', 'check-in']);
  assert.deepEqual(p.terminal.text, ['签到成功', '+10 金币']);
  assert.deepEqual(p.platforms, ['android']);
});

test('自定义目录：只含旧时序字段的模块照常加载（向后兼容，无新字段键）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-legacy-'));
  writeFileSync(join(dir, 'legacy.js'), 'export default { settleMs: 300, maxRounds: 42 };\n');
  const p = await loadProfile('legacy', { dir });
  assert.deepEqual(p, { settleMs: 300, maxRounds: 42 });
});

// —— matchScenario：命中与未命中 ——

test('matchScenario：goal 关键词命中 questionnaire（中英文均可）', async () => {
  assert.equal(await matchScenario('完成这份产品体验问卷', ''), 'questionnaire');
  assert.equal(await matchScenario('fill out the survey', ''), 'questionnaire');
  assert.equal(await matchScenario('做一下调查问卷', ''), 'questionnaire');
});

test('matchScenario：goal 无关键词时靠首屏树文本命中', async () => {
  assert.equal(await matchScenario('继续', '页面标题：用户满意度调查 Q1/20'), 'questionnaire');
  assert.equal(await matchScenario('', 'Questionnaire - Page 1 of 5'), 'questionnaire');
});

test('matchScenario：goal 命中优先于 treeText 命中（用户意图压过页面噪声）', async () => {
  // goal 说注册（form），页面残留"问卷"字样 → 应选 form
  assert.equal(await matchScenario('填写注册信息', '上一步：问卷已完成'), 'form');
});

test('matchScenario：无任何命中返回 null；空输入返回 null', async () => {
  assert.equal(await matchScenario('打开设置页', '蓝牙 WLAN 显示'), null);
  assert.equal(await matchScenario('', ''), null);
  assert.equal(await matchScenario(null, undefined), null);
});

test('matchScenario：纯函数——不改动入参、重复调用结果稳定', async () => {
  const goal = '完成这份问卷';
  const tree = 'Q1 您的年龄段';
  const r1 = await matchScenario(goal, tree);
  const r2 = await matchScenario(goal, tree);
  assert.equal(r1, r2);
  assert.equal(goal, '完成这份问卷');
  assert.equal(tree, 'Q1 您的年龄段');
});

test('resetScenarioRegistry：清缓存后可重新构建注册表（供测试/热更用）', async () => {
  const before = await matchScenario('完成问卷', '');
  resetScenarioRegistry();
  const after = await matchScenario('完成问卷', '');
  assert.equal(before, after);
  assert.equal(after, 'questionnaire');
});
// —— 评审修复：自定义 $ASK_PROFILE_DIR 场景纳入自动识别（设计 §8-4 后半句）——

test('matchScenario：自定义目录场景可被自动识别（不只显式 scenario 名可用）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-autoid-'));
  writeFileSync(join(dir, 'checkin.js'), `export default { identify: ['签到', '打卡'], platforms: ['web'], terminal: { text: ['签到成功'] } };\n`);
  resetScenarioRegistry();
  assert.equal(await matchScenario('完成每日签到', '', { dir }), 'checkin');
  assert.equal(await matchScenario('', '打卡页面', { dir }), 'checkin');
  // 内置识别不受影响
  assert.equal(await matchScenario('完成问卷', '', { dir }), 'questionnaire');
  resetScenarioRegistry();
});

test('matchScenario：dir 变化即重建注册表（缓存不吞后续 env/dir 切换）', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'ask-scen-dirA-'));
  writeFileSync(join(dirA, 'scenea.js'), `export default { identify: ['甲场景'] };\n`);
  const dirB = mkdtempSync(join(tmpdir(), 'ask-scen-dirB-'));
  writeFileSync(join(dirB, 'sceneb.js'), `export default { identify: ['乙场景'] };\n`);
  resetScenarioRegistry();
  assert.equal(await matchScenario('去甲场景', '', { dir: dirA }), 'scenea');
  // 不 reset，直接换 dir：必须重建（旧实现缓存预热后忽略 dir 变化）
  assert.equal(await matchScenario('去乙场景', '', { dir: dirB }), 'sceneb');
  assert.equal(await matchScenario('去甲场景', '', { dir: dirB }), null, 'dirB 无 scenea');
  resetScenarioRegistry();
});

test('matchScenario：自定义目录坏模块跳过，不拖垮内置识别', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-scen-badmod-'));
  writeFileSync(join(dir, 'broken.js'), `export default { platforms: ['ios'] };\n`); // 形状校验抛错
  writeFileSync(join(dir, 'goodone.js'), `export default { identify: ['好场景'] };\n`);
  resetScenarioRegistry();
  assert.equal(await matchScenario('去好场景', '', { dir }), 'goodone');
  assert.equal(await matchScenario('完成问卷', '', { dir }), 'questionnaire');
  resetScenarioRegistry();
});
