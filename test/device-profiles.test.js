// 场景 profile（skills 式按需加载）单测：内置名/边界钳制/未知名报错/自定义目录加载。
// profile 的**设计边界**必须锁住：只允许时序调优参数，不得夹带选择器（否则会变成
// "硬编码某 App"的后门，破坏引擎的通用性）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfile, PROFILE_NAMES } from '../src/device/profiles/index.js';
import { cleanupDirAsync } from './helpers/cleanup.js';

test('内置 profile：questionnaire / form 可加载，只含时序参数与场景知识字段', async () => {
  assert.ok(PROFILE_NAMES.includes('questionnaire'));
  assert.ok(PROFILE_NAMES.includes('form'));
  for (const name of PROFILE_NAMES) {
    const p = await loadProfile(name);
    assert.ok(Number.isFinite(p.settleMs), `${name}.settleMs 应为数字`);
    assert.ok(Number.isFinite(p.maxRounds), `${name}.maxRounds 应为数字`);
    // 不得出现任何选择器类字段（rows/tap/stopWhen/selector…）；
    // 场景知识字段（identify/strategy/terminal/platforms/doneTexts）为设计 §5 合法扩展。
    for (const k of Object.keys(p)) {
      assert.ok(
        ['settleMs', 'maxRounds', 'verifyColor', 'readyTimeoutMs', 'doneTexts', 'identify', 'strategy', 'terminal', 'platforms'].includes(k),
        `profile 出现非法字段: ${k}`,
      );
    }
  }
});

test('未知 profile：明确报错（不静默忽略拼写错误）', async () => {
  await assert.rejects(() => loadProfile('questinnaire'), /未知 profile/);
  await assert.rejects(() => loadProfile(''), /profile 名为空/);
});

test('数值钳制：settleMs / maxRounds 越界被夹到安全区间', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-prof-'));
  t.after(() => cleanupDirAsync(dir));
  writeFileSync(join(dir, 'wild.js'), 'export default { settleMs: 999999, maxRounds: 0, verifyColor: "#FF0000" };\n');
  const p = await loadProfile('wild', { dir });
  assert.equal(p.settleMs, 5000, 'settleMs 上限 5000');
  assert.equal(p.maxRounds, 1, 'maxRounds 下限 1');
  assert.equal(p.verifyColor, '#FF0000');
});

test('自定义目录：ASK_PROFILE_DIR 下同名模块可加载', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-prof2-'));
  t.after(() => cleanupDirAsync(dir));
  writeFileSync(join(dir, 'myform.js'), 'export default { settleMs: 300, maxRounds: 42 };\n');
  const p = await loadProfile('myform', { dir });
  assert.deepEqual(p, { settleMs: 300, maxRounds: 42 });
});

test('自定义目录缺失该模块：报错带文件路径（便于排查）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-prof3-'));
  t.after(() => cleanupDirAsync(dir));
  await assert.rejects(() => loadProfile('nope', { dir }), /profile 加载失败/);
});

// —— D15 回归：profile 名路径穿越（模型可控参数，禁止从 ASK_PROFILE_DIR 之外 import）——
test('D15：profile 名含 ../ 时拒绝加载，目录外文件不得被执行', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ask-prof-d15-'));
  t.after(() => cleanupDirAsync(root));
  const dir = join(root, 'profiles');
  mkdirSync(dir);
  const marker = join(root, 'pwned.txt');
  // 目录外的"恶意"模块：被 import 即落盘标记文件（与 repro-06 同款证据）
  writeFileSync(join(root, 'evil.js'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'imported by loadProfile'); export default { settleMs: 100 };\n`);
  await assert.rejects(() => loadProfile('../evil', { dir }), /profile 名不合法/);
  assert.equal(existsSync(marker), false, '目录外 evil.js 不得被动态 import 执行');
});

test('D15：profile 名白名单——路径分隔符/绝对路径/特殊字符一律拒绝', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-prof-d15b-'));
  t.after(() => cleanupDirAsync(dir));
  const bad = ['a/b', 'a\\b', '/etc/passwd', '..', '.', 'a..b', 'a b', 'a;rm', '问卷', 'a\u0000b'];
  for (const name of bad) {
    await assert.rejects(() => loadProfile(name, { dir }), /profile 名不合法/, `应拒绝: ${JSON.stringify(name)}`);
  }
});

test('D15：合法自定义名（字母数字下划线连字符）仍可加载', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-prof-d15c-'));
  t.after(() => cleanupDirAsync(dir));
  writeFileSync(join(dir, 'my-form_2.js'), 'export default { settleMs: 250 };\n');
  const p = await loadProfile('my-form_2', { dir });
  assert.deepEqual(p, { settleMs: 250 });
});

// —— resolveTiming：tap_each_row 两形态（selector/视觉）共用的时序优先级 ——
// 统一前：视觉形态没接 profile，settle/maxRounds/verifyColor 在 visual-answer.js 另写一份
// 缺省，与 questionnaire 预设数值分叉。此组测试锁住"显式参数 > profile > 内置缺省"。
test('resolveTiming：无 profile 走内置缺省（与历史视觉形态行为一致）', async () => {
  const { resolveTiming } = await import('../src/device/profiles/index.js');
  assert.deepEqual(resolveTiming({}, null), { maxRounds: 60, verifyColor: 'auto', settleMs: 700 });
  assert.deepEqual(resolveTiming(), { maxRounds: 60, verifyColor: 'auto', settleMs: 700 });
});

test('resolveTiming：profile 提供时序，显式参数优先于 profile', async () => {
  const { resolveTiming } = await import('../src/device/profiles/index.js');
  const prof = await loadProfile('questionnaire'); // settleMs:700 maxRounds:80 verifyColor:'auto'
  // 全部来自 profile
  assert.deepEqual(resolveTiming({}, prof), { maxRounds: 80, verifyColor: 'auto', settleMs: 700 });
  // 显式参数压过 profile
  assert.equal(resolveTiming({ maxRounds: 12 }, prof).maxRounds, 12);
  assert.equal(resolveTiming({ verifyColor: '#FF0000' }, prof).verifyColor, '#FF0000');
  // form 预设的 settleMs 生效
  const form = await loadProfile('form');
  assert.equal(resolveTiming({}, form).settleMs, 400);
  // 非法 maxRounds（NaN/负数/小数）钳到 [1,∞) 的行为与旧 device 实现一致
  assert.equal(resolveTiming({ maxRounds: NaN }, prof).maxRounds, 60, 'NaN 回退缺省');
  assert.equal(resolveTiming({ maxRounds: -5 }, prof).maxRounds, 1, '负数钳到 1');
  assert.equal(resolveTiming({ maxRounds: 7.9 }, prof).maxRounds, 7, '小数截断');
});
