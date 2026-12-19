// 环图数据工厂：将原始任务列表聚合为 SVG 环形图所需的分段数据。
// 单一职责：只负责数据变换，不涉及 DOM/样式。

/**
 * 将 entries [{label, value, color?}] 转为带弧段起止百分比的 segments。
 * @param {Array<{label:string, value:number, color?:string}>} entries - 已排序的聚合条目
 * @param {number} [maxSegments=6] - 最多展示几段，超出归入「其余」
 * @param {string[]} palette - 颜色调色板
 * @returns {Array<{label:string, value:number, color:string, pct:number, start:number}>}
 */
export function buildDonutSegments(entries, maxSegments = 6, palette = DEFAULT_PALETTE) {
  const total = entries.reduce((n, e) => n + e.value, 0)
  if (!total) return []

  const top = entries.slice(0, maxSegments)
  const restValue = entries.slice(maxSegments).reduce((n, e) => n + e.value, 0)
  const segs = top.map((e, i) => ({
    label: e.label,
    value: e.value,
    color: e.color || palette[i % palette.length],
  }))
  if (restValue > 0) {
    segs.push({ label: '其余', value: restValue, color: '#9ca3af' })
  }

  let cum = 0
  return segs.map((s) => {
    const pct = (s.value / total) * 100
    const start = cum
    cum += pct
    return { ...s, pct, start }
  })
}

const DEFAULT_PALETTE = ['#ea580c', '#1677ff', '#7c3aed', '#0ea5e9', '#f59e0b', '#15803d', '#9ca3af', '#d1d5db']

/**
 * 按步骤执行性质聚合耗时（模型往返 / 引擎操作 / 等待 / 其他开销）。
 *
 * 模型往返的口径：步骤自带的 timing.modelMs（引擎归属到本步的模型轮次耗时合计）优先；
 * 没有 modelMs 的步骤沿用按类型归类的旧口径（ai* 步骤整步算模型往返）——旧报告不变。
 *
 * modelMs 与 durationMs 的关系分两种（由 timing.modelOutsideMs 区分）：
 * - 工具步：步骤从工具开始执行才计时，「模型决定调用它」的那一轮发生在计时窗口之外，
 *   记在 modelOutsideMs，不在 durationMs 里；
 * - 直记账步（aiAssert 等）：模型轮次发生在步骤计时窗口内，已计入 durationMs。
 *
 * 恒等式：总时长 = 各步耗时之和 + 窗口外模型往返 + 未归属模型往返 + 其他开销。
 *
 * @param {Array} tasks - dump task 数组
 * @param {Set<string>} modelTypes - 需要模型推理的步骤类型集合
 * @param {Set<string>} waitTypes - 显式等待类型集合
 * @param {number|null} [totalMs] - run 总时长（meta.durationMs）。给了才产出「其他开销」分段，
 *   让各分段之和等于标题里的总时长；不给则与旧口径完全一致
 * @param {number|null} [modelTotalMs] - run 级模型往返总账（meta.modelStats.totalMs）。
 *   比各步已认领值多出的部分是没落在任何步骤上的模型轮次（如 agent 步的收尾文本轮），计入模型往返
 * @returns {Array<{label:string, value:number, color:string}>}
 */
export function aggregateDurationByNature(tasks, modelTypes, waitTypes, totalMs = null, modelTotalMs = null) {
  const sums = { model: 0, engine: 0, wait: 0, other: 0 }
  let stepMs = 0 // 各步耗时之和
  let claimedModelMs = 0 // 各步已认领的模型往返
  let outsideStepMs = 0 // 已认领的模型往返里，发生在步骤计时窗口之外的部分
  for (const t of tasks) {
    if (!t) continue
    const timing = t.timing || {}
    const d = Number(timing.durationMs) || 0
    const m = Number(timing.modelMs) || 0
    // 窗口外的部分不可能超过 modelMs 本身
    const outside = Math.min(Number(timing.modelOutsideMs) || 0, m)
    // 窗口内的部分以步骤耗时为上限：超出步骤时长的模型耗时（旧数据的窗口错位、或异常归属）
    // 按窗口外处理，保证各段之和恒等于总时长
    const inside = Math.min(Math.max(m - outside, 0), d)
    const outsideTotal = m - inside
    stepMs += d
    if (m > 0) {
      sums.model += m
      claimedModelMs += m
      outsideStepMs += outsideTotal
    }
    // 窗口内的模型耗时已计入 durationMs，扣掉后的剩余耗时沿用按类型归类
    const rest = Math.max(d - inside, 0)
    if (modelTypes.has(t.type)) sums.model += rest
    else if (waitTypes.has(t.type)) sums.wait += rest
    else sums.engine += rest
  }
  const looseModelMs = Number.isFinite(modelTotalMs) ? Math.max(modelTotalMs - claimedModelMs, 0) : 0
  sums.model += looseModelMs
  // 总时长里既不在任何步骤计时、也不是模型往返的部分：提示词输入截图、上下文治理等未记账开销
  if (Number.isFinite(totalMs) && totalMs > 0) {
    sums.other = Math.max(totalMs - stepMs - outsideStepMs - looseModelMs, 0)
  }
  return [
    { label: '模型往返', value: sums.model, color: '#1677ff' },
    { label: '引擎操作', value: sums.engine, color: '#15803d' },
    { label: '等待', value: sums.wait, color: '#9ca3af' },
    { label: '其他开销', value: sums.other, color: '#f59e0b' },
  ].filter((s) => s.value > 0)
}

/**
 * 按步骤类型聚合耗时。
 * @param {Array} tasks
 * @param {Object<string,string>} typeColors - 类型→颜色映射
 * @returns {Array<{label:string, value:number, color?:string}>} 降序排列
 */
export function aggregateDurationByType(tasks, typeColors = {}) {
  const map = {}
  for (const t of tasks) {
    if (!t) continue
    const d = Number(t.timing && t.timing.durationMs) || 0
    if (d > 0) map[t.type] = (map[t.type] || 0) + d
  }
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .map(([type, ms]) => ({ label: type, value: ms, color: typeColors[type] }))
}

/**
 * 按步骤类型聚合数量。
 * @param {Array} tasks
 * @returns {Array<{label:string, value:number}>} 降序排列
 */
export function aggregateCountByType(tasks) {
  const map = {}
  for (const t of tasks) {
    if (!t) continue
    map[t.type || 'unknown'] = (map[t.type || 'unknown'] || 0) + 1
  }
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => ({ label: type, value: count }))
}

/**
 * 按定位策略聚合数量。
 * @param {Array} tasks - 含 locate 字段的 task 数组
 * @param {Object<string,string>} strategyColors
 * @returns {Array<{label:string, value:number, color?:string}>}
 */
export function aggregateLocateStrategy(tasks, strategyColors = {}) {
  const map = {}
  for (const t of tasks) {
    if (!t || !t.locate) continue
    const s = t.locate.strategy || 'unknown'
    map[s] = (map[s] || 0) + 1
  }
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .map(([strategy, count]) => ({ label: strategy, value: count, color: strategyColors[strategy] }))
}

/**
 * SVG 弧线路径生成（纯几何计算）。
 * pct≥99.99 时用两段半圆避免浮点误差导致整圆不闭合（P2-4）。
 */
export function arcPath(cx, cy, r, startPct, endPct) {
  if (endPct - startPct >= 99.99) {
    // 整圆：两段半圆拼接
    return `M${cx},${cy - r} A${r},${r} 0 1 1 ${cx},${cy + r} A${r},${r} 0 1 1 ${cx},${cy - r}`
  }
  const sr = (startPct / 100) * 360 - 90
  const er = (endPct / 100) * 360 - 90
  const a = (sr * Math.PI) / 180
  const b = (er * Math.PI) / 180
  const large = endPct - startPct > 50 ? 1 : 0
  return `M${cx + r * Math.cos(a)},${cy + r * Math.sin(a)} A${r},${r} 0 ${large} 1 ${cx + r * Math.cos(b)},${cy + r * Math.sin(b)}`
}

/**
 * 毫秒 → 人类可读时长（单一实现，P2-3 进位修复）。
 * @param {number} ms
 * @returns {string}
 */
export function formatDuration(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n >= 60000) {
    const totalSec = Math.round(n / 1000)
    const m = Math.floor(totalSec / 60)
    const s = totalSec % 60
    return `${m}m${s}s`
  }
  return `${(n / 1000).toFixed(1)}s`
}