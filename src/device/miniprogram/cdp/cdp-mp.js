// CDP mp 替身：对上暴露与 miniprogram-automator 兼容的最小 mp 接口，对下走三条 CDP 连接
// ----------------------------------------------------------------------------
// 设计要点（均为真机调试验证出的事实，见 docs/wechat-devtools-cdp-visual-automation.md）：
//   1. 状态读取（path/data/systemInfo/scrollTop）→ 注入「逻辑层 webview」执行。
//      getCurrentPages() 只在逻辑层有定义；渲染层执行会报 getCurrentPages is not defined。
//   2. 截图（喂视觉模型）→ 截「渲染层 webview」，得到干净的小程序画面（不含 IDE 外壳）。
//   3. 坐标输入（tap/scroll）→ 派发到「IDE 顶层窗口」的映射坐标，走 devtools 原生输入桥，
//      与真人点击同一条路。直接往渲染层 webview 注入事件不会触发小程序 tap（exparser 不认）。
//
// 纯视觉坐标范式：动作参数是小程序可视区 css 坐标 {x,y}，不再有 selector/xpath/元素句柄。
// 因此本替身刻意不实现 $/$$/getElementByXpath/element.* ——那套元素定位在坐标范式下无用。
// currentPage() 返回的 page 只承载 path/query/data()/scrollTop()/size() 等纯状态读取能力。

import { createCdpClient } from './cdp-client.js';
import { discoverTargets, fetchTargets, selectIdeWindow, selectTargets } from './target-discovery.js';
import { createCoordMapper } from './coord-mapping.js';
import {
  CURRENT_PAGE_EXPR,
  SCROLL_TOP_EXPR,
  SCROLL_LEFT_EXPR,
  VIEWPORT_EXPR,
  TABBAR_EXPR,
  pageDataExpr,
  callMethodExpr,
  invokeNavExpr,
  scrollToExpr,
  normalizeRoute,
  buildSnapExpression,
  scrollablePointExpr,
  pickTapPoint,
} from './cdp-scripts.js';
import { FALLBACK_VIEWPORT } from './cdp-config.js';
import { cropPng, resizePng } from '../../../image/png.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 创建 CDP mp 替身。endpoint 形如 { host:'127.0.0.1', port:9333 }。
async function connectCdpMp(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = Number(options.port) || 9333;
  // 小程序可视区 css 尺寸的兜底值（iPhone 12/13）。真实值在连上渲染层后实测覆盖——
  // 关键：渲染层 webview 的 bbox 对应的是「可视窗口高度」（扣掉状态栏/导航栏，约 753），
  // 不是设备屏幕高度 844。若用 844 当映射分母，scaleY 会被压小、纵向坐标整体偏上而点空。
  const fallbackViewport = options.viewport || { ...FALLBACK_VIEWPORT };
  const clickSettleMs = Number.isFinite(options.clickSettleMs) ? options.clickSettleMs : 80;
  // 依赖可注入仅用于分层测试与嵌入；默认行为/API 不变。
  const createClient = options.createCdpClient || createCdpClient;
  const discover = options.discoverTargets || discoverTargets;
  const listTargets = options.fetchTargets || fetchTargets;
  const clientOptions = {
    commandTimeoutMs: options.commandTimeoutMs,
    connectTimeoutMs: options.connectTimeoutMs,
    webSocketFactory: options.webSocketFactory,
  };

  const targets = await discover({ host, port, projectPath: options.projectPath, allowRenderAmbiguity: true });
  if (!targets.ide) throw new Error('未找到 IDE 顶层窗口 target（electron-project.html）');
  if (!targets.render) throw new Error('未找到小程序渲染层 webview target');
  if (!targets.logic) throw new Error('未找到小程序逻辑层 target');

  // 三条独立 CDP 连接，各司其职。IDE 顶层输入通道可能半死，必须允许替换当前连接。
  const connectTarget = (targetId) => createClient({ host, port, targetId, ...clientOptions });
  let ideTargetId = targets.ide.id;
  let renderTargetId = targets.render.id;
  // 最近一次确认过的渲染 target 所属路由与页面栈深度：ensureRenderTarget 命中缓存时
  // 可跳过 /json/list 探测；路由变化、页面栈压入/弹出或连接失效都必须重新探测。
  let renderTargetRoute = '';
  let renderTargetStackLength = 0;
  let logicTargetId = targets.logic.id;
  // 初始化任何一步失败都必须关闭已建连接：CLI 每个 case 新建一次连接，泄漏会跨用例累积。
  let ideClient;
  let renderClient;
  let logicClient;
  const opened = [];
  try {
    ideClient = await connectTarget(ideTargetId);
    opened.push(ideClient);
    // 渲染层连接可变：reLaunch/navigateTo 会销毁并重建页面 webview（新 target id），旧连接
    // 随之失效。renderClient 因此不能是常量——遇到「CDP 已关闭」时由 reconnectRender() 重新
    // 拉 /json/list 找当前渲染层 webview、重连并重新 enable。逻辑层(appservice)与 IDE 顶层
    // 窗口在整个小程序生命周期内 target 稳定，无需重连。
    renderClient = await connectTarget(renderTargetId);
    opened.push(renderClient);
    logicClient = await connectTarget(logicTargetId);
    opened.push(logicClient);
  } catch (error) {
    await Promise.allSettled(opened.map((client) => client.close()));
    throw error;
  }
  // renderClient 当前实际指向的 target id。用于 ensureRenderTarget() 判断「是否需要切换」——
  // 仅靠 renderClient 变量本身看不出它是否已经跟当前路由脱节，必须单独记录 targetId 比对。
  let ideReconnectPromise = null;

  await ideClient.send('Runtime.enable').catch(() => {});
  await ideClient.send('Page.enable').catch(() => {});
  await logicClient.send('Runtime.enable').catch(() => {});

  // 逻辑层网络请求跟踪：渲染层 Resource Timing 看不到 appservice 的 wx.request，
  // 只有树 hash 时 wait_idle 会在“骨架已渲染、数据未返回”时假稳定。
  // Network.enable 不支持时 available=false，wait_idle 退回原判定（不阻断）。
  const logicNetPending = new Set();
  let logicNetAvailable = false;
  let logicNetLastActivityAt = 0;
  function wireLogicNetwork(client) {
    if (!client || typeof client.on !== 'function') return;
    logicNetPending.clear();
    // 新连接在 Network.enable 确认成功前不可宣称网络跟踪可用：否则重连后 enable 失败，
    // wait_idle 会拿旧连接的 available=true 误判逻辑层请求已空闲。
    logicNetAvailable = false;
    logicNetLastActivityAt = 0;
    try {
      client.on('Network.requestWillBeSent', (params) => {
        if (!params?.requestId) return;
        logicNetPending.add(params.requestId);
        logicNetLastActivityAt = Date.now();
      });
      const done = (params) => {
        if (!params?.requestId) return;
        logicNetPending.delete(params.requestId);
        logicNetLastActivityAt = Date.now();
      };
      client.on('Network.loadingFinished', done);
      client.on('Network.loadingFailed', done);
      client.send('Network.enable', {}).then(() => { logicNetAvailable = true; }).catch(() => {});
    } catch { /* 跟踪失败不影响主链 */ }
  }
  wireLogicNetwork(logicClient);

  // IDE 顶层连接重建采用 single-flight：截图、坐标探测和输入可能并发发现同一条半死连接，
  // 只允许其中一个真正建连，其余等待同一个 Promise，避免瞬间创建多条输入通道。
  async function reconnectIde(staleClient = ideClient) {
    if (ideReconnectPromise) return ideReconnectPromise;
    // 另一个调用已经替换了触发错误的旧连接时，直接复用新连接，避免迟到错误再次重连。
    if (staleClient !== ideClient && !ideClient.closed) return ideClient;
    ideReconnectPromise = (async () => {
      let targetId = ideTargetId;
      const list = await listTargets({ host, port, projectPath: options.projectPath }).catch(() => null);
      const selected = list ? selectIdeWindow(list, options.projectPath) : null;
      if (selected && selected.id) targetId = selected.id;
      const nextClient = await connectTarget(targetId);
      await nextClient.send('Runtime.enable').catch(() => {});
      await nextClient.send('Page.enable').catch(() => {});
      ideClient = nextClient;
      ideTargetId = targetId;
      try { staleClient.close(); } catch (e) { /* 旧连接可能已关闭 */ }
      return nextClient;
    })();
    try {
      return await ideReconnectPromise;
    } finally {
      ideReconnectPromise = null;
    }
  }

  function isTransportFailure(error) {
    return !!(error && typeof error.code === 'string' && error.code.startsWith('CDP_'));
  }

  function uncertainCommitError(error, phase, details = {}) {
    const wrapped = new Error(`动作提交状态不确定(${phase}): ${error.message}`);
    wrapped.code = 'ACTION_COMMIT_UNCERTAIN';
    wrapped.method = error.method || null;
    wrapped.delivery = 'unknown';
    wrapped.retryable = false;
    wrapped.needsReview = true;
    wrapped.phase = phase;
    wrapped.diagnostics = {
      transportCode: error.code,
      method: error.method || null,
      delivery: error.delivery || 'unknown',
      phase,
      ...details,
    };
    return wrapped;
  }

  // 幂等读取/移动可在重连后重试一次；副作用命令则只在明确 not_sent 时重发。
  async function sendIdeRecoverable(method, params) {
    const usedClient = ideClient;
    try {
      return await usedClient.send(method, params);
    } catch (error) {
      if (!isTransportFailure(error)) throw error;
      const client = await reconnectIde(usedClient);
      return client.send(method, params);
    }
  }

  async function sendIdeCommit(method, params, phase, details) {
    // 把「发出命令时用的连接」显式捕获并随错误传给 reconnectIde：默认参数在函数进入时
    // 才读 ideClient，并发场景下它已被另一个调用替换成新连接，`staleClient !== ideClient`
    // 恒不成立，旧守卫（迟到的错误不再重复重连）形同死代码。
    const usedClient = ideClient;
    try {
      return await usedClient.send(method, params);
    } catch (error) {
      if (!isTransportFailure(error)) throw error;
      // acknowledged：IDE 已明确回错误，命令确定性地未生效（参数非法/方法不支持等），
      // 属可修正的确定性失败——包装成「提交不确定」会触发无谓的通道重建、淹没原始错误，
      // 还会把用例强制拖到 needs_review。只有 unknown 才是真正无法判定是否送达。
      if (error.delivery === 'acknowledged') throw error;
      if (error.delivery !== 'not_sent') {
        await reconnectIde(usedClient).catch(() => {});
        throw uncertainCommitError(error, phase, details);
      }
      const client = await reconnectIde(usedClient);
      try {
        return await client.send(method, params);
      } catch (retryError) {
        if (isTransportFailure(retryError) && retryError.delivery === 'unknown') {
          await reconnectIde(client).catch(() => {});
          throw uncertainCommitError(retryError, phase, details);
        }
        throw retryError;
      }
    }
  }

  // coord-mapping 不缓存连接实例：动态代理把每次 evaluate 转发给当前 ideClient。
  const dynamicIdeClient = {
    evaluate(...args) {
      return sendIdeRecoverable('Runtime.evaluate', {
        expression: args[0],
        returnByValue: args[1]?.returnByValue !== false,
        awaitPromise: !!args[1]?.awaitPromise,
      }).then((r) => {
        if (r && r.exceptionDetails) throw new Error(`Runtime.evaluate 异常: ${r.exceptionDetails.text || 'unknown'}`);
        return r && r.result ? r.result.value : undefined;
      });
    },
  };

  // 建立/重建渲染层连接：拉当前 target 列表，选出栈顶页的渲染层 webview，重连并 enable。
  // 用于 reLaunch/navigateTo 后旧渲染 webview 被销毁的场景。找不到渲染层时抛错由调用方兜底。
  // 渲染层切换必须 single-flight：并发求值/截图可能同时发现同一条死连接，若各自建连会泄漏
  // 一条永远不关的连接，并可能让某次求值发到另一调用选中的 target 上。
  let renderSwitchPromise = null;
  function withRenderSwitch(operation) {
    if (renderSwitchPromise) return renderSwitchPromise;
    renderSwitchPromise = Promise.resolve()
      .then(operation)
      .finally(() => { renderSwitchPromise = null; });
    return renderSwitchPromise;
  }

  async function reconnectRender() {
    return withRenderSwitch(performRenderReconnect);
  }

  async function performRenderReconnect() {
    // 小程序每个页面是独立 __pageframe__ webview，navigateTo 会新建、页面栈可能存在多个渲染
    // webview。必须先向逻辑层问栈顶当前页路径、再拉 /json/list：反过来的话导航空窗期会用
    // 「旧列表快照 + 新路由」误报找不到 target。经 selectTargets 按 projectPath/parentId 选出
    // 匹配该路由的渲染层——与首次发现、IDE 重连、ensureRenderTarget 共用同一选择上下文。
    // 逻辑层不可读/路由为空时才允许单项目受限回退（唯一候选）；已存在多个 pageframe 时
// 仍按歧义 fail-fast，绝不猜栈顶页。已知路由在列表里暂未出现时短轮询等待（新 webview 注册有延迟）。
    let wantPath = '';
    let wantStackLength = 0;
    try {
      const info = await evalLogic(CURRENT_PAGE_EXPR);
      wantPath = info && !info.__err ? normalizeRoute(info.route) : '';
      wantStackLength = info && !info.__err && Number.isFinite(Number(info.stackLength)) ? Number(info.stackLength) : 0;
    } catch (e) { /* 逻辑层暂不可用，走回退 */ }
    const POLL_TIMEOUT = Number.isFinite(options.renderTargetPollTimeoutMs) ? options.renderTargetPollTimeoutMs : 3000;
    const POLL_INTERVAL = Number.isFinite(options.renderTargetPollIntervalMs) ? options.renderTargetPollIntervalMs : 300;
    const start = Date.now();
    let target = null;
    do {
      const list = await listTargets({ host, port, projectPath: options.projectPath }).catch(() => null);
      if (list) {
        const selected = selectTargets(list, { projectPath: options.projectPath, renderPath: wantPath || null });
        target = selected.renderWebview;
      }
      if (target || !wantPath) break;
      await sleep(POLL_INTERVAL);
    } while (Date.now() - start < POLL_TIMEOUT);
    if (!target && wantPath) throw new Error(`重连渲染层失败：未找到路由 ${wantPath} 对应的 webview`);
    if (!target) throw new Error('重连渲染层失败：未找到渲染层 webview');
    // 与 reconnectIde/reconnectLogic 同构：先建新连接并 enable 成功，再替换引用、关旧连接。
    // 反过来（先 close 再 await connect）在建连失败时会留下已关闭的死 client 和旧 targetId，
    // 后续 ensureRenderTarget 因 id 相同跳过切换，整条渲染通道废死。
    const nextClient = await connectTarget(target.id);
    await nextClient.send('Runtime.enable').catch(() => {});
    await nextClient.send('Page.enable').catch(() => {});
    const staleClient = renderClient;
    renderClient = nextClient;
    renderTargetId = target.id;
    renderTargetRoute = wantPath;
    renderTargetStackLength = wantStackLength;
    try { staleClient.close(); } catch (e) { /* 旧连接可能已关闭 */ }
    return renderClient;
  }

  // 主动核对 renderClient 当前连接的 target 是否仍对应逻辑层报告的当前路由；不一致则切换。
  // 背景：switchTab/navigateTo 等导航只在逻辑层执行 wx.xxx，从不触碰 renderClient；旧渲染层
  // webview 在页面切换后不一定立刻销毁/报错关闭（tabBar 切换是常态），若只依赖 reconnectRender()
  // 那种「捕获到 CDP 已关闭异常才重连」的被动触发，screenshot()/evalRender() 会静默读到/截到
  // 旧页面而不报任何错——真机验证过的隐蔽故障（见本文件 git 历史 CDP 截图卡在旧 tab 的 bug）。
  // 因此每次读渲染层前都主动核对一次，多花一次逻辑层求值 + 一次 /json/list 拉取的开销，
  // 用可预测的小延迟换取「截图/求值内容与当前路由一致」的正确性。
  async function ensureRenderTarget() {
    return withRenderSwitch(performEnsureRenderTarget);
  }

  async function performEnsureRenderTarget() {
    let wantPath = '';
    let wantStackLength = 0;
    let routeReadable = false;
    try {
      const info = await evalLogic(CURRENT_PAGE_EXPR);
      routeReadable = Boolean(info && !info.__err);
      wantPath = routeReadable ? normalizeRoute(info.route) : '';
      wantStackLength = routeReadable && Number.isFinite(Number(info.stackLength)) ? Number(info.stackLength) : 0;
    } catch (e) {
      // 路由不可读时不能静默沿用旧 target：那会把切换前页面的截图/DOM 当作当前页返回，
      // 正是本函数要防的隐蔽故障。重连逻辑层已由 evalLogic 内部处理，走到这里说明仍不可读。
      throw new Error(`渲染层操作无法确认当前页面路由，拒绝读取可能过期的页面内容: ${e.message}`);
    }
    if (!routeReadable || !wantPath) {
      // 空页面栈（如 reLaunch 空窗期）同样不能沿用旧 target：截图/DOM 会对不上当前路由。
      throw new Error('当前页面栈为空或路由不可读，拒绝在未知页面上执行渲染层操作');
    }
    // 路由与页面栈深度都没变且当前连接仍存活：最近一次确认的 target 仍是当前页，
    // 跳过重复的 /json/list 探测（高频 scroll 轮询/多次渲染求值不再放大 HTTP 开销）。
    // 页面栈深度能识别「同路由 navigateTo 压入新实例」；redirectTo/reLaunch 换实例时
    // 旧渲染连接会关闭或新路由不同，同样不会命中该缓存。
    if (wantPath === renderTargetRoute && wantStackLength === renderTargetStackLength
      && renderClient && !renderClient.closed) {
      return;
    }

    // 轮询等待目标路由对应的渲染层 webview target 出现在 /json/list 里。
    // switchTab/navigateTo/reLaunch 后新页面 webview 可能需要几百毫秒才在 target 列表中就绪，
    // 不等的话会截到旧 target（截图内容卡在旧页面）。最多等 3 秒，间隔 300ms 轮询。
    const POLL_TIMEOUT = Number.isFinite(options.renderTargetPollTimeoutMs) ? options.renderTargetPollTimeoutMs : 3000;
    const POLL_INTERVAL = Number.isFinite(options.renderTargetPollIntervalMs) ? options.renderTargetPollIntervalMs : 300;
    const start = Date.now();
    let target = null;
    do {
      const list = await listTargets({ host, port, projectPath: options.projectPath }).catch(() => null);
      if (list) {
        target = selectTargets(list, { projectPath: options.projectPath, renderPath: wantPath }).renderWebview;
        if (target) break;
      }
      await sleep(POLL_INTERVAL);
    } while (Date.now() - start < POLL_TIMEOUT);
    if (!target) throw new Error(`渲染 target 轮询超时(${POLL_TIMEOUT}ms)：未找到路由 ${wantPath} 对应的 webview`);
    if (target.id === renderTargetId && renderClient && !renderClient.closed) {
      renderTargetRoute = wantPath;
      renderTargetStackLength = wantStackLength;
      return;
    }
    // 先建成功后关旧（与 reconnectRender/reconnectIde 同构）：建连失败时旧连接与旧
    // targetId 原样保留，下次调用因 id 不同（或 closed）必然重选重试，不会留下死 client。
    const nextClient = await connectTarget(target.id);
    await nextClient.send('Runtime.enable').catch(() => {});
    await nextClient.send('Page.enable').catch(() => {});
    const staleClient = renderClient;
    renderClient = nextClient;
    renderTargetId = target.id;
    renderTargetRoute = wantPath;
    renderTargetStackLength = wantStackLength;
    try { staleClient.close(); } catch (e) { /* 旧连接可能已关闭 */ }
  }

  // 渲染层错误是否值得重连重试。除「连接已关闭」外必须包含命令超时：
  // 「CDP 命令超时(...)」时连接已被 invalidate，后续全部失败；发送失败/Socket 未打开
  // 也是 delivery='not_sent' 的可恢复传输错误，同样应重连读命令一次。
  // 优先按错误码判定，消息子串仅作旧实现的兼容回退。
  function isRenderClosedError(error) {
    const code = error && error.code;
    if (code === 'CDP_CONNECTION_CLOSED' || code === 'CDP_COMMAND_TIMEOUT'
      || code === 'CDP_SEND_FAILED' || code === 'CDP_SOCKET_NOT_OPEN') return true;
    const msg = String((error && error.message) || error || '');
    return msg.includes('CDP 已关闭') || msg.includes('CDP 连接已关闭')
      || msg.includes('CDP 命令超时') || msg.includes('CDP 命令发送失败')
      || msg.includes('CDP WebSocket 未处于 OPEN');
  }

  await renderClient.send('Runtime.enable').catch(() => {});
  await renderClient.send('Page.enable').catch(() => {});

  // 实测渲染层真实视口尺寸作为映射分母：模拟器 webview 的 bbox 对应「可视窗口」（约
  // 390×753），用它而非硬编码的设备屏幕高 844，否则 scaleY 偏小、纵向点击偏上点空。
  // 查询失败时回退兜底值，不阻断连接。
  let viewport = fallbackViewport;
  try {
    const vpProbe = await renderClient.send('Runtime.evaluate', {
      expression: VIEWPORT_EXPR, returnByValue: true, awaitPromise: true,
    });
    const vp = vpProbe && vpProbe.result ? vpProbe.result.value : null;
    if (vp && vp.innerWidth > 0 && (vp.innerHeight > 0 || vp.clientHeight > 0)) {
      viewport = { width: vp.innerWidth, height: vp.innerHeight || vp.clientHeight };
    }
  } catch (e) { /* 探测失败用兜底 viewport */ }

  // 坐标映射器：从 IDE 窗口里探测模拟器 webview 的 bbox，据此把小程序坐标换算到 IDE 窗口坐标。
  // 传 getRouteHint：小程序页面栈里历史页面的 __pageframe__ webview 不会销毁（同时多个
  // visible），且不同页面尺寸可能不同（真机实测 usercenter 比 home/category 高 73px）。
  // 不带 hint 探测会抓错页面的 bbox，导致坐标「派发成功却零跳转」且不报错——真机踩过的坑。
  // getRouteHint 在真正探测时（每次 toIdeCoord 调用）才执行，此时 evalLogic 已定义好，
  // 函数声明提升使这里的前向引用安全。
  const mapper = await createCoordMapper({
    ideClient: dynamicIdeClient,
    viewport,
    // 连接初始化时逻辑层可能尚未就绪，允许这一次受限的无 hint 探测；此后动作期
    // （tapXY/scrollAt/screenshotNative）routeHint 读取失败一律报错，绝不回退旧页几何。
    allowHintlessInit: true,
    getRouteHint: async () => {
      const info = await evalLogic(CURRENT_PAGE_EXPR);
      if (!info || info.__err) throw new Error('逻辑层页面栈不可读，无法确定当前路由');
      return normalizeRoute(info.route);
    },
    // 实时探测当前页可视区尺寸作为映射分母。与截图喂模型时 resize 用的 systemInfo
    // (innerWidth × clientHeight) 同源——两边坐标空间必须一致，否则换页后可视区高度变化
    // （home 834 / usercenter 932）会让 scaleY 算错、纵向落点整体偏移点空（真机踩坑）。
    getViewport: async () => {
      const vp = await evalRender(VIEWPORT_EXPR);
      if (vp && vp.innerWidth > 0 && (vp.clientHeight > 0 || vp.innerHeight > 0)) {
        return { width: vp.innerWidth, height: vp.clientHeight || vp.innerHeight };
      }
      return viewport;
    },
  }).catch(async (error) => {
    await Promise.allSettled([ideClient, renderClient, logicClient].map((client) => client.close()));
    throw error;
  });

  // 在逻辑层执行表达式并按值返回
  // 逻辑层求值。与 evalRender 的差别：appservice 在 reLaunch/切页时不会重建 target，
  // 但连接可能因瞬时超时被 cdp-client 废弃（_invalidate），此前无任何重连路径——一次
  // 幂等的只读探测超时就会把逻辑层永久废死，之后每次求值都报「CDP 已关闭」，
  // 把一次抖动放大成整条用例失败。故按错误码判定可恢复并重连重试一次。
  // sideEffect=true：导航/callMethod 等有副作用的表达式。CDP 超时/断连后无法确认
  // IDE 是否已执行，重放可能退两页/压两页/重复调用；只有 delivery='not_sent'
  // （确认未发出）才允许重连重试，其余统一返回 ACTION_COMMIT_UNCERTAIN 交给上层裁决。
  async function evalLogic(expression, { sideEffect = false } = {}) {
    const send = () => logicClient.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    let r;
    try {
      r = await send();
    } catch (error) {
      if (!isLogicRecoverableError(error)) throw error;
      if (sideEffect && error.delivery !== 'not_sent') {
        const uncertain = new Error(`逻辑层命令可能已执行但响应丢失（${error.code}），不自动重放: ${String(expression).slice(0, 80)}`);
        uncertain.code = 'ACTION_COMMIT_UNCERTAIN';
        uncertain.delivery = error.delivery;
        uncertain.cause = error;
        throw uncertain;
      }
      await reconnectLogic().catch(() => {});
      r = await send();
    }
    if (r && r.exceptionDetails) {
      throw new Error(`逻辑层求值异常: ${r.exceptionDetails.text || 'unknown'}`);
    }
    return r && r.result ? r.result.value : undefined;
  }

  // 逻辑层连接重建（single-flight，与 reconnectIde 同构）：target 不变，仅重连通道。
  let logicReconnectPromise = null;
  async function reconnectLogic(staleClient = logicClient) {
    if (logicReconnectPromise) return logicReconnectPromise;
    if (staleClient !== logicClient && !logicClient.closed) return logicClient;
    logicReconnectPromise = (async () => {
      // IDE 重编译/重开项目后 appservice target id 可能变化；不能永远重连旧 id。
      // 先重新发现逻辑层 target，发现失败才回退旧 id（兼容瞬时 /json/list 抖动）。
      let nextTargetId = logicTargetId;
      try {
        const list = await listTargets({ host, port, projectPath: options.projectPath });
        const selected = selectTargets(list, { projectPath: options.projectPath, allowRenderAmbiguity: true });
        if (selected.logicLayer?.id) nextTargetId = selected.logicLayer.id;
      } catch { /* 发现失败：保留旧 id 再试一次 */ }
      const nextClient = await connectTarget(nextTargetId);
      await nextClient.send('Runtime.enable').catch(() => {});
      wireLogicNetwork(nextClient);
      logicTargetId = nextTargetId;
      logicClient = nextClient;
      try { staleClient.close(); } catch (e) { /* 旧连接可能已关闭 */ }
      return nextClient;
    })();
    try {
      return await logicReconnectPromise;
    } finally {
      logicReconnectPromise = null;
    }
  }

  // 在渲染层执行表达式并按值返回。渲染 webview 可能被 reLaunch/navigateTo 销毁重建，
  // 遇「CDP 已关闭」时重连当前渲染层 webview 后重试一次。
  // 逻辑层错误是否可恢复（值得重连重试）：按错误码判定，不依赖消息子串——超时抛的是
  // 「CDP 命令超时(...)」，用子串匹配「CDP 已关闭」会漏判，把瞬时超时当成致命错误。
  function isLogicRecoverableError(error) {
    if (!error) return false;
    return error.code === 'CDP_COMMAND_TIMEOUT' || error.code === 'CDP_CONNECTION_CLOSED'
      || isRenderClosedError(error);
  }

  async function evalRender(expression) {
    await ensureRenderTarget();
    let r;
    try {
      r = await renderClient.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    } catch (error) {
      if (!isRenderClosedError(error)) throw error;
      // 用重连返回的 client 发重试：并发切换时全局 renderClient 可能已被另一调用替换，
      // 继续读全局变量可能把求值发到另一调用选中的页面上。
      const client = (await reconnectRender()) || renderClient;
      r = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    }
    if (r && r.exceptionDetails) {
      throw new Error(`渲染层求值异常: ${r.exceptionDetails.text || 'unknown'}`);
    }
    return r && r.result ? r.result.value : undefined;
  }

  // 渲染层写命令/写脚本统一提交路径：与 sendIdeCommit 同口径的投递语义。
  // 只有 delivery='not_sent'（确认未发出）才允许重连重试一次；unknown（超时/断连未确认）
  // 意味着命令/脚本可能已送达，重放会造成文本重复插入、二次点击或重复拖拽，故不重放，
  // 接管新连接后抛 ACTION_COMMIT_UNCERTAIN 交上层裁决。
  async function sendRenderCommit(method, params, phase, details = {}) {
    await ensureRenderTarget();
    const usedClient = renderClient;
    try {
      return await usedClient.send(method, params);
    } catch (error) {
      if (!isTransportFailure(error)) throw error;
      if (error.delivery === 'acknowledged') throw error;
      if (error.delivery !== 'not_sent') {
        await reconnectRender().catch(() => {});
        throw uncertainCommitError(error, phase, details);
      }
      const client = (await reconnectRender()) || renderClient;
      try {
        return await client.send(method, params);
      } catch (retryError) {
        if (isTransportFailure(retryError) && retryError.delivery === 'unknown') {
          await reconnectRender().catch(() => {});
          throw uncertainCommitError(retryError, phase, details);
        }
        throw retryError;
      }
    }
  }

  // 渲染层 Input 域命令（insertText / dispatchKeyEvent）：改走 sendRenderCommit——
  // 此前与 evalRender 同款「超时/断连一律重连重发」，会把已送达的输入/回车重放一次。
  // 实测（2026-12-17，小程序搜索框）：IDE 顶层窗口的 Input 域事件到不了渲染层原生
  // input——insertText 写入不生效、回车不触发小程序 input 的 confirm；只有渲染层 target 生效。
  async function sendRenderInput(method, params, phase, details) {
    return sendRenderCommit(method, params, phase, details);
  }

  // 渲染层有副作用的求值脚本（合成 TouchEvent 序列）：同样走 sendRenderCommit，
  // 不沿用 evalRender 的只读重试语义。
  async function evalRenderCommit(expression, phase, details = {}) {
    const r = await sendRenderCommit(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      phase,
      details,
    );
    if (r && r.exceptionDetails) {
      throw new Error(`渲染层求值异常: ${r.exceptionDetails.text || 'unknown'}`);
    }
    return r && r.result ? r.result.value : undefined;
  }

  // page 对象：只承载纯状态读取能力（坐标范式下不需要元素句柄）
  async function currentPage() {
    const info = await evalLogic(CURRENT_PAGE_EXPR);
    const route = info && !info.__err ? normalizeRoute(info.route) : '';
    return {
      path: route,
      query: (info && info.options) || {},
      // data(field?)：读栈顶页运行时数据；无 field 读整个 data
      async data(field) {
        return evalLogic(pageDataExpr(field));
      },
      // scrollTop()：走渲染层
      async scrollTop() {
        const v = await evalRender(SCROLL_TOP_EXPR);
        // 表达式内部异常返回 null：保持 NaN 让上层按「测量失败」处理，不能压成 0 冒充到顶。
        return v == null ? Number.NaN : Number(v);
      },
      // scrollLeft()：走渲染层，与 scrollTop() 同口径
      async scrollLeft() {
        const v = await evalRender(SCROLL_LEFT_EXPR);
        return v == null ? Number.NaN : Number(v);
      },
      // size()：文档尺寸（高度供 observe/scroll）
      async size() {
        const vp = await evalRender(VIEWPORT_EXPR);
        return { width: (vp && vp.innerWidth) || viewport.width, height: (vp && vp.scrollHeight) || 0 };
      },
      // callMethod：坐标范式一般不用，但保留——逻辑层调用栈顶页方法
      async callMethod(method, args) {
        return evalLogic(callMethodExpr(method, args), { sideEffect: true });
      },
    };
  }

  // 截图：截渲染层 webview，返回 PNG Buffer（上层 screenshot-capture 按 magic bytes 识别）。
  // 注意源项目 screenshot-capture 期望 mp.screenshot() 返回 Base64 字符串或 Buffer，这里返回 Buffer。
  async function screenshot() {
    await ensureRenderTarget();
    let r;
    try {
      r = await renderClient.send('Page.captureScreenshot', { format: 'png' });
    } catch (error) {
      if (!isRenderClosedError(error)) throw error;
      const client = (await reconnectRender()) || renderClient;
      r = await client.send('Page.captureScreenshot', { format: 'png' });
    }
    if (!r || !r.data) throw new Error('渲染层截图为空');
    return Buffer.from(r.data, 'base64');
  }

  // 原生截图：截「IDE 顶层窗口」全图，再裁出模拟器 webview 区域、缩放回 CSS 视口尺寸，
  // 返回 PNG Buffer。存在意义——渲染层截图（screenshot()）走的是 webview 的 Page.captureScreenshot，
  // 只含页面 DOM，抓不到 wx.showToast / 原生弹窗 / actionSheet 这类由微信原生层绘制、浮在
  // webview 之上的浮层（真机实证：连拍 6 帧渲染层截图字节完全一致且无 toast，而 IDE 窗口截图
  // 里 toast 清晰可见）。原生截图截的是整个 IDE 窗口，故能拍到这些浮层。
  //
  // 坐标空间一致性（关键）：裁剪区 = mapper.geometry() 实时探测的同一个 bbox × dpr（bbox 为
  // CSS 像素、IDE 窗口截图为设备像素），缩放目标 = 同一次探测的 viewport（CSS 尺寸）。因此
  // 输出图与渲染层截图同为「CSS 视口空间」，两者可互换喂给视觉/决策模型；且裁剪用的 bbox 与
  // tapXY 映射用的 bbox 同源，模型「看到的位置」与「点击落点」构造性对齐，不再有独立测量漂移。
  async function screenshotNative() {
    const geo = await mapper.geometry();
    const { bbox, dpr, viewport: vp } = geo || {};
    if (!bbox || !(bbox.w > 0) || !(bbox.h > 0)) throw new Error('原生截图无有效 bbox');
    const r = await sendIdeRecoverable('Page.captureScreenshot', { format: 'png' });
    if (!r || !r.data) throw new Error('IDE 窗口截图为空');
    const full = Buffer.from(r.data, 'base64');

    const scale = Number(dpr) > 0 ? Number(dpr) : 1;
    // IDE 窗口截图为设备像素：bbox（CSS）× dpr 得到截图内的裁剪区。四舍五入并 clamp 到图像内。
    const left = Math.max(0, Math.round(bbox.x * scale));
    const top = Math.max(0, Math.round(bbox.y * scale));
    const cropW = Math.max(1, Math.round(bbox.w * scale));
    const cropH = Math.max(1, Math.round(bbox.h * scale));
    const targetW = Math.max(1, Math.round((vp && vp.width) || viewport.width));
    const targetH = Math.max(1, Math.round((vp && vp.height) || viewport.height));

    // 先按实时几何裁剪，再以双线性插值恢复 CSS 视口；裁剪函数负责边界 clamp。
    const cropped = cropPng(full, { left, top, width: cropW, height: cropH });
    return resizePng(cropped, { width: targetW, height: targetH });
  }

  // systemInfo：供 observe/scroll 读窗口高度。用渲染层视口高度。
  async function systemInfo() {
    const vp = await evalRender(VIEWPORT_EXPR);
    return {
      windowHeight: (vp && vp.clientHeight) || viewport.height,
      windowWidth: (vp && vp.innerWidth) || viewport.width,
    };
  }

  // 落点吸附：模型目测小控件（tabBar 标签/按钮/图标）时 y 常读偏十几像素落到热区边缘外而
  // 点击无效（真机实证）。点击前在渲染层用 elementFromPoint 找命中元素，若为小控件则把落点
  // 吸附到其几何中心，纠正读图偏差；大容器保留原始落点。探测失败静默回退原始 (x,y)，不阻断点击。
  async function resolveTapPoint(x, y) {
    try {
      const probe = await evalRender(buildSnapExpression(x, y));
      // 注入脚本用实时 window 尺寸算吸附阈值；Node 侧若继续用建连时缓存的 viewport，
      // 页面切换后两次判定会不一致。优先使用同一次探测返回的实时视口。
      const live = probe?.viewport;
      const vp = live && Number(live.width) > 0 && Number(live.height) > 0 ? live : viewport;
      const picked = pickTapPoint({ x, y }, probe, vp);
      return { x: picked.x, y: picked.y };
    } catch (e) {
      return { x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0) };
    }
  }

  const mouseEvent = (type, ideX, ideY) => ({
    type, x: ideX, y: ideY, button: 'left', clickCount: 1,
  });

  // press 是点击/长按的提交边界。press 一旦可能送达就绝不重发；只在新连接补 release，
  // 防止 IDE 保持按下态，并把 unknown 原样交给工具层结合动作后状态裁决。
  async function dispatchPointerGesture(x, y, holdMs, actionKind, resolvedPoint = null) {
    const p = resolvedPoint || await resolveTapPoint(x, y);
    const { ideX, ideY } = await mapper.toIdeCoord(p.x, p.y);
    await sendIdeRecoverable('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: ideX, y: ideY,
    });

    try {
      await sendIdeCommit(
        'Input.dispatchMouseEvent',
        mouseEvent('mousePressed', ideX, ideY),
        `${actionKind}.press`,
        { ideX, ideY },
      );
    } catch (error) {
      if (error.code === 'ACTION_COMMIT_UNCERTAIN') {
        await sendIdeRecoverable(
          'Input.dispatchMouseEvent', mouseEvent('mouseReleased', ideX, ideY),
        ).catch(() => {});
      }
      throw error;
    }

    await sleep(holdMs);
    // release 的 unknown 绝不再补发：unknown 的语义正是「第一条 mouseReleased 可能已送达」，
    // 而 Chromium 在 mouseup 上生成 click——重复 release 会在同一坐标再触发一次业务点击
    // （重复领券/重复提交）。press 分支补 release 是必要的（防止 IDE 停在按下态），
    // release 分支则不需要：按下态要么已释放，要么随旧连接废弃而失效。
    await sendIdeCommit(
      'Input.dispatchMouseEvent',
      mouseEvent('mouseReleased', ideX, ideY),
      `${actionKind}.release`,
      { ideX, ideY, pressAcknowledged: true },
    );
    return { ideX, ideY, delivery: 'acknowledged' };
  }

  // 触摸点击：渲染层合成 touch 序列 + IDE 输入桥 click 同时派发，对齐真实用户手势语义。
  // 实测（2026-12-17，小程序筛选入口）：IDE 输入桥的 press/release 只产生 click
  // 事件，uni-app 组件的 @tap（绑定 touchstart/touchend，如 advanced-filter 筛选入口）
  // 不触发；合成 TouchEvent 则能触发 @tap。合成事件不可信，不派发 mouse 合成 click，
  // 故两类监听需同时派发（真实用户手势下 touch 与 click 本来都会发生，不会重复触发）。
  async function touchTap(x, y) {
    const expr = `(async () => {
      const mk = (type, cx, cy, target) => {
        const t = new Touch({ identifier: 1, target, clientX: cx, clientY: cy, pageX: cx, pageY: cy, radiusX: 2, radiusY: 2, rotationAngle: 0, force: 1 });
        return new TouchEvent(type, { cancelable: true, bubbles: true, composed: true, touches: type === 'touchend' ? [] : [t], targetTouches: type === 'touchend' ? [] : [t], changedTouches: [t] });
      };
      const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
      if (!el) return { ok: false, error: '点击点 (${Math.round(x)},${Math.round(y)}) 不在任何元素上' };
      el.dispatchEvent(mk('touchstart', ${Math.round(x)}, ${Math.round(y)}, el));
      await new Promise(r => setTimeout(r, 50));
      el.dispatchEvent(mk('touchend', ${Math.round(x)}, ${Math.round(y)}, el));
      return { ok: true };
    })()`;
    let result;
    try {
      result = await evalRenderCommit(expr, 'touch.tap', { x: Math.round(x), y: Math.round(y) });
    } catch (error) {
      // 合成 touch 投递未知：可能已触发 @tap，绝不能再补 IDE click（二次点击）。
      if (error?.code === 'ACTION_COMMIT_UNCERTAIN') throw error;
      return { ok: false, error: `渲染层合成 touch 点击失败: ${String(error?.message ?? error)}` };
    }
    if (result && result.ok === false) return result;
    return { ok: true };
  }

  async function tapXY(x, y) {
    const p = await resolveTapPoint(x, y);
    // 先派发合成 touch（不依赖 IDE 桥，失败也要补 IDE click 保证 @click 元素不丢）
    const touch = await touchTap(p.x, p.y);
    const { ideX, ideY } = await mapper.toIdeCoord(p.x, p.y);
    try {
      await sendIdeCommit(
        'Input.dispatchMouseEvent',
        mouseEvent('mousePressed', ideX, ideY),
        'tap.press',
        { ideX, ideY, touchOk: touch.ok },
      );
    } catch (error) {
      if (error.code === 'ACTION_COMMIT_UNCERTAIN') {
        await sendIdeRecoverable(
          'Input.dispatchMouseEvent', mouseEvent('mouseReleased', ideX, ideY),
        ).catch(() => {});
      }
      throw error;
    }
    await sleep(clickSettleMs);
    await sendIdeCommit(
      'Input.dispatchMouseEvent',
      mouseEvent('mouseReleased', ideX, ideY),
      'tap.release',
      { ideX, ideY },
    );
    return { ideX, ideY, delivery: 'acknowledged' };
  }

  // wheel 自身就是副作用提交；unknown 时只重连，不重放滚轮，由上层检查滚动位置后态。
  async function scrollAt(x, y, { deltaX = 0, deltaY = 0 } = {}) {
    // 视口中心不一定是滚动区域：先在渲染层按非零轴找中心点所属的可滚动容器，落到它的中心。
    // 找不到时回退原坐标（document 滚动）。
    const axis = deltaX !== 0 ? 'x' : 'y';
    let target = null;
    try { target = await evalRender(scrollablePointExpr(x, y, axis)); } catch { /* 探测失败回退原坐标 */ }
    const px = Number(target?.x);
    const py = Number(target?.y);
    const sx = Number.isFinite(px) ? px : x;
    const sy = Number.isFinite(py) ? py : y;
    const { ideX, ideY } = await mapper.toIdeCoord(sx, sy);
    await sendIdeCommit('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: ideX, y: ideY, deltaX, deltaY,
    }, 'scroll.wheel', { ideX, ideY, deltaX, deltaY });
    return { ideX, ideY, delivery: 'acknowledged' };
  }

  // 横向/斜向拖动手势（swiper 轮播、横向 scroll-view）：在渲染层合成 TouchEvent 序列。
  // 不走 IDE 输入桥：实测该桥只把 press/release 合成为 click（tap 可用），
  // press+move 的拖拽序列整段被丢弃（swiper 收不到 touchmove，2026-12-16 真机验证）；
  // 渲染层合成 TouchEvent 是 uni-app swiper/scroll-view 唯一响应的横向手势通道。
  // 合成事件不走 exparser 的 tap 合成，不会误触「即将打开其他小程序」确认弹窗。
  async function swipeXY(x, y, deltaX, { durationMs = 300, stepMs = 40 } = {}) {
    const steps = Math.max(2, Math.min(12, Math.round(durationMs / stepMs)));
    // 坐标在 Node 侧先取整再插值：内层脚本的变量名若出现在模板串里会被外层求值（ReferenceError）。
    const sx = Math.round(x);
    const sy = Math.round(y);
    const ex = Math.round(x + deltaX);
    // 脚本在渲染层执行：每步 move 前重取 elementFromPoint（转场中节点可能重建）。
    const expr = `(async () => {
      const mkTouch = (type, cx, cy, target) => {
        const t = new Touch({ identifier: 1, target, clientX: cx, clientY: cy, pageX: cx, pageY: cy, radiusX: 2, radiusY: 2, rotationAngle: 0, force: 1 });
        return new TouchEvent(type, { cancelable: true, bubbles: true, composed: true, touches: type === 'touchend' ? [] : [t], targetTouches: type === 'touchend' ? [] : [t], changedTouches: [t] });
      };
      const startX = ${sx}, endX = ${ex}, y = ${sy};
      const el = document.elementFromPoint(startX, y);
      if (!el) return { ok: false, error: 'swipe 起点 (${sx},${sy}) 不在任何元素上' };
      el.dispatchEvent(mkTouch('touchstart', startX, y, el));
      for (let i = 1; i <= ${steps}; i++) {
        const cx = Math.round(startX + (${deltaX} * i) / ${steps});
        const cur = document.elementFromPoint(cx, y) || el;
        cur.dispatchEvent(mkTouch('touchmove', cx, y, cur));
        await new Promise(r => setTimeout(r, ${stepMs}));
      }
      el.dispatchEvent(mkTouch('touchend', endX, y, el));
      return { ok: true };
    })()`;
    let result;
    try {
      result = await evalRenderCommit(expr, 'swipe.touch', { sx, sy, deltaX });
    } catch (error) {
      if (error?.code === 'ACTION_COMMIT_UNCERTAIN') throw error;
      return { ok: false, error: `渲染层合成 touch 拖拽失败: ${String(error?.message ?? error)}` };
    }
    if (result && result.ok === false) return { ok: false, error: result.error };
    return { delivery: 'acknowledged' };
  }

  // 输入序列中的每一条键盘命令都可能改变输入框；unknown 后不重放整段输入。
  // 键盘/文本输入走渲染层 target（sendRenderInput）：IDE 顶层窗口的 Input 域事件到不了
  // 渲染层原生 input（insertText 不生效、全选删除无效），渲染层才触发 Vue 的 input 回调。
  async function typeXY(x, y, value, { clear = false } = {}) {
    await tapXY(x, y);
    await sleep(clickSettleMs);
    if (clear) {
      // 全选修饰键必须按宿主平台二选一：macOS 上 Ctrl+A 是「移到行首」而非全选，
      // 先 Meta+A 再 Ctrl+A 会取消选区，随后的 Backspace 在行首成为 no-op，旧文本残留。
      const selectAllModifier = process.platform === 'darwin' ? 4 : 2;
      await sendRenderInput('Input.dispatchKeyEvent', {
        type: 'keyDown', modifiers: selectAllModifier, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
      }, 'input.select_all_down', { x, y });
      await sendRenderInput('Input.dispatchKeyEvent', {
        type: 'keyUp', modifiers: selectAllModifier, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
      }, 'input.select_all_up', { x, y });
      await sendRenderInput('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8,
      }, 'input.backspace_down', { x, y });
      await sendRenderInput('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8,
      }, 'input.backspace_up', { x, y });
      await sleep(60);
    }
    const text = String(value == null ? '' : value);
    // 诊断只记录长度，不把输入内容（可能是凭据）写进错误详情。
    await sendRenderInput(
      'Input.insertText',
      { text },
      'input.insert_text',
      { x, y, length: text.length },
    );
    return { ok: true, delivery: 'acknowledged' };
  }

  async function longpressXY(x, y, holdMs = 350) {
    const hold = Math.max(50, Math.round(Number(holdMs) || 350));
    const p = await resolveTapPoint(x, y);
    // 与 tapXY 同口径：先派发渲染层合成 TouchEvent，满足 uni-app @longpress 等触摸监听；
    // 再走 IDE 输入桥派发鼠标长按，覆盖只监听鼠标事件的页面。合成 touch unknown 后绝不
    // 继续发 IDE press，避免同一个长按触发两次（可能弹出两次菜单/二次操作）。
    const touch = await touchLongPress(p.x, p.y, hold);
    const gesture = await dispatchPointerGesture(p.x, p.y, hold, 'longpress', p);
    return { ...gesture, touchOk: touch?.ok !== false };
  }

  async function touchLongPress(x, y, holdMs) {
    const sx = Math.round(x);
    const sy = Math.round(y);
    const expr = `(async () => {
      const mk = (type, cx, cy, target) => {
        const t = new Touch({ identifier: 1, target, clientX: cx, clientY: cy, pageX: cx, pageY: cy, radiusX: 2, radiusY: 2, rotationAngle: 0, force: 1 });
        return new TouchEvent(type, { cancelable: true, bubbles: true, composed: true, touches: type === 'touchend' ? [] : [t], targetTouches: type === 'touchend' ? [] : [t], changedTouches: [t] });
      };
      const el = document.elementFromPoint(${sx}, ${sy});
      if (!el) return { ok: false, error: '长按点 (${sx},${sy}) 不在任何元素上' };
      el.dispatchEvent(mk('touchstart', ${sx}, ${sy}, el));
      await new Promise(r => setTimeout(r, ${holdMs}));
      el.dispatchEvent(mk('touchend', ${sx}, ${sy}, el));
      return { ok: true };
    })()`;
    let result;
    try {
      result = await evalRenderCommit(expr, 'touch.longpress', { x: sx, y: sy, holdMs });
    } catch (error) {
      if (error?.code === 'ACTION_COMMIT_UNCERTAIN') throw error;
      return { ok: false, error: `渲染层合成长按失败: ${String(error?.message ?? error)}` };
    }
    if (result && result.ok === false) return result;
    return { ok: true };
  }

  // 回车三连：rawKeyDown + char + keyUp，必须发到渲染层（见 sendRenderInput 注释）。
  // 只发 keyDown+keyUp 不会触发小程序 input 的 confirm（实测：搜索框回车无反应，
  // 补 char 后成功触发 em-search @confirm → 搜索弹层打开）。
  async function pressEnter() {
    await sendRenderInput('Input.dispatchKeyEvent', {
      type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    }, 'enter.key_down');
    await sendRenderInput('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r' }, 'enter.char');
    await sendRenderInput('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    }, 'enter.key_up');
    return { ok: true, delivery: 'acknowledged' };
  }

  // 读取 tabBar 配置（逻辑层）
  async function readTabBarConfig() {
    return evalLogic(TABBAR_EXPR);
  }

  // 逻辑层调用小程序导航 API（switchTab/navigateTo/reLaunch/navigateBack），作为坐标点击的兜底/初始化。
  async function invokeNav(api, arg) {
    // 导航可能重建同路由页面实例（如 reLaunch 重置当前页），先作废渲染 target 缓存，
    // 下一次渲染操作必须重新拉 /json/list 确认最新 webview，不能复用旧 target。
    renderTargetRoute = '';
    renderTargetStackLength = -1;
    return evalLogic(invokeNavExpr(api, arg), { sideEffect: true });
  }

  function logicNetworkState() {
    return { available: logicNetAvailable, pending: logicNetPending.size, lastActivityAt: logicNetLastActivityAt };
  }

  async function disconnect() {
    await Promise.allSettled([ideClient.close(), renderClient.close(), logicClient.close()]);
  }

  return {
    // automator 兼容面（agent-runner/action-executor 依赖）
    currentPage,
    screenshot,
    screenshotNative,
    systemInfo,
    logicNetworkState,
    disconnect,
    // 导航 API（兜底/初始化用）
    switchTab: (url) => invokeNav('switchTab', url),
    navigateTo: (url) => invokeNav('navigateTo', url),
    reLaunch: (url) => invokeNav('reLaunch', url),
    navigateBack: () => invokeNav('navigateBack'),
    pageScrollTo: async (top) => {
      const applied = await evalRenderCommit(scrollToExpr(top), 'page.scroll_to', { top });
      if (applied === false) throw new Error(`页面滚动到 ${top} 失败`);
    },
    // CDP 坐标范式专属能力（cdp-tools 使用）
    tapXY,
    swipeXY,
    scrollAt,
    typeXY,
    longpressXY,
    pressEnter,
    readTabBarConfig,
    reconnectRender,
    evalLogic,
    evalRender,
    // 供诊断/重探坐标映射
    remeasure: () => mapper.remeasure(),
    _targets: targets,
  };
}

export { connectCdpMp, normalizeRoute, buildSnapExpression, pickTapPoint };

