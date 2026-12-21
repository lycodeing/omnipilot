// 微信小程序设备门面（契约 §1.1）：平台差异集中在此，工具层只消费本对象。
// connect 可注入 CDP 替身，供无真机的门面契约测试；默认连接不会启动或操作开发者工具。
import { writeFile } from 'node:fs/promises';
import { connectCdpMp, normalizeRoute } from './cdp/cdp-mp.js';
import { buildDomTraversalScript } from './perception/traversal-script.js';
import { createTreeDump } from './perception/tree-dump.js';
import { resolveTabBarNodes } from './perception/tab-bar.js';
import { buildTabBarDomScript } from './perception/tab-bar-dom.js';
import { RESOURCE_IDLE_EXPR } from './cdp/cdp-scripts.js';
import { parseMiniprogramPagePath } from './page-path.js';
import { INPUT_VALUE_EXPR, parseInputReadBack } from './perception/input-readback.js';
import { TreeCache } from '../cache.js';
import { createLocator, matchSelector, matchNodeSelector, inScreen } from '../locate.js';
import { decodePng, resizePng } from '../../image/png.js';
import { flattenNodes } from '../uitree.js';
import { createTapEachRow } from '../tap-each-row.js';
import { resolvePoint } from '../point.js';
import { planScrollDelta } from './scroll-policy.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 9333;
const DEFAULT_LONG_PRESS_MS = 800;
const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_DUMP_TIMEOUT_MS = 8_000;
const DEFAULT_SCROLL_MAX = 5;
const DEFAULT_SCROLL_UNTIL_MAX = 12;
const DEFAULT_SCROLL_DISTANCE_PCT = 60;
const DEFAULT_SWIPE_DURATION_MS = 300;
const DEFAULT_SCROLL_STEP_TIMEOUT_MS = 2_000;
const DEFAULT_SCROLL_POLL_INTERVAL_MS = 40;
const DEFAULT_INPUT_READBACK_TIMEOUT_MS = 2_000;
const RESOURCE_IDLE_QUIET_MS = 300;
const SWIPE_SETTLE_TIMEOUT_MS = 400;
const SWIPE_SETTLE_INTERVAL_MS = 50;
const SWIPE_VERTICAL_TOLERANCE_MIN_PX = 8;
const SWIPE_VERTICAL_TOLERANCE_RATIO = 0.04;
const SLEEP = (ms) => ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
/** 内容语义滚动方向 → 轴与符号：right/down 为正向（看右侧/下方内容），与 Web WHEEL_SIGNS 同向 */
const SCROLL_DIRECTIONS = {
  down: { axis: 'y', sign: 1 },
  up: { axis: 'y', sign: -1 },
  right: { axis: 'x', sign: 1 },
  left: { axis: 'x', sign: -1 },
};

/**
 * 归一化滚动方向：非法 direction 统一兜底 down，与 Android/Web normalizeScrollDirection 同口径。
 * 除了英文四方向，还要识别中文/混合描述（如「向上翻」「往下滚动」）：生成模型和手写用例
 * 常直接写中文方向，只认英文会静默兜底成 down 导致滚反方向。
 * @param {string} direction - 调用方给的方向（内容语义）
 * @returns {string} 合法方向键（down/up/left/right）
 */
function normalizeScrollDirection(direction) {
  const raw = String(direction ?? 'down').trim();
  const key = raw.toLowerCase();
  if (Object.hasOwn(SCROLL_DIRECTIONS, key)) return key;
  if (/[上]/.test(raw) && !/[下]/.test(raw)) return 'up';
  if (/[下]/.test(raw) && !/[上]/.test(raw)) return 'down';
  if (/[左]/.test(raw) && !/[右]/.test(raw)) return 'left';
  if (/[右]/.test(raw) && !/[左]/.test(raw)) return 'right';
  if (/(向上|回去|回看|上面|上方|顶部)/.test(raw)) return 'up';
  if (/(向下|往下|下方|底部)/.test(raw)) return 'down';
  return 'down';
}

function errorMessage(error) {
  return String(error?.message ?? error);
}

function unsupported(method, reason = '当前平台不提供该语义') {
  return { ok: false, error: `微信小程序平台不支持 ${method}：${reason}`, code: 'UNSUPPORTED' };
}

export function parseCdpSerial(serial) {
  const source = String(serial || '').trim() || `${DEFAULT_HOST}:${DEFAULT_PORT}`;
  const matched = /^(?:cdp:)?([^:/\s]+):(\d+)$/.exec(source);
  if (!matched) throw new Error(`小程序 serial 必须是 host:port 或 cdp:host:port，实际: ${source}`);
  const port = Number(matched[2]);
  if (port < 1 || port > 65535) throw new Error(`CDP 端口超出范围: ${matched[2]}`);
  return { host: matched[1], port };
}

function parsePagePath(value) {
  return parseMiniprogramPagePath(value);
}

function assertValidPolling({ timeoutMs, intervalMs }) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new RangeError('timeoutMs 必须是非负有限数');
  if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new RangeError('intervalMs 必须是非负有限数');
}

async function withTimeout(promise, timeoutMs, message) {
  if (timeoutMs == null) return promise;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new RangeError('timeoutMs 必须是正有限数');
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function pointOf(bounds) {
  if (Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isFinite)) {
    return [Math.floor((bounds[0] + bounds[2]) / 2), Math.floor((bounds[1] + bounds[3]) / 2)];
  }
  if (Array.isArray(bounds) && bounds.length === 2 && bounds.every(Number.isFinite)) {
    return [Math.round(bounds[0]), Math.round(bounds[1])];
  }
  throw new Error(`小程序点位必须是 [x,y] 或 [left,top,right,bottom]，实际: ${JSON.stringify(bounds)}`);
}

// 设备级写动作串行队列：模型可能在同一轮并行调用多个 tap/input，而 CDP 手势是
// press→move→release 的有状态序列，交错会拖拽/丢点击/把输入打进别的框。
// 只包原始写动作；读操作（dump/locate/screenshot）不排队，保持并行。
function createWriteLock() {
  let tail = Promise.resolve();
  return function withWriteLock(operation) {
    const run = tail.then(operation, operation);
    tail = run.then(() => {}, () => {});
    return run;
  };
}

async function actionResult(perform, beforeAction) {
  const startedAt = Date.now();
  try {
    await perform();
    return { ok: true, latencyMs: Date.now() - startedAt, error: null };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
  } finally {
    // 无论成功、失败还是 ACTION_COMMIT_UNCERTAIN，动作都可能已经改变了页面：
    // 失败路径也必须置脏，否则下一轮 uitree/locate/screen_diff 会读旧树。
    try { beforeAction?.(); } catch { /* 置脏失败不改变动作结果 */ }
  }
}

function readTreeText(tree, selector) {
  const matched = matchSelector(flattenNodes(tree.nodes), selector);
  return matched ? { ok: true, value: matched.value, error: null } : { ok: false, value: null, error: `未匹配: ${selector}` };
}

// data= 可能读到 token/手机号/密码等业务敏感字段；这些值会进入模型上下文并随会话落盘。
// 递归按 key 名脱敏（有深度/循环保护），不做“猜值”式过滤。
const SENSITIVE_DATA_KEY_RE = /pass(?:word)?|pwd|token|secret|authorization|cookie|session|phone|mobile|idcard|identity|bankcard|email|openid|unionid|address|银行卡|身份证|地址|邮箱/i;
const REDACT_MAX_DEPTH = 6;
function redactSensitiveData(value, ancestors = new WeakSet(), depth = 0) {
  if (value == null || typeof value !== 'object') return value;
  // 超深对象不能原样返回：里面可能仍有 token/phone 字段，返回占位符由调用方判定截断。
  if (depth > REDACT_MAX_DEPTH) return '[Truncated]';
  if (ancestors.has(value)) return '[Circular]';
  // 只把当前递归链记为祖先：共享引用（非循环）应各自完整脱敏，不能被误标成 [Circular]。
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactSensitiveData(item, ancestors, depth + 1));
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_DATA_KEY_RE.test(key) ? '[REDACTED]' : redactSensitiveData(item, ancestors, depth + 1);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

async function readPageData(currentPage, selector) {
  const field = String(selector).slice('data='.length).trim();
  if (!field) return { ok: false, value: null, error: 'data= 需要页面 data 字段路径（点号分隔）' };
  try {
    const page = await currentPage();
    const value = await page.data(field);
    if (value === undefined) return { ok: false, value: null, error: `页面 data 字段不存在: ${field}` };
    const leaf = field.split('.').pop();
    // 直接读敏感标量字段（data=user.password）时，递归脱敏只处理对象键，必须在叶子上再拦一次。
    if (SENSITIVE_DATA_KEY_RE.test(leaf)) return { ok: true, value: '[REDACTED]', error: null, strategy: 'page-data' };
    return { ok: true, value: redactSensitiveData(value), error: null, strategy: 'page-data' };
  } catch (error) {
    return { ok: false, value: null, error: `读取页面 data 失败: ${errorMessage(error)}` };
  }
}

async function pollForElement(selectors, options, { dumpTree, screenSize, multiple = false }) {
  assertValidPolling(options);
  const list = (Array.isArray(selectors) ? selectors : [selectors]).map((value) => String(value ?? '').trim()).filter(Boolean);
  if (!list.length) return { appeared: false, dumps: 0, matched: null, error: multiple ? 'selectors 为空' : 'selector 为空' };
  const startedAt = Date.now();
  let dumps = 0;
  let failureStreak = 0;
  while (true) {
    const remainingMs = Math.max(1, options.timeoutMs - (Date.now() - startedAt));
    let tree = null;
    try {
      tree = await dumpTree({ fresh: dumps > 0, timeoutMs: remainingMs });
      failureStreak = 0;
    } catch { failureStreak++; }
    dumps++;
    const size = await screenSize().catch(() => null);
    const nodes = tree ? flattenNodes(tree.nodes) : [];
    for (const selector of list) {
      const hit = matchSelector(nodes, selector);
      if (hit?.node && (!size || inScreen(hit.node.bounds, size, nodes))) {
        return { appeared: true, dumps, matched: multiple ? `${selector} → ${hit.value || ''}` : (hit.value || selector), inWebView: false };
      }
    }
    if (Date.now() - startedAt >= options.timeoutMs) break;
    await SLEEP(Math.min(failureStreak ? Math.min(500, 200 * failureStreak) : options.intervalMs, remainingMs));
  }
  return { appeared: false, dumps, matched: null };
}

async function waitForSettledScroll(previousPosition, readPosition, { timeoutMs = DEFAULT_SCROLL_STEP_TIMEOUT_MS, label = 'scrollTop' } = {}) {
  const startedAt = Date.now();
  let lastPosition = null;
  let stableRun = 0;
  let moved = false;
  let failures = 0;
  let reads = 0;
  const readWithBudget = () => {
    const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
    return withTimeout(Promise.resolve().then(() => readPosition()), remainingMs, `读取 ${label} 超时(${remainingMs}ms)`)
      .catch(() => null);
  };
  while (Date.now() - startedAt < timeoutMs) {
    // 先睡后读：保证相邻两次读数至少间隔一个轮询周期，避免微任务背靠背双读
    // 在迟到位移落地前就凑出「连续同值」假稳定。
    await SLEEP(DEFAULT_SCROLL_POLL_INTERVAL_MS);
    const currentPosition = await readWithBudget();
    if (currentPosition !== null && Number.isFinite(currentPosition)) {
      reads++;
      moved ||= currentPosition !== previousPosition;
      stableRun = currentPosition === lastPosition ? stableRun + 1 : 1;
      // 位移发生后连续两次读数相同，才可把当前值当作本轮终位；
      // 全程零位移需连续五次同值（约 200ms）才判边界无变化：wheel 提交与滚动位置落地之间
      // 可能因 IDE/渲染进程繁忙延迟上百毫秒，过早判「无变化」会把迟到位移留给下一次调用。
      if (stableRun >= (moved ? 2 : 5)) return { currentPosition, moved, settled: true, error: null };
      lastPosition = currentPosition;
    } else { stableRun = 0; failures++; }
  }
  // settled=false 不是成功终态：调用方必须停止并上报，不得把中间值当结果。
  const error = reads === 0
    ? `滚动后 ${label} 测量持续失败（${failures} 次读取均失败）`
    : `滚动位移未在 ${timeoutMs}ms 内收敛到稳定读数（settled=false，最后读数 ${lastPosition}）`;
  return { currentPosition: lastPosition, moved, settled: false, error };
}

// 轮间静默确认：上一轮的延迟位移可能恰在「连续两次同值」判定之后才落地，
// 若直接把它并入下一轮实测位移，倍率会被高估、补差被低估。派发下一轮前只取
// 一对短间隔读数（至多 2 次、间隔 DEFAULT_SCROLL_POLL_INTERVAL_MS）做静默确认；
// 不做长等——迟到位移未收全时必须交给 planScrollDelta 继续派发补差轮，
// 而不是靠轮间长等把全部迟到位移一次性并入进度导致提前停止。
// 仍在动时返回最后观测值而非旧终位：宁可让下一轮按较新进度保守补差，
// 也不把已观测到的位移藏起来导致过量派发。
async function confirmRoundQuiet(readPosition, lastPosition, { timeoutMs = DEFAULT_SCROLL_STEP_TIMEOUT_MS } = {}) {
  let previous = lastPosition;
  for (let attempt = 0; attempt < 2; attempt++) {
    await SLEEP(DEFAULT_SCROLL_POLL_INTERVAL_MS);
    const current = await withTimeout(Promise.resolve().then(() => readPosition()), timeoutMs, '读取滚动位置超时')
      .catch(() => null);
    if (current === null || !Number.isFinite(current)) return previous; // 读不到时保守沿用已知终位
    if (current === previous) return current; // 一对同值：本轮真正静默
    previous = current;
  }
  return previous;
}

async function readInputAtTarget(evalRender, expected, targetBounds) {
  const startedAt = Date.now();
  let readBack = null;
  while (Date.now() - startedAt < DEFAULT_INPUT_READBACK_TIMEOUT_MS) {
    readBack = parseInputReadBack(await evalRender(INPUT_VALUE_EXPR), targetBounds);
    // 密码框不读取明文，只比对长度（与 prompts/system.miniprogram.md 的承诺一致）；
    // 长度不可用同样判失败，绝不因“无法校验”而默认成功。
    const valueMatches = readBack && (readBack.password
      ? Number.isInteger(readBack.length) && readBack.length === expected.length
      : readBack.value === expected);
    if (readBack?.matchesTarget && valueMatches) return { ok: true, readBack, error: null };
    await SLEEP(DEFAULT_SCROLL_POLL_INTERVAL_MS);
  }
  if (!readBack) return { ok: false, readBack: null, error: '回读失败：未找到聚焦的小程序原生 input/textarea' };
  if (!readBack.matchesTarget) return { ok: false, readBack, error: '回读失败：聚焦控件不在目标输入框位置' };
  return {
    ok: false,
    readBack,
    error: readBack.password
      ? `密码框回读长度不一致（实际 ${readBack.length ?? '不可用'}，期望 ${expected.length}）`
      : `输入框 value 回读不一致（实际长度 ${readBack.value.length}，期望长度 ${expected.length}）`,
  };
}

async function waitForStableTree(options, dumpTree, readResourceIdle, readLogicNetwork = null) {
  const quiet = options.quiet ?? 2;
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  assertValidPolling({ timeoutMs, intervalMs });
  if (!Number.isInteger(quiet) || quiet < 1) throw new RangeError('quiet 必须是正整数');
  const startedAt = Date.now();
  let dumps = 0;
  let previousSnapshot = null;
  let stableRun = 0;
  const remainingMs = () => Math.max(1, timeoutMs - (Date.now() - startedAt));
  const readWithinBudget = (read, label) => withTimeout(Promise.resolve().then(read), remainingMs(), label)
    .catch(() => null);
  while (Date.now() - startedAt < timeoutMs) {
    let snapshot = null;
    try {
      const [hash, resource, network] = await Promise.all([
        dumpTree({ fresh: true, timeoutMs: remainingMs() }).then((tree) => tree.hash),
        readWithinBudget(readResourceIdle, '资源时间线读取超时'),
        readLogicNetwork ? readWithinBudget(readLogicNetwork, '逻辑层网络状态读取超时') : Promise.resolve(null),
      ]);
      snapshot = {
        hash,
        resource: resource && Number.isFinite(resource.count) && Number.isFinite(resource.idleMs) ? resource : null,
        // available=false 表示逻辑层 Network 域不可用：不能因此判“永不空闲”，退回原判定。
        network: network && network.available ? network : null,
      };
    } catch { /* 转场期取树失败按未稳定处理，不抛错 */ }
    dumps++;
    // 无效快照（读取失败/缺 hash）必须清零重计：quiet=1 时 null/null 不得假稳定。
    if (!snapshot || typeof snapshot.hash !== 'string' || !snapshot.hash) {
      stableRun = 0;
      previousSnapshot = null;
    } else {
      const unchanged = Boolean(previousSnapshot && snapshot.hash === previousSnapshot.hash);
      // 资源静默必须真实可判定：资源读取失败（null）不得当作 idle，否则图片仍在下载也会假稳定；
      // 首帧没有上帧计数基线时只校验 imgPending/idleMs（否则永远等不到第一帧）。
      const resourcesIdle = Boolean(snapshot.resource)
        && snapshot.resource.imgPending === 0
        && snapshot.resource.idleMs >= RESOURCE_IDLE_QUIET_MS
        && (previousSnapshot?.resource ? snapshot.resource.count === previousSnapshot.resource.count : true);
      // 逻辑层 wx.request 还没结束时页面骨架可能早已稳定；Network 可用时要求 in-flight=0。
      const logicIdle = !snapshot.network || Number(snapshot.network.pending) === 0;
      const idle = resourcesIdle && logicIdle;
      stableRun = unchanged && idle ? stableRun + 1 : (idle ? 1 : 0);
      previousSnapshot = snapshot;
      if (stableRun >= quiet && idle) return { stable: true, dumps };
    }
    if (Date.now() - startedAt >= timeoutMs) break;
    await SLEEP(Math.min(intervalMs, timeoutMs - (Date.now() - startedAt)));
  }
  return { stable: false, dumps };
}

export async function createDevice({
  serial = null, probeFile = null, missDumpDir = null, connect = connectCdpMp,
  connectionOptions = {}, maxNodes, cache = new TreeCache(), now = Date.now,
} = {}) {
  const endpoint = parseCdpSerial(serial);
  // IDE 同时开着多个项目窗口时（如 CLI open 切换项目后旧窗口未关），IDE target 有歧义；
  // ASK_MP_PROJECT_PATH 指定 projectPath 供 selectIdeWindow 按项目路径消歧。
  const projectPath = connectionOptions.projectPath || process.env.ASK_MP_PROJECT_PATH || undefined;
  const mp = await connect({ ...endpoint, ...connectionOptions, ...(projectPath ? { projectPath } : {}) });
  const traversalScript = buildDomTraversalScript(maxNodes === undefined ? {} : { maxNodes });
  let lastTreeHash = null;
  let closed = false;
  let device;
  const withWriteLock = createWriteLock();

  async function screenSize() {
    // 视口每次从当前渲染 target 读取；CDP 已处理页面切换与 target 失效，不能把旧页高度带入新页。
    const info = await mp.systemInfo();
    const size = { w: Number(info?.windowWidth), h: Number(info?.windowHeight) };
    if (!(size.w > 0 && size.h > 0)) throw new Error(`渲染层视口无效: ${JSON.stringify(info)}`);
    return size;
  }

  const readDom = async ({ timeoutMs }) => {
    const snapshot = await withTimeout(mp.evalRender(`(${traversalScript})(window)`), timeoutMs, `小程序 DOM 遍历超时(${timeoutMs}ms)`);
    if (!snapshot || !Array.isArray(snapshot.nodes)) throw new Error('渲染层 DOM 遍历未返回 nodes');
    // 视口任意一边为 0 时几何裁剪会把整棵树过滤成空数组，不能当成「稳定空树」喂给上层。
    if (!(Number(snapshot.viewport?.width) > 0) || !(Number(snapshot.viewport?.height) > 0)) {
      throw new Error(`渲染层视口无效(${JSON.stringify(snapshot.viewport)}), DOM 快照不可用`);
    }
    const config = await mp.readTabBarConfig().catch(() => null);
    // 只有当前页配置命中且探测到真实 tabBar DOM，才把实测几何加入定位树。
    const current = await mp.currentPage().catch(() => null);
    const currentPath = normalizeRoute(current?.path);
    if (currentPath && config?.list?.some((item) => normalizeRoute(item?.pagePath) === currentPath)) {
      const tabBarDomScript = buildTabBarDomScript({ expectedTexts: (config?.list ?? []).map((item) => item?.text) });
      const dom = await withTimeout(mp.evalRender(`(${tabBarDomScript})(window)`), timeoutMs, `小程序 tabBar 探测超时(${timeoutMs}ms)`).catch(() => null);
      snapshot.tabBar = resolveTabBarNodes({ dom, config }).nodes;
    }
    return snapshot;
  };

  const treeDump = createTreeDump({
    cache,
    now,
    maxNodes,
    readDom,
    // 缓存命中前校验当前路由：应用自身跳转不一定经过 markDirty，TTL 内不能把旧页树当新页。
    getRoute: async () => normalizeRoute((await mp.currentPage().catch(() => null))?.path),
  });

  async function dumpTree(options = {}) {
    const tree = await treeDump({ ...options, timeoutMs: options.timeoutMs ?? DEFAULT_DUMP_TIMEOUT_MS });
    lastTreeHash = tree.hash;
    return tree;
  }

  function markTreeDirty() {
    // 只置脏 TreeCache；lastTreeHash 是跨调用的滚动变化检测基线，导航/invalidateCache/写动作才清。
    cache.markDirty();
  }

  function invalidateTreeBaseline() {
    lastTreeHash = null;
  }

  const vlmCache = new Map();
  // 逐行作答引擎平台无关，只消费 dumpTree/screencap/screenSize/scroll/tap；小程序侧直接装配，
  // 保持与 tools/action.js 的方法面一致（不允许出现「方法不存在」的 TypeError）。
  const tapEachRowEngine = createTapEachRow({
    tapAt: (point) => device.tap(point),
    dumpTree,
    getSize: screenSize,
    screencap: () => device.screencap(),
    scroll,
  });
  // locate/VLM 兜底契约按裸 Buffer 消费 png（与 android 同构），必须解包 .buffer。
  const locate = createLocator({ getTree: dumpTree, getSize: screenSize, screencap: async () => (await device.screencap()).buffer, vlmCache, missDumpDir, ...(probeFile ? { probeFile } : {}) });

  async function readText(selector) {
    if (String(selector ?? '').startsWith('data=')) return readPageData(mp.currentPage, String(selector));
    try { return readTreeText(await dumpTree(), selector); }
    catch (error) { return { ok: false, value: null, error: errorMessage(error) }; }
  }

  async function readScrollTop() {
    return mp.currentPage().then((page) => page.scrollTop());
  }

  async function readScrollLeft() {
    return mp.currentPage().then((page) => page.scrollLeft());
  }

  async function scroll(direction, { max = DEFAULT_SCROLL_MAX, stopWhenNoChange = true, distancePct = null } = {}) {
    if (!Number.isInteger(max) || max < 0) throw new RangeError('scroll max 必须是非负整数');
    const size = await screenSize();
    const normalized = normalizeScrollDirection(direction);
    const { axis, sign } = SCROLL_DIRECTIONS[normalized];
    const horizontal = axis === 'x';
    if (distancePct != null && !(Number.isFinite(Number(distancePct)) && Number(distancePct) > 0)) {
      throw new RangeError('scroll distancePct 必须是正有限数');
    }
    const fraction = Math.max(1, Math.min(100, Number(distancePct ?? DEFAULT_SCROLL_DISTANCE_PCT))) / 100;
    const delta = Math.max(1, Math.round((horizontal ? size.w : size.h) * fraction)) * sign;
    const readPosition = horizontal ? readScrollLeft : readScrollTop;
    const positionLabel = horizontal ? 'scrollLeft' : 'scrollTop';
    const point = [Math.floor(size.w / 2), Math.floor(size.h / 2)];
    // 每轮滚动前后核对页面路径：路由变化立即报错，绝不沿用旧页滚动位置/hash。
    const startPath = normalizeRoute((await mp.currentPage())?.path);
    const assertSamePage = async () => {
      const path = normalizeRoute((await mp.currentPage())?.path);
      if (path !== startPath) throw new Error(`滚动中页面路由变化: ${startPath || '(未知)'} → ${path || '(空栈)'}，停止滚动`);
    };
    let currentPosition = await readPosition();
    const startPosition = currentPosition;
    let previousHash = lastTreeHash ?? (await dumpTree()).hash;
    let previousRoundPosition = null;
    let lastRequestedDelta = null;
    let measuredRounds = 0;
    let scrolls = 0;
    let changed = false;
    let error = null;
    // 开环滚轮的实际倍率随页面变化：补差交给纯决策 planScrollDelta（保守、有界、同向，禁止 -gap 反向震荡）。
    // planScrollDelta 字段名沿用纵向命名，横向把水平轴等效值传入同名槽位。
    while (scrolls < max) {
      const plan = planScrollDelta({
        deltaY: delta,
        startTop: startPosition,
        currentTop: currentPosition,
        previousRoundTop: previousRoundPosition,
        lastRequestedDelta,
        measuredRounds,
      });
      if (plan.action === 'stop') break;
      try {
        await assertSamePage();
        await mp.scrollAt(point[0], point[1], horizontal
          ? { deltaX: plan.delta, deltaY: 0 }
          : { deltaX: 0, deltaY: plan.delta });
      } catch (caught) {
        error = errorMessage(caught);
        if (caught?.code === 'ACTION_COMMIT_UNCERTAIN') break; // unknown 不重放
        return { scrolls, changed, error };
      }
      markTreeDirty();
      scrolls++;
      const settled = await waitForSettledScroll(currentPosition, readPosition, { label: positionLabel });
      try { await assertSamePage(); }
      catch (caught) { return { scrolls, changed, error: errorMessage(caught) }; }
      if (!settled.settled) {
        // 测量失败/无收敛不得静默成功；树 hash 变化仍如实记录，但必须带 error 返回。
        try {
          const currentHash = (await dumpTree({ fresh: true })).hash;
          if (settled.moved || currentHash !== previousHash) changed = true;
        } catch { /* 树也读不到时保留已有 changed */ }
        return { scrolls, changed, error: settled.error };
      }
      const currentHash = (await dumpTree({ fresh: true })).hash;
      try { await assertSamePage(); } // fresh dump 期间也可能换页，命中判定前必须再核对
      catch (caught) { return { scrolls, changed, error: errorMessage(caught) }; }
      const moved = settled.moved || currentHash !== previousHash;
      if (moved) changed = true;
      else if (stopWhenNoChange) break;
      // 内层 scroll-view 页面 document.scrollTop/scrollLeft 恒为 0，wheel 只改树内容：这种情况下不能把
      // 上一轮滚动位置当作「无进展」基线，否则补差会被 planScrollDelta 提前停止。
      const progressedOnlyByTree = !settled.moved && currentHash !== previousHash;
      // 迟到位移归属本轮：静默确认后再更新终位与倍率基准，避免污染下一轮估计。
      previousRoundPosition = progressedOnlyByTree ? null : currentPosition; // 上一轮终位：必须在更新 currentPosition 之前记录；树单独前进时不给「无进展」基线
      currentPosition = await confirmRoundQuiet(readPosition, settled.currentPosition);
      try { await assertSamePage(); } // confirm 短确认窗口（~80ms）内也可能换页，循环退出/下一轮 plan 前必须核对
      catch (caught) { return { scrolls, changed, error: errorMessage(caught) }; }
      lastRequestedDelta = plan.delta; // 下一轮倍率估计以本轮实际请求量为基准
      previousHash = currentHash;
      measuredRounds++;
    }
    if (scrolls > 0 && !changed && !error) {
      // 不把“滚了但画面没动”包装成完全成功：模型据此会以为还有更多内容已加载。
      return { scrolls, changed, error, warning: `滚动后树与 ${positionLabel} 均未变化：可能已到边界，或滚动区域不在视口中心` };
    }
    return { scrolls, changed, error };
  }

  // 横向拖动手势（swiper 轮播 / 横向 scroll-view）：from/to 接受屏幕区域名或 bounds，
  // 复用共享 resolvePoint 的区域语义（left/right/center 等），距离默认 60% 视口宽。
  // 树 hash 前后对比判定画面是否响应；拖拽派发见 cdp-mp.swipeXY（渲染层合成 touch 序列）。
  async function swipe(from, to, { durationMs = DEFAULT_SWIPE_DURATION_MS } = {}) {
    try {
      const size = await screenSize();
      const startPoint = resolvePoint(from, size);
      const endPoint = resolvePoint(to, size);
      const deltaX = Math.round(endPoint[0] - startPoint[0]);
      const deltaY = Math.round(endPoint[1] - startPoint[1]);
      if (!Number.isFinite(deltaX) || deltaX === 0) {
        return { ok: false, error: `swipe 起终点横向重合（deltaX=0），小程序 swipe 仅支持横向拖动：from=${JSON.stringify(from)} to=${JSON.stringify(to)}` };
      }
      const tolerance = Math.max(SWIPE_VERTICAL_TOLERANCE_MIN_PX, Math.round(size.h * SWIPE_VERTICAL_TOLERANCE_RATIO));
      if (!Number.isFinite(deltaY) || Math.abs(deltaY) > tolerance) {
        return {
          ok: false,
          error: `swipe 起终点纵向偏差过大（deltaY=${Number.isFinite(deltaY) ? deltaY : '无效'}，允许 ±${tolerance}px），小程序 swipe 仅支持横向拖动；纵向滚动请用 scroll：from=${JSON.stringify(from)} to=${JSON.stringify(to)}`,
        };
      }
      const startPath = normalizeRoute((await mp.currentPage())?.path);
      // 滑动前记录基线树 hash：dumpTree 会在返回前把 lastTreeHash 更新成刚读到的树，
      // 若拖拽后才用 `hash !== lastTreeHash` 比较，两侧永远是同一棵新树（changed 恒 false）。
      let baselineHash = lastTreeHash;
      if (baselineHash == null) {
        try { baselineHash = (await dumpTree({ fresh: true })).hash; } catch { /* 基线读取失败时 changed 保守为 false */ }
      }
      try {
        const gesture = await mp.swipeXY(startPoint[0], startPoint[1], deltaX, { durationMs });
        if (gesture?.ok === false) return { ok: false, error: String(gesture.error ?? '滑动失败') };
      } catch (caught) {
        return { ok: false, error: errorMessage(caught) };
      } finally {
        // 写动作无论成败都可能改变页面：树缓存与滚动/滑动基线都必须作废，避免把本次
        // 动作造成的树变化误算进下一次 scroll/swipe 的变化判定。
        markTreeDirty();
        invalidateTreeBaseline();
      }
      // 路由变化（拖拽触发了页面跳转）不算滑动失败，但要如实带回新路径供上层判定。
      const endPath = normalizeRoute((await mp.currentPage())?.path);
      let changed = false;
      const deadline = Date.now() + SWIPE_SETTLE_TIMEOUT_MS;
      while (true) {
        try {
          const hash = (await dumpTree({ fresh: true })).hash;
          if (baselineHash != null && hash !== baselineHash) { changed = true; break; }
        } catch { /* 树读取失败不掩盖滑动本身的成功 */ }
        if (Date.now() >= deadline) break;
        await SLEEP(SWIPE_SETTLE_INTERVAL_MS);
      }
      return {
        ok: true,
        error: null,
        changed,
        ...(endPath !== startPath ? { routeChangedTo: endPath } : {}),
      };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }

  async function scrollUntil(selector, { direction = 'down', max = DEFAULT_SCROLL_UNTIL_MAX, distancePct = 30 } = {}) {
    const result = { scrolls: 0, found: false, changed: false, error: null };
    if (!String(selector ?? '').trim()) { result.error = 'scrollUntil 需要 selector'; return result; }
    if (!Number.isInteger(max) || max < 0) throw new RangeError('scrollUntil max 必须是非负整数');
    try {
      const size = await screenSize();
      // 外层同样核对路由：scrollUntil 自身的 fresh dump 前后可能换页，不能只依赖 scroll 内每轮检查。
      const startPath = normalizeRoute((await mp.currentPage())?.path);
      const assertSamePage = async () => {
        const path = normalizeRoute((await mp.currentPage())?.path);
        if (path !== startPath) throw new Error(`scrollUntil 中页面路由变化: ${startPath || '(未知)'} → ${path || '(空栈)'}，停止滚动`);
      };
      for (let stepIndex = 0; stepIndex < max; stepIndex++) {
        // 每轮开始记录当前路径，本轮 dump/scroll 后核对：变化立即报错，不沿用旧页命中。
        const roundPath = normalizeRoute((await mp.currentPage())?.path);
        const assertRoundPage = async () => {
          const path = normalizeRoute((await mp.currentPage())?.path);
          if (path !== roundPath) throw new Error(`scrollUntil 中页面路由变化: ${roundPath || '(未知)'} → ${path || '(空栈)'}，停止滚动`);
        };
        await assertSamePage();
        const flat = flattenNodes((await dumpTree({ fresh: true })).nodes);
        await assertSamePage();
        await assertRoundPage();
        if (flat.some((node) => matchNodeSelector(node, selector) && inScreen(node.bounds, size, flat))) {
          result.found = true;
          return result;
        }
        const scrollResult = await scroll(direction, { max: 1, distancePct, stopWhenNoChange: true });
        result.scrolls += scrollResult.scrolls;
        result.changed ||= scrollResult.changed;
        if (scrollResult.error) { result.error = scrollResult.error; return result; }
        if (!scrollResult.changed) return result;
        await assertSamePage();
        await assertRoundPage();
        const fresh = flattenNodes((await dumpTree({ fresh: true })).nodes);
        await assertSamePage();
        await assertRoundPage();
        if (fresh.some((node) => matchNodeSelector(node, selector) && inScreen(node.bounds, size, fresh))) {
          result.found = true;
          return result;
        }
      }
    } catch (error) { result.error = errorMessage(error); }
    return result;
  }

  async function launch(appId) {
    const parsed = parsePagePath(appId);
    if (parsed.error) return { ok: false, error: parsed.error, code: 'INVALID_PAGE_PATH' };
    try {
      const config = await mp.readTabBarConfig().catch(() => null);
      const tab = config?.list?.find((item) => normalizeRoute(item?.pagePath) === parsed.path);
      const current = await mp.currentPage().catch(() => null);
      const sameTab = Boolean(tab) && normalizeRoute(current?.path) === parsed.path;
      const hasQuery = parsed.url.includes('?');
      // switchTab 不接受 query，且对当前 tab 再调用不会重建页面——两种情况下 launch 的
      // “打开指定页面/重置页面”语义都落到 reLaunch（可带 query，也会重建页面实例）。
      const useRelaunch = !tab || hasQuery || sameTab;
      const url = tab && !useRelaunch ? `/${parsed.path}` : parsed.url;
      const result = useRelaunch ? await mp.reLaunch(url) : await mp.switchTab(url);
      const ok = result?.ok === true;
      if (ok) vlmCache.clear();
      return { ok, error: ok ? null : String(result?.msg ?? `导航失败: ${parsed.path}`) };
    } catch (error) { return { ok: false, error: errorMessage(error) }; }
    finally {
      // 导航动作无论成功与否都可能已经改变页面/路由：缓存与旧页基线统一作废。
      markTreeDirty();
      invalidateTreeBaseline();
    }
  }

  async function key(name) {
    const normalized = String(name ?? '').toLowerCase();
    if (normalized !== 'back' && normalized !== 'enter') return unsupported(`按键 ${name}`, '仅支持 back 与 enter；home/recent 无小程序页面语义');
    try {
      const result = normalized === 'back' ? await mp.navigateBack() : await mp.pressEnter();
      const ok = normalized === 'enter' ? result?.ok !== false : result?.ok === true;
      return { ok, error: ok ? null : String(result?.msg ?? (normalized === 'enter' ? '回车失败' : '返回上一页失败')) };
    } catch (error) { return { ok: false, error: errorMessage(error) }; }
    finally {
      markTreeDirty();
      invalidateTreeBaseline();
    }
  }

  async function foreground() {
    const page = await mp.currentPage();
    const activity = normalizeRoute(page?.path);
    if (!activity) return { package: null, activity: null, resumedActivity: null };
    return { package: 'miniprogram', activity, resumedActivity: `miniprogram/${activity}` };
  }

  async function assertNoCrash(expectedPath = null) {
    try {
      const fg = await foreground();
      const alive = Boolean(fg.activity);
      const expected = expectedPath ? parsePagePath(expectedPath) : null;
      if (expected?.error) return { ok: false, alive, foreground: fg.package, activity: fg.activity, error: expected.error };
      const ok = alive && (!expected || expected.path === fg.activity);
      return {
        ok, alive, foreground: fg.package, activity: fg.activity,
        error: ok ? null : (!alive ? '小程序页面栈为空或不可读' : `当前页面 ${fg.activity} 与预期 ${expected.path} 不一致`),
      };
    } catch (error) {
      return { ok: false, alive: false, foreground: null, activity: null, error: errorMessage(error) };
    }
  }

  device = {
    // 始终使用规范 serial，设备锁与 run.json 不随调用方前缀写法漂移。
    serial: `cdp:${endpoint.host}:${endpoint.port}`,
    platform: 'miniprogram', // 自报平台（recorder snapshotDevice → run.json device.platform → 报告 deviceType）
    vlmCache,
    async screencap() {
      const size = await screenSize();
      try { return { buffer: await mp.screenshotNative(), size, source: 'native' }; }
      catch {
        // 渲染层截图是设备像素（dpr=2 时 860×1668），而 UiNode/VLM 坐标是 CSS 视口空间。
        // 回退时必须缩回 CSS 尺寸，否则视觉兜底会按 2× 图对 CSS 坐标，落点整体偏移。
        const raw = await mp.screenshot();
        const decoded = decodePng(raw);
        const buffer = decoded.width > size.w
          ? resizePng(raw, { width: size.w, height: size.h })
          : raw;
        return { buffer, size, source: 'render' };
      }
    },
    dumpTree,
    locate,
    readText,
    async screenDiffHash() { return (await dumpTree({ fresh: true })).hash; },
    async tap(bounds) {
      return withWriteLock(async () => {
        let point;
        try { point = await pointOf(bounds); }
        catch (error) { return { ok: false, latencyMs: 0, error: errorMessage(error) }; }
        return actionResult(async () => {
          const tab = flattenNodes(cache.peek()?.nodes ?? []).find((node) => node.isTabBar && node.pagePath && node.center[0] === point[0] && node.center[1] === point[1]);
          if (tab) {
            const result = await mp.switchTab(`/${normalizeRoute(tab.pagePath)}`);
            if (result?.ok !== true) throw new Error(String(result?.msg ?? `切换 tabBar 失败: ${tab.pagePath}`));
            vlmCache.clear();
            return;
          }
          await mp.tapXY(point[0], point[1]);
        }, () => { markTreeDirty(); invalidateTreeBaseline(); });
      });
    },
    async longPress(bounds, durationMs = DEFAULT_LONG_PRESS_MS) {
      return withWriteLock(async () => {
        let point;
        try { point = await pointOf(bounds); }
        catch (error) { return { ok: false, latencyMs: 0, error: errorMessage(error) }; }
        return actionResult(() => mp.longpressXY(point[0], point[1], durationMs), () => { markTreeDirty(); invalidateTreeBaseline(); });
      });
    },
    async inputText(bounds, text, { clear = true } = {}) {
      return withWriteLock(async () => {
        let point;
        try { point = await pointOf(bounds); }
        catch (error) { return { ok: false, readBack: null, error: errorMessage(error) }; }
        const expected = String(text ?? '');
        try {
          await mp.typeXY(point[0], point[1], expected, { clear });
          const verification = await readInputAtTarget(mp.evalRender, expected, Array.isArray(bounds) && bounds.length === 4 ? bounds : [point[0], point[1], point[0] + 1, point[1] + 1]);
          const readBack = verification.readBack;
          return {
            ok: verification.ok,
            readBack: readBack ? (readBack.password ? '•'.repeat(expected.length) : readBack.value) : null,
            error: verification.error,
          };
        } catch (error) { return { ok: false, readBack: null, error: errorMessage(error) }; }
        finally { markTreeDirty(); invalidateTreeBaseline(); }
      });
    },
    swipe: (from, to, options) => withWriteLock(() => swipe(from, to, options)),
    scroll: (direction, options) => withWriteLock(() => scroll(direction, options)),
    async tapEachRow(options = {}) { return tapEachRowEngine(options); },
    scrollUntil: (selector, options) => withWriteLock(() => scrollUntil(selector, options)),
    key: (name) => withWriteLock(() => key(name)),
    launch: (appId) => withWriteLock(() => launch(appId)),
    async terminate() { return unsupported('terminate', '小程序无独立进程，重置页面请用 launch'); },
    async clearAppData() { return unsupported('clearAppData', '不提供清除微信业务数据的语义'); },
    foreground,
    screenSize,
    async processAlive() { return (await mp.currentPage().catch(() => null))?.path ? true : false; },
    async waitIdle(options = {}) { return waitForStableTree(options, dumpTree, () => mp.evalRender(RESOURCE_IDLE_EXPR), () => mp.logicNetworkState()); },
    async waitForElement(selector, { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, intervalMs = DEFAULT_POLL_INTERVAL_MS } = {}) {
      return pollForElement(selector, { timeoutMs, intervalMs }, { dumpTree: dumpTree, screenSize });
    },
    async waitForAnyElement(selectors, { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, intervalMs = DEFAULT_POLL_INTERVAL_MS } = {}) {
      return pollForElement(selectors, { timeoutMs, intervalMs }, { dumpTree: dumpTree, screenSize, multiple: true });
    },
    assertNoCrash,
    async netSetProfile(name) { return { ok: false, profile: String(name ?? '').toLowerCase(), error: '微信小程序平台不支持网络档位切换', code: 'UNSUPPORTED' }; },
    async netStatus() { return { profile: 'unknown' }; },
    markDirty() { markTreeDirty(); },
    invalidateCache() { cache.invalidate(); vlmCache.clear(); lastTreeHash = null; },
    cacheStats() { return cache.stats(); },
    cachePeek() { return cache.peek(); },
    async dumpToFile(path) {
      const tree = await dumpTree({ fresh: true });
      await writeFile(path, `${JSON.stringify({ platform: 'miniprogram', page: await mp.currentPage().then((page) => page.path), hash: tree.hash, cachedAt: tree.cachedAt, nodes: tree.nodes }, null, 2)}\n`, 'utf8');
      return path;
    },
    async close() {
      if (closed) return;
      closed = true;
      await mp.disconnect();
    },
  };
  return device;
}
