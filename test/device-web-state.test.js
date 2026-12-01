// Web 状态层单测（无浏览器）：foreground 字段映射 / screenSize / processAlive / assertNoCrash /
// waitIdle / waitForElement / waitForAnyElement。注入假 page（evaluate 记录）+ 假 dumpTree，
// 与 device-state.test.js（android）对齐的覆盖密度。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  foreground,
  screenSize,
  processAlive,
  assertNoCrash,
  waitIdle,
  waitForElement,
  waitForAnyElement,
  DEFAULT_WAIT_IDLE_QUIET,
} from '../src/device/web/state.js';

/** 记录型假 page：evaluate 按源码路由，返回预设值；可切换 url/closed */
function makePage({ url = 'https://example.com/app', closed = false, evaluateValue = null, evaluateError = null } = {}) {
  const calls = [];
  const state = { url, closed };
  const page = {
    isClosed: () => state.closed,
    viewportSize: () => ({ width: 1280, height: 800 }),
    url: () => state.url,
    async evaluate(fn) {
      calls.push(String(fn));
      if (evaluateError) throw new Error(evaluateError);
      const src = String(fn);
      if (src.includes('location.origin')) {
        const u = new URL(state.url);
        return { origin: u.origin, pathname: u.pathname, href: u.href, title: '示例页' };
      }
      if (src.includes('navigator.userAgent')) return { userAgent: 'FakeChrome/158' };
      return evaluateValue ?? true;
    },
  };
  return { page, calls, state };
}

/** 假 dumpTree：按 hash 序列依次返回（模拟 dump 过程），可配置抛错 */
function makeDumpTree(hashes = ['h1'], throwOn = -1) {
  const calls = [];
  let i = 0;
  const dumpTree = async ({ fresh = false } = {}) => {
    calls.push({ fresh });
    if (throwOn >= 0 && i === throwOn) throw new Error('dump 失败');
    const hash = hashes[Math.min(i, hashes.length - 1)];
    i++;
    return { nodes: [], hash, dumpMs: 0 };
  };
  return { dumpTree, calls };
}

const SIZE = { w: 1280, h: 800 };

// —— foreground：字段语义映射 package→origin 等（契约形状不变）——

test('foreground：origin/pathname/href → package/activity/resumedActivity + title', async () => {
  const { page } = makePage({ url: 'https://example.com/articles/1' });
  const r = await foreground(page);
  assert.equal(r.package, 'https://example.com');
  assert.equal(r.activity, '/articles/1');
  assert.equal(r.resumedActivity, 'https://example.com/articles/1');
  assert.equal(r.title, '示例页');
});

test('foreground：about:blank / origin=null 时三字段置 null（与 Android 解析失败同形态）', async () => {
  const { page } = makePage({ url: 'about:blank' });
  const r = await foreground(page);
  // about:blank 的 location.origin 为 'null'
  assert.equal(r.package, null);
  assert.equal(r.activity, null);
  assert.equal(r.resumedActivity, null);
});

test('foreground：evaluate 抛错 → 全字段 null，不抛出', async () => {
  const { page } = makePage({ evaluateError: 'Target crashed' });
  const r = await foreground(page);
  assert.deepEqual(r, { package: null, activity: null, resumedActivity: null, title: null });
});

// —— screenSize：viewport 读取 ——

test('screenSize：读 page.viewportSize，缺省回退 session.viewport', async () => {
  const { page } = makePage();
  const r = await screenSize({ page, viewport: SIZE });
  assert.deepEqual(r, { w: 1280, h: 800 });
});

// —— processAlive：页面存活判定 ——

test('processAlive：页面未关且 evaluate 往返 → true', async () => {
  const { page } = makePage();
  assert.equal(await processAlive(page), true);
});

test('processAlive：页面已关 → false', async () => {
  const { page, state } = makePage();
  state.closed = true;
  assert.equal(await processAlive(page), false, 'isClosed 即判死');
});

test('processAlive：渲染器崩溃（evaluate 抛错）→ false', async () => {
  const { page } = makePage({ evaluateError: 'Target crashed' });
  assert.equal(await processAlive(page), false);
});

// —— assertNoCrash：页面存活 + origin 匹配 ——

test('assertNoCrash：存活且 origin 匹配 → ok:true', async () => {
  const { page } = makePage({ url: 'https://example.com/app' });
  const r = await assertNoCrash(page, 'https://example.com');
  assert.equal(r.ok, true);
  assert.equal(r.alive, true);
  assert.equal(r.foreground, 'https://example.com');
  assert.equal(r.error, null);
});

test('assertNoCrash：expected 为完整 URL 时取 origin 比对', async () => {
  const { page } = makePage({ url: 'https://example.com/app' });
  const r = await assertNoCrash(page, 'https://example.com/some/deep/path');
  assert.equal(r.ok, true, 'origin 相同即算未离开');
});

test('assertNoCrash：页面已关 → ok:false 附「页面不可用」', async () => {
  const { page, state } = makePage({ url: 'https://example.com/app' });
  state.closed = true;
  const r = await assertNoCrash(page, 'https://example.com');
  assert.equal(r.ok, false);
  assert.match(r.error, /页面不可用/);
});

test('assertNoCrash：前台离开 origin → ok:false 附「前台已离开」', async () => {
  const { page } = makePage({ url: 'https://other.com/' });
  const r = await assertNoCrash(page, 'https://example.com');
  assert.equal(r.ok, false);
  assert.match(r.error, /前台已离开/);
});

test('assertNoCrash：无 expected 时退化为「页面存活」（不拿 null 比对）', async () => {
  const { page } = makePage({ url: 'https://example.com/app' });
  const r = await assertNoCrash(page, null);
  assert.equal(r.ok, true, '页面存活即通过');
});

// —— waitIdle：连续 quiet 次 hash 相同即稳定 ——

test('waitIdle：hash 连续相同 → stable:true', async () => {
  const { dumpTree } = makeDumpTree(['same', 'same', 'same']);
  const r = await waitIdle({ quiet: DEFAULT_WAIT_IDLE_QUIET, timeoutMs: 1000, intervalMs: 1 }, dumpTree);
  assert.equal(r.stable, true);
  assert.ok(r.dumps >= 2);
});

test('waitIdle：hash 始终变化 → 超时 stable:false', async () => {
  // 每次 hash 都不同 → stableRun 永不达标
  let i = 0;
  const dumpTree = async () => ({ nodes: [], hash: `h${i++}` });
  const r = await waitIdle({ quiet: 2, timeoutMs: 50, intervalMs: 1 }, dumpTree);
  assert.equal(r.stable, false);
});

test('waitIdle：dump 持续抛错当作未稳定，继续等不抛出', async () => {
  // dump 每次都失败 → stableRun 永不达标，但不得抛错逃出
  const dumpTree = async () => { throw new Error('dump 失败'); };
  const r = await waitIdle({ quiet: 2, timeoutMs: 50, intervalMs: 1 }, dumpTree);
  assert.equal(r.stable, false, 'dump 失败 → 未稳定');
  assert.ok(r.dumps > 0, 'dump 失败也计数');
});

test('waitIdle：单次 dump 失败后恢复稳定仍判 stable（失败重置计数不中断）', async () => {
  // 首次成功 → 失败 → 再两次相同：失败重置 stableRun，后续重新累计到 quiet
  const { dumpTree } = makeDumpTree(['h1', 'h1', 'h1'], { throwOn: 1 });
  const r = await waitIdle({ quiet: 2, timeoutMs: 1000, intervalMs: 1 }, dumpTree);
  assert.equal(r.stable, true, '失败后恢复稳定仍判 stable');
});

// —— waitForElement / waitForAnyElement：确定性树轮询 ——

test('waitForElement：目标已在缓存树 → 首轮命中 appeared:true', async () => {
  // matchSelector 在空 nodes 上不命中；用含目标节点的树
  const node = { index: 0, text: '确定', cls: 'web.button', resourceId: '', contentDesc: '', clickable: true, enabled: true, password: false, bounds: [10, 10, 60, 40], center: [35, 25], children: [] };
  const dumpTree = async ({ fresh } = {}) => ({ nodes: fresh ? [] : [node], hash: 'h' });
  const r = await waitForElement('text=确定', { timeoutMs: 500, intervalMs: 1 }, { dumpTree, getSize: async () => SIZE });
  assert.equal(r.appeared, true, '首轮吃缓存命中');
  assert.equal(r.inWebView, false, 'web 恒 false');
});

test('waitForElement：selector 为空 → 结构化报错不 dump', async () => {
  const { dumpTree, calls } = makeDumpTree();
  const r = await waitForElement('', { timeoutMs: 100 }, { dumpTree, getSize: async () => SIZE });
  assert.equal(r.appeared, false);
  assert.match(r.error, /selector 为空/);
  assert.equal(calls.length, 0, '空 selector 不触发 dump');
});

test('waitForElement：超时未出现 → appeared:false 不抛错', async () => {
  const { dumpTree } = makeDumpTree(['h1']); // 空树，永不命中
  const r = await waitForElement('text=不存在', { timeoutMs: 30, intervalMs: 1 }, { dumpTree, getSize: async () => SIZE });
  assert.equal(r.appeared, false);
  assert.equal(r.matched, null);
});

test('waitForAnyElement：多 selector 命中其一 → appeared:true', async () => {
  const node = { index: 0, text: 'A', cls: 'web.button', resourceId: '', contentDesc: '', clickable: true, enabled: true, password: false, bounds: [10, 10, 60, 40], center: [35, 25], children: [] };
  const dumpTree = async ({ fresh } = {}) => ({ nodes: fresh ? [] : [node], hash: 'h' });
  const r = await waitForAnyElement(['text=A', 'text=B'], { timeoutMs: 500, intervalMs: 1 }, { dumpTree, getSize: async () => SIZE });
  assert.equal(r.appeared, true);
  assert.equal(r.matched, 'text=A → A', 'matched 带 selector 前缀（多 selector 场景）');
});

test('waitForAnyElement：selectors 为空 → 结构化报错不 dump', async () => {
  const { dumpTree, calls } = makeDumpTree();
  const r = await waitForAnyElement([], { timeoutMs: 100 }, { dumpTree, getSize: async () => SIZE });
  assert.equal(r.appeared, false);
  assert.match(r.error, /selectors 为空/);
  assert.equal(calls.length, 0);
});

test('waitForAnyElement：单值归一为数组', async () => {
  const node = { index: 0, text: 'X', cls: 'web.button', resourceId: '', contentDesc: '', clickable: true, enabled: true, password: false, bounds: [10, 10, 60, 40], center: [35, 25], children: [] };
  const dumpTree = async ({ fresh } = {}) => ({ nodes: fresh ? [] : [node], hash: 'h' });
  const r = await waitForAnyElement('text=X', { timeoutMs: 500, intervalMs: 1 }, { dumpTree, getSize: async () => SIZE });
  assert.equal(r.appeared, true, '单字符串自动归一为数组');
});
