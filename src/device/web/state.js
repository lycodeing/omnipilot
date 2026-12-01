// 环境状态（web 平台设计 §3）：foreground（URL+title 语义映射）、screenSize（viewport）、
// waitIdle / waitForElement / waitForAnyElement（确定性树轮询，不烧模型 token）、
// assertNoCrash（页面存活 + origin 匹配）。
// 字段语义映射（§9 偏差声明）：package→origin、activity→pathname、resumedActivity→href，
// 契约形状不变，报告/L2 消费方零改。

import { flattenNodes } from '../uitree.js';
import { matchSelector, inScreen } from '../locate.js';

/** waitIdle 默认连续相同 hash 次数 */
export const DEFAULT_WAIT_IDLE_QUIET = 2;
/** waitIdle / waitFor* 默认轮询间隔（毫秒） */
export const DEFAULT_POLL_INTERVAL_MS = 50;
/** waitIdle / waitFor* 默认总预算（毫秒） */
export const DEFAULT_WAIT_TIMEOUT_MS = 10_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 传给 dumpTree 的单次 dump 预算下限（毫秒）：剩余预算再小也至少给 1s（与 Android MIN_DUMP_BUDGET_MS 同口径） */
const MIN_DUMP_BUDGET_MS = 1_000;

/**
 * 剩余等待预算 → 单次 dump 预算（与 Android remainingDumpBudgetMs 同口径，
 * android/index.js:112）：waitFor 系列与 waitIdle 把剩余预算下传 dumpTree，
 * 防 busy 页面单次 dump 穿透调用方「最多等 N 毫秒」契约（§1.1 timeoutMs 语义）。
 */
function remainingDumpBudgetMs(timeoutMs, startedAt) {
  return Math.max(MIN_DUMP_BUDGET_MS, timeoutMs - (Date.now() - startedAt));
}

/**
 * foreground：{ package: origin, activity: pathname, resumedActivity: href, title }。
 * 契约 §1.1 三字段形状不变；title 是 web 附加字段（设计 §2.1「URL+标题」承诺，
 * L2/system.web.md 消费），Android 门面无此字段，消费方须可选读取。
 * about:blank / 未导航时 origin 为 'null' → 三字段置 null（与 Android 解析失败同形态）。
 * @param {object} page - Playwright Page
 * @returns {Promise<{package: string|null, activity: string|null, resumedActivity: string|null, title: string|null}>}
 */
export async function foreground(page) {
  try {
    const info = await page.evaluate(() => ({
      origin: location.origin, pathname: location.pathname, href: location.href, title: document.title || null,
    }));
    if (!info.origin || info.origin === 'null') return { package: null, activity: null, resumedActivity: null, title: info.title ?? null };
    return { package: info.origin, activity: info.pathname, resumedActivity: info.href, title: info.title ?? null };
  } catch {
    return { package: null, activity: null, resumedActivity: null, title: null };
  }
}

/**
 * screenSize：viewport（会话级缓存由门面持有；此处每次读 context 配置，零往返）。
 * @param {object} session - createBrowser 产物 { page, viewport }
 * @returns {Promise<{w: number, h: number}>}
 */
export async function screenSize(session) {
  const vp = session.page.viewportSize() ?? session.viewport;
  return { w: vp.width, h: vp.height };
}

/**
 * processAlive：page 未关闭且未 crash。Web 无进程概念，pkg 参数忽略（契约签名保留）。
 * @param {object} page - Playwright Page
 * @returns {Promise<boolean>}
 */
export async function processAlive(page) {
  if (page.isClosed()) return false;
  try {
    // evaluate 能往返即渲染器存活；crash 的页面会抛 "Target crashed"
    await page.evaluate(() => true);
    return true;
  } catch {
    return false;
  }
}

/**
 * assertNoCrash：页面存活 + origin 匹配 expected（expected 缺省退化为「页面存活」）。
 * expected 语义映射：Android 包名 → Web origin（也接受完整 URL，取其 origin 比对）。
 * @returns {Promise<{ok: boolean, alive: boolean, foreground: string|null, error: string|null}>}
 */
export async function assertNoCrash(page, expectedPackage) {
  const alive = await processAlive(page);
  const fg = await foreground(page);
  let expectedOrigin = null;
  if (expectedPackage) {
    try {
      expectedOrigin = String(expectedPackage).includes('://')
        ? new URL(String(expectedPackage)).origin
        : String(expectedPackage);
    } catch {
      expectedOrigin = String(expectedPackage);
    }
  }
  const ok = alive && (expectedOrigin ? fg.package === expectedOrigin : true);
  let error = null;
  if (!alive) error = `页面不可用: ${expectedOrigin ?? fg.package ?? 'unknown'}（已关闭或渲染器崩溃）`;
  else if (expectedOrigin && fg.package !== expectedOrigin) error = `前台已离开 ${expectedOrigin}（当前: ${fg.resumedActivity ?? 'unknown'}）`;
  return { ok, alive, foreground: fg.package, error };
}

/**
 * waitIdle：连续 quiet 次 fresh dump 的树 hash 相同即稳定（复用 Android 判定口径）。
 * dump 失败当作「未稳定」继续等，不让异常逃出（转场中页面 evaluate 可能瞬断）。
 * @returns {Promise<{stable: boolean, dumps: number}>}
 */
export async function waitIdle({ quiet = DEFAULT_WAIT_IDLE_QUIET, intervalMs = DEFAULT_POLL_INTERVAL_MS, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS } = {}, dumpTree) {
  const startedAt = Date.now();
  let dumps = 0;
  let stableRun = 0;
  let previousHash = null;
  while (Date.now() - startedAt < timeoutMs) {
    let currentHash = null;
    try {
      currentHash = (await dumpTree({ fresh: true, timeoutMs: remainingDumpBudgetMs(timeoutMs, startedAt) })).hash;
    } catch { /* 未稳定，继续等 */ }
    dumps++;
    if (currentHash !== null) {
      stableRun = previousHash !== null && currentHash === previousHash ? stableRun + 1 : 1;
      previousHash = currentHash;
      if (stableRun >= quiet) return { stable: true, dumps };
    } else {
      stableRun = 0;
      previousHash = null;
    }
    if (Date.now() - startedAt >= timeoutMs) break;
    await sleep(intervalMs);
  }
  return { stable: false, dumps };
}

/**
 * waitFor* 专用匹配：matchSelector + 在屏过滤。inWebView 恒 false（Web 本身就是 web，
 * 无 WebView 壳概念；零面积节点按隐藏严格过滤，与 Android 纯原生树同口径）。
 */
function matchOnScreen(flatNodes, selector, size) {
  const matched = matchSelector(flatNodes, selector);
  if (!matched?.node) return null;
  const bounds = matched.node.bounds;
  if (!inScreen(bounds, size)) return null;
  return { ...matched, inWebView: false };
}

/**
 * 等待元素出现的轮询骨架（waitForElement / waitForAnyElement 共用）：
 * 首轮吃缓存，未命中进入 fresh 轮询；dump 失败继续等；超时 appeared=false 不抛错。
 * 确定性树轮询（§4.1：不学 Midscene aiWaitFor 轮询 VLM 烧 token）。
 */
async function pollUntilAnyVisible(selectors, { timeoutMs, intervalMs, dumpTree, getSize, prefixedMatched }) {
  let dumps = 0;
  const startedAt = Date.now();
  const size = await getSize().catch(() => null);
  const tryHit = (flatNodes) => {
    for (const selector of selectors) {
      const matched = matchOnScreen(flatNodes, selector, size ?? { w: Infinity, h: Infinity });
      if (matched?.node) {
        return {
          matched: prefixedMatched ? `${selector} → ${matched.value || ''}` : (matched.value || selector),
          inWebView: false,
        };
      }
    }
    return null;
  };
  try {
    // cacheable：首轮吃缓存，预算下传防穿透（与 Android pollUntilAnyVisible 同口径）
    const cachedTree = await dumpTree({ timeoutMs: remainingDumpBudgetMs(timeoutMs, startedAt) });
    dumps++;
    const hit = tryHit(flattenNodes(cachedTree.nodes));
    if (hit) return { appeared: true, dumps, matched: hit.matched, inWebView: false };
  } catch { /* 缓存不可用 → fresh 循环 */ }
  while (Date.now() - startedAt < timeoutMs) {
    let flatNodes = [];
    try {
      // 强制新树 + 剩余预算下传：busy 页面单次 dump 不得突破调用方 timeoutMs 契约
      flatNodes = flattenNodes((await dumpTree({ fresh: true, timeoutMs: remainingDumpBudgetMs(timeoutMs, startedAt) })).nodes);
    } catch { /* dump 失败（转场中）→ 继续等 */ }
    dumps++;
    if (flatNodes.length) {
      const hit = tryHit(flatNodes);
      if (hit) return { appeared: true, dumps, matched: hit.matched, inWebView: false };
    }
    if (Date.now() - startedAt >= timeoutMs) break;
    await sleep(intervalMs);
  }
  return { appeared: false, dumps, matched: null };
}

/**
 * waitForElement：空 selector 结构化报错（不 dump），否则单 selector 轮询。
 */
export async function waitForElement(selector, { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, intervalMs = DEFAULT_POLL_INTERVAL_MS } = {}, { dumpTree, getSize }) {
  const trimmed = String(selector ?? '').trim();
  if (!trimmed) return { appeared: false, dumps: 0, matched: null, error: 'selector 为空' };
  return pollUntilAnyVisible([trimmed], { timeoutMs, intervalMs, dumpTree, getSize, prefixedMatched: false });
}

/**
 * waitForAnyElement：多 selector 归一化后任一命中即返回。
 */
export async function waitForAnyElement(selectors, { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, intervalMs = DEFAULT_POLL_INTERVAL_MS } = {}, { dumpTree, getSize }) {
  const normalized = (Array.isArray(selectors) ? selectors : [selectors])
    .map((s) => String(s ?? '').trim()).filter(Boolean);
  if (!normalized.length) return { appeared: false, dumps: 0, matched: null, error: 'selectors 为空' };
  return pollUntilAnyVisible(normalized, { timeoutMs, intervalMs, dumpTree, getSize, prefixedMatched: true });
}