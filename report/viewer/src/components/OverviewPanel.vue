<script setup>
// 运行总览：右侧面板默认视图。状态大卡 + 耗时环图 + 定位策略/步骤类型分布 + 断言摘要。
// 数据变换委托 utils/donut-data.js（纯函数），组件只负责绑定与交互。
import { computed } from 'vue'
import {
  buildDonutSegments,
  aggregateDurationByNature,
  aggregateDurationByType,
  aggregateCountByType,
  aggregateLocateStrategy,
  arcPath,
  formatDuration as fmtDuration,
} from '../utils/donut-data.js'

const props = defineProps({
  meta: { type: Object, default: () => ({}) },
  executions: { type: Array, default: () => [] },
  assertions: { type: Array, default: () => [] },
})
const emit = defineEmits(['select-task'])

// ---- 基础派生 ----
const allTasks = computed(() =>
  props.executions.flatMap((exec) => (exec && Array.isArray(exec.tasks) ? exec.tasks : []))
)
const statusText = computed(() => {
  const s = props.meta.status || 'unknown'
  return { pass: '通过', fail: '失败', error: '错误', timeout: '超时', cancelled: '已取消' }[s] || s
})
const statusClass = computed(() => {
  const s = props.meta.status || 'unknown'
  return s === 'pass' ? 'pass' : s === 'timeout' ? 'warn' : 'fail'
})
const finishedCount = computed(() => allTasks.value.filter((t) => t && t.status === 'finished').length)
const failedCount = computed(() => allTasks.value.filter((t) => t && t.status === 'failed').length)
const pendingCount = computed(() => allTasks.value.length - finishedCount.value - failedCount.value)
const assertPassed = computed(() => props.assertions.filter((a) => a && a.passed).length)
const assertTotal = computed(() => props.assertions.length)
const totalDurationMs = computed(() => {
  const n = Number(props.meta.durationMs)
  if (Number.isFinite(n) && n > 0) return n
  return allTasks.value.reduce((acc, t) => acc + (Number(t && t.timing && t.timing.durationMs) || 0), 0)
})

// run 级模型往返总账（可选字段）：旧报告没有 → null，环图退回按步骤类型归类的旧口径
const modelStats = computed(() => {
  const s = props.meta.modelStats
  return s && Number(s.turns) > 0 && Number.isFinite(Number(s.totalMs)) ? s : null
})
const modelTotalMs = computed(() => (modelStats.value ? Number(modelStats.value.totalMs) : null))

// ---- 环图数据（委托纯函数工厂）----
const MODEL_TYPES = new Set(['aiAssert', 'aiWaitFor', 'tap_each_row', 'aiTap', 'aiInput', 'aiScroll', 'ai'])
const WAIT_TYPES = new Set(['sleep', 'wait_idle'])
const TYPE_COLORS = { aiWaitFor: '#ea580c', tap_each_row: '#1677ff', tap: '#7c3aed', aiAssert: '#0ea5e9', scroll: '#f59e0b', sleep: '#9ca3af', wait_idle: '#d1d5db', answer_row: '#6366f1' }
const STRATEGY_COLORS = { exact_text: '#15803d', vlm: '#1677ff', within: '#7c3aed', text: '#0ea5e9', unknown: '#9ca3af' }

// 执行性质四段：模型往返 / 引擎操作 / 等待 / 其他开销（未记账时间，给了总时长才出现）
const dimSegments = computed(() =>
  buildDonutSegments(aggregateDurationByNature(allTasks.value, MODEL_TYPES, WAIT_TYPES, totalDurationMs.value, modelTotalMs.value), 4)
)
const typeDurationSegments = computed(() =>
  buildDonutSegments(aggregateDurationByType(allTasks.value, TYPE_COLORS), 5)
)
const strategySegments = computed(() =>
  buildDonutSegments(aggregateLocateStrategy(allTasks.value, STRATEGY_COLORS), 6)
)
const typeCountSegments = computed(() =>
  buildDonutSegments(aggregateCountByType(allTasks.value), 6)
)

// ---- 定位统计辅助 ----
const locatedTasks = computed(() => allTasks.value.filter((t) => t && t.locate && typeof t.locate === 'object'))
const treeCacheRate = computed(() => {
  const n = locatedTasks.value.length
  if (!n) return '—'
  return `${Math.round((locatedTasks.value.filter((t) => t.locate.treeCacheHit).length / n) * 100)}%`
})
const dumpAvg = computed(() => {
  const n = locatedTasks.value.length
  if (!n) return '—'
  const sum = locatedTasks.value.reduce((acc, t) => acc + (Number(t.locate.dumpMs) || 0), 0)
  return `${Math.round(sum / n)}ms`
})

// ---- 断言摘要：关联到步骤（按 reason 匹配 thought）----
function findTaskRefByReason(reason) {
  if (!reason) return null
  for (let ei = 0; ei < props.executions.length; ei++) {
    const tasks = props.executions[ei] && props.executions[ei].tasks
    if (!Array.isArray(tasks)) continue
    const hit = tasks.find((t) => t && typeof t.thought === 'string' && t.thought.includes(reason))
    if (hit) return { execIndex: ei, taskId: hit.taskId }
  }
  return null
}
const assertSummary = computed(() =>
  props.assertions.map((a, i) => ({
    index: i,
    text: (a && a.text) || '（未命名断言）',
    passed: !!(a && a.passed),
    taskRef: findTaskRefByReason(a && a.reason),
  }))
)
function onAssertClick(item) {
  if (item.taskRef) emit('select-task', item.taskRef.execIndex, item.taskRef.taskId)
}
</script>

<template>
  <div class="overview-panel">
    <div class="panel-head">
      <span class="panel-title">运行总览</span>
    </div>
    <div class="ov-grid">
      <!-- 状态大卡 -->
      <div class="ov-card ov-full">
        <div class="ov-status">
          <span class="ov-status-num" :class="statusClass">{{ statusText }}</span>
          <div class="ov-status-meta">
            <span>{{ allTasks.length }} 步 · {{ finishedCount }} 完成<template v-if="failedCount"> · {{ failedCount }} 失败</template><template v-if="pendingCount"> · {{ pendingCount }} 未执行</template></span>
            <span>断言 {{ assertPassed }}/{{ assertTotal }} 通过</span>
            <span class="mono">{{ meta.device && meta.device.serial ? meta.device.serial : '—' }} · {{ meta.modelBriefs && meta.modelBriefs[0] ? meta.modelBriefs[0].name : '—' }}</span>
            <span v-if="modelStats" class="mono">模型调用 {{ modelStats.turns }} 次 · 往返合计 {{ fmtDuration(modelStats.totalMs) }} · 均值 {{ fmtDuration(Math.round(modelStats.totalMs / modelStats.turns)) }}</span>
          </div>
        </div>
      </div>
      <!-- 耗时双环图 -->
      <div class="ov-card ov-full">
        <h4 class="ov-card-title">耗时分析 · {{ fmtDuration(totalDurationMs) }}</h4>
        <div class="dual-donut">
          <!-- 环1：执行性质 -->
          <div class="donut-col">
            <span class="donut-subtitle">执行性质</span>
            <div class="donut-body">
              <svg viewBox="0 0 120 120" aria-hidden="true">
                <path v-for="(seg, i) in dimSegments" :key="i" :d="arcPath(60, 60, 46, seg.start, seg.start + seg.pct)" fill="none" :stroke="seg.color" stroke-width="13"/>
                <text x="60" y="57" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor">{{ fmtDuration(totalDurationMs) }}</text>
                <text x="60" y="70" text-anchor="middle" font-size="8" fill="var(--text-3)">总计</text>
              </svg>
              <div class="donut-legend">
                <div v-for="(seg, i) in dimSegments" :key="i" class="lg-row">
                  <span class="lg-dot" :style="{ background: seg.color }"></span>
                  <span class="lg-name">{{ seg.label }}</span>
                  <span class="lg-val mono">{{ fmtDuration(seg.value) }} · {{ Math.round(seg.pct) }}%</span>
                </div>
              </div>
            </div>
          </div>
          <!-- 环2：操作类型 -->
          <div class="donut-col">
            <span class="donut-subtitle">操作类型</span>
            <div class="donut-body">
              <svg viewBox="0 0 120 120" aria-hidden="true">
                <path v-for="(seg, i) in typeDurationSegments" :key="i" :d="arcPath(60, 60, 46, seg.start, seg.start + seg.pct)" fill="none" :stroke="seg.color" stroke-width="13"/>
                <text x="60" y="57" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor">{{ typeDurationSegments.length }}</text>
                <text x="60" y="70" text-anchor="middle" font-size="8" fill="var(--text-3)">类操作</text>
              </svg>
              <div class="donut-legend">
                <div v-for="(seg, i) in typeDurationSegments" :key="i" class="lg-row">
                  <span class="lg-dot" :style="{ background: seg.color }"></span>
                  <span class="lg-name">{{ seg.label }}</span>
                  <span class="lg-val mono">{{ fmtDuration(seg.value) }} · {{ Math.round(seg.pct) }}%</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <!-- 定位策略 + 步骤类型：合并为双环图卡片 -->
      <div class="ov-card ov-full">
        <h4 class="ov-card-title">执行构成</h4>
        <div class="dual-donut">
          <!-- 环3：定位策略 -->
          <div class="donut-col">
            <span class="donut-subtitle">定位策略 · {{ locatedTasks.length }}次</span>
            <div v-if="strategySegments.length" class="donut-body">
              <svg viewBox="0 0 120 120" aria-hidden="true">
                <path v-for="(seg, i) in strategySegments" :key="i" :d="arcPath(60, 60, 46, seg.start, seg.start + seg.pct)" fill="none" :stroke="seg.color" stroke-width="13"/>
                <text x="60" y="57" text-anchor="middle" font-size="13" font-weight="700" fill="currentColor">{{ locatedTasks.length }}</text>
                <text x="60" y="70" text-anchor="middle" font-size="8" fill="var(--text-3)">次定位</text>
              </svg>
              <div class="donut-legend">
                <div v-for="(seg, i) in strategySegments" :key="i" class="lg-row">
                  <span class="lg-dot" :style="{ background: seg.color }"></span>
                  <span class="lg-name">{{ seg.label }}</span>
                  <span class="lg-val mono">{{ seg.value }} · {{ Math.round(seg.pct) }}%</span>
                </div>
                <div class="lg-row lg-footnote">tree缓存 {{ treeCacheRate }} · dump均值 {{ dumpAvg }}</div>
              </div>
            </div>
            <p v-else class="panel-empty">（无定位记录）</p>
          </div>
          <!-- 环4：步骤类型数量 -->
          <div class="donut-col">
            <span class="donut-subtitle">步骤类型 · {{ allTasks.length }}步</span>
            <div class="donut-body">
              <svg viewBox="0 0 120 120" aria-hidden="true">
                <path v-for="(seg, i) in typeCountSegments" :key="i" :d="arcPath(60, 60, 46, seg.start, seg.start + seg.pct)" fill="none" :stroke="seg.color" stroke-width="13"/>
                <text x="60" y="57" text-anchor="middle" font-size="13" font-weight="700" fill="currentColor">{{ allTasks.length }}</text>
                <text x="60" y="70" text-anchor="middle" font-size="8" fill="var(--text-3)">总步骤</text>
              </svg>
              <div class="donut-legend">
                <div v-for="(seg, i) in typeCountSegments" :key="i" class="lg-row">
                  <span class="lg-dot" :style="{ background: seg.color }"></span>
                  <span class="lg-name">{{ seg.label }}</span>
                  <span class="lg-val mono">{{ seg.value }} · {{ Math.round(seg.pct) }}%</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <!-- 断言摘要 -->
      <div class="ov-card">
        <h4 class="ov-card-title">断言结果 · {{ assertPassed }}/{{ assertTotal }}</h4>
        <div class="ov-asserts">
          <div
            v-for="a in assertSummary"
            :key="a.index"
            class="ov-assert"
            :class="{ clickable: !!a.taskRef, fail: !a.passed }"
            :role="a.taskRef ? 'button' : undefined"
            :tabindex="a.taskRef ? 0 : undefined"
            @click="onAssertClick(a)"
            @keydown.enter="onAssertClick(a)"
          >
            <span class="ov-assert-icon" :class="a.passed ? 'ap' : 'af'">{{ a.passed ? '✓' : '✗' }}</span>
            <span class="ov-assert-text" :title="a.text">{{ a.text }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overview-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  overflow-y: auto;
}
.ov-grid {
  display: grid;
  grid-template-columns: 1fr;
  grid-template-rows: auto auto auto minmax(80px, 1fr);
  gap: 10px;
  flex: 1;
  min-height: 0;
}
.ov-card {
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: var(--radius-ctl);
  padding: 12px 14px;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
/* 卡片内容区撑满剩余高度，条形/图例均匀分布不留死区 */
.ov-bars {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-evenly;
}
.ov-full {
  grid-column: 1 / -1;
}
.ov-card-title {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 650;
  color: var(--text-2);
  letter-spacing: 0.02em;
  flex: none;
}
/* 状态大卡 */
.ov-status {
  display: flex;
  align-items: center;
  gap: 20px;
}
.ov-status-num {
  font-size: 32px;
  font-weight: 800;
  font-family: var(--font-mono);
  letter-spacing: -0.02em;
}
.ov-status-num.pass { color: var(--pass); }
.ov-status-num.fail { color: var(--fail); }
.ov-status-num.warn { color: var(--warn); }
.ov-status-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.5;
}
/* 双环图 */
.dual-donut {
  display: flex;
  gap: 20px;
  flex: 1;
  min-height: 0;
}
.donut-col {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.donut-subtitle {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-4);
}
.donut-body {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-height: 0;
  color: var(--text-1);
}
.donut-body svg {
  flex: none;
  width: clamp(72px, 7vw, 110px);
  height: auto;
}
.donut-legend {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 3px;
  overflow-y: auto;
}
.lg-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  flex: none;
}
.lg-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 2px;
}
.lg-name {
  flex: 1;
  min-width: 0;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lg-val {
  flex: none;
  color: var(--text-2);
  font-size: 10.5px;
}
.lg-footnote {
  color: var(--text-4);
  font-size: 10px;
  margin-top: 2px;
}
/* 条形 */
.bar-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.bar-label {
  flex: none;
  width: 76px;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bar-track {
  flex: 1;
  max-width: 140px;
  height: 6px;
  background: var(--bg-track);
  border-radius: 3px;
}
.bar-fill {
  height: 100%;
  border-radius: 3px;
}
.bar-val {
  flex: none;
  width: 24px;
  text-align: right;
  color: var(--text-2);
  font-size: 11.5px;
}
.ov-footnote {
  margin: 8px 0 0;
  font-size: 11px;
  color: var(--text-4);
}
/* 断言摘要：少量时紧凑排列，大量时滚动 */
.ov-asserts {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.ov-assert {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  font-size: 12px;
  flex: none;
}
.ov-assert.clickable {
  cursor: pointer;
}
.ov-assert.clickable:hover {
  background: var(--bg-hover);
}
.ov-assert.fail {
  background: var(--fail-weak);
}
.ov-assert-icon {
  flex: none;
  font-weight: 700;
  font-size: 13px;
}
.ov-assert-icon.ap { color: var(--pass); }
.ov-assert-icon.af { color: var(--fail); }
.ov-assert-text {
  flex: 1;
  min-width: 0;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 窄屏单列 */
@media (max-width: 1279px) {
  .ov-grid {
    grid-template-columns: 1fr;
  }
  .dual-donut {
    flex-direction: column;
    gap: 12px;
  }
}
/* 大屏：环图适度放大，间距微增 */
@media (min-width: 1920px) {
  .donut-body svg {
    width: clamp(90px, 6vw, 130px);
  }
  .ov-card {
    padding: 14px 16px;
  }
  .lg-row {
    font-size: 12px;
  }
}
@media (min-width: 2560px) {
  .donut-body svg {
    width: clamp(100px, 5vw, 150px);
  }
  .ov-grid {
    gap: 14px;
  }
  .ov-card {
    padding: 16px 20px;
  }
  .ov-status-num {
    font-size: 38px;
  }
  .lg-row {
    font-size: 13px;
  }
  .ov-assert {
    font-size: 13px;
    padding: 6px 10px;
  }
}
</style>