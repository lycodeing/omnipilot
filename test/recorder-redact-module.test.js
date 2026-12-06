// 回归：src/recorder/index.js ⇄ report/recorder.js 双向动态 import（评审循环 import 硬伤）。
// 修复方向：buildRedactor/redactDeep 抽到公共模块 src/recorder/redact.js，
// src/recorder/index.js 从公共模块引入并 re-export（report 侧旧路径继续可用），
// report/recorder.js（I 批）后续改为直接 import 公共模块即可彻底解环。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('循环 import 解环：redact 工具位于公共模块 src/recorder/redact.js', async () => {
  const mod = await import('../src/recorder/redact.js');
  assert.equal(typeof mod.buildRedactor, 'function', '公共模块导出 buildRedactor');
  assert.equal(typeof mod.redactDeep, 'function', '公共模块导出 redactDeep');
  // 行为与原实现一致：登记值全文替换、无 secret 短路返回 null
  const redact = mod.buildRedactor([{ provider: 'vault', key: 'pwd', value: 's3cret' }]);
  assert.equal(redact('密码是 s3cret'), '密码是 [REDACTED:vault:pwd]');
  assert.equal(mod.buildRedactor([]), null);
  const doc = { a: ['x s3cret y'], b: { c: 's3cret' } };
  mod.redactDeep(doc, redact);
  assert.equal(doc.a[0], 'x [REDACTED:vault:pwd] y');
  assert.equal(doc.b.c, '[REDACTED:vault:pwd]');
});

test('循环 import 解环：src/recorder/index.js 不再内联定义 redact，改为引用公共模块', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/recorder/index.js'), 'utf8');
  assert.ok(!/export function buildRedactor/.test(src), 'index.js 不得再内联定义 buildRedactor');
  assert.ok(!/export function redactDeep/.test(src), 'index.js 不得再内联定义 redactDeep');
  assert.ok(/from '\.\/redact\.js'/.test(src), 'index.js 须从公共模块 ./redact.js 引入');
  // 兼容 re-export：report/recorder.js（I 批未改前）仍从旧路径拿同一份实现
  assert.ok(/export \{[^}]*buildRedactor[^}]*\} from '\.\/redact\.js'/.test(src), 'index.js 须 re-export 保持旧路径兼容');
});

test('循环 import 解环：旧路径 re-export 与公共模块是同一函数（行为一致）', async () => {
  const legacy = await import('../src/recorder/index.js');
  const shared = await import('../src/recorder/redact.js');
  assert.equal(legacy.buildRedactor, shared.buildRedactor, 'buildRedactor 同一绑定');
  assert.equal(legacy.redactDeep, shared.redactDeep, 'redactDeep 同一绑定');
});