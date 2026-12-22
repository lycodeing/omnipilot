<script setup>
// 步骤详情面板：按类型分三种布局（断言 / 操作 / 复合），参考 Midscene 报告详情设计。
// 数据提取委托 utils/step-detail.js（纯函数），组件只负责绑定与交互。
import { computed } from 'vue'
import {
  classifyStep,
  parseAssertVerdict,
  cleanThoughtText,
  extractLocateInfo,
  extractSubSteps,
  computeSubStats,
  filterEngineLog,
  safeJsonStringify,
  formatStepDuration as fmtDuration,
} from '../utils/step-detail.js'

const props = defineProps({
  task: { type: Object, default: null },
  tasks: { type: Array, default: () => [] },
  assertions: { type: Array, default: () => [] },
  engineLog: { type: Array, default: () => [] },
  screenshots: { type: Object, default: () => ({}) },
  // 嵌入 YAML 步详情时由父级（YamlStepDetail）展示类型/状态头，隐藏本组件头部避免重复
  embedded: { type: Boolean, default: false },
})

// ---- 基础状态 ----
const stepKind = computed(() => classifyStep((props.task && props.task.type) || ''))
const failed = computed(() => !!props.task && props.task.status === 'failed')
const pending = computed(() => !!props.task && (props.task.status === 'cancelled' || props.task.status === 'error'))
const thought = computed(() => (props.task && typeof props.task.thought === 'string' && props.task.thought) || '')
const durationMs = computed(() => {
  const d = Number(props.task && props.task.timing && props.task.timing.durationMs)
  return Number.isFinite(d) ? d : 0
})
// 本步认领的模型往返耗时（可选字段 timing.modelMs；旧报告没有 → 不展示）
const modelMs = computed(() => {
  const m = Number(props.task && props.task.timing && props.task.timing.modelMs)
  return Number.isFinite(m) && m > 0 ? m : 0
})

// ---- 截图 ----
const screenshotSrc = computed(() => {
  const id = props.task && props.task.screenshotId
  if (!id) return ''
  const src = props.screenshots[id]
  return typeof src === 'string' && src ? src : ''
})
function openScreenshot() {
  if (screenshotSrc.value && typeof window !== 'undefined') window.open(screenshotSrc.value, '_blank', 'noopener')
}

// ---- 断言判定 ----
// V1：assertions[].passed 是权威判定（引擎已落账），把 {task, assertions} 传给
// parseAssertVerdict 走权威匹配；无权威断言时内部回退 thought 关键词（口径与引擎一致）。
const assertVerdict = computed(() => parseAssertVerdict(thought.value, { task: props.task, assertions: props.assertions }))
const matchedAssertion = computed(() => {
  if (!assertVerdict.value || !assertVerdict.value.reason) return null
  return props.assertions.find((a) => a && a.reason && thought.value.includes(a.reason)) || null
})
const assertText = computed(() => {
  const p = props.task && props.task.param
  if (p && typeof p.text === 'string') return p.text
  if (p && typeof p.target === 'string') return p.target
  return ''
})
const displayThought = computed(() => assertVerdict.value ? '' : cleanThoughtText(thought.value))

// ---- 定位结果（委托提取器）----
const locateInfo = computed(() => extractLocateInfo(props.task && props.task.locate))
const locate = computed(() => props.task && props.task.locate)
const locateStrategy = computed(() => (locateInfo.value && locateInfo.value.strategy) || '')
const locateCenter = computed(() => (locateInfo.value && locateInfo.value.center) || '')
const locateBounds = computed(() => (locateInfo.value && locateInfo.value.bounds) || '')
const locateDumpMs = computed(() => locateInfo.value ? locateInfo.value.dumpMs : null)
const locateCacheHit = computed(() => !!(locateInfo.value && locateInfo.value.treeCacheHit))
const locateVlmCacheHit = computed(() => !!(locateInfo.value && locateInfo.value.vlmCacheHit))
const locateIdentity = computed(() => (locateInfo.value && locateInfo.value.identity) || '')

// ---- 子步骤 ----
const subSteps = computed(() => extractSubSteps(props.task, props.tasks))
const subStats = computed(() => computeSubStats(subSteps.value))

// ---- 引擎日志 ----
const stepEngineLog = computed(() => filterEngineLog(props.engineLog, props.task && props.task.taskId, props.tasks))

// ---- 错误信息 ----
const errorMessage = computed(() => {
  const e = props.task && props.task.errorMessage
  return typeof e === 'string' && e ? e : ''
})

// ---- 原始数据 ----
const rawThought = computed(() => thought.value || '')
const rawLocate = computed(() => safeJsonStringify(props.task && props.task.locate))
const rawParam = computed(() => safeJsonStringify(props.task && props.task.param))
const rawTiming = computed(() => safeJsonStringify(props.task && props.task.timing))
const rawEngineLog = computed(() => stepEngineLog.value.length ? safeJsonStringify(stepEngineLog.value) : '')
</script>

<template>
  <div class="step-detail" v-if="task">
    <!-- 头部：类型 + 目标 + 状态徽章（嵌入 YAML 步详情时由父级展示，隐藏避免重复） -->
    <div v-if="!embedded" class="sd-header">
      <div class="sd-title-row">
        <span class="sd-type">{{ task.type }}</span>
        <span class="sd-id mono">#{{ task.taskId }}</span>
        <span class="sd-badge" :class="failed ? 'fail' : pending ? 'pend' : 'pass'">
          {{ failed ? '✗ 失败' : pending ? '— 未执行' : '✓ 成功' }}
        </span>
      </div>
      <p v-if="assertText && stepKind === 'assert'" class="sd-assert-text">{{ assertText }}</p>
      <p v-else-if="task.param && task.param.target" class="sd-target">{{ task.param.target }}</p>
    </div>

    <div class="sd-body">
      <!-- ===== 断言布局 ===== -->
      <template v-if="stepKind === 'assert'">
        <!-- 判定结果卡 -->
        <div v-if="assertVerdict" class="verdict-card" :class="assertVerdict.passed ? 'v-pass' : 'v-fail'">
          <div class="verdict-head">
            <span class="verdict-icon">{{ assertVerdict.passed ? '✓' : '✗' }}</span>
            <span class="verdict-label">{{ assertVerdict.passed ? '断言通过' : '断言失败' }}</span>
          </div>
          <p class="verdict-reason">{{ assertVerdict.reason || '（无判词）' }}</p>
          <div v-if="matchedAssertion && matchedAssertion.evidenceSource" class="verdict-tags">
            <span class="v-tag">依据 · {{ matchedAssertion.evidenceSource === 'dataset' ? '数据集' : '屏幕' }}</span>
          </div>
        </div>
        <!-- P1-8：纯文本判定兜底（parseAssertVerdict 返回 null 时显示原文） -->
        <div v-if="!assertVerdict && displayThought" class="sd-section">
          <span class="sd-section-title">模型判定</span>
          <p class="sd-thought">{{ displayThought }}</p>
        </div>
        <!-- 失败错误 -->
        <div v-if="failed && errorMessage" class="error-card">
          <span class="error-label">执行错误</span>
          <p class="error-text mono">{{ errorMessage }}</p>
        </div>
      </template>

      <!-- ===== 操作布局 ===== -->
      <template v-if="stepKind === 'action'">
        <!-- AI 思考 -->
        <div v-if="displayThought" class="sd-section">
          <span class="sd-section-title">AI 思考</span>
          <p class="sd-thought">{{ displayThought }}</p>
        </div>
        <!-- 定位结果 -->
        <div v-if="locate" class="sd-section">
          <span class="sd-section-title">定位结果</span>
          <div class="locate-card">
            <div class="locate-row">
              <span class="locate-key">策略</span>
              <span class="locate-val strategy-chip">{{ locateStrategy || '—' }}</span>
            </div>
            <div v-if="locateCenter" class="locate-row">
              <span class="locate-key">坐标</span>
              <span class="locate-val mono">{{ locateCenter }}</span>
            </div>
            <div v-if="locateBounds" class="locate-row">
              <span class="locate-key">边界</span>
              <span class="locate-val mono">{{ locateBounds }}</span>
            </div>
            <div v-if="locateIdentity" class="locate-row">
              <span class="locate-key">匹配</span>
              <span class="locate-val">{{ locateIdentity }}</span>
            </div>
            <div class="locate-row">
              <span class="locate-key">缓存</span>
              <span class="locate-val">
                <span class="cache-tag" :class="{ hit: locateCacheHit }">tree {{ locateCacheHit ? '命中' : '未中' }}</span>
                <span class="cache-tag" :class="{ hit: locateVlmCacheHit }">vlm {{ locateVlmCacheHit ? '命中' : '未中' }}</span>
              </span>
            </div>
            <div v-if="locateDumpMs != null" class="locate-row">
              <span class="locate-key">dump</span>
              <span class="locate-val mono">{{ locateDumpMs }}ms</span>
            </div>
          </div>
        </div>
        <!-- 失败错误 -->
        <div v-if="failed && errorMessage" class="error-card">
          <span class="error-label">执行错误</span>
          <p class="error-text mono">{{ errorMessage }}</p>
        </div>
      </template>

      <!-- ===== 复合布局（tap_each_row）===== -->
      <template v-if="stepKind === 'composite'">
        <div v-if="displayThought" class="sd-section">
          <span class="sd-section-title">AI 思考</span>
          <p class="sd-thought">{{ displayThought }}</p>
        </div>
        <div v-if="subSteps.length" class="sd-section">
          <span class="sd-section-title">子步骤 · {{ subStats.ok }}/{{ subStats.total }} 完成 · 均值 {{ subStats.avg }}ms</span>
          <div class="sub-chart">
            <div
              v-for="(s, i) in subSteps"
              :key="i"
              class="sub-bar"
              :class="{ fail: s.status !== 'finished' }"
              :style="{ height: Math.max(4, (Number(s.timing && s.timing.durationMs) || 0) / subStats.max * 32) + 'px' }"
              :title="`${(s.param && s.param.target) || ''} · ${Number(s.timing && s.timing.durationMs) || 0}ms`"
            ></div>
          </div>
          <div class="sub-list">
            <div v-for="(s, i) in subSteps" :key="i" class="sub-row">
              <span class="sub-idx mono">{{ i + 1 }}</span>
              <span class="sub-target">{{ (s.param && s.param.target) || '—' }}</span>
              <span class="sub-dur mono">{{ Number(s.timing && s.timing.durationMs) || 0 }}ms</span>
            </div>
          </div>
        </div>
      </template>

      <!-- ===== 通用：截图 ===== -->
      <div v-if="screenshotSrc" class="sd-section">
        <span class="sd-section-title">{{ stepKind === 'assert' ? '判定截图' : '操作截图' }}</span>
        <img
          :src="screenshotSrc"
          class="sd-screenshot"
          alt="步骤截图"
          title="点击查看大图"
          @click="openScreenshot"
        />
      </div>

      <!-- ===== 通用：引擎日志 ===== -->
      <div v-if="stepEngineLog.length" class="sd-section">
        <span class="sd-section-title">引擎日志</span>
        <div class="engine-log">
          <div v-for="(e, i) in stepEngineLog" :key="i" class="engine-row" :class="{ bad: !e.ok }">
            <span class="engine-flag">{{ e.ok ? '✓' : '✗' }}</span>
            <span class="engine-type mono">{{ e.type || e.tool || '—' }}</span>
            <span v-if="e.error" class="engine-error">{{ e.error }}</span>
          </div>
        </div>
      </div>

      <!-- ===== 通用：原始数据（折叠） ===== -->
      <details class="sd-section raw-details">
        <summary class="sd-section-title raw-summary">原始数据</summary>
        <div class="raw-blocks">
          <div v-if="rawThought" class="raw-block">
            <span class="raw-label">thought（模型原始返回）</span>
            <pre class="raw-pre">{{ rawThought }}</pre>
          </div>
          <div v-if="rawLocate" class="raw-block">
            <span class="raw-label">locate（定位原始结果）</span>
            <pre class="raw-pre">{{ rawLocate }}</pre>
          </div>
          <div v-if="rawParam" class="raw-block">
            <span class="raw-label">param（步骤参数）</span>
            <pre class="raw-pre">{{ rawParam }}</pre>
          </div>
          <div v-if="rawTiming" class="raw-block">
            <span class="raw-label">timing（计时）</span>
            <pre class="raw-pre">{{ rawTiming }}</pre>
          </div>
          <div v-if="rawEngineLog" class="raw-block">
            <span class="raw-label">engineLog（引擎事件）</span>
            <pre class="raw-pre">{{ rawEngineLog }}</pre>
          </div>
        </div>
      </details>
    </div>

    <!-- 底部元信息栏（嵌入 YAML 步详情时由 YamlStepDetail 统一展示） -->
    <div v-if="!embedded" class="sd-footer">
      <span class="sd-meta-item">耗时 <b class="mono">{{ fmtDuration(durationMs) }}</b></span>
      <span v-if="modelMs" class="sd-meta-item">模型往返 <b class="mono">{{ fmtDuration(modelMs) }}</b></span>
      <span v-if="locateDumpMs != null" class="sd-meta-item">dump <b class="mono">{{ locateDumpMs }}ms</b></span>
      <span v-if="stepKind === 'composite' && subStats" class="sd-meta-item">均值 <b class="mono">{{ subStats.avg }}ms/题</b></span>
    </div>
  </div>
</template>

<style scoped>
.step-detail {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  overflow: hidden;
}
/* 头部 */
.sd-header {
  flex: none;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--divider);
  margin-bottom: 10px;
}
.sd-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.sd-type {
  font-size: 14px;
  font-weight: 700;
  color: var(--text-1);
}
.sd-id {
  padding: 0 7px;
  border-radius: var(--radius-chip);
  background: var(--accent-weak);
  color: var(--accent);
  font-size: 11px;
  line-height: 18px;
}
.sd-badge {
  margin-left: auto;
  font-size: 11px;
  font-weight: 700;
  padding: 2px 10px;
  border-radius: var(--radius-chip);
}
.sd-badge.pass { color: var(--pass); background: var(--pass-weak); }
.sd-badge.fail { color: var(--fail); background: var(--fail-weak); }
.sd-badge.pend { color: var(--text-4); background: var(--neutral-weak); }
.sd-assert-text {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--text-2);
  line-height: 1.6;
  word-break: break-word;
}
.sd-target {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 主体 */
.sd-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sd-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sd-section-title {
  font-size: 11px;
  font-weight: 650;
  color: var(--text-3);
  letter-spacing: 0.03em;
}
.sd-thought {
  margin: 0;
  font-size: 13px;
  color: var(--text-1);
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
}
/* 断言判定卡 */
.verdict-card {
  border-radius: var(--radius-ctl);
  padding: 14px 16px;
}
.v-pass { background: var(--pass-weak); }
.v-fail { background: var(--fail-weak); }
.verdict-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.verdict-icon { font-size: 16px; font-weight: 800; }
.v-pass .verdict-icon { color: var(--pass); }
.v-fail .verdict-icon { color: var(--fail); }
.verdict-label { font-size: 13px; font-weight: 700; }
.v-pass .verdict-label { color: var(--pass); }
.v-fail .verdict-label { color: var(--fail); }
.verdict-reason {
  margin: 0;
  font-size: 13px;
  line-height: 1.7;
  color: var(--text-1);
  word-break: break-word;
}
.verdict-tags { margin-top: 8px; display: flex; gap: 5px; }
.v-tag {
  padding: 1px 8px;
  border-radius: var(--radius-chip);
  background: var(--neutral-weak);
  color: var(--text-3);
  font-size: 10.5px;
  line-height: 18px;
}
/* 错误卡 */
.error-card {
  border-radius: var(--radius-ctl);
  padding: 12px 14px;
  background: var(--fail-weak);
}
.error-label { font-size: 11px; font-weight: 700; color: var(--fail); display: block; margin-bottom: 4px; }
.error-text { margin: 0; font-size: 12px; color: var(--fail); line-height: 1.6; word-break: break-word; }
/* 定位卡 */
.locate-card {
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: var(--radius-ctl);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.locate-row {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
}
.locate-key {
  flex: none;
  width: 40px;
  color: var(--text-4);
  font-size: 11px;
}
.locate-val {
  flex: 1;
  min-width: 0;
  color: var(--text-1);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.strategy-chip {
  padding: 1px 8px;
  border-radius: var(--radius-chip);
  background: var(--accent-weak);
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
}
.cache-tag {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10.5px;
  background: var(--neutral-weak);
  color: var(--text-4);
}
.cache-tag.hit {
  background: var(--pass-weak);
  color: var(--pass);
  font-weight: 600;
}
/* 截图 */
.sd-screenshot {
  width: 100%;
  max-height: 200px;
  object-fit: contain;
  border-radius: var(--radius-ctl);
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  cursor: zoom-in;
  transition: border-color 0.15s;
}
.sd-screenshot:hover { border-color: var(--accent-border); }
/* 子步骤 */
.sub-chart {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 36px;
  padding: 4px 0;
}
.sub-bar {
  flex: 1;
  min-width: 3px;
  border-radius: 2px 2px 0 0;
  background: var(--pass);
  opacity: 0.75;
  transition: opacity 0.15s;
}
.sub-bar:hover { opacity: 1; }
.sub-bar.fail { background: var(--fail); }
.sub-list {
  max-height: 200px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.sub-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 6px;
  border-radius: 4px;
  font-size: 11px;
}
.sub-row:hover { background: var(--bg-hover); }
.sub-idx { flex: none; width: 20px; color: var(--text-4); font-size: 10px; }
.sub-target { flex: 1; min-width: 0; color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub-dur { flex: none; color: var(--text-4); font-size: 10px; }
/* 引擎日志 */
.engine-log { display: flex; flex-direction: column; gap: 2px; }
.engine-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 5px;
  background: var(--bg-subtle);
  font-size: 11px;
}
.engine-row.bad { background: var(--fail-weak); }
.engine-flag { flex: none; font-weight: 700; color: var(--pass); }
.engine-row.bad .engine-flag { color: var(--fail); }
.engine-type { flex: none; color: var(--text-2); }
.engine-error { flex: 1; min-width: 0; color: var(--fail); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 底部元信息 */
.sd-footer {
  flex: none;
  display: flex;
  align-items: center;
  gap: 14px;
  padding-top: 8px;
  margin-top: 10px;
  border-top: 1px solid var(--divider);
  font-size: 11px;
  color: var(--text-3);
}
.sd-meta-item b {
  color: var(--text-1);
  font-weight: 650;
}
/* 原始数据折叠区 */
.raw-details {
  border-top: 1px solid var(--divider);
  padding-top: 10px;
}
.raw-summary {
  cursor: pointer;
  user-select: none;
  list-style: none;
  display: flex;
  align-items: center;
  gap: 6px;
}
.raw-summary::-webkit-details-marker { display: none; }
.raw-summary::before {
  content: '▸';
  font-size: 10px;
  color: var(--text-4);
  transition: transform 0.15s;
}
.raw-details[open] > .raw-summary::before {
  transform: rotate(90deg);
}
.raw-blocks {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 8px;
}
.raw-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.raw-label {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-4);
}
.raw-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  color: var(--text-2);
  font-size: 11px;
  font-family: var(--font-mono);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 240px;
  overflow-y: auto;
}
/* 大屏适配 */
@media (min-width: 1920px) {
  .sd-thought { font-size: 14px; }
  .verdict-reason { font-size: 14px; }
  .sd-screenshot { max-height: 260px; }
  .locate-card { padding: 12px 14px; }
  .locate-row { font-size: 13px; }
}
@media (min-width: 2560px) {
  .sd-type { font-size: 16px; }
  .sd-thought { font-size: 15px; }
  .verdict-reason { font-size: 15px; }
  .sd-screenshot { max-height: 320px; }
  .sd-body { gap: 14px; }
  .sub-row { font-size: 12px; padding: 4px 8px; }
}
</style>