// Web 路径安全共享件单测（path-guard）：上传 allowRoots 与 download/storage_state
// 的 run 目录约束共用同一套「路径包含判定」，防止两处各写一份 relative/startsWith 漂移。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isInsideRoot, isInsideAnyRoot, isAbsoluteAnywhere, resolvePathInside, WIN_ABSOLUTE_RE } from '../src/device/web/path-guard.js';

test('path-guard：isInsideRoot 严格包含（根目录本身不算）', () => {
  assert.equal(isInsideRoot('/a/b/c.txt', '/a/b'), true);
  assert.equal(isInsideRoot('/a/b', '/a/b'), false, '根目录本身不算文件');
  assert.equal(isInsideRoot('/a/bc', '/a/b'), false, '前缀相同但不是子路径');
  assert.equal(isInsideRoot('/a/b/../c', '/a/b'), false, '.. 逃逸不算');
  assert.equal(isInsideRoot('/x/y', '/a/b'), false);
});

test('path-guard：isInsideAnyRoot 任一根命中即可', () => {
  assert.equal(isInsideAnyRoot('/a/b/c', ['/x', '/a/b']), true);
  assert.equal(isInsideAnyRoot('/a/b/c', ['/x', '/y']), false);
});

test('path-guard：isAbsoluteAnywhere 跨平台判绝对（Windows 盘符/UNC 也认）', () => {
  assert.equal(isAbsoluteAnywhere('/tmp/a'), true);
  assert.equal(isAbsoluteAnywhere('C:\\Windows\\system.ini'), true);
  assert.equal(isAbsoluteAnywhere('C:/Windows/system.ini'), true);
  assert.equal(isAbsoluteAnywhere('\\\\server\\share\\a'), true);
  assert.equal(isAbsoluteAnywhere('tmp/a.txt'), false);
  assert.equal(WIN_ABSOLUTE_RE.test('C:\\Windows'), true);
});

test('path-guard：resolvePathInside 相对路径落在 baseDir 内', () => {
  const base = '/tmp/base';
  assert.deepEqual(resolvePathInside('a.txt', base), { path: '/tmp/base/a.txt' });
  assert.deepEqual(resolvePathInside('sub/a.txt', base), { path: '/tmp/base/sub/a.txt' });
  assert.equal(resolvePathInside('', base), null, '空路径返回 null');
  assert.equal(resolvePathInside(null, base), null);
});

test('path-guard：resolvePathInside 绝对路径须在 baseDir 内，越界拒绝', () => {
  const base = '/tmp/base';
  assert.deepEqual(resolvePathInside('/tmp/base/a.txt', base), { path: '/tmp/base/a.txt' });
  const escaped = resolvePathInside('/tmp/other/a.txt', base);
  assert.match(escaped.error, /路径越界/);
  const dotdot = resolvePathInside('../other/a.txt', base);
  assert.match(dotdot.error, /路径越界/);
  const win = resolvePathInside('C:\\Windows\\system.ini', base);
  assert.match(win.error, /路径越界/);
});
