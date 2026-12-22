<script setup>
// 步骤时间线：多任务分组折叠，单任务常开无折叠钮（契约 §4 / §19.6）
// 新报告（带 caseSnapshot + caseStepIndex/caseStepResults）按 YAML 步展示（YamlStepItem），
// 旧报告退回工具步列表（StepItem）。视觉：分组头 + 纵向轨道时间线，参考 Midscene 侧栏步骤列表
import { computed, reactive, watch } from 'vue'
import StepItem from './StepItem.vue'
import YamlStepItem from './YamlStepItem.vue'
import { buildYamlSteps, hasYamlView } from '../utils/yaml-steps.js'

const props = defineProps({
  executions: { type: Array, default: () => [] },
  currentExecutionIndex: { type: Number, default: 0 },
  currentTaskId: { type: [String, Number], default: null },
  currentYamlIndex: { type: Number, default: null },
  singleMode: { type: Boolean, default: false },
  rolledBackIds: { type: Set, default: () => new Set() },
})
const emit = defineEmits(['select-task', 'select-yaml'])

// 多任务时默认只展开第一组
const expanded = reactive({ 0: true })
// YAML 子步展开状态：key = `${execIndex}:${yamlIndex}`
const yamlExpanded = reactive({})

const groups = computed(() =>
  props.executions.map((exec, index) => {
    const tasks = exec && Array.isArray(exec.tasks) ? exec.tasks : []
    let finished = 0
    let stepDurationMs = 0
    for (const t of tasks) {
      if (!t) continue
      if (t.status === 'finished') finished++
      const d = Number(t.timing && t.timing.durationMs)
      if (Number.isFinite(d) && d > 0) stepDurationMs += d
    }
    // 分组耗时优先用 run 真实总时长（useDump 从 dump.durationMs 挂到 execution），
    // 缺省才退回步骤耗时之和——与顶部导航/总览标题口径一致。
    const runDurationMs = Number(exec && exec.durationMs)
    const durationMs = Number.isFinite(runDurationMs) && runDurationMs > 0 ? runDurationMs : stepDurationMs
    const yamlMode = hasYamlView(exec)
    const yamlSteps = yamlMode ? buildYamlSteps(exec) : []
    const statTotal = yamlMode ? yamlSteps.length : tasks.length
    const statFinished = yamlMode
      ? yamlSteps.filter((s) => s.status === 'finished').length
      : finished
    return {
      index,
      exec,
      tasks,
      yamlMode,
      yamlSteps,
      statTotal,
      finished: statFinished,
      failed: statTotal - statFinished,
      durationMs,
    }
  })
)

// 选中 YAML 步时自动展开其子步；切走不主动折叠（保留用户手动展开的状态）
watch(
  () => [props.currentExecutionIndex, props.currentYamlIndex],
  ([execIndex, yamlIndex]) => {
    if (yamlIndex == null) return
    yamlExpanded[`${execIndex}:${yamlIndex}`] = true
  },
  { immediate: true }
)

function toggle(index) {
  if (props.singleMode) return
  expanded[index] = !expanded[index]
}

function toggleYaml(execIndex, yamlIndex) {
  const key = `${execIndex}:${yamlIndex}`
  yamlExpanded[key] = !yamlExpanded[key]
}

function fmtDuration(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '—'
  if (n >= 60000) return `${Math.floor(n / 60000)}m${Math.round((n % 60000) / 1000)}s`
  return `${(n / 1000).toFixed(1)}s`
}

function onSelect(execIndex, taskId) {
  emit('select-task', execIndex, taskId)
}

function onSelectYaml(execIndex, yamlIndex) {
  emit('select-yaml', execIndex, yamlIndex)
}
</script>

<template>
  <div class="side-bar">
    <p v-if="!groups.length" class="side-empty">（无执行记录）</p>
    <section v-for="g in groups" :key="g.index" class="execution-group">
      <header
        class="execution-header"
        :class="{ clickable: !singleMode }"
        @click="toggle(g.index)"
      >
        <svg
          v-if="!singleMode"
          class="group-caret"
          :class="{ open: expanded[g.index] }"
          viewBox="0 0 12 12"
          width="12"
          height="12"
          aria-hidden="true"
        >
          <path d="M4 2.5L8.5 6 4 9.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <span class="group-name" :title="(g.exec && g.exec.name) || ''">{{
          (g.exec && g.exec.name) || '未命名执行'
        }}</span>
        <span class="group-stat" :class="{ 'stat-bad': g.failed > 0 }"
          >{{ g.finished }}/{{ g.statTotal }}</span
        >
        <span class="group-duration mono">{{ fmtDuration(g.durationMs) }}</span>
      </header>
      <div v-if="singleMode || expanded[g.index]" class="task-list">
        <template v-if="g.yamlMode">
          <YamlStepItem
            v-for="item in g.yamlSteps"
            :key="item.index"
            :item="item"
            :active="g.index === currentExecutionIndex && item.index === currentYamlIndex"
            :current-task-id="g.index === currentExecutionIndex ? currentTaskId : null"
            :expanded="!!yamlExpanded[`${g.index}:${item.index}`]"
            :rolled-back="props.rolledBackIds.has(String(item.index))"
            @select="onSelectYaml(g.index, $event)"
            @toggle="toggleYaml(g.index, $event)"
            @select-task="onSelect(g.index, $event)"
          />
        </template>
        <template v-else>
          <StepItem
            v-for="(task, ti) in g.tasks"
            :key="ti"
            :task="task"
            :active="g.index === currentExecutionIndex && !!task && task.taskId === currentTaskId"
            :rolled-back="!!task && props.rolledBackIds.has(String(task.taskId))"
            @select="onSelect(g.index, $event)"
          />
        </template>
        <p v-if="!g.tasks.length && !g.yamlMode" class="side-empty">（无步骤）</p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.side-bar {
  min-width: 0;
}
.execution-group {
  margin-bottom: 8px;
}
.execution-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 9px;
  border-radius: var(--radius-ctl);
  user-select: none;
  transition: background 0.15s ease;
}
.execution-header.clickable {
  cursor: pointer;
}
.execution-header.clickable:hover {
  background: var(--bg-hover);
}
.group-caret {
  flex: none;
  color: var(--text-4);
  transition: transform 0.18s ease;
}
.group-caret.open {
  transform: rotate(90deg);
}
.group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  font-weight: 650;
  color: var(--text-1);
}
/* 右侧元数据：纯文字层级（通过数着色、耗时弱化），去胶囊底 */
.group-stat {
  flex: none;
  font-size: 11px;
  font-weight: 650;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--pass);
}
.group-stat.stat-bad {
  color: var(--fail);
}
.group-duration {
  flex: none;
  font-size: 11px;
  color: var(--text-4);
}
.task-list {
  margin-top: 2px;
  padding: 2px 0;
  display: flex;
  flex-direction: column;
}
.side-empty {
  margin: 0;
  padding: 20px 0;
  text-align: center;
  color: var(--text-3);
  font-size: 12px;
}
</style>
