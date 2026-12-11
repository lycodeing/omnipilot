// CDP 坐标通道常量集中管理
// ----------------------------------------------------------------------------
// 把散落各文件的「视口兜底值」「落点吸附阈值」「探测阈值」集中一处，消除跨文件重复与
// 取值分歧，让调参从改代码变为改这一处。所有值均为保值搬迁——与抽取前逐字一致，不改
// 任何数值，坐标数学行为完全不变。
//
// 视口兜底值的历史分歧（保留原值，不强行统一）：真机探测（systemInfo / 渲染层 innerHeight）
// 成功时这些兜底都会被实测值覆盖，仅在探测失败时兜底介入。不同调用点历史上落定了不同的兜
// 底高度（映射分母 844 / 滚动 750 / 截图缩放 844），本次仅集中命名、不改数值，避免在无真机
// 验证的情况下改动任何进入坐标计算的兜底。

// 映射分母兜底：cdp-mp 连接时若渲染层视口探测失败，用它作 createMapper 的 viewport 分母。
// 注意历史注释指出「可视窗口高约 753、而非设备屏高 844」，但此兜底沿用 844（保值搬迁，
// 探测成功即被覆盖）。如需修正 844→753 属坐标行为变更，须单独真机验证后再改。
const FALLBACK_VIEWPORT = Object.freeze({ width: 390, height: 844 });

// 滚动兜底：cdp-tools.scroll 读 systemInfo 失败时的视口宽高兜底（用于半屏位移与滚轮落点）。
const FALLBACK_SCROLL = Object.freeze({ width: 390, height: 750 });

// 截图缩放目标兜底：cdp-observe 把设备像素截图缩放到 CSS 视口时，windowWidth/Height 缺失时的兜底。
const FALLBACK_OBSERVE = Object.freeze({ width: 390, height: 844 });

// 落点吸附阈值：判定「可点单元」尺寸上限（相对视口的比例 + 无视口时的绝对像素兜底），
// 以及邻域兜底的最近可点邻居半径。buildSnapExpression（注入渲染层执行）与 pickTapPoint
// （Node 纯函数）共用同一份，保证两侧语义一致，不再各写一遍 0.6/0.25/0.12。
const SNAP = Object.freeze({
  maxWidthRatio: 0.6,   // 可点祖先宽度上限 = 视口宽 × 0.6
  maxHeightRatio: 0.25, // 可点祖先高度上限 = 视口高 × 0.25
  maxWidthPx: 260,      // 无视口尺寸时宽度绝对上限
  maxHeightPx: 210,     // 无视口尺寸时高度绝对上限
  neighborRadiusRatio: 0.12, // 邻域兜底最近邻半径 = 视口宽 × 0.12
  neighborRadiusPx: 52,      // 无视口尺寸时半径绝对上限
});

// 邻域采样网格偏移量（原点周围小网格，单位 CSS px）：原点自身命中不到可点小控件时，
// 在这些偏移点采样找最近的可点元素中心。
const SNAP_NEIGHBOR_OFFSETS = Object.freeze([-24, -12, 0, 12, 24]);

// 探测模拟器 webview 时排除的最小尺寸（宽或高小于此值视为 devtools 抽屉等辅助 webview）。
const PROBE_MIN_WEBVIEW_SIZE = 50;

export {
  FALLBACK_VIEWPORT,
  FALLBACK_SCROLL,
  FALLBACK_OBSERVE,
  SNAP,
  SNAP_NEIGHBOR_OFFSETS,
  PROBE_MIN_WEBVIEW_SIZE,
};

