// Web 设备门面（契约 §1.1）：工具层只认 createDevice，不直接 import 平台实现内部模块。
// 装配参照 android/index.js：共享层直接复用（uitree/locate/cache/png/poll/errors），
// 平台知识（Playwright/a11y/URL 语义）收敛在本目录四个模块。
// 明确不做（设计 §7）：tapEachRow 响亮报错；netSetProfile 预期降级 ok:false，
// netStatus 守契约形状 {profile:'unknown'}（与 Android 无 net 脚本设备同口径）；
// Android 专有附加方法（getProp/getProps/dumpsysPackage/packageVersion/pmGrant/readSms）不实现
// （undefined），消费方 device-facts.js 已用 typeof === 'function' 探测降级。

import { writeFile } from 'node:fs/promises';
import { createBrowser, DEFAULT_VIEWPORT } from './browser.js';
import { extractTree } from './tree.js';
import * as action from './action.js';
import * as state from './state.js';
import { TreeCache } from '../cache.js';
import { flattenNodes, isZeroAreaBounds } from '../uitree.js';
import { createLocator, matchSelector, matchNodeSelector as matchNode } from '../locate.js';

/** launch/terminate 后导航的默认超时（毫秒） */
const NAV_TIMEOUT_MS = 30_000;
/** dumpTree 未显式传 timeoutMs 时的硬上限（防 busy 页面单次 dump 无限阻塞） */
const DEFAULT_DUMP_BUDGET_MS = 8_000;
/** screencap 默认超时（与 Android adb DEFAULT_TIMEOUTS.screencap=15000 同口径） */
const DEFAULT_SCREENCAP_TIMEOUT_MS = 15_000;
/** readText 等值 MISS 后的包含兜底：识别 text=xx（可带 #index=N 后缀） */
const TEXT_EQUALS_SELECTOR_PATTERN = /^text=(.+?)(?:#index=\d+)?$/;
/** 弱网降级文案（与无 net 脚本的 Android 设备同口径，README 已有先例） */
const NET_UNSUPPORTED_ERROR = 'web 平台暂不支持弱网档位';

function errorMessage(error) {
  return String(error?.message ?? error);
}

/**
 * selector 前缀归一（历史兼容层）：共享 parseTarget/matchNodeSelector 已统一认
 * resourceId= 驼峰（locate.js parseTarget，跨端 DSL 分叉已在共享层修复），本函数不再是
 * 正确性必需——保留为幂等归一（resourceId=→id=），既有调用点与测试零改。
 */
export function normalizeSelector(selector) {
  const s = String(selector ?? '');
  if (/^resourceId=/i.test(s)) return `id=${s.slice('resourceId='.length)}`;
  // within=<scope>::<inner> 两段各自归一
  const prefix = 'within=';
  if (s.startsWith(prefix)) {
    const index = s.indexOf('::', prefix.length);
    if (index > prefix.length) {
      const scope = s.slice(prefix.length, index);
      const inner = s.slice(index + 2);
      if (inner) return `within=${normalizeSelector(scope)}::${normalizeSelector(inner)}`;
    }
  }
  return s;
}

/**
 * readText：共享 selector 语法在 UiNode[] 上求值后取 text（零模型调用）。
 * 严格匹配 MISS 后走包含兜底（与 Android readTextFromTree 同口径）。
 */
async function readTextFromTree(dumpTree, selector) {
  try {
    const normalized = normalizeSelector(selector);
    const tree = await dumpTree();
    const flatNodes = flattenNodes(tree.nodes);
    const matched = matchSelector(flatNodes, normalized);
    if (matched) return { ok: true, value: matched.value, error: null };
    const equalsMatch = TEXT_EQUALS_SELECTOR_PATTERN.exec(normalized);
    if (equalsMatch) {
      const needle = equalsMatch[1];
      const node = flatNodes.find((candidate) =>
        String(candidate.text || '').includes(needle) || String(candidate.contentDesc || '').includes(needle));
      if (node) return { ok: true, value: node.text || node.contentDesc || '', error: null, strategy: 'contains-fallback' };
    }
    return { ok: false, value: null, error: `未匹配: ${selector}` };
  } catch (error) {
    return { ok: false, value: null, error: errorMessage(error) };
  }
}

/** goto 成功后观察客户端重定向的窗口（毫秒），语义见 launchUrl */
const LAUNCH_REDIRECT_OBSERVE_MS = 1_800;

/**
 * launch：appId 即 URL，page.goto。包名白名单校验替换为 URL 协议校验（http/https）。
 * goto 成功后短暂观察客户端重定向（实证：掘金 /hot/articles 未登录时 SSR 200 含锚点，
 * 但 user/get 返回 data:null 后 ~140ms 客户端 JS 跳回首页）——
 * 若落地 URL 已离开请求目标，ok:true 附 warning 如实告知（launch 语义=导航送达，
 * 站点登录墙/路由守卫属页面行为，不静默吞掉也不擅自判失败）。
 */
async function launchUrl(page, url, navTimeoutMs = NAV_TIMEOUT_MS) {
  try {
    const trimmed = String(url ?? '').trim();
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, error: `launch 需要 http/https URL: "${trimmed}"` };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: `launch 仅支持 http/https 协议: "${trimmed}"（当前 ${parsed.protocol}）` };
    }
    await page.goto(trimmed, { timeout: navTimeoutMs, waitUntil: 'domcontentloaded' });
    // 观察窗内轮询落地 URL：客户端重定向多发生在 1-2s 内（实证 1690ms），
    // 提前发现即返回，不空等满窗口；未离开目标则等满窗口再确认。
    const deadline = Date.now() + LAUNCH_REDIRECT_OBSERVE_MS;
    let landed = page.url();
    while (Date.now() < deadline) {
      await page.waitForTimeout(150);
      landed = page.url();
      if (!samePageTarget(landed, trimmed)) break;
    }
    if (!samePageTarget(landed, trimmed)) {
      return { ok: true, error: null, warning: `页面被站点重定向: 请求 ${trimmed} → 落地 ${landed}（可能需登录或触发路由守卫，后续定位将在落地页进行）` };
    }
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/**
 * 落地 URL 与请求目标是否同一页面：origin+pathname 全等（忽略 hash/查询参数差异——
 * 站点常追加 tracking 参数，不算离开目标；pathname 变了才是重定向）。
 */
function samePageTarget(landedUrl, requestedUrl) {
  try {
    const landed = new URL(landedUrl);
    const requested = new URL(requestedUrl);
    return landed.origin === requested.origin && landed.pathname === requested.pathname;
  } catch {
    return landedUrl === requestedUrl;
  }
}

/**
 * scrollUntil：小步 wheel + 每步树检可见才停（复用共享 poll 语义，抗过冲）。
 * 任一匹配节点在屏可见即 found；到底仍未见 → found=false 由调用方判定。
 */
async function scrollUntilImpl({ getSize, dumpTree, scroll }, selector, { direction = 'down', max = action.DEFAULT_SCROLL_UNTIL_MAX, distancePct = action.DEFAULT_SCROLL_UNTIL_DISTANCE_PCT } = {}) {
  const result = { scrolls: 0, found: false, changed: false, error: null };
  if (!selector) { result.error = 'scrollUntil 需要 selector'; return result; }
  const normalizedSelector = normalizeSelector(selector);
  const size = await getSize().catch(() => null);
  for (let stepIndex = 0; stepIndex < max; stepIndex++) {
    let flatNodes = [];
    try {
      flatNodes = flattenNodes((await dumpTree({ fresh: true })).nodes);
    } catch (error) {
      result.error = `dump 失败: ${errorMessage(error)}`;
      return result;
    }
    const isVisibleTarget = (node) => matchNode(node, normalizedSelector)
      && !isZeroAreaBounds(node)
      && (!size || (node.center[0] >= 0 && node.center[0] <= size.w && node.center[1] >= 0 && node.center[1] <= size.h));
    if (flatNodes.some(isVisibleTarget)) { result.found = true; return result; }
    const scrollResult = await scroll(direction, { max: 1, stopWhenNoChange: true, distancePct });
    result.scrolls++;
    result.changed = result.changed || scrollResult.changed;
    if (!scrollResult.changed) return result;
  }
  return result;
}

/**
 * 创建 Web 设备门面。
 * @param {object} opts - { mode='launch', cdpUrl=null, headless=true, viewport, timeouts, probeFile, missDumpDir, playwright }
 *   timeouts：契约 §1.1 入口参数，web 侧消费三个键（与 Android DEFAULT_TIMEOUTS 同名语义对齐）：
 *     dump → 单次 dumpTree 默认预算（缺省 8000ms）；command → launch/terminate 导航超时（缺省 30000ms）；
 *     screencap → page.screenshot 超时（缺省 15000ms，与 Android adb screencap 同口径）。
 *   playwright 仅测试注入用；契约入口透传 CLI 的 probeFile/missDumpDir。
 * @returns {Promise<object>} 设备门面（契约 §1.1 方法集）
 */
export async function createDevice({ mode = 'launch', cdpUrl = null, headless = true, viewport = DEFAULT_VIEWPORT, timeouts = {}, probeFile = null, missDumpDir = null, playwright = null, page: injectedPage = null, browserSession = null, uploadAllowRoots = null } = {}) {
  // 支持外部注入 page / browserSession：胶水层要在同一个浏览器实例上做 token 注入、
  // API bootstrap 与文件上传，另起浏览器会丢登录态。
  // 生命周期所有权：只有「自己创建」的会话才由 close() 关闭。注入的 browserSession
  // （或可推导出会话的注入 page）由注入方接管——否则关掉任意 device 会杀掉共享浏览器
  // 与登录态。
  //
  // page 与 browserSession 必须属于同一个浏览器：只注入 page 时用
  // page.context().browser() 推导会话；两者都给则要求 page 与 session.page 同源，
  // 防止「page 属 A、browser 属 B」的错配。
  let session;
  let ownsSession = false;
  if (browserSession) {
    if (injectedPage && browserSession.page && injectedPage !== browserSession.page) {
      throw new Error('createDevice：注入的 page 与 browserSession.page 不一致（分属不同浏览器），请传入同一浏览器的 page 与 session');
    }
    session = browserSession;
  } else if (injectedPage) {
    let derived = null;
    try {
      const context = injectedPage.context?.();
      if (context?.browser?.()) derived = { browser: context.browser(), context, page: injectedPage, close: async () => {} };
    } catch { /* 推导失败按错配处理 */ }
    if (!derived) throw new Error('createDevice：仅注入 page 时无法推导所属 browser/context，请成对传入 page 与 browserSession');
    session = derived;
  } else {
    session = await createBrowser({ mode, cdpUrl, headless, viewport, playwright });
    ownsSession = true;
  }
  const initialPage = injectedPage ?? session.page;
  // —— 多标签（2026-12-31 能力补齐）：门面所有方法操作「活动页」activePage ——
  // context.pages() 包含 target=_blank / window.open 打开的新页；activatePage 切换活动页。
  // 初始活动页 = 注入页或会话首页；launch/terminate 始终作用于活动页。
  let activePage = initialPage;
  const getActivePage = () => activePage;
  // 追踪已见 page：用于 listPages 的顺序索引（context.pages() 的顺序可能随关闭变化，统一按此列表）。
  const knownPages = [initialPage];
  const rememberPage = (p) => { if (p && !knownPages.includes(p)) knownPages.push(p); };
  const dumpBudgetMs = Number(timeouts.dump) > 0 ? Number(timeouts.dump) : DEFAULT_DUMP_BUDGET_MS;
  const navTimeoutMs = Number(timeouts.command) > 0 ? Number(timeouts.command) : NAV_TIMEOUT_MS;
  const screencapTimeoutMs = Number(timeouts.screencap) > 0 ? Number(timeouts.screencap) : DEFAULT_SCREENCAP_TIMEOUT_MS;

  const cache = new TreeCache();
  const vlmCache = new Map();
  // screenSize 会话级缓存（viewport 固定，首次读后不再往返；setViewport 后失效）
  let cachedSize = null;
  const getSize = async () => {
    if (!cachedSize) cachedSize = await state.screenSize({ page: activePage, viewport: session.viewport });
    return cachedSize;
  };

  // —— dialog 策略窗口（2026-12-31 能力补齐）——
  // Playwright 默认自动 dismiss；若 handler 只记录不处理会阻塞 mouse.click / ariaSnapshot /
  // evaluate / screenshot（实测 2-4s 超时）。所以 handler 必须**同步按预置策略立即处理**：
  // dialogPolicy() 设定下一次 dialog 的策略（一次性，用掉即复位 dismiss），handler 收到事件
  // 时立即 accept/dismiss 并把记录入 dialogs[]。无策略时保持默认 dismiss（零行为变化）。
  let nextDialogPolicy = null; // { action: 'accept'|'dismiss', promptText?: string }
  const dialogs = [];
  const DIALOG_HISTORY_MAX = 50;
  const handleDialog = (dialog) => {
    const rec = { type: dialog.type(), message: dialog.message(), defaultValue: dialog.defaultValue?.() ?? null, handled: 'dismiss', at: Date.now() };
    const policy = nextDialogPolicy;
    nextDialogPolicy = null;
    const done = (action) => {
      rec.handled = action;
      dialogs.push(rec);
      if (dialogs.length > DIALOG_HISTORY_MAX) dialogs.shift();
    };
    try {
      if (policy?.action === 'accept') {
        const promptText = policy.promptText ?? undefined;
        dialog.accept(promptText).then(() => done('accept')).catch(() => done('dismiss'));
      } else {
        dialog.dismiss().then(() => done('dismiss')).catch(() => done('dismiss'));
      }
    } catch { done('dismiss'); }
  };
  const attachPageHandlers = (p) => {
    try { p.on('dialog', handleDialog); } catch { /* 注入页可能不支持 on */ }
    try {
      p.on('download', (download) => {
        downloads.push(download);
      });
    } catch { /* 注入页可能不支持 on */ }
  };
  // —— 下载队列（2026-12-31 能力补齐）——
  const downloads = [];
  // downloadCursor：已被 waitForDownload 消费的下载数量。缺省 index 的 wait 语义 =
  // 取「最早尚未消费的下载」（已入队就直接返回，不傻等下一个）——点击下载链接后事件
  // 可能先于 wait 调用到达（实测：tap 后 ~50ms 事件就到）。
  let downloadCursor = 0;
  // context.on('page')：新标签（target=_blank / window.open / context.newPage）出现时登记并挂 handler。
  try {
    session.context.on('page', (p) => { rememberPage(p); attachPageHandlers(p); });
  } catch { /* 注入 session 可能无 context.on */ }

  // —— 网络 mock（2026-12-31 能力补齐）：pattern → handler 记录 ——
  const routes = new Map(); // pattern -> handler（供 unroute/listRoutes）

  // 给初始页挂 handler（dialog/download）
  attachPageHandlers(initialPage);

  async function dumpTree({ fresh = false, timeoutMs = null } = {}) {
    if (!fresh) {
      const hit = cache.peek();
      if (hit) {
        cache.recordHit();
        return { nodes: hit.nodes, hash: hit.hash, dumpMs: 0, fromCache: true, cachedAt: hit.ts };
      }
    }
    cache.recordMiss();
    const startedAt = Date.now();
    const { nodes, hash } = await extractTree(activePage, { timeoutMs: timeoutMs != null ? Math.max(1, timeoutMs) : dumpBudgetMs });
    const dumpMs = Date.now() - startedAt;
    cache.recordDump();
    if (!nodes.length) throw new Error('a11y 快照为空：页面未加载或渲染器不可用');
    cache.set({ nodes, hash });
    return { nodes, hash, dumpMs, fromCache: false };
  }

  function beforeAction() {
    cache.markDirty(); // 动作后强制下次 dump 取新树（§5.0.6 R1）
  }
  function invalidateTreeBaseline() {
    cache.invalidate(); // 换页（launch/terminate）旧树作废，下次 dump 必取新树
  }

  const screencap = async () => {
    const buffer = await activePage.screenshot({ type: 'png', timeout: screencapTimeoutMs });
    let size = null;
    try { size = await getSize(); } catch { size = null; }
    return { buffer, size };
  };

  const locateRaw = createLocator({
    getTree: dumpTree,
    getSize,
    // runVlmFallback 把 screencap() 返回值原样当 PNG Buffer 传 vlm（locate.js runVlmFallback），
    // 此处解包 .buffer（与 Android 门面 createLocator 注入的 screen.screencap 同口径）；
    // device.screencap 契约形状 {buffer,size} 不变（tools/recorder 消费 .buffer）。
    screencap: async () => (await screencap()).buffer,
    vlmCache,
    missDumpDir,
    ...(probeFile ? { probeFile } : {}),
  });
  // 门面入口归一 resourceId= → id=（与 readText/waitFor*/scrollUntil 同一 DSL 口径）
  const locate = (target, opts = {}) => locateRaw(normalizeSelector(target), opts);

  const device = {
    serial: null, // Web 无设备序列号概念（run.json device.serial 落 null）
    platform: 'web', // 自报平台（recorder snapshotDevice → run.json device.platform → 报告 deviceType）
    // —— 感知 ——
    screencap,
    dumpTree,
    locate,
    vlmCache, // 暴露 VLM 接地缓存：批量预取接地写入此 Map（键 tree.hash::target）
    async readText(selector) {
      return readTextFromTree(dumpTree, selector);
    },
    // screen_diff 语义是「现在和上一次画面比」：必须 fresh 取树。TreeCache 的 4s TTL
    // 会把刚发生的勾选/弹窗变化吞掉，返回陈旧 hash 让 changed 误判为 false
    // （与 android dumpTree({fresh:true}) / miniprogram screenDiffHash 同口径）。
    async screenDiffHash() {
      return (await dumpTree({ fresh: true })).hash;
    },

    // —— 操作 ——（动作成功后一律 markDirty；tap 响应判定走 §5.4.3 延迟确认，不即时 dump）
    async tap(bounds) {
      const result = await action.tap({ page: activePage, getSize }, bounds);
      if (result.ok) beforeAction();
      return result;
    },
    async longPress(bounds, durationMs = action.DEFAULT_LONG_PRESS_DURATION_MS) {
      const result = await action.longPress(activePage, bounds, durationMs, getSize);
      if (result.ok) beforeAction();
      return result;
    },
    async inputText(bounds, text, { clear = true } = {}) {
      // 置脏按「动作已发出」判定（对齐 Android inputTextImpl）：click 发出即置脏，
      // 回读失败/焦点异常时页面也可能已变，不得因 ok:false 跳过。
      const result = await action.inputText({ page: activePage, getSize, onActionSent: beforeAction }, bounds, text, { clear });
      return result;
    },
    async swipe(from, to, { durationMs = action.DEFAULT_SWIPE_DURATION_MS } = {}) {
      const result = await action.swipe(activePage, from, to, { durationMs }, getSize);
      if (result.ok) beforeAction();
      return result;
    },
    // 变化判定用树 hash（禁止截图 hash，§5.0.1）；Web a11y 快照 ~100ms 级，无需像素快通道
    async scroll(direction, { max = action.DEFAULT_SCROLL_MAX, stopWhenNoChange = true, distancePct = null } = {}) {
      const result = await action.scroll({ page: activePage, getSize, dumpTree }, direction, { max, stopWhenNoChange, distancePct });
      beforeAction();
      return result;
    },
    async scrollUntil(selector, { direction = 'down', max = action.DEFAULT_SCROLL_UNTIL_MAX, distancePct = action.DEFAULT_SCROLL_UNTIL_DISTANCE_PCT } = {}) {
      return scrollUntilImpl(
        { getSize, dumpTree, scroll: (dir, options) => device.scroll(dir, options) },
        selector, { direction, max, distancePct },
      );
    },
    // 首期明确不做（设计 §7）：逐行作答引擎依赖 Android 列表控件语义。响亮报错，不静默。
    async tapEachRow() {
      throw new Error('web 平台暂不支持 tapEachRow：逐行作答引擎依赖 Android 列表控件语义（设计 §7 明确不做清单）');
    },
    async key(name, opts = {}) {
      const result = await action.key(activePage, name, opts);
      if (result.ok) beforeAction();
      return result;
    },
    async launch(appId) {
      const result = await launchUrl(activePage, appId, navTimeoutMs);
      // 仅导航成功才作废基线/置脏（对齐 Android launchAppImpl：命令发出后才动缓存）；
      // goto 失败页面未变，丢缓存只会多付一次 dump。
      if (result.ok) {
        invalidateTreeBaseline();
        beforeAction();
      }
      return result;
    },
    // terminate：goto about:blank（保持 page 句柄有效，后续 launch 可复用）。
    // 不 close page：close 后门面句柄失效，与 Android terminate 后设备仍可用语义对齐。
    // 契约 §1.1 签名 terminate(packageName)：web 语义映射为「把页面导到空白页」，
    // packageName 入参保留（调用方按契约传 URL/origin），当前单 page 会话不区分子目标。
    async terminate(_packageName) {
      try {
        await activePage.goto('about:blank', { timeout: navTimeoutMs });
        invalidateTreeBaseline();
        beforeAction();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },

    // —— 环境 ——
    async foreground() {
      return state.foreground(activePage);
    },
    async screenSize() {
      return getSize();
    },
    // 契约 §1.1 签名 processAlive(packageName)：web 语义映射为「页面存活」。
    // 跨平台语义分叉声明（设计 §9）：terminate 后 about:blank 页面仍活恒 true，
    // 与 Android 杀进程后 false 相反——web 无进程概念，调用方按平台理解。
    async processAlive(_packageName) {
      return state.processAlive(activePage);
    },
    async waitIdle({ quiet = state.DEFAULT_WAIT_IDLE_QUIET, intervalMs = state.DEFAULT_POLL_INTERVAL_MS, timeoutMs = state.DEFAULT_WAIT_TIMEOUT_MS } = {}) {
      return state.waitIdle({ quiet, intervalMs, timeoutMs }, dumpTree);
    },
    async waitForElement(selector, { timeoutMs = state.DEFAULT_WAIT_TIMEOUT_MS, intervalMs = state.DEFAULT_POLL_INTERVAL_MS } = {}) {
      return state.waitForElement(normalizeSelector(selector), { timeoutMs, intervalMs }, { dumpTree, getSize });
    },
    async waitForAnyElement(selectors, { timeoutMs = state.DEFAULT_WAIT_TIMEOUT_MS, intervalMs = state.DEFAULT_POLL_INTERVAL_MS } = {}) {
      const normalized = (Array.isArray(selectors) ? selectors : [selectors]).map(normalizeSelector);
      return state.waitForAnyElement(normalized, { timeoutMs, intervalMs }, { dumpTree, getSize });
    },
    async assertNoCrash(expectedPackage) {
      return state.assertNoCrash(activePage, expectedPackage);
    },
    // 预期降级（设计 §3 表）：netSetProfile ok:false；netStatus 守契约形状 {profile}，
    // 'unknown' 与 Android 无 net 脚本设备同口径（android/net-profile.js），
    // cli/device-facts.js 对非 NET_PROFILES 值判 netSupported=false 属预期降级。
    // 契约 §1.1 签名 netSetProfile(name)：入参保留，web 恒预期降级 ok:false。
    async netSetProfile(_name) {
      return { ok: false, profile: null, error: NET_UNSUPPORTED_ERROR };
    },
    async netStatus() {
      return { profile: 'unknown' };
    },

    // —— 缓存与取证 ——
    markDirty() {
      cache.markDirty();
    },
    invalidateCache() {
      cache.invalidate();
      vlmCache.clear();
    },
    cacheStats() {
      return cache.stats();
    },
    cachePeek() {
      return cache.peek();
    },
    // dumpToFile：落 UiNode[] JSON（Android 落 XML，形状由平台定，取证语义一致）
    async dumpToFile(path) {
      const tree = await dumpTree({ fresh: true });
      await writeFile(path, JSON.stringify({ hash: tree.hash, nodes: tree.nodes }, null, 2), 'utf8');
      return path;
    },
    async close() {
      // 只关闭自己创建的会话：注入的浏览器/会话归注入方所有，
      // 在此关闭会杀掉共享浏览器与登录态（其它 device 随之失效）。
      if (ownsSession) await session.close();
    },

    // —— 附加（非契约方法）——
    // browserFacts：CLI device-facts web 分支采集用（设计 §5.2），返回浏览器事实三元组
    async browserFacts() {
      try {
        const info = await activePage.evaluate(() => ({ userAgent: navigator.userAgent }));
        return {
          browserVersion: session.browser.version(),
          viewport: await getSize(),
          userAgent: info.userAgent,
        };
      } catch {
        return { browserVersion: null, viewport: cachedSize, userAgent: null };
      }
    },
    // uploadFile：给文件输入控件塞本地文件（Playwright setInputFiles），
    // 原生选择框 VLM 点不到。返回 {ok, error, fileName}，与其它动作方法同形。
    // 文件路径受 uploadAllowRoots 约束，未配置时只允许工作区内的相对路径（见 action.constrainFilePath）。
    async uploadFile(selectors, filePath) {
      const { ok, error, fileName } = await action.upload.apply(selectors, filePath, activePage, { allowRoots: uploadAllowRoots });
      if (ok) beforeAction();
      return { ok, error, fileName };
    },
    // uploadFiles：多文件一次性设置（2027-01 评审 C4）。逐次 uploadFile 是替换语义，
    // 多文件会只剩最后一个——必须把数组一次交给 setInputFiles。
    async uploadFiles(selectors, filePaths) {
      const { ok, error, fileName, fileNames } = await action.upload.apply(selectors, filePaths, activePage, { allowRoots: uploadAllowRoots });
      if (ok) beforeAction();
      return { ok, error, fileName, fileNames };
    },

    // —— Web 能力补齐（2026-12-31）——
    // hover：鼠标悬停到 bounds 中心（hover 菜单/tooltip 常需悬停才进 a11y 树）。
    async hover(bounds) {
      const startedAt = Date.now();
      try {
        const [x, y] = await (await import('../point.js')).resolvePoint(bounds, await getSize());
        await activePage.mouse.move(x, y);
        beforeAction();
        return { ok: true, latencyMs: Date.now() - startedAt, error: null };
      } catch (error) {
        return { ok: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
      }
    },
    // dialog：设定下一次原生 alert/confirm/prompt 的处理策略（一次性；用掉即复位 dismiss）。
    // 必须先设后触发（handler 在事件到来时同步按策略 accept/dismiss，否则会阻塞 click/截图/树）。
    // action: 'accept'|'dismiss'|'auto'（auto=清空策略回到默认 dismiss）；promptText 仅 prompt 用。
    async dialogPolicy(policy = {}) {
      const action = String(policy?.action ?? 'auto').toLowerCase();
      if (action === 'auto' || action === 'reset' || action === '') {
        nextDialogPolicy = null;
        return { ok: true, policy: null };
      }
      if (action !== 'accept' && action !== 'dismiss') {
        return { ok: false, error: `未知 dialog 策略: ${action}（可用: accept/dismiss/auto）` };
      }
      nextDialogPolicy = { action, ...(policy.promptText != null ? { promptText: String(policy.promptText) } : {}) };
      return { ok: true, policy: { action, promptText: nextDialogPolicy.promptText ?? null } };
    },
    async listDialogs() {
      return { ok: true, dialogs: dialogs.map((d) => ({ ...d })) };
    },
    // listPages / activatePage / closePage：多标签（target=_blank / window.open 打开的新页）。
    async listPages() {
      const pagesList = knownPages.filter((p) => p && !(typeof p.isClosed === 'function' ? p.isClosed() : false));
      const out = [];
      for (let i = 0; i < pagesList.length; i++) {
        let url = null;
        let title = null;
        try { url = pagesList[i].url(); } catch { /* 页已销毁 */ }
        try { title = await pagesList[i].title(); } catch { /* ignore */ }
        out.push({ index: i, url, title, active: pagesList[i] === activePage });
      }
      return { ok: true, pages: out };
    },
    async activatePage(index) {
      const pagesList = knownPages.filter((p) => p && !(typeof p.isClosed === 'function' ? p.isClosed() : false));
      const idx = Number(index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= pagesList.length) {
        return { ok: false, error: `无效的标签索引: ${index}（共 ${pagesList.length} 个标签，索引从 0 开始）` };
      }
      activePage = pagesList[idx];
      cachedSize = null; // 每个 page 的 viewport 可能不同（setViewport 按 page 生效）→ 重读
      try { await activePage.bringToFront(); } catch { /* 某些环境无 bringToFront */ }
      invalidateTreeBaseline();
      return { ok: true, index: idx, url: activePage.url() };
    },
    async closePage(index) {
      const pagesList = knownPages.filter((p) => p && !(typeof p.isClosed === 'function' ? p.isClosed() : false));
      if (pagesList.length <= 1) return { ok: false, error: '不能关闭最后一个标签页' };
      const idx = index == null ? pagesList.indexOf(activePage) : Number(index);
      const target = pagesList[idx];
      if (!target) return { ok: false, error: `无效的标签索引: ${index}` };
      try { await target.close(); } catch (error) { return { ok: false, error: errorMessage(error) }; }
      const i = knownPages.indexOf(target);
      if (i >= 0) knownPages.splice(i, 1);
      if (target === activePage) {
        const rest = knownPages.filter((p) => p && !(typeof p.isClosed === 'function' ? p.isClosed() : false));
        activePage = rest[0] ?? initialPage;
        cachedSize = null;
        try { await activePage.bringToFront(); } catch { /* ignore */ }
      }
      invalidateTreeBaseline();
      return { ok: true, closed: idx, activeUrl: activePage.url() };
    },
    // listFrames：iframe 诊断（节点 bounds 已由 tree 层换算为主文档坐标，定位/点击无需切帧）。
    async listFrames() {
      const out = [];
      const walk = (frame, depth) => {
        let isMain = false;
        try { isMain = frame === activePage.mainFrame(); } catch { /* ignore */ }
        out.push({ index: out.length, url: frame.url(), name: frame.name?.() ?? '', depth, main: isMain });
        for (const child of frame.childFrames?.() ?? []) walk(child, depth + 1);
      };
      try { walk(activePage.mainFrame(), 0); } catch (error) { return { ok: false, error: errorMessage(error), frames: [] }; }
      return { ok: true, frames: out };
    },
    // 下载：context 已设 acceptDownloads（browser.js）。download 事件到达后入队列。
    // 缺省 index：取「最早尚未消费的下载」（已入队直接返回——点击下载链接后事件
    // 可能先于 wait 调用到达）；消费后游标前移。显式 index：取该序号（不移动游标）。
    async waitForDownload({ timeoutMs = 10_000, index = null } = {}) {
      const startedAt = Date.now();
      const deadline = startedAt + Math.max(1, Number(timeoutMs) || 10_000);
      const targetIndex = index == null ? downloadCursor : Number(index);
      while (Date.now() < deadline) {
        if (downloads.length > targetIndex) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (downloads.length <= targetIndex) {
        return { ok: false, error: `等待下载超时（${timeoutMs}ms 内未收到 download 事件）`, downloads: downloads.length };
      }
      const d = downloads[targetIndex];
      if (index == null) downloadCursor = targetIndex + 1;
      let path = null;
      let failure = null;
      try { path = await d.path(); } catch (error) { failure = errorMessage(error); }
      let size = null;
      if (path) { try { size = (await import('node:fs')).statSync(path).size; } catch { /* ignore */ } }
      return { ok: true, fileName: d.suggestedFilename?.() ?? null, path, url: d.url?.() ?? null, size, error: failure };
    },
    async listDownloads() {
      const out = [];
      for (const d of downloads) {
        let path = null;
        try { path = await d.path(); } catch { /* ignore */ }
        out.push({ fileName: d.suggestedFilename?.() ?? null, url: d.url?.() ?? null, path });
      }
      return { ok: true, downloads: out };
    },
    // saveDownload：把第 index 个（缺省最近一个）下载另存到 destPath（路径由工具层约束到 run 目录）。
    async saveDownload(destPath, { index = null } = {}) {
      const idx = index == null ? downloads.length - 1 : Number(index);
      const d = downloads[idx];
      if (!d) return { ok: false, error: `没有可保存的下载（共 ${downloads.length} 个）` };
      try {
        await d.saveAs(destPath);
        return { ok: true, path: destPath, fileName: d.suggestedFilename?.() ?? null };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    // setViewport：响应式视口切换（桌面/平板/手机）；刷新 screenSize 缓存与后续截图。
    async setViewport({ width, height } = {}) {
      const w = Number(width);
      const h = Number(height);
      if (!Number.isFinite(w) || !Number.isFinite(h) || w < 200 || h < 200 || w > 4096 || h > 4096) {
        return { ok: false, error: `视口尺寸非法: ${width}x${height}（宽高 200-4096 的整数）` };
      }
      try {
        await activePage.setViewportSize({ width: Math.round(w), height: Math.round(h) });
        cachedSize = { w: Math.round(w), h: Math.round(h) };
        beforeAction();
        return { ok: true, viewport: { ...cachedSize } };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    // route：网络 mock。action='fulfill' 用 status/body/headers 应答（body 对象自动 JSON）；
    // action='abort' 直接中断请求；action='clear' 清空（pattern 缺省清全部）。
    // 作用域（2027-01 评审 I1）：改用 context.route/unroute——跨标签生效，避免
    // "在 page1 挂 mock、切到 page2 后再 clear 却清不到 page1" 的错位。
    async route({ pattern, action = 'fulfill', status = 200, body = null, headers = null, contentType = null, delayMs = 0 } = {}) {
      const pat = String(pattern ?? '').trim();
      if (!pat) return { ok: false, error: 'route 需要 url pattern（Playwright glob 语法，如 **/api/users）' };
      if (action === 'clear') {
        try {
          if (pat === '*') { for (const p of routes.keys()) await session.context.unroute(p); routes.clear(); }
          else { await session.context.unroute(pat); routes.delete(pat); }
          return { ok: true, cleared: pat };
        } catch (error) { return { ok: false, error: errorMessage(error) }; }
      }
      try {
        if (routes.has(pat)) { await session.context.unroute(pat); routes.delete(pat); }
        const handler = async (routeObj) => {
          if (Number(delayMs) > 0) await new Promise((r) => setTimeout(r, Number(delayMs)));
          try {
            if (action === 'abort') { await routeObj.abort(); return; }
            const isObj = body != null && typeof body === 'object';
            const payload = isObj ? JSON.stringify(body) : (body == null ? '' : String(body));
            const respHeaders = { ...(headers && typeof headers === 'object' ? headers : {}) };
            const ct = contentType ?? (isObj ? 'application/json' : 'text/plain');
            if (ct && !Object.keys(respHeaders).some((k) => k.toLowerCase() === 'content-type')) respHeaders['content-type'] = ct;
            await routeObj.fulfill({ status: Number(status) || 200, headers: respHeaders, body: payload });
          } catch { /* 页面已关闭等 */ }
        };
        await session.context.route(pat, handler);
        routes.set(pat, { action, status, contentType, delayMs, at: Date.now() });
        return { ok: true, pattern: pat, rule: routes.get(pat) };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    async listRoutes() {
      return { ok: true, routes: Array.from(routes.entries()).map(([pattern, rule]) => ({ pattern, ...rule })) };
    },
    // storage_state：登录态复用（cookies + localStorage）。
    // save：context.storageState({path}) 写标准状态文件（含 httpOnly/secure/sameSite 补全）；
    // load：context.setStorageState(state) 一次性替换 cookies + localStorage（Playwright 1.65.1
    //   实测）：同一页不 reload 立即生效，新标签页自动继承，无需 addInitScript 注入。
    // clear：setStorageState({cookies:[],origins:[]}) 清空所有（含新标签页，无需 __omniStorageOff 标记）。
    // 路径由工具层约束（防任意写/读）。
    async saveStorageState(filePath) {
      try {
        await session.context.storageState({ path: filePath });
        return { ok: true, path: filePath };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    async loadStorageState(filePath) {
      try {
        const { readFileSync } = await import('node:fs');
        const state = JSON.parse(readFileSync(filePath, 'utf8'));
        if (Array.isArray(state.cookies) && state.cookies.length) {
          // setStorageState 要求 cookies 补齐 domain/path/expires/httpOnly/secure/sameSite
          // （context.storageState() 输出的格式），直接透传；缺 cookie 时 origins 为空数组或
          // localStorage 条目。旧文件可能是缺字段的裸格式——兜底补齐默认值。
          const cookies = state.cookies.map((c) => ({
            name: c.name, value: c.value, domain: c.domain || '',
            path: c.path || '/', expires: c.expires ?? -1, httpOnly: Boolean(c.httpOnly),
            secure: Boolean(c.secure), sameSite: c.sameSite || 'Lax',
          }));
          await session.context.setStorageState({ cookies, origins: Array.isArray(state.origins) ? state.origins : [] });
          return { ok: true, path: filePath, cookies, origins: Array.isArray(state.origins) ? state.origins.length : 0 };
        }
        if (Array.isArray(state.origins) && state.origins.length) {
          await session.context.setStorageState({ cookies: [], origins: state.origins });
          return { ok: true, path: filePath, cookies: 0, origins: state.origins.length };
        }
        await session.context.setStorageState({ cookies: [], origins: [] });
        return { ok: true, path: filePath, cookies: 0, origins: 0 };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    // clearStorageState：清空 cookies + localStorage/sessionStorage（含新标签页）。
    // 替代方案：context.setStorageState({cookies:[],origins:[]})——Playwright 1.65.1
    // 实测：同一页不 reload 立即清空，新标签页也拿不到旧状态；无需 __omniStorageOff 标记
    // （旧 addInitScript 注入方案被整个替换，见 C5 修复）。
    async clearStorageState() {
      try {
        await session.context.setStorageState({ cookies: [], origins: [] });
        return { ok: true, cleared: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    // 暴露原生 page：**内部胶水 API**（非契约、无稳定性承诺）。仅供同进程胶水层做
    // token 抓取、API 拦截、上传回执等页面级操作；调用方自行承担越权操作与生命周期责任。
    getPage: () => activePage,
  };

  return device;
}