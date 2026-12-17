// 微信小程序（WMPF / PC 微信 Linux）设备门面。
// ----------------------------------------------------------------------------
// 与开发者工具版 miniprogram 适配器的差异：
//   1. 传输：WMPFDebugger 暴露根 WebSocket + Target.attachToTarget(flatten)，
//      没有 IDE 顶层窗口 target，也没有 /json/list HTTP 端点（见 cdp/session.js）。
//   2. 输入：点击/拖拽在「渲染层页面 target」合成 TouchEvent（与 uni-app @tap 同语义，
//      2026-12-17 在 i龙岗 实测 tabBar 切换生效）；CDP Input.dispatchTouchEvent 作为兜底。
//   3. 逻辑层：不接 appservice，`data=` 读取与页面栈查询按显式降级返回 ok:false。
// 未实现的能力一律按门面契约为「响亮报错/结构化失败」，不静默成功。

import { writeFile } from 'node:fs/promises';

import { connectWmpfCdp, parseWmpfSerial } from './cdp/session.js';
import { buildDomTraversalScript } from '../miniprogram/perception/traversal-script.js';
import { createTreeDump } from '../miniprogram/perception/tree-dump.js';
import { TreeCache } from '../cache.js';
import { createLocator, matchSelector, matchNodeSelector, inScreen } from '../locate.js';
import { flattenNodes } from '../uitree.js';

const SERVICE_URL_RE = /^https:\/\/servicewechat\.com\/([^/]+)\//;

// WMPF 顶层 page-frame 只是壳：真正的小程序页面在 #page_stack 当前可见
// .page_wrapper 内 iframe.page_frame 的 contentDocument 里（同源可直接访问）。
// 所有感知/动作坐标统一换算到顶层视口，与截图坐标系一致。
const ACTIVE_FRAME_SNIPPET = `
  const __pickActiveWrapper = () => {
    const wrappers = [...document.querySelectorAll('#page_stack .page_wrapper')].filter((w) => {
      const cs = getComputedStyle(w);
      const r = w.getBoundingClientRect();
      return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    });
    return wrappers.length ? wrappers[wrappers.length - 1] : null;
  };
  const __activeFrame = () => {
    const page = __pickActiveWrapper();
    const frame = page ? page.querySelector('iframe.page_frame') : null;
    const doc = frame ? frame.contentDocument : null;
    if (!frame || !doc || !doc.body) return null;
    return { frame, doc, rect: frame.getBoundingClientRect() };
  };
`;
const DEFAULT_DUMP_TIMEOUT_MS = 8000;
const DEFAULT_WAIT_TIMEOUT_MS = 10000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_SCROLL_MAX = 5;
const DEFAULT_SCROLL_DISTANCE_PCT = 60;
const DEFAULT_SWIPE_DURATION_MS = 300;
const DEFAULT_LONG_PRESS_MS = 800;

const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

function errorMessage(error) {
  return String(error?.message ?? error);
}

export function appIdOf(url) {
  const matched = SERVICE_URL_RE.exec(String(url ?? ''));
  return matched ? matched[1] : null;
}

/**
 * 从 Target.getTargets 结果中挑选小程序渲染层 page target。
 * appId 未指定且只有一个候选时自动选中；多个候选要求显式指定，避免点错小程序。
 */
export function pickTarget(targets, appId = null) {
  const pages = (Array.isArray(targets) ? targets : []).filter((target) => (
    target && target.type === 'page' && appIdOf(target.url)
  ));
  if (pages.length === 0) {
    throw new Error('未找到小程序页面 target：确认微信已打开目标小程序，且 WMPFDebugger 正在运行');
  }
  if (appId) {
    const matched = pages.find((target) => appIdOf(target.url) === appId);
    if (matched) return matched;
    throw new Error(`未找到 appId=${appId} 的小程序 target，当前已打开：${pages.map((t) => appIdOf(t.url)).join(', ')}`);
  }
  if (pages.length > 1) {
    throw new Error(`同时打开多个小程序，请设置 ASK_WMPF_APPID 指定：${pages.map((t) => appIdOf(t.url)).join(', ')}`);
  }
  return pages[0];
}

function centerOf(bounds) {
  if (Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isFinite)) {
    return [Math.floor((bounds[0] + bounds[2]) / 2), Math.floor((bounds[1] + bounds[3]) / 2)];
  }
  if (Array.isArray(bounds) && bounds.length === 2 && bounds.every(Number.isFinite)) {
    return [Math.round(bounds[0]), Math.round(bounds[1])];
  }
  throw new Error(`wmpf 点位必须是 [x,y] 或 [left,top,right,bottom]，实际: ${JSON.stringify(bounds)}`);
}

function readTreeText(tree, selector) {
  const matched = matchSelector(flattenNodes(tree.nodes), selector);
  return matched ? { ok: true, value: matched.value, error: null } : { ok: false, value: null, error: `未匹配: ${selector}` };
}

/**
 * 创建 WMPF 设备门面。
 * @param {object} options serial（host:port 或 cdp:host:port）、appId、依赖注入、缓存与工作目录
 */
export async function createDevice({
  serial = null, appId = process.env.ASK_WMPF_APPID || null, probeFile = null, missDumpDir = null,
  connect = connectWmpfCdp, connectionOptions = {}, maxNodes, cache = new TreeCache(), now = Date.now,
} = {}) {
  const endpoint = parseWmpfSerial(serial);
  const cdp = await connect({ ...endpoint, ...connectionOptions });
  let target;
  let targetId;
  let sessionId;
  try {
    target = pickTarget(await cdp.targets(), appId);
    targetId = target.targetId;
    sessionId = await cdp.attach(targetId);
    await cdp.send('Runtime.enable', {}, { sessionId }).catch(() => {});
    await cdp.send('Page.enable', {}, { sessionId }).catch(() => {});
  } catch (error) {
    cdp.close();
    throw error;
  }

  let closed = false;
  let viewportCache = null;
  const vlmCache = new Map();

  async function evalValue(expression, { timeoutMs = DEFAULT_DUMP_TIMEOUT_MS } = {}) {
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, { sessionId, timeoutMs });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`Runtime.evaluate 异常: ${description}`);
    }
    return result.result ? result.result.value : undefined;
  }

  // 渲染层执行并回传 JSON 字符串（awaitPromise 保证 async 表达式完成）。
  async function runRender(scriptBody, { timeoutMs = DEFAULT_DUMP_TIMEOUT_MS } = {}) {
    const expression = `(${scriptBody}).then((value) => JSON.stringify(value))`;
    const raw = await evalValue(expression, { timeoutMs });
    return typeof raw === 'string' && raw !== '' ? JSON.parse(raw) : null;
  }

  const traversalScript = buildDomTraversalScript(maxNodes === undefined ? {} : { maxNodes });

  async function screenSize() {
    if (viewportCache) return viewportCache;
    const raw = await evalValue('JSON.stringify({ w: window.innerWidth || 0, h: window.innerHeight || 0 })');
    const size = raw ? JSON.parse(raw) : null;
    if (!(size && size.w > 0 && size.h > 0)) throw new Error(`渲染层视口无效: ${raw}`);
    viewportCache = { w: Math.round(size.w), h: Math.round(size.h) };
    return viewportCache;
  }

  async function screencap() {
    const result = await cdp.send('Page.captureScreenshot', { format: 'png' }, { sessionId, timeoutMs: 20000 });
    if (!result.data) throw new Error('Page.captureScreenshot 未返回数据');
    return { buffer: Buffer.from(result.data, 'base64'), size: await screenSize() };
  }

  async function readDom({ timeoutMs } = {}) {
    const snapshot = await runRender(
      `(async () => {
        ${ACTIVE_FRAME_SNIPPET}
        const active = __activeFrame();
        if (!active) return { error: '未找到当前可见的小程序页面 frame' };
        const snap = (${traversalScript})(active.frame.contentWindow);
        const ox = active.rect.x;
        const oy = active.rect.y;
        const shift = (nodes) => {
          for (const node of nodes) {
            if (node.bounds) { node.bounds.x += ox; node.bounds.y += oy; }
            shift(node.children || []);
          }
        };
        shift(snap.nodes);
        snap.offset = { x: ox, y: oy };
        snap.viewport = { width: window.innerWidth || 0, height: window.innerHeight || 0 };
        return snap;
      })()`,
      { timeoutMs: timeoutMs ?? DEFAULT_DUMP_TIMEOUT_MS },
    );
    if (!snapshot || snapshot.error || !Array.isArray(snapshot.nodes)) {
      throw new Error(snapshot?.error || '渲染层 DOM 遍历未返回 nodes');
    }
    if (!(Number(snapshot.viewport?.width) > 0) || !(Number(snapshot.viewport?.height) > 0)) {
      throw new Error(`渲染层视口无效(${JSON.stringify(snapshot.viewport)})，DOM 快照不可用`);
    }
    return snapshot;
  }

  const treeDump = createTreeDump({ cache, now, maxNodes, readDom, getRoute: null });

  async function dumpTree(options = {}) {
    return treeDump({ ...options, timeoutMs: options.timeoutMs ?? DEFAULT_DUMP_TIMEOUT_MS });
  }

  async function screenDiffHash() {
    return (await dumpTree()).hash;
  }

  function markDirty() { cache.markDirty(); }
  function invalidateCache() { cache.invalidate(); }
  function cacheStats() { return cache.stats(); }
  function cachePeek() { return cache.peek(); }

  // —— 渲染层合成触摸手势（主通道）：坐标是顶层视口，内部换算到当前页面 iframe ——
  async function synthTouchTap(x, y) {
    const sx = Math.round(x);
    const sy = Math.round(y);
    const body = `(async () => {
      ${ACTIVE_FRAME_SNIPPET}
      const active = __activeFrame();
      if (!active) return { ok: false, error: '未找到当前可见的小程序页面 frame' };
      const mk = (type, cx, cy, target) => {
        const t = new Touch({ identifier: 1, target, clientX: cx, clientY: cy, pageX: cx, pageY: cy, radiusX: 2, radiusY: 2, rotationAngle: 0, force: 1 });
        return new TouchEvent(type, { cancelable: true, bubbles: true, composed: true, touches: type === 'touchend' ? [] : [t], targetTouches: type === 'touchend' ? [] : [t], changedTouches: [t] });
      };
      const lx = ${sx} - active.rect.x;
      const ly = ${sy} - active.rect.y;
      const el = active.doc.elementFromPoint(lx, ly);
      if (!el) return { ok: false, error: '点击点 (${sx},${sy}) 不在任何元素上' };
      el.dispatchEvent(mk('touchstart', lx, ly, el));
      await new Promise((r) => setTimeout(r, 50));
      el.dispatchEvent(mk('touchend', lx, ly, el));
      return { ok: true };
    })()`;
    try {
      const result = await runRender(body);
      return result && result.ok === false ? result : { ok: true };
    } catch (error) {
      return { ok: false, error: `渲染层合成 touch 点击失败: ${errorMessage(error)}` };
    }
  }

  async function cdpTouchTap(x, y) {
    try {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y, radiusX: 1, radiusY: 1, force: 1 }],
      }, { sessionId });
      await sleep(40);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, { sessionId });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: `CDP dispatchTouchEvent 失败: ${errorMessage(error)}` };
    }
  }

  async function tap(bounds) {
    const startedAt = Date.now();
    try {
      const [x, y] = centerOf(bounds);
      const synthesized = await synthTouchTap(x, y);
      if (!synthesized.ok) {
        const fallback = await cdpTouchTap(x, y);
        if (!fallback.ok) {
          return { ok: false, latencyMs: Date.now() - startedAt, error: `${synthesized.error}; ${fallback.error}` };
        }
      }
      await sleep(60);
      markDirty();
      return { ok: true, latencyMs: Date.now() - startedAt, error: null };
    } catch (error) {
      markDirty();
      return { ok: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
    }
  }

  async function longPress(bounds, durationMs = DEFAULT_LONG_PRESS_MS) {
    const startedAt = Date.now();
    try {
      const [x, y] = centerOf(bounds);
      const sx = Math.round(x);
      const sy = Math.round(y);
      const holdMs = Math.max(200, Number(durationMs) || DEFAULT_LONG_PRESS_MS);
      const body = `(async () => {
        ${ACTIVE_FRAME_SNIPPET}
        const active = __activeFrame();
        if (!active) return { ok: false, error: '未找到当前可见的小程序页面 frame' };
        const mk = (type, cx, cy, target) => {
          const t = new Touch({ identifier: 1, target, clientX: cx, clientY: cy, pageX: cx, pageY: cy, radiusX: 2, radiusY: 2, rotationAngle: 0, force: 1 });
          return new TouchEvent(type, { cancelable: true, bubbles: true, composed: true, touches: type === 'touchend' ? [] : [t], targetTouches: type === 'touchend' ? [] : [t], changedTouches: [t] });
        };
        const lx = ${sx} - active.rect.x;
        const ly = ${sy} - active.rect.y;
        const el = active.doc.elementFromPoint(lx, ly);
        if (!el) return { ok: false, error: '长按点 (${sx},${sy}) 不在任何元素上' };
        el.dispatchEvent(mk('touchstart', lx, ly, el));
        await new Promise((r) => setTimeout(r, ${holdMs}));
        el.dispatchEvent(mk('touchend', lx, ly, el));
        return { ok: true };
      })()`;
      const result = await runRender(body);
      if (result && result.ok === false) return { ok: false, latencyMs: Date.now() - startedAt, error: result.error };
      markDirty();
      return { ok: true, latencyMs: Date.now() - startedAt, error: null };
    } catch (error) {
      markDirty();
      return { ok: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
    }
  }

  async function swipeXY(from, to, { durationMs = DEFAULT_SWIPE_DURATION_MS, stepMs = 40 } = {}) {
    const [x1, y1] = centerOf(from);
    const [x2, y2] = centerOf(to);
    const steps = Math.max(2, Math.min(16, Math.round(Number(durationMs) / Number(stepMs) || 8)));
    const sx = Math.round(x1); const sy = Math.round(y1);
    const ex = Math.round(x2); const ey = Math.round(y2);
    const dx = ex - sx; const dy = ey - sy;
    const body = `(async () => {
      ${ACTIVE_FRAME_SNIPPET}
      const active = __activeFrame();
      if (!active) return { ok: false, error: '未找到当前可见的小程序页面 frame' };
      const mk = (type, cx, cy, target) => {
        const t = new Touch({ identifier: 1, target, clientX: cx, clientY: cy, pageX: cx, pageY: cy, radiusX: 2, radiusY: 2, rotationAngle: 0, force: 1 });
        return new TouchEvent(type, { cancelable: true, bubbles: true, composed: true, touches: type === 'touchend' ? [] : [t], targetTouches: type === 'touchend' ? [] : [t], changedTouches: [t] });
      };
      const ox = active.rect.x, oy = active.rect.y;
      const startX = ${sx} - ox, startY = ${sy} - oy;
      const ex = ${ex} - ox, ey = ${ey} - oy;
      const dx = ex - startX, dy = ey - startY;
      const el = active.doc.elementFromPoint(startX, startY);
      if (!el) return { ok: false, error: 'swipe 起点 (${sx},${sy}) 不在任何元素上' };
      el.dispatchEvent(mk('touchstart', startX, startY, el));
      for (let i = 1; i <= ${steps}; i++) {
        const cx = Math.round(startX + (dx * i) / ${steps});
        const cy = Math.round(startY + (dy * i) / ${steps});
        const cur = active.doc.elementFromPoint(cx, cy) || el;
        cur.dispatchEvent(mk('touchmove', cx, cy, cur));
        await new Promise((r) => setTimeout(r, ${stepMs}));
      }
      el.dispatchEvent(mk('touchend', ex, ey, el));
      return { ok: true };
    })()`;
    try {
      const result = await runRender(body, { timeoutMs: Math.max(3000, durationMs + 2000) });
      markDirty();
      if (result && result.ok === false) return { ok: false, error: result.error };
      return { ok: true };
    } catch (error) {
      markDirty();
      return { ok: false, error: `渲染层合成 touch 拖拽失败: ${errorMessage(error)}` };
    }
  }

  function resolvePoint(point, size) {
    if (Array.isArray(point) && point.length === 4) return centerOf(point);
    if (Array.isArray(point) && point.length === 2) return centerOf(point);
    const region = String(point ?? '').toLowerCase();
    if (region === 'top') return [Math.floor(size.w / 2), Math.floor(size.h * 0.15)];
    if (region === 'bottom') return [Math.floor(size.w / 2), Math.floor(size.h * 0.85)];
    if (region === 'left') return [Math.floor(size.w * 0.15), Math.floor(size.h / 2)];
    if (region === 'right') return [Math.floor(size.w * 0.85), Math.floor(size.h / 2)];
    throw new Error(`未知区域名: ${point}（可用: top/bottom/left/right）`);
  }

  async function swipe(from, to, { durationMs = DEFAULT_SWIPE_DURATION_MS } = {}) {
    const size = await screenSize();
    const fromPoint = resolvePoint(from, size);
    const toPoint = resolvePoint(to, size);
    const result = await swipeXY(fromPoint, toPoint, { durationMs });
    return { ok: result.ok, error: result.error ?? null };
  }

  async function scroll(direction, { max = DEFAULT_SCROLL_MAX, stopWhenNoChange = true, distancePct = null } = {}) {
    const normalized = String(direction ?? 'down').toLowerCase();
    if (!['down', 'up'].includes(normalized)) {
      return { scrolls: 0, changed: false, error: `wmpf 当前只支持纵向 scroll（down/up），实际: ${direction}` };
    }
    const size = await screenSize();
    const fraction = Math.max(1, Math.min(100, Number(distancePct ?? DEFAULT_SCROLL_DISTANCE_PCT))) / 100;
    const deltaY = Math.max(1, Math.round(size.h * fraction));
    const x = Math.floor(size.w / 2);
    const y1 = normalized === 'down' ? Math.floor(size.h * 0.8) : Math.floor(size.h * 0.2);
    const y2 = normalized === 'down' ? y1 - deltaY : y1 + deltaY;
    let scrolls = 0;
    let changed = false;
    let error = null;
    for (let i = 0; i < max; i++) {
      const before = (await dumpTree()).hash;
      const result = await swipeXY([x, y1], [x, y2]);
      if (!result.ok) { error = result.error; break; }
      scrolls++;
      const after = (await dumpTree({ fresh: true })).hash;
      if (after !== before) changed = true;
      else if (stopWhenNoChange) break;
      await sleep(60);
    }
    return { scrolls, changed, error };
  }

  async function scrollUntil(selector, { direction = 'down', max = 12, distancePct = 30 } = {}) {
    const result = { scrolls: 0, found: false, changed: false, error: null };
    if (!String(selector ?? '').trim()) { result.error = 'scrollUntil 需要 selector'; return result; }
    try {
      const size = await screenSize();
      for (let step = 0; step < max; step++) {
        const flat = flattenNodes((await dumpTree({ fresh: true })).nodes);
        if (flat.some((node) => matchNodeSelector(node, selector) && inScreen(node.bounds, size, flat))) {
          result.found = true;
          return result;
        }
        const one = await scroll(direction, { max: 1, distancePct, stopWhenNoChange: true });
        result.scrolls += one.scrolls;
        result.changed ||= one.changed;
        if (one.error) { result.error = one.error; return result; }
        if (!one.changed) return result;
      }
    } catch (error) { result.error = errorMessage(error); }
    return result;
  }

  async function inputText(bounds, text) {
    const tapResult = await tap(bounds);
    if (!tapResult.ok) return { ok: false, readBack: null, error: tapResult.error };
    try {
      await cdp.send('Input.insertText', { text: String(text ?? '') }, { sessionId });
      const readBackRaw = await evalValue('JSON.stringify({ tag: document.activeElement?.tagName || "", value: document.activeElement?.value ?? null })');
      const readBack = readBackRaw ? JSON.parse(readBackRaw).value : null;
      if (readBack != null && readBack !== String(text ?? '')) {
        return { ok: false, readBack, error: `输入回读不一致: ${readBack} != ${text}` };
      }
      markDirty();
      return { ok: true, readBack, error: null };
    } catch (error) {
      markDirty();
      return { ok: false, readBack: null, error: errorMessage(error) };
    }
  }

  async function key(name) {
    const normalized = String(name ?? '').toLowerCase();
    if (normalized !== 'back') {
      return { ok: false, error: `wmpf 平台暂不支持 key(${name})（仅 back）` };
    }
    try {
      const raw = await evalValue('JSON.stringify((() => { try { if (typeof wx !== "undefined" && wx.navigateBack) { wx.navigateBack({ delta: 1 }); return { ok: true }; } return { ok: false, error: "wx.navigateBack 不可用" }; } catch (error) { return { ok: false, error: String(error) }; } })())');
      const result = raw ? JSON.parse(raw) : null;
      markDirty();
      return result && result.ok ? { ok: true } : { ok: false, error: result?.error ?? 'back 失败' };
    } catch (error) {
      markDirty();
      return { ok: false, error: `back 失败: ${errorMessage(error)}` };
    }
  }

  async function launch() {
    return { ok: false, error: 'wmpf 平台不负责拉起：请先用 wmpfctl launch <AppID> 打开目标小程序' };
  }

  async function terminate() {
    return { ok: false, error: 'wmpf 平台不支持 terminate（关闭小程序请用 wmpfctl ws XWeb.CloseApplet）' };
  }

  async function foreground() {
    return { package: appIdOf(target.url) || 'wmpf', activity: target.url, resumedActivity: target.url };
  }

  async function processAlive() {
    return !cdp.closed;
  }

  async function waitIdle({ quiet = 2, intervalMs = DEFAULT_POLL_INTERVAL_MS, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS } = {}) {
    const deadline = now() + timeoutMs;
    let lastHash = null;
    let stable = 0;
    let dumps = 0;
    while (now() < deadline) {
      try {
        const hash = (await dumpTree({ fresh: true })).hash;
        dumps++;
        if (hash === lastHash) stable++;
        else { stable = 0; lastHash = hash; }
        if (stable >= quiet) return { stable: true, dumps };
      } catch { /* 描述转场期间取树失败：继续轮询 */ }
      await sleep(intervalMs);
    }
    return { stable: false, dumps };
  }

  async function findElement(selector) {
    const tree = await dumpTree({ fresh: true });
    const flat = flattenNodes(tree.nodes);
    const size = await screenSize();
    const matched = flat.find((node) => matchNodeSelector(node, selector) && inScreen(node.bounds, size, flat));
    return matched ? { matched, dumps: 1 } : { matched: null, dumps: 1 };
  }

  async function waitForElement(selector, { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, intervalMs = DEFAULT_POLL_INTERVAL_MS } = {}) {
    const deadline = now() + timeoutMs;
    let dumps = 0;
    while (now() < deadline) {
      try {
        const found = await findElement(selector);
        dumps += found.dumps;
        if (found.matched) return { appeared: true, dumps, matched: found.matched, inWebView: false, error: null };
      } catch (error) {
        if (now() >= deadline) return { appeared: false, dumps, matched: null, inWebView: false, error: errorMessage(error) };
      }
      await sleep(intervalMs);
    }
    return { appeared: false, dumps, matched: null, inWebView: false, error: null };
  }

  async function waitForAnyElement(selectors, { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, intervalMs = DEFAULT_POLL_INTERVAL_MS } = {}) {
    const list = (Array.isArray(selectors) ? selectors : [selectors]).filter(Boolean);
    const deadline = now() + timeoutMs;
    let dumps = 0;
    while (now() < deadline) {
      try {
        const tree = await dumpTree({ fresh: true });
        dumps++;
        const flat = flattenNodes(tree.nodes);
        const size = await screenSize();
        for (const selector of list) {
          const matched = flat.find((node) => matchNodeSelector(node, selector) && inScreen(node.bounds, size, flat));
          if (matched) return { appeared: true, dumps, matched, selector, inWebView: false, error: null };
        }
      } catch { /* 转场期间继续轮询 */ }
      await sleep(intervalMs);
    }
    return { appeared: false, dumps, matched: null, inWebView: false, error: null };
  }

  async function assertNoCrash(expectedPackage) {
    const actual = appIdOf(target.url);
    if (expectedPackage && actual && expectedPackage !== actual) {
      return { ok: false, alive: !cdp.closed, foreground: await foreground(), error: `期望 appId=${expectedPackage}，实际 ${actual}` };
    }
    return { ok: !cdp.closed, alive: !cdp.closed, foreground: await foreground(), error: null };
  }

  async function netSetProfile() {
    return { ok: false, profile: null, error: 'wmpf 平台暂不支持弱网档位' };
  }

  async function netStatus() {
    return { profile: 'unknown' };
  }

  async function dumpToFile(path) {
    const tree = await dumpTree({ fresh: true });
    const payload = JSON.stringify(tree.nodes, null, 2);
    await writeFile(path, payload, 'utf-8');
    return path;
  }

  async function tapEachRow() {
    throw new Error('wmpf 平台暂不支持逐行批量点击（tapEachRow）');
  }

  async function readText(selector) {
    const source = String(selector ?? '');
    if (source.startsWith('data=')) {
      return { ok: false, value: null, error: 'wmpf 平台暂不支持 data= 逻辑层读取（未接 appservice target）' };
    }
    try {
      return readTreeText(await dumpTree(), source);
    } catch (error) {
      return { ok: false, value: null, error: errorMessage(error) };
    }
  }

  const locate = createLocator({
    getTree: dumpTree,
    getSize: screenSize,
    screencap: async () => (await screencap()).buffer,
    vlmCache,
    missDumpDir,
    ...(probeFile ? { probeFile } : {}),
  });

  async function close() {
    if (closed) return;
    closed = true;
    cdp.close();
  }

  return {
    platform: 'wmpf',
    serial: `${endpoint.host}:${endpoint.port}`,
    appId: appIdOf(target.url),
    targetId,
    screencap,
    screenSize,
    dumpTree,
    locate,
    readText,
    screenDiffHash,
    tap,
    longPress,
    inputText,
    swipe,
    scroll,
    scrollUntil,
    key,
    launch,
    terminate,
    foreground,
    processAlive,
    waitIdle,
    waitForElement,
    waitForAnyElement,
    assertNoCrash,
    netSetProfile,
    netStatus,
    markDirty,
    invalidateCache,
    cacheStats,
    cachePeek,
    dumpToFile,
    tapEachRow,
    close,
  };
}
