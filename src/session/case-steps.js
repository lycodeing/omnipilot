// 步骤类型集合与工具调用映射（从 case.js 抽出）。
//
// 抽出的理由：buildToolCall 是步骤语义到工具调用的唯一映射点，类型集合
// （ENGINE_TYPES / COORD_TYPES 等）与之同属一个单元。case.js 的解析器
// 经 import 消费这些集合；对外 API 由 case.js 重新导出保持不变。

import { coerce } from './case-params.js';

// 步骤命令集：
//   agent  : ai / aiAct                    自主决策
//   assert : aiAssert                      模型判定
//   query  : aiQuery                       数据/问答；带 name 时提示落库
//   wait   : aiWaitFor                     等画面稳定（+可选条件判定）
//   engine : aiTap / aiInput / aiLongPress / aiKeyboardPress / aiScroll / launch / terminate
//                                          引擎直执行（直接调对应工具，不经 agent 选工具）
//   special: net / sleep                   原样保留
export const AGENT_TYPES = new Set(['ai', 'aiAct']);
export const ASSERT_TYPES = new Set(['aiAssert']);
export const QUERY_TYPES = new Set(['aiQuery']);
export const WAIT_TYPES = new Set(['aiWaitFor']);
export const ENGINE_TYPES = new Set(['aiTap', 'aiInput', 'aiLongPress', 'aiKeyboardPress', 'aiScroll', 'aiTapEach', 'autoFlow', 'launch', 'terminate', 'uiDump']);
// 坐标步（tap 带 {x,y}）：**默认禁用**，需用例顶层 allowCoords: true 或 CLI --allow-coords。
// 依据 docs/DESIGN.md「禁止把坐标写进用例文件」——allowCoords 逃生口是**显式、可审计**的开关。
// 未开启时坐标步报解析错（静默降级成 ai 任务会把坐标当自然语言喂给模型，导致点击未命中且无告警）。
// 仅收 tap：swipe 需要两个点而 DSL 无既定双点语法，与其臆造不如让它落进
// "未知步骤命令"报错（写清可用形态），避免又一个"看起来能跑其实静默失效"的入口。
export const COORD_TYPES = new Set(['tap']);
export const SPECIAL_TYPES = new Set(['net', 'sleep']);

export const ALL_TYPES = new Set([
  ...AGENT_TYPES, ...ASSERT_TYPES, ...QUERY_TYPES, ...WAIT_TYPES,
  ...ENGINE_TYPES, ...COORD_TYPES, ...SPECIAL_TYPES,
]);

// 命令名归一化（仅 aiAct → ai）；未知命令返回原值，由装载器统一报错
export function normalizeType(raw) {
  const t = String(raw ?? '').trim();
  if (t === 'aiAct') return 'ai';
  return t;
}

// —— 引擎直执行步骤 → 工具调用（纯函数，可单测）：{ tool, params } | null ——
// 表驱动：每类型一个参数映射函数；compactParams 去掉 undefined 键。
// params 的键序即对象字面量书写序——recorder 记账与计划缓存存 params 原样，键序必须稳定。

// 去掉值为 undefined 的键（null/''/0/false 都保留——aiInput 的 value 空串是合法值）
function compactParams(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

// 数值参数：null/空串 → undefined（省略）；其余 Number() 化。
// 注意：非法字符串会得到 NaN 并被保留（如 aiLongPress durationMs），这是既有行为，
// 是否过滤 NaN 属功能决策，不在纯重构范围内（特征测试已锁定）。
const numParam = (v) => (v == null || v === '' ? undefined : Number(v));

// verify 布尔口径：只有显式假字面量（false/no/off）才 false，其余一律 true；缺省省略
const parseVerify = (v) => (v == null ? undefined : !/^(false|no|off)$/i.test(String(v)));

const buildInputParams = (step) => compactParams({
  target: step.text,
  value: step.value ?? '',
  // clear 必须转发：src/tools/action.js 的 input 工具支持 clear（先清空再输入）
  clear: step.clear != null ? coerce('clear', step.clear) : undefined,
});

const buildScrollParams = (step) => compactParams({
  direction: step.direction || step.text || 'down',
  distancePct: numParam(step.distancePct),
  until: step.until || undefined,
  // maxScrolls 是用例侧历史别名，工具参数名是 max（两个都接受，max 优先）
  max: numParam(step.max) ?? numParam(step.maxScrolls),
});

const buildTapEachParams = (step) => compactParams({
  rows: step.rows || undefined,
  tap: step.tap || undefined,
  stopWhen: step.stopWhen || undefined,
  maxRounds: step.maxRounds != null && Number.isFinite(Number(step.maxRounds))
    ? Math.max(1, Math.trunc(Number(step.maxRounds)))
    : undefined,
  verify: parseVerify(step.verify),
  verifyColor: step.verifyColor ? String(step.verifyColor) : undefined,
  profile: step.profile ? String(step.profile) : undefined,
});

// autoFlow → auto_flow（场景循环工具层，设计 §4.1/§7）：goal 取步文本，
// until/maxRounds/scenario 参数行透传（与 aiTapEach→tap_each_row 同模式）。
const buildAutoFlowParams = (step) => compactParams({
  goal: step.text,
  scenario: step.scenario ? String(step.scenario) : undefined,
  until: step.until || undefined,
  maxRounds: step.maxRounds != null && Number.isFinite(Number(step.maxRounds))
    ? Math.max(1, Math.trunc(Number(step.maxRounds)))
    : undefined,
});

const TOOL_CALL_BUILDERS = {
  aiTap: (step) => ({ tool: 'tap', params: { target: step.text } }),
  aiInput: (step) => ({ tool: 'input', params: buildInputParams(step) }),
  aiLongPress: (step) => ({ tool: 'long_press', params: compactParams({ target: step.text, durationMs: numParam(step.durationMs) }) }),
  aiKeyboardPress: (step) => ({ tool: 'key', params: { name: step.keyName || step.text } }),
  aiScroll: (step) => ({ tool: 'scroll', params: buildScrollParams(step) }),
  aiTapEach: (step) => ({ tool: 'tap_each_row', params: buildTapEachParams(step) }),
  autoFlow: (step) => ({ tool: 'auto_flow', params: buildAutoFlowParams(step) }),
  uiDump: (step) => ({ tool: 'ui_dump', params: compactParams({ path: step.path || undefined }) }),
  launch: (step) => ({ tool: 'launch', params: compactParams({ appId: step.appId || step.text, clean: step.clean != null ? coerce('clean', step.clean) : undefined }) }),
  terminate: (step) => ({ tool: 'terminate', params: { packageName: step.packageName || step.package || step.text } }),
};

export function buildToolCall(step) {
  const t = step?.type;
  // 坐标步（需 allowCoords 已在装载期放行）：直连坐标工具，跳过语义定位
  if (t === 'tap' && Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y))) {
    return { tool: 'point_tap', params: { x: Number(step.x), y: Number(step.y) } };
  }
  const builder = TOOL_CALL_BUILDERS[t];
  return builder ? builder(step) : null;
}
