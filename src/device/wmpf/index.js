// 微信小程序（WMPF / PC 微信 Linux）设备门面。
// ----------------------------------------------------------------------------
// 分层布局（原 766 行单闭包 → 按职责拆模块，本文件只做装配）：
//   constants.js       常量集中（超时/轮询/滚动/重连参数）
//   util.js            Node 侧小工具（sleep / errorMessage / centerOf）
//   targets.js         目标身份解析（appIdOf / pickTarget / normalizeHomePath）
//   render-scripts.js  注入页面 frame 执行的 JS 源码库（帧定位片段与 Touch 工厂单点管理）
//   session.js         连接 + 断线重连 + 命令级重试 + 求值（send / evaluate / runScript）
//   gestures.js        渲染层合成触摸（tap / longPress / swipe）+ CDP 触摸兜底
//   input.js           文本输入（原生聚焦 + 回读校验）与按键（enter / back / home）
// 平台差异（与开发者工具版 miniprogram 适配器）：
//   1. 传输：WMPFDebugger 根 WebSocket + Target.attachToTarget(flatten)，无 /json/list 端点（见 cdp/session.js）。
//   2. 输入：渲染层合成 TouchEvent 为主（uni-app @tap 同语义），CDP dispatchTouchEvent 兜底。
//   3. 逻辑层：不接 appservice，`data=` 读取与页面栈查询按显式降级返回 ok:false。
//   4. 回首页：key('home') 走渲染层 wx.reLaunch（需 ASK_WMPF_HOME 配置首页路径）。
// 未实现的能力一律按门面契约为「响亮报错/结构化失败」，不静默成功。

import { writeFile } from 'node:fs/promises';

import { connectWmpfCdp, parseWmpfSerial } from './cdp/session.js';
import { buildDomTraversalScript } from '../miniprogram/perception/traversal-script.js';
import { createTreeDump } from '../miniprogram/perception/tree-dump.js';
import { TreeCache } from '../cache.js';
import { createLocator, matchSelector, matchNodeSelector, inScreen } from '../locate.js';
import { flattenNodes } from '../uitree.js';

import {
  DEFAULT_DUMP_TIMEOUT_MS, DEFAULT_WAIT_TIMEOUT_MS, DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_SCROLL_MAX, DEFAULT_SCROLL_DISTANCE_PCT,
} from './constants.js';
import { sleep, errorMessage } from './util.js';
import { appIdOf, pickTarget, normalizeHomePath } from './targets.js';
import { buildViewportExpression, buildDomSnapshotScript } from './render-scripts.js';
import { createWmpfSession } from './session.js';
import { createGestures } from './gestures.js';
import { createInput } from './input.js';

// 兼容面：门面既有具名导出（测试与消费方按原路径使用；实现已下沉到 targets.js）。
export { appIdOf, pickTarget, normalizeHomePath };

function readTreeText(tree, selector) {
  const matched = matchSelector(flattenNodes(tree.nodes), selector);
  return matched ? { ok: true, value: matched.value, error: null } : { ok: false, value: null, error: `未匹配: ${selector}` };
}

/**
 * 创建 WMPF 设备门面。
 * @param {object} options serial（host:port 或 cdp:host:port）、appId、homePath、依赖注入、缓存与工作目录
 */
export async function createDevice({
  serial = null, appId = null, homePath = null,
  probeFile = null, missDumpDir = null,
  connect = connectWmpfCdp, connectionOptions = {}, maxNodes, cache = new TreeCache(), now = Date.now,
} = {}) {
  const endpoint = parseWmpfSerial(serial);
  const resolvedAppId = appId ?? (process.env.ASK_WMPF_APPID || null);
  const resolvedHomePath = homePath ?? (process.env.ASK_WMPF_HOME || null);

  const session = await createWmpfSession({
    endpoint,
    appId: resolvedAppId,
    connect,
    connectionOptions,
    onReconnect: () => cache.markDirty(), // 重连后页面可能已变，强制下次取新树
  });

  let closed = false;
  const vlmCache = new Map();

  const traversalScript = buildDomTraversalScript(maxNodes === undefined ? {} : { maxNodes });

  // 视口每次从当前渲染 target 读取；页面切换或重连后视口可能变化，不能把旧页尺寸带入新页
  // （与 miniprogram screenSize 同口径）。
  async function screenSize() {
    const raw = await session.evaluate(buildViewportExpression());
    const size = raw ? JSON.parse(raw) : null;
    if (!(size && size.w > 0 && size.h > 0)) throw new Error(`渲染层视口无效: ${raw}`);
    return { w: Math.round(size.w), h: Math.round(size.h) };
  }

  async function screencap() {
    const result = await session.send('Page.captureScreenshot', { format: 'png' }, { timeoutMs: 20000 });
    if (!result.data) throw new Error('Page.captureScreenshot 未返回数据');
    return { buffer: Buffer.from(result.data, 'base64'), size: await screenSize() };
  }

  async function readDom({ timeoutMs } = {}) {
    const snapshot = await session.runScript(buildDomSnapshotScript(traversalScript), {
      timeoutMs: timeoutMs ?? DEFAULT_DUMP_TIMEOUT_MS,
    });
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

  // screen_diff 语义是「现在和上一次画面比」：必须 fresh 取树。TreeCache 的 TTL 内缓存
  // 会把刚发生的勾选/弹窗变化吞掉，返回陈旧 hash 让 changed 误判为 false
  // （与 android dumpTree({fresh:true}) / miniprogram screenDiffHash 同口径）。
  async function screenDiffHash() {
    return (await dumpTree({ fresh: true })).hash;
  }

  function markDirty() { cache.markDirty(); }
  function invalidateCache() { cache.invalidate(); vlmCache.clear(); }
  function cacheStats() { return cache.stats(); }
  function cachePeek() { return cache.peek(); }

  const gestures = createGestures({ session, markDirty, screenSize });
  const input = createInput({ session, touch: gestures, markDirty, homePath: resolvedHomePath });

  // 树里找「选择器命中且在屏内」的节点（findElement / waitForAnyElement / scrollUntil 共用）。
  async function findVisibleMatch(flat, selector) {
    const size = await screenSize();
    return flat.find((node) => matchNodeSelector(node, selector) && inScreen(node.bounds, size, flat)) ?? null;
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
    const rawY2 = normalized === 'down' ? y1 - deltaY : y1 + deltaY;
    // 钳到视口内：distancePct 过大时终点会越界（负坐标/超出屏高），合成拖拽落点不可靠。
    const y2 = Math.max(0, Math.min(Math.max(0, size.h - 1), rawY2));
    let scrolls = 0;
    let changed = false;
    let error = null;
    for (let i = 0; i < max; i++) {
      const before = (await dumpTree()).hash;
      const result = await gestures.swipeXY([x, y1], [x, y2]);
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
      for (let step = 0; step < max; step++) {
        const flat = flattenNodes((await dumpTree({ fresh: true })).nodes);
        if (await findVisibleMatch(flat, selector)) { result.found = true; return result; }
        const one = await scroll(direction, { max: 1, distancePct, stopWhenNoChange: true });
        result.scrolls += one.scrolls;
        result.changed ||= one.changed;
        if (one.error) { result.error = one.error; return result; }
        if (!one.changed) return result;
      }
    } catch (error) { result.error = errorMessage(error); }
    return result;
  }

  async function launch() {
    return { ok: false, error: 'wmpf 平台不负责拉起：请先用 wmpfctl launch <AppID> 打开目标小程序' };
  }

  async function terminate() {
    return { ok: false, error: 'wmpf 平台不支持 terminate（关闭小程序请用 wmpfctl ws XWeb.CloseApplet）' };
  }

  async function foreground() {
    return { package: appIdOf(session.target.url) || 'wmpf', activity: session.target.url, resumedActivity: session.target.url };
  }

  async function processAlive() {
    return session.isAlive();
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
    const matched = await findVisibleMatch(flattenNodes(tree.nodes), selector);
    return { matched, dumps: 1 };
  }

  async function waitForElement(selector, { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, intervalMs = DEFAULT_POLL_INTERVAL_MS } = {}) {
    const deadline = now() + timeoutMs;
    let dumps = 0;
    let lastError = null;
    while (now() < deadline) {
      try {
        const found = await findElement(selector);
        dumps += found.dumps;
        lastError = null;
        if (found.matched) return { appeared: true, dumps, matched: found.matched, inWebView: false, error: null };
      } catch (error) {
        lastError = errorMessage(error);
      }
      await sleep(intervalMs);
    }
    return { appeared: false, dumps, matched: null, inWebView: false, error: lastError };
  }

  async function waitForAnyElement(selectors, { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, intervalMs = DEFAULT_POLL_INTERVAL_MS } = {}) {
    const list = (Array.isArray(selectors) ? selectors : [selectors]).filter(Boolean);
    const deadline = now() + timeoutMs;
    let dumps = 0;
    let lastError = null;
    while (now() < deadline) {
      try {
        const tree = await dumpTree({ fresh: true });
        dumps++;
        const flat = flattenNodes(tree.nodes);
        for (const selector of list) {
          const matched = await findVisibleMatch(flat, selector);
          if (matched) return { appeared: true, dumps, matched, selector, inWebView: false, error: null };
        }
        lastError = null;
      } catch (error) { lastError = errorMessage(error); /* 转场期间继续轮询 */ }
      await sleep(intervalMs);
    }
    return { appeared: false, dumps, matched: null, inWebView: false, error: lastError };
  }

  async function assertNoCrash(expectedPackage) {
    const alive = session.isAlive();
    const actual = appIdOf(session.target.url);
    if (expectedPackage && actual && expectedPackage !== actual) {
      return { ok: false, alive, foreground: await foreground(), error: `期望 appId=${expectedPackage}，实际 ${actual}` };
    }
    return { ok: alive, alive, foreground: await foreground(), error: null };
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
    session.close();
  }

  return {
    platform: 'wmpf',
    serial: `${endpoint.host}:${endpoint.port}`,
    appId: appIdOf(session.target.url),
    targetId: session.targetId,
    vlmCache, // 暴露 VLM 接地缓存：批量预取接地写入此 Map（键 tree.hash::target）
    screencap,
    screenSize,
    dumpTree,
    locate,
    readText,
    screenDiffHash,
    tap: gestures.tap,
    longPress: gestures.longPress,
    inputText: input.inputText,
    swipe: gestures.swipe,
    scroll,
    scrollUntil,
    key: input.key,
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
