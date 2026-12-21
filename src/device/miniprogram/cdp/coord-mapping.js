// 坐标映射：小程序内部坐标 → IDE 顶层窗口坐标
// ----------------------------------------------------------------------------
// 本方案唯一可行的点击路径是「往 IDE 顶层窗口的模拟器区域派发鼠标事件」（真机验证：
// 直接往渲染层 webview 注入 mouse/touch 事件都能命中 DOM 却不触发小程序 tap，因为绕过
// 了开发者工具的输入桥）。因此需要把「小程序内部 css 坐标」换算成「IDE 窗口坐标」。
//
// 换算钥匙 = 模拟器 webview 在 IDE 窗口里的 bounding box + 缩放比：
//   ideX = bbox.x + 小程序x × scaleX
//   ideY = bbox.y + 小程序y × scaleY
// 其中 scaleX = bbox.w / 小程序视口宽（css px）。真机实测：模拟器 webview (844,161)
// 312×602，小程序视口 390×753 → 缩放比 0.8。这些数随窗口尺寸/机型/模拟器缩放变化，
// 不是常量，每次会话必须实时探测。通用逻辑，不含任何项目特定值。

// 模拟器 webview bbox 探测表达式已抽到 cdp-scripts（与其它注入 JS 集中管理）。
// buildProbeExpression(routeHint) 生成「在 IDE 窗口里挑出当前栈顶页对应 __pageframe__
// webview 并返回其 bbox+dpr」的注入脚本；探测原理与多页面栈选中逻辑见 cdp-scripts 内注释。
import { buildProbeExpression } from './cdp-scripts.js';

// 通过已连接的 IDE 窗口 CDP client 探测模拟器几何。routeHint 为当前逻辑层栈顶页路径
// （如 "pages/usercenter/index"），用于在多页面栈共存时挑中正确的渲染层 webview。
async function probeSimulatorBox(ideClient, routeHint) {
  const value = await ideClient.evaluate(buildProbeExpression(routeHint), { returnByValue: true });
  let parsed;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch (error) {
    throw new Error(`模拟器 bbox 探测返回非法: ${String(value).slice(0, 120)}`);
  }
  if (!parsed || !parsed.bbox) {
    throw new Error('未能在 IDE 窗口中定位模拟器 webview（bbox 为空）');
  }
  return parsed;
}

// 依据模拟器 bbox 与小程序视口尺寸建立坐标映射器。
// viewport: 小程序视口 css 尺寸 {width,height}（来自 systemInfo 的 windowWidth/Height，
// 或截图尺寸/dpr 推算）。返回 { toIde(x,y), scaleX, scaleY, bbox, viewport }。
function createMapper({ bbox, viewport }) {
  if (!bbox || !(bbox.w > 0) || !(bbox.h > 0)) {
    throw new Error('createMapper 需要有效的模拟器 bbox');
  }
  const vw = Number(viewport?.width) > 0 ? Number(viewport.width) : bbox.w;
  const vh = Number(viewport?.height) > 0 ? Number(viewport.height) : bbox.h;
  const scaleX = bbox.w / vw;
  const scaleY = bbox.h / vh;

  // 把小程序内部 css 坐标 (mx,my) 映射到 IDE 窗口坐标。clamp 到 bbox 内，避免越界点到
  // 模拟器外的 IDE 控件（如工具栏），坐标异常时至少点在模拟器边缘而非误触别处。
  // CSS 坐标有效范围是 [0, vw-1] × [0, vh-1]；包含 vw/vh 会落到 bbox 右/下边缘之外 1px。
  function toIde(mx, my) {
    const maxX = Math.max(0, vw - 1);
    const maxY = Math.max(0, vh - 1);
    const clampedX = Math.max(0, Math.min(Number(mx) || 0, maxX));
    const clampedY = Math.max(0, Math.min(Number(my) || 0, maxY));
    return {
      x: Math.round(bbox.x + clampedX * scaleX),
      y: Math.round(bbox.y + clampedY * scaleY),
    };
  }

  return { toIde, scaleX, scaleY, bbox, viewport: { width: vw, height: vh } };
}

// 高层适配器：给定已连接的 IDE 窗口 client 与小程序视口尺寸，探测 bbox 并建映射器。
// 返回 { toIdeCoord(x,y) -> {ideX,ideY}, remeasure(), box, mapper }。cdp-mp 直接用它。
//
// getRouteHint（可选）：返回「当前逻辑层栈顶页路径」的异步函数。多页面栈场景下（见
// probeSimulatorBox 注释），不同页面对应的渲染层 webview 尺寸可能不同，必须按当前页
// 重新探测才能拿到正确 bbox——因此每次 toIdeCoord() 调用都会重新探测，不再是「连接建立
// 时探测一次、后续复用缓存」。未传 getRouteHint 时退化为旧行为（每次探测但不带 hint，
// 多页面栈时可能选错，仅供单页场景或向后兼容）。
//
// getViewport（可选）：返回「当前页可视区 css 尺寸 {width,height}」的异步函数。scaleY =
// bbox.h / viewport.height，分子 bbox 每次探测都更新，分母 viewport 若固定成连接时的值，
// 换页后（不同页面可视区高度可能不同，实测 home 834 而 usercenter 932）scaleY 就会算错、
// 纵向落点整体偏移点空——真机踩坑。喂模型的截图 resize 用的正是实时 windowHeight，故这里
// 必须同源地实时探测 viewport，两边坐标空间才一致。未传时退化为固定 viewport（旧行为）。
async function createCoordMapper({ ideClient, viewport, getRouteHint, getViewport, allowHintlessInit = false }) {
  if (!ideClient) throw new Error('createCoordMapper 需要 ideClient');

  let box;
  let mapper;
  let lastMatchedHint = true;
  let lastDpr = 1;
  let lastViewport = viewport;
  let initialized = false;

  async function measure() {
    // routeHint 读取失败绝不允许静默转 ''：无 hint 探测会回退到页面栈里面积最大的旧页
    // webview，坐标「派发成功却点错页」。只有明确允许的初始化（allowHintlessInit，连接
    // 建立时逻辑层可能尚未就绪）才受限回退；动作期（tapXY/scrollAt/screenshotNative 等）
    // 一律失败上抛，由调用方报错。
    let routeHint = '';
    if (typeof getRouteHint === 'function') {
      try {
        routeHint = await getRouteHint();
      } catch (error) {
        if (!(allowHintlessInit && !initialized)) {
          throw new Error(`坐标探测无法读取当前路由(routeHint)，拒绝无 hint 回退旧页几何: ${error.message}`);
        }
        routeHint = '';
      }
      if (!routeHint && !(allowHintlessInit && !initialized)) {
        throw new Error('坐标探测无法读取当前路由(routeHint 为空/页面栈不可读)，拒绝无 hint 回退旧页几何');
      }
    }
    const probe = await probeSimulatorBox(ideClient, routeHint);
    box = probe.bbox;
    lastMatchedHint = probe.matchedHint !== false;
    lastDpr = Number(probe.dpr) > 0 ? Number(probe.dpr) : 1;
    // 视口与 bbox 必须来自同一次成功测量：换页后可视区高度会变（home 834 / usercenter 932），
    // 动作期沿用连接期旧视口会让缩放比失真、纵向落点整体偏移且无报错。仅初始化阶段
    // （逻辑层可能尚未就绪）允许回退兜底值，之后失败必须上抛，交由调用方报错。
    let vp = viewport;
    if (typeof getViewport === 'function') {
      try {
        vp = await getViewport();
      } catch (error) {
        if (!(allowHintlessInit && !initialized)) {
          throw new Error(`坐标探测无法读取当前视口(getViewport)，拒绝沿用旧页几何: ${error.message}`);
        }
      }
    }
    lastViewport = vp || viewport;
    mapper = createMapper({ bbox: box, viewport: lastViewport });
    initialized = true;
    return box;
  }

  await measure();

  return {
    // 小程序 css 坐标 -> IDE 窗口坐标（{ideX, ideY}）。每次调用前重新探测当前栈顶页
    // 对应的 bbox（页面栈可能已变化），避免用错误页面的几何算出错误坐标。
    async toIdeCoord(x, y) {
      await measure();
      const { x: ideX, y: ideY } = mapper.toIde(x, y);
      return { ideX, ideY };
    },
    // 重新探测并重建映射（窗口尺寸/机型切换后手动调用；toIdeCoord 内部已自动重探测）
    async remeasure() {
      return measure();
    },
    // 实时探测并返回当前几何 {bbox, dpr, viewport}。原生截图（截 IDE 窗口再裁模拟器区域）
    // 必须与 tap 映射共用同一次探测结果，两者坐标空间才构造性一致：截图裁剪区 = bbox×dpr
    // （bbox 为 CSS 像素、IDE 窗口截图为设备像素），缩放目标 = viewport（CSS 尺寸）。
    async geometry() {
      await measure();
      return { bbox: box, dpr: lastDpr, viewport: lastViewport };
    },
    get box() { return box; },
    get mapper() { return mapper; },
    get dpr() { return lastDpr; },
    // 上次探测是否精确匹配到 routeHint 对应的 webview（诊断用：false 时坐标可能不准）
    get matchedHint() { return lastMatchedHint; },
  };
}

export {
  probeSimulatorBox,
  createMapper,
  createCoordMapper,
};

