<script setup>
// 侧栏 YAML 步主行（报告契约 §2.1/§2.2）：状态图标 + DSL 命令名 + 主文本 + 参数小字 + 耗时；
// 多工具步的 YAML 步（ai / aiQuery / 降级链 / tap_each_row）可展开缩进子步列表。
import { computed } from 'vue'
import { typeLabel } from '../utils/buildReplayScripts.js'
import { yamlStepStatusMeta } from '../utils/yaml-steps.js'

const props = defineProps({
  item: { type: Object, required: true },
  active: { type: Boolean, default: false },
  currentTaskId: { type: [String, Number], default: null },
  expanded: { type: Boolean, default: false },
  rolledBack: { type: Boolean, default: false },
})
const emit = defineEmits(['select', 'toggle', 'select-task'])

const statusMeta = computed(() => yamlStepStatusMeta(props.item.status))
const failed = computed(() => statusMeta.value.tone === 'fail')
const pending = computed(() => props.item.status === 'unexecuted' || props.item.status === 'cancelled')
const hasChildren = computed(() => Array.isArray(props.item.tasks) && props.item.tasks.length > 1)

const STATUS_ICONS = {
  pass: 'M3.6 8.4l2.9 2.9 5.9-6.4',
  fail: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  pend: 'M4 8h8',
}
const statusIconPath = computed(() => {
  if (failed.value) return STATUS_ICONS.fail
  if (pending.value) return STATUS_ICONS.pend
  return STATUS_ICONS.pass
})

const durationText = computed(() => {
  const d = Number(props.item.durationMs)
  return Number.isFinite(d) && d > 0 ? `${d}ms` : ''
})

const paramsText = computed(() =>
  (Array.isArray(props.item.params) ? props.item.params : []).map((p) => p.label).join(' · ')
)

function onSelect() {
  emit('select', props.item.index)
}
function onToggle() {
  emit('toggle', props.item.index)
}
function onSubSelect(task) {
  if (task) emit('select-task', task.taskId)
}
function subTarget(task) {
  const p = task && task.param
  if (!p || typeof p !== 'object') return ''
  if (typeof p.target === 'string' && p.target) return p.target
  if (typeof p.text === 'string' && p.text) return p.text
  const vals = Object.values(p).filter((v) => typeof v === 'string' && v)
  return vals.length ? String(vals[0]).slice(0, 24) : ''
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
</script>

<template>
  <div class="yaml-item-wrap">
    <div
      class="step-item yaml-step-item"
      :class="{ active, failed, pending, rolled: rolledBack }"
      role="button"
      tabindex="0"
      @click="onSelect"
      @keydown.enter="onSelect"
      @keydown.space.prevent="onSelect"
    >
      <span class="step-icon" :class="'si-' + statusMeta.tone" :title="statusMeta.label + (rolledBack ? ' · 发生回滚' : '')">
        <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
          <path
            :d="statusIconPath"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <i v-if="rolledBack" class="step-rollback-dot"></i>
      </span>
      <div class="yaml-main">
        <div class="yaml-line">
          <span class="yaml-idx mono">{{ item.index + 1 }}</span>
          <span class="yaml-command mono">{{ item.command }}</span>
          <span v-if="item.kind === 'assert'" class="yaml-kind-badge">断言</span>
          <span class="yaml-text" :title="item.text">{{ item.text || '—' }}</span>
        </div>
        <div v-if="paramsText" class="yaml-params mono" :title="paramsText">{{ paramsText }}</div>
      </div>
      <span class="step-duration mono">{{ durationText }}</span>
      <button
        v-if="hasChildren"
        class="yaml-caret"
        :class="{ open: expanded }"
        type="button"
        :aria-label="expanded ? '收起子步骤' : '展开子步骤'"
        @click.stop="onToggle"
      >
        <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
          <path d="M4 2.5L8.5 6 4 9.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
    </div>
    <div v-if="hasChildren && expanded" class="yaml-children">
      <div
        v-for="t in item.tasks"
        :key="t.taskId"
        class="yaml-child"
        :class="{ active: t.taskId === currentTaskId, bad: subTone(t) === 'fail', pend: subTone(t) === 'pend' }"
        role="button"
        tabindex="0"
        @click.stop="onSubSelect(t)"
        @keydown.enter.stop="onSubSelect(t)"
      >
        <span class="child-dot" :class="'tone-' + subTone(t)"></span>
        <span class="child-type">{{ typeLabel(t.type) }}</span>
        <span class="child-target" :title="subTarget(t)">{{ subTarget(t) || '—' }}</span>
        <span class="child-dur mono">{{ subDuration(t) }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.yaml-item-wrap {
  margin-bottom: 1px;
}
.step-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 9px;
  color: var(--text-2);
  cursor: pointer;
  user-select: none;
  transition: background 0.15s ease, color 0.15s ease;
}
.step-item::before {
  content: '';
  position: absolute;
  left: 0;
  top: 7px;
  bottom: 7px;
  width: 2.5px;
  border-radius: 2px;
  background: var(--accent);
  opacity: 0;
  transition: opacity 0.15s ease;
}
.step-item.active::before {
  opacity: 1;
}
.step-item:hover {
  background: var(--bg-hover);
}
.step-item.active {
  background: var(--bg-active);
  color: var(--text-1);
}
.step-icon {
  position: relative;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 7px;
}
.step-icon.si-pass {
  background: var(--pass-weak);
  color: var(--pass);
}
.step-icon.si-fail {
  background: var(--fail-weak);
  color: var(--fail);
}
.step-icon.si-pend {
  background: var(--neutral-weak);
  color: var(--text-4);
}
.step-item.active .step-icon {
  box-shadow: 0 0 0 1.5px var(--accent-border);
}
.step-item.pending {
  opacity: 0.45;
}
.step-rollback-dot {
  position: absolute;
  top: -3px;
  right: -3px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--warn);
  border: 1.5px solid var(--bg-card);
}
.yaml-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.yaml-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.yaml-idx {
  flex: none;
  font-size: 10px;
  color: var(--text-4);
  min-width: 14px;
  text-align: right;
}
.yaml-command {
  flex: none;
  font-size: 11px;
  font-weight: 650;
  color: var(--text-3);
  letter-spacing: 0.01em;
}
.step-item.active .yaml-command {
  color: var(--accent);
}
.step-item.failed .yaml-command {
  color: var(--fail);
}
.yaml-kind-badge {
  flex: none;
  padding: 0 5px;
  border-radius: var(--radius-chip);
  background: var(--accent-weak);
  color: var(--accent);
  font-size: 9.5px;
  font-weight: 700;
  line-height: 16px;
}
.yaml-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  color: var(--text-1);
}
.step-item.active .yaml-text {
  font-weight: 550;
}
.yaml-params {
  padding-left: 20px;
  font-size: 10px;
  color: var(--text-4);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.step-duration {
  flex: none;
  color: var(--text-4);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.yaml-caret {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-4);
  cursor: pointer;
  transition: transform 0.15s ease, background 0.15s ease;
}
.yaml-caret:hover {
  background: var(--bg-hover);
  color: var(--text-2);
}
.yaml-caret.open {
  transform: rotate(90deg);
}
.yaml-children {
  margin: 1px 0 4px 28px;
  padding-left: 8px;
  border-left: 1px dashed var(--border-strong);
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.yaml-child {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 6px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 11px;
  color: var(--text-2);
  user-select: none;
}
.yaml-child:hover {
  background: var(--bg-hover);
}
.yaml-child.active {
  background: var(--accent-weak);
  color: var(--text-1);
}
.yaml-child.pend {
  opacity: 0.45;
}
.child-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-4);
}
.child-dot.tone-pass {
  background: var(--pass);
}
.child-dot.tone-fail {
  background: var(--fail);
}
.child-type {
  flex: none;
  color: var(--text-3);
  font-size: 10.5px;
}
.yaml-child.active .child-type {
  color: var(--accent);
}
.child-target {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.child-dur {
  flex: none;
  font-size: 10px;
  color: var(--text-4);
}
</style>
