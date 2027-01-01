// run 循环编排（从 bin/ask.js runOne 下沉）。
//
// 设计意图：把"逐步执行 + 降级 + 断言判定 + 终态"的编排逻辑与设备/会话装配解耦，
// 使 agent 循环可用 fake session + fake device 单测（见 test/session-run-loop.test.js）。
// runOne 只负责装配（设备/recorder/store/ctx/模型/提示词/session/MCP/pregrant/网络还原/锁），
// 装配完调用本函数并接收 { status, engineFailed }。
//
// 参数（全部由调用方注入，闭包工厂在内部构造）：
//   ctx        createRunContext 产物（device/recorder/store/opts/vars/engineLog/assertions…）
//   session    createAskSession 产物（或 fake session）
//   recorder   RunRecorder
//   toolMap    工具名 → 工具实例（契约工具 + 引擎工具，与 session 共享引用）
//   planCache  动作计划缓存（get/put/delete）
//   gov        createContextGovernor 产物（四道治理 + foldToolHistory）
//   flags      CLI 标志
//   caseObj    用例对象（steps/source/name/context/allowCoords）
//   runDeadline 整 run 时间预算绝对毫秒（0 = 不限）
//   modelCfg   模型配置（family 用于坐标策略）
//
// 返回 Promise<{ status, engineFailed }>；不负责 recorder.finish / session.dispose / 输出 / 退出码
// （这些留在 runOne 收尾，属装配/进程边界）。
//
// 结构约定（单一职责拆分）：runCaseLoop 只做逐步骤调度与终态判定；各职责块提取为
// 模块级命名函数，外部依赖（ctx/session/recorder/gov/toolMap…）一律经参数显式传入，
// 不做跨函数闭包捕获。

import { REPLAY_ACTION_TYPES } from '../tools/vocab.js';
import { planKey } from './plan-cache.js';
import { ENGINE_TYPES, COORD_TYPES, buildToolCall } from './case-steps.js';
import { waitSelectorFromText, resolveLoopPlan } from './case-loop.js';
import { interpolate } from './case.js';
import { LOCATE_DEGRADE_POLICY } from '../device/locate-policy.js';
import { screenSignature } from '../device/png.js';
import { flattenNodes } from '../device/uitree.js';
import { lastAssistantText, finalAssistantText, makeAttachStepShot, makeFoldForGateway, assertModelOk } from './run-loop-helpers.js';
import { EXPECTED_TOOLS } from '../tools/index.js';
// 循环原语共享件（L2 场景工具复用，见 loop-primitives.js 头注释）：
// captureCompressedScreen / waitUntilMarker / buildNudgeText 从本文件抽出，行为不变。
import { captureCompressedScreen, waitUntilMarker, buildNudgeText, PROMPT_IMAGE_MAX_WIDTH, PROMPT_IMAGE_QUALITY, ASSERT_IMAGE_MAX_WIDTH, ASSERT_IMAGE_QUALITY } from './loop-primitives.js';

/** 异步等待（毫秒）：aiWaitFor 的轮询间隔与稳定窗口共用 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));

// —— 命名常量 ——

// 产出「AI 回答」的 YAML 步类型（报告契约 §2.2）：只有 agent/断言步有模型最终回答，
// 引擎直执行步（aiTap/aiWaitFor/…）的 answer 恒为 null。
const ANSWER_STEP_TYPES = new Set(['ai', 'aiAct', 'aiQuery', 'aiAssert']);
// 写数据集的工具（报告「提取结果」的数据源）：data_extract / data_store 落库后
// 按 _run+_step 回读归属本 YAML 步；data_query 只读不记。
const DATASET_WRITE_TOOLS = new Set(['data_extract', 'data_store']);
// 每个数据集在报告里保留的最大行数（防大表撑大报告；超出截断并记 total）
const EXTRACT_ROWS_MAX = 50;

// 非幂等/敏感工具：其调用被整段回放会在错误时机重复副作用或拿不到当次数据，
// 故含这些调用的步骤不写计划缓存。
const NON_IDEMPOTENT = new Set(['data_store', 'net_profile', 'terminate', 'secret_get', 'sms_read']);

// 上下文窗口默认保留的"有内容步"数（--context-steps / YAML context: 均未声明时）
const DEFAULT_CONTEXT_KEEP_STEPS = 3;
// 历史截图默认保留张数（--keep-images 未声明或非法时）
const DEFAULT_KEEP_IMAGES = 3;
// 步骤开始的附图可复用最近一次观察（动作后附图）的新鲜窗口：超过这个年龄可能页面已变，重新截
const OBSERVATION_REUSE_MS = 1500;
// 旧工具结果截断：只保留最近 1 条完整（当前步所需），更早截断为摘要
const TOOL_RESULT_KEEP_RECENT = 1;
// 旧工具结果摘要保留字符数
const TOOL_RESULT_KEEP_CHARS = 300;
// aiWaitFor 默认超时毫秒（step.timeout 未声明时）
const DEFAULT_WAIT_TIMEOUT_MS = 10000;
// aiWaitFor 等树稳定的默认 quiet 档（quiet=1 更快但无稳定性校验）
const DEFAULT_WAIT_QUIET = 2;
// WebView 视觉确认：单次 waitForElement 的最小等待毫秒
const MIN_ELEMENT_WAIT_MS = 1500;
// WebView 视觉确认最大轮数
const MAX_VISUAL_CONFIRM_ROUNDS = 3;
// aiAssert 会话催答最大轮数（不含 chat 兜底）
const MAX_ASSERT_NUDGE_ROUNDS = 3;
// ai/aiQuery 空轮重试最大次数
const MAX_EMPTY_ROUND_RETRIES = 3;
// 续作循环"完成自报"的最大回复长度（防长篇散文里 incidental 完成二字误判）
const SELF_DONE_MAX_ANSWER_LENGTH = 20;
// long_press 未声明 durationMs 时的默认长按毫秒
const DEFAULT_LONG_PRESS_DURATION_MS = 800;
// 批量接地截图压缩参数（一次看图为多目标预取坐标）
const BATCH_GROUND_IMAGE_MAX_WIDTH = 720;
const BATCH_GROUND_IMAGE_QUALITY = 70;
// 断言图必须让模型读清小字：800~900 宽下证件图等细节才看得清（loop-primitives 定义）
// 随 prompt 附屏的通用压缩参数 PROMPT_IMAGE_MAX_WIDTH/QUALITY 已抽至 loop-primitives.js（顶部 import）
// 批量接地回复无法解析时告警截取的字符数
const UNPARSEABLE_REPLY_LOG_CHARS = 80;
// 步骤标题在报告 steps[] 里的最大展示字符数
const STEP_TITLE_MAX_CHARS = 40;
// 批量接地的最少目标数（单目标无需批量）
const MIN_BATCH_GROUND_TARGETS = 2;
// 批量接地模型未提供坐标约定说明时的兜底文案
const DEFAULT_COORD_FORMAT_HINT = 'Return coordinates normalized to 0-1000.';

/**
 * 包装 toolMap 中所有工具的 execute，记录"本步实际使用的工具调用序列"（仅统计，不改行为）。
 * ai/aiAct 步结束时若全部调用成功，则缓存完整调用序列（plan）。toolMap 的契约工具与
 * session 共享同一实例，就地改写 execute 即覆盖模型路径的工具调用。
 * @param {Map<string, object>} toolMap 工具名 → 工具实例
 * @returns {{ calls: Array<{ tool: string, params: object, ok: boolean }> }} 记账容器（每步开头清空 calls）
 */
function instrumentToolCalls(toolMap) {
  const ledger = { calls: [] };
  for (const tool of toolMap.values()) {
    const originalExecute = tool.execute.bind(tool);
    tool.execute = async (callId, params, ...rest) => {
      const result = await originalExecute(callId, params, ...rest);
      ledger.calls.push({ tool: tool.name, params, ok: result?.details ? result.details.ok !== false : true });
      return result;
    };
  }
  return ledger;
}

/**
 * 构造步骤的计划缓存键：用例身份 + 步骤序号/文本 + 设备序列号 + 应用版本。
 * @returns {(stepIndex: number, stepText: string) => string}
 */
function makePlanKeyOf({ caseObj, device, ctx }) {
  return (stepIndex, stepText) => planKey({
    caseId: caseObj.source || caseObj.name || 'case',
    stepIndex,
    stepText,
    serial: device.serial ?? 'unknown',
    appVersion: ctx.appVersion ?? 'unknown',
    platform: ctx.platform?.name ?? 'android',
  });
}

// captureCompressedScreen 已抽至 loop-primitives.js（顶部 import，行为不变）。

/**
 * 同屏批量视觉接地（性能）：一次看图为"当前步 + 后续连续引擎 tap 步"预取多个目标坐标，
 * 写入 device.vlmCache（键 tree.hash::target）。屏幕一变 hash 即变，预取坐标自动失效——
 * 跨转场无风险。触发时机：某 aiTap 引擎 MISS 进入 VLM 降级时顺带批量接地，
 * 后续步骤直接 vlmCacheHit，省掉每个目标一轮模型往返。
 * @returns {Promise<number>} 成功预取的目标数（任何前置条件不满足/失败均返回 0）
 */
async function batchGroundTargets({ ctx, device, steps, fromIndex, flags, modelCfg }) {
  if (!ctx.vlm || !ctx.chat || !device?.vlmCache) return 0;
  const targets = [];
  for (let scanIndex = fromIndex; scanIndex < steps.length && targets.length < LOCATE_DEGRADE_POLICY.batchGroundMaxTargets; scanIndex++) {
    const candidateStep = steps[scanIndex];
    if (candidateStep.type === 'sleep') continue; // sleep 不改屏幕，可跨过收集
    if (candidateStep.type !== 'aiTap' && candidateStep.type !== 'aiLongPress') break; // 遇改屏步骤即停
    const targetText = interpolate(candidateStep.text, ctx.vars);
    if (targetText && !targets.includes(targetText)) targets.push(targetText);
  }
  if (targets.length < MIN_BATCH_GROUND_TARGETS) return 0; // 单目标无需批量
  let tree;
  try { tree = await device.dumpTree(); } catch { return 0; }
  const screenSize = await device.screenSize().catch(() => null);
  if (!screenSize) return 0;
  const shot = await captureCompressedScreen(device, { maxWidth: BATCH_GROUND_IMAGE_MAX_WIDTH, quality: BATCH_GROUND_IMAGE_QUALITY });
  if (!shot) return 0;
  const { resolveStrategyForModel } = await import('../device/coord/registry.js');
  // family 未配置时按模型名推断兜底（与 locate 主链 createModel 同口径）
  const coordStrategy = resolveStrategyForModel(modelCfg.family, modelCfg.name);
  const formatHint = coordStrategy?.describeForPrompt?.() || DEFAULT_COORD_FORMAT_HINT;
  const targetList = targets.map((targetText, targetIndex) => `${targetIndex + 1}. ${targetText}`).join('\n');
  let rawReply;
  try {
    rawReply = await ctx.chat(
      `Locate EACH of the following UI elements on this screenshot. For each, reply one JSON object {"i": <number>, "bbox": [x1,y1,x2,y2]} using this convention: ${formatHint} If an element is NOT visible, use {"i": <number>, "bbox": null}. Reply with ONLY a JSON array of ${targets.length} objects. Targets:\n${targetList}`,
      { images: [{ data: shot.data, mimeType: shot.mimeType }] },
    );
  } catch { return 0; }
  const parsedItems = await parseBatchGroundReply(rawReply);
  if (!Array.isArray(parsedItems)) {
    if (!flags.quiet && rawReply) console.warn('[engine] 批量接地回复无法解析：' + String(rawReply).slice(0, UNPARSEABLE_REPLY_LOG_CHARS));
    return 0;
  }
  let seededCount = 0;
  for (const item of parsedItems) {
    const targetIndex = Number(item?.i) - 1;
    const bboxRaw = item?.bbox;
    // bbox 可为数组（JSON 形态）或字符串（编号行回退形态）；toPixels/toNumbers 两者都吃
    const bboxText = Array.isArray(bboxRaw) ? bboxRaw.join(' ') : (typeof bboxRaw === 'string' ? bboxRaw : null);
    if (targetIndex < 0 || targetIndex >= targets.length || bboxText == null) continue;
    if (!/\d/.test(bboxText)) continue; // NOT_FOUND / 无坐标
    // 模型看到的是压缩图（maxWidth=720），绝对像素族回的是压缩图坐标——
    // 先在压缩图值域换算，再按 设备/压缩图 比例还原（与 locate.js runVlmFallback 同款）。
    const preparedSize = shot.width > 0 && shot.height > 0 ? { w: shot.width, h: shot.height } : screenSize;
    const converted = coordStrategy?.toPixels?.(bboxText, preparedSize);
    if (converted?.bounds || converted?.center) {
      const rescaleX = screenSize.w / preparedSize.w;
      const rescaleY = screenSize.h / preparedSize.h;
      if (rescaleX !== 1 || rescaleY !== 1) {
        if (converted.bounds) converted.bounds = converted.bounds.map((value, index) => Math.round(value * (index % 2 === 0 ? rescaleX : rescaleY)));
        if (converted.center) converted.center = [Math.round(converted.center[0] * rescaleX), Math.round(converted.center[1] * rescaleY)];
        const [cx, cy] = converted.center ?? [];
        converted.inScreen = cx != null && cx >= -1 && cy >= -1 && cx <= screenSize.w + 1 && cy <= screenSize.h + 1;
      }
    }
    if (!converted?.bounds || !converted.inScreen) continue;
    const identity = { text: '', contentDesc: targets[targetIndex], resourceId: '', cls: '', clickable: null };
    device.vlmCache.set(`${tree.hash}::${targets[targetIndex]}`, { bounds: converted.bounds, center: converted.center, identity });
    seededCount++;
  }
  if (seededCount && !flags.quiet) console.warn(`[engine] 批量视觉接地：一次看图预取 ${seededCount}/${targets.length} 个目标坐标`);
  return seededCount;
}

/**
 * 宽容解析批量接地的模型回复：标准 JSON 数组、包一层对象（{results:[...]}）、
 * 或编号行列表（"N. x1 y1 x2 y2" / "N: [x1,y1,x2,y2]"）三种形态都接受。
 * @param {*} rawReply 模型原始回复
 * @returns {Promise<Array | null>} 解析出的条目数组；无法解析返回 null
 */
async function parseBatchGroundReply(rawReply) {
  let items = null;
  try {
    const { repairJson } = await import('../tools/ai.js');
    items = repairJson(rawReply);
  } catch { items = null; }
  if (items && !Array.isArray(items) && typeof items === 'object') {
    items = items.results ?? items.list ?? items.items ?? items.bboxes ?? null;
  }
  if (!Array.isArray(items) && typeof rawReply === 'string' && /\d/.test(rawReply)) {
    // 编号行回退：每行 "N. x1 y1 x2 y2" 或 "N: [x1,y1,x2,y2]"
    const lineItems = [];
    for (const line of rawReply.split(/\r?\n/)) {
      const trimmed = line.trim();
      const match = /^(\d+)[.):、](.*)$/.exec(trimmed);
      if (match) lineItems.push({ i: Number(match[1]), bbox: match[2].trim() });
    }
    if (lineItems.length) items = lineItems;
  }
  return Array.isArray(items) ? items : null;
}

/**
 * 解析步骤上下文窗口配置（docs/CONTEXT-COMPRESSION-RESEARCH.md）：
 * 优先级 CLI > YAML 顶层 context: > 默认 3。'all'/'全部' = 不折叠（保留全部历史步原文）。
 * 非法值（<1 / 非整数 / 缺值）打告警并回退。
 * @returns {number} 保留的"有内容步"数（Infinity = 不折叠）
 */
function resolveContextKeepSteps({ flags, caseObj }) {
  const rawConfig = flags['context-steps'] ?? caseObj.context ?? DEFAULT_CONTEXT_KEEP_STEPS;
  const keepAll = /^(all|全部)$/i.test(String(rawConfig).trim());
  const numericConfig = Number(rawConfig);
  const keepSteps = keepAll ? Infinity : (Number.isFinite(numericConfig) ? Math.max(1, Math.trunc(numericConfig)) : DEFAULT_CONTEXT_KEEP_STEPS);
  if (!keepAll && Number.isFinite(numericConfig) && numericConfig < 1) console.warn(`[warn] --context-steps ${rawConfig} 非法（<1），已回退 ${DEFAULT_CONTEXT_KEEP_STEPS}`);
  if (!keepAll && Number.isFinite(numericConfig) && !Number.isInteger(numericConfig)) console.warn(`[warn] --context-steps ${rawConfig} 非整数，已取整为 ${keepSteps}`);
  if (flags['context-steps'] === true) console.warn(`[warn] --context-steps 需要一个值（n 或 all），已回退 ${DEFAULT_CONTEXT_KEEP_STEPS}`);
  return keepSteps;
}

/**
 * SDK 消息数组双路径兼容读取器（旧版 SDK 挂 session.messages）：取不到时 delta 记账为 0，
 * 首次取不到须有告警（只告警一次）。治理执行已迁 governor（读投影），本读取器只服务
 * 步间 delta 记账；每步 finally 治理后 refreshContext 把投影同步回 state.messages，
 * 记账与请求侧视图一致。
 * @returns {() => Array | null} 读取当前会话消息数组的函数
 */
function makeMessagesReader(session) {
  let warnedOnce = false;
  return () => {
    const messages = session?.agent?.state?.messages ?? session?.messages ?? null;
    if (!Array.isArray(messages) && !warnedOnce) {
      warnedOnce = true;
      console.warn('[warn] 未取到会话消息数组（SDK 路径变更？），步骤 delta 记账本轮全部跳过');
    }
    return Array.isArray(messages) ? messages : null;
  };
}

/**
 * sleep 步：纯等待指定秒数，记 ok 步并补终态取证截图。
 */
async function executeSleepStep({ step, ctx, recorder, attachStepShot, runDeadline }) {
  const handle = recorder.startStep('sleep', `${step.seconds}s`, ctx.currentStepIndex);
  const { interruptibleSleep } = await import('../device/poll.js');
  const durationMs = (step.seconds || 0) * 1000;
  const completed = await interruptibleSleep(durationMs, () => runDeadline && Date.now() > runDeadline);
  handle.end({ result: completed ? 'ok' : 'interrupted' });
  attachStepShot(handle.index);
}

/**
 * net 步：切网前先记账（§2.6，收尾/中断时据此还原档位），再切换网络档位并记事件。
 * 记账失败打告警并登记回滚项，但不阻断切网本身。
 * @returns {Promise<boolean>} 本步是否失败（切网 ok:false；失败必须反映到终态）
 */
async function executeNetStep({ step, ctx, device, recorder }) {
  const handle = recorder.startStep('net', step.profile, ctx.currentStepIndex);
  try {
    const { recordNetMutation } = await import('../state-mutations.js');
    await recordNetMutation(ctx, device, step.profile);
  } catch (error) {
    console.warn(`[warn] 切网记账失败（${error.message}）：设备可能无法自动还原档位`);
    try { recorder?.addRollback?.({ stepIndex: ctx.currentStepIndex ?? null, reason: `切网记账失败：${error.message}`, recovered: false }); } catch { /* ignore */ }
  }
  const netResult = await device.netSetProfile(step.profile);
  if (!netResult.ok && ctx.stateMutations?.length) {
    // 切换失败（含 web 恒 ok:false 预期降级）：网络状态未变，撤销记账，
    // 避免收尾 restoreNetwork 对无档位平台报「网络还原失败」误导（与 tools/env.js 同口径）。
    ctx.stateMutations.pop();
  }
  if (netResult.ok) recorder.addNetworkEvent({ at: Date.now() - ctx.runStartMs, profile: step.profile });
  handle.end({ result: netResult.ok ? 'ok' : 'failed', error: netResult.ok ? null : (netResult.error || 'net 命令失败') });
  return !netResult.ok;
}

/**
 * 对引擎步的全部字符串字段做 ${var} 运行期插值（rows/tap/until 等字段里的变量引用同样生效，
 * 否则会原样进 selector 静默 MISS）。返回浅拷贝，不改原步骤对象。
 */
function interpolateEngineStep(step, vars) {
  const interpolated = { ...step };
  for (const fieldName of Object.keys(interpolated)) {
    if (typeof interpolated[fieldName] === 'string') interpolated[fieldName] = interpolate(interpolated[fieldName], vars);
  }
  return interpolated;
}

/**
 * 判定引擎步结果是否为"定位 MISS"（可进入视觉降级链）。
 * 注意 locateMiss 把标记放在 details.code（details.error 可能为 undefined）。
 */
function isLocateMissResult(details) {
  const missText = `${details.code ?? ''} ${details.error ?? ''}`;
  return details.ok === false && /LOCATE_MISS|未找到目标/i.test(missText);
}

/**
 * 点击前后截屏比对，给「VLM 接地是否真的生效」留证据（只记 engineLog.verified，不改终态）。
 * screenSignature 排除状态栏（上下各跳 6%）+ 等距采样，避免时钟/通知/动画导致裸
 * Buffer.equals 恒 true。decodePng 对非 PNG 抛错 → verified=null（不臆断）。
 * @returns {Promise<boolean | null>} true=画面有变化；false=无变化；null=证据不可用
 */
async function verifyScreenChanged(device, beforeShot) {
  if (!beforeShot) return null;
  try {
    const afterShot = await device.screencap();
    const beforeBuffer = beforeShot.buffer ?? beforeShot;
    const afterBuffer = afterShot.buffer ?? afterShot;
    return Buffer.isBuffer(beforeBuffer) && Buffer.isBuffer(afterBuffer)
      ? screenSignature(beforeBuffer) !== screenSignature(afterBuffer)
      : null;
  } catch { return null; /* 截图不可用或解码失败不臆断 */ }
}

/**
 * VLM 接地成功后的确定性动作执行：long_press → device.longPress（durationMs 缺省
 * DEFAULT_LONG_PRESS_DURATION_MS），其余（tap）→ device.tap。
 * @returns {Promise<object | undefined>} 设备动作结果（ok/error…）
 */
async function performGroundedAction({ device, call, bounds, step }) {
  if (call.tool === 'long_press') {
    return device.longPress(bounds, Number(step.durationMs) || DEFAULT_LONG_PRESS_DURATION_MS);
  }
  return device.tap(bounds);
}

/**
 * LOCATE_MISS 一级降级：VLM 视觉接地（确定性：截图→坐标→family 策略转像素→tap/longPress），
 * 并记录点击前后画面差异证据。成功时撤销**本步**的失败标记（不能抹掉更早步骤的失败）。
 * @returns {Promise<{ handled: boolean, engineFailed: boolean }>}
 *   handled=true 表示本步已由 VLM 降级收尾（无论成败），主循环应 continue；
 *   handled=false 表示 VLM 未产出可用坐标，落 agent 轮降级。
 */
async function attemptVlmFallback({ ctx, device, step, interpStep, call, stepIndex, engineFailedBefore, flags }) {
  try {
    const locateResult = await device.locate(interpStep.text ?? step.text, { vlm: ctx.vlm });
    if (locateResult?.ok && (locateResult.bounds || locateResult.center)) {
      // 点击前截屏：点击后比对像素留证据（画面变化≠点对了，不能当硬门槛）
      let beforeShot = null;
      try { beforeShot = await device.screencap(); } catch { /* 取图失败跳过校验 */ }
      // point 模式（DeepSeek/Kimi 等 family）只返回 center；tap/longPress 都接受 [x,y]。
      const point = locateResult.bounds ?? locateResult.center;
      const actionResult = await performGroundedAction({ device, call, bounds: point, step });
      const verified = await verifyScreenChanged(device, beforeShot);
      ctx.engineLog.push({ step: stepIndex, type: step.type + '+vlm-fallback', tool: call.tool, ok: actionResult?.ok !== false, error: actionResult?.error ?? null, verified });
      // VLM 降级成功 = 本步最终完成，只撤销本步的失败标记；降级仍失败则保留（终态判 fail）
      const engineFailed = actionResult?.ok !== false ? engineFailedBefore : true;
      if (!flags.quiet) console.warn('[engine] ' + step.type + ' 引擎 MISS → VLM 接地 ' + (actionResult?.ok !== false ? '成功' : '失败') + (verified === false ? '（点击前后画面无变化）' : ''));
      return { handled: true, engineFailed };
    }
  } catch { /* VLM 失败 → 落 agent 轮降级 */ }
  return { handled: false, engineFailed: true };
}

/**
 * LOCATE_MISS 二级降级：花**一轮** agent 往返让模型看屏接地并点击（随 prompt 附当前屏
 * 压缩图，免模型再花一轮调 screen）。如实记录降级结果：只算 engineStepsBefore 起算范围内
 * result==='ok' 的动作类工具步（不过滤会把引擎自身那条失败步误当"模型完成了动作"）。
 * @returns {Promise<boolean>} 更新后的 engineFailed（有成功动作步则只撤销本步标记）
 */
async function runAgentVisualFallback({ ctx, device, session, recorder, step, call, stepIndex, engineStepsBefore, engineFailedBefore, flags, foldForGateway }) {
  const verb = call.tool === 'long_press' ? '长按' : '点击';
  if (!flags.quiet) console.warn(`[engine] ${step.type} 定位失败，降级一轮视觉接地`);
  const fallbackShot = await captureCompressedScreen(device, { maxWidth: PROMPT_IMAGE_MAX_WIDTH, quality: PROMPT_IMAGE_QUALITY });
  const fallbackImages = fallbackShot ? [{ type: 'image', data: fallbackShot.data, mimeType: fallbackShot.mimeType }] : [];
  foldForGateway(); // 步内追加 prompt：先折叠 role:tool 历史（网关 400 防护）
  await session.prompt(
    `引擎定位失败，改用视觉接地：请在随附截屏对应的当前屏幕上找到并${verb}以下目标。**必须调用 ${call.tool} 工具完成${verb}**——只调 locate/uitree 查看不算完成本步。只这一次操作，做完即止，不要滚动/返回/做其它事：${step.text}\n若确实找不到，回复"未找到"并说明原因。`,
    { images: fallbackImages },
  );
  assertModelOk(session);
  const acted = recorder.stepsSince(engineStepsBefore)
    .some((recordedStep) => REPLAY_ACTION_TYPES.includes(recordedStep.type) && recordedStep.result === 'ok');
  ctx.engineLog.push({ step: stepIndex, type: `${step.type}+visual-fallback`, tool: 'agent', ok: acted, error: acted ? null : '降级轮未产生成功的动作步' });
  // 有动作步 = 降级完成本步，只撤销本步的失败标记；无动作步 = 降级后仍失败，终态判 fail
  return acted ? engineFailedBefore : true;
}

/**
 * LOCATE_MISS 降级链编排：waitIdle（busy 态等树稳定）→ batchGround（同屏批量预取）→
 * VLM 单目标接地 → agent 视觉轮。树不可用/槽冲突时 waitIdle 与 batchGround 内部同样是
 * fresh dump，必超时空耗——跳过它们直接视觉接地；普通 MISS 仍走原等待
 * （等 idle 后目标回到 a11y 树是有效补救）。
 * @param {string | null} locateCode 结构化定位失败原因（details.locateCode 透传）
 * @returns {Promise<boolean>} 更新后的 engineFailed
 */
async function handleLocateMissDegrade({ ctx, device, session, recorder, steps, step, interpStep, call, stepIndex, locateCode, engineStepsBefore, engineFailedBefore, flags, modelCfg, foldForGateway }) {
  const treeUnavailable = locateCode === 'TREE_UNAVAILABLE' || locateCode === 'SIZE_UNAVAILABLE';
  // MISS 后直接走 VLM 视觉接地，不再 waitIdle。
  // VLM 看截图不需要 a11y 树稳定；等树是纯浪费（实测 15-90s 空耗）。
  // 如果目标在屏幕上可见，VLM 就能定位；不可见则等再久也没用。
  if (ctx.vlm) {
    // 批量预取仅在树可用时执行（依赖 tree.hash 做缓存键）
    if (!treeUnavailable) {
      try { await batchGroundTargets({ ctx, device, steps, fromIndex: stepIndex, flags, modelCfg }); } catch { /* 批量失败不阻断单目标降级 */ }
    }
    const vlmOutcome = await attemptVlmFallback({ ctx, device, step, interpStep, call, stepIndex, engineFailedBefore, flags });
    if (vlmOutcome.handled) return vlmOutcome.engineFailed;
  }
  // VLM 失败或无 VLM：一轮 agent 视觉接地往返
  return runAgentVisualFallback({ ctx, device, session, recorder, step, call, stepIndex, engineStepsBefore, engineFailedBefore, flags, foldForGateway });
}

/**
 * 引擎直执行步骤（§2.4 混合执行）：aiTap/aiInput/aiLongPress/aiKeyboardPress/aiScroll/
 * launch/terminate 直接调对应工具（复用工具层记账），不经 agent 选工具——0 轮模型往返。
 * 结果**不进 session**（那会多一轮 LLM 请求）；记录到 ctx.engineLog 供 run 内排查。
 * 定位 MISS 时进入降级链（handleLocateMissDegrade）。
 * @returns {Promise<{ handled: boolean, engineFailed: boolean }>}
 *   handled=false 表示该步不是引擎步（或找不到工具且无 call），交回主循环走 agent 路径。
 */
async function executeEngineStep({ ctx, device, session, recorder, toolMap, steps, step, stepIndex, caseObj, flags, modelCfg, engineFailed, foldForGateway }) {
  if (!(ENGINE_TYPES.has(step.type) || COORD_TYPES.has(step.type))) {
    return { handled: false, engineFailed };
  }
  // 坐标步运行期门控（装载期已按 YAML allowCoords 拒绝过；此处兜住 --allow-coords 与
  // 手改 caseObj 的路径）：未开启则拒绝执行，绝不让坐标点击"悄悄发生/悄悄不发生"。
  if (COORD_TYPES.has(step.type) && !(caseObj.allowCoords || flags['allow-coords'])) {
    const message = `坐标步骤 ${step.type}: { x: ${step.x}, y: ${step.y} } 被拒绝执行：未开启 allowCoords（用例顶层加 allowCoords: true，或传 --allow-coords）`;
    console.warn(`[warn] ${message}`);
    const handle = recorder.startStep(step.type, `(${step.x},${step.y})`, ctx.currentStepIndex);
    handle.end({ result: 'failed', error: message });
    // 报告取证截图由调用方补（attachStepShot 属主循环装配）。
    // 被拒绝执行 = 本步未完成，与 aiWaitFor/net 失败同口径置 engineFailed——
    // 否则零断言用例里坐标步被拒仍判 pass（假通过）。
    return { handled: true, engineFailed: true, rejectedCoordHandleIndex: handle.index };
  }
  const interpStep = interpolateEngineStep(step, ctx.vars);
  const call = buildToolCall(interpStep);
  if (!call) return { handled: false, engineFailed };
  const tool = toolMap.get(call.tool);
  if (!tool) {
    console.warn(`[warn] 引擎步骤 ${step.type} 找不到工具 ${call.tool}`);
    return { handled: false, engineFailed };
  }
  // engineStepsBefore：本步执行前的记账步数，视觉降级轮据此判断模型是否真调了动作工具。
  // engineFailedBefore：进入本步前已有的失败标记——降级成功只撤销**本步**的标记，
  // 不能把更早步骤的失败一并抹掉（否则前面引擎步失败的 run 又恒 pass）。
  const engineStepsBefore = recorder.stepCount;
  const engineFailedBefore = engineFailed;
  const result = await tool.execute(`engine-${stepIndex}`, call.params, null, null, {});
  const details = result?.details ?? {};
  ctx.engineLog.push({ step: stepIndex, type: step.type, tool: call.tool, ok: details.ok !== false, error: details.error ?? null });
  if (details.ok === false) console.warn(`[engine] ${step.type}「${step.text ?? ''}」失败：${details.error || ''}`);
  // 引擎步失败（含降级后仍失败）必须影响终态——零断言用例的 exit 0 不代表任务完成
  let nextEngineFailed = details.ok === false ? true : engineFailed;
  const isLocateMiss = isLocateMissResult(details);
  const isTapFamily = call.tool === 'tap' || call.tool === 'long_press';
  if (isLocateMiss && isTapFamily) {
    nextEngineFailed = await handleLocateMissDegrade({
      ctx, device, session, recorder, steps, step, interpStep, call, stepIndex,
      locateCode: details.locateCode ?? null,
      engineStepsBefore, engineFailedBefore, engineFailed: nextEngineFailed,
      flags, modelCfg, foldForGateway,
    });
  }
  return { handled: true, engineFailed: nextEngineFailed };
}

// 单次 waitForElement 预算上限：避免一次 dump 烧掉全部 timeout
const ELEMENT_WAIT_SLICE_MS = 5_000;
// NOT_VISIBLE 后重试前的等待：给 UI 渲染时间
const VISUAL_CONFIRM_RETRY_DELAY_MS = 2_000;

/**
 * aiWaitFor 的"等具体元素出现"路径：WebView 壳 App（uni-app 等）会把未打开的页面预渲染进
 * accessibility 树（bounds 在屏内但不可见）→ 树等待误报 appeared。命中节点在 WebView
 * 容器内时加视觉确认（附截图问模型目标是否真可见），最多 3 轮。
 *
 * 通用优化：
 * - 单次 waitForElement 预算上限 ELEMENT_WAIT_SLICE_MS（5s），避免一次 dump 烧掉全部 timeout
 * - NOT_VISIBLE 后等待 VISUAL_CONFIRM_RETRY_DELAY_MS（2s）再重试，给 UI 渲染时间
 * - 非 WebView 元素首次命中即放行，不做视觉确认
 *
 * @returns {Promise<{ confirmed: boolean, confirmRounds: number, lastWaitResult: object | undefined }>}
 */
async function waitForElementWithVisualConfirm({ device, session, selector, timeoutMs, foldForGateway }) {
  const startTime = Date.now();
  let confirmed = false;
  let confirmRounds = 0;
  let lastWaitResult;
  while (Date.now() - startTime < timeoutMs) {
    // 单次等待预算取 min(剩余总预算, 切片上限)，防止一次 dump 阻塞耗尽全部 timeout
    const remaining = timeoutMs - (Date.now() - startTime);
    const sliceBudget = Math.max(MIN_ELEMENT_WAIT_MS, Math.min(ELEMENT_WAIT_SLICE_MS, remaining));
    lastWaitResult = await device.waitForElement(selector, { timeoutMs: sliceBudget });
    if (!lastWaitResult?.appeared) {
      // 未出现：若总预算未尽则继续循环（下一轮 slice），否则退出
      if (Date.now() - startTime >= timeoutMs) break;
      continue;
    }
    // 非 WebView 元素：树命中即可信，直接放行
    if (!lastWaitResult.inWebView) { confirmed = true; break; }
    // WebView 元素：视觉确认（最多 MAX_VISUAL_CONFIRM_ROUNDS 轮）
    // 轮数耗尽后不立即判死，再做一次限时树复核（冷启动渲染可能刚好在窗口边缘完成）
    if (confirmRounds >= MAX_VISUAL_CONFIRM_ROUNDS) {
      const recheck = await device.waitForElement(selector, { timeoutMs: Math.min(3_000, Math.max(500, timeoutMs - (Date.now() - startTime))) });
      if (recheck?.appeared && !recheck.inWebView) { confirmed = true; }
      break;
    }
    confirmRounds++;
    const confirmShot = await captureCompressedScreen(device, { maxWidth: PROMPT_IMAGE_MAX_WIDTH, quality: PROMPT_IMAGE_QUALITY });
    if (!confirmShot) { confirmed = true; break; }
    const confirmImages = [{ type: 'image', data: confirmShot.data, mimeType: confirmShot.mimeType }];
    foldForGateway();
    await session.prompt(
      `视觉确认（不要调用任何工具）：随附截屏中，目标元素「${selector}」当前是否真实可见？若可见回复 VISIBLE；若不可见（隐藏层/未打开的页面/不在屏上）回复 NOT_VISIBLE。只回复这一个词。`,
      { images: confirmImages },
    );
    assertModelOk(session);
    let answerText = lastAssistantText(session);
    if (!answerText) {
      foldForGateway();
      await session.prompt('只回复一个词：VISIBLE 或 NOT_VISIBLE。', { images: confirmImages });
      assertModelOk(session);
      answerText = lastAssistantText(session);
    }
    // 空响应/只调工具（无文本）不是「可见」的证据——不得判 confirmed，
    // 按未确认处理进入下一轮重试（预算耗尽则 failed）。
    if (!answerText) {
      if (Date.now() - startTime >= timeoutMs) break;
      await new Promise((resolve) => setTimeout(resolve, VISUAL_CONFIRM_RETRY_DELAY_MS));
      continue;
    }
    const explicitNo = /(NOT_VISIBLE|不可见|未见|未出现|不存在|隐藏|预渲染)/i.test(answerText);
    if (!explicitNo) { confirmed = true; break; }
    // NOT_VISIBLE：等待一段时间让 UI 完成渲染，再进入下一轮 slice
    if (Date.now() - startTime >= timeoutMs) break;
    await new Promise((resolve) => setTimeout(resolve, VISUAL_CONFIRM_RETRY_DELAY_MS));
  }
  return { confirmed, confirmRounds, lastWaitResult };
}

/**
 * aiWaitFor 步（§21）：优先树模式快速完成，失败立刻 VLM 截图判定。
 * - 有 selector → waitForElementWithVisualConfirm（切片5s + 视觉确认）
 * - 无 selector → 先短等树稳定(3s)，再截图+VLM 轮询判定目标是否可见（替代盲等 waitIdle 90s）
 * @returns {Promise<boolean>} 本步是否失败（等待失败必须反映到终态，不能只写记账）
 */
async function handleAiWaitFor({ step, stepText, ctx, device, session, recorder, flags, attachStepShot, foldForGateway, platform = null }) {
  const handle = recorder.startStep('aiWaitFor', stepText ? stepText.slice(0, STEP_TITLE_MAX_CHARS) : '', ctx.currentStepIndex);
  try {
    const timeoutMs = Number(step.timeout) || DEFAULT_WAIT_TIMEOUT_MS;
    const quietLevel = step.quiet != null ? Number(step.quiet) : DEFAULT_WAIT_QUIET;
    const explicitSelector = (step.selector && String(step.selector).trim())
      ? (waitSelectorFromText(String(step.selector)) || String(step.selector).trim())
      : null;
    // 从散文抽出的 selector 只是启发式猜测（「等待登录完成」会抽出「登录」，
    // 它其实是状态描述而非元素），等不到时要回落**语义判定**，不能直接判失败。
    const heuristicSelector = explicitSelector ? null : waitSelectorFromText(stepText);
    let failed;
    const startedAt = Date.now();
    const remainingMs = () => Math.max(0, timeoutMs - (Date.now() - startedAt));
    // Web 条件确认（确定性树证据，不烧 token）：
    // 「页面稳定」不等于「条件成立」——登录失败页、错误弹窗页同样稳定。因此不再用
    // 稳定冒充成立，而是把条件里的**可见证据**拿到树里核对：
    //   - 引号短语（「登录成功」）或 ≤8 字中文关键词命中 text/contentDesc/placeholder
    //   - 否定/消失类条件（消失/关闭/不可见/移除）要求关键词在树里**不存在**
    // 关键词抽不出（纯状态描述、无字面证据）时，返回 inconclusive（null），
    // 交给上层判「未能确认」，而不是误判通过。
    const webEvidenceCheck = async () => {
      let tree;
      try { tree = await device.dumpTree({ fresh: true }); } catch { return null; }
      const flat = flattenNodes(tree?.nodes);
      const hay = (n) => `${n.text ?? ''} ${n.contentDesc ?? ''} ${n.placeholder ?? ''}`;
      const text = String(stepText ?? '');
      const quoted = [...text.matchAll(/[「」""'''"']([^「」""'''"']{2,10})[「」""'''"']/g)].map((m) => m[1].trim()).filter(Boolean);
      // 状态/动词词尾：循环剥到不再匹配（「搜索结果加载完成」→「搜索结果」）。
      // 只剥尾部一个词会留下「页面加载」这种树里永远不存在的描述性短语 → 假失败。
      // 剥空说明整词都是状态描述（「页面加载完成」），无字面证据 → filter 掉，
      // 最终 keywords 为空即判「未确认」，比拿原词硬匹配更诚实。
      const STATE_TAIL_RE = /(出现|加载|显示|可见|完成|就绪|成功|失败|如下|页面|界面)$/;
      const stripTail = (w) => {
        let s = w;
        for (let i = 0; i < 4 && STATE_TAIL_RE.test(s); i++) s = s.replace(STATE_TAIL_RE, '');
        return s;
      };
      // 否定类动词：「弹窗关闭」整串去树里找永远找不到 → misses===keywords → 误判条件成立。
      // 必须剥掉动词只留主语（弹窗），判「主语是否还在」。
      const NEGATIVE_VERB_RE = /消失|不见|隐藏|关闭|移除|不可见|不存在/;
      const negative = NEGATIVE_VERB_RE.test(text);
      const unquoted = text.replace(/[「」""'''"'，。？！、：；\s]/g, ' ').split(/\s+/)
        .map((w) => w.replace(/^(等待|等)/, ''))
        .map((w) => (negative ? w.replace(new RegExp(`${NEGATIVE_VERB_RE.source}$`), '') : stripTail(w)))
        .filter((w) => w.length >= 2 && w.length <= 8);
      const keywords = quoted.length ? quoted : unquoted;
      const present = (kw) => flat.some((n) => hay(n).includes(kw));
      const hits = keywords.filter(present);
      const misses = keywords.filter((kw) => !present(kw));
      if (!keywords.length) return null; // 无字面证据：无法确定性确认
      if (negative) {
        // 主语仍在树里 → 条件确定未成立。
        if (hits.length) return { ok: false, evidence: { keywords, hits, misses } };
        // 主语不在树里：引号短语是高置信字面证据（消失了即成立）；启发式关键词则无法区分
        // 「真消失了」与「主语压根不是字面文本」（如「弹窗」不在树里，弹窗文本是「确认删除」）
        // → 判未确认，绝不假通过。
        if (!quoted.length) return null;
        return { ok: true, evidence: { keywords, hits, misses } };
      }
      // 正向类：命中且树里无失败标志才算成立。
      // 「等待登录完成」在登录失败页同样命中「登录」→ 假通过；失败页必有错误类文案，
      // 用它一票否决。步骤本身就在等失败提示时（expectsFailure）不启用否决。
      const expectsFailure = /失败|错误|异常|无效/.test(text);
      const failureMarked = !expectsFailure && flat.some((n) => /错误|失败|异常|不正确|无效/.test(hay(n)));
      if (hits.length > 0 && failureMarked) return { ok: false, evidence: { keywords, hits, misses, failureMarked: true } };
      // 正向类：至少一个关键词出现 → 成立（保留既有「命中即可信」口径，避免整句匹配过严）
      return { ok: hits.length > 0, evidence: { keywords, hits, misses } };
    };
    if (explicitSelector) {
      const { confirmed, confirmRounds } = await waitForElementWithVisualConfirm({ device, session, selector: explicitSelector, timeoutMs, foldForGateway });
      failed = !confirmed;
      handle.end({ result: confirmed ? 'ok' : 'failed' });
      attachStepShot(handle.index);
      if (!confirmed && !flags.quiet) console.warn(`[warn] aiWaitFor「${stepText}」未见真实可见元素（${explicitSelector}，视觉确认 ${confirmRounds} 轮）`);
    } else if (heuristicSelector) {
      // 猜测 selector 只分 40% 预算：猜错（「等登录完成」抽成「登录」）后走语义判定。
      const guessBudget = Math.min(timeoutMs, Math.round(timeoutMs * 0.4));
      const { confirmed } = await waitForElementWithVisualConfirm({ device, session, selector: heuristicSelector, timeoutMs: guessBudget, foldForGateway });
      let ok = confirmed;
      if (!ok) {
        if (platform?.name === 'web') {
          // Web：用树证据核对条件，绝不以「页面稳定」冒充成立。轮询到预算耗尽或证据成立。
          const deadline = Date.now() + remainingMs();
          let verdict = null;
          do {
            verdict = await webEvidenceCheck();
            if (verdict?.ok) { ok = true; break; }
            await sleep(Math.min(500, Math.max(120, Math.round(MIN_ELEMENT_WAIT_MS / 3))));
            try { device.invalidateCache?.(); } catch { /* 忽略 */ }
          } while (Date.now() < deadline);
          // 树里既无关键词证据、又非确定的「不成立」（inconclusive）→ 单独标未确认，不冒充通过。
          if (!ok && verdict === null) {
            if (!flags.quiet) console.warn(`[warn] aiWaitFor「${stepText}」无字面证据可在树中核对，判未确认`);
          } else if (!ok && !flags.quiet) {
            console.warn(`[warn] aiWaitFor「${stepText}」条件证据未出现（web 树判定，关键词 ${JSON.stringify(verdict?.evidence?.misses ?? [])} 未命中）`);
          }
        } else {
          const restBudget = Math.max(MIN_ELEMENT_WAIT_MS, timeoutMs - guessBudget);
          ok = await waitForWithVlmFallback({ stepText, device, session, timeoutMs: restBudget, foldForGateway, flags });
          if (!ok && !flags.quiet) console.warn(`[warn] aiWaitFor「${stepText}」元素「${heuristicSelector}」与 VLM 判定均未满足`);
        }
      }
      failed = !ok;
      handle.end({ result: ok ? 'ok' : 'failed' });
      attachStepShot(handle.index);
    } else if (platform?.name === 'web') {
      // web 无 selector：同样以**树证据**核对条件，不以「页面稳定」冒充通过。
      // 轮询期间失效树缓存（TTL 4s），否则会一直读同一棵旧树。
      const deadline = Date.now() + timeoutMs;
      let ok = false;
      let verdict = null;
      do {
        verdict = await webEvidenceCheck();
        if (verdict?.ok) { ok = true; break; }
        await sleep(Math.min(500, Math.max(120, Math.round(MIN_ELEMENT_WAIT_MS / 3))));
        try { device.invalidateCache?.(); } catch { /* 忽略 */ }
      } while (Date.now() < deadline);
      failed = !ok;
      handle.end({ result: ok ? 'ok' : 'failed' });
      attachStepShot(handle.index);
      if (!ok && !flags.quiet) {
        if (verdict === null) console.warn(`[warn] aiWaitFor「${stepText}」无字面证据可在树中核对，判未确认（web 树判定）`);
        else console.warn(`[warn] aiWaitFor「${stepText}」条件证据在预算内未出现（web 树判定）`);
      }
    } else {
      // 无 selector：先短等树稳定（最多 3s），再 VLM 截图轮询判定
      const confirmed = await waitForWithVlmFallback({ stepText, device, session, timeoutMs, foldForGateway, flags });
      failed = !confirmed;
      handle.end({ result: failed ? 'failed' : 'ok' });
      attachStepShot(handle.index);
      if (failed && !flags.quiet) console.warn(`[warn] aiWaitFor「${stepText}」VLM 判定超时未满足`);
    }
    return failed;
  } catch (error) {
    // 等待期间辅助函数里的模型调用可能抛错（如 assertModelOk）→ 以 error 收口，不能留 unfinished 步骤
    try { handle.end({ result: 'error', error: String(error?.message ?? error) }); } catch { /* 已收口 */ }
    throw error;
  }
}

// VLM 截图轮询的轮间间隔
const VLM_WAIT_POLL_INTERVAL_MS = 2_000;
// 轮询前给页面的短暂树稳定窗口
const VLM_WAIT_INITIAL_IDLE_MS = 3_000;
// 树兜底预算：uia2 健康屏 0.2-0.6s，legacy 健康 ~2s；2.5s 留余量防孤儿
const TREE_FALLBACK_BUDGET_MS = 2_500;

/**
 * 无 selector 时的 aiWaitFor 降级路径：树稳定快检 + VLM 截图轮询。
 * 规则：优先树模式快速完成，失败立刻 VLM 截图解决。
 * - 先 waitIdle({quiet:1, timeoutMs:3000}) 给页面一个短暂稳定窗口
 * - 然后每轮截图问模型"条件是否满足"，满足即返回；轮间 sleep 2s
 * - 总时间受 timeoutMs 约束，单轮 VLM prompt 通常 1-3s
 */
async function waitForWithVlmFallback({ stepText, device, session, timeoutMs, foldForGateway, flags }) {
  const startTime = Date.now();
  // Phase 1: 短等树稳定（给弹窗/转场一个渲染窗口）
  try { await device.waitIdle({ quiet: 1, timeoutMs: VLM_WAIT_INITIAL_IDLE_MS }); } catch { /* 不阻断 */ }
  // Phase 2: VLM 截图轮询
  while (Date.now() - startTime < timeoutMs) {
    const shot = await captureCompressedScreen(device, { maxWidth: PROMPT_IMAGE_MAX_WIDTH, quality: PROMPT_IMAGE_QUALITY });
    if (!shot) {
      // 截图失败：尝试树判定兜底（仅正向出现类条件，否定/消失类不启用防误判）
      const isPositiveCondition = /出现|显示|可见|存在|加载完成|弹出/.test(stepText) && !/消失|不见|隐藏|关闭|移除/.test(stepText);
      if (isPositiveCondition) {
        try {
          const tree = await device.dumpTree({ fresh: true, timeoutMs: TREE_FALLBACK_BUDGET_MS });
          const flat = flattenNodes(tree?.nodes);
          // 提取引号内短语 + 中文关键词（≤8字才做匹配，整句不做 includes 防误判）
          const quoted = [...stepText.matchAll(/[「」""'''"']([^「」""'''"']{2,8})[「」""'''"']/g)].map(m => m[1]);
          const keywords = quoted.length ? quoted : stepText.replace(/[「」""'''"'，。？！、\s]/g, ' ').split(/\s+/).filter(w => w.length >= 2 && w.length <= 8);
          const found = keywords.length > 0 && keywords.some(kw => flat.some(n => String(n.text || n.contentDesc || '').includes(kw)));
          if (found) return true;
        } catch { /* 树也不可用，继续下一轮 */ }
      }
      await new Promise((r) => setTimeout(r, VLM_WAIT_POLL_INTERVAL_MS));
      continue;
    }
    const images = [{ type: 'image', data: shot.data, mimeType: shot.mimeType }];
    foldForGateway();
    await session.prompt(
      `视觉判定（不要调用任何工具）：随附截屏中，以下条件是否已满足？「${stepText}」\n若已满足回复 YES；若未满足回复 NO。只回复这一个词。`,
      { images },
    );
    assertModelOk(session);
    const answer = lastAssistantText(session);
    if (answer && /^(YES|是|满足|已满足|true)/i.test(answer.trim())) return true;
    // 未满足或空响应：等待后重试
    if (Date.now() - startTime >= timeoutMs) break;
    await new Promise((r) => setTimeout(r, VLM_WAIT_POLL_INTERVAL_MS));
  }
  return false;
}

/**
 * 构建 aiAssert 的判定输入：当前屏压缩图（省一轮 screen 往返）+ 前台包名系统事实
 * （截图无法表达"前台是哪个包"，不注入会诱导模型调工具核实导致无文本输出）+
 * 数据集事实（文本引用数据集时注入行数与样本，不再让模型凭截图猜测）。
 * 判定输入必须先取得当前屏幕截图：截图/压缩失败直接抛错，断言不得无图判定。
 * 前台/数据集事实采集失败仍不阻断（缺失只少辅助信息，不影响截图主证据）。
 * @returns {Promise<{ promptImages: Array, assertShotBuffer: Buffer, promptText: string, datasetFacts: * }>}
 */
async function buildAssertInputs({ stepText, device, ctx }) {
  let promptImages = [];
  // 判定输入截图的压缩 buffer：promptImages 里是 base64 字符串，
  // 判定段需要 buffer 本身落盘为 assert-<i>.png。强制 PNG（preferPng）——
  // 落盘前要按缓存树 password 节点像素级遮罩，redactScreenshot 只解 PNG；
  // JPEG 无法像素改写，宁可体积大些也不让密码区原色进报告。
  let assertShotBuffer = null;
  let foregroundNote = '';
  // 只截一次：PNG 版留作证据（落盘前要按缓存树 password 节点像素级遮罩，redactScreenshot
  // 只解 PNG）；发给模型的那份用压缩器按体积选格式（噪点画面 JPEG 比 PNG 小一个量级，实测断言
  // 请求里的 PNG 单张 ~240KB、JPEG ~56KB）。
  try {
    const { compressForDual } = await import('../image/png.js');
    const rawShot = await device.screencap();
    if (!rawShot?.buffer?.length) throw new Error('screencap 未返回截图数据');
    const dual = await compressForDual(rawShot.buffer, { maxWidth: ASSERT_IMAGE_MAX_WIDTH, quality: ASSERT_IMAGE_QUALITY }); // 一次缩放出两份
    assertShotBuffer = dual.png.buffer;
    promptImages = [{ type: 'image', data: dual.best.buffer.toString('base64'), mimeType: dual.best.mimeType }];
  } catch (error) {
    // 断言必须基于当前屏幕截图判定：无图时模型只能凭文本/系统事实猜测，结论不可信。
    throw new Error(`断言判定必须先取得当前屏幕截图：截图/压缩失败（${error?.message ?? error}）`);
  }
  try {
    const foreground = await device.foreground();
    if (foreground?.package) {
      // 平台化术语：web 的 package=origin、activity=pathname（设备层语义映射），
      // 套「包名/Activity」会误导断言模型；android 保持原口径。
      foregroundNote = ctx.platform?.name === 'web'
        ? `\n（系统事实：当前页面站点为 ${foreground.package}，路径为 ${foreground.activity ?? '未知'}${foreground.title ? `，标题为「${foreground.title}」` : ''}）`
        : `\n（系统事实：当前前台包名为 ${foreground.package}，Activity 为 ${foreground.activity ?? '未知'}）`;
    }
  } catch { /* 前台事实缺失不阻断 */ }
  let datasetFacts = null;
  let buildAssertPrompt = null;
  try {
    const assertPromptModule = await import('./assert-prompt.js');
    buildAssertPrompt = assertPromptModule.buildAssertPrompt;
    datasetFacts = await assertPromptModule.collectDatasetFacts(stepText, ctx.datasetWrites, ctx.store, ctx.recorder?.runId ?? null);
  } catch { /* 事实采集失败不阻断断言（含模块加载失败，下方回退旧屏幕口径模板） */ }
  const promptText = buildAssertPrompt
    ? buildAssertPrompt({ stepText, fgNote: foregroundNote, datasetFacts })
    : `【断言】${stepText}${foregroundNote}\n只依据随附的当前屏幕截图与上述系统事实判断，不要调用任何工具。只输出一行 JSON：{"passed": true/false, "reason": "不超过30字"}。`;
  return { promptImages, assertShotBuffer, promptText, datasetFacts };
}

/**
 * 动作计划缓存回放（0 模型往返）：命中即按序回放缓存的调用序列；任一失败删条目并
 * 落回模型规划（重新学习后重写）。回放全部成功时补最后一步的终态取证截图
 * （recorder.stepCount 是"下一个"索引，回放产生的最后一步索引是 stepCount-1）。
 * @returns {Promise<boolean>} true=回放成功（本步收尾，主循环 continue）；false=走模型路径
 */
async function replayPlanCache({ planCache, cacheKey, stepIndex, toolMap, lastTool, recorder, flags, attachStepShot }) {
  const cached = planCache.get(cacheKey);
  const plan = Array.isArray(cached?.plan) && cached.plan.length ? cached.plan : (cached ? [cached] : null);
  if (!plan) return false;
  if (!flags.quiet) console.warn(`[plan-cache] 步骤 ${stepIndex} 命中缓存，回放 ${plan.length} 个调用（省模型往返）`);
  let allOk = true;
  lastTool.calls = [];
  for (const cachedCall of plan) {
    const tool = toolMap.get(cachedCall.tool);
    if (!tool) { allOk = false; break; }
    let result;
    try {
      result = await tool.execute(`plan-${stepIndex}`, cachedCall.params);
    } catch {
      // 回放抛错（设备断连等）同样视为回放失败——必须走下方删缓存条目路径，
      // 否则中毒计划永久回放失败；不让异常穿透到步骤级 catch 把整 run 打成 error。
      allOk = false;
      break;
    }
    if (result?.details?.ok === false) { allOk = false; break; }
  }
  if (allOk) {
    attachStepShot(recorder.stepCount - 1); // 回放步终态取证
    return true;
  }
  if (!flags.quiet) console.warn('[plan-cache] 回放未成功，回退模型规划');
  planCache.delete(cacheKey);
  lastTool.calls = []; // 丢弃回放期的半程调用，模型路径重新记账
  return false;
}

/**
 * 计划缓存写入：全部工具调用成功、且不含非幂等工具的 ai/aiAct 步记完整 plan；
 * 马拉松步不缓存（其续作依赖逐轮页面状态，整段回放不安全——与计划缓存同一取舍）。
 * 非幂等工具（写库/切网/终止进程/读凭据/读短信）的调用若被整段回放，会在错误时机
 * 重复产生副作用或读不到当次数据，故一律不进计划缓存。
 */
function writePlanCache({ planCache, cacheKey, marathonRan, lastTool }) {
  if (cacheKey && !marathonRan
    && lastTool.calls.length >= 1
    && lastTool.calls.every((recordedCall) => recordedCall.ok)
    && lastTool.calls.every((recordedCall) => !NON_IDEMPOTENT.has(recordedCall.tool))) {
    planCache.put(cacheKey, {
      tool: lastTool.calls[0].tool,
      params: lastTool.calls[0].params,
      plan: lastTool.calls.map((recordedCall) => ({ tool: recordedCall.tool, params: recordedCall.params })),
    });
  }
}

/**
 * 续作循环（ai/aiAct 步）：长任务步模型常做一两个动作就收尾（如 27 题只答 1 题）。
 * 触发与参数见 case.js resolveLoopPlan：步级显式 until/maxRounds/batch 优先，
 * 散文关键词（直到/重复/逐题/每一题/依次）为存量用例兼容路径。每轮先查完成自报
 * （短回复含"完成"/BLOCKED）与终止标记确定性检测，最多 maxRounds 轮。
 * @returns {Promise<{ answer: string | null, marathonRan: boolean }>}
 *   marathonRan=true 表示发生过续作催促（该步不写计划缓存）。
 */
async function runMarathonLoop({ loopPlan, answer, promptText, device, session, flags, runDeadline, foldForGateway, isFinalHit }) {
  const { marker: marathonMarker, batch: loopBatch, maxRounds: loopMaxRounds } = loopPlan;
  let currentAnswer = answer;
  let marathonRan = false;
  for (let resumeRound = 0; resumeRound < loopMaxRounds; resumeRound++) {
    if (isFinalHit?.()) break; // 上一轮命中 final（成功即完成本步）→ 不再催促
    if (runDeadline && Date.now() > runDeadline) { console.warn('[timeout] 步内催促超 --timeout 预算，提前收束'); break; }
    // 完成自报：催促词让模型"终止条件已满足回复'完成'"，循环须检查 answer，
    // 否则模型每轮回"完成"仍会被逼答满轮数上限（单步空耗 24-88 分钟）。
    // 仅认"短回复含完成"（防长篇散文里 incidental 完成二字误判）；BLOCKED 同义结束。
    const selfDone = currentAnswer && currentAnswer.length <= SELF_DONE_MAX_ANSWER_LENGTH && /完成/i.test(currentAnswer);
    if (currentAnswer && (/BLOCKED/i.test(currentAnswer) || selfDone)) break;
    // 确定性终止检测：终止标记元素已可见 → 任务完成，结束循环（原语见 loop-primitives.js）
    if (marathonMarker && await waitUntilMarker(device, marathonMarker)) break;
    marathonRan = true;
    if (!flags.quiet) console.warn(`[warn] 马拉松步未完成（终止标记未满足），催促继续 ${resumeRound + 1}/${loopMaxRounds}`);
    // 每轮取新截图：题目推进后屏幕已变，步首旧图会误导模型
    const freshShot = await captureCompressedScreen(device, { maxWidth: PROMPT_IMAGE_MAX_WIDTH, quality: PROMPT_IMAGE_QUALITY });
    const freshImages = freshShot ? [{ type: 'image', data: freshShot.data, mimeType: freshShot.mimeType }] : [];
    foldForGateway(); // 步内追加 prompt：先折叠 role:tool 历史（网关 400 防护）
    // 催促话术按形态分流（batch=true 并行 / false 逐个处理），文本与护栏见
    // loop-primitives.js buildNudgeText（逐字节保持原实现，既有测试子串断言锁住）。
    const nudgeText = buildNudgeText(loopBatch, promptText);
    await session.prompt(nudgeText, { images: freshImages });
    assertModelOk(session);
    currentAnswer = lastAssistantText(session);
  }
  return { answer: currentAnswer, marathonRan };
}

// 空轮重试话术查表（下标 = retryIndex）：首轮附屏直催工具；次轮去图并要求显式
// BLOCKED 回复（把"静默空转"变成可观测结果）；第三轮换措辞重发任务文本。
const RETRY_MESSAGES = [
  () => '（随附当前屏幕截图；直接调用工具执行，不要只描述意图）',
  () => '（第二次重试。你必须现在调用至少一个工具执行上述任务；若确实无法执行，回复一行：BLOCKED: <原因>）',
  (promptText) => '（第三次重试，换一种说法）请执行：' + promptText + '。直接调用工具；无法执行则回复 BLOCKED: 原因',
];
// 重试日志标签（与话术同口径：附屏 / 去图 / 换措辞去图）
const RETRY_LABELS = ['附屏', '去图', '换措辞去图'];

// 伪工具调用文本：上下文治理把历史工具轮折叠成纯文本（旧写法「[调用工具 name {…}]」，
// 现写法「此前已执行的工具调用：name（{…}）」），小模型会把这个**渲染格式**当成调用语法
// 照抄进回复正文——本步实际零工具执行。实测（WMPF 重置步）：模型照抄出 tap/read 的伪调用
// 并宣称已点击，重置从未发生。两种写法都要认，换了措辞不能漏检。
// 旧折叠写法（v0.4.0 及更早把历史工具轮转写成「[调用工具 name {…}]」文本）；现折叠已直接删掉
// toolCall 消息不再产出调用样式文本，该检测保留作兜底（历史会话/旧格式恢复场景）。
const FAKE_TOOL_ECHO_RE = /[[【]调用工具\s+\S/;
// 伪调用首轮纠偏话术：点破"写文本 ≠ 调工具"，要求走工具接口真实执行；同时给出合法逃生口。
const FAKE_TOOL_ECHO_NUDGE = '（你上一轮没有实际调用任何工具：正文里的调用写法或「已完成/已点击」等声称都不构成执行。请现在通过工具接口直接调用工具完成上述任务；若当前状态已满足本步目标、无需动作，用 wait_element 等标志元素或 wait_idle 确认并带 final: true 结束本步，或回复一行 BLOCKED: 原因；不要输出工具调用文本）';

// 「只说不做」判定（措辞无关）：
// ① 把调用写成文本——已知的折叠写法（FAKE_TOOL_ECHO_RE）之外，任何「工具名 + 参数括号/花括号/方括号」
//    （如 tap({"target":"重置"})、wait_element（…））同样算伪调用，不依赖具体措辞；
// ② 动作步（ai/aiAct）零工具却声称已完成动作（已点击/已输入/已打开/已重置…）——零工具时这种声称必假。
// BLOCKED 回复是合法逃生口（确实无法执行 / 当前状态已满足无需动作），不算伪执行。
const ACTION_CLAIM_RE = /已(?:点击|点按|轻点|输入|填写|选择|选中|打开|进入|返回|重置|筛选|搜索|提交|关闭|切换|滚动|滑动|拖动|长按|启动|重启|登录|清空|删除|设置|修改|报名|操作|执行)/;
const CALL_LIKE_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:${EXPECTED_TOOLS.join('|')})\\s*[（(\\[{]`);
// BLOCKED 逃生口只认行首（与话术约定一致）：正文里夹带「BLOCKED」字样不算——否则解释性文本
// 也能让零工具动作步免于判失败。
const isBlockedReply = (text) => /^\s*BLOCKED\b/i.test(String(text ?? ''));
// 本步是否真的把结果落到了指定数据集：必须成功调用 data_store / data_extract 且目标数据集名一致。
// 只按工具名判会放过「data_extract 漏传 name（缺省不落库）/ 写错 name」——数据集仍缺失却静默通过。
function datasetLandedInStep({ recorder, stepsBefore, name }) {
  if (!name) return false;
  return recorder.stepsSince(stepsBefore).some((recordedStep) => (recordedStep.type === 'data_store' || recordedStep.type === 'data_extract')
    && recordedStep.result !== 'failed' && recordedStep.result !== 'error' && recordedStep.target === name);
}
function isFakeExecutionReply(text, stepType) {
  if (isBlockedReply(text)) return false;
  const s = String(text ?? '');
  if (FAKE_TOOL_ECHO_RE.test(s) || CALL_LIKE_RE.test(s)) return true;
  return (stepType === 'ai' || stepType === 'aiAct') && ACTION_CLAIM_RE.test(s);
}

/**
 * 空轮检测重试（ai/aiQuery 步）：无文本且无工具调用 = 模型空转（网关/模型偶发空响应）
 * → 附屏重试。第 2 次重试去图（网关对"带图+短文本"偶发空响应）并要求显式 BLOCKED 回复：
 * 把"静默空转"变成可观测结果（进报告 thought），否则 ai 步静默无操作会让后续步骤连锁失败。
 * hallucinated=true 时转为伪调用纠偏：判据换成「出现真实工具调用或回复不再含伪调用文本」，
 * 首轮话术点破"写文本 ≠ 调工具"（FAKE_TOOL_ECHO_NUDGE），后续轮沿用空轮升级话术。
 * @param {() => boolean} [hasActed] 本步是否已产生真实工具调用（按记账实时判定）
 * @returns {Promise<string | null>} 重试后的回答文本
 */
async function retryEmptyRound({ answer, promptText, aiImages, session, flags, runDeadline, foldForGateway, hallucinated = false, hasActed = () => false, isFakeReply = (ans) => FAKE_TOOL_ECHO_RE.test(String(ans ?? '')) }) {
  let currentAnswer = answer;
  // 触发判据分流：空轮拿到任何文本即停；「只说不做」须出现真实执行（或正文不再是伪执行）才停，
  // 用实时状态每轮重评（模型可能在上轮同时补上真实调用）。
  const needsRetry = (ans) => (hallucinated
    ? !hasActed() && isFakeReply(ans)
    : !ans);
  for (let retryIndex = 0; retryIndex < MAX_EMPTY_ROUND_RETRIES && needsRetry(currentAnswer); retryIndex++) {
    if (runDeadline && Date.now() > runDeadline) { console.warn('[timeout] 空轮重试超 --timeout 预算，停止重试'); break; }
    const retryImages = retryIndex === 0 ? aiImages : [];
    const label = hallucinated && retryIndex === 0 ? '伪调用纠偏' : RETRY_LABELS[retryIndex];
    const reason = hallucinated ? '模型未实际调用工具（把调用写成文本或只声称已执行）' : '模型空轮（无文本无工具）';
    if (!flags.quiet) console.warn(`[warn] ${reason}，重试 ${retryIndex + 1}/${MAX_EMPTY_ROUND_RETRIES}（${label}）`);
    const extraText = hallucinated && retryIndex === 0 ? FAKE_TOOL_ECHO_NUDGE : RETRY_MESSAGES[retryIndex](promptText);
    foldForGateway(); // 步内追加 prompt：先折叠 role:tool 历史（网关 400 防护）
    await session.prompt(`${promptText}\n${extraText}`, { images: retryImages });
    assertModelOk(session);
    currentAnswer = lastAssistantText(session);
  }
  return currentAnswer;
}

/**
 * aiAssert 催答：模型以纯 toolCall 或空消息收尾（网关/模型偶发空响应）→ 最多催答 3 轮
 * （第 2 轮起附当前屏图：空响应多发生在"长上下文+无图"轮）。会话催答耗尽仍空时用
 * 无状态单发 chat 兜底判定（不依赖会话历史）。
 * @returns {Promise<{ answer: string | null, nudges: number }>} nudges 含 chat 兜底，落 assertions[].nudges
 */
async function nudgeAssertAnswer({ answer, stepText, device, session, ctx, foldForGateway }) {
  let currentAnswer = answer;
  let nudges = 0;
  for (let nudgeRound = 0; nudgeRound < MAX_ASSERT_NUDGE_ROUNDS && !currentAnswer; nudgeRound++) {
    nudges = nudgeRound + 1;
    let nudgeImages = [];
    if (nudgeRound >= 1) {
      const nudgeShot = await captureCompressedScreen(device, { maxWidth: ASSERT_IMAGE_MAX_WIDTH, quality: PROMPT_IMAGE_QUALITY });
      if (nudgeShot) nudgeImages = [{ type: 'image', data: nudgeShot.data, mimeType: nudgeShot.mimeType }];
    }
    foldForGateway(); // 步内追加 prompt：先折叠 role:tool 历史（网关 400 防护）
    await session.prompt('不要再调用工具。直接输出一行 JSON：{"passed": true/false, "reason": "不超过30字"}', { images: nudgeImages });
    assertModelOk(session);
    currentAnswer = lastAssistantText(session);
  }
  if (!currentAnswer && ctx.chat) {
    // 会话催答耗尽仍空（长上下文空响应）：无状态单发 chat 兜底判定
    nudges++; // 兜底也是一次催答，计入轮数
    const fallbackShot = await captureCompressedScreen(device, { maxWidth: ASSERT_IMAGE_MAX_WIDTH, quality: PROMPT_IMAGE_QUALITY });
    // 兜底判定同样必须基于当前屏幕截图：拿不到图就不发起判断（抛错由步骤层以 error 收口）。
    if (!fallbackShot) throw new Error('断言判定必须先取得当前屏幕截图：chat 兜底截图失败');
    try {
      currentAnswer = await ctx.chat(
        `【断言】${stepText}
只依据随附截图判断。只输出一行 JSON：{"passed": true/false, "reason": "不超过30字"}`,
        { images: [{ data: fallbackShot.data, mimeType: fallbackShot.mimeType }] },
      );
    } catch { /* 兜底失败维持无输出 */ }
  }
  return { answer: currentAnswer, nudges };
}

/**
 * aiQuery 收尾催报：查询步已执行工具但无收尾文本 → 催一句结果汇报（1 轮）。
 * 带 name 的落库形态若还没调 data_extract/data_store，先放行落库再汇报——
 * 一刀切"不要再调用工具"会把落库也掐死（数据集会落成 0 条）。
 * @returns {Promise<string | null>} 催报后的回答文本
 */
async function nudgeQueryReport({ step, session, recorder, stepsBefore, foldForGateway }) {
  const needStore = step.name && !datasetLandedInStep({ recorder, stepsBefore, name: step.name });
  foldForGateway(); // 步内追加 prompt：先折叠 role:tool 历史（网关 400 防护）
  await session.prompt(
    needStore
      ? `还没把结果落到数据集「${step.name}」。现在就调用一次 data_extract（或 data_store）完成落库，然后用一句话报告结果。`
      : '不要再调用工具。用一句话报告你刚才查询/提取到的结果。',
    { images: [] },
  );
  assertModelOk(session);
  return lastAssistantText(session);
}

/**
 * aiAssert 判定落账：对 runAgentStep 开头开记的记账步收口（判定结果 + 终态取证截图），
 * 并写 assertions[]。判定输入截图独立落盘：assertIndex 用判定前已记账的断言数，
 * 文件名 assert-<i>.png。evidenceSource：注入了数据集事实 → dataset 口径；否则屏幕口径。
 * 记账步由调用方开（覆盖判定输入截图、模型判定、催答兜底的全程），这里只负责收口。
 */
async function recordAssertVerdict({ step, stepText, answer, assertShotBuffer, datasetFacts, assertNudges, ctx, recorder, attachStepShot, handle }) {
  const { parseVerdict } = await import('../tools/ai.js');
  const verdict = parseVerdict(answer);
  handle.end({ result: verdict.passed ? 'ok' : 'failed', error: verdict.passed ? null : verdict.reason, thought: answer });
  attachStepShot(handle.index); // 报告取证：判定后的画面状态（走既有 step 索引机制）
  let screenshotRelPath = null;
  if (assertShotBuffer) {
    // 判定输入图与工具步 redactShot / makeAttachStepShot 同口径脱敏——
    // 按最近一次 dumpTree 缓存树的 password 节点 bounds 遮罩（压缩图坐标须按
    // 设备/压缩图比例折算）；无缓存树/遮罩失败用原图（尽力而为，不阻断断言）。
    let shotBuffer = assertShotBuffer;
    try {
      const cached = ctx.device?.cachePeek?.();
      if (cached?.nodes) {
        const { redactScreenshot } = await import('../device/screenshot-redact.js');
        const { flattenNodes } = await import('../device/uitree.js');
        const { decodePng } = await import('../image/png.js');
        const shotSize = decodePng(assertShotBuffer);
        const deviceSize = await ctx.device.screenSize().catch(() => null);
        const scaleX = deviceSize?.w > 0 ? shotSize.width / deviceSize.w : 1;
        const scaleY = deviceSize?.h > 0 ? shotSize.height / deviceSize.h : 1;
        const nodes = flattenNodes(cached.nodes).map((node) => (node?.password && Array.isArray(node.bounds)
          ? { ...node, bounds: node.bounds.map((v, i) => Math.round(v * (i % 2 === 0 ? scaleX : scaleY))) }
          : node));
        shotBuffer = redactScreenshot(assertShotBuffer, nodes);
      }
    } catch { /* 遮罩失败用原图（尽力而为） */ }
    screenshotRelPath = recorder.attachAssertionShot(ctx.assertions.length, shotBuffer);
  }
  recorder.addAssertion({ text: step.text, passed: verdict.passed, reason: verdict.reason, evidenceSource: datasetFacts ? 'dataset' : 'screen', nudges: assertNudges, screenshotId: screenshotRelPath });
  ctx.assertions.push({ text: step.text, passed: verdict.passed, reason: verdict.reason });
}

/**
 * 步间上下文治理（每步 finally 执行，全部经 governor 落 appendContextEdit，
 * 对实际请求生效，持久化历史留原文）：
 * 1) 截图剪枝（§16）：保留最近 N 张图（--keep-images，默认 3），更早替换为文字占位符；
 * 2) 旧工具结果截断：uitree/screen_diff 单条 20-40KB，只保留最近 1 条完整，更早截断为摘要；
 * 3) 旧工具轮全折叠为纯文本（keepRecent=0）：网关对 role:tool 历史偶发 400/空响应；
 * 4) 步骤上下文窗口（第四道治理）：超过 keepSteps 个"有内容步"时把最旧步骤原文删除，
 *    替换为一条确定性整体描述（0 额外 LLM 轮次）。
 * 三层剪枝**必须先于窗口折叠**执行：折叠删除消息段时两段都已是纯文本，
 * 不依赖顺序巧合（role:'tool' 残留会触发网关 400）。任何一道失败都不阻断。
 */
async function applyContextGovernance({ ctx, gov, recorder, steps, caseObj, flags, contextKeep }) {
  try {
    const keepImagesConfig = Number(flags['keep-images']);
    const keepImages = Number.isFinite(keepImagesConfig) && keepImagesConfig >= 1 ? keepImagesConfig : DEFAULT_KEEP_IMAGES;
    // 攒批改写（缓存友好）：四道治理改的都是历史深处的消息，提示词缓存按前缀命中——
    // 历史里改一处，其后所有内容的缓存全失效（实测未命中轮平均 3.34s、命中轮 2.46s；
    // 14 个未命中轮占全部非缓存输入 token 的 85%）。图片与步骤窗口都攒到两倍阈值再一次性处理，
    // 把「每步一次未命中」摊成「两三步一次」；工具结果截断与折叠本就增量（已截断/已折叠不再动）。
    const imagePrune = gov.pruneImages({ keepRecent: keepImages, threshold: keepImages * 2 });
    if (imagePrune.replaced > 0) ctx.imagesPruned = (ctx.imagesPruned || 0) + imagePrune.replaced;
    const toolResultPrune = gov.pruneToolResults({ keepRecent: TOOL_RESULT_KEEP_RECENT, keepChars: TOOL_RESULT_KEEP_CHARS });
    if (toolResultPrune.replaced > 0) ctx.toolResultsPruned = (ctx.toolResultsPruned || 0) + toolResultPrune.replaced;
    const toolHistoryPrune = gov.pruneToolHistory({ keepRecent: 0 });
    if (toolHistoryPrune.folded > 0) ctx.toolHistoryFolded = (ctx.toolHistoryFolded || 0) + toolHistoryPrune.folded;
  } catch { /* 剪枝失败不阻断 */ }
  // 记录「归本步的投影消息 id」（折叠后幸存的真实消息，不含 custom 注入）：窗口折叠据此按投影里
  // 实际幸存的条数取边界——折叠已删掉的 toolCall/toolResult 仍计入原始 stepMsgCounts delta，直接用
  // delta 求和会高估 tail、导致欠折叠甚至不折（真实工具步下窗口治理失效）。
  try {
    const presentIds = typeof gov.stepMessageIds === 'function' ? gov.stepMessageIds() : null;
    if (Array.isArray(presentIds)) {
      const seen = ctx._windowSeenIds || (ctx._windowSeenIds = new Set());
      const fresh = presentIds.filter((id) => id && !seen.has(id));
      for (const id of fresh) seen.add(id);
      ctx.stepEntryIds = ctx.stepEntryIds || [];
      ctx.stepEntryIds.push(fresh);
    }
  } catch { /* id 记账失败不阻断（窗口折叠退回 delta 口径） */ }
  try {
    // 攒批门槛按「仍保留原文的步数」算：stepMsgCounts.length 是全部步数（只增不减），拿它比阈值
    // 会让折叠在窗口满后每步都触发（实测 17 步折了 8 次）。每次窗口决策后把窗口外步数计入
    // windowPrunedSteps（即使这次没有原文可删也要推进，否则下一步会立刻重试）。
    const retainedSteps = ctx.stepMsgCounts.length - (ctx.windowPrunedSteps || 0);
    if (Number.isFinite(contextKeep) && retainedSteps > contextKeep * 2) {
      const { buildStepDigest } = await import('./context-window.js');
      const digest = buildStepDigest({
        caseName: caseObj.name,
        caseTotal: steps.length,
        steps: recorder.stepsSince(0),
        assertions: ctx.assertions,
        vars: ctx.vars,
        datasets: ctx.datasetWrites ?? null,
      });
      const windowPrune = gov.pruneStepHistory(ctx.stepMsgCounts, { keepSteps: contextKeep, digest, stepIdSets: ctx.stepEntryIds });
      ctx.windowPrunedSteps = Math.max(0, ctx.stepMsgCounts.length - contextKeep);
      if (windowPrune.changed && !flags.quiet) console.warn(`[context] 窗口折叠：移除最旧 ${windowPrune.removed} 条消息，保留最近 ${contextKeep} 步原文 + 整体描述`);
    }
  } catch { /* 窗口治理失败不阻断 */ }
}

/**
 * 直记账步分派（sleep / net / aiWaitFor / 引擎步）：不经 agent prompt，结果直接写
 * recorder/engineLog。四类步的失败与引擎步失败同口径——置 engineFailed，终态判 fail；
 * 不在返回前查 status：调用方 try 内 continue 会先跑 finally（fail-fast 在那里才置
 * status），终止统一由循环头部的 status 守卫承担。
 * @returns {Promise<{ handled: boolean, engineFailed: boolean }>}
 *   handled=false 表示非直记账步（或引擎步找不到工具），交回 agent 路径。
 */
async function dispatchDirectStep({ step, stepIndex, state, engineFailed }) {
  const { ctx, device, session, recorder, toolMap, steps, caseObj, flags, modelCfg, runDeadline, attachStepShot, foldForGateway } = state;
  if (step.type === 'sleep') {
    await executeSleepStep({ step, ctx, recorder, attachStepShot, runDeadline });
    return { handled: true, engineFailed };
  }
  if (step.type === 'net') {
    const netFailed = await executeNetStep({ step, ctx, device, recorder });
    return { handled: true, engineFailed: netFailed ? true : engineFailed };
  }
  // 引擎直执行步骤（§2.4 混合执行）：不经 agent 选工具，MISS 时走降级链
  const engineOutcome = await executeEngineStep({
    ctx, device, session, recorder, toolMap, steps, step, stepIndex,
    caseObj, flags, modelCfg, engineFailed, foldForGateway,
  });
  if (engineOutcome.handled) {
    if (engineOutcome.rejectedCoordHandleIndex != null) attachStepShot(engineOutcome.rejectedCoordHandleIndex);
    return { handled: true, engineFailed: engineOutcome.engineFailed };
  }
  if (step.type === 'aiWaitFor') {
    const stepText = interpolate(step.text, ctx.vars);
    const waitFailed = await handleAiWaitFor({ step, stepText, ctx, device, session, recorder, flags, attachStepShot, foldForGateway, platform: ctx.platform });
    // aiWaitFor 无降级链（失败即最终失败），不存在「初始 MISS 但降级命中」需撤销标记的场景
    return { handled: true, engineFailed: waitFailed ? true : engineFailed };
  }
  return { handled: false, engineFailed: engineOutcome.engineFailed };
}

/**
 * agent 步的 prompt 输入装配：aiAssert 走判定输入（附图 + 前台事实 + 数据集事实）；
 * 其余步附当前屏压缩图（模型无需先调 screen 就能看到画面，且避免"历史有图、本轮无图"
 * 诱发网关空响应）；aiQuery 带 name 时追加落库提示。
 * @returns {Promise<{ promptText: string, promptImages: Array, assertShotBuffer: Buffer | null, datasetFacts: * }>}
 */
async function buildStepInputs({ step, stepText, device, ctx }) {
  if (step.type === 'aiAssert') {
    return buildAssertInputs({ stepText, device, ctx });
  }
  const promptText = (step.type === 'aiQuery' && step.name)
    ? `${stepText}\n（把结果用 data_extract 或 data_store 落到数据集「${step.name}」；落库调用带 final: true——成功即结束本步，不必再回复）`
    : stepText;
  let promptImages = [];
  // 复用最近一次观察（动作后附图，见 tools/index.js withObservation）：上一步最后一个工具刚附过
  // 画面且足够新（≤ OBSERVATION_REUSE_MS，通常发生在 final 提前结束后紧接着的下一步）就直接用，
  // 不再截屏；超过这个年龄可能页面已变，仍重新截。
  const lastObs = ctx.lastObservation;
  if (lastObs && Number.isFinite(lastObs.at) && Date.now() - lastObs.at <= OBSERVATION_REUSE_MS) {
    promptImages = [{ type: 'image', data: lastObs.data, mimeType: lastObs.mimeType }];
  } else {
    const aiShot = await captureCompressedScreen(device, { maxWidth: PROMPT_IMAGE_MAX_WIDTH, quality: PROMPT_IMAGE_QUALITY });
    if (aiShot) promptImages = [{ type: 'image', data: aiShot.data, mimeType: aiShot.mimeType }];
  }
  return { promptText, promptImages, assertShotBuffer: null, datasetFacts: null };
}

/**
 * 空响应催答分派（续作循环与空轮重试之后）：aiAssert 走专用催答（含 chat 兜底，
 * nudges 落 assertions[].nudges）；aiQuery 已调工具但无收尾文本走催报。
 * ai 步无文本属正常（工具调用即交付），不催答。
 * @returns {Promise<{ answer: string | null, assertNudges: number }>}
 */
async function nudgeEmptyAnswer({ step, stepText, answer, stepsBefore, state }) {
  const { ctx, device, session, recorder, foldForGateway } = state;
  // aiQuery 带 name（声明落库）：无论有没有回答文本，没落到数据集都要催一次落库（否则数据集缺失，
  // 后续数据集断言会失败；纠偏在大白话里可能只说结果不落库）。
  if (step.type === 'aiQuery' && step.name
    && !datasetLandedInStep({ recorder, stepsBefore, name: step.name })) {
    return { answer: await nudgeQueryReport({ step, session, recorder, stepsBefore, foldForGateway }), assertNudges: 0 };
  }
  if (answer) return { answer, assertNudges: 0 };
  if (step.type === 'aiAssert') {
    const assertOutcome = await nudgeAssertAnswer({ answer, stepText, device, session, ctx, foldForGateway });
    return { answer: assertOutcome.answer, assertNudges: assertOutcome.nudges };
  }
  if (step.type === 'aiQuery' && recorder.stepCount > stepsBefore) {
    return { answer: await nudgeQueryReport({ step, session, recorder, stepsBefore, foldForGateway }), assertNudges: 0 };
  }
  return { answer, assertNudges: 0 };
}

/**
 * 三级催答分派（初始 prompt 之后）：续作循环（ai/aiAct）→ 空轮重试 / 伪调用纠偏
 * （均为动作步，aiAssert 除外）→ 断言催答 / 查询催报（nudgeEmptyAnswer）。
 * @returns {Promise<{ answer: string | null, marathonRan: boolean, assertNudges: number, hallucinatedUnexecuted: boolean }>}
 *   marathonRan=true 表示发生过续作催促（该步不写计划缓存）；assertNudges 落 assertions[].nudges；
 *   hallucinatedUnexecuted=true = 动作步零工具执行且正文含伪调用（纠偏后仍无真实执行），上层据此置 engineFailed。
 */
async function settleAgentAnswer({ step, stepText, answer, promptText, promptImages, stepsBefore, state }) {
  const { ctx, device, session, recorder, flags, runDeadline, foldForGateway } = state;
  let currentAnswer = answer;
  let marathonRan = false;
  // final 提前结束（任何一轮 prompt 命中都算）：本步某个「成功即代表目标达成」的调用带 final 且成功——
  // SDK 的 agent 循环已在同一批工具结果后终止（terminate），这里不再跑续作/空轮/催报，补一句合成说明。
  // 命中也可能发生在纠偏轮里（首轮写成文本 → 纠偏 → 纠偏轮带 final 调用成功），所以顶部查一次之外，
  // 各轮 prompt 之后都要再查（v3 实测漏查会多花一轮「一句话报告结果」）。
  // aiAssert 不走 final 提前结束：断言的交付物是判定文本，工具调用成功不代表断言已判（会把合成说明当判词）。
  const isFinalHit = () => step.type !== 'aiAssert' && Boolean(ctx.stepFinalHit && ctx.stepFinalHit.stepIndex === ctx.currentStepIndex);
  const dataMissingNow = () => step.type === 'aiQuery' && Boolean(step.name)
    && !datasetLandedInStep({ recorder, stepsBefore, name: step.name });
  const finalSettled = (marathon) => ({
    answer: currentAnswer || `（${ctx.stepFinalHit.tool} 成功且带 final，本步提前结束）`,
    marathonRan: marathon, assertNudges: 0, hallucinatedUnexecuted: false, fakeReason: null,
    dataMissing: dataMissingNow(), // aiQuery(name) 的 final 若由只读工具（wait_element 等）命中，仍须校验已落库
  });
  if (isFinalHit()) return finalSettled(false);
  // 续作循环（ai/aiAct 步）：触发与参数见 resolveLoopPlan
  const loopPlan = (step.type === 'ai' || step.type === 'aiAct') ? resolveLoopPlan(step, stepText) : null;
  if (loopPlan) {
    const marathonOutcome = await runMarathonLoop({ loopPlan, answer: currentAnswer, promptText, device, session, flags, runDeadline, foldForGateway, isFinalHit });
    currentAnswer = marathonOutcome.answer;
    marathonRan = marathonOutcome.marathonRan;
    if (isFinalHit()) return finalSettled(true);
  }
  const isActionStep = step.type === 'ai' || step.type === 'aiAct';
  const hasTools = () => recorder.stepCount !== stepsBefore;
  // 空轮 / 「只说不做」（均以「本步零工具记账」为前提；aiAssert 走专用催答）：
  //   - 无文本且零工具 = 模型空转 → 附屏重试；
  //   - 动作步（ai/aiAct）零工具：无论正文怎么写（调用样式文本 / 声称已点击 / 纯文本），只要不是
  //     BLOCKED 逃生口，都当作未执行 → 纠偏催促真实调用；非动作步仅在正文像调用/声称时纠偏。
  const fakeNow = (ans) => !hasTools() && !isBlockedReply(ans) && (isFakeExecutionReply(ans, step.type) || isActionStep);
  if (!currentAnswer && !hasTools() && step.type !== 'aiAssert') {
    currentAnswer = await retryEmptyRound({ answer: currentAnswer, promptText, aiImages: promptImages, session, flags, runDeadline, foldForGateway });
  } else if (step.type !== 'aiAssert' && fakeNow(currentAnswer)) {
    currentAnswer = await retryEmptyRound({
      answer: currentAnswer, promptText, aiImages: promptImages, session, flags, runDeadline, foldForGateway,
      hallucinated: true, hasActed: hasTools, isFakeReply: (ans) => fakeNow(ans),
    });
  }
  if (isFinalHit()) return finalSettled(marathonRan);
  // 纠偏/催促后仍未执行：分成「像调用/声称」与「动作步零工具（无声称）」两类（都判 fail，不静默通过）。
  const blocked = isBlockedReply(currentAnswer);
  const fakeStill = !hasTools() && step.type !== 'aiAssert' && !blocked && isFakeExecutionReply(currentAnswer, step.type);
  const zeroToolAction = isActionStep && !hasTools() && !blocked;
  const hallucinatedUnexecuted = fakeStill || zeroToolAction;
  const fakeReason = fakeStill ? 'hallucinated-tool-call' : (zeroToolAction ? 'zero-tool-action' : null);
  const nudged = await nudgeEmptyAnswer({ step, stepText, answer: currentAnswer, stepsBefore, state });
  // aiQuery 带 name（声明落库）：催报之后仍未调用 data_extract/data_store → 数据集缺失，判 fail（不静默漏数据）。
  const dataMissing = dataMissingNow();
  return { answer: nudged.answer, marathonRan, assertNudges: nudged.assertNudges, hallucinatedUnexecuted, fakeReason, dataMissing };
}

/**
 * agent 步单步编排（ai / aiAct / aiQuery / aiAssert）：输入装配 → 计划缓存回放 →
 * prompt → 三级催答 → 写缓存 → 断言落账。回放命中即收尾（0 模型往返）。
 * 例外：伪工具调用且纠偏后仍零执行 → 置 engineFailed（动作步未完成不能假通过），原样透传其余情形。
 * @returns {Promise<boolean>} 更新后的 engineFailed
 */
async function runAgentStep({ step, stepIndex, stepText, state, engineFailed }) {
  const { ctx, device, session, recorder, toolMap, planCache, flags, attachStepShot, planKeyOf, lastTool } = state;
  // aiAssert 的记账步从步骤开头开记：判定输入截图、模型判定、催答兜底都在计时窗口内
  //（与 sleep/net/aiWaitFor 同口径）。此前等判定完成才 startStep，中间只包住同步的判定
  // 文本解析，耗时恒为 0～1ms——实测 6 个断言在报告里合计显示 2ms。
  // 正常路径在 recordAssertVerdict 收口；判定过程抛错时在 catch 里以 error 收口后原样抛出。
  const assertHandle = step.type === 'aiAssert'
    ? recorder.startStep('aiAssert', stepText.slice(0, STEP_TITLE_MAX_CHARS), ctx.currentStepIndex)
    : null;
  try {
    const { promptText, promptImages, assertShotBuffer, datasetFacts } = await buildStepInputs({ step, stepText, device, ctx });

    // —— 动作计划缓存回放（0 模型往返）——
    const curPlanKey = (step.type === 'ai' || step.type === 'aiAct') ? planKeyOf(stepIndex, stepText) : null;
    if (curPlanKey) {
      const replayed = await replayPlanCache({ planCache, cacheKey: curPlanKey, stepIndex, toolMap, lastTool, recorder, flags, attachStepShot });
      if (replayed) return engineFailed;
    }
    lastTool.calls = []; // 模型路径重新记账（清掉引擎步/回放步的调用）
    const stepsBefore = recorder.stepCount;
    await session.prompt(promptText, { images: promptImages });
    assertModelOk(session);
    const answer = lastAssistantText(session);

    const settled = await settleAgentAnswer({ step, stepText, answer, promptText, promptImages, stepsBefore, state });
    if (settled.hallucinatedUnexecuted) {
      // 只说不做未被纠偏 → 本步动作未发生：与「坐标步被拒」同口径，零断言用例也不能判 pass。
      const reason = settled.fakeReason || 'hallucinated-tool-call';
      const err = reason === 'zero-tool-action'
        ? '动作步未执行任何工具（纠偏催促后仍无真实调用；若确实无需动作应调用只读工具确认并带 final 或回复 BLOCKED）'
        : '模型把工具调用写成文本或只声称已执行，本步未执行任何工具（纠偏催促后仍无真实执行）';
      ctx.engineLog.push({ step: stepIndex, type: step.type, tool: reason, ok: false, error: err });
      engineFailed = true;
    }
    if (settled.dataMissing) {
      ctx.engineLog.push({ step: stepIndex, type: step.type, tool: 'query-not-stored', ok: false, error: `查询步未把结果落到数据集「${step.name}」（催报后仍无 data_extract/data_store 调用）` });
      engineFailed = true;
    }
    writePlanCache({ planCache, cacheKey: curPlanKey, marathonRan: settled.marathonRan, lastTool });
    ctx.lastThought = settled.answer;
    // 只有「最后一条 assistant 消息含文本且与本步回答一致」才算最终 AI 回答；
    // data_store 等纯工具调用收尾（无收尾文本）不把中间推理写进报告。
    const finalText = finalAssistantText(session);
    ctx.lastThoughtIsFinal = !!settled.answer && (step.type === 'aiAssert' || (finalText != null && finalText === settled.answer));
    if (assertHandle) {
      await recordAssertVerdict({ step, stepText, answer: settled.answer, assertShotBuffer, datasetFacts, assertNudges: settled.assertNudges, ctx, recorder, attachStepShot, handle: assertHandle });
    }
    return engineFailed;
  } catch (error) {
    if (assertHandle) {
      // 与工具记账包装同口径：失败步留 error 与原因。收口后 recordAssertVerdict 自身再抛错时
      // 会走到重复收口，这里吞掉——那说明步骤已正常收口。
      try { assertHandle.end({ result: 'error', error: String(error?.message ?? error), thought: ctx.lastThought ?? null }); } catch { /* 已收口 */ }
    }
    throw error;
  }
}

/**
 * 逐步状态日志（每步 finally）：耗时用本步墙钟（stepStartedAt → 现在）：一个 ai 步可含多轮模型往返 +
 * 多个工具步（实测 24 秒的步），原先打印最后一个工具步的 durationMs（337ms）严重误导排查。
 * ✓/✗ 按本步的最终结果（stepFailed：断言失败或引擎失败标记），不再取最后一个工具步的结果——
 * 步内某个工具步失败后被恢复（如 wait_element 超时后截图确认页面已加载）不该把整步标成 ✗。
 */
function logStepResult({ step, stepIndex, steps, flags, stepStartedAt, stepFailed }) {
  if (flags.quiet) return;
  const wallMs = Number.isFinite(stepStartedAt) ? Date.now() - stepStartedAt : null;
  const dur = wallMs == null ? '—' : wallMs >= 1000 ? `${(wallMs / 1000).toFixed(1)}s` : `${wallMs}ms`;
  const mark = stepFailed ? '✗ failed' : '✓';
  console.log(`[step ${stepIndex + 1}/${steps.length}] ${mark} ${step.type} (${dur})`);
}

/**
 * fail-fast 判定（每步 finally，纯判定返回新 status）：引擎步/aiWaitFor/sleep/net/
 * 回放步走 continue 也会经过 finally，确保所有路径都能触发失败终止。
 * 判定依据：engineFailed delta（降级成功不置 true）+ 最后一条断言失败。
 * 不查 stepsSince 中的 failed 记录——VLM 降级成功时初始 MISS 的 failed 记账仍在，
 * 但 engineFailed 未被置 true，不应触发终止。
 * @returns {'pass' | 'fail' | string} 更新后的 status（非 pass 原样返回）
 */
function applyFailFast(status, { stepIndex, engineFailed, engineFailedBefore, ctx, caseObj, steps }) {
  const stopOnFailure = caseObj.stopOnFailure !== false;
  if (!stopOnFailure || status !== 'pass') return status;
  const lastAssertionFailed = ctx.assertions.length > 0 && !ctx.assertions[ctx.assertions.length - 1].passed;
  const engineFailedThisStep = engineFailed && !engineFailedBefore;
  if (!engineFailedThisStep && !lastAssertionFailed) return status;
  const reason = lastAssertionFailed ? '断言' : '引擎';
  console.warn(`[fail-fast] 步骤 ${stepIndex} 失败（${reason}），终止后续 ${steps.length - stepIndex - 1} 步`);
  return 'fail';
}

/**
 * 每步开始前的预算与状态守卫：fail-fast / 步骤异常在**上一步** finally 置 status 后，
 * 直记账步（sleep/net/aiWaitFor/引擎步）的 continue 会绕过循环尾部的公共 break——
 * 须在头部统一守卫，否则「终止后续步骤」形同虚设。整 run 时间预算（--timeout）到点即止。
 * @returns {'pass' | 'timeout' | string} 更新后的 status（非 pass 时调用方 break）
 */
function guardStepBudget(status, { stepIndex, steps, ctx, runDeadline }) {
  if (status !== 'pass') return status;
  if (runDeadline && Date.now() > runDeadline) {
    console.warn(`[timeout] 已超 --timeout 预算（${Math.round((ctx.opts?.timeoutMs ?? 0) / 1000)}s），剩余 ${steps.length - stepIndex} 步跳过`);
    return 'timeout';
  }
  return status;
}

/**
 * 步首装配：当前步索引 / 坐标缓存键（步骤身份 + 步内定位序号，每步重置 ordinal）/
 * 消息数基线（上下文窗口分段用）/ 开始日志。
 * @returns {{ stepCountBefore: number, engineFailedBefore: boolean }} 本步开始时的记账快照
 */
function beginStep({ step, stepIndex, state, engineFailed, getMessages }) {
  const { ctx, recorder, steps, caseObj, flags } = state;
  ctx.currentStepIndex = stepIndex;
  ctx.stepFinalHit = null; // 上一步「final 提前结束」的命中标记不带进新步骤
  // 上一步的模型回答不带进新步骤：工具步记账读 ctx.lastThought 作 thought，若不清理，
  // 引擎步/本步工具调用会带上一步的旧回答（报告 thought 错位）。本步回答只由 runAgentStep 写入。
  ctx.lastThought = null;
  // 本步最终回答是否来自真正的收尾文本（纯工具调用收尾时 lastThought 可能是中间推理，
  // 报告「AI 回答」（caseStepResults.answer）只认 true，避免把中间推理当结果）。
  ctx.lastThoughtIsFinal = false;
  const stepCountBefore = recorder.stepCount;
  const engineFailedBefore = engineFailed;
  const engineLogBefore = ctx.engineLog.length;
  const assertCountBefore = ctx.assertions.length;
  // 逐步状态日志：每步开始时输出序号/类型/目标，便于实时观察执行进度
  if (!flags.quiet) {
    const target = step.text || step.target || step.type;
    console.log(`[step ${stepIndex + 1}/${steps.length}] ▶ ${step.type} · ${String(target).slice(0, 60)}`);
  }
  // 坐标缓存键（§2.1）：步骤身份 + 该步骤内定位序号；每步重置 ordinal
  ctx.currentStepKey = { caseId: caseObj.source || caseObj.name || 'case', stepIndex };
  ctx.locateOrdinal = 0;
  ctx._msgStart = getMessages()?.length ?? 0;
  return { stepCountBefore, engineFailedBefore, engineLogBefore, assertCountBefore };
}

/**
 * 终态判定：断言失败 > 引擎累积失败。
 * 不查 stepsSince 中的 failed 记录——VLM 降级成功时初始 MISS 的 failed 记账仍在，
 * 但 engineFailed=false，整 run 应判 pass。aiWaitFor/net 直记账步的失败已在步内
 * 置 engineFailed，同样经此判 fail；stopOnFailure:false 只免 fail-fast 终止，
 * 不免终态失败（用例显式允许继续 ≠ 允许假通过）。
 * @returns {string} 最终 status
 */
function resolveFinalStatus(status, { ctx, engineFailed }) {
  if (ctx.assertions.some((assertion) => !assertion.passed)) return 'fail';
  if (engineFailed && status === 'pass') return 'fail';
  return status;
}

/**
 * 落一条 YAML 步级结果（报告契约 §2.2）：侧边栏按 YAML 步展示与详情「AI 回答」的数据源。
 * 状态口径：步骤异常 → error；本步引擎失败或断言失败 → failed；仅发生用户拒绝（cancelled）
 * 且本步无成功工具步 → cancelled；其余 finished。
 * 错误摘要优先级：步骤异常 → 本步 engineLog 首个 !ok 的 error → 断言判词 reason → 本步失败工具步的 error。
 * 记账失败不阻断 run（与 recorder 其它旁路同口径）。
 */
async function recordCaseStepOutcome({ ctx, recorder, step, stepIndex, stepStartedAt, stepCountBefore, engineLogBefore, assertCountBefore, engineFailed, engineFailedBefore, stepError }) {
  if (typeof recorder?.recordCaseStep !== 'function') return;
  const durationMs = Math.max(0, Date.now() - stepStartedAt);
  const engineFailedThisStep = engineFailed && !engineFailedBefore;
  const assertionsThisStep = (ctx.assertions ?? []).slice(assertCountBefore);
  const lastAssertion = assertionsThisStep.length ? assertionsThisStep[assertionsThisStep.length - 1] : null;
  const assertionFailed = !!lastAssertion && !lastAssertion.passed;
  const recorded = typeof recorder.stepsSince === 'function' ? recorder.stepsSince(stepCountBefore) : [];
  const stepLogs = (ctx.engineLog ?? []).slice(engineLogBefore);
  const badLog = stepLogs.find((e) => e && e.ok === false && e.error);
  const badRecorded = recorded.find((s) => s && s.error);
  const lastRecorded = recorded.length ? recorded[recorded.length - 1] : null;
  let status = 'finished';
  if (stepError) status = 'error';
  else if (engineFailedThisStep || assertionFailed) status = 'failed';
  else if (lastRecorded && lastRecorded.result === 'cancelled' && !recorded.some((s) => s.result === 'ok')) status = 'cancelled';
  const error = status === 'finished' ? null : (
    stepError
    ?? (badLog && badLog.error)
    ?? (assertionFailed ? lastAssertion.reason : null)
    ?? (badRecorded && badRecorded.error)
    ?? null
  );
  const answer = ANSWER_STEP_TYPES.has(step.type) && ctx.lastThoughtIsFinal ? (ctx.lastThought ?? null) : null;
  const datasets = await collectStepDatasets({ ctx, recorder, step, stepIndex, recorded });
  try {
    recorder.recordCaseStep({ index: stepIndex, status, durationMs, answer, error, datasets });
  } catch { /* 记账失败不阻断 run */ }
}

/**
 * 收集本 YAML 步写入的数据集（报告「提取结果」，契约 §2.2）：
 * 候选数据集名来自本步成功记账的 data_extract / data_store 工具步（target=数据集名）
 * 与 aiQuery 的 name 声明；按 _run+_step 从 store 回读归属本步的行（口径与断言样本一致：
 * 只算本 run 本步写入的，不混旧 run / 旧步骤数据）。
 * @returns {Array<{name:string, count:number, total:number, rows:object[]}>}
 */
async function collectStepDatasets({ ctx, recorder, step, stepIndex, recorded }) {
  const store = ctx.store;
  if (!store || typeof store.read !== 'function') return [];
  const names = new Set();
  for (const r of recorded ?? []) {
    if (r && DATASET_WRITE_TOOLS.has(r.type) && typeof r.target === 'string' && r.target
      && r.result !== 'failed' && r.result !== 'error' && r.result !== 'cancelled') {
      names.add(r.target);
    }
  }
  if (typeof step.name === 'string' && step.name) names.add(step.name);
  if (!names.size) return [];
  const runId = recorder.runId ?? null;
  const out = [];
  for (const name of names) {
    let rows;
    try { rows = await store.read(name); } catch { continue; }
    if (!Array.isArray(rows)) continue;
    const stepRows = rows.filter((row) => row && row._step === stepIndex && (runId == null || row._run === runId));
    const content = stepRows.slice(0, EXTRACT_ROWS_MAX).map((row) => {
      const { _id, _ts, _run, _step, ...rest } = row;
      try { return structuredClone(rest); } catch { return rest; }
    });
    out.push({ name, count: stepRows.length, total: rows.length, rows: content });
  }
  return out;
}

export async function runCaseLoop({ ctx, session, recorder, toolMap, planCache, gov, flags, caseObj, runDeadline, modelCfg } = {}) {
  const device = ctx.device;
  const steps = caseObj.steps;
  let status = 'pass';
  let engineFailed = false; // 引擎步失败标记（含降级后仍失败）：零断言用例不能因 exit 0 恒判 pass

  const lastTool = instrumentToolCalls(toolMap);
  const planKeyOf = makePlanKeyOf({ caseObj, device, ctx });

  // 非 tool 路径（aiWaitFor 等直记账的步）的报告取证截图：fire-and-forget
  const attachStepShot = makeAttachStepShot(device, recorder);
  // 步内第 2 轮起的 prompt 前先折叠 role:tool 历史（网关 400 防护）
  const foldForGateway = makeFoldForGateway(gov);

  const contextKeep = resolveContextKeepSteps({ flags, caseObj });
  const getMessages = makeMessagesReader(session);
  ctx.stepMsgCounts = []; // 每步产生的消息数（delta），供 pruneStepHistory 分段（delta 跨多轮剪枝稳定）
  ctx.windowPrunedSteps = 0; // 已被窗口折叠移出原文的步数（stepMsgCounts 只增不减，攒批门槛要按「保留步数」算）
  const pushStepMsgDelta = () => {
    try { ctx.stepMsgCounts.push(Math.max(0, (getMessages()?.length ?? 0) - (ctx._msgStart ?? 0))); } catch { /* 记账失败不阻断 */ }
  };

  // 循环级不变量：各职责函数经 state 显式取依赖，不做跨函数闭包捕获
  const state = { ctx, device, session, recorder, toolMap, planCache, gov, flags, caseObj, steps, runDeadline, modelCfg, attachStepShot, foldForGateway, planKeyOf, lastTool };

  // --continue/--session 恢复的历史可能含 role:tool 轮（网关 400）：主循环前先折叠一次
  try { gov.foldToolHistory(); session.refreshContext?.(); } catch { /* 折叠失败不阻断 */ }

  // 逐步骤调度。ai/aiQuery/aiAssert 的设备动作由工具记账包装自动写入 steps[]（§14.1），
  // 这里只记用例级的 net/sleep/aiWaitFor（它们不走工具层）。
  // ${var} 逐步插值（§7.5 执行期插值）：data_extract 运行期写入的变量对后续步骤生效。
  // 不做整体预插值——那样运行期变量永远取不到。
  for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
    status = guardStepBudget(status, { stepIndex, steps, ctx, runDeadline });
    if (status !== 'pass') break;
    const step = steps[stepIndex];
    const { stepCountBefore, engineFailedBefore, engineLogBefore, assertCountBefore } = beginStep({ step, stepIndex, state, engineFailed, getMessages });
    const stepStartedAt = Date.now();
    let stepError = null;
    try {
      const direct = await dispatchDirectStep({ step, stepIndex, state, engineFailed });
      engineFailed = direct.engineFailed;
      if (direct.handled) continue;
      // ai / aiQuery → agent prompt；aiAssert → 断言判定
      const stepText = interpolate(step.text, ctx.vars);
      engineFailed = await runAgentStep({ step, stepIndex, stepText, state, engineFailed });
    } catch (error) {
      // 步骤级异常不能静默吞掉（否则 run 会静默判 error 无任何线索）
      stepError = String(error?.message ?? error);
      console.error(`[step ${stepIndex}] ${step?.type ?? '?'} 异常: ${error?.stack || error?.message || error}`);
      status = 'error';
      break;
    } finally {
      pushStepMsgDelta();
      await recordCaseStepOutcome({
        ctx, recorder, step, stepIndex, stepStartedAt,
        stepCountBefore, engineLogBefore, assertCountBefore,
        engineFailed, engineFailedBefore, stepError,
      });
      status = applyFailFast(status, { stepIndex, engineFailed, engineFailedBefore, ctx, caseObj, steps });
      logStepResult({ step, stepIndex, steps, flags, stepStartedAt, stepFailed: status !== 'pass' });
      await applyContextGovernance({ ctx, gov, recorder, steps, caseObj, flags, contextKeep });
      try { session.refreshContext?.(); } catch { /* 刷新失败不阻断 */ }
    }
    // finally 中置 status='fail'/'error' 后，此处 break 退出循环
    if (status !== 'pass') break;
  }

  return { status: resolveFinalStatus(status, { ctx, engineFailed }), engineFailed };
}