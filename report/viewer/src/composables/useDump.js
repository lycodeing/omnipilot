// 解析报告 HTML 中的 ask-dump / ask-image 数据标签（契约 §1 / §4.1）
const DUMP_TYPE = 'ask-dump'
const IMAGE_TYPE = 'ask-image'
const DEFAULT_GROUP = 'default'

function emptyMeta() {
  return {
    sdkVersion: '',
    groupName: '',
    groupDescription: '',
    deviceType: '',
    device: null,
    modelBriefs: [],
    durationMs: null,
    status: '',
    modelStats: null, // 模型往返总账（可选字段，旧报告为 null）
  }
}

function safeParse(text) {
  try {
    if (!text || !text.trim()) return null
    // C 写入时对 `</` 做了 `<\/` 转义，JSON.parse 原生支持 `\/`，解析即还原
    return JSON.parse(text)
  } catch {
    return null
  }
}

function isStr(v) {
  return typeof v === 'string'
}

// single-html 模式的截图是 MB 级 base64 data URL：一次性转 Blob + objectURL。
// 收益：浏览器对 blob 解码结果可缓存复用（换图预热/交叉淡入不再重复同步解码），
// 且 JS 层不再长期持有 base64 大字符串。非 data URL（assets 模式相对路径）直通。
function toDisplayUrl(src) {
  if (!isStr(src) || !src.startsWith('data:')) return src
  const comma = src.indexOf(',')
  if (comma < 0) return src
  const meta = src.slice(5, comma) // 如 image/png;base64
  if (!/;\s*base64$/i.test(meta)) return src
  if (
    typeof atob !== 'function' ||
    typeof Blob !== 'function' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return src // 环境不支持（如老 Node 测试环境）→ 保持原值
  }
  try {
    const bin = atob(src.slice(comma + 1))
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return URL.createObjectURL(new Blob([bytes], { type: meta.split(';')[0] || 'image/png' }))
  } catch {
    return src // base64 损坏等 → 保持原值
  }
}

// 同 data-group-id 去重保最新；ask-image 收进 screenshots；assets 模式相对路径直通
// 返回 { meta, executions, screenshots, assertions, networkTimeline, rollbacks, engineLog }
// （后四项为契约 §4.1 形状之外的增加项，供 AssertionCard/NetworkLane/ThoughtPanel 取数）
export function parseReportDocument(doc = document) {
  const meta = emptyMeta()
  const executions = []
  const screenshots = {}
  const assertions = []
  const networkTimeline = []
  const rollbacks = []
  const engineLog = []
  const latestByGroup = new Map()

  let dumpTags = []
  try {
    dumpTags = Array.from(doc.querySelectorAll(`script[type="${DUMP_TYPE}"]`))
  } catch {
    dumpTags = []
  }
  for (const tag of dumpTags) {
    const dump = safeParse(tag.textContent)
    if (!dump || typeof dump !== 'object') continue
    const groupId = tag.getAttribute('data-group-id') || DEFAULT_GROUP
    latestByGroup.set(groupId, dump) // 后出现覆盖先出现 → 保最新
  }

  // 单份报告只有一个 dump（execution），多份报告合并进同一 HTML 时每个 group 一份 dump。
  // 总时长/模型总账必须跨组累加：只留最后一份会让「实时总览」标题只等于最后一组耗时，
  // 而环图/步骤覆盖全部组，出现 other 恒 0 与环图总量超标题的口径错位。
  let totalDurationMs = null
  let mergedModelStats = null

  for (const dump of latestByGroup.values()) {
    const dumpDurationMs = Number.isFinite(dump.durationMs) ? dump.durationMs : null
    if (dumpDurationMs != null) totalDurationMs = (totalDurationMs ?? 0) + dumpDurationMs
    if (Array.isArray(dump.executions)) {
      for (const exec of dump.executions) {
        if (!exec || typeof exec !== 'object') continue
        // 把本组 run 总时长挂到 execution 上：OverviewPanel 合计与侧栏分组耗时都以此为准。
        if (dumpDurationMs != null && !Number.isFinite(exec.durationMs)) exec.durationMs = dumpDurationMs
        // 用例快照与 YAML 步级结果：dump 顶层字段挂到所属 execution（侧栏按 YAML 步展示消费）。
        if (dump.caseSnapshot && typeof dump.caseSnapshot === 'object' && !exec.caseSnapshot) {
          exec.caseSnapshot = dump.caseSnapshot
        }
        if (Array.isArray(dump.caseStepResults) && !Array.isArray(exec.caseStepResults)) {
          exec.caseStepResults = dump.caseStepResults
        }
        executions.push(exec)
      }
    }
    if (isStr(dump.sdkVersion)) meta.sdkVersion = dump.sdkVersion
    if (isStr(dump.groupName)) meta.groupName = dump.groupName
    if (isStr(dump.groupDescription)) meta.groupDescription = dump.groupDescription
    if (isStr(dump.deviceType)) meta.deviceType = dump.deviceType
    if (dump.device && typeof dump.device === 'object' && !Array.isArray(dump.device)) meta.device = dump.device
    if (Array.isArray(dump.modelBriefs)) meta.modelBriefs = dump.modelBriefs
    if (isStr(dump.status)) meta.status = dump.status
    if (dump.modelStats && typeof dump.modelStats === 'object' && !Array.isArray(dump.modelStats)) {
      const turns = Number(dump.modelStats.turns) || 0
      const totalMs = Number(dump.modelStats.totalMs) || 0
      const maxMs = Number(dump.modelStats.maxMs) || 0
      if (!mergedModelStats) mergedModelStats = { turns: 0, totalMs: 0, maxMs: 0 }
      mergedModelStats.turns += turns
      mergedModelStats.totalMs += totalMs
      mergedModelStats.maxMs = Math.max(mergedModelStats.maxMs, maxMs)
    }
    if (dump.screenshots && typeof dump.screenshots === 'object' && !Array.isArray(dump.screenshots)) {
      for (const [id, src] of Object.entries(dump.screenshots)) {
        // single-html 为 "" 占位（真图在 ask-image 标签）；assets 模式为相对路径
        if (id && isStr(src) && src) screenshots[id] = toDisplayUrl(src)
      }
    }
    if (Array.isArray(dump.assertions)) assertions.push(...dump.assertions)
    if (Array.isArray(dump.networkTimeline)) networkTimeline.push(...dump.networkTimeline)
    if (Array.isArray(dump.rollbacks)) rollbacks.push(...dump.rollbacks)
    if (Array.isArray(dump.engineLog)) engineLog.push(...dump.engineLog)
  }
  if (totalDurationMs != null) meta.durationMs = totalDurationMs
  if (mergedModelStats) meta.modelStats = mergedModelStats

  let imageTags = []
  try {
    imageTags = Array.from(doc.querySelectorAll(`script[type="${IMAGE_TYPE}"]`))
  } catch {
    imageTags = []
  }
  for (const tag of imageTags) {
    const id = tag.getAttribute('data-id')
    const src = (tag.textContent || '').trim()
    if (id && src) screenshots[id] = toDisplayUrl(src) // ask-image 为权威数据源，覆盖占位
  }

  return { meta, executions, screenshots, assertions, networkTimeline, rollbacks, engineLog }
}
