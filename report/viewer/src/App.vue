<script setup>
// 布局装配：顶部导航 + 侧栏（桌面静态 / 平板抽屉 / 手机 Tab 切换）+ 主区（播放器 + 详情面板）；
// 详情面板双视图：默认总览（OverviewPanel），选步后切步骤详情（ThoughtPanel，内联全部信息）。
// 持有 currentExecutionIndex / currentTaskId（契约 §4）。视觉参考 Midscene 报告。
import { computed, inject, nextTick, ref } from 'vue'
import { parseReportDocument } from './composables/useDump.js'
import { computePassRate } from './utils/pass-rate.js'
import { resolveStageProfile, stageStyleVars } from './utils/device-stage.js'
import { formatDuration } from './utils/donut-data.js'
import Sidebar from './components/Sidebar.vue'
import Player from './components/Player.vue'
import ThoughtPanel from './components/ThoughtPanel.vue'
import YamlStepDetail from './components/YamlStepDetail.vue'
import OverviewPanel from './components/OverviewPanel.vue'
import { buildYamlSteps, hasYamlView } from './utils/yaml-steps.js'

// P1-2：数据由 main.js 解析一次并 provide('reportData')；这里 inject 复用，避免二次全量解析
// （inject 缺失时才回退自行解析，保证组件在独立挂载场景仍可用）
const data = inject('reportData', null) || parseReportDocument()
const meta = data.meta || {}
const executions = Array.isArray(data.executions) ? data.executions : []
const screenshots = data.screenshots || {}
// 回滚标记（§19.2）：rollbacks[].stepIndex → 发生回滚的步骤在侧边栏打黄标
const rolledBackIds = new Set(
  (Array.isArray(data.rollbacks) ? data.rollbacks : [])
    .map((r) => (r && r.stepIndex != null ? String(r.stepIndex) : null))
    .filter(Boolean)
)

const currentExecutionIndex = ref(0)
const currentTaskId = ref(null) // 当前工具步（回放帧联动 / 旧报告侧栏）
const currentYamlIndex = ref(null) // 当前 YAML 步索引（新报告侧栏/详情；null = 未选）
const playerRef = ref(null)

// 响应式状态：平板抽屉开关 / 手机 Tab（replay=播放器+详情，steps=步骤时间线）
const sidebarOpen = ref(false)
const viewTab = ref('replay')

const singleMode = computed(() => executions.length <= 1)
const currentExecution = computed(() => executions[currentExecutionIndex.value] || null)
const currentExecutionTasks = computed(() => {
  const exec = currentExecution.value
  return exec && Array.isArray(exec.tasks) ? exec.tasks : []
})
const currentTask = computed(
  () => currentExecutionTasks.value.find((t) => t && t.taskId === currentTaskId.value) || null
)

// YAML 步视图（新报告）：caseSnapshot.steps + caseStepIndex/caseStepResults
const yamlMode = computed(() => hasYamlView(currentExecution.value))
const yamlSteps = computed(() => (yamlMode.value ? buildYamlSteps(currentExecution.value) : []))
const currentYamlItem = computed(() => {
  if (!yamlMode.value || currentYamlIndex.value == null) return null
  return yamlSteps.value.find((item) => item.index === currentYamlIndex.value) || null
})

const modelBriefs = computed(() =>
  Array.isArray(meta.modelBriefs) ? meta.modelBriefs.filter((b) => b && typeof b === 'object') : []
)
const deviceSize = computed(() => (meta.device && isStr(meta.device.size) && meta.device.size) || '—')

// 设备舞台策略：根据设备类型/尺寸决定回放舱宽高比与布局参数（策略模式）
const stageProfile = computed(() => resolveStageProfile(meta.device, meta.deviceType))
const stageAspectStyle = computed(() => stageStyleVars(stageProfile.value))

// 通过率口径（§19.6 / 评审 M5）：断言通过率为主指标，步骤完成率为辅助指标。
// 纯函数 computePassRate 负责统计与文案，组件只负责展示。
const passRate = computed(() => computePassRate({ executions, assertions: data.assertions }))

// 全部步骤数（侧栏标题计数）：YAML 视图按 YAML 步计，旧报告按工具步计
const totalSteps = computed(() =>
  executions.reduce((n, exec) => {
    if (hasYamlView(exec)) return n + buildYamlSteps(exec).length
    return n + (exec && Array.isArray(exec.tasks) ? exec.tasks.length : 0)
  }, 0)
)

const engineLog = computed(() => (Array.isArray(data.engineLog) ? data.engineLog : []))

// 详情面板视图模式：YAML 步或工具步均未选 → 总览；否则步骤详情
const showOverview = computed(() => currentTaskId.value == null && currentYamlIndex.value == null)

const statusText = computed(() => {
  const s = meta.status || 'unknown'
  return { pass: '通过', fail: '失败', error: '错误', timeout: '超时', cancelled: '已取消' }[s] || s
})

// 主题：默认浅色；深色 HUD 为可选模式，选择持久化（index.html 的内联脚本在挂载前
// 应用 data-theme 防白闪）。切换即改 <html data-theme>，令牌层整体换肤。
const theme = ref(document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light')
function toggleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : 'dark'
  if (theme.value === 'dark') document.documentElement.setAttribute('data-theme', 'dark')
  else document.documentElement.removeAttribute('data-theme')
  try {
    localStorage.setItem('ask-report-theme', theme.value)
  } catch {
    /* 存储不可用：本次会话内切换仍有效 */
  }
}

function isStr(v) {
  return typeof v === 'string'
}

// 工具步 taskId → 所属 YAML 步索引（新报告；旧报告 task 无 caseStepIndex 返回 null）
function yamlIndexOfTask(taskId) {
  const t = currentExecutionTasks.value.find((x) => x && x.taskId === taskId)
  if (!t || t.caseStepIndex == null) return null
  const idx = Number(t.caseStepIndex)
  return Number.isInteger(idx) ? idx : null
}

// Player 逐帧回报当前 taskId（End 段不发）→ 侧边栏高亮 + 详情面板跟随
function onTaskChange(taskId) {
  if (taskId == null) return
  currentTaskId.value = taskId
  // 旧报告保持原有行为：播放逐帧不主动把总览切成步骤详情
  if (!yamlMode.value) return
  // task 无 caseStepIndex（循环外记账的兜底步）→ 详情退回该工具步的 ThoughtPanel
  currentYamlIndex.value = yamlIndexOfTask(taskId)
}

function seekAfterTick(taskId) {
  void nextTick(() => {
    const player = playerRef.value
    if (player) void Promise.resolve(player.seekToTask(taskId)).catch(() => {})
  })
}

// 侧边栏选步 → 切 execution（如需）→ 等 Player 重建完成 → seekToTask
// 窄屏下选步后收起抽屉 / 切回回放 Tab
function onSelectTask(executionIndex, taskId) {
  currentExecutionIndex.value = executionIndex
  currentTaskId.value = taskId
  if (yamlMode.value) {
    const idx = yamlIndexOfTask(taskId)
    if (idx != null) currentYamlIndex.value = idx
  }
  sidebarOpen.value = false
  viewTab.value = 'replay'
  seekAfterTick(taskId)
}

// 侧边栏选 YAML 步：切 execution → 选中该 YAML 步 → seek 到其第一个工具步首帧
// （未执行的 YAML 步没有工具步：只展示详情，不 seek）
function onSelectYaml(executionIndex, yamlIndex) {
  currentExecutionIndex.value = executionIndex
  currentYamlIndex.value = yamlIndex
  const item = yamlSteps.value.find((x) => x.index === yamlIndex) || null
  const firstTask = item && item.tasks && item.tasks.length ? item.tasks[0] : null
  currentTaskId.value = firstTask ? firstTask.taskId : null
  sidebarOpen.value = false
  viewTab.value = 'replay'
  if (firstTask) seekAfterTick(firstTask.taskId)
}

// 返回总览：暂停播放器 + 清空选中步骤（P1-9：防止 task-change 立即重设 taskId）
function backToOverview() {
  if (playerRef.value) playerRef.value.pause()
  currentTaskId.value = null
  currentYamlIndex.value = null
}
</script>

<template>
  <div class="app">
    <header class="top-nav">
      <div class="nav-main">
        <button
          class="nav-burger"
          type="button"
          aria-label="打开步骤栏"
          @click="sidebarOpen = !sidebarOpen"
        >
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path
              d="M2 3.5h12M2 8h12M2 12.5h12"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
            />
          </svg>
        </button>
        <div class="nav-id">
          <div class="nav-title-row">
            <h1 class="nav-name">{{ meta.groupName || '未命名报告' }}</h1>
            <span class="status-badge" :class="'status-' + (meta.status || 'unknown')">
              <i class="badge-dot"></i>{{ statusText }}
            </span>
          </div>
          <span class="nav-sub">{{ meta.deviceType || 'android' }} · {{ deviceSize }}<template v-if="modelBriefs.length"> · {{ modelBriefs[0].name }}</template></span>
        </div>
        <div class="nav-actions">
          <div class="nav-stats">
            <span class="nav-stat">
              <span class="nav-stat-value pass-rate">{{ passRate.assertionText }}</span>
              <span class="nav-stat-label">断言</span>
            </span>
            <span class="nav-divider"></span>
            <span class="nav-stat">
              <span class="nav-stat-value mono">{{ formatDuration(meta.durationMs) }}</span>
              <span class="nav-stat-label">耗时</span>
            </span>
          </div>
          <button
            class="theme-toggle"
            type="button"
            :title="theme === 'dark' ? '切换到浅色主题' : '切换到深色 HUD 主题'"
            :aria-label="theme === 'dark' ? '切换到浅色主题' : '切换到深色 HUD 主题'"
            @click="toggleTheme"
          >
            <svg v-if="theme === 'dark'" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <circle cx="8" cy="8" r="3.2" fill="currentColor" />
              <path
                d="M8 1.2v1.8M8 13v1.8M1.2 8H3M13 8h1.8M3.2 3.2l1.3 1.3M11.5 11.5l1.3 1.3M12.8 3.2l-1.3 1.3M4.5 11.5l-1.3 1.3"
                stroke="currentColor"
                stroke-width="1.4"
                stroke-linecap="round"
              />
            </svg>
            <svg v-else viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="M13.4 9.6A5.6 5.6 0 0 1 6.4 2.6a5.6 5.6 0 1 0 7 7Z" fill="currentColor" />
            </svg>
          </button>
        </div>
        <div class="nav-tabs" role="tablist">
          <button
            type="button"
            class="nav-tab"
            :class="{ on: viewTab === 'replay' }"
            @click="viewTab = 'replay'"
          >
            回放
          </button>
          <button
            type="button"
            class="nav-tab"
            :class="{ on: viewTab === 'steps' }"
            @click="viewTab = 'steps'"
          >
            步骤
          </button>
        </div>
      </div>
    </header>

    <div class="app-body" :class="viewTab === 'steps' ? 'at-steps' : 'at-replay'">
      <button
        v-if="sidebarOpen"
        class="drawer-backdrop"
        type="button"
        aria-label="关闭步骤栏"
        @click="sidebarOpen = false"
      ></button>
      <aside class="side-pane" :class="{ open: sidebarOpen }">
        <div class="side-pane-head">
          <span class="side-pane-title">执行步骤</span>
          <span class="side-pane-count">{{ totalSteps }}</span>
          <button
            class="side-pane-close"
            type="button"
            aria-label="关闭"
            @click="sidebarOpen = false"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
              />
            </svg>
          </button>
        </div>
        <div class="side-pane-body">
          <Sidebar
            :executions="executions"
            :current-execution-index="currentExecutionIndex"
            :current-task-id="currentTaskId"
            :current-yaml-index="currentYamlIndex"
            :single-mode="singleMode"
            :rolled-back-ids="rolledBackIds"
            @select-task="onSelectTask"
            @select-yaml="onSelectYaml"
          />
        </div>
      </aside>

      <main class="main-area">
        <section class="player-card" :style="stageAspectStyle">
          <Player
            ref="playerRef"
            :execution="currentExecution"
            :screenshots="screenshots"
            @task-change="onTaskChange"
          />
        </section>
        <div class="detail-panel-wrap">
          <!-- 总览视图（默认） -->
          <section v-if="showOverview" class="detail-card card-overview">
            <OverviewPanel
              :meta="meta"
              :executions="executions"
              :assertions="data.assertions || []"
              @select-task="onSelectTask"
            />
          </section>
          <!-- 步骤详情视图 -->
          <section v-else class="detail-card card-step">
            <div class="step-detail-nav">
              <button class="back-overview-btn" type="button" @click="backToOverview">← 总览</button>
            </div>
            <YamlStepDetail
              v-if="yamlMode && currentYamlItem"
              :item="currentYamlItem"
              :tasks="currentExecutionTasks"
              :assertions="data.assertions || []"
              :engine-log="engineLog"
              :screenshots="screenshots"
              :current-task-id="currentTaskId"
              @select-task="onSelectTask(currentExecutionIndex, $event)"
            />
            <ThoughtPanel
              v-else
              :task="currentTask"
              :tasks="currentExecutionTasks"
              :assertions="data.assertions || []"
              :engine-log="engineLog"
              :screenshots="screenshots"
            />
          </section>
        </div>
      </main>
    </div>
  </div>
</template>

<style scoped>
.app {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-page);
  color: var(--text-1);
}

/* ---------- 顶部导航 ---------- */
.top-nav {
  flex: none;
  position: sticky;
  top: 0;
  z-index: 40;
  background: var(--nav-bg);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
  padding: 0 16px;
}
/* 深色 HUD：顶栏底部一条青色渐变光线（浅色为 none） */
.top-nav::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 1px;
  background: var(--nav-line);
  pointer-events: none;
}
.nav-main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 14px;
  min-height: var(--nav-h);
  padding: 8px 0;
}
.nav-burger {
  flex: none;
  display: none;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-ctl);
  background: var(--bg-card);
  color: var(--text-2);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.nav-burger:hover {
  background: var(--bg-hover);
  color: var(--text-1);
}
/* 标识区：主标题 + 状态徽章一行，版本/设备一行（层级：名称 > 徽章 > 元信息） */
.nav-id {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.nav-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.nav-name {
  margin: 0;
  min-width: 0;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.3;
  color: var(--text-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nav-sub {
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  letter-spacing: 0.01em;
}
.status-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 22px;
  padding: 0 10px;
  border-radius: var(--radius-chip);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  background: var(--neutral-weak);
  color: var(--neutral);
  border: 1px solid var(--border);
}
.badge-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  box-shadow: var(--dot-glow);
  animation: badge-pulse 2s ease-in-out infinite;
}
@keyframes badge-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}
.status-badge.status-pass {
  background: var(--pass-weak);
  color: var(--pass);
  border-color: transparent;
}
.status-badge.status-fail,
.status-badge.status-error {
  background: var(--fail-weak);
  color: var(--fail);
  border-color: transparent;
}
.status-badge.status-timeout {
  background: var(--warn-weak);
  color: var(--warn);
  border-color: transparent;
}

/* 右侧动作区：精简指标 + 主题开关 */
.nav-actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
}
.nav-stats {
  display: flex;
  align-items: center;
  gap: 14px;
  padding-right: 12px;
  border-right: 1px solid var(--divider);
}
.nav-stat {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0;
  white-space: nowrap;
}
.nav-stat-label {
  color: var(--text-4);
  font-size: 9px;
  letter-spacing: 0.06em;
}
.nav-stat-value {
  color: var(--text-1);
  font-weight: 700;
  font-size: 14px;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  line-height: 1.3;
}
.nav-stat-value.pass-rate {
  color: var(--pass);
}
.nav-divider {
  width: 1px;
  height: 24px;
  background: var(--divider);
}

.theme-toggle {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-ctl);
  background: var(--bg-card);
  color: var(--text-2);
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}
.theme-toggle:hover {
  color: var(--accent);
  border-color: var(--accent-border);
  box-shadow: var(--glow-accent);
}

/* 手机 Tab（≤767 显示） */
.nav-tabs {
  flex: none;
  display: none;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: var(--radius-chip);
  background: var(--bg-track);
}
.nav-tab {
  border: none;
  padding: 4px 14px;
  border-radius: var(--radius-chip);
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.nav-tab.on {
  background: var(--bg-card);
  color: var(--text-1);
  box-shadow: var(--shadow-card);
}

/* ---------- 主体 ---------- */
.app-body {
  flex: 1;
  /* min-height:0 是视口内滚动的关键：flex 项默认 min-height:auto 会被内容最小高度
     （侧栏+详情卡 ≈1980px）撑破 .app 的 height:100vh，导致 detail-grid 的百分比
     限高算在 1957px 上而失效（2026-11-05 布局修复）。 */
  min-height: 0;
  display: flex;
  align-items: stretch;
  min-width: 0;
  padding: 12px;
  gap: 12px;
}

/* 侧栏：与主卡同级的白色圆角面板（桌面静态 / 平板抽屉 / 手机 Tab 内容） */
.side-pane {
  flex: none;
  width: var(--sidebar-w);
  min-width: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  box-shadow: var(--shadow-card);
  overflow: hidden;
}
.side-pane-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--divider);
}
.side-pane-title {
  font-size: 12px;
  font-weight: 650;
  letter-spacing: 0.02em;
  color: var(--text-2);
}
.side-pane-count {
  padding: 0 8px;
  border-radius: var(--radius-chip);
  background: var(--neutral-weak);
  color: var(--text-2);
  font-size: 11px;
  font-family: var(--font-mono);
  line-height: 18px;
}
.side-pane-close {
  display: none;
  margin-left: auto;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--radius-ctl);
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
}
.side-pane-close:hover {
  background: var(--bg-hover);
  color: var(--text-1);
}
.side-pane-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px;
}

/* 主区：白色圆角大卡 */
.main-area {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  box-shadow: var(--shadow-card);
  overflow: hidden;
}
.player-card {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
/* 详情面板容器：总览 / 步骤详情双视图共用 */
.detail-panel-wrap {
  flex: none;
  display: flex;
  flex-direction: column;
  padding: 12px;
  border-top: 1px solid var(--divider);
  background: var(--bg-subtle);
}
.detail-card {
  min-width: 0;
  display: flex;
  flex-direction: column;
  padding: 12px 14px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  box-shadow: var(--shadow-card);
  transition: border-color 0.2s ease;
}
.detail-card:hover {
  border-color: var(--card-hover-border);
}
.detail-card > * {
  min-width: 0;
}
/* 步骤详情顶部返回按钮 */
.step-detail-nav {
  flex: none;
  margin-bottom: 8px;
}
.back-overview-btn {
  border: none;
  background: none;
  padding: 4px 8px;
  border-radius: var(--radius-ctl);
  color: var(--accent);
  font-size: 12px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  transition: background 0.15s ease;
}
.back-overview-btn:hover {
  background: var(--accent-weak);
}

/* 平板（768–1279）：侧栏折叠为抽屉 */
@media (min-width: 768px) and (max-width: 1279px) {
  .nav-burger {
    display: inline-flex;
  }
  .side-pane {
    position: fixed;
    top: 0;
    left: 0;
    bottom: 0;
    z-index: 60;
    width: min(320px, 86vw);
    border-radius: 0;
    border-top: none;
    border-bottom: none;
    border-left: none;
    transform: translateX(-102%);
    transition: transform 0.22s ease;
    box-shadow: none;
  }
  .side-pane.open {
    transform: none;
    box-shadow: var(--shadow-pop);
  }
  .side-pane-close {
    display: inline-flex;
  }
}
.drawer-backdrop {
  display: none;
}

/* 桌面（≥1280）：视口内滚动；左为按截图比例定宽的回放柱，右为详情面板 */
@media (min-width: 1280px) {
  .app {
    height: 100vh;
    overflow: hidden;
  }
  .top-nav {
    position: static;
    background: var(--bg-page);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  .app-body {
    align-items: stretch;
  }
  /* 主区横向两栏：回放柱 + 详情面板（吃满剩余宽度） */
  .main-area {
    flex-direction: row;
    gap: 10px;
    background: transparent;
    border: none;
    box-shadow: none;
    overflow: hidden;
  }
  /* 回放柱：宽度由设备舞台策略决定（--stage-aspect / --stage-max-vw / --stage-min-px） */
  .player-card {
    flex: none;
    width: clamp(var(--stage-min-px, 260px), calc((100vh - var(--nav-h) - 56px) * var(--stage-aspect, 0.46)), var(--stage-max-vw, 38vw));
    min-width: 0;
    display: flex;
    flex-direction: column;
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    box-shadow: var(--shadow-card);
    overflow: hidden;
  }
  /* 详情面板：占满右侧，内部滚动 */
  .detail-panel-wrap {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    padding: 0;
    border: none;
    background: transparent;
  }
  .detail-card {
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
}

/* 大屏（≥1920，如外接 2K/4K 显示器）：放宽播放器上限，详情区更充裕 */
@media (min-width: 1920px) {
  .app-body {
    padding: 14px;
    gap: 14px;
  }
}

/* 超宽屏（≥2560，如 5K 显示器逻辑分辨率 2560）：三栏比例更均衡 */
@media (min-width: 2560px) {
  .app-body {
    padding: 16px;
    gap: 16px;
  }
  .detail-card {
    padding: 16px 20px;
  }
}

/* 手机（≤767）：单列 + Tab 切换 */
@media (max-width: 767px) {
  .app {
    min-height: 100dvh;
  }
  .top-nav {
    padding: 0 12px;
  }
  .nav-main {
    gap: 6px 10px;
    padding: 8px 0;
  }
  .nav-id {
    order: 1;
    flex: 1 1 auto;
  }
  .nav-actions {
    display: contents;
  }
  .theme-toggle {
    order: 2;
  }
  .nav-tabs {
    order: 3;
    display: inline-flex;
  }
  .nav-stats {
    order: 4;
    flex: 1 1 100%;
    gap: 16px;
    padding: 2px 0 4px;
    border-right: none;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .nav-stats::-webkit-scrollbar {
    display: none;
  }
  .nav-stat {
    flex-direction: row;
    align-items: baseline;
    gap: 6px;
  }
  .nav-sub {
    display: none;
  }
  .app-body {
    padding: 10px;
    gap: 0;
  }
  .side-pane,
  .side-pane.open {
    position: static;
    width: 100%;
    transform: none;
    box-shadow: none;
    border: none;
    border-radius: 0;
    background: transparent;
  }
  .side-pane-head {
    padding: 2px 4px 8px;
    border-bottom: none;
  }
  .side-pane-body {
    padding: 0;
  }
  .side-pane-close {
    display: none;
  }
  .app-body.at-replay .side-pane {
    display: none;
  }
  .app-body.at-steps .main-area {
    display: none;
  }
  .detail-panel-wrap {
    padding: 10px;
  }
}
</style>
