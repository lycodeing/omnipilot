// 场景循环工具层（L2）：auto_flow 通用跨端引擎 + 场景工具工厂（web_form_flow / auto_flow）。
// （设计 docs/superpowers/specs/2026-12-07-scenario-loop-tools-design.md §4.1/§4.2）。
//
// auto_flow —— 通用跨端引擎：matchScenario 识别场景 → 加载预设 → 端快路径薄分发
// （web→./web-form-flow.js 的 runWebFormFlow / android→runVisualAnswer 视觉逐行作答）→ 不适用/失败
// 回退通用 LLM 循环（ctx.chat 带截图+树摘要+strategy 逐轮决策 JSON 动作列表，AI 自决单次/多次操作）
// → until/terminal 确定性终态检测停。工具内驱动循环（tap_each_row 视觉模式先例），不依赖 session.prompt。
//
// web 快路径（web_form_flow 的自主作答主循环）已机械搬迁至 ./web-form-flow.js（引擎层只做薄分发，
// 不内联平台专有业务）；本模块单向依赖之，既有测试从本模块转口引用 runWebFormFlow 等导出。
//
// 依赖铁律（ARCHITECTURE §1）：只调 ctx.device 门面与共享件（profiles/loop-primitives），
// 不 import 会话编排（run-loop）。

import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { textResult } from './perception.js';
import { confirmWrite, denied } from './action.js';
import { resolvePlatform } from '../platform/index.js';
import { flattenNodes, isZeroAreaBounds } from '../device/uitree.js';
import { inScreen } from '../device/locate.js';
import { captureCompressedScreen, waitUntilMarker, buildNudgeText, PROMPT_IMAGE_MAX_WIDTH, PROMPT_IMAGE_QUALITY } from '../session/loop-primitives.js';
import { repairJson } from './ai.js';
// web 段搬迁后，通用流程原语单源在 ./web-form-flow.js（依赖方向：本模块 → 彼处，禁止反向 import）。
import {
  sleep,
  runWebFormFlow,
  treeToText,
  findValidationError,
  detectTerminal,
  terminalTextsOf,
  resolveTargetNode,
  waitReady,
  isDropdownTrigger,
  DEFAULT_SETTLE_MS,
  DEFAULT_TERMINAL_TIMEOUT_MS,
  MAX_INVALID_REPLIES,
  INVALID_REPLY_LOG_CHARS,
  GENERIC_MAX_STALL_ROUNDS,
  ADVANCE_TEXT_PATTERN,
  OPTION_ROLE_PATTERN,
  CHECKABLE_ROLE_PATTERN,
} from './web-form-flow.js';
// 兼容转口：既有测试从本模块引用这些导出（web 段搬迁后转发 web-form-flow.js）。
// parseFlowReply 本模块已不再使用，仅转口。
export { runWebFormFlow, parseFlowReply, treeToText, findValidationError } from './web-form-flow.js';

// —— 取证子步（answer_row）：与 action.js makeAnswerRecorder 同语义 ——
// 报告里自主流程的逐动作/逐题记录（设计 §8-1 子步骤计数的观测基础）。
// R3 口径：截图入档前按缓存树 password 节点遮罩（redactScreenshot）；
// input 值**不进标题**（withRecording targetOf 刻意不含 value，凭据不入报告）。
// 取证失败不阻断作答；无 recorder 时返回 null（不取证）。

/** R3 遮罩：按最近一次 dumpTree 缓存树的 password 节点 bounds 填灰；失败用原图（尽力而为） */
async function redactScenarioShot(ctx, buffer) {
  try {
    const cached = ctx.device?.cachePeek?.();
    if (cached?.nodes) {
      const { redactScreenshot } = await import('../device/screenshot-redact.js');
      return redactScreenshot(buffer, flattenNodes(cached.nodes));
    }
  } catch { /* 遮罩失败用原图 */ }
  return buffer;
}

/** web/generic 循环逐动作取证：每个成功动作一行 answer_row 子步 + 遮罩后终态截图 */
function makeScenarioActionRecorder(ctx) {
  if (!ctx?.recorder) return null;
  return async (info) => {
    // 标题只含目标文本，不含 value（密码等凭据值不入报告——R3 口径）
    const handle = ctx.recorder.startStep('answer_row', String(info.target ?? '').slice(0, 24), ctx.currentStepIndex);
    try {
      const shot = await ctx.device.screencap();
      ctx.recorder.attachScreenshot(handle.index, await redactScenarioShot(ctx, shot.buffer));
      handle.end({ result: info.ok ? 'ok' : 'failed' });
    } catch { try { handle.end({ result: 'failed', error: '取证截图失败' }); } catch { /* ignore */ } }
  };
}

/** 安卓视觉快路径逐题取证：runVisualAnswer onQuestion 回调 → answer_row 子步。
 * 回调载荷键是 verified（visual-answer.js 三处回调均无 ok 键——读 info.ok 会把
 * 成功作答恒记 failed，评审发现）；兼容 ok 键以防未来载荷变化。 */
function makeScenarioQuestionRecorder(ctx) {
  if (!ctx?.recorder) return null;
  return async (info) => {
    const handle = ctx.recorder.startStep('answer_row', `${String(info.row ?? '').slice(0, 24)} → ${info.option ?? ''}`, ctx.currentStepIndex);
    const succeeded = info.verified === true || info.ok === true;
    try {
      let buffer = info.buffer;
      if (!buffer) { const shot = await ctx.device.screencap(); buffer = shot.buffer; }
      ctx.recorder.attachScreenshot(handle.index, await redactScenarioShot(ctx, buffer));
      handle.end({ result: succeeded ? 'ok' : 'failed', error: succeeded ? null : '像素验证未确认' });
    } catch { try { handle.end({ result: 'failed', error: '取证截图失败' }); } catch { /* ignore */ } }
  };
}

// —— auto_flow：通用跨端引擎（设计 §4.1）——

/** 通用回退循环单轮动作列表上限（防病态回复驱动海量门面调用） */
const GENERIC_MAX_ACTIONS_PER_ROUND = 8;
/** 散文完成自报的最大回复长度（与 run-loop SELF_DONE_MAX_ANSWER_LENGTH 同口径） */
const SELF_DONE_MAX_LENGTH = 20;
/** 快路径失败后转通用循环时，已耗轮数计入总预算（防两条路径各烧满 maxRounds） */
const GENERIC_ACTION_TYPES = ['tap', 'input', 'scroll', 'key'];

/**
 * 解析通用循环的模型回复 → 动作列表。形态：{ actions: [{op,target?,value?,direction?}], done?:boolean, blocked?:string }
 * 兼容单动作对象（{op:...}）包一层；兼容散文完成自报/BLOCKED（催促话术 buildNudgeText
 * 指示模型「回复"完成"/"BLOCKED: 原因"」，只认 JSON 会把照话术回复的模型判 invalid
 * 连续 3 次报错退出——回退路径在最需要它的场景系统性自毁，评审发现；与马拉松
 * selfDone/BLOCKED 同口径：短回复含"完成"才算，防长篇散文 incidental 二字误判）。
 * 无法解析返回 null。
 */
export function parseGenericReply(raw) {
  let obj = null;
  try { obj = repairJson(raw); } catch { obj = null; }
  if (!obj || typeof obj !== 'object') {
    const text = String(raw ?? '').trim();
    const lower = text.toLowerCase();
    if (lower.startsWith('blocked:') || lower.startsWith('blocked：')) {
      const reason = text.slice('blocked:'.length).trim();
      if (reason) return { actions: [], done: false, blocked: reason };
    }
    if (text && text.length <= SELF_DONE_MAX_LENGTH && /完成/.test(text)) return { actions: [], done: true, blocked: null };
    return null;
  }
  if (typeof obj.blocked === 'string' && obj.blocked) return { actions: [], done: false, blocked: obj.blocked };
  const list = Array.isArray(obj.actions) ? obj.actions : (obj.op ? [obj] : []);
  const actions = [];
  for (const item of list.slice(0, GENERIC_MAX_ACTIONS_PER_ROUND)) {
    if (!item || typeof item !== 'object') continue;
    const op = String(item.op ?? '').toLowerCase();
    if (!GENERIC_ACTION_TYPES.includes(op)) continue;
    actions.push({
      op,
      target: item.target != null ? String(item.target) : '',
      value: item.value != null ? String(item.value) : '',
      direction: item.direction != null ? String(item.direction) : 'down',
    });
  }
  return { actions, done: obj.done === true, blocked: null };
}

/**
 * 通用循环每轮 prompt：goal + strategy 注入 + 树摘要 + 上轮催促话术（loop-primitives 复用）。
 * AI 自决单次/多次操作：actions 数组按序执行；下拉触发与选项不得同轮并行（护栏写进协议）。
 */
function buildGenericPrompt({ goal, strategy, treeText, nudged, validationError }) {
  const parts = [
    `你是跨平台 UI 自主操作引擎。任务：${goal}`,
    '依据随附截图与当前屏 a11y 树摘要，输出本轮要执行的动作列表（JSON，按序执行，AI 自决单次或多次）：',
    '{"actions":[{"op":"tap|input|scroll|key","target":"<目标文本，以下方树文本为准（aria-label 可能与截图视觉文案不同）>","value":"<input 填写值>","direction":"<scroll 方向>"}],"done":false}',
    '规则：',
    '- tap=点击目标；input=向输入框填值；scroll=滚动看更多；key=系统键（target 必填：back/enter）；',
    '- 下拉/弹层：本轮只点触发钮，选项展开后的下一轮再点选项——禁止把触发与选项放进同一轮 actions；',
    '- 标注「已勾选(勿再点)」的控件不要重复 tap——换下一个「未勾选」项或其它未答题；本页全部已答则点翻页/提交。',
    '- 翻页/提交前确认本页必填已答完；被校验拦回先补全漏答再翻；',
    '- 标注「禁用」的控件须先满足前置条件；标注「屏外」的目标须先滚动到屏内；',
    '- 任务确已完成输出 {"actions":[],"done":true}；无法继续输出 {"actions":[],"blocked":"原因"}。',
  ];
  if (strategy?.length) parts.push('场景策略（必须遵守）：\n' + strategy.map((s) => '- ' + s).join('\n'));
  if (validationError) parts.push(`系统事实：页面当前有校验报错「${validationError}」——先补全漏答/漏填项，禁止翻页/提交。`);
  if (nudged) parts.push(buildNudgeText(false, goal));
  parts.push('当前屏 a11y 树：\n' + (treeText || '（树为空）'));
  return parts.join('\n');
}

/**
 * 通用 LLM 回退循环：每轮 截图+树摘要+strategy → chat 返回 JSON 动作列表 → 逐个执行门面动作。
 * until/terminal 确定性检测停；模型自报 done 须过终态复核（与马拉松同口径）。
 * 确定性护栏（不依赖模型自觉，设计 §1）：报错在场拦翻页/提交类 tap；同轮点过下拉触发后
 * 不再点选项（收起态选项不进树）；input 缺 value 跳过（防清空已填内容）；
 * 进展以画面 hash 变化为准（动作送达≠进展），连续无进展即收束。
 * @returns {Promise<{ok:boolean, done:boolean, rounds:number, acted:number, error:string|null}>}
 */
// —— 通用循环：职责拆分段（编排见 runGenericLoop；每段只做一件事，评审复杂度债清理）——

/** 终态确认统一入口：until 显式标记走 waitUntilMarker 原语，否则预设 terminal.text。
 * 三处消费（轮首优先 / done 复核 / 轮耗尽末查）同口径，返回命中标记或 null。 */
async function confirmGenericTerminal(device, { until, terminalTexts, timeoutMs }) {
  if (until) return (await waitUntilMarker(device, until, { timeoutMs })) ? until : null;
  return detectTerminal(device, { stopWhen: null, terminalTexts, timeoutMs });
}

/** 单动作前置护栏（确定性拦截，返回 true=跳过该动作）。
 * ② 报错在场拦翻页/提交类目标（按目标行为文本判定，协议误用 op 不得绕过）；
 * ① 同轮点过下拉触发后拦后续 tap——例外：settle 后刷新树里目标已是在屏选项类控件
 *   （展开动画完成、选项可见）→ 放行同轮选择（S4 实测恒「触发+选项」双动作，一律拦会振荡）。 */
function genericActionBlocked(action, { currentError, expandedThisRound, currentFlat, size }, round, log) {
  if (currentError && ADVANCE_TEXT_PATTERN.test(action.target)
    && (action.op === 'tap' || action.op === 'input' || (action.op === 'key' && /^enter$/i.test(action.target)))) {
    log(`校验拦回：报错「${currentError}」在场，拒绝 ${action.op}「${action.target}」（第 ${round} 轮）`);
    return true;
  }
  if (action.op === 'tap' && expandedThisRound) {
    const optionNow = currentFlat.find((n) => OPTION_ROLE_PATTERN.test(String(n.cls))
      && !isZeroAreaBounds(n) && n.enabled !== false
      && (!size || inScreen(n.bounds, size, currentFlat))
      && (String(n.text || '').includes(action.target) || String(n.contentDesc || '').includes(action.target)));
    if (!optionNow) {
      log(`下拉开合时序：本轮已点触发，跳过同轮后续 tap「${action.target}」（第 ${round} 轮）`);
      return true;
    }
  }
  return false;
}

/** 执行一个已解析目标的 tap/input 动作（护栏③④⑥在执行器内）。
 * @returns {Promise<{acted:number, skippedChecked:number, triggerTapped:boolean, otherClickable:boolean, autoPicked:boolean}>} */
async function executeGenericTargetAction({ device, action, resolved, currentFlat, size, triggerTappedThisRound, expandedTriggerKey, round, onAction, log }) {
  const out = { acted: 0, skippedChecked: 0, triggerTapped: false, otherClickable: false, autoPicked: false };
  // 护栏③：可勾选控件已选中时跳过 tap——checkbox/switch 再点会取消勾选（S4 同意页
  // 振荡根因）；radio/option 幂等但重复点是零进展空转。不计 acted，
  // 下一轮模型看到「已勾选(勿再点)」标记应换目标或 advance。
  if (action.op === 'tap' && CHECKABLE_ROLE_PATTERN.test(resolved.node?.cls ?? '') && resolved.node?.checked === 'true') {
    log(`「${action.target}」已选中，跳过 tap（防 toggle 回退/零进展空转，第 ${round} 轮）`);
    out.skippedChecked = 1;
    return out;
  }
  // 护栏④：本轮已点过下拉触发，同轮再点同一触发=toggle 收起（S4 实测开↔关振荡）。
  if (action.op === 'tap' && triggerTappedThisRound && isDropdownTrigger(resolved.node, action.target)) {
    log(`下拉开合时序：本轮已点过触发，跳过重复 tap「${action.target}」（防 toggle 收起，第 ${round} 轮）`);
    return out;
  }
  // 护栏⑥：跨轮重复 expand——上轮点过同一触发且列表仍展开，再 tap=toggle 收起。
  // 确定性代选弹层内第一个未选中选项（bounds 在触发下方邻近区域，防跨题误点恒在树的 radio）。
  // expanded 是 playwright aria-expanded 确定性采集；无该字段（安卓/旧树）退回「选项在树」启发式。
  if (action.op === 'tap' && expandedTriggerKey === action.target && isDropdownTrigger(resolved.node, action.target)) {
    const trigBounds = resolved.node?.bounds ?? resolved.bounds;
    const nearbyOption = currentFlat.find((n) => OPTION_ROLE_PATTERN.test(String(n.cls)) && n.clickable
      && !isZeroAreaBounds(n) && n.enabled !== false && n.checked !== 'true'
      && (!size || inScreen(n.bounds, size, currentFlat))
      && n.bounds[1] >= trigBounds[3] - 2 && n.bounds[1] <= trigBounds[3] + 400);
    const stillExpanded = resolved.node?.expanded === true || (resolved.node?.expanded == null && !!nearbyOption);
    if (stillExpanded && nearbyOption) {
      log(`「${action.target}」已展开，代选第一个选项「${nearbyOption.text}」（第 ${round} 轮）`);
      out.autoPicked = true; // 代选分支专属时序：清跨轮记忆+立即刷新（编排层处理）
      try {
        const r = await device.tap(nearbyOption.bounds);
        if (r?.ok !== false) {
          out.acted = 1;
          if (onAction) { try { await onAction({ op: 'tap', target: nearbyOption.text, ok: true }); } catch { /* ignore */ } }
        }
      } catch (e) { log(`代选 tap 失败: ${e?.message ?? e}`); }
      return out;
    }
    // 选项不在树（已收起）：放行本次 tap 重新展开（合法操作）
  }
  try {
    const r = action.op === 'input'
      ? await device.inputText(resolved.bounds, action.value, { clear: true })
      : await device.tap(resolved.bounds);
    if (r?.ok !== false) {
      out.acted = 1;
      if (onAction) { try { await onAction({ op: action.op, target: action.target, ok: true }); } catch { /* 取证失败不阻断 */ } }
    }
  } catch (e) { log(`${action.op} 失败: ${e?.message ?? e}`); }
  // 点到/输入到下拉触发类控件 → 标记已点触发（input 聚焦 combobox 也会展开）
  if ((action.op === 'tap' || action.op === 'input') && isDropdownTrigger(resolved.node, action.target)) {
    out.triggerTapped = true;
  } else if (action.op === 'tap' && resolved.node?.clickable) {
    out.otherClickable = true; // 点了其它交互控件（选项/翻页等）→ 跨轮 expand 记忆清零
  }
  return out;
}

/**
 * 执行一轮动作列表（generic 协议）。逐动作：前置护栏 → 解析/执行 → settle 后刷新树。
 * 刷新在 settle 之后（之前会漏掉动画窗口内的重排——评审发现）；scroll/key 同样改屏须刷新。
 * @returns {Promise<{acted, skippedChecked, currentFlat, lastKnownHash, currentError, expandedTriggerKey}>}
 */
async function executeGenericActions({ device, actions, flat, treeHash, lastKnownHash, validationError, size, locator, settleMs, expandedTriggerKey, round, onAction, log }) {
  const st = {
    acted: 0, skippedChecked: 0,
    currentFlat: flat, lastKnownHash: treeHash ?? lastKnownHash, currentError: validationError,
    expandedTriggerKey,
    expandedThisRound: false, triggerTappedThisRound: false,
  };
  for (const action of actions) {
    if (genericActionBlocked(action, st, round, log)) continue;
    let handled = false; // scroll/key 就地执行；tap/input 走目标解析
    if (action.op === 'scroll') {
      try {
        const sr = await device.scroll(action.direction || 'down', { max: 1, stopWhenNoChange: true });
        if (sr?.changed) st.acted++;
      } catch (e) { log(`scroll 失败: ${e?.message ?? e}`); }
      handled = true;
    } else if (action.op === 'key') {
      // key 缺 target：跳过（缺省 'back' 会静默导航离开任务页）
      if (!action.target) { log('key 缺 target，跳过（不默认 back）'); continue; }
      try {
        const kr = await device.key(action.target);
        if (kr?.ok !== false) st.acted++;
      } catch (e) { log(`key 失败: ${e?.message ?? e}`); }
      handled = true;
    } else if (action.op === 'input' && !action.value) {
      // input 缺 value：跳过（空串+clear:true 会清空已填内容还被计为进展）
      log(`input 缺 value，跳过「${action.target}」`);
      continue;
    }
    if (!handled) {
      const resolved = await resolveTargetNode(device, st.currentFlat, action.target, { ...locator, size });
      if (!resolved) { log(`目标「${action.target}」MISS，跳过该动作`); continue; }
      const r = await executeGenericTargetAction({
        device, action, resolved, currentFlat: st.currentFlat, size,
        triggerTappedThisRound: st.triggerTappedThisRound, expandedTriggerKey: st.expandedTriggerKey,
        round, onAction, log,
      });
      st.acted += r.acted;
      st.skippedChecked += r.skippedChecked;
      if (r.triggerTapped) {
        st.expandedThisRound = true;
        st.triggerTappedThisRound = true;
        st.expandedTriggerKey = action.target;
      } else if (r.otherClickable) {
        st.expandedTriggerKey = null;
      }
      // 护栏⑥代选分支专属时序：清跨轮 expand 记忆并立即刷新（保持原行为）
      if (r.autoPicked) {
        st.expandedTriggerKey = null;
        await sleep(settleMs);
        try {
          const refreshed = await device.dumpTree({ fresh: true });
          st.currentFlat = flattenNodes(refreshed.nodes);
          st.lastKnownHash = refreshed.hash;
          st.currentError = findValidationError(st.currentFlat);
        } catch { /* 保持旧树 */ }
        continue;
      }
    }
    await sleep(settleMs);
    try {
      const refreshed = await device.dumpTree({ fresh: true });
      st.currentFlat = flattenNodes(refreshed.nodes);
      st.lastKnownHash = refreshed.hash;
      st.currentError = findValidationError(st.currentFlat);
    } catch { /* 转场中保持旧树 */ }
  }
  return st;
}

/**
 * 无进展判定（任务语义优先，hash 兜底）。进展信号（任一即算）：
 *   a. 报错消失/减少（补全生效的确定性证据——S4 P3 矩阵连点 err-q7 消失）；
 *   b. hash 变化且非「同一目标集合往返」（toggle 开↔关每轮 hash 交替但无任务进展）。
 * 页面自变噪声+动作全 MISS 不算进展（acted>0 前提）。web 勾选态已入 treeHash；
 * Android 原生树选中态不进 hash，有效作答不误杀。
 * @returns {Promise<{progressed:boolean, hashAfter, prevPrevHash, lastRoundTargetKey}>}
 */
async function assessGenericProgress({ device, actions, acted, hashBefore, validationError, currentError, prevPrevHash, lastRoundTargetKey, log }) {
  let hashAfter = hashBefore;
  let errorAfter = currentError;
  try {
    const afterTree = await device.dumpTree({ fresh: true });
    hashAfter = afterTree?.hash ?? hashBefore;
    errorAfter = findValidationError(flattenNodes(afterTree.nodes));
  } catch (e) { log(`进展检测 dumpTree 失败（${e?.message ?? e}），按未变计`); }
  const errorCleared = validationError && !errorAfter;
  const hashChanged = hashAfter !== hashBefore;
  // 同一目标集合往返：本轮动作目标集合（排序去重）与上轮相同且 hash 回到上上轮值
  // → 开↔关振荡。按集合比对而非仅单动作轮——双动作轮同样会振荡（S4 实测）。
  const roundTargetKey = [...new Set(actions.map((a) => `${a.op}:${a.target}`))]
    .sort((a, b) => a.localeCompare(b)).join('|') || null;
  const oscillating = hashChanged && roundTargetKey && roundTargetKey === lastRoundTargetKey && hashAfter === prevPrevHash;
  return {
    progressed: acted > 0 && (errorCleared || (hashChanged && !oscillating)),
    hashAfter, prevPrevHash: hashBefore, lastRoundTargetKey: roundTargetKey,
  };
}

export async function runGenericLoop({ device, chat, goal, profile, until = null, maxRounds = 60, settleMs = null, terminalTimeoutMs = DEFAULT_TERMINAL_TIMEOUT_MS, locator = {}, deadline = 0, onAction = null, log = () => {} }) {
  const result = { ok: false, done: false, rounds: 0, acted: 0, error: null };
  if (typeof chat !== 'function') { result.error = 'auto_flow 通用循环需要模型配置（ctx.chat / ASK_MODEL_*）'; return result; }
  const effectiveSettleMs = settleMs ?? profile?.settleMs ?? DEFAULT_SETTLE_MS;
  const terminalTexts = terminalTextsOf(profile);
  const strategy = profile?.strategy ?? [];
  if (!until && !terminalTexts.length) log('预设无 terminal.text 且未传 until：终态只能靠模型自报+无动作收束，建议补 terminal 配置');
  await waitReady(device, profile?.readyTimeoutMs ?? 0, log, deadline);
  const terminalOpts = { until, terminalTexts, timeoutMs: terminalTimeoutMs };
  let invalidReplies = 0;
  let stallRounds = 0;
  let doneWithoutTerminal = 0;
  let nudged = false;
  let lastKnownHash = null; // 感知失败轮的 hash 基线（不得用 null 与真实 hash 比较误清 stall）
  let prevPrevHash = null; // toggle 往返检测：上上轮 hash
  let lastRoundTargetKey = null; // 上轮动作目标集合（同集合往返=振荡，含多动作轮）
  let expandedTriggerKey = null; // 上轮点过的下拉触发目标（跨轮重复 expand=toggle 收起，S4 实测振荡）
  let skippedCheckedRounds = 0; // 连续「全部动作都是已选中项跳过」轮数（模型感知失明兜底）

  for (let round = 1; round <= maxRounds; round++) {
    result.rounds = round;
    if (deadline && Date.now() > deadline) { result.error = '超时间预算（deadline），提前收束'; return result; }
    // —— 终态优先：until 显式标记或预设 terminal.text ——
    const openingHit = await confirmGenericTerminal(device, terminalOpts);
    if (openingHit) {
      result.done = true; result.ok = true;
      log(`${until ? 'until' : '终态'}命中「${openingHit}」（第 ${round} 轮）`);
      return result;
    }
    // —— 感知 ——
    let tree = null;
    try { tree = await device.dumpTree({ fresh: true }); } catch (e) { log(`感知 dumpTree 失败（${e?.message ?? e}），走截图决策`); }
    const size = await device.screenSize?.().catch(() => null) ?? null;
    const flat = tree ? flattenNodes(tree.nodes) : [];
    const treeText = tree ? treeToText(tree.nodes, { size }) : '';
    const validationError = findValidationError(flat);
    const shot = await captureCompressedScreen(device, { maxWidth: PROMPT_IMAGE_MAX_WIDTH, quality: PROMPT_IMAGE_QUALITY });
    const images = shot ? [{ data: shot.data, mimeType: shot.mimeType }] : [];
    // —— 决策 ——
    let raw;
    try {
      raw = await chat(buildGenericPrompt({ goal, strategy, treeText, nudged, validationError }), { images });
    } catch (e) { result.error = `VLM 调用失败: ${e?.message ?? e}`; return result; }
    const reply = parseGenericReply(raw);
    if (!reply) {
      if (++invalidReplies > MAX_INVALID_REPLIES) { result.error = `VLM 回复无法解析: ${String(raw).slice(0, INVALID_REPLY_LOG_CHARS)}`; return result; }
      continue;
    }
    invalidReplies = 0;
    if (reply.blocked) { result.error = `BLOCKED: ${reply.blocked}`; return result; }
    // —— 执行：逐个门面动作（done:true 且带 actions 时先执行动作再复核终态）——
    const hashBefore = tree?.hash ?? lastKnownHash; // 感知失败轮用最近已知 hash 基线（不得 null 误清 stall）
    const st = await executeGenericActions({
      device, actions: reply.actions, flat, treeHash: tree?.hash ?? null, lastKnownHash,
      validationError, size, locator, settleMs: effectiveSettleMs, expandedTriggerKey, round, onAction, log,
    });
    lastKnownHash = st.lastKnownHash;
    expandedTriggerKey = st.expandedTriggerKey;
    result.acted += st.acted;
    nudged = st.acted === 0;
    // 感知失明兜底：本轮全部动作都被「已选中」护栏跳过（模型恒 targeting 已答项）
    // → 连续 3 轮收束报错，不烧满预算（与 web 快路径 skippedChecked 同口径）。
    if (st.acted === 0 && st.skippedChecked > 0 && st.skippedChecked === reply.actions.length) {
      if (++skippedCheckedRounds >= GENERIC_MAX_STALL_ROUNDS) {
        result.error = `模型连续 ${skippedCheckedRounds} 轮 targeting 已选中项（感知失明），停止`;
        return result;
      }
    } else {
      skippedCheckedRounds = 0;
    }
    // —— done 复核（动作执行后）：自报完成不作数，确定性终态确认 ——
    if (reply.done) {
      if (await confirmGenericTerminal(device, terminalOpts)) { result.done = true; result.ok = true; return result; }
      log(`模型自报 done 但终态未见（第 ${round} 轮），催促继续`);
      nudged = true;
      // 独立收束计数（与 web_form_flow doneWithoutTerminal 对称）：页面 hash 自变噪声
      // 不得让恒自报 done 烧满预算（评审发现）；无 terminal 配置的旧式 profile 也靠此收束
      if (++doneWithoutTerminal >= GENERIC_MAX_STALL_ROUNDS) {
        result.error = `模型连续 ${doneWithoutTerminal} 轮自报完成但终态未出现，停止`;
        return result;
      }
    } else {
      doneWithoutTerminal = 0;
    }
    // —— 无进展检测（任务语义优先，hash 兜底）——
    const progress = await assessGenericProgress({
      device, actions: reply.actions, acted: st.acted, hashBefore,
      validationError, currentError: st.currentError, prevPrevHash, lastRoundTargetKey, log,
    });
    lastKnownHash = progress.hashAfter;
    prevPrevHash = progress.prevPrevHash;
    lastRoundTargetKey = progress.lastRoundTargetKey;
    if (!progress.progressed) {
      if (++stallRounds >= GENERIC_MAX_STALL_ROUNDS) {
        result.error = `连续 ${stallRounds} 轮无进展（画面未变化或动作未生效），停止`;
        return result;
      }
    } else {
      stallRounds = 0;
    }
  }
  // 轮数耗尽：终态最后复核一次
  if (await confirmGenericTerminal(device, terminalOpts)) { result.done = true; result.ok = true; return result; }
  result.error = `maxRounds=${maxRounds} 轮耗尽仍未达终态`;
  return result;
}

/** 快路径失败后回退通用循环（web/android 两分支共用收束逻辑）。
 * 已耗轮数计入总预算（防两条路径各烧满 maxRounds）；预算烧尽仍给 1 轮复核机会。 */
async function fallbackToGeneric(result, { fastError, fastLabel, budget, genericDeps }) {
  const remaining = Math.max(1, budget - result.rounds);
  const generic = await runGenericLoop({ ...genericDeps, maxRounds: remaining });
  result.rounds += generic.rounds;
  result.path = 'generic';
  result.ok = generic.ok; result.done = generic.done;
  result.summary = generic.done
    ? `${fastLabel} 快路径未成，通用循环完成（共 ${result.rounds} 轮，动作 ${generic.acted} 次）`
    : `${fastLabel} 快路径与通用循环均未达终态`;
  if (!generic.ok) result.error = generic.error ?? fastError;
  return result;
}

/**
 * auto_flow 编排（设计 §4.1/§6）：识别场景 → 加载预设 → 端快路径 → 失败/不适用回退通用循环。
 * @returns {Promise<{ok:boolean, done:boolean, scenario:string|null, rounds:number, path:'generic'|'web'|'android', summary:string, error?:string}>}
 */
export async function runAutoFlow({ ctx, goal, scenario = null, until = null, maxRounds = null, settleMs = null, terminalTimeoutMs = DEFAULT_TERMINAL_TIMEOUT_MS, log = () => {} }) {
  const device = ctx.device;
  const platformName = ctx.platform?.name ?? 'android';
  const result = { ok: false, done: false, scenario: null, rounds: 0, path: 'generic', summary: '', error: null };
  // —— 场景识别：显式 scenario 优先；否则 matchScenario(goal, 首屏树文本) ——
  let scenarioName = scenario ? String(scenario).trim() : null;
  let firstTreeText = '';
  try { firstTreeText = treeToText((await device.dumpTree()).nodes); } catch { /* 首屏树不可用仍可凭 goal 识别 */ }
  if (!scenarioName) {
    const { matchScenario } = await import('../device/profiles/scenarios.js');
    scenarioName = await matchScenario(goal, firstTreeText);
  }
  result.scenario = scenarioName;
  // —— 加载预设（未识别到场景 → 无预设，直接通用循环；显式名未知 → 报错不静默）——
  let profile = null;
  if (scenarioName) {
    const { loadProfile } = await import('../device/profiles/index.js');
    profile = await loadProfile(scenarioName); // 未知名抛错 → 外层 catch 转结构化失败
  }
  const budget = maxRounds ?? profile?.maxRounds ?? 60;
  const terminalOpts = { terminalTimeoutMs };
  // 定位统一走工具层共享缓存（locate-cache「所有定位入口统一复用」约定）+ vlm 兜底透传
  const locator = { locateWithCache: ctx.locateWithCache ?? null, vlm: ctx.vlm ?? null };
  // 总时长闸：--timeout 的 runDeadline 口径（ctx.opts.timeoutMs + runStartMs），步内也中断
  const deadline = ctx.opts?.timeoutMs > 0 && ctx.runStartMs ? ctx.runStartMs + ctx.opts.timeoutMs : 0;
  // 逐动作取证子步（answer_row，与 tap_each_row 视觉模式 makeAnswerRecorder 同语义）：
  // 报告里自主流程不再只有 1 个父步，设计 §8-1 子步骤计数有观测基础
  const onAction = makeScenarioActionRecorder(ctx);
  const genericDeps = { device, chat: ctx.chat, goal, profile, until, settleMs, locator, deadline, onAction, ...terminalOpts, log };

  // —— 端快路径分发（仅识别到场景且预设声明支持当前端时尝试）——
  const platformSupported = !profile?.platforms || profile.platforms.includes(platformName);
  if (scenarioName && platformSupported && platformName === 'web') {
    result.path = 'web';
    const fast = await runWebFormFlow({ device, chat: ctx.chat, goal, profile, stopWhen: until, maxRounds: budget, settleMs, locator, deadline, onAction, ...terminalOpts, log });
    result.rounds = fast.rounds;
    if (fast.ok && fast.done) {
      result.ok = true; result.done = true;
      result.summary = `web 快路径完成：作答 ${fast.answered} 项，翻页 ${fast.pages} 次，${fast.rounds} 轮`;
      return result;
    }
    log(`web 快路径未达终态（${fast.error ?? '未完成'}），回退通用循环`);
    return fallbackToGeneric(result, { fastError: fast.error, fastLabel: 'web', budget, genericDeps });
  }
  if (scenarioName && platformSupported && platformName === 'android' && typeof ctx.chat === 'function') {
    result.path = 'android';
    // 安卓快路径 = tap_each_row 视觉模式同款引擎（runVisualAnswer：VLM 逐题定位+像素校验）
    let fast = null;
    try {
      const { runVisualAnswer } = await import('./visual-answer.js');
      const { resolveStrategyForModel } = await import('../device/coord/registry.js');
      const strategy = resolveStrategyForModel(ctx.modelCfg?.family, ctx.modelCfg?.name);
      fast = await runVisualAnswer({
        device, chat: ctx.chat, strategy,
        maxRounds: budget,
        verifyColor: profile?.verifyColor ?? 'auto',
        settleMs: profile?.settleMs ?? settleMs ?? DEFAULT_SETTLE_MS,
        ...(profile?.doneTexts?.length ? { doneTexts: profile.doneTexts } : {}),
        // 与 tap_each_row 视觉模式同口径：profile.strategy 注入提示词（模块5 整合）
        ...(profile?.strategy?.length ? { scenarioStrategy: profile.strategy } : {}),
        // 逐题取证子步（answer_row）：与 tap_each_row 视觉模式同款，报告可观测
        onQuestion: makeScenarioQuestionRecorder(ctx),
        deadline, // 总时长闸透传（--timeout 步内也中断）
        log,
      });
    } catch (e) {
      fast = { done: false, error: String(e?.message ?? e), rounds: 0 };
    }
    result.rounds = fast.rounds ?? 0;
    // 视觉引擎的 done 是"全部已答+提交可见"，还须过 until/terminal 确定性复核
    const terminalHit = until
      ? await waitUntilMarker(device, until, terminalOpts)
      : !!(await detectTerminal(device, { stopWhen: null, terminalTexts: terminalTextsOf(profile), ...terminalOpts }));
    if (fast.done && terminalHit) {
      result.ok = true; result.done = true;
      result.summary = `android 快路径完成：作答 ${fast.verified ?? 0} 项（验证通过），${result.rounds} 轮`;
      return result;
    }
    log(`android 快路径未达终态（${fast.error ?? '终态未出现'}），回退通用循环`);
    return fallbackToGeneric(result, { fastError: fast.error, fastLabel: 'android', budget, genericDeps });
  }
  // —— 无场景/其它端（iOS/桌面预留）：直接通用循环 ——
  const generic = await runGenericLoop({ ...genericDeps, maxRounds: budget });
  result.rounds = generic.rounds;
  result.ok = generic.ok; result.done = generic.done;
  result.summary = generic.done
    ? `通用循环完成（${generic.rounds} 轮，动作 ${generic.acted} 次）`
    : `通用循环未达终态`;
  if (!generic.ok) result.error = generic.error;
  return result;
}

/**
 * 场景工具工厂（设计 §7）：web_form_flow（Web 快路径）+ auto_flow（通用跨端引擎）。
 * web_form_flow 仅 web 平台可执行；auto_flow 跨端（快路径按平台分发，其它端走通用循环）。
 */
export function buildScenarioTools(ctx) {
  const platform = ctx.platform ?? resolvePlatform('android');
  const isWeb = platform.name === 'web';

  const webFormFlow = defineTool({
    name: 'web_form_flow',
    label: 'web_form_flow',
    description: 'Web 表单/问卷自主作答快路径（仅 web 平台）：a11y 树+截图判定未答项，逐项作答并翻页到提交/完成。内置护栏：下拉先展开再选、翻页前确认必填已答完、被校验拦回先补全再翻。goal 一句话描述任务；scenario 场景预设（缺省 questionnaire）；stopWhen 终态 selector/文本；maxRounds 轮数上限。',
    parameters: Type.Object({
      goal: Type.Optional(Type.String({ description: '任务描述，缺省「完成当前表单/问卷」' })),
      scenario: Type.Optional(Type.String({ description: '场景预设名（questionnaire|form 或 ASK_PROFILE_DIR 自定义），缺省 questionnaire' })),
      stopWhen: Type.Optional(Type.String({ description: '终态 selector/文本；不传用 scenario 预设 terminal.text' })),
      maxRounds: Type.Optional(Type.Number({ description: '轮数上限，缺省取预设 maxRounds' })),
    }),
    execute: async (_id, params) => {
      if (!isWeb) {
        const message = `web_form_flow 仅支持 web 平台（当前 ${platform.name}）；安卓请用 tap_each_row`;
        return textResult({ ok: false, done: false, rounds: 0, answered: 0, pages: 0, error: message });
      }
      const gate = await confirmWrite(ctx, 'web_form_flow', params.goal ?? '完成当前表单/问卷');
      if (!gate.allowed) return denied('web_form_flow');
      let flowResult;
      try {
        // 场景预设按需加载（skills 式）：未知名抛错 → 结构化失败（与 tap_each_row 同款 UX）
        const { loadProfile } = await import('../device/profiles/index.js');
        const profile = await loadProfile(params.scenario ?? 'questionnaire');
        flowResult = await runWebFormFlow({
          device: ctx.device,
          chat: ctx.chat,
          goal: params.goal ?? '完成当前表单/问卷',
          profile,
          stopWhen: params.stopWhen ?? null,
          maxRounds: params.maxRounds ?? profile.maxRounds ?? 60,
          // 与 auto_flow 内 web 快路径同口径：共享定位缓存 + vlm 兜底 + 总时长闸 + 取证
          locator: { locateWithCache: ctx.locateWithCache ?? null, vlm: ctx.vlm ?? null },
          deadline: ctx.opts?.timeoutMs > 0 && ctx.runStartMs ? ctx.runStartMs + ctx.opts.timeoutMs : 0,
          onAction: makeScenarioActionRecorder(ctx),
          log: (message) => { if (!ctx.opts?.quiet) console.warn('[web-form-flow] ' + message); },
        });
      } catch (error) {
        // 契约骨架兜底：异常也返回完整形状（与 tap_each_row 同款）
        flowResult = { ok: false, done: false, rounds: 0, answered: 0, pages: 0, error: String(error?.message ?? error) };
      }
      return textResult(flowResult);
    },
  });

  const autoFlow = defineTool({
    name: 'auto_flow',
    label: 'auto_flow',
    description: '通用跨端自主流程引擎：一句话 goal 自动识别场景（问卷/表单…）并加载策略预设，优先端快路径（web 表单作答 / 安卓逐行视觉作答），不适用或失败自动回退通用 LLM 循环，until/终态文本确定性检测停。goal 必填；scenario 显式预设名（不传自动识别）；until 终态标记（不传用预设 terminal）；maxRounds 轮数上限。',
    parameters: Type.Object({
      goal: Type.String({ description: '简单场景描述（一句话），如「完成这份产品体验问卷」' }),
      scenario: Type.Optional(Type.String({ description: '显式预设名（questionnaire|form 或 ASK_PROFILE_DIR 自定义）；不传按 goal+首屏自动识别' })),
      until: Type.Optional(Type.String({ description: '终态标记 selector/文本；不传用 scenario 预设 terminal.text' })),
      maxRounds: Type.Optional(Type.Number({ description: '轮数上限（快路径+通用循环合计），缺省取预设 maxRounds' })),
    }),
    execute: async (_id, params) => {
      const gate = await confirmWrite(ctx, 'auto_flow', params.goal);
      if (!gate.allowed) return denied('auto_flow');
      let flowResult;
      try {
        flowResult = await runAutoFlow({
          ctx,
          goal: params.goal,
          scenario: params.scenario ?? null,
          until: params.until ?? null,
          maxRounds: params.maxRounds ?? null,
          log: (message) => { if (!ctx.opts?.quiet) console.warn('[auto-flow] ' + message); },
        });
      } catch (error) {
        // 契约骨架兜底：异常也返回完整形状（与 tap_each_row/web_form_flow 同款）
        flowResult = { ok: false, done: false, scenario: params.scenario ?? null, rounds: 0, path: 'generic', summary: '', error: String(error?.message ?? error) };
      }
      return textResult(flowResult);
    },
  });

  return [webFormFlow, autoFlow];
}
