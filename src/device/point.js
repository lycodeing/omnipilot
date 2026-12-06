// 点位几何（平台无关共享层）：bounds 中心 / 内缩候选点 / 区域名参考点 / 滚动安全区。
// 原居 android/action.js，web 适配器跨目录引用属架构耦合（评审 finding）——
// 提至共享层，android/action.js re-export 保持既有 import 路径零改。
// 纯函数无 IO：坐标语义为「屏幕/视口像素」，Android 通知栏安全区对 web 同样无害
// （web 无系统手势区，保守边距只影响滚动起止点，不影响正确性）。

export function centerOf([l, t, r, b]) {
  return [Math.floor((l + r) / 2), Math.floor((t + b) / 2)];
}

// 区域名 → 边缘参考点（'bottom'→[w/2, h*0.8] 等，供 swipe/scroll）
export function regionPoint(name, size) {
  switch (String(name).toLowerCase()) {
    case 'bottom': return [Math.floor(size.w / 2), Math.floor(size.h * 0.8)];
    case 'top': return [Math.floor(size.w / 2), Math.floor(size.h * 0.2)];
    case 'left': return [Math.floor(size.w * 0.2), Math.floor(size.h / 2)];
    case 'right': return [Math.floor(size.w * 0.8), Math.floor(size.h / 2)];
    default: throw new Error(`未知区域名: ${name}（可用: top/bottom/left/right）`);
  }
}

// 按距离滚动起止点（§2.4）：distancePct 为**整屏百分比**（100=一整屏高/宽），
// 与 web wheelOnce 的 deltaY=round(h*pct/100) 同口径（D9 归一：旧实现按安全区
// 跨度 0.76h 换算，100% 实际只位移 76% 屏高，跨平台语义不一致）。
// 纵向滚动的起止点必须避开屏幕最上/最下缘——从 y < 0.10h 起手会触发系统下拉通知栏把 App 顶出前台；
// 且需在屏内。故纵向安全区取 [0.12h, 0.88h]，横向取屏宽的 [0.05w, 0.95w]。
// 手势以屏幕中心对称展开得到精确位移，再整体平移进安全区（平移不缩短位移）；
// 位移超过安全区跨度（pct>76）时物理上放不下，钳到屏幕全幅 [0, h]（保位移优先，
// 与 web wheel 100%=整屏增量同值；input swipe 坐标可落在最后一行/列像素上）。
// 本函数吃**手指滑动方向**（'up'=手指上滑=看更多下方内容）；device.scroll 对外是内容语义，
// 内部换算后传入本函数。与 regionPoint 的 from/to 区域一致。
export function scrollDistancePoints(direction, size, distancePct = 60) {
  const h = size.h;
  const w = size.w;
  const cx = Math.floor(w / 2);
  const cy = Math.floor(h / 2);
  // 纵向安全区（避开通知栏与手势区）
  const vLo = Math.round(h * 0.12);
  const vHi = Math.round(h * 0.88);
  // 横向安全区
  const hLo = Math.round(w * 0.05);
  const hHi = Math.round(w * 0.95);
  const d = String(direction ?? 'down').toLowerCase();
  // 钳制距离百分比：0/负值会让起止点重合，input swipe 同点 ≈ 一次误触点击
  const pct = Math.max(1, Math.min(100, Number(distancePct) || 0));
  // 整屏百分比 → 像素位移（与 web wheel 增量同一公式）
  const vDist = Math.round((h * pct) / 100);
  const hDist = Math.round((w * pct) / 100);
  // 中心对称展开后整体平移进 [lo, hi]；hi-lo 放不下时退到屏幕全幅 [0, max]
  // （与 web wheel 增量同值：100% 位移=整屏尺寸，坐标可落在最后一行/列像素上）
  const fit = (dist, center, lo, hi, max) => {
    const half = dist / 2;
    let a = center - half, b = center + half;
    if (b - a <= hi - lo) {
      if (a < lo) { b += lo - a; a = lo; }
      if (b > hi) { a -= b - hi; b = hi; }
    } else {
      if (a < 0) { b -= a; a = 0; }
      if (b > max) { a -= b - max; b = max; }
      a = Math.max(0, a);
    }
    return [Math.round(a), Math.round(b)];
  };
  if (d === 'down') { const [a, b] = fit(vDist, cy, vLo, vHi, h); return [[cx, a], [cx, b]]; }
  if (d === 'up') { const [a, b] = fit(vDist, cy, vLo, vHi, h); return [[cx, b], [cx, a]]; }
  if (d === 'right') { const [a, b] = fit(hDist, cx, hLo, hHi, w); return [[a, cy], [b, cy]]; }
  // left（默认兜底）
  const [a, b] = fit(hDist, cx, hLo, hHi, w);
  return [[b, cy], [a, cy]];
}

// §5.4.1：中心 + 4 内缩点（各向内缩 25%），过滤屏幕外；中心优先
export function pickPoint([l, t, r, b], size) {
  const cx = Math.floor((l + r) / 2);
  const cy = Math.floor((t + b) / 2);
  const w = r - l;
  const h = b - t;
  const candidates = [
    [cx, cy],
    [Math.floor(l + w * 0.25), cy],
    [Math.floor(l + w * 0.75), cy],
    [cx, Math.floor(t + h * 0.25)],
    [cx, Math.floor(t + h * 0.75)],
  ];
  const ok = candidates.filter(([x, y]) => x >= 0 && y >= 0 && x < size.w && y < size.h);
  // 回退也必须在屏幕内：全部候选越界时直接返回原中心会给出屏幕外坐标
  // （facade 的 tap(bounds) 是公开方法，不保证调用方已过滤），点击会落在别处。
  // 越界时钳到屏幕内边缘——宁可点在边缘，也不点空。
  if (ok.length) return ok[0];
  const clampedX = Math.min(Math.max(cx, 0), Math.max(0, size.w - 1));
  const clampedY = Math.min(Math.max(cy, 0), Math.max(0, size.h - 1));
  return [clampedX, clampedY];
}

// bounds([l,t,r,b]) | [x,y] | 区域名 → [x,y]
export function resolvePoint(p, size) {
  if (typeof p === 'string') return regionPoint(p, size);
  if (Array.isArray(p) && p.length === 4) return pickPoint(p, size);
  if (Array.isArray(p) && p.length === 2) return [Math.round(p[0]), Math.round(p[1])];
  throw new Error(`无法解析点位: ${JSON.stringify(p)}`);
}