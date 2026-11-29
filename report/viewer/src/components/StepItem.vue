<script setup>
// 时间线单步：状态图标（✓成功 / ✗失败 / —未执行）+ 类型标签 + 主文本 + 右对齐耗时；
// active 左侧强调条，failed 红底，cancelled/error 灰化（未执行），rolled 图标角上琥珀点。
import { computed } from 'vue'
import { typeLabel } from '../utils/buildReplayScripts.js'

const props = defineProps({
  task: { type: Object, default: null },
  active: { type: Boolean, default: false },
  rolledBack: { type: Boolean, default: false },
})
const emit = defineEmits(['select'])

const failed = computed(() => !!props.task && props.task.status === 'failed')
// cancelled / error → 未执行态（fail-fast 后跳过的步骤）
// P2-10：error 是执行异常（已执行但出错），不应标"未执行"；cancelled 才是未执行/用户拒绝
const pending = computed(
  () => !!props.task && props.task.status === 'cancelled'
)
const errored = computed(() => !!props.task && props.task.status === 'error')
const passed = computed(() => !!props.task && props.task.status === 'finished')

const label = computed(() => typeLabel((props.task && props.task.type) || ''))

// 状态图标路径：勾 / 叉 / 横线（未执行）
const STATUS_ICONS = {
  pass: 'M3.6 8.4l2.9 2.9 5.9-6.4',
  fail: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  pend: 'M4 8h8',
}
const statusIconPath = computed(() => {
  if (failed.value || errored.value) return STATUS_ICONS.fail
  if (pending.value) return STATUS_ICONS.pend
  return STATUS_ICONS.pass
})
const statusTitle = computed(() => {
  if (failed.value) return '失败'
  if (errored.value) return '异常'
  if (pending.value) return '未执行'
  return '成功'
})

const target = computed(() => {
  const p = props.task && props.task.param
  if (!p || typeof p !== 'object') return ''
  if (typeof p.target === 'string' && p.target) return p.target
  if (typeof p.text === 'string' && p.text) return p.text
  const vals = Object.values(p).filter((v) => typeof v === 'string' && v)
  return vals.length ? String(vals[0]).slice(0, 24) : ''
})

const durationText = computed(() => {
  const d = props.task && props.task.timing && Number(props.task.timing.durationMs)
  return Number.isFinite(d) && d >= 0 ? `${d}ms` : ''
})

function onSelect() {
  if (props.task) emit('select', props.task.taskId)
}
</script>

<template>
  <div
    v-if="task"
    class="step-item"
    :class="{ active, failed, pending, rolled: rolledBack }"
    role="button"
    tabindex="0"
    @click="onSelect"
    @keydown.enter="onSelect"
    @keydown.space.prevent="onSelect"
  >
    <span class="step-icon" :class="failed ? 'si-fail' : pending ? 'si-pend' : 'si-pass'" :title="statusTitle + (rolledBack ? ' · 发生回滚' : '')">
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
    <span class="step-type">{{ label }}</span>
    <span class="step-target" :title="target">{{ target || '—' }}</span>
    <span class="step-duration mono">{{ durationText || (pending ? '—' : '') }}</span>
  </div>
</template>

<style scoped>
.step-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 6px 9px;
  margin-bottom: 1px;
  border-radius: 9px;
  color: var(--text-2);
  cursor: pointer;
  user-select: none;
  transition: background 0.15s ease, color 0.15s ease;
}
/* active 左侧强调条（现代列表的选中指示） */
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
/* 图标：圆角方块容器，按状态着色（✓绿 / ✗红 / —灰） */
.step-icon {
  position: relative;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 7px;
  transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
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
/* 未执行态整行灰化 */
.step-item.pending {
  opacity: 0.45;
}
.step-item.pending .step-target {
  color: var(--text-3);
}
/* 回滚标记：图标右上角琥珀点（徽章式，替代整圈黄环） */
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
/* 类型标签：无底色小字（去掉胶囊底的盒子噪感） */
.step-type {
  flex: none;
  font-size: 11px;
  color: var(--text-3);
  letter-spacing: 0.02em;
  white-space: nowrap;
}
.step-item.failed .step-type {
  color: var(--fail);
  font-weight: 600;
}
.step-item.active .step-type {
  color: var(--accent);
  font-weight: 600;
}
.step-target {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  color: var(--text-1);
}
.step-item.active .step-target {
  font-weight: 550;
}
.step-duration {
  flex: none;
  color: var(--text-4);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.step-item.active .step-duration {
  color: var(--text-3);
}
</style>
