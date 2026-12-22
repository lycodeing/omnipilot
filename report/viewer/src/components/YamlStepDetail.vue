<script setup>
// YAML 步详情（报告契约 §2.1/§2.2）：按语法分类展示（报告交互 Q11）——
// - simple（引擎直执行步且子步 ≤1）：直接内嵌该工具步 ThoughtPanel；
// - assert（aiAssert）：内嵌 ThoughtPanel（判定结果卡 + 判词 + 判定截图 + 原始数据）；
// - complex（ai / aiQuery / aiTapEach / autoFlow / 多子步降级链）：YAML 步头 + AI 回答 +
//   子步列表（点击子步展开其工具步 ThoughtPanel）+ 引擎日志 + 错误 + 原始数据。
import { computed, ref, watch } from 'vue'
import ThoughtPanel from './ThoughtPanel.vue'
import { typeLabel } from '../utils/buildReplayScripts.js'
import { yamlStepStatusMeta, engineLogForYamlStep, datasetColumns, cellText } from '../utils/yaml-steps.js'

const props = defineProps({
  item: { type: Object, required: true },
  tasks: { type: Array, default: () => [] },
  assertions: { type: Array, default: () => [] },
  engineLog: { type: Array, default: () => [] },
  screenshots: { type: Object, default: () => ({}) },
  currentTaskId: { type: [String, Number], default: null },
})
const emit = defineEmits(['select-task'])

const statusMeta = computed(() => yamlStepStatusMeta(props.item.status))
const failed = computed(() => statusMeta.value.tone === 'fail')
const pending = computed(() => props.item.status === 'unexecuted' || props.item.status === 'cancelled')
const childTasks = computed(() => (Array.isArray(props.item.tasks) ? props.item.tasks : []))
const singleTask = computed(() => (childTasks.value.length ? childTasks.value[0] : null))
const isEmbedded = computed(() => props.item.kind === 'simple' || props.item.kind === 'assert')
const stepEngineLog = computed(() => engineLogForYamlStep(props.engineLog, props.item.index))

const errorText = computed(() => {
  if (typeof props.item.error === 'string' && props.item.error) return props.item.error
  return ''
})
const answerText = computed(() => {
  if (typeof props.item.answer !== 'string' || !props.item.answer) return ''
  return props.item.answer
})
const durationText = computed(() => {
  const d = Number(props.item.durationMs)
  if (!Number.isFinite(d) || d <= 0) return '—'
  return d >= 1000 ? `${(d / 1000).toFixed(1)}s` : `${d}ms`
})
const modelMs = computed(() => {
  const m = Number(singleTask.value && singleTask.value.timing && singleTask.value.timing.modelMs)
  return Number.isFinite(m) && m > 0 ? m : 0
})
const locateDumpMs = computed(() => {
  const locate = singleTask.value && singleTask.value.locate
  const d = Number(locate && locate.dumpMs)
  return Number.isFinite(d) && d >= 0 && locate ? d : null
})

// ---- complex：子步展开状态（默认跟随播放器当前子步；用户点击后以用户选择为准） ----
const userSelectedTaskId = ref(null)
watch(() => props.item.index, () => {
  userSelectedTaskId.value = null
})
const openTaskId = computed(() => {
  if (userSelectedTaskId.value != null) return userSelectedTaskId.value
  if (props.currentTaskId != null && childTasks.value.some((t) => t.taskId === props.currentTaskId)) {
    return props.currentTaskId
  }
  return null
})
function toggleChild(taskId) {
  const next = openTaskId.value === taskId ? null : taskId
  userSelectedTaskId.value = next
  // 点开子步同时通知父级选中该工具步（播放器 seek 到其首帧 + 高亮联动）
  if (next != null) emit('select-task', taskId)
}

function subTarget(task) {
  const p = task && task.param
  if (!p || typeof p !== 'object') return ''
  if (typeof p.target === 'string' && p.target) return p.target
  if (typeof p.text === 'string' && p.text) return p.text
  const vals = Object.values(p).filter((v) => typeof v === 'string' && v)
  return vals.length ? String(vals[0]).slice(0, 32) : ''
}
function subDuration(task) {
  const d = task && task.timing && Number(task.timing.durationMs)
  return Number.isFinite(d) && d >= 0 ? `${d}ms` : ''
}
function subTone(task) {
  if (!task) return 'pend'
  if (task.status === 'failed' || task.status === 'error') return 'fail'
  if (task.status === 'cancelled') return 'pend'
  return 'pass'
}
const rawStep = computed(() => JSON.stringify(props.item.step ?? {}, null, 2))
const rawResult = computed(() => (props.item.result ? JSON.stringify(props.item.result, null, 2) : ''))

// ---- 提取结果（datasets）：aiQuery / data_extract / data_store 写入数据集的行 ----
const datasets = computed(() => (Array.isArray(props.item.datasets) ? props.item.datasets : []))
function dsColumns(ds) {
  return datasetColumns(ds && ds.rows)
}
function dsRowCountText(ds) {
  const count = Number(ds && ds.count) || 0
  const total = Number(ds && ds.total) || 0
  const trunc = count > (Array.isArray(ds && ds.rows) ? ds.rows.length : 0)
  return trunc ? `${count} 行（前 ${ds.rows.length} 行）` : `${count} 行`
}
const rawDatasets = computed(() => (datasets.value.length ? JSON.stringify(datasets.value, null, 2) : ''))
</script>

<template>
  <div class="yaml-detail">
    <!-- YAML 步头：DSL 命令 + 序号 + 状态徽章 + 文本 + 参数 -->
    <div class="yd-header">
      <div class="yd-title-row">
        <span class="yd-command mono">{{ item.command }}</span>
        <span class="yd-idx mono">#{{ item.index + 1 }}</span>
        <span class="yd-badge" :class="statusMeta.tone">
          {{ statusMeta.tone === 'pass' ? '✓ ' : statusMeta.tone === 'fail' ? '✗ ' : '— ' }}{{ statusMeta.label }}
        </span>
      </div>
      <p v-if="item.text" class="yd-text">{{ item.text }}</p>
      <div v-if="item.params && item.params.length" class="yd-params">
        <span v-for="p in item.params" :key="p.key" class="yd-param mono">{{ p.label }}</span>
      </div>
    </div>

    <div class="yd-body">
      <!-- 简单引擎步 / 断言步：直接内嵌工具步详情 -->
      <template v-if="isEmbedded">
        <ThoughtPanel
          v-if="singleTask"
          :task="singleTask"
          :tasks="tasks"
          :assertions="assertions"
          :engine-log="engineLog"
          :screenshots="screenshots"
          :embedded="true"
        />
        <div v-else class="yd-empty">
          {{ pending ? '该步骤未执行（前序步骤失败或超时跳过）' : '该步骤没有执行记录' }}
        </div>
      </template>

      <!-- 复杂步：AI 回答 + 子步列表（可展开工具步详情） -->
      <template v-else>
        <div v-if="answerText" class="yd-section">
          <span class="yd-section-title">AI 回答</span>
          <p class="yd-answer">{{ answerText }}</p>
        </div>
        <div v-else-if="pending" class="yd-empty">该步骤未执行（前序步骤失败或超时跳过）</div>

        <!-- 提取结果：本步写入的数据集行数据（aiQuery 落库 / data_extract / data_store） -->
        <div v-if="datasets.length" class="yd-section">
          <span class="yd-section-title">提取结果</span>
          <div v-for="ds in datasets" :key="ds.name" class="yd-dataset">
            <div class="yd-dataset-head">
              <span class="yd-dataset-name mono">{{ ds.name }}</span>
              <span class="yd-dataset-count">{{ dsRowCountText(ds) }}</span>
              <span v-if="ds.total > ds.count" class="yd-dataset-total">数据集共 {{ ds.total }} 行</span>
            </div>
            <template v-if="dsColumns(ds).length">
              <div class="yd-table-wrap">
                <table class="yd-table">
                  <thead>
                    <tr>
                      <th class="yd-th-idx">#</th>
                      <th v-for="col in dsColumns(ds)" :key="col">{{ col }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(row, ri) in ds.rows" :key="ri">
                      <td class="yd-td-idx mono">{{ ri + 1 }}</td>
                      <td v-for="col in dsColumns(ds)" :key="col" :title="cellText(row && row[col], 200)">
                        {{ cellText(row && row[col]) }}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <details class="yd-ds-raw">
                <summary>JSON 原文</summary>
                <pre class="yd-raw-pre mono">{{ JSON.stringify(ds.rows, null, 2) }}</pre>
              </details>
            </template>
            <p v-else class="yd-empty">（无行数据）</p>
          </div>
        </div>

        <div v-if="failed && errorText" class="yd-error">
          <span class="yd-error-label">执行错误</span>
          <p class="yd-error-text mono">{{ errorText }}</p>
        </div>

        <div v-if="childTasks.length" class="yd-section">
          <span class="yd-section-title">子步骤 · {{ childTasks.length }} 个工具步</span>
          <div class="yd-children">
            <div v-for="t in childTasks" :key="t.taskId" class="yd-child-wrap">
              <div
                class="yd-child"
                :class="{ open: openTaskId === t.taskId, active: t.taskId === currentTaskId }"
                role="button"
                tabindex="0"
                @click="toggleChild(t.taskId)"
                @keydown.enter="toggleChild(t.taskId)"
              >
                <span class="yd-child-dot" :class="'tone-' + subTone(t)"></span>
                <span class="yd-child-type">{{ typeLabel(t.type) }}</span>
                <span class="yd-child-target" :title="subTarget(t)">{{ subTarget(t) || '—' }}</span>
                <span class="yd-child-dur mono">{{ subDuration(t) }}</span>
                <span class="yd-child-caret" :class="{ open: openTaskId === t.taskId }">▸</span>
              </div>
              <div v-if="openTaskId === t.taskId" class="yd-child-detail">
                <ThoughtPanel
                  :task="t"
                  :tasks="tasks"
                  :assertions="assertions"
                  :engine-log="engineLog"
                  :screenshots="screenshots"
                  :embedded="true"
                />
              </div>
            </div>
          </div>
        </div>

        <div v-if="stepEngineLog.length" class="yd-section">
          <span class="yd-section-title">引擎日志</span>
          <div class="yd-engine-log">
            <div v-for="(e, i) in stepEngineLog" :key="i" class="yd-engine-row" :class="{ bad: !e.ok }">
              <span class="yd-engine-flag">{{ e.ok ? '✓' : '✗' }}</span>
              <span class="yd-engine-type mono">{{ e.type || e.tool || '—' }}</span>
              <span v-if="e.error" class="yd-engine-error">{{ e.error }}</span>
            </div>
          </div>
        </div>

        <details class="yd-section yd-raw-details">
          <summary class="yd-section-title yd-raw-summary">原始数据</summary>
          <div class="yd-raw-blocks">
            <div class="yd-raw-block">
              <span class="yd-raw-label">yaml step（解析后的用例步骤）</span>
              <pre class="yd-raw-pre">{{ rawStep }}</pre>
            </div>
            <div v-if="rawResult" class="yd-raw-block">
              <span class="yd-raw-label">caseStepResult（YAML 步结果）</span>
              <pre class="yd-raw-pre">{{ rawResult }}</pre>
            </div>
            <div v-if="rawDatasets" class="yd-raw-block">
              <span class="yd-raw-label">datasets（提取结果原始行）</span>
              <pre class="yd-raw-pre">{{ rawDatasets }}</pre>
            </div>
          </div>
        </details>
      </template>
    </div>

    <!-- 底部元信息栏 -->
    <div class="yd-footer">
      <span class="yd-meta-item">耗时 <b class="mono">{{ durationText }}</b></span>
      <span v-if="isEmbedded && modelMs" class="yd-meta-item">模型往返 <b class="mono">{{ modelMs }}ms</b></span>
      <span v-if="isEmbedded && locateDumpMs != null" class="yd-meta-item">dump <b class="mono">{{ locateDumpMs }}ms</b></span>
      <span class="yd-meta-item">子步 <b class="mono">{{ childTasks.length }}</b></span>
      <span v-if="item.kind" class="yd-meta-item">类型 <b>{{ item.kind === 'assert' ? '断言' : item.kind === 'simple' ? '引擎' : 'Agent' }}</b></span>
    </div>
  </div>
</template>

<style scoped>
.yaml-detail {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  overflow: hidden;
}
.yd-header {
  flex: none;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--divider);
  margin-bottom: 10px;
}
.yd-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.yd-command {
  font-size: 14px;
  font-weight: 700;
  color: var(--text-1);
}
.yd-idx {
  padding: 0 7px;
  border-radius: var(--radius-chip);
  background: var(--accent-weak);
  color: var(--accent);
  font-size: 11px;
  line-height: 18px;
}
.yd-badge {
  margin-left: auto;
  font-size: 11px;
  font-weight: 700;
  padding: 2px 10px;
  border-radius: var(--radius-chip);
}
.yd-badge.pass { color: var(--pass); background: var(--pass-weak); }
.yd-badge.fail { color: var(--fail); background: var(--fail-weak); }
.yd-badge.pend { color: var(--text-4); background: var(--neutral-weak); }
.yd-text {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--text-2);
  line-height: 1.6;
  word-break: break-word;
}
.yd-params {
  margin-top: 6px;
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.yd-param {
  padding: 1px 7px;
  border-radius: 4px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  font-size: 10.5px;
  color: var(--text-3);
}
.yd-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.yd-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.yd-section-title {
  font-size: 11px;
  font-weight: 650;
  color: var(--text-3);
  letter-spacing: 0.03em;
}
.yd-answer {
  margin: 0;
  font-size: 13px;
  color: var(--text-1);
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
}
.yd-empty {
  padding: 14px 12px;
  border-radius: var(--radius-ctl);
  background: var(--bg-subtle);
  border: 1px dashed var(--border-strong);
  color: var(--text-3);
  font-size: 12px;
  text-align: center;
}
.yd-error {
  border-radius: var(--radius-ctl);
  padding: 12px 14px;
  background: var(--fail-weak);
}
.yd-error-label { font-size: 11px; font-weight: 700; color: var(--fail); display: block; margin-bottom: 4px; }
.yd-error-text { margin: 0; font-size: 12px; color: var(--fail); line-height: 1.6; word-break: break-word; }
/* 子步列表 */
.yd-children {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.yd-child {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  cursor: pointer;
  font-size: 12px;
  user-select: none;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.yd-child:hover {
  background: var(--bg-hover);
}
.yd-child.active {
  border-color: var(--accent-border);
  background: var(--accent-weak);
}
.yd-child.open {
  border-color: var(--accent-border);
}
.yd-child-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-4);
}
.yd-child-dot.tone-pass { background: var(--pass); }
.yd-child-dot.tone-fail { background: var(--fail); }
.yd-child-type {
  flex: none;
  font-size: 11px;
  color: var(--text-3);
}
.yd-child-target {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-1);
}
.yd-child-dur {
  flex: none;
  font-size: 10.5px;
  color: var(--text-4);
}
.yd-child-caret {
  flex: none;
  font-size: 10px;
  color: var(--text-4);
  transition: transform 0.15s ease;
}
.yd-child-caret.open {
  transform: rotate(90deg);
}
.yd-child-detail {
  margin: 4px 0 8px 6px;
  padding: 8px 10px;
  border-left: 2px solid var(--accent-border);
  border-radius: 0 var(--radius-ctl) var(--radius-ctl) 0;
  background: var(--bg-card);
}
.yd-engine-log { display: flex; flex-direction: column; gap: 2px; }
.yd-engine-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 5px;
  background: var(--bg-subtle);
  font-size: 11px;
}
.yd-engine-row.bad { background: var(--fail-weak); }
.yd-engine-flag { flex: none; font-weight: 700; color: var(--pass); }
.yd-engine-row.bad .yd-engine-flag { color: var(--fail); }
.yd-engine-type { flex: none; color: var(--text-2); }
.yd-engine-error { flex: 1; min-width: 0; color: var(--fail); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.yd-raw-details {
  border-top: 1px solid var(--divider);
  padding-top: 10px;
}
.yd-raw-summary {
  cursor: pointer;
  user-select: none;
  list-style: none;
  display: flex;
  align-items: center;
  gap: 6px;
}
.yd-raw-summary::-webkit-details-marker { display: none; }
.yd-raw-summary::before {
  content: '▸';
  font-size: 10px;
  color: var(--text-4);
  transition: transform 0.15s;
}
.yd-raw-details[open] > .yd-raw-summary::before {
  transform: rotate(90deg);
}
.yd-raw-blocks {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 8px;
}
.yd-raw-block { display: flex; flex-direction: column; gap: 4px; }
.yd-raw-label { font-size: 10.5px; font-weight: 600; color: var(--text-4); }
.yd-raw-pre {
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
.yd-footer {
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
.yd-meta-item b {
  color: var(--text-1);
  font-weight: 650;
}
/* 提取结果（数据集表格） */
.yd-dataset {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--radius-ctl);
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
}
.yd-dataset-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}
.yd-dataset-name {
  font-size: 12px;
  font-weight: 650;
  color: var(--text-1);
}
.yd-dataset-count {
  font-size: 11px;
  color: var(--text-3);
}
.yd-dataset-total {
  font-size: 10.5px;
  color: var(--text-4);
}
.yd-table-wrap {
  overflow-x: auto;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-card);
}
.yd-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
  line-height: 1.5;
}
.yd-table th {
  text-align: left;
  padding: 5px 8px;
  font-size: 10.5px;
  font-weight: 650;
  color: var(--text-3);
  background: var(--bg-subtle);
  border-bottom: 1px solid var(--divider);
  white-space: nowrap;
}
.yd-table td {
  padding: 5px 8px;
  color: var(--text-1);
  border-bottom: 1px solid var(--divider);
  vertical-align: top;
  word-break: break-word;
}
.yd-table tbody tr:last-child td {
  border-bottom: none;
}
.yd-table tbody tr:hover td {
  background: var(--bg-hover);
}
.yd-th-idx, .yd-td-idx {
  width: 26px;
  color: var(--text-4);
  text-align: right;
  font-size: 10px;
  white-space: nowrap;
}
.yd-ds-raw {
  margin-top: 2px;
}
.yd-ds-raw summary {
  cursor: pointer;
  font-size: 10.5px;
  color: var(--text-3);
  user-select: none;
}
.yd-ds-raw .yd-raw-pre {
  margin-top: 6px;
  max-height: 180px;
}
@media (min-width: 1920px) {
  .yd-answer { font-size: 14px; }
  .yd-table { font-size: 12.5px; }
}
</style>
