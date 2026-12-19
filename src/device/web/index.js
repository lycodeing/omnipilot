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
  const page = injectedPage ?? session.page;
  const dumpBudgetMs = Number(timeouts.dump) > 0 ? Number(timeouts.dump) : DEFAULT_DUMP_BUDGET_MS;
  const navTimeoutMs = Number(timeouts.command) > 0 ? Number(timeouts.command) : NAV_TIMEOUT_MS;
  const screencapTimeoutMs = Number(timeouts.screencap) > 0 ? Number(timeouts.screencap) : DEFAULT_SCREENCAP_TIMEOUT_MS;

  const cache = new TreeCache();
  const vlmCache = new Map();
  // screenSize 会话级缓存（viewport 固定，首次读后不再往返）
  let cachedSize = null;
  const getSize = async () => {
    if (!cachedSize) cachedSize = await state.screenSize(session);
    return cachedSize;
  };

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
    const { nodes, hash } = await extractTree(page, { timeoutMs: timeoutMs != null ? Math.max(1, timeoutMs) : dumpBudgetMs });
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
    const buffer = await page.screenshot({ type: 'png', timeout: screencapTimeoutMs });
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
      const result = await action.tap({ page, getSize }, bounds);
      if (result.ok) beforeAction();
      return result;
    },
    async longPress(bounds, durationMs = action.DEFAULT_LONG_PRESS_DURATION_MS) {
      const result = await action.longPress(page, bounds, durationMs, getSize);
      if (result.ok) beforeAction();
      return result;
    },
    async inputText(bounds, text, { clear = true } = {}) {
      // 置脏按「动作已发出」判定（对齐 Android inputTextImpl）：click 发出即置脏，
      // 回读失败/焦点异常时页面也可能已变，不得因 ok:false 跳过。
      const result = await action.inputText({ page, getSize, onActionSent: beforeAction }, bounds, text, { clear });
      return result;
    },
    async swipe(from, to, { durationMs = action.DEFAULT_SWIPE_DURATION_MS } = {}) {
      const result = await action.swipe(page, from, to, { durationMs }, getSize);
      if (result.ok) beforeAction();
      return result;
    },
    // 变化判定用树 hash（禁止截图 hash，§5.0.1）；Web a11y 快照 ~100ms 级，无需像素快通道
    async scroll(direction, { max = action.DEFAULT_SCROLL_MAX, stopWhenNoChange = true, distancePct = null } = {}) {
      const result = await action.scroll({ page, getSize, dumpTree }, direction, { max, stopWhenNoChange, distancePct });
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
    async key(name) {
      const result = await action.key(page, name);
      if (result.ok) beforeAction();
      return result;
    },
    async launch(appId) {
      const result = await launchUrl(page, appId, navTimeoutMs);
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
        await page.goto('about:blank', { timeout: navTimeoutMs });
        invalidateTreeBaseline();
        beforeAction();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },

    // —— 环境 ——
    async foreground() {
      return state.foreground(page);
    },
    async screenSize() {
      return getSize();
    },
    // 契约 §1.1 签名 processAlive(packageName)：web 语义映射为「页面存活」。
    // 跨平台语义分叉声明（设计 §9）：terminate 后 about:blank 页面仍活恒 true，
    // 与 Android 杀进程后 false 相反——web 无进程概念，调用方按平台理解。
    async processAlive(_packageName) {
      return state.processAlive(page);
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
      return state.assertNoCrash(page, expectedPackage);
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
        const info = await page.evaluate(() => ({ userAgent: navigator.userAgent }));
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
    // 这是**内部胶水 API**（非契约、不进工具/DSL 步骤）：文件路径受 uploadAllowRoots
    // 约束，未配置时只允许工作区内相对路径（见 action.constrainFilePath）。
    async uploadFile(selectors, filePath) {
      const { ok, error, fileName } = await action.upload.apply(selectors, filePath, page, { allowRoots: uploadAllowRoots });
      if (ok) beforeAction();
      return { ok, error, fileName };
    },
    // 暴露原生 page：**内部胶水 API**（非契约、无稳定性承诺）。仅供同进程胶水层做
    // token 抓取、API 拦截、上传回执等页面级操作；调用方自行承担越权操作与生命周期责任。
    getPage: () => page,
  };

  return device;
}