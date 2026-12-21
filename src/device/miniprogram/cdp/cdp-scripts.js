// CDP 注入脚本与落点吸附纯函数：集中管理「运行在浏览器/小程序端」的 JS 片段与不依赖连接的
// ----------------------------------------------------------------------------
// 纯计算，从 connectCdpMp 的连接/坐标装配逻辑里剥离出来单独存放。这些片段过去以模板字符串
// 内联在 cdp-mp.js 里，既无语法高亮/lint、也难单测；集中到本模块后 cdp-mp.js 只做「取表达式
// → 送 CDP 求值」的装配。所有坐标数学（buildSnapExpression 的阈值系数、pickTapPoint 的吸附
// 策略）保持与原实现逐字一致——改动需按 AGENTS.md 真机验证。

import { SNAP, SNAP_NEIGHBOR_OFFSETS, PROBE_MIN_WEBVIEW_SIZE } from './cdp-config.js';

// 逻辑层里读取当前页栈顶信息的表达式。getCurrentPages() 是小程序逻辑层全局 API。
// 只取栈顶页的 route/options 与页面栈深度（用于渲染 target 缓存识别同路由新实例），
// data 单独按需取（可能较大，摘要在上层做）。
const CURRENT_PAGE_EXPR = `(() => {
  try {
    const ps = getCurrentPages();
    if (!ps || !ps.length) return { __err: 'empty page stack' };
    const p = ps[ps.length - 1];
    return { route: p.route || '', options: p.options || {}, stackLength: ps.length };
  } catch (e) { return { __err: String(e && e.message || e) }; }
})()`;

// 逻辑层读取栈顶页 data（可选字段路径）。返回值经 returnByValue 序列化，函数/循环引用会丢失，
// 但对观测/断言足够（小程序 data 本就是可 JSON 化的）。
function pageDataExpr(field) {
  const pick = field
    ? `let v = p.data; for (const k of ${JSON.stringify(String(field).split('.'))}) { if (v == null) break; v = v[k]; } return v;`
    : 'return p.data;';
  return `(() => {
    try {
      const ps = getCurrentPages();
      if (!ps || !ps.length) return undefined;
      const p = ps[ps.length - 1];
      ${pick}
    } catch (e) { return undefined; }
  })()`;
}

// 逻辑层读取栈顶页滚动位置：小程序无直接同步 API，用页面 data 里的滚动记录不可靠，
// 改用渲染层 document.scrollingElement.scrollTop。故 scrollTop 走渲染层连接。
const SCROLL_TOP_EXPR = `(() => {
  try {
    const el = document.scrollingElement || document.documentElement || document.body;
    return el ? Math.round(el.scrollTop) : null;
  } catch (e) { return null; }
})()`;

// 横向滚动位置：与 SCROLL_TOP_EXPR 同构，读 document.scrollingElement.scrollLeft。
const SCROLL_LEFT_EXPR = `(() => {
  try {
    const el = document.scrollingElement || document.documentElement || document.body;
    return el ? Math.round(el.scrollLeft) : null;
  } catch (e) { return null; }
})()`;

// 渲染层读取文档总高度与视口高度，供 scroll 计算与 observe 使用。
const VIEWPORT_EXPR = `(() => {
  try {
    const el = document.scrollingElement || document.documentElement || document.body;
    return {
      scrollHeight: el ? el.scrollHeight : 0,
      clientHeight: window.innerHeight || (el ? el.clientHeight : 0),
      innerHeight: window.innerHeight || (el ? el.clientHeight : 0),
      innerWidth: window.innerWidth || 0,
    };
  } catch (e) { return { scrollHeight: 0, clientHeight: 0, innerHeight: 0, innerWidth: 0 }; }
})()`;

// 渲染层网络静默探针：报告资源时间线的进度，供 waitRenderSettled 判断「图片是否还在下载」。
// ----------------------------------------------------------------------------
// 为什么需要它：页面指纹（路径 + data + scrollTop）在图片异步下载期间是**完全不变**的，
// 指纹一稳定就截图，会把首屏大图仍在传输的中间态拍成一片空白。真机实证——商品详情页的
// 断言核对者看到顶部大面积留白，虽然仍判断断言满足，却把 confidence 压到 0.75（低于阈值
// 0.8），裁决落到 needs_review、最终被上报成用例失败。跳转成功、断言成立、渲染健康，
// 只因为截图早了几百毫秒就判失败，这是必须堵掉的假失败来源。
//
// 判据用 performance 资源时间线而非 document.images：TDesign 零售 demo 的图片是通过
// CSS background-image 渲染的，document.images 恒为空（真机探测 rawImg=0），只查
// <img>.complete 完全失效。资源时间线覆盖 CSS 背景图、字体、XHR 全部请求，且天然记录
// 每个资源的 responseEnd，能算出「距最后一个资源完成过了多久」。
//
// 返回 { count, idleMs, imgTotal, imgPending }：count 为已完成资源数（新资源进来会增长），
// idleMs 为距最后一个资源 responseEnd 的毫秒数（越大越静），imgPending 为 <img> 里仍未
// 加载完的数量（有 <img> 的页面额外把关）。取不到时返回 null，调用方据此退化为纯指纹判定。
const RESOURCE_IDLE_EXPR = `(() => {
  try {
    const list = performance.getEntriesByType('resource') || [];
    let last = 0;
    for (let i = 0; i < list.length; i++) {
      const end = list[i].responseEnd || list[i].startTime || 0;
      if (end > last) last = end;
    }
    const imgs = Array.prototype.slice.call(document.images || []);
    let pending = 0;
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (!img.complete || (img.naturalWidth === 0 && img.getAttribute('src'))) pending++;
    }
    return {
      count: list.length,
      idleMs: Math.max(0, Math.round(performance.now() - last)),
      imgTotal: imgs.length,
      imgPending: pending,
    };
  } catch (e) { return null; }
})()`;

// 逻辑层读取 __wxConfig.tabBar（供 observe 喂底部导航项）。与源项目 readTabBar 同源逻辑，
// 但走 CDP evaluate 而非 automator.evaluate。
const TABBAR_EXPR = `(() => {
  try {
    return (typeof __wxConfig !== 'undefined' && __wxConfig && __wxConfig.tabBar) || null;
  } catch (e) { return null; }
})()`;

// 逻辑层调用栈顶页方法（callMethod，坐标范式一般不用，保留兼容）。
function callMethodExpr(method, args) {
  return `(() => {
    try {
      const ps = getCurrentPages(); const p = ps[ps.length - 1];
      if (typeof p[${JSON.stringify(method)}] === 'function') { p[${JSON.stringify(method)}](${JSON.stringify(args || {})}); return true; }
      return false;
    } catch (e) { return false; }
  })()`;
}

// 逻辑层调用小程序导航 API（switchTab/navigateTo/reLaunch/navigateBack），作为坐标点击的兜底/初始化。
function invokeNavExpr(api, arg) {
  return `(() => {
    try {
      return new Promise((resolve) => {
        wx.${api}({ ${arg ? `url: ${JSON.stringify(arg)},` : ''} success: () => resolve({ ok: true }), fail: (e) => resolve({ ok: false, msg: String(e && e.errMsg || e) }) });
      });
    } catch (e) { return { ok: false, msg: String(e && e.message || e) }; }
  })()`;
}

// 渲染层设置文档滚动位置。
function scrollToExpr(top) {
  return `(() => { try { (document.scrollingElement||document.documentElement||document.body).scrollTop = ${Number(top) || 0}; return true; } catch(e){ return false; } })()`;
}

function normalizeRoute(route) {
  return String(route || '').replace(/\.html$/, '').replace(/^\//, '');
}

// IDE 顶层窗口里探测模拟器 webview bbox 的表达式（注入 IDE 窗口执行）。取 src 指向
// 无 routeHint 才允许回退面积最大 pageframe；有 hint 且未命中时 bbox=null，调用方必须报错。
// 关键（真机踩坑）：页面栈里历史页面的 __pageframe__ webview 不销毁、多个共存且尺寸可能不同，
// 不带 hint 会抓错页面的 bbox，坐标「派发成功却零跳转」且不报错——本方案最隐蔽的一类失败。
function buildProbeExpression(routeHint) {
  const hint = String(routeHint || '').replace(/^\/+/, '').replace(/\.html$/, '');
  return `(() => {
  const rects = [];
  // 从 webview src 解析页面路径：兼容原生直链 __pageframe__/pages/xxx 与 Linux 移植版
  // __pageframe__/instanceframe.html?pageName=pages/xxx 两种形态。必须解析后做规范化精确比较：
  // 直接在 src 上做 includes 会让 pages/foo 误命中历史页 pages/foo-bar/index。
  function framePath(src) {
    let raw = '';
    const pageName = /[?&]pageName=([^&#]+)/.exec(src);
    if (pageName) {
      try { raw = decodeURIComponent(pageName[1]); } catch (e) { raw = pageName[1]; }
    } else {
      const direct = /__pageframe__\\/([^?#]+)/.exec(src);
      if (direct) raw = direct[1];
    }
    return String(raw || '').replace(/\\.html$/, '').replace(/^\\/+/, '').replace(/\\/+$/, '');
  }
  const webviews = Array.from(document.querySelectorAll('webview'));
  for (const el of webviews) {
    const r = el.getBoundingClientRect();
    if (r.width < ${PROBE_MIN_WEBVIEW_SIZE} || r.height < ${PROBE_MIN_WEBVIEW_SIZE}) continue; // 排除 devtools 抽屉等小 webview
    const src = el.getAttribute('src') || '';
    rects.push({
      src: src.slice(0, 160),
      pagePath: framePath(src),
      x: r.x, y: r.y, w: r.width, h: r.height,
    });
  }
  const frames = rects.filter((v) => /__pageframe__/.test(v.src));
  let pick = null;
  const hint = ${JSON.stringify(hint)};
  if (hint) {
    // 只认解析后完全相等的页面路径；容忍查询串与编译产物 .html 差异已在 framePath 归一化。
    pick = frames.find((v) => v.pagePath === hint) || null;
  }
  // 回退：未给 hint 时取面积最大的 __pageframe__（多数场景当前页是最新创建、通常也是可见区域较大的一个）。
  if (!pick && frames.length && !hint) {
    pick = frames.slice().sort((a, b) => (b.w * b.h) - (a.w * a.h))[0];
  }
  // 指定 routeHint 时绝不使用其它页面几何，包括非 pageframe webview。
  if (!pick && rects.length && !hint) {
    pick = rects.slice().sort((a, b) => (b.w * b.h) - (a.w * a.h))[0];
  }
  return JSON.stringify({
    dpr: window.devicePixelRatio,
    winW: window.innerWidth,
    winH: window.innerHeight,
    matchedHint: !!(hint && pick && pick.pagePath === hint),
    bbox: pick ? { x: pick.x, y: pick.y, w: pick.w, h: pick.h } : null,
  });
})()`;
}

// 渲染层探测表达式：在模型给出的 CSS 落点上跑 elementFromPoint，返回命中元素「从叶子向上」
// 的祖先包围盒链。渲染层文档坐标空间与喂模型的缩放截图一致（均为 windowWidth×windowHeight 的
// CSS 空间），且 getBoundingClientRect/elementFromPoint 都基于「可视视口」坐标，与截图里像素
// 位置一一对应，无需叠加 scrollTop。
// 关键（真机踩坑）：elementFromPoint 只返回最深叶子节点。tabBar 标签的叶子是 15px 高的文字
// span（如 bar-index--text），吸附到它的中心仍在热区底边缘、点击无效；真正的「可点单元」是它
// 的祖先 t-tab-bar-item（108×45，中心才是有效热区）。因此必须返回整条祖先链，交给 pickTapPoint
// 向上选出「尺寸仍在可点阈值内的最大祖先」。链为空时返回 []，由调用方回退到原始落点。
function buildSnapExpression(x, y) {
  return `(() => {
    try {
      const OX = ${Number(x)}, OY = ${Number(y)};
      const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
      const maxW = vw > 0 ? vw * ${SNAP.maxWidthRatio} : ${SNAP.maxWidthPx};
      const maxH = vh > 0 ? vh * ${SNAP.maxHeightRatio} : ${SNAP.maxHeightPx};
      // 从某点向上取祖先包围盒链（叶子→根），过滤零尺寸节点。
      function chainAt(px, py) {
        let el = document.elementFromPoint(px, py);
        const out = [];
        let depth = 0;
        while (el && depth < 10) {
          const r = el.getBoundingClientRect && el.getBoundingClientRect();
          if (r && r.width > 0 && r.height > 0) {
            const cls = typeof el.className === 'string' ? el.className : (el.className && el.className.baseVal) || '';
            out.push({ x: r.x, y: r.y, w: r.width, h: r.height, tag: el.tagName || '', cls: String(cls).slice(0, 60) });
          }
          el = el.parentElement;
          depth += 1;
        }
        return out;
      }
      // 链里「尺寸仍在可点阈值内、面积最大的祖先」的中心（即真正的可点单元）。阈值用渲染层
      // 实时 window 尺寸，与 pickTapPoint 同系数(0.6/0.25)，语义一致。
      function clickableAncestor(chain) {
        let best = null;
        for (const n of chain) {
          if (!(n.w > 0) || !(n.h > 0) || n.w > maxW || n.h > maxH) continue;
          const area = n.w * n.h;
          if (!best || area > best.area) best = { area, cx: n.x + n.w / 2, cy: n.y + n.h / 2, w: n.w, h: n.h, cls: n.cls };
        }
        return best;
      }
      const chain = chainAt(OX, OY);
      // 邻域兜底：仅当原点自身找不到合格可点祖先时（模型把小标签的 y 读到热区下边缘外几像素、
      // 落进满宽容器 padding，真机实测 tabBar 第一步反复失败的真因）才启用。在原点周围小网格采样，
      // 为每个采样点求可点祖先中心并按到原点距离排序，交 pickTapPoint 选最近者吸附过去。原点命中
      // 良好时 neighbors 为空、零额外开销。
      let neighbors = [];
      if (!clickableAncestor(chain)) {
        const seen = {};
        const OFFSETS = ${JSON.stringify(SNAP_NEIGHBOR_OFFSETS)};
        for (const dx of OFFSETS) {
          for (const dy of OFFSETS) {
            if (dx === 0 && dy === 0) continue;
            const c = clickableAncestor(chainAt(OX + dx, OY + dy));
            if (!c) continue;
            const key = Math.round(c.cx) + ',' + Math.round(c.cy) + ',' + Math.round(c.w) + ',' + Math.round(c.h);
            if (seen[key]) continue;
            seen[key] = 1;
            neighbors.push({ cx: c.cx, cy: c.cy, w: c.w, h: c.h, dist: Math.hypot(c.cx - OX, c.cy - OY), cls: c.cls });
          }
        }
        neighbors.sort((a, b) => a.dist - b.dist);
      }
      return { chain: chain, neighbors: neighbors, viewport: { width: vw, height: vh } };
    } catch (e) { return { chain: [], neighbors: [] }; }
  })()`;
}

// 滚动落点探测：视口中心不一定是可滚动区域（双栏/局部 scroll-view/固定头部）。
// 先找中心点下方的可滚动祖先，再退化为包含中心点的最大可滚动元素；找不到返回 null，
// 由调用方回退视口中心（document 滚动）。axis='x' 按横向（overflowX/scrollWidth）判定，
// 默认 'y' 保持纵向原行为。表达式只读，失败返回 null。
export function scrollablePointExpr(x, y, axis = 'y') {
  const horizontal = axis === 'x';
  const overflowProp = horizontal ? 'overflowX' : 'overflowY';
  const scrollSize = horizontal ? 'scrollWidth' : 'scrollHeight';
  const clientSize = horizontal ? 'clientWidth' : 'clientHeight';
  return `(() => {
    try {
      const OX = ${Number(x)}, OY = ${Number(y)};
      const isScrollable = (el) => {
        if (!el || el.nodeType !== 1) return false;
        const style = window.getComputedStyle(el);
        if (!/(auto|scroll|overlay)/.test(style.${overflowProp} || '')) return false;
        return el.${scrollSize} > el.${clientSize} + 1;
      };
      let el = document.elementFromPoint(OX, OY);
      while (el && el !== document.body) {
        if (isScrollable(el)) {
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
        el = el.parentElement;
      }
      let best = null;
      for (const cand of (document.body || document).querySelectorAll('*')) {
        if (!isScrollable(cand)) continue;
        const r = cand.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) continue;
        if (OX >= r.left && OX <= r.right && OY >= r.top && OY <= r.bottom) {
          best = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          break;
        }
      }
      return best;
    } catch (e) { return null; }
  })()`;
}

// 落点吸附决策（纯函数，便于单测）：模型目测小尺寸控件时 y 常读偏十几像素而落到热区边缘外
// 导致点击无效（真机实测：tabBar 标签仅 45px 高，读到底边 787 而非中心 769 即失效）。
// probe 为 buildSnapExpression 的返回 { chain, neighbors }：
//   chain     —— 原点正下方命中元素的「叶子→祖先」包围盒链
//   neighbors —— 仅当原点链里没有合格可点祖先时才非空，是原点周围采样点各自的可点祖先中心，
//                已按到原点距离升序排列（模型把小标签 y 读到热区下边缘外、落进满宽容器 padding 时的兜底）
// 策略：① 先在 chain 里挑「尺寸仍在可点阈值内、面积最大的祖先」，吸附到它中心（正常情况，
// 无论模型把小标签读到哪一像素都落到有效热区中心）；② chain 里没有合格祖先（点在大容器空白处，
// 如标签下方 padding）时，取 neighbors 里最近且距离在半径内的可点元素中心吸附过去，纠正
// 「差几像素落到 padding」的近失；半径上限防止误吸到相邻标签。③ 两者都无 → 保留模型原始落点。
// 阈值相对视口取值（宽 ≤60%、高 ≤25%）。probe 缺失/空时原样返回原始落点。
function pickTapPoint(original, probe, viewport) {
  const ox = Number(original && original.x);
  const oy = Number(original && original.y);
  const fallback = { x: Math.round(Number.isFinite(ox) ? ox : 0), y: Math.round(Number.isFinite(oy) ? oy : 0), snapped: false };
  // 向后兼容：旧调用直接传 chain 数组时按 { chain } 处理。
  const chain = Array.isArray(probe) ? probe : (probe && Array.isArray(probe.chain) ? probe.chain : []);
  const neighbors = (!Array.isArray(probe) && probe && Array.isArray(probe.neighbors)) ? probe.neighbors : [];
  const vw = Number(viewport && viewport.width) > 0 ? Number(viewport.width) : 0;
  const vh = Number(viewport && viewport.height) > 0 ? Number(viewport.height) : 0;
  const maxW = vw > 0 ? vw * SNAP.maxWidthRatio : SNAP.maxWidthPx;
  const maxH = vh > 0 ? vh * SNAP.maxHeightRatio : SNAP.maxHeightPx;
  // ① 在阈值内的候选里选面积最大的祖先——祖先包围盒通常随层级单调增大，取最大即「最宽的可点单元」。
  let best = null;
  for (const node of chain) {
    const w = Number(node && node.w);
    const h = Number(node && node.h);
    if (!(w > 0) || !(h > 0) || w > maxW || h > maxH) continue;
    const area = w * h;
    if (!best || area > best.area) best = { area, x: Number(node.x), y: Number(node.y), w, h };
  }
  if (best) {
    return {
      x: Math.round(best.x + best.w / 2),
      y: Math.round(best.y + best.h / 2),
      snapped: true,
    };
  }
  // ② 邻域兜底：原点自身落在大容器空白处，取最近的可点邻居（半径内）吸附过去。
  // 半径取「视口宽的 12%」上限（约等于相邻 tabBar 标签中心间距的一半以内），避免误吸到相邻标签。
  const radius = vw > 0 ? vw * SNAP.neighborRadiusRatio : SNAP.neighborRadiusPx;
  let bestN = null;
  for (const n of neighbors) {
    const cx = Number(n && n.cx);
    const cy = Number(n && n.cy);
    const dist = Number(n && n.dist);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
    if (Number.isFinite(dist) && dist > radius) continue;
    if (!bestN || (Number.isFinite(dist) && dist < bestN.dist)) bestN = { cx, cy, dist: Number.isFinite(dist) ? dist : Infinity };
  }
  if (bestN) {
    return { x: Math.round(bestN.cx), y: Math.round(bestN.cy), snapped: true, viaNeighbor: true };
  }
  return fallback;
}

export {
  CURRENT_PAGE_EXPR,
  SCROLL_TOP_EXPR,
  SCROLL_LEFT_EXPR,
  VIEWPORT_EXPR,
  RESOURCE_IDLE_EXPR,
  TABBAR_EXPR,
  pageDataExpr,
  callMethodExpr,
  invokeNavExpr,
  scrollToExpr,
  normalizeRoute,
  buildProbeExpression,
  buildSnapExpression,
  pickTapPoint,
};

