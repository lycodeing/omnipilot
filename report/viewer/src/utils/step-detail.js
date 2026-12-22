// 步骤详情数据提取器：从 task 对象中提取各区块所需的结构化数据。
// 单一职责：纯数据变换，不涉及 DOM/样式/组件逻辑。

// V1：判词解析复用引擎单一实现（src/tools/ai.js parseVerdict），消除 viewer/引擎口径漂移。
// 该模块零 node 依赖（纯函数），浏览器端可安全 import——与 buildReplayScripts.js 引用
// src/tools/vocab.js 同一先例（vite.config.js 注释：相对路径 import 同时被 node --test 解析）。
import { parseVerdict } from '../../../../src/tools/ai.js'
// V2：步骤语义复用引擎装载期单一来源（case-steps.js/case-params.js 零 node 依赖，浏览器安全）：
// buildToolCall 是「YAML 步 → 工具名」的唯一映射点，ENGINE_STEP_TYPES 是直记账步词表。
import { ENGINE_TYPES, COORD_TYPES, buildToolCall } from '../../../../src/session/case-steps.js'
import { ENGINE_STEP_TYPES } from '../../../../src/tools/vocab.js'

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
 * 解析 aiAssert 的判定结果 → { passed, reason }。
 * V1：assertions[].passed 为权威（引擎 recordAssertVerdict 已用 parseVerdict 判过并落账），
 * 命中权威时直接返回，不重解析 thought；无权威数据（旧报告/未落账）才退回 thought 解析，
 * 且关键词口径复用引擎 parseVerdict（同一词表，fail-first），消除 viewer/引擎判定漂移。
 * @param {string} thought - 模型判词原文（兜底解析用）
 * @param {Object} [ctx] - { task, assertions }：task 用于匹配权威断言，assertions 为 run 级断言账
 * @returns {{passed:boolean, reason:string}|null}
 */
export function parseAssertVerdict(thought, ctx = {}) {
  const authoritative = matchAuthoritativeAssertion(ctx.task, ctx.assertions)
  if (authoritative) return authoritative
  if (!thought || !String(thought).trim()) return null
  // V1：完全镜像引擎口径——含「无关键词命中保守判 false」的兜底（ai.js:139）。
  // 不再自设 hasSignal 门：那会让「列表存在，没有缺失项」这类判词引擎判失败、
  // viewer 却显示原文不出判定卡，正是评审 repro-01 指出的口径漂移。
  // 空 thought 仍返回 null（ThoughtPanel P1-8 契约：无判词时不渲染判定卡）。
  const verdict = parseVerdict(thought)
  return { passed: verdict.passed, reason: verdict.reason }
}

/**
 * 从 run 级 assertions 账中找当前步的权威判定。
 * 匹配键（与写侧口径对齐）：
 * - aiAssert：assertions.text = YAML step.text 原文（含 ${var} 占位符，run-loop recordAssertVerdict），
 *   task.param.target = interpolate(step.text).slice(0,40)——先按「原文 startsWith 标题」或
 *   「标题包含于原文」容忍截断差异；变量在文本中部时两侧前缀互不包含，再把原文的 ${var}
 *   占位符放宽为通配段做正则匹配（只放宽原文侧，标题是字面量须转义）；
 *   同文案多断言时取第一条（与引擎顺序一致）。
 * - assert_no_crash：assertions.text = `assert_no_crash <包名|(当前)>`（env.js），按前缀匹配。
 * @returns {{passed:boolean, reason:string}|null}
 */
function matchAuthoritativeAssertion(task, assertions) {
  if (!task || !Array.isArray(assertions) || !assertions.length) return null
  const toVerdict = (a) => (a && typeof a.passed === 'boolean')
    ? { passed: a.passed, reason: String(a.reason ?? '') } : null
  if (task.type === 'assert_no_crash') {
    const hit = assertions.find((a) => a && typeof a.text === 'string' && a.text.startsWith('assert_no_crash'))
    return toVerdict(hit)
  }
  if (task.type !== 'aiAssert') return null
  const title = String((task.param && (task.param.target ?? task.param.text)) ?? '').trim()
  if (!title) return null
  const hit = assertions.find((a) => {
    if (!a || typeof a.text !== 'string') return false
    const text = a.text.trim()
    if (text === title || text.startsWith(title) || title.startsWith(text)) return true
    // 插值差异：原文含 ${var} 占位符且变量在文本中部——把占位符放宽为通配段再匹配。
    if (!text.includes('${')) return false
    const pattern = text.split(/\$\{[^}]*\}/)
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*')
    try { return new RegExp(`^${pattern}`).test(title) } catch { return false }
  })
  return toVerdict(hit)
}

/**
 * 清理思考文本：去掉末尾工具调用标记。
 * @param {string} thought
 * @returns {string}
 */
function isSpaceChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v'
}

export function cleanThoughtText(thought) {
  if (!thought) return ''
  const text = String(thought)
  let end = text.length
  while (end > 0 && isSpaceChar(text.charAt(end - 1))) end -= 1
  if (text.charAt(end - 1) === ']') {
    const openIndex = text.lastIndexOf('[调用工具', end - 2)
    if (openIndex >= 0) {
      const inner = text.slice(openIndex + '[调用工具'.length, end - 1)
      if (!inner.includes(']')) {
        let cut = openIndex
        while (cut > 0 && isSpaceChar(text.charAt(cut - 1))) cut -= 1
        return text.slice(0, cut).trim()
      }
    }
  }
  return text.trim()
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
 * 按步骤过滤引擎日志。
 * V2：engineLog.step 是 YAML stepIndex（run-loop executeEngineStep 写入），
 * taskId 是 recorder 自增 index（buildDump taskId=String(step.index)）——两者在混合用例中
 * 不对齐（agent 步产生多条工具记账）。此处从 tasks 序列推导每个 recorder 步所属的 YAML 步，
 * 并用 engineLog 条目自带的 type/tool（YAML 步类型与工具名）对歧义段消歧：
 * - sleep/net/aiWaitFor/aiAssert：引擎直记账，1 YAML 步 = 1 recorder 步（同名类型）；
 * - answer_row：tap_each_row 的逐题子步，归属其父 tap_each_row 所在的 YAML 步；
 * - 引擎工具步（tap/input/.../point_tap）：1 YAML 步 = 1 工具步 + 可能的降级链
 *   （同类型重试 + locate/uitree 等感知查看步），这些步共享该 YAML 位；
 * - agent/query 步（ai/aiQuery）：1 YAML 步 = N 个工具步（N≥0），不写 engineLog。
 * 歧义形态（如 [tap,input,tap] 既可能是「agent(tap+input)+引擎tap」也可能是
 * 「引擎tap+agent(input)+引擎tap」）：用日志条目的 tool 在候选解释间投票——
 * 只有「该 YAML 位确实存在此工具名的步」的解释才得票，取得票最多的解释。
 * 推导是启发式的（dump 未携带 YAML stepIndex 字段），对评审 repro 的混合形态、
 * 纯引擎形态、降级链形态与写侧一致；无法识别的类型保守归当前段，不抛错。
 * @param {Array} engineLog
 * @param {string|number} taskId - recorder step index
 * @param {Array} [tasks] - 同 execution 全部任务（用于 YAML index → recorder index 映射）
 * @returns {Array}
 */
export function filterEngineLog(engineLog, taskId, tasks = []) {
  const log = Array.isArray(engineLog) ? engineLog : []
  const id = Number(taskId)
  if (!Number.isFinite(id)) return []
  const list = Array.isArray(tasks) ? tasks : []
  const taskIdx = list.findIndex((t) => t && Number(t.taskId) === id)
  if (taskIdx < 0) {
    // 无 tasks 上下文（旧调用/单步视图）：退回直接匹配（纯引擎用例两者对齐）
    return log.filter((e) => e && Number(e.step) === id)
  }
  // 新报告：task 自带 caseStepIndex（所属 YAML 步索引），直接精确匹配，不再启发式猜算。
  const exactIndex = list[taskIdx] && list[taskIdx].caseStepIndex
  if (exactIndex != null && Number.isInteger(Number(exactIndex))) {
    return log.filter((e) => e && Number(e.step) === Number(exactIndex))
  }
  const candidates = buildYamlIndexMaps(list)
  if (!candidates.length) return []
  // 消歧：每条引擎日志给「其 YAML 位上确实有对应工具步」的候选解释投一票。
  // 主条目 type=YAML 步类型（aiTap→tap）；降级条目 type 带 +vlm-fallback/+visual-fallback
  // 后缀，剥掉后同样映射；tool='agent' 的视觉轮条目只验证 YAML 位存在（不要求工具名）。
  // 关键约束：引擎主条目（非降级）的 YAML 位上，对应工具名的步必须是该位的**首个**
  // recorder 步——写侧 executeEngineStep 先记主调用再可能有降级链，主调用不可能
  // 排在 agent 段子调用之后。这排除「agent(tap+input)+引擎tap」被误读成
  // 「引擎tap+agent(input+tap)」时 input 位冒充引擎步的解释。
  const scores = new Array(candidates.length).fill(0)
  for (const e of log) {
    if (!e || !Number.isFinite(Number(e.step))) continue
    const rawType = String(e.type ?? '')
    const isFallback = /\+(vlm-fallback|visual-fallback)$/.test(rawType)
    const yamlType = rawType.replace(/\+(vlm-fallback|visual-fallback)$/, '')
    const toolName = ENGINE_TOOL_TYPE[yamlType] ?? null
    for (let c = 0; c < candidates.length; c++) {
      const map = candidates[c]
      const holders = []
      for (let i = 0; i < list.length; i++) if (map[i] === Number(e.step)) holders.push(list[i])
      if (!holders.length) continue
      if (toolName == null || e.tool === 'agent' || isFallback) { scores[c]++; continue }
      // 主条目：对应工具步必须存在且是该 YAML 位的首个 recorder 步
      const firstHolder = holders[0]
      if (firstHolder && firstHolder.type === toolName) scores[c]++
    }
  }
  let best = 0
  for (let c = 1; c < candidates.length; c++) if (scores[c] > scores[best]) best = c
  const targetYaml = candidates[best][taskIdx]
  if (targetYaml == null) return []
  return log.filter((e) => e && Number(e.step) === targetYaml)
}

// 引擎直记账步：YAML 类型与 recorder 类型同名，1:1 占位（run-loop executeSleepStep/
// executeNetStep/handleAiWaitFor/recordAssertVerdict 的 startStep 字面量）。
// answer_row 是 tap_each_row 子步，单独处理（归父步），不算独立 YAML 位。
const DIRECT_STEP_TYPES = new Set(ENGINE_STEP_TYPES.filter((t) => t !== 'answer_row'))
// 引擎直执行步的 YAML 类型 → recorder 工具步类型：直接调 buildToolCall（装载期唯一映射点），
// 不另抄一份表——新增引擎步类型时此处自动跟随，不会静默漂移。
const ENGINE_TOOL_TYPE = Object.fromEntries(
  [...ENGINE_TYPES, ...COORD_TYPES].map((t) => {
    // 坐标 tap 需要 x/y 才映射 point_tap；给占位数值取「引擎坐标步」的工具名。
    const call = buildToolCall(t === 'tap' ? { type: t, x: 0, y: 0 } : { type: t })
    return [t, call ? call.tool : null]
  }).filter(([, tool]) => tool),
)
// 降级链可吸收的异构步：仅感知/查看类工具（runAgentVisualFallback 的 prompt 允许模型
// 先 locate/uitree 查看再调动作工具；VLM 兜底不产生记账步）。动作类异构步（如 tap 后
// 跟 input）不是降级产物——那是 agent 步的多子调用或下一个引擎步，不得吸收。
const DEGRADE_PERCEPTION_TYPES = new Set([
  'locate', 'uitree', 'screen', 'screen_diff', 'read', 'wait_idle', 'wait_element',
])

/**
 * 推导 tasks 序列的候选 YAML stepIndex 映射（歧义形态给出多个候选，由日志投票消歧）。
 * 每个候选是数组：下标 = tasks 下标，值 = YAML stepIndex。
 * 关键事实（写侧 run-loop）：engineLog 只由引擎直执行步（ENGINE_TYPES/COORD_TYPES）产生，
 * agent 步（ai/aiQuery）不写 engineLog；引擎步 LOCATE_MISS 降级链会在**同一 YAML 步内**
 * 追加 agent 轮工具步（runAgentVisualFallback：同类型动作重试 + locate/uitree 感知查看），
 * VLM 兜底则不产生额外记账步。
 * 映射规则：
 * - 直记账步（sleep/net/aiWaitFor/aiAssert）1:1 占一个 YAML 位；
 * - answer_row 归属其父 tap_each_row 的 YAML 位；
 * - 引擎工具步（tap/input/.../point_tap）是锚点，占一个 YAML 位；其后紧跟的同类型
 *   动作重试与感知类查看步视为降级链产物吸收进同一位；异类型动作步不吸收；
 * - 连续非锚点段 = 1 个 agent/query YAML 步（其全部子调用共享该位）。
 * 歧义来源：[tap,input,tap] 中首个 tap 既可能是引擎步（后随 agent 段 input+tap），
 * 也可能是 agent 段子调用（后随引擎 tap）——两种解释都符合写侧规则，各生成一个候选。
 * 分叉约束（防候选爆炸）：候选上限 8，超出截断（真实用例歧义点极少）；
 * agent 段吸收解释仅当比纯感知解释吸收了更多步才分叉（防重复候选）。
 * 启发式边界：dump 未携带 YAML stepIndex 字段；纯 agent 用例 engineLog 为空，
 * 候选间无票差时取第一个（保守：引擎锚点优先），归属不影响展示。
 */
function buildYamlIndexMaps(tasks) {
  const n = tasks.length
  if (!n) return []
  const results = []
  const MAX_CANDIDATES = 8
  const walk = (i, yaml, map) => {
    if (results.length >= MAX_CANDIDATES) return
    if (i >= n) { results.push(map.slice()); return }
    const type = tasks[i] && tasks[i].type
    if (!type) { walk(i + 1, yaml, map); return }
    if (type === 'answer_row') {
      map[i] = i > 0 ? map[i - 1] : yaml
      walk(i + 1, yaml, map)
      return
    }
    if (DIRECT_STEP_TYPES.has(type)) {
      map[i] = yaml
      walk(i + 1, yaml + 1, map)
      return
    }
    if (isEngineStepStart(type)) {
      // 解释 A：引擎锚点，占一个 YAML 位，吸收降级链（同类型重试 + 感知查看步）
      const mapA = map.slice()
      mapA[i] = yaml
      let j = i + 1
      while (j < n) {
        const nt = tasks[j] && tasks[j].type
        if (!nt) { j++; continue }
        if (nt === 'answer_row') { mapA[j] = yaml; j++; continue }
        if (DIRECT_STEP_TYPES.has(nt)) break
        if (isEngineStepStart(nt)) {
          if (nt === type) { mapA[j] = yaml; j++; continue } // 同类型重试：降级轮
          break // 异类型引擎工具 = 新 YAML 引擎步
        }
        if (DEGRADE_PERCEPTION_TYPES.has(nt)) { mapA[j] = yaml; j++; continue }
        break // 异类型动作步：不是降级产物
      }
      walk(j, yaml + 1, mapA)
      // 解释 B：本步其实是 agent 段子调用——agent 段从本步开始，吸收连续「非直记账、
      // 非 answer_row」步（含锚点型工具步：agent 也能调 tap/input）。但段尾最后一个
      // 锚点型步留给后续引擎步（它更可能是下一个引擎 YAML 步的开头）：先扫到段尾 k，
      // 若末尾是锚点型则回退一步。仅当回退后段仍吸收了后续步（end>i+1）才分叉。
      if (results.length < MAX_CANDIDATES) {
        let k = i
        const mapB = map.slice()
        while (k < n) {
          const nt = tasks[k] && tasks[k].type
          if (!nt) { k++; continue }
          if (nt === 'answer_row' || DIRECT_STEP_TYPES.has(nt)) break
          mapB[k] = yaml
          k++
        }
        let end = k
        if (end > i + 1 && isEngineStepStart(tasks[end - 1] && tasks[end - 1].type)) {
          end--
          mapB[end] = null
        }
        if (end > i + 1) walk(end, yaml + 1, mapB)
      }
      return
    }
    // 非锚点段：agent/query YAML 步的子调用。两种解释都生成候选：
    // A) 纯感知段（遇锚点型步停）：[uitree] 是 agent 查看步，后面 tap 是引擎步；
    // B) 吸收段（含锚点型工具步）：[uitree,tap,input] 整段是一个 agent 步的多子调用。
    //    B1 整段吸收；B2 回退末尾锚点型步留给后续引擎步。仅当比 A 吸收更多步才分叉。
    let kA = i
    const mapA2 = map.slice()
    while (kA < n) {
      const nt = tasks[kA] && tasks[kA].type
      if (!nt) { kA++; continue }
      if (nt === 'answer_row' || DIRECT_STEP_TYPES.has(nt) || isEngineStepStart(nt)) break
      mapA2[kA] = yaml
      kA++
    }
    walk(kA, yaml + 1, mapA2)
    if (results.length < MAX_CANDIDATES) {
      let k = i
      const mapB2 = map.slice()
      while (k < n) {
        const nt = tasks[k] && tasks[k].type
        if (!nt) { k++; continue }
        if (nt === 'answer_row' || DIRECT_STEP_TYPES.has(nt)) break
        mapB2[k] = yaml
        k++
      }
      // B1：整段吸收（含末尾锚点型步）——[uitree,tap,input] 全是 agent 子调用
      if (k > kA) walk(k, yaml + 1, mapB2.slice())
      // B2：回退末尾锚点型步留给后续引擎步——[uitree,tap] 是 agent，input 留下
      if (results.length < MAX_CANDIDATES && k > i + 1 && isEngineStepStart(tasks[k - 1] && tasks[k - 1].type)) {
        const mapB3 = mapB2.slice()
        mapB3[k - 1] = null
        if (k - 1 > kA) walk(k - 1, yaml + 1, mapB3)
      }
    }
  }
  walk(0, 0, new Array(n).fill(null))
  return results.length ? results : [new Array(n).fill(null)]
}

/** 该 recorder 类型是否是一个新引擎 YAML 步的开头（工具步类型匹配引擎映射表）。 */
function isEngineStepStart(type) {
  if (type === 'point_tap') return true
  return Object.values(ENGINE_TOOL_TYPE).includes(type)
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
 * 毫秒 → 人类可读时长（步骤详情用，比总览更精细：保留 ms 级）。
 * 进位逻辑与 donut-data.formatDuration 一致（P2-3）。
 * @param {number} ms
 * @returns {string}
 */
export function formatStepDuration(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n >= 60000) {
    const totalSec = Math.round(n / 1000)
    const m = Math.floor(totalSec / 60)
    const s = totalSec % 60
    return `${m}m ${s}s`
  }
  if (n >= 1000) return `${(n / 1000).toFixed(1)}s`
  return `${n}ms`
}