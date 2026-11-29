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
 * 按步骤执行性质聚合耗时（模型往返 / 引擎操作 / 等待）。
 * @param {Array} tasks - dump task 数组
 * @param {Set<string>} modelTypes - 需要模型推理的步骤类型集合
 * @param {Set<string>} waitTypes - 显式等待类型集合
 * @returns {Array<{label:string, value:number, color:string}>}
 */
export function aggregateDurationByNature(tasks, modelTypes, waitTypes) {
  const sums = { model: 0, engine: 0, wait: 0 }
  for (const t of tasks) {
    if (!t) continue
    const d = Number(t.timing && t.timing.durationMs) || 0
    if (modelTypes.has(t.type)) sums.model += d
    else if (waitTypes.has(t.type)) sums.wait += d
    else sums.engine += d
  }
  return [
    { label: '模型往返', value: sums.model, color: '#1677ff' },
    { label: '引擎操作', value: sums.engine, color: '#15803d' },
    { label: '等待', value: sums.wait, color: '#9ca3af' },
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