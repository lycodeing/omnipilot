// 滚动补差纯决策：开环滚轮的实际倍率随页面变化，本模块只依据「目标残差 + 本轮实测位移」
// 给出保守、有界、同向的下一步请求，禁止 -gap 反向震荡（放大率>1 时会来回拉锯）。
// 纯函数、无 IO，可离线单测；index.js 的 scroll 循环消费 { action, delta, reason }。
export const SCROLL_TARGET_TOLERANCE_PX = 60;
// 单次补差上限 = 首轮请求距离 × 2：防御性护栏。残差策略下 estimate=residual<=target，
// 该上界在真实闭环中不可达（评审代数证明），保留仅为防止未来改动引入无界猛推。
const MAX_COMPENSATION_FACTOR = 2;

// 输入（轴无关；字段名沿用纵向命名，横向调用方传水平轴等效值）：
//   deltaY            首轮请求的带符号目标距离（sign 即方向）
//   startTop          本次 scroll 调用的起点滚动位置（scrollTop 或 scrollLeft）
//   currentTop        最近一次已收敛的滚动位置读数
//   previousRoundTop  上一轮的收敛读数（null 表示尚无上一轮）
//   lastRequestedDelta 上一轮实际派发的请求量（null 表示按首轮目标距离估计）
//   measuredRounds    已完成派发并测得终位的轮数
// 输出：{ action: 'dispatch', delta } 或 { action: 'stop', reason }
export function planScrollDelta({ deltaY, startTop, currentTop, previousRoundTop = null, lastRequestedDelta = null, measuredRounds }) {
  if (!Number.isFinite(deltaY) || deltaY === 0) return { action: 'stop', reason: '目标距离无效' };
  if (measuredRounds === 0) return { action: 'dispatch', delta: deltaY };
  const sign = Math.sign(deltaY);
  const target = Math.abs(deltaY);
  const progress = (currentTop - startTop) * sign; // 沿请求方向的累计位移
  const residual = target - progress;
  if (residual <= SCROLL_TARGET_TOLERANCE_PX) return { action: 'stop', reason: '已进入目标容差' };
  // 回弹/反向净位移：页面把内容往反方向推（弹性边界等），继续派发只会拉锯，停止交上层判定。
  if (progress < 0) return { action: 'stop', reason: '检测到反向位移（回弹）' };
  // 无进展：本轮与上轮读数一致且仍远离目标（多为触底/触顶卡死），停止。
  if (previousRoundTop !== null && currentTop === previousRoundTop) return { action: 'stop', reason: '连续两轮无进展' };
  const roundMoved = previousRoundTop === null ? progress : (currentTop - previousRoundTop) * sign;
  // 用上一轮实际位移估计倍率做同向补差；基准必须是「上一轮实际请求量」而非首轮目标距离：
  // 补差轮的请求量与首轮不同，仍除以 target 会把倍率算错（如 0.3 被读成 0.42），补差不足。
  // 倍率不可测（本轮零位移但有历史进展）时退回残差本身。
  const requestedBase = lastRequestedDelta !== null && Number.isFinite(lastRequestedDelta) && lastRequestedDelta !== 0
    ? Math.abs(lastRequestedDelta) : target;
  // 残差策略下补差恒派 residual（gain<1 欠调不按 1/gain 放大——放大后单轮位移会跳过目标容差窗口，
  // 且迟到位移分多段落地时倍率估计偏高，过量派发导致终位越过目标，实测 456 vs 期望 304±60）。
  // gain>=1 分支与上界 clamp（target×2）为防御性冗余，真实闭环不可达：残差策略下上一轮请求量=上轮残差，
  // gain>=1 ⇒ 本轮累计位移>=target ⇒ residual<=0，容差停先行；即便可达，residual/gain<=residual
  // 也会被 Math.max(estimate,residual) 下界拉回残差。过冲由「已进入目标容差」停止分支保证。
  const gain = roundMoved > 0 ? roundMoved / requestedBase : 0;
  const estimate = gain >= 1 ? Math.round(residual / gain) : residual;
  const bounded = Math.min(Math.max(estimate, residual), target * MAX_COMPENSATION_FACTOR);
  return { action: 'dispatch', delta: bounded * sign };
}