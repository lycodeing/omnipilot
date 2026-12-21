// WMPF 渲染层脚本库：所有注入小程序页面 frame 执行的 JS 源码在这里**单点管理**。
// ----------------------------------------------------------------------------
// 此前每个动作函数各自内联模板字符串：帧定位片段（ACTIVE_FRAME_SNIPPET）重复注入 6 处、
// Touch 事件工厂 mk(...) 原样复制 3 份、坐标换算手写 3 遍——改一处要同步改多处。
// 现全部收敛到本模块的**纯函数构造器**（输入参数 → JS 源码字符串），便于断言与语法自检。
//
// 两类产出：
//   - build*Script：发给 session.runScript 的表达式体（(async () => …)() 形态）
//   - build*Expression：发给 session.evaluate 的完整 JSON.stringify 表达式

// WMPF 顶层 page-frame 只是壳：真正的小程序页面在 #page_stack 当前可见
// .page_wrapper 内 iframe.page_frame 的 contentDocument 里（同源可直接访问）。
// 所有感知/动作坐标统一换算到顶层视口，与截图坐标系一致。
export const ACTIVE_FRAME_SNIPPET = `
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

const FRAME_MISSING = '未找到当前可见的小程序页面 frame';

// Touch 事件工厂（合成触摸手势的唯一一份实现；tap/longPress/swipe 共用）。
const TOUCH_FACTORY = `const mk = (type, cx, cy, target) => {
    const t = new Touch({ identifier: 1, target, clientX: cx, clientY: cy, pageX: cx, pageY: cy, radiusX: 2, radiusY: 2, rotationAngle: 0, force: 1 });
    return new TouchEvent(type, { cancelable: true, bubbles: true, composed: true, touches: type === 'touchend' ? [] : [t], targetTouches: type === 'touchend' ? [] : [t], changedTouches: [t] });
  };`;

// 视口尺寸（门面 screenSize 用）。
export function buildViewportExpression() {
  return 'JSON.stringify({ w: window.innerWidth || 0, h: window.innerHeight || 0 })';
}

// 活动 frame 的 DOM 快照（门面 readDom/树感知用）：坐标平移到顶层视口。
export function buildDomSnapshotScript(traversalScript) {
  return `(async () => {
    ${ACTIVE_FRAME_SNIPPET}
    const active = __activeFrame();
    if (!active) return { error: '${FRAME_MISSING}' };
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
  })()`;
}

// 按压（tap 与 longPress 唯一差别是 holdMs）：touchstart → hold → touchend。
export function buildPressScript({ x, y, holdMs = 50, label = '点击点' }) {
  const sx = Math.round(x);
  const sy = Math.round(y);
  return `(async () => {
    ${ACTIVE_FRAME_SNIPPET}
    const active = __activeFrame();
    if (!active) return { ok: false, error: '${FRAME_MISSING}' };
    ${TOUCH_FACTORY}
    const lx = ${sx} - active.rect.x;
    const ly = ${sy} - active.rect.y;
    const el = active.doc.elementFromPoint(lx, ly);
    if (!el) return { ok: false, error: '${label} (${sx},${sy}) 不在任何元素上' };
    el.dispatchEvent(mk('touchstart', lx, ly, el));
    await new Promise((r) => setTimeout(r, ${holdMs}));
    el.dispatchEvent(mk('touchend', lx, ly, el));
    return { ok: true };
  })()`;
}

// 拖拽：touchstart → 分步 touchmove → touchend。
export function buildSwipeScript({ from, to, steps, stepMs }) {
  const [x1, y1] = from;
  const [x2, y2] = to;
  const sx = Math.round(x1); const sy = Math.round(y1);
  const ex = Math.round(x2); const ey = Math.round(y2);
  return `(async () => {
    ${ACTIVE_FRAME_SNIPPET}
    const active = __activeFrame();
    if (!active) return { ok: false, error: '${FRAME_MISSING}' };
    ${TOUCH_FACTORY}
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
}

// 活动 frame 的聚焦元素读数（输入回读用）。password 标记供 Node 侧脱敏回读值（凭据不落明文）。
export function buildActiveElementExpression() {
  return `JSON.stringify((() => {
    ${ACTIVE_FRAME_SNIPPET}
    const active = __activeFrame();
    if (!active || !active.doc.activeElement) return { tag: '', value: null, password: false };
    const el = active.doc.activeElement;
    return { tag: el.tagName || '', value: el.value ?? null, password: String(el.type ?? '').toLowerCase() === 'password' };
  })())`;
}

// 输入兜底：直接给聚焦元素赋 value 并派发 input（wx-input 的内层 input 也能收到）。
export function buildFillValueExpression(value) {
  return `JSON.stringify((() => {
    ${ACTIVE_FRAME_SNIPPET}
    const active = __activeFrame();
    const el = active && active.doc.activeElement;
    if (!el) return { ok: false };
    const proto = el.tagName === 'TEXTAREA' ? active.frame.contentWindow.HTMLTextAreaElement.prototype : active.frame.contentWindow.HTMLInputElement.prototype;
    const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
    if (setter) setter.call(el, ${JSON.stringify(value)}); else el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new active.frame.contentWindow.Event('input', { bubbles: true }));
    return { ok: true, value: el.value };
  })())`;
}

// 导航：一键回首页（wx.reLaunch 关闭所有页面后打开首页）。
export function buildWxHomeExpression(route) {
  return `JSON.stringify((() => {
    ${ACTIVE_FRAME_SNIPPET}
    const active = __activeFrame();
    const win = active ? active.frame.contentWindow : null;
    if (!win || !win.wx || typeof win.wx.reLaunch !== 'function') return { ok: false, error: 'wx.reLaunch 不可用' };
    try { win.wx.reLaunch({ url: ${JSON.stringify(route)} }); return { ok: true, url: ${JSON.stringify(route)} }; }
    catch (error) { return { ok: false, error: String(error) }; }
  })())`;
}

// 导航：返回上一页（活动 frame 内的 wx.navigateBack）。
export function buildWxBackExpression() {
  return `JSON.stringify((() => {
    ${ACTIVE_FRAME_SNIPPET}
    const active = __activeFrame();
    const win = active ? active.frame.contentWindow : null;
    try {
      if (win && typeof win.wx !== 'undefined' && win.wx.navigateBack) { win.wx.navigateBack({ delta: 1 }); return { ok: true }; }
      return { ok: false, error: 'wx.navigateBack 不可用' };
    } catch (error) { return { ok: false, error: String(error) }; }
  })())`;
}
