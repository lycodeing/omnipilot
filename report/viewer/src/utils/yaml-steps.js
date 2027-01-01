// YAML 步视图模型（报告契约 §2.1 / §2.2）：把 caseSnapshot.steps（解析后的 YAML 步）
// 与 tasks（工具步，带 caseStepIndex）和 caseStepResults（YAML 步级结果）合并成侧栏/详情
// 可直接渲染的视图模型。纯函数、vue-free，node --test 可直接 import。

// 单子步即可完整展示的引擎步类型（详情面板直接内嵌该工具步的 ThoughtPanel）。
export const SIMPLE_STEP_TYPES = new Set([
  'aiTap', 'aiInput', 'aiLongPress', 'aiKeyboardPress', 'aiScroll',
  'launch', 'terminate', 'uiDump', 'sleep', 'net', 'aiWaitFor',
  // Web 能力补齐（2026-12-31）：引擎直执行单步（一个子步即可完整展示）
  'aiHover', 'aiDialog', 'aiPages', 'aiUpload', 'aiDownload', 'aiViewport', 'aiMock', 'aiStorage',
  // 坐标步（顶层 allowCoords 才可用）同属引擎直执行单步
  'tap',
])
// 断言步：详情以判定卡为主。
export const ASSERT_STEP_TYPES = new Set(['aiAssert'])
// 不进参数行的字段（type 是命令名、text 是主文本、seconds/x/y 已并入主文本展示）。
const HIDDEN_PARAM_KEYS = new Set(['type', 'text', 'seconds', 'x', 'y', '_inlineTimeout'])

/**
 * 当前 execution 是否可按 YAML 步展示（新报告）：需有 caseSnapshot.steps，且存在
 * caseStepIndex（工具步归回 YAML 步）或 caseStepResults（YAML 步级结果）。
 * 旧报告（无这两个字段）返回 false，侧栏保持工具步视图。
 * @param {Object|null} execution
 * @returns {boolean}
 */
export function hasYamlView(execution) {
  const steps = execution && execution.caseSnapshot && execution.caseSnapshot.steps
  if (!Array.isArray(steps) || steps.length === 0) return false
  const tasks = Array.isArray(execution.tasks) ? execution.tasks : []
  const hasIndex = tasks.some((t) => t && t.caseStepIndex != null)
  const hasResults = Array.isArray(execution.caseStepResults) && execution.caseStepResults.length > 0
  return hasIndex || hasResults
}

/** 毫秒 → 人类可读时长（参数值展示用） */
function formatDurationValue(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return String(ms)
  if (n >= 1000) {
    const sec = n / 1000
    return `${Number.isInteger(sec) ? sec : sec.toFixed(1)}s`
  }
  return `${n}ms`
}

function truncateValue(v, max = 40) {
  const s = String(v)
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 参数值展示：时长/百分比/布尔做可读化，其余原样（长串截断） */
function formatParamValue(key, value) {
  if (value == null) return ''
  if (key === 'timeout') return formatDurationValue(value)
  if (key === 'durationMs') return formatDurationValue(value)
  if (key === 'distancePct') return `${value}%`
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return truncateValue(value)
}

/**
 * 解析后 YAML 步 → 侧栏/详情展示用的 DSL 行：命令名 + 主文本 + 参数列表。
 * @param {Object} step caseSnapshot.steps[i]
 * @returns {{command:string, text:string, params:Array<{key:string, label:string, value:string}>}}
 */
export function describeYamlStep(step) {
  const s = step && typeof step === 'object' ? step : {}
  const type = String(s.type || '')
  let text = ''
  if (type === 'sleep') {
    text = s.seconds != null ? `${s.seconds}s` : ''
  } else if (type === 'tap' && Number.isFinite(Number(s.x)) && Number.isFinite(Number(s.y))) {
    text = `(${s.x}, ${s.y})`
  } else if (type === 'net') {
    text = s.profile != null ? String(s.profile) : ''
  } else if (type === 'launch') {
    text = String(s.text ?? s.appId ?? '')
  } else if (type === 'terminate') {
    text = String(s.text ?? s.packageName ?? s.package ?? '')
  } else {
    text = String(s.text ?? '')
  }
  const params = []
  for (const [key, raw] of Object.entries(s)) {
    if (HIDDEN_PARAM_KEYS.has(key)) continue
    if (raw == null || raw === '') continue
    const value = formatParamValue(key, raw)
    // 与主文本重复的参数不再重复展示（launch 的 appId、terminate 的 package 等）
    if (typeof raw === 'string' && raw === text) continue
    params.push({ key, label: `${key}=${value}`, value })
  }
  return { command: type, text, params }
}

/**
 * 步骤展示分类（报告交互 Q11）：
 * - assert：aiAssert（判定卡 + 判词）；
 * - simple：引擎直执行步且子步 ≤1（直接内嵌该工具步详情）；
 * - complex：ai / aiQuery / aiTapEach / autoFlow，或降级链等多子步引擎步（AI 回答 + 子步骤列表）。
 * @param {string} type YAML 步类型
 * @param {number} childCount 归到该 YAML 步的工具步数量
 * @returns {'assert'|'simple'|'complex'}
 */
export function classifyYamlStep(type, childCount = 0) {
  if (ASSERT_STEP_TYPES.has(type)) return 'assert'
  if (SIMPLE_STEP_TYPES.has(type) && childCount <= 1) return 'simple'
  return 'complex'
}

/** 无 caseStepResults 时的兜底状态推导（按子步结果） */
function deriveStatusFromTasks(tasks) {
  if (!tasks.length) return 'unexecuted'
  if (tasks.some((t) => t && t.status === 'error')) return 'error'
  if (tasks.some((t) => t && t.status === 'failed')) return 'failed'
  if (tasks.every((t) => t && t.status === 'cancelled')) return 'cancelled'
  return 'finished'
}

/**
 * execution → YAML 步视图模型列表（顺序与 caseSnapshot.steps 一致）。
 * 未出现在 caseStepResults 且无子步的步骤 → status='unexecuted'（fail-fast/timeout 跳过）。
 * @param {Object|null} execution
 * @returns {Array<Object>}
 */
export function buildYamlSteps(execution) {
  const snapshotSteps = execution && execution.caseSnapshot && execution.caseSnapshot.steps
  if (!Array.isArray(snapshotSteps) || !snapshotSteps.length) return []
  const tasks = Array.isArray(execution.tasks) ? execution.tasks : []
  const results = new Map()
  for (const r of Array.isArray(execution.caseStepResults) ? execution.caseStepResults : []) {
    if (r && Number.isInteger(r.index)) results.set(r.index, r)
  }
  const tasksByIndex = new Map()
  for (const t of tasks) {
    if (!t || t.caseStepIndex == null) continue
    const idx = Number(t.caseStepIndex)
    if (!Number.isInteger(idx)) continue
    if (!tasksByIndex.has(idx)) tasksByIndex.set(idx, [])
    tasksByIndex.get(idx).push(t)
  }
  return snapshotSteps.map((step, index) => {
    const childTasks = tasksByIndex.get(index) || []
    const result = results.get(index) || null
    const display = describeYamlStep(step)
    const type = String((step && step.type) || '')
    const status = result && result.status
      ? result.status
      : deriveStatusFromTasks(childTasks)
    const durationMs = result && Number.isFinite(Number(result.durationMs))
      ? Number(result.durationMs)
      : childTasks.reduce((sum, t) => sum + (Number(t && t.timing && t.timing.durationMs) || 0), 0)
    const error = (result && result.error != null ? result.error : null)
      ?? (childTasks.find((t) => t && t.errorMessage) || {}).errorMessage
      ?? null
    return {
      index,
      step: step || {},
      type,
      command: display.command,
      text: display.text,
      params: display.params,
      kind: classifyYamlStep(type, childTasks.length),
      status,
      durationMs,
      answer: result && result.answer != null ? result.answer : null,
      error,
      datasets: result && Array.isArray(result.datasets) ? result.datasets : [],
      result,
      tasks: childTasks,
    }
  })
}

/**
 * 数据集行 → 表格列（提取结果展示）：取所有行的键并集（保持首行键序），最多 maxCols 列。
 * @param {Array} rows
 * @param {number} [maxCols]
 * @returns {string[]}
 */
export function datasetColumns(rows, maxCols = 6) {
  const list = Array.isArray(rows) ? rows : []
  const cols = []
  const seen = new Set()
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    for (const key of Object.keys(row)) {
      if (seen.has(key)) continue
      seen.add(key)
      cols.push(key)
      if (cols.length >= maxCols) return cols
    }
  }
  return cols
}

/** 单元格展示值：对象/数组 JSON 化，null/undefined → 空串，长串截断 */
export function cellText(v, max = 60) {
  if (v == null) return ''
  const s = typeof v === 'string' ? v : (typeof v === 'object' ? JSON.stringify(v) : String(v))
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/**
 * 取属于某个 YAML 步的引擎日志条目（engineLog[].step 即 YAML stepIndex）。
 * @param {Array} engineLog
 * @param {number} yamlIndex
 * @returns {Array}
 */
export function engineLogForYamlStep(engineLog, yamlIndex) {
  const log = Array.isArray(engineLog) ? engineLog : []
  const idx = Number(yamlIndex)
  if (!Number.isFinite(idx)) return []
  return log.filter((e) => e && Number(e.step) === idx)
}

/**
 * YAML 步状态 → 中文/图标语义。
 * @param {string} status
 * @returns {{label:string, tone:'pass'|'fail'|'pend'}}
 */
export function yamlStepStatusMeta(status) {
  if (status === 'finished') return { label: '成功', tone: 'pass' }
  if (status === 'failed') return { label: '失败', tone: 'fail' }
  if (status === 'error') return { label: '异常', tone: 'fail' }
  if (status === 'cancelled') return { label: '未执行', tone: 'pend' }
  return { label: '未执行', tone: 'pend' }
}
