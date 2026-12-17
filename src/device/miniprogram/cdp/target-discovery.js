// CDP target 发现：拉取 /json/list 并识别三个关键 target
// ----------------------------------------------------------------------------
// 微信开发者工具（Electron 内核）在 --remote-debugging-port 上暴露多个 CDP target，
// 本方案需要其中三个，各司其职（均为真机调试验证得出的分工）：
//   1. IDE 顶层窗口 (electron-project.html)：坐标输入注入 + 模拟器 bbox 探测。
//      这是唯一能让点击真正合成小程序 tap 的通道——直接往渲染层注入事件不触发 tap。
//   2. 渲染层 webview (Webview: pages/xxx)：干净的小程序画面截图 + 页面 data 读取。
//   3. 逻辑层 webview (小程序逻辑层)：getCurrentPages()/页面栈只在逻辑层有定义。
//
// targetId 每次重启开发者工具都会变，必须实时拉取、不能缓存跨会话。纯通用发现逻辑。

const DEFAULT_HOST = '127.0.0.1';

// 从 CDP HTTP 端点拉取全部 target 列表（/json/list）
async function fetchTargets({ host = DEFAULT_HOST, port, timeoutMs = 5000 } = {}) {
  if (!port) throw new Error('fetchTargets 需要 port');
  const url = `http://${host}:${port}/json/list`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetch(url, { signal: controller.signal });
    } catch (error) {
      throw new Error(`拉取 CDP target 列表失败(${url}): ${error.message}`);
    }
    if (!response.ok) throw new Error(`CDP target 列表 HTTP ${response.status}`);
    // body 读取同样受超时约束：对端接受连接后挂起 body 不能无限等待。
    let list;
    try {
      list = await response.json();
    } catch (error) {
      throw new Error(`CDP target 列表 JSON 解析失败(${url}): ${error.message}`);
    }
    if (!Array.isArray(list)) throw new Error('CDP target 列表格式非法');
    return list;
  } finally {
    clearTimeout(timer);
  }
}

// 判定是否 IDE 顶层项目窗口。两种开发者工具形态都要认（真机验证）：
//   1. 原生 Windows/Mac 开发者工具：url 含 electron-project.html。
//   2. msojocs 的 Linux 移植版（NW.js）：IDE 顶层是 chrome-extension 下的 html/index.html，
//      带 projectpath= 与 devtype=miniprogram 查询串（区别于 entrance.html 等其它扩展页）。
// 这个 target 必须是承载模拟器 <webview> 的那个页面——两形态下渲染层 webview 的 parentId
// 都指向它，故坐标探测脚本 querySelectorAll('webview') 能在其中找到模拟器帧。
const ELECTRON_PROJECT_PATTERN = /(?:^|\/)electron-project(?:-lite|-autotest|-eval|-hybird)?\.html(?:[?#]|$)/;

function isIdeWindow(t) {
  const url = typeof t.url === 'string' ? t.url : '';
  if (ELECTRON_PROJECT_PATTERN.test(url)) return true;
  return t.type === 'page'
    && /html\/index\.html\?/.test(url)
    && /projectpath=/.test(url)
    && /devtype=miniprogram/.test(url);
}

// 判定是否小程序渲染层 webview。两种形态：
//   1. 原生开发者工具：title 形如 "Webview: pages/xxx"。
//   2. msojocs Linux 版：title 统一为 "wechat-devtools"，靠 url 里的 __pageframe__/pages/xxx
//      识别（渲染层页面帧的 URL 特征），逻辑层的 appservice URL 不含 __pageframe__ 天然排除。
function isRenderWebview(t) {
  if (t.type !== 'webview') return false;
  if (typeof t.title === 'string' && /^Webview:\s*/i.test(t.title)) return true;
  return typeof t.url === 'string' && /__pageframe__\//.test(t.url);
}

// 判定是否小程序逻辑层 webview：title 为 "小程序逻辑层"（appservice）
function isLogicLayer(t) {
  return t.type === 'webview'
    && typeof t.title === 'string'
    && (t.title.includes('逻辑层') || /appservice/i.test(t.url || ''));
}

// 提取当前渲染层 webview 对应的页面路径。三种形态（真机验证）：
//   1. 原生开发者工具：title 形如 "Webview: pages/home/home"。
//   2. msojocs Linux 版首页/tabBar 页：路径直接在 url 段里
//      （http://127.0.0.1:31451/__pageframe__/pages/usercenter/index）。
//   3. msojocs Linux 版 navigateTo 打开的页面：url 为 __pageframe__/instanceframe.html，
//      真实路径在 pageName 查询参数里（__pageframe__/instanceframe.html?pageName=pages/xxx）。
//      不解析 pageName 会得到 "instanceframe.html"，页面切换后就匹配不上逻辑层栈顶页路径，
//      ensureRenderTarget/reconnectRender 会选错渲染层 webview（真机踩坑）。
// 返回值需与逻辑层 normalizeRoute(route) 可比对（reconnectRender/ensureRenderTarget 用它选栈顶页）。
function normalizePagePath(value) {
  let path = String(value || '');
  if (path.endsWith('.html')) path = path.slice(0, -'.html'.length);
  while (path.startsWith('/')) path = path.slice(1);
  while (path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

function renderPagePath(t) {
  if (!isRenderWebview(t)) return null;
  if (typeof t.title === 'string') {
    const title = t.title.trim();
    if (title.toLowerCase().startsWith('webview:')) {
      return normalizePagePath(title.slice('webview:'.length).trim());
    }
  }
  const url = typeof t.url === 'string' ? t.url : '';
  // instanceframe.html?pageName=pages/xxx —— 路径在查询参数里
  const pn = /[?&]pageName=([^&#]+)/.exec(url);
  if (pn) {
    try { return normalizePagePath(decodeURIComponent(pn[1])); } catch (e) { return normalizePagePath(pn[1]); }
  }
  // __pageframe__/pages/xxx —— 路径直接在段里
  const um = /__pageframe__\/([^?#]+)/.exec(url);
  if (!um) return null;
  const seg = normalizePagePath(um[1]);
  // instanceframe.html 本身不是页面路径，且此时无 pageName 可提取，返回 null 交由上层回退
  if (/^instanceframe(?:\.html)?$/i.test(seg)) return null;
  return seg;
}

function projectPathOf(target) {
  const url = typeof target.url === 'string' ? target.url : '';
  const question = url.indexOf('?');
  if (question < 0) return null;
  const hash = url.indexOf('#', question);
  const query = url.slice(question + 1, hash < 0 ? undefined : hash);
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = (eq < 0 ? part : part.slice(0, eq)).toLowerCase();
    if (!key.endsWith('projectpath')) continue;
    const raw = eq < 0 ? '' : part.slice(eq + 1);
    try { return decodeURIComponent(raw); } catch (error) { return null; }
  }
  return null;
}

function targetBelongsTo(target, ideWindow) {
  if (!target.parentId || !ideWindow.id) return true;
  return target.parentId === ideWindow.id;
}

function uniqueTarget(candidates, label, projectPath) {
  if (candidates.length > 1) {
    throw new Error(`CDP ${label} target 存在歧义${projectPath ? `（项目 ${projectPath}）` : ''}，共 ${candidates.length} 个候选`);
  }
  return candidates[0] || null;
}

function selectIdeWindow(list, projectPath) {
  const windows = list.filter(isIdeWindow);
  if (projectPath != null && String(projectPath).trim()) {
    const wanted = String(projectPath).trim();
    const matches = windows.filter((target) => projectPathOf(target) === wanted);
    const ideWindow = uniqueTarget(matches, 'IDE 项目窗口', wanted);
    if (!ideWindow) throw new Error(`未找到 projectPath=${wanted} 对应的 IDE 项目窗口`);
    return ideWindow;
  }
  return uniqueTarget(windows, 'IDE 项目窗口（请显式提供 projectPath）');
}

// projectPath 是显式项目选择器，不从页面路由推断。无 parentId 的旧单项目 target 保留受限回退。
// allowRenderAmbiguity：仅供连接初始化使用。同一项目内页面栈可能同时存在多个渲染 webview
// （历史页不会销毁），此时无法在尚未读取路由前判定栈顶页。连接阶段允许先取任一候选建连，
// 随后每次渲染求值都会由 ensureRenderTarget 按逻辑层路由校正；多项目歧义仍然 fail-fast，
// 因为 IDE 窗口已按 projectPath/parentId 收敛到单一项目。
function selectTargets(list, { projectPath = null, renderPath = null, allowRenderAmbiguity = false } = {}) {
  const ideWindow = selectIdeWindow(list, projectPath);
  const renderCandidates = list.filter(
    (target) => isRenderWebview(target) && !/devtools/i.test(target.url || '') && targetBelongsTo(target, ideWindow),
  );
  const matchingRender = renderPath ? renderCandidates.filter((target) => renderPagePath(target) === renderPath) : renderCandidates;
  // 同一路由可能在页面栈里保留多个实例（详情页→详情页、文章→文章，仅 options/query 不同）。
  // 此时不是跨项目歧义，不能把整条链路判死：新页面通常是最近创建的 target，列表末端更接近栈顶。
  // 跨项目歧义已由 ideWindow/projectPath 收敛，仍由 uniqueTarget 负责。
  const canPickNewest = Boolean(renderPath) || allowRenderAmbiguity;
  const renderWebview = (canPickNewest && matchingRender.length > 1)
    ? matchingRender[matchingRender.length - 1]
    : uniqueTarget(matchingRender, '渲染层', projectPath);
  const logicLayer = uniqueTarget(list.filter(
    (target) => isLogicLayer(target) && targetBelongsTo(target, ideWindow),
  ), '逻辑层', projectPath);
  return { ideWindow, renderWebview, logicLayer };
}

// 轮询等待三个关键 target 就绪（开发者工具刚启动时项目还在加载，webview 尚未出现）。
// 返回 { ideWindow, renderWebview, logicLayer, list }；超时抛错并附上当时可见的 title
// 列表，便于诊断（例如只有 entrance 页说明项目还没加载完）。
async function waitForTargets({
  host = DEFAULT_HOST,
  port,
  timeoutMs = 60000,
  intervalMs = 1500,
  require: required = ['ideWindow', 'renderWebview', 'logicLayer'],
  renderPath = null,
  projectPath = null,
  allowRenderAmbiguity = false,
} = {}) {
  const start = Date.now();
  let lastList = [];
  while (Date.now() - start < timeoutMs) {
    try {
      lastList = await fetchTargets({ host, port });
      const selected = selectTargets(lastList, { projectPath, renderPath, allowRenderAmbiguity });
      const ready = required.every((key) => selected[key]);
      if (ready) return { ...selected, list: lastList };
    } catch (error) {
      if (/歧义|projectPath/.test(error.message)) throw error;
      // 端点未就绪时继续轮询
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const titles = lastList.map((t) => `${t.type}:${t.title || t.url || ''}`.slice(0, 60));
  throw new Error(
    `等待 CDP target 就绪超时(${timeoutMs}ms)，需要 [${required.join(', ')}]，当前可见: ${JSON.stringify(titles)}`,
  );
}

// 便捷封装：轮询等待三个 target 就绪，返回 cdp-mp 使用的短键形态 { ide, render, logic }。
// 每个 target 保留 /json/list 原始字段（含 id / webSocketDebuggerUrl），供建连使用。
async function discoverTargets({ host = DEFAULT_HOST, port, timeoutMs = 60000, intervalMs = 1500, projectPath = null, renderPath = null, allowRenderAmbiguity = false } = {}) {
  const { ideWindow, renderWebview, logicLayer, list } = await waitForTargets({
    host, port, timeoutMs, intervalMs, projectPath, renderPath, allowRenderAmbiguity,
  });
  return { ide: ideWindow, render: renderWebview, logic: logicLayer, list };
}

export {
  fetchTargets,
  selectIdeWindow,
  selectTargets,
  waitForTargets,
  discoverTargets,
  isIdeWindow,
  isRenderWebview,
  isLogicLayer,
  renderPagePath,
  DEFAULT_HOST,
};

