// Web 动作层单测（无浏览器）：点位动作 / 输入回读 / 滚动变化检测 / 按键映射。
// 注入假 page（mouse/keyboard/evaluate 记录调用），getSize 返回固定视口，
// 不连真浏览器；与 device-action.test.js（android）对齐的覆盖密度。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeScrollDirection,
  tap,
  longPress,
  inputText,
  swipe,
  wheelOnce,
  scroll,
  key,
  DEFAULT_LONG_PRESS_DURATION_MS,
  DEFAULT_SWIPE_DURATION_MS,
} from '../src/device/web/action.js';

const SIZE = { w: 1280, h: 800 };

/** 记录型假 page：mouse/keyboard/waitForTimeout/evaluate 全部入队，可断言调用序列 */
function makePage({ clickError = null, goBackError = null } = {}) {
  const calls = [];
  const state = { url: 'https://example.com/app' };
  const page = {
    url: () => state.url,
    async goto(u) { state.url = u; },
    async goBack() { calls.push(['goBack']); if (goBackError) throw new Error(goBackError); return null; },
    async waitForTimeout(ms) { calls.push(['waitForTimeout', ms]); },
    mouse: {
      async click(x, y) { calls.push(['click', x, y]); if (clickError) throw new Error(clickError); },
      async move(x, y) { calls.push(['move', x, y]); },
      async down() { calls.push(['down']); },
      async up() { calls.push(['up']); },
      async wheel(dx, dy) { calls.push(['wheel', dx, dy]); },
    },
    keyboard: {
      async press(k) { calls.push(['press', k]); },
      async insertText(t) { calls.push(['insertText', t]); },
    },
    // inputText 回读：按函数源码识别，返回预设 readInfo
    async evaluate(fn, arg) {
      calls.push(['evaluate', arg]);
      const src = String(fn);
      if (src.includes('document.activeElement')) return page._readInfo;
      return true;
    },
  };
  return { page, calls, state };
}

// —— 纯函数：方向归一 ——

test('normalizeScrollDirection：合法方向原样返回，非法兜底 down（与 Android 同口径）', () => {
  assert.equal(normalizeScrollDirection('down'), 'down');
  assert.equal(normalizeScrollDirection('up'), 'up');
  assert.equal(normalizeScrollDirection('left'), 'left');
  assert.equal(normalizeScrollDirection('right'), 'right');
  assert.equal(normalizeScrollDirection('DOWN'), 'down', '大小写归一');
  assert.equal(normalizeScrollDirection(null), 'down');
  assert.equal(normalizeScrollDirection('bogus'), 'down', '非法方向兜底 down');
});

// —— tap：点位换算 + 延迟确认（只置脏不即时验证）——

test('tap：bounds 中心点点击，ok:true 附 latencyMs', async () => {
  const { page, calls } = makePage();
  const r = await tap({ page, getSize: async () => SIZE }, [10, 20, 310, 220]);
  assert.equal(r.ok, true);
  assert.equal(r.error, null);
  assert.ok(r.latencyMs >= 0);
  assert.deepEqual(calls, [['click', 160, 120]], '取 bounds 中心点 [160,120]');
});

test('tap：[x,y] 与区域名两种 bounds 解析', async () => {
  const { page, calls } = makePage();
  await tap({ page, getSize: async () => SIZE }, [100, 200]);
  assert.deepEqual(calls.at(-1), ['click', 100, 200]);

  const { page: p2, calls: c2 } = makePage();
  await tap({ page: p2, getSize: async () => SIZE }, 'bottom');
  assert.deepEqual(c2.at(-1), ['click', 640, 640], '区域名 bottom 按 viewport 0.8h 换算');
});

test('tap：点击抛错时 ok:false 附 error，不抛出', async () => {
  const { page } = makePage({ clickError: 'Target crashed' });
  const r = await tap({ page, getSize: async () => SIZE }, [10, 20]);
  assert.equal(r.ok, false);
  assert.match(r.error, /Target crashed/);
});

// —— longPress：mouse.down → 延时 → mouse.up ——

test('longPress：down → 延时 → up 序列，默认 800ms', async () => {
  const { page, calls } = makePage();
  const r = await longPress(page, [100, 200], undefined, async () => SIZE);
  assert.equal(r.ok, true);
  assert.deepEqual(calls.filter((c) => c[0] !== 'evaluate'), [
    ['move', 100, 200], ['down'], ['waitForTimeout', DEFAULT_LONG_PRESS_DURATION_MS], ['up'],
  ]);
});

test('longPress：durationMs=0 是合法值（瞬时手势），不落缺省', async () => {
  const { page, calls } = makePage();
  await longPress(page, [100, 200], 0, async () => SIZE);
  assert.deepEqual(calls.filter((c) => c[0] === 'waitForTimeout'), [['waitForTimeout', 0]]);
});

test('longPress：非法 duration（NaN 落缺省，负值钳 0）', async () => {
  const { page, calls } = makePage();
  await longPress(page, [100, 200], Number('abc'), async () => SIZE);
  assert.deepEqual(calls.filter((c) => c[0] === 'waitForTimeout'), [['waitForTimeout', DEFAULT_LONG_PRESS_DURATION_MS]], 'NaN 落缺省 800ms');
  const { page: p2, calls: c2 } = makePage();
  await longPress(p2, [100, 200], -50, async () => SIZE);
  assert.deepEqual(c2.filter((c) => c[0] === 'waitForTimeout'), [['waitForTimeout', 0]], '负值钳 0');
});

// —— inputText：聚焦 → 清空 → 输入 → DOM value 回读校验 ——

test('inputText：clear=true 全选清空后插入，回读一致 ok:true', async () => {
  const { page, calls } = makePage();
  page._readInfo = { value: 'hello', isPassword: false, coversPoint: true };
  const r = await inputText({ page, getSize: async () => SIZE }, [10, 20], 'hello', { clear: true });
  assert.equal(r.ok, true);
  assert.equal(r.readBack, 'hello');
  assert.equal(r.error, null);
  // 调用序列：click → ControlOrMeta+A → Backspace → insertText
  assert.deepEqual(calls.filter((c) => ['press', 'insertText'].includes(c[0])), [
    ['press', 'ControlOrMeta+A'], ['press', 'Backspace'], ['insertText', 'hello'],
  ]);
  assert.ok(calls.some((c) => c[0] === 'click'), '先点击聚焦');
});

test('inputText：clear=false 跳过清空，直接插入', async () => {
  const { page, calls } = makePage();
  page._readInfo = { value: 'world', isPassword: false, coversPoint: true };
  const r = await inputText({ page, getSize: async () => SIZE }, [10, 20], 'world', { clear: false });
  assert.equal(r.ok, true);
  assert.equal(r.readBack, 'world');
  const presses = calls.filter((c) => c[0] === 'press').map((c) => c[1]);
  assert.equal(presses.includes('ControlOrMeta+A'), false, 'clear=false 不清空');
  assert.equal(presses.includes('Backspace'), false);
});

test('inputText：焦点不在输入控件 → ok:false 回读失败', async () => {
  const { page } = makePage();
  page._readInfo = null; // document.activeElement 非输入控件
  const r = await inputText({ page, getSize: async () => SIZE }, [10, 20], 'x');
  assert.equal(r.ok, false);
  assert.equal(r.readBack, null);
  assert.match(r.error, /焦点不在输入控件/);
});

test('inputText：焦点被脚本转移（coversPoint=false）→ ok:false，不拿他框值冒充', async () => {
  const { page } = makePage();
  page._readInfo = { value: 'other', isPassword: false, coversPoint: false };
  const r = await inputText({ page, getSize: async () => SIZE }, [10, 20], 'x');
  assert.equal(r.ok, false);
  assert.match(r.error, /焦点已不在目标输入框/);
});

test('inputText：回读不一致 → ok:false 附期望/实际', async () => {
  const { page } = makePage();
  page._readInfo = { value: 'wrong', isPassword: false, coversPoint: true };
  const r = await inputText({ page, getSize: async () => SIZE }, [10, 20], 'right');
  assert.equal(r.ok, false);
  assert.match(r.error, /回读不一致/);
  assert.match(r.error, /right/);
  assert.match(r.error, /wrong/);
});

test('inputText：密码框回读脱敏为等长掩码，按长度比对', async () => {
  const { page } = makePage();
  page._readInfo = { value: 'secret123', isPassword: true, coversPoint: true };
  const r = await inputText({ page, getSize: async () => SIZE }, [10, 20], 'secret123');
  assert.equal(r.ok, true);
  assert.equal(r.readBack, '•••••••••', '密码框回读脱敏为等长掩码，凭据不落明文');
  const lenMismatch = await inputText({ page, getSize: async () => SIZE }, [10, 20], 'other');
  assert.equal(lenMismatch.ok, false);
  assert.match(lenMismatch.error, /密码框回读长度不一致/);
});

test('inputText：onActionSent 在 click 后无条件调用（R1 按动作发出判定，不按校验结果）', async () => {
  // 评审修复点：回读失败/焦点异常时页面也可能已变，置脏不得因 ok:false 跳过。
  const { page } = makePage();
  page._readInfo = null; // 回读失败
  let sent = 0;
  await inputText({ page, getSize: async () => SIZE, onActionSent: () => { sent++; } }, [10, 20], 'x');
  assert.equal(sent, 1, 'click 一旦发出即通知置脏，与回读结果无关');
});

// —— swipe：drag 分步 + deadline 调度 ——

test('swipe：move → down → 分步 move → up，默认 300ms', async () => {
  const { page, calls } = makePage();
  const r = await swipe(page, [100, 800], [100, 200], { durationMs: DEFAULT_SWIPE_DURATION_MS }, async () => SIZE);
  assert.equal(r.ok, true);
  const seq = calls.map((c) => c[0]);
  assert.equal(seq[0], 'move');
  assert.equal(seq[1], 'down');
  assert.equal(seq.at(-1), 'up');
  // 中间分步 move（DRAG_STEPS=12）：起始 move + 12 步分步 = 13
  assert.equal(seq.filter((s) => s === 'move').length, 13, '起止 move + 12 步分步');
});

test('swipe：durationMs=0 时不空等（remaining<=0）', async () => {
  const { page, calls } = makePage();
  await swipe(page, [100, 800], [100, 200], { durationMs: 0 }, async () => SIZE);
  assert.equal(calls.filter((c) => c[0] === 'waitForTimeout').length, 0, 'totalMs=0 不延时');
});

// —— wheelOnce：方向符号 + 距离换算 + 居中 ——

test('wheelOnce：方向符号映射与距离换算（视口百分比）', async () => {
  const { page, calls } = makePage();
  await wheelOnce(page, 'down', SIZE, 50); // 50% 屏高 = 400px，down → deltaY 正
  assert.deepEqual(calls.filter((c) => c[0] === 'wheel'), [['wheel', 0, 400]]);
  const { page: p2, calls: c2 } = makePage();
  await wheelOnce(p2, 'up', SIZE, 25); // up → deltaY 负，25% = 200px
  assert.deepEqual(c2.filter((c) => c[0] === 'wheel'), [['wheel', 0, -200]]);
  const { page: p3, calls: c3 } = makePage();
  await wheelOnce(p3, 'right', SIZE, 100); // right → deltaX 正，100% = 1280px
  assert.deepEqual(c3.filter((c) => c[0] === 'wheel'), [['wheel', 1280, 0]]);
});

test('wheelOnce：距离钳到 [1,100]，非法 distancePct 落缺省 60%', async () => {
  const { page, calls } = makePage();
  await wheelOnce(page, 'down', SIZE, 0); // 非法 → 默认 60% = 480px
  assert.deepEqual(calls.filter((c) => c[0] === 'wheel'), [['wheel', 0, 480]]);
  const { page: p2, calls: c2 } = makePage();
  await wheelOnce(p2, 'down', SIZE, 200); // 超界钳到 100% = 800px
  assert.deepEqual(c2.filter((c) => c[0] === 'wheel'), [['wheel', 0, 800]]);
});

// —— scroll：树 hash 变化检测（禁止截图 hash，§5.0.1）——

test('scroll：hash 变化 → changed:true，滚动至 max', async () => {
  const { page, calls } = makePage();
  let n = 0;
  const dumpTree = async () => ({ nodes: [], hash: `h${n++}` });
  const r = await scroll({ page, getSize: async () => SIZE, dumpTree }, 'down', { max: 2, stopWhenNoChange: true });
  assert.equal(r.changed, true);
  assert.equal(r.scrolls, 2);
  assert.ok(calls.filter((c) => c[0] === 'wheel').length >= 1, '至少一次 wheel');
});

test('scroll：hash 不变 + stopWhenNoChange → 到底即停，changed:false', async () => {
  const { page, calls } = makePage();
  const dumpTree = async () => ({ nodes: [], hash: 'same' });
  const r = await scroll({ page, getSize: async () => SIZE, dumpTree }, 'down', { max: 5, stopWhenNoChange: true });
  assert.equal(r.changed, false);
  assert.equal(r.scrolls, 1, '首次 hash 不变即停，不空转到 max');
});

test('scroll：stopWhenNoChange=false 时 hash 不变也滚满 max', async () => {
  const { page } = makePage();
  const dumpTree = async () => ({ nodes: [], hash: 'same' });
  const r = await scroll({ page, getSize: async () => SIZE, dumpTree }, 'down', { max: 3, stopWhenNoChange: false });
  assert.equal(r.changed, false);
  assert.equal(r.scrolls, 3, '不提前停，滚满 max');
});

// —— key：按键映射 ——

test('key：enter → Enter，back → goBack 成功', async () => {
  const { page, calls } = makePage();
  assert.deepEqual(await key(page, 'enter'), { ok: true, error: null });
  assert.deepEqual(calls.at(-1), ['press', 'Enter']);

  const { page: p2, calls: c2 } = makePage();
  assert.deepEqual(await key(p2, 'back'), { ok: true, error: null });
  assert.ok(c2.some((c) => c[0] === 'goBack'), 'back 走 history.back');
});

test('key：back 导航失败 → ok:false 不吞错（引擎勿误判已后退）', async () => {
  const { page } = makePage({ goBackError: 'Navigation failed' });
  const r = await key(page, 'back');
  assert.equal(r.ok, false);
  assert.match(r.error, /back 导航失败/);
});

test('key：home/recent/app_switch 无对应物 → ok:false 附原因（不擅自发明语义）', async () => {
  for (const name of ['home', 'recent', 'app_switch']) {
    const { page } = makePage();
    const r = await key(page, name);
    assert.equal(r.ok, false, `${name} 应不支持`);
    assert.match(r.error, /web 平台不支持按键/);
  }
});

test('key：编辑键 tab/delete/menu/volume 映射', async () => {
  const { page, calls } = makePage();
  await key(page, 'tab');
  await key(page, 'delete');
  await key(page, 'menu');
  await key(page, 'volume_up');
  assert.deepEqual(calls.filter((c) => c[0] === 'press').map((c) => c[1]), ['Tab', 'Delete', 'ContextMenu', 'AudioVolumeUp']);
});

test('key：未知按键 → ok:false 附可用清单', async () => {
  const { page } = makePage();
  const r = await key(page, 'bogus');
  assert.equal(r.ok, false);
  assert.match(r.error, /不支持的按键/);
  assert.match(r.error, /enter\/back\/tab\/delete/);
});

// —— 组合键（2026-12-31 能力补齐）：ctrl+a / ctrl+shift+z 等 ——

test('key：组合键 ctrl+a → ControlOrMeta+KeyA（跨平台；实测 Control+A 大写不触发全选）', async () => {
  const { page, calls } = makePage();
  const r = await key(page, 'a', { modifiers: ['ctrl'] });
  assert.deepEqual(r, { ok: true, error: null });
  assert.deepEqual(calls.at(-1), ['press', 'ControlOrMeta+KeyA']);
});

test('key：组合键 meta+a / shift+tab / alt+enter 的修饰键归一', async () => {
  const { page, calls } = makePage();
  await key(page, 'a', { modifiers: ['meta'] });
  await key(page, 'tab', { modifiers: ['shift'] });
  await key(page, 'enter', { modifiers: ['alt'] });
  assert.deepEqual(calls.filter((c) => c[0] === 'press').map((c) => c[1]), [
    'ControlOrMeta+KeyA', 'Shift+Tab', 'Alt+Enter',
  ]);
});

test('key：组合键多修饰键 ctrl+shift+z → ControlOrMeta+Shift+KeyZ', async () => {
  const { page, calls } = makePage();
  await key(page, 'z', { modifiers: ['ctrl', 'shift'] });
  assert.deepEqual(calls.at(-1), ['press', 'ControlOrMeta+Shift+KeyZ']);
});

test('key：编辑键带修饰键（ctrl+delete → ControlOrMeta+Delete）；未知修饰键报错', async () => {
  const { page, calls } = makePage();
  await key(page, 'delete', { modifiers: ['ctrl'] });
  assert.deepEqual(calls.at(-1), ['press', 'ControlOrMeta+Delete']);
  const r = await key(page, 'a', { modifiers: ['hyper'] });
  assert.equal(r.ok, false);
  assert.match(r.error, /不支持的修饰键/);
});

test('key：parseKeyComboText 解析 ctrl+a / a+ctrl / 裸 a（顺序无关），与 case-params 共享实现', async () => {
  const { parseKeyComboText } = await import('../src/session/case-params.js');
  assert.deepEqual(parseKeyComboText('ctrl+a'), { name: 'a', modifiers: ['ctrl'] });
  assert.deepEqual(parseKeyComboText('a+ctrl'), { name: 'a', modifiers: ['ctrl'] });
  assert.deepEqual(parseKeyComboText('ctrl+shift+z'), { name: 'z', modifiers: ['ctrl', 'shift'] });
  assert.deepEqual(parseKeyComboText('a'), { name: 'a', modifiers: [] });
  assert.deepEqual(parseKeyComboText('enter'), { name: 'enter', modifiers: [] });
  assert.deepEqual(parseKeyComboText('ctrl a'), { name: 'a', modifiers: ['ctrl'] });
  assert.equal(parseKeyComboText(''), null);
  assert.equal(parseKeyComboText('ctrl'), null);
  assert.equal(parseKeyComboText('a b'), null, '多个主键形态歧义 → null（不静默取最后一个）');
});
