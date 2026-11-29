// 步骤详情数据提取器：从 task 对象中提取各区块所需的结构化数据。
// 单一职责：纯数据变换，不涉及 DOM/样式/组件逻辑。

/** 步骤类型分类 */
const ASSERT_TYPES = new Set(['aiAssert', 'assert_no_crash'])
const COMPOSITE_TYPES = new Set(['tap_each_row'])

/**
 * 判断步骤属于哪种详情布局。
 * @param {string} type
 * @returns {'assert'|'composite'|'action'}
 */
export function classifyStep(type) {
  if (ASSERT_TYPES.has(type)) return 'assert'
  if (COMPOSITE_TYPES.has(type)) return 'composite'
  return 'action'
}

/**
 * 解析 aiAssert 的 thought JSON → { passed, reason }。
 * 支持裸 JSON、markdown 围栏 JSON、纯文本关键词兜底（P1-8）。
 * @param {string} thought
 * @returns {{passed:boolean, reason:string}|null}
 */
export function parseAssertVerdict(thought) {
  if (!thought) return null
  let text = thought.trim()
  // 剥离 markdown 围栏
  const fenceMatch = /```(?:json)?\s*\n?([\s\S]*?)\n?```/.exec(text)
  if (fenceMatch) text = fenceMatch[1].trim()
  // 尝试 JSON 解析
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text)
      if (obj && typeof obj.passed === 'boolean') return obj
    } catch { /* not valid JSON, fall through */ }
  }
  // 纯文本关键词兜底（与引擎 parseVerdict 同口径：fail-first 全文搜索）
  if (/(失败|fail|false|不通过|未通过|没有|无法|不存在|缺失|missing|not found|error)/i.test(text)) return { passed: false, reason: text }
  if (/(通过|pass|true|yes|成功|符合|满足|可见|存在)/i.test(text)) return { passed: true, reason: text }
  return null
}

/**
 * 清理思考文本：去掉末尾工具调用标记。
 * @param {string} thought
 * @returns {string}
 */
export function cleanThoughtText(thought) {
  if (!thought) return ''
  return thought.replace(/\s*\[调用工具[^\]]*\]\s*$/g, '').trim()
}

/**
 * 提取定位结果的结构化字段。
 * @param {Object|null} locate
 * @returns {Object|null}
 */
export function extractLocateInfo(locate) {
  if (!locate || typeof locate !== 'object') return null
  const center = Array.isArray(locate.center) ? `(${locate.center[0]}, ${locate.center[1]})` : ''
  const bounds = Array.isArray(locate.bounds) ? `[${locate.bounds[0]},${locate.bounds[1]} → ${locate.bounds[2]},${locate.bounds[3]}]` : ''
  const identity = locate.identity
    ? (locate.identity.text || locate.identity.contentDesc || locate.identity.resourceId || '')
    : ''
  const dumpMs = Number.isFinite(Number(locate.dumpMs)) ? Number(locate.dumpMs) : null
  return {
    strategy: locate.strategy || '',
    center,
    bounds,
    identity,
    dumpMs,
    treeCacheHit: !!locate.treeCacheHit,
    vlmCacheHit: !!locate.vlmCacheHit,
  }
}

/**
 * 提取复合步骤的子步骤序列（tap_each_row 后紧跟的 answer_row）。
 * @param {Object} task - 当前任务
 * @param {Array} tasks - 同 execution 全部任务
 * @returns {Array}
 */
export function extractSubSteps(task, tasks) {
  if (!task || task.type !== 'tap_each_row') return []
  const idx = tasks.indexOf(task)
  if (idx < 0) return []
  const subs = []
  for (let i = idx + 1; i < tasks.length; i++) {
    const t = tasks[i]
    if (!t || t.type !== 'answer_row') break
    subs.push(t)
  }
  return subs
}

/**
 * 计算子步骤统计摘要。
 * @param {Array} subSteps
 * @returns {{total:number, ok:number, avg:number, max:number}|null}
 */
export function computeSubStats(subSteps) {
  if (!subSteps.length) return null
  const ok = subSteps.filter((t) => t.status === 'finished').length
  const durs = subSteps.map((t) => Number(t.timing && t.timing.durationMs) || 0)
  const avg = Math.round(durs.reduce((a, b) => a + b, 0) / durs.length)
  const max = Math.max(...durs, 1)
  return { total: subSteps.length, ok, avg, max }
}

/**
 * 按步骤序号过滤引擎日志。
 * @param {Array} engineLog
 * @param {string|number} taskId
 * @returns {Array}
 */
export function filterEngineLog(engineLog, taskId) {
  const id = Number(taskId)
  return engineLog.filter((e) => e && Number(e.step) === id)
}

/**
 * 安全 JSON 序列化（用于原始数据展示）。
 * @param {*} v
 * @returns {string}
 */
export function safeJsonStringify(v) {
  if (v == null) return ''
  try { return JSON.stringify(v, null, 2) } catch { return String(v) }
}

/**
 * 毫秒 → 人类可读时长（步骤详情用，比总览更精细）。
 * @param {number} ms
 * @returns {string}
 */
export function formatStepDuration(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n >= 60000) return `${Math.floor(n / 60000)}m ${Math.round((n % 60000) / 1000)}s`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}s`
  return `${n}ms`
}