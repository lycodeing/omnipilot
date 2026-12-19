// web_form_flow 快路径（原 src/tools/scenario.js 内联段机械搬迁；设计
// docs/superpowers/specs/2026-12-07-scenario-loop-tools-design.md §4.2）。
//
// web_form_flow —— Web 表单/问卷自主作答快路径（= tap_each_row 的 Web 二期）：
// a11y 树 + DOM 锚点定位（ctx.device 门面 dumpTree/locate/tap/inputText/scroll/waitForElement），
// ctx.chat（VLM）看压缩截图判定当前屏未答项。内置护栏（S4 实测教训，设计 §1）：
//   ① toggle 下拉先点触发、待选项展开进树后再选——收起态选项不进 a11y 树
//      （tmp/probe-aria-hidden.mjs 实证 15 vs 20 节点），并行点触发与选项必点空；
//   ② 翻页/提交前确认本页必填已答完；被校验拦回（报错/停留原页）先补全漏答再翻，
//      勿连续空点翻页（未答完点翻页会把按钮挤下 24px 反复点空）。
// 终止：stopWhen selector 或 scenario profile 的 terminal.text 任一可见（确定性树检测，不烧 token）。
//
// 本模块另含 web 段与 scenario.js 通用回退循环共用的流程原语（treeToText / findValidationError /
// detectTerminal / resolveTargetNode / waitReady 及共用常量与护栏正则）：随 web 段一并搬迁、
// 单源在本模块，scenario.js 从本模块 import 回用。依赖方向单向（scenario.js → 本模块），
// 本模块不 import scenario.js（避免循环 import）。若这些原语后续出现第三个消费者，
// 应抽为独立的 flow-primitives 模块。
//
// 依赖铁律（ARCHITECTURE §1）：只调 ctx.device 门面与共享件（profiles/loop-primitives），
// 不 import 会话编排（run-loop）。

import { flattenNodes, isZeroAreaBounds } from '../device/uitree.js';
import { matchSelector, inScreen } from '../device/locate.js';
import { captureCompressedScreen, PROMPT_IMAGE_MAX_WIDTH, PROMPT_IMAGE_QUALITY } from '../session/loop-primitives.js';
import { repairJson } from './ai.js';

// —— 命名常量（随 web 段搬迁；部分与 scenario.js 通用循环共用）——

/** 终态文本单次确定性检测预算（毫秒）：每轮都查，预算须小（树 dump ~100ms 级） */
const TERMINAL_CHECK_TIMEOUT_MS = 800;
/** 动作后等 UI 稳定的 settle（毫秒）：取 questionnaire profile.settleMs 同值，展开动画/校验渲染留窗口 */
const ACTION_SETTLE_MS = 700;
/** 同一目标连续处理次数上限：达到即判"操作未生效"（渲染挂死/误点），报错退出不空转 */
const MAX_SAME_TARGET_REPEATS = 3;
/** 连续空点翻页（点了翻页/提交但页面 hash 未变且无新报错）上限：达到即停，防设计 §1 的反复拦回空耗 */
const MAX_EMPTY_PAGE_ADVANCES = 2;
/** VLM 回复无法解析的连续容忍次数：超过即报错（偶发杂文容错，持续失败不空转） */
const MAX_INVALID_REPLIES = 2;
/** 错误日志截取的 VLM 原始回复字符数 */
const INVALID_REPLY_LOG_CHARS = 80;
/** 喂给 VLM 的树文本行数上限（防超长 prompt） */
const TREE_TEXT_MAX_LINES = 120;
/** 喂给 VLM 的单行文本截断长度 */
const TREE_TEXT_LINE_MAX_CHARS = 60;
/** 校验报错识别（护栏②的确定性信号，非 App 专有选择器——仅文案形态分类）。
 * 两类形态：
 *  A. 报错语气词：不能为空/漏答/格式不正确/为必填项 等（「带*为必填项」「以下均为必填」
 *     「未完成部分可稍后补充」是说明文案不是报错，须排除——评审发现）；
 *  B. 祈使补全指令：请+动作动词（请选择一个年龄段/请评分/请填写日期/请先勾选同意/请为每个方面评分…，
 *     S4 fixture 全部 11 条真实报错属此形态）。
 * placeholder 误伤面（请输入您的姓名/请选择城市）靠两道排除：
 *  ① placeholder 在 a11y 树里挂在输入控件上（clickable=true 已被 findValidationError 排除）；
 *  ② 独立文本节点的 placeholder 形态通常是「请输入您的X」敬语引导或省略号结尾——排除。 */
const VALIDATION_ERROR_STATEMENT = /不能为空|不可为空|漏答|漏填|格式不正确|格式错误|填写有误|为必填项|是必填|required/i;
const VALIDATION_ERROR_IMPERATIVE = /^请(选择|评分|填写|至少|先勾选|勾选|完善|补全|输入|为)/;
/** 说明/placeholder 文案排除：
 * - 可稍后/均为必填/带星号/说明/示例/省略号结尾 → 表单说明；
 * - 「请输入您的X」敬语引导 → placeholder 形态（报错用「请填写X」）；
 * - 裸「请选择X」（X 为短泛称如 城市/日期/类型）→ placeholder；报错都带具体字段限定词。 */
const VALIDATION_NOTE_EXCLUDE = /可稍后|均为必填|带\s*\*|说明|示例|例如|…$|\.\.\.$|^请输入您的/;
/** 裸 placeholder「请选择X」（X 为短泛称如 城市/日期/类型）：报错都带具体字段限定词 */
const BARE_PLACEHOLDER_SELECT = /^请选择(城市|日期|类型|地区|选项|时间|国家|省份)$/;
/** 翻页/提交/前进类按钮文本（确定性护栏用：报错在场时拦这类目标，非选择器硬编码——仅行为分类。
 * 含 S4 同意页「进入问卷」/欢迎页「开始填写」等前进钮——评审发现：枚举不全即盲区） */
const ADVANCE_TEXT_PATTERN = /^(下一[页部步]|继续|提交|保存|完成|进入|开始|next|submit|continue|start|enter)/i;
/** 输入类控件 cls 后缀（web.tree mapAriaNode：cls = 'web.' + role） */
const INPUT_ROLE_PATTERN = /^web\.(textbox|searchbox|spinbutton)$/;
/** 展开后可选项 cls 后缀（含 checkbox——S4 Q4 多选 role=checkbox，漏收会误拒在树选项）。
 * 不含 radio：S4 实测 Q1/Q3 的 radio 恒在树（非弹层），混入会让「代选第一个选项」
 * 跨题误点（把 Q1 的「18岁以下」当 Q2 下拉选项）。弹层选项真实形态是 option/listitem。 */
const OPTION_ROLE_PATTERN = /^web\.(option|menuitem|menuitemradio|menuitemcheckbox|checkbox|listitem)$/;
/** 全部可勾选 role（与 web.tree CHECKABLE_ROLES 同源）：已选中时 tap/answer/select 一律跳过——
 * toggle 型（checkbox/switch/menuitemcheckbox）防再点取消勾选；幂等型（radio/option/treeitem）
 * 防零进展空转触发挂死误判（S4 实测模型反复 answer 已选中的「26-35岁」）。 */
const CHECKABLE_ROLE_PATTERN = /^web\.(checkbox|menuitemcheckbox|option|radio|switch|menuitemradio|treeitem)$/;

// —— 可注入时序（单测压缩等待；生产缺省值与 questionnaire profile 同口径）——
/** 动作后 settle：展开动画/校验渲染/新页转场留窗口 */
const DEFAULT_SETTLE_MS = ACTION_SETTLE_MS;
/** 终态检测单次 waitForElement 预算 */
const DEFAULT_TERMINAL_TIMEOUT_MS = TERMINAL_CHECK_TIMEOUT_MS;

/**
 * 树 → 紧凑文本（喂 VLM 的场景感知输入）：每行 [全局下标] 角色 文本（可点/输入/禁用/屏外标记）。
 * 下标用 flat 全局序号（与共享 DSL index= 同口径——node.index 是兄弟序号，嵌套树重复且错位）。
 * 只保留有文本或有交互语义的节点，零面积节点跳过（收起态选项本就不进树，见设计 §1）。
 * size 给定时屏外节点标注「屏外」；enabled=false 标注「禁用」（VLM 得知须先满足前置条件）。
 */
export function treeToText(nodes, { maxLines = TREE_TEXT_MAX_LINES, size = null } = {}) {
  const lines = [];
  const flat = flattenNodes(nodes);
  for (let i = 0; i < flat.length; i++) {
    const node = flat[i];
    if (isZeroAreaBounds(node)) continue;
    const text = String(node.text || node.contentDesc || '').trim();
    const role = String(node.cls || '').replace(/^web\./, '');
    if (!text && !node.clickable) continue;
    const offscreen = size && !inScreen(node.bounds, size, flat);
    const disabled = node.enabled === false;
    // 勾选态标记（web.tree mapAriaNode 对可勾选 role 输出 checked）：模型必须能看到
    // 「已勾选」，否则会把生效的勾选再点一次 toggle 回退（S4 知情同意页振荡根因）。
    const checkedMark = node.checked === 'true' ? ' 已勾选(勿再点)' : node.checked === 'false' ? ' 未勾选' : node.checked === 'mixed' ? ' 半选' : '';
    const marks = `${node.clickable ? ' 可点' : ''}${INPUT_ROLE_PATTERN.test(node.cls) ? ' 输入框' : ''}${checkedMark}${disabled ? ' 禁用(需先满足前置条件)' : ''}${offscreen ? ' 屏外(需先滚动)' : ''}`;
    lines.push(`[${i}] ${role}「${text.slice(0, TREE_TEXT_LINE_MAX_CHARS)}」${marks}`);
    if (lines.length >= maxLines) break;
  }
  return lines.join('\n');
}

/**
 * 在扁平树里找第一个"校验报错"文本节点（护栏②的确定性信号）。
 * 只看非交互文本节点（报错文案不是按钮；placeholder 挂在输入控件上 clickable=true 被排除），
 * 短句（≤40字，报错是短提示）、排除说明文案形态。命中返回其文本。
 */
export function findValidationError(flatNodes) {
  for (const node of flatNodes) {
    if (node.clickable || isZeroAreaBounds(node)) continue;
    const text = String(node.text || '').trim();
    if (!text || text.length > 40) continue;
    if (VALIDATION_NOTE_EXCLUDE.test(text) || BARE_PLACEHOLDER_SELECT.test(text)) continue;
    if (VALIDATION_ERROR_STATEMENT.test(text) || VALIDATION_ERROR_IMPERATIVE.test(text)) return text;
  }
  return null;
}

/**
 * 解析 VLM 决策回复 → 归一动作对象。容忍代码围栏/前后杂文（repairJson 同款容错）。
 * 形态：{ action: 'answer'|'input'|'expand'|'select'|'advance'|'scroll'|'done', target?, value?, row? }
 * 无法解析返回 { action: 'invalid' }。
 */
export function parseFlowReply(raw) {
  let obj = null;
  try { obj = repairJson(raw); } catch { obj = null; }
  if (!obj || typeof obj !== 'object') return { action: 'invalid' };
  const action = String(obj.action ?? '').toLowerCase();
  if (!['answer', 'input', 'expand', 'select', 'advance', 'scroll', 'done'].includes(action)) return { action: 'invalid' };
  return {
    action,
    target: obj.target != null ? String(obj.target) : '',
    value: obj.value != null ? String(obj.value) : '',
    row: obj.row != null ? String(obj.row) : '',
    trigger: obj.trigger != null ? String(obj.trigger) : '',
    direction: obj.direction != null ? String(obj.direction) : 'down',
  };
}

/**
 * 构造每轮决策 prompt：goal + 场景策略（profile.strategy 注入）+ 当前屏树文本 + 校验报错事实。
 * 护栏话术与 profile.strategy 同源（设计 §5：共性知识走预设，不焊死引擎）。
 */
function buildDecisionPrompt({ goal, strategy, treeText, validationError, expanded }) {
  const parts = [
    `你是 Web 表单/问卷自动作答引擎。任务：${goal}`,
    '依据下方当前屏 a11y 树文本与随附截图，决定下一步**单个**动作，只输出一个 JSON 对象：',
    '{"action":"answer|input|expand|select|advance|scroll|done","target":"<目标文本，以下方树文本为准（aria-label 可能与截图视觉文案不同）>","value":"<input 时的填写值>","row":"<所属题目/字段前20字>","trigger":"<select 时若选项未展开，给出下拉触发钮的树文本>","direction":"<scroll 方向 down|up，漏答项在上方时 up 回补>"}',
    '规则：',
    '- answer=点选一个选项/单选/复选；input=向输入框填值（value 必填，日期用 YYYY-MM-DD）；',
    '- expand=点开下拉/弹层触发钮（收起态选项不在树里，必须先 expand，下一轮树里出现选项后再 select）；',
    '- select=从**已展开**的选项里点选一项；advance=点下一页/提交（仅当本页所有必填项均已作答）；',
    '- scroll=本屏没有可处理项时滚动（down 看下方/up 回看上方补漏）；done=任务全部完成。',
    '- 一次只做一个动作，禁止把下拉触发与选项当作两个并行目标。',
    '- 标注「已勾选(勿再点)」的控件不要重复 answer/select——换下一个「未勾选」项或其它未答题；本页全部已答则 advance。',
    '- 标注「禁用」的控件须先满足前置条件（如勾选同意）；标注「屏外」的目标须先滚动到屏内。',
  ];
  if (strategy?.length) parts.push('场景策略（必须遵守）：\n' + strategy.map((s) => '- ' + s).join('\n'));
  if (expanded) parts.push('注意：上一轮刚点开了下拉/弹层触发，本轮应优先从新出现的选项中 select。');
  if (validationError) parts.push(`系统事实：页面当前有校验报错「${validationError}」——说明本页有漏答/漏填项，必须先补全该项（answer/input），禁止 advance。`);
  parts.push('当前屏 a11y 树：\n' + (treeText || '（树为空）'));
  return parts.join('\n');
}

/**
 * 终态检测：stopWhen（显式优先）或 profile.terminal.text 任一可见。
 * 确定性树检测（复用门面，不烧模型 token）。多文本用 waitForAnyElement 一次查；
 * 门面无 waitForAnyElement 时退回逐条。
 * **中间页防假完成**：命中终态文本时若同屏仍有前进类按钮（继续评价/下一部分/开始填写等，
 * 排除「完成」本身），说明流程还有后续段——该命中不算最终终态（评审发现：
 * questionnaire.terminal 含「提交成功」，S4 结果汇总页后续还有追评→完成两页，
 * 不传 until 时会在中间页假完成）。设计 §5 terminal 值保留不动，引擎侧加确定性判别。
 * @returns {Promise<string|null>} 命中的终态标记；未命中 null
 */
async function detectTerminal(device, { stopWhen, terminalTexts, timeoutMs = DEFAULT_TERMINAL_TIMEOUT_MS }) {
  if (stopWhen) {
    try {
      const r = await device.waitForElement(stopWhen, { timeoutMs });
      if (r?.appeared) return stopWhen;
    } catch { /* 检测失败按未命中 */ }
    return null; // 显式 stopWhen 时不再查预设终态（用户意图优先）
  }
  const texts = (terminalTexts ?? []).filter(Boolean);
  if (!texts.length) return null;
  let hit = null;
  if (typeof device.waitForAnyElement === 'function') {
    try {
      const r = await device.waitForAnyElement(texts.map((t) => `text*=${t}`), { timeoutMs });
      if (r?.appeared) hit = texts.find((t) => String(r.matched ?? '').includes(`text*=${t}`)) ?? texts[0];
    } catch { /* 检测失败按未命中 */ }
  } else {
    for (const text of texts) {
      try {
        const r = await device.waitForElement(`text*=${text}`, { timeoutMs });
        if (r?.appeared) { hit = text; break; }
      } catch { /* 单条失败继续查下一条 */ }
    }
  }
  if (!hit) return null;
  // 中间页判别：同屏有前进类可点按钮（非「完成」类收束钮）→ 流程未走完，不算终态
  try {
    const tree = await device.dumpTree();
    const flat = flattenNodes(tree.nodes);
    const hasForwardButton = flat.some((n) => n.clickable && n.enabled !== false && !isZeroAreaBounds(n)
      && ADVANCE_TEXT_PATTERN.test(String(n.text || '').trim())
      && !/^(完成|done|finish)/i.test(String(n.text || '').trim()));
    if (hasForwardButton) return null;
  } catch { /* 树不可用时保守采信文本命中 */ }
  return hit;
}

/**
 * 终态文本来源：仅 profile.terminal.text（完成态文案）。
 * **不以 doneTexts 兜底**——doneTexts 语义是「完成判定参考按钮」（提交/下一部分），
 * 表单第一页就可见，text*= 包含匹配会零作答假完成（评审发现：比烧满预算更危险）。
 * 无 terminal 且未传 until 的旧式 profile：由循环的「自报 done + 无动作」收束路径兜底
 * （不假完成、也不无限烧轮数），并 log 提示补 terminal 配置。
 */
function terminalTextsOf(profile) {
  return profile?.terminal?.text ?? [];
}

/**
 * 在树中解析目标节点：精确文本优先，包含匹配按**在屏最小面积优先**（与 locate 主链
 * pickVisibleSmallest 同口径——取首个命中会误点包含目标文本的大容器）；
 * **enabled=false 不点**（disabled 按钮 tap ok:true 虚计进展，与主链 resolveClickable 口径对齐）；
 * **屏内过滤**（size 缺失时从 device.screenSize 兜底再取一次——冷启动期 size=null 放行
 * 屏外 bounds 会被 pickPoint 钳到边缘误点，评审发现）；
 * MISS 再走工具层共享 locateWithCache；无共享实例时退回 device.locate 并透传 vlm。
 * @param {object} locator { locateWithCache?, vlm?, size? }
 * @returns {Promise<{bounds, center, node}|null>}
 */
async function resolveTargetNode(device, flatNodes, target, locator = {}) {
  if (!target) return null;
  let size = locator.size ?? null;
  if (!size && typeof device.screenSize === 'function') {
    size = await device.screenSize().catch(() => null);
  }
  const usable = (node) => node && !isZeroAreaBounds(node) && node.enabled !== false
    && (!size || inScreen(node.bounds, size, flatNodes));
  // 精确匹配优先
  const exact = matchSelector(flatNodes, `text=${target}`);
  if (usable(exact?.node)) return { bounds: exact.node.bounds, center: exact.node.center, node: exact.node };
  // 包含匹配：收集全部候选，在屏最小面积优先（防大容器包含目标文本被误点）
  const containsCandidates = flatNodes.filter((n) => usable(n)
    && (String(n.text || '').includes(target) || String(n.contentDesc || '').includes(target)));
  if (containsCandidates.length) {
    const best = containsCandidates.sort((a, b) => areaOf(a.bounds) - areaOf(b.bounds))[0];
    return { bounds: best.bounds, center: best.center, node: best };
  }
  try {
    const located = typeof locator.locateWithCache === 'function'
      ? await locator.locateWithCache(target)
      : await device.locate(target, { vlm: locator.vlm ?? null });
    if (located?.ok && located.bounds) return { bounds: located.bounds, center: located.center ?? null, node: null };
  } catch { /* locate 失败按 MISS */ }
  return null;
}

const areaOf = ([l, t, r, b]) => Math.max(0, r - l) * Math.max(0, b - t);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 通用回退循环连续无进展轮数上限（画面 hash 不变 → 收束报错不空转；动作送达≠进展） */
const GENERIC_MAX_STALL_ROUNDS = 3;

/** 下拉触发钮识别：cls 语义（combobox/listbox/Spinner）或文本形态（请选择…/展开箭头结尾/
 * aria-label 型「XX下拉选择/XX下拉框」——web 树 text 取 a11y name，S4 真实触发钮
 * cls=web.button、text='使用频率下拉选择'，只认视觉文案形态会系统性失明，评审发现）。 */
const DROPDOWN_TRIGGER_CLS = /^web\.(combobox|listbox)$|android\.widget\.Spinner$/;
const DROPDOWN_TRIGGER_TEXT = /请选择…$|请选择\.\.\.$|[▼▾⌄]$|下拉(选择|框|菜单)$|展开(选项|列表)$/;
function isDropdownTrigger(node, targetText) {
  if (DROPDOWN_TRIGGER_CLS.test(String(node?.cls ?? ''))) return true;
  const text = String(node?.text || node?.contentDesc || targetText || '');
  return DROPDOWN_TRIGGER_TEXT.test(text) || DROPDOWN_TRIGGER_TEXT.test(String(targetText ?? ''));
}
/** 就绪门轮询间隔（profile.readyTimeoutMs 消费：冷启动首屏渲染窗口，不消耗 maxRounds） */
const READY_POLL_INTERVAL_MS = 500;

/**
 * 就绪门：等首屏树非空（冷启动转场+首屏渲染，profile.readyTimeoutMs 预算）。
 * 与 tap-each-row selector 模式 readyDeadline 同语义：就绪等待不消耗作答轮数。
 * 超时不硬失败（返回 false 由主循环继续尝试——VLM 看截图仍可能决策）。
 * deadline 给定时同步受总时长闸约束（不得白等满 readyTimeoutMs——评审发现）。
 */
async function waitReady(device, readyTimeoutMs, log, deadline = 0) {
  if (!(readyTimeoutMs > 0)) return true;
  const readyDeadline = Date.now() + readyTimeoutMs;
  while (Date.now() < readyDeadline) {
    if (deadline && Date.now() > deadline) { log('就绪门被总时长闸中断'); return false; }
    try {
      const tree = await device.dumpTree({ fresh: true });
      if (flattenNodes(tree.nodes).length > 0) return true;
    } catch { /* 转场中继续等 */ }
    await sleep(READY_POLL_INTERVAL_MS);
  }
  log(`就绪门超时（${readyTimeoutMs}ms 内首屏树为空），继续尝试`);
  return false;
}

// —— web 快路径：职责拆分段（编排见 runWebFormFlow；每段只做一件事，评审复杂度债清理）——

/** 轮首感知：fresh 树 + 压缩截图。dump 失败重试一次（SPA 慢转场），仍失败宽容
 * 走截图决策（与 generic 同口径，不硬失败误杀——评审发现）。 */
async function perceiveWebRound(device, settleMs, log) {
  let tree = null;
  try { tree = await device.dumpTree({ fresh: true }); } catch (e) {
    log(`轮首感知 dumpTree 失败（${e?.message ?? e}），settle 后重试`);
    await sleep(settleMs);
    try { tree = await device.dumpTree({ fresh: true }); } catch (e2) { log(`感知重试仍失败（${e2?.message ?? e2}），走截图决策`); }
  }
  const size = await device.screenSize?.().catch(() => null) ?? null;
  const flat = tree ? flattenNodes(tree.nodes) : [];
  const shot = await captureCompressedScreen(device, { maxWidth: PROMPT_IMAGE_MAX_WIDTH, quality: PROMPT_IMAGE_QUALITY });
  return {
    tree, size, flat,
    treeText: tree ? treeToText(tree.nodes, { size }) : '',
    validationError: findValidationError(flat),
    images: shot ? [{ data: shot.data, mimeType: shot.mimeType }] : [],
  };
}

/** 护栏⑤：expand 目标已展开（justExpanded 且同目标，或触发钮 expanded=true）→ 再点是 toggle 收起。
 * S4 实测：模型恒回 expand 同一触发把列表关掉，开↔关振荡烧满预算。改为确定性代选：
 * 刷新树里触发下方邻近区域第一个在屏未选中选项（防跨题误点恒在树的 radio）。
 * 位置在护栏①之前：代选转 select 后须经过护栏①的 optionVisible 校验（用刷新后的 flat）。
 * @returns {Promise<{skip:boolean, flat}>} skip=true 时本轮 continue；decision 可能被原地改写为 select。 */
async function autoPickExpandedOption({ device, decision, flat, size, justExpanded, lastExpandTarget, round, log }) {
  if (decision.action !== 'expand') return { skip: false, flat };
  const expandTriggerNode = flat.find((n) => isDropdownTrigger(n, decision.target)
    && (String(n.text || '').includes(decision.target) || String(n.contentDesc || '').includes(decision.target)));
  if (!((justExpanded && decision.target === lastExpandTarget) || expandTriggerNode?.expanded === true)) {
    return { skip: false, flat };
  }
  const refreshed = await device.dumpTree({ fresh: true }).catch(() => null);
  const nextFlat = refreshed ? flattenNodes(refreshed.nodes) : flat;
  const trigNode = nextFlat.find((n) => String(n.text || '').includes(decision.target) || String(n.contentDesc || '').includes(decision.target));
  const trigBottom = trigNode?.bounds?.[3] ?? 0;
  const firstOption = nextFlat.find((n) => OPTION_ROLE_PATTERN.test(String(n.cls)) && n.clickable
    && !isZeroAreaBounds(n) && n.enabled !== false && n.checked !== 'true'
    && (!size || inScreen(n.bounds, size, nextFlat))
    && n.bounds[1] >= trigBottom - 2 && n.bounds[1] <= trigBottom + 400);
  if (firstOption) {
    log(`「${decision.target}」已展开，代选第一个选项「${firstOption.text}」（第 ${round} 轮）`);
    decision.action = 'select';
    decision.target = firstOption.text;
    return { skip: false, flat: nextFlat, tree: refreshed ?? undefined, picked: true };
  }
  log(`「${decision.target}」已展开但无在屏选项，跳过重复 expand（防 toggle 收起，第 ${round} 轮）`);
  return { skip: true, flat: nextFlat, tree: refreshed ?? undefined };
}

/** 护栏①：select 只认已展开且在屏的选项（收起态选项不进树；屏外选项不可点）。
 * justExpanded=true 时仍校验目标是选项类控件——防 expand 后 select 任意在屏控件绕过护栏②。
 * @returns {{reject:boolean, redirected:boolean}} reject=本轮 continue；redirected=decision 已改写为 expand(trigger)。 */
function guardSelectVisibility({ decision, flat, size, round, log }) {
  if (decision.action !== 'select') return { reject: false, redirected: false };
  const optionVisible = flat.some((n) => OPTION_ROLE_PATTERN.test(String(n.cls)) && !isZeroAreaBounds(n)
    && n.enabled !== false
    && (!size || inScreen(n.bounds, size, flat))
    && (String(n.text || '').includes(decision.target) || String(n.contentDesc || '').includes(decision.target)));
  if (optionVisible) return { reject: false, redirected: false };
  if (!decision.trigger) {
    log(`select 被拒：选项「${decision.target}」不在当前树且未提供 trigger，要求先 expand（第 ${round} 轮）`);
    return { reject: true, redirected: false };
  }
  log(`select 被拒：选项「${decision.target}」不在当前树（下拉未展开），改点触发「${decision.trigger}」（第 ${round} 轮）`);
  decision.action = 'expand';
  decision.target = decision.trigger;
  return { reject: false, redirected: true };
}

/** advance 后段：settle 等新页渲染/校验报错。慢转场（动画>settleMs）多次重试：
 * 最多 3 次、间隔 settleMs——仅重试 1 次会把合法推进误杀为空点翻页（评审发现）。
 * 成功翻页判定：hash 变化且无报错且非"仅新增报错"形态（报错出现/按钮下移也改 hash）。
 * tap 本体在编排层共用执行段（advance 与 answer/select 同一次 tap，不得重复点击）。
 * @returns {Promise<{advanced:boolean, error:string|null, emptyAdvances?:number}>} error 非空=收束报错。 */
async function assessWebAdvance({ device, hashBefore, validationError, settleMs, emptyAdvances, log }) {
  let after = null;
  for (let attempt = 0; attempt < 3 && !after; attempt++) {
    await sleep(settleMs);
    try { after = await device.dumpTree({ fresh: true }); } catch (e) { log(`advance 后 dumpTree 失败（第 ${attempt + 1} 次：${e?.message ?? e}）`); }
    // dump 成功但 hash 未变：可能转场动画未完成，再等一轮再判
    if (after && after.hash === hashBefore && attempt < 2) after = null;
  }
  const newError = after ? findValidationError(flattenNodes(after.nodes)) : null;
  const errorAppeared = newError && !validationError;
  const advanced = !!(after && after.hash !== hashBefore && !errorAppeared);
  if (advanced && !newError) return { advanced: true, error: null };
  const next = emptyAdvances + 1;
  if (next >= MAX_EMPTY_PAGE_ADVANCES) {
    return { advanced: false, error: newError
      ? `翻页被校验拦回 ${next} 次（报错「${newError}」），停止空点翻页`
      : `连续 ${next} 次翻页页面未变化，停止空点翻页` };
  }
  return { advanced: false, error: null, emptyAdvances: next };
}

/** 画面级无进展收束（任务语义优先）：报错消失=补全生效算进展；hash 恒定且报错无变化才计 frozen
 * （web 勾选态已入 hash；Android 原生树选中态不进 hash，有效作答不误杀）。
 * @returns {Promise<{frozen:boolean}>} */
async function assessWebFrozen({ device, hashBefore, validationError }) {
  if (hashBefore == null) return { frozen: false };
  let hashNow = hashBefore;
  let errorNow = validationError;
  try {
    const nowTree = await device.dumpTree({ fresh: true });
    hashNow = nowTree?.hash ?? hashBefore;
    errorNow = findValidationError(flattenNodes(nowTree.nodes));
  } catch { /* 保持旧值 */ }
  const errorCleared = validationError && !errorNow;
  return { frozen: hashNow === hashBefore && !errorCleared };
}

/** web 快路径跨轮收束状态（主循环只编排，计数与判定集中在 advanceWebCounters）。 */
function makeWebFlowState() {
  return {
    lastTargetKey: '',
    sameTargetRepeats: 0,
    invalidReplies: 0,
    emptyAdvances: 0,
    justExpanded: false,
    doneWithoutTerminal: 0,
    selectRejected: 0,
    frozenRounds: 0, // 画面级无进展计数（模型轮换目标绕过 sameTargetRepeats 的兜底）
    skippedChecked: 0, // 连续跳过已选中项计数（模型感知失明兜底，不烧满预算）
    lastExpandTarget: '', // 上轮 expand 的触发目标（同目标重复 expand=toggle 收起，须拦）
  };
}

/** 护栏②：校验报错在场时禁止翻页/提交/前进——按**目标行为文本**判定，
 * 不绑模型自报的动作名（answer/select 指向翻页钮同样拦，与 generic 同口径）。
 * @returns {string|null} 非空=收束报错；null 且 blocked=true 时本轮 continue。 */
function guardWebAdvanceBlocked({ decision, validationError, st, round, log }) {
  const isAdvanceTarget = ADVANCE_TEXT_PATTERN.test(decision.target);
  if (!(validationError && (decision.action === 'advance' || ((decision.action === 'answer' || decision.action === 'select') && isAdvanceTarget)))) {
    return { blocked: false, error: null };
  }
  log(`校验拦回：页面有报错「${validationError}」，拒绝前进「${decision.target}」，要求先补全（第 ${round} 轮）`);
  st.justExpanded = false;
  if (++st.emptyAdvances >= MAX_EMPTY_PAGE_ADVANCES) {
    return { blocked: true, error: `翻页被校验拦回 ${st.emptyAdvances} 次（报错「${validationError}」），停止空点翻页` };
  }
  return { blocked: true, error: null };
}

/** 目标 MISS / 护栏③已选中 / 同目标重复 三段收束计数（执行前共用）。
 * @returns {{skip:boolean, error:string|null}} skip=true 本轮 continue。 */
function trackWebTarget({ decision, resolved, st, round, log }) {
  if (!resolved) {
    // 目标 MISS：不空点。连续同目标 MISS 计数兜底挂死
    const key = `miss:${decision.target}`;
    if (key === st.lastTargetKey && ++st.sameTargetRepeats >= MAX_SAME_TARGET_REPEATS) {
      return { skip: true, error: `目标「${decision.target}」连续 ${st.sameTargetRepeats} 轮无法定位` };
    }
    st.lastTargetKey = key;
    st.justExpanded = false;
    return { skip: true, error: null };
  }
  // 护栏③：可勾选控件已选中时跳过 answer/select——checkbox/switch 再点会取消勾选
  // （S4 知情同意页振荡根因）；radio/option 幂等但重复点是零进展空转。
  // 跳过不计 sameTargetRepeats（不是渲染挂死），但计 skippedChecked——连续多轮
  // 模型仍 targeting 已选中项 = 感知失明，收束报错（与 stall 同口径）。
  if ((decision.action === 'answer' || decision.action === 'select')
    && CHECKABLE_ROLE_PATTERN.test(resolved.node?.cls ?? '') && resolved.node?.checked === 'true') {
    log(`「${decision.target}」已选中，跳过 ${decision.action}（防 toggle 回退/零进展空转，第 ${round} 轮）`);
    st.justExpanded = false;
    if (++st.skippedChecked >= MAX_SAME_TARGET_REPEATS) {
      return { skip: true, error: `模型连续 ${st.skippedChecked} 轮 targeting 已选中项「${decision.target}」（感知失明），停止` };
    }
    return { skip: true, error: null };
  }
  st.skippedChecked = 0;
  const targetKey = `${decision.action}:${decision.target}`;
  if (targetKey === st.lastTargetKey) {
    if (++st.sameTargetRepeats >= MAX_SAME_TARGET_REPEATS) {
      return { skip: false, error: `同一目标「${decision.target}」连续 ${st.sameTargetRepeats} 轮操作未生效（疑似渲染挂死/误点）` };
    }
  } else {
    st.sameTargetRepeats = 0;
    st.lastTargetKey = targetKey;
  }
  return { skip: false, error: null };
}

/** 单动作执行 outcome 统一形状：error 非空=整步收束报错；next=本轮 continue；
 * answered/pages=计数增量；frozenCheck=需要画面级无进展复核（input 成功/answer/select 路径）。 */
const WEB_OUTCOME = { error: null, next: false, answered: 0, pages: 0, frozenCheck: false };

/** input 执行段：缺 value 报错；回读不一致宽容（页面脚本规范化输入值常见，
 * 给模型换策略机会，与 runGenericLoop 口径一致）；成功计作答。 */
async function executeWebInput({ device, decision, resolved, st, settleMs, onAction, log }) {
  if (!decision.value) return { ...WEB_OUTCOME, error: `input 动作缺 value（目标「${decision.target}」）` };
  let ir;
  try { ir = await device.inputText(resolved.bounds, decision.value, { clear: true }); } catch (e) { return { ...WEB_OUTCOME, error: `inputText 失败: ${e?.message ?? e}` }; }
  if (ir?.ok === false) {
    log(`input 回读不一致（「${decision.target}」：${ir.error ?? '未知'}），继续下一轮复核`);
    st.justExpanded = false;
    await sleep(settleMs);
    return { ...WEB_OUTCOME, next: true };
  }
  if (onAction) { try { await onAction({ op: 'input', target: decision.target, value: decision.value, ok: true }); } catch { /* 取证失败不阻断 */ } }
  st.justExpanded = false;
  return { ...WEB_OUTCOME, answered: 1, frozenCheck: true };
}

/** tap 家族执行段（answer/select/expand/advance 共用一次 tap）。
 * answer/select：answered 生效复核——目标须是交互控件（clickable），点中静态题干不计作答
 * （tap ok:true 只表示坐标送达，与安卓视觉模式像素校验同语义的最低确定性口径）；
 * 不清 emptyAdvances——tap 送达≠补全生效，只有 advance 确认推进且无报错才清零。
 * expand：settle 等展开动画，下一轮 fresh 树里才有选项——绝不本轮追点选项（护栏①核心）。
 * advance：tap 后交 assessWebAdvance 判推进（慢转场重试/报错形态判别）。 */
async function executeWebTapAction({ device, decision, resolved, st, hashBefore, validationError, settleMs, onAction, log }) {
  let tr;
  try { tr = await device.tap(resolved.bounds); } catch (e) { return { ...WEB_OUTCOME, error: `tap 失败: ${e?.message ?? e}` }; }
  if (tr?.ok === false) return { ...WEB_OUTCOME, error: `tap 失败: ${tr.error ?? '未知'}` };
  if (decision.action === 'answer' || decision.action === 'select') {
    let answered = 0;
    if (resolved.node?.clickable) {
      answered = 1;
      if (onAction) { try { await onAction({ op: decision.action, target: decision.target, ok: true }); } catch { /* 取证失败不阻断 */ } }
    } else {
      log(`answer/select 目标「${decision.target}」非交互控件，不计作答`);
    }
    st.justExpanded = false;
    st.lastExpandTarget = '';
    return { ...WEB_OUTCOME, answered, frozenCheck: true };
  }
  if (decision.action === 'expand') {
    st.justExpanded = true;
    st.lastExpandTarget = decision.target;
    await sleep(settleMs);
    return { ...WEB_OUTCOME, next: true };
  }
  st.justExpanded = false;
  st.lastExpandTarget = '';
  if (decision.action === 'advance') {
    const adv = await assessWebAdvance({ device, hashBefore, validationError, settleMs, emptyAdvances: st.emptyAdvances, log });
    if (adv.error) return { ...WEB_OUTCOME, error: adv.error };
    if (adv.advanced) {
      st.emptyAdvances = 0; // 唯一恢复路径：确认页面推进且无报错
      st.lastTargetKey = '';
      st.sameTargetRepeats = 0;
      return { ...WEB_OUTCOME, pages: 1, next: true };
    }
    st.emptyAdvances = adv.emptyAdvances ?? st.emptyAdvances;
    return { ...WEB_OUTCOME, next: true };
  }
  return { ...WEB_OUTCOME, frozenCheck: true };
}

/** scroll 执行段：到底/到顶仍无可处理项再给一轮决策机会；连续两轮边界无动作 → 收束报错（不假完成）。 */
async function executeWebScroll({ device, decision, st }) {
  st.justExpanded = false;
  let sr;
  const dir = decision.direction === 'up' ? 'up' : 'down';
  try { sr = await device.scroll(dir, { max: 1, stopWhenNoChange: true }); } catch (e) { return { ...WEB_OUTCOME, error: `scroll 失败: ${e?.message ?? e}` }; }
  if (!sr?.changed) {
    const boundaryKey = `__boundary_${dir}__`;
    if (st.lastTargetKey === boundaryKey) return { ...WEB_OUTCOME, error: `已滚到页面${dir === 'up' ? '顶部' : '底部'}但任务未完成（终态未出现）` };
    st.lastTargetKey = boundaryKey;
  } else {
    st.lastTargetKey = '';
    st.sameTargetRepeats = 0;
  }
  return { ...WEB_OUTCOME, next: true };
}

/** done 自报复核段：自报完成不作数——必须过确定性终态检测（防长篇散文 incidental
 * 完成误判，与马拉松同口径）；连续自报 done 而终态永不可见 → 收束（不烧满预算）。
 * @returns {Promise<{confirmed:boolean, error:string|null}>} */
async function confirmWebSelfDone({ device, stopWhen, terminalTexts, timeoutMs, st, round, log }) {
  const hit = await detectTerminal(device, { stopWhen, terminalTexts, timeoutMs });
  if (hit) return { confirmed: true, error: null };
  log(`模型自报 done 但终态未见（第 ${round} 轮），继续`);
  if (++st.doneWithoutTerminal >= GENERIC_MAX_STALL_ROUNDS) {
    return { confirmed: false, error: `模型连续 ${st.doneWithoutTerminal} 轮自报完成但终态未出现，停止` };
  }
  return { confirmed: false, error: null };
}

/** 护栏⑤①编排段：expand 已展开代选 + select 可见性校验（含 selectRejected 收束计数）。
 * @returns {Promise<{skip:boolean, error:string|null, flat, tree}>} tree undefined=未刷新。 */
async function applyWebOptionGuards({ device, decision, flat, size, st, round, log }) {
  const picked = await autoPickExpandedOption({ device, decision, flat, size, justExpanded: st.justExpanded, lastExpandTarget: st.lastExpandTarget, round, log });
  if (picked.picked) st.justExpanded = false; // 代选转 select，展开记忆清零
  if (picked.skip) { st.justExpanded = false; return { skip: true, error: null, flat: picked.flat, tree: picked.tree }; }
  const vis = guardSelectVisibility({ decision, flat: picked.flat, size, round, log });
  if (vis.reject) {
    st.justExpanded = false;
    if (++st.selectRejected >= MAX_SAME_TARGET_REPEATS) {
      return { skip: true, error: `select 连续 ${st.selectRejected} 轮被拒（选项「${decision.target}」不在树且无 trigger），停止`, flat: picked.flat, tree: picked.tree };
    }
    return { skip: true, error: null, flat: picked.flat, tree: picked.tree };
  }
  if (decision.action === 'select') st.selectRejected = 0; // 原口径：仅 select 路径清零计数
  return { skip: false, error: null, flat: picked.flat, tree: picked.tree };
}

/**
 * web_form_flow 主循环。deps 全部注入便于 mock 单测。
 * settleMs 缺省消费 profile.settleMs（form=400/questionnaire=700，profile 时序调优契约）；
 * 显式注入优先（单测压缩等待）。
 * @returns {Promise<{ok:boolean, done:boolean, rounds:number, answered:number, pages:number, error?:string}>}
 */
export async function runWebFormFlow({ device, chat, goal, profile, stopWhen = null, maxRounds = 60, settleMs = null, terminalTimeoutMs = DEFAULT_TERMINAL_TIMEOUT_MS, locator = {}, deadline = 0, onAction = null, log = () => {} }) {
  const result = { ok: false, done: false, rounds: 0, answered: 0, pages: 0, error: null };
  if (typeof chat !== 'function') { result.error = 'web_form_flow 需要模型配置（ctx.chat / ASK_MODEL_*）'; return result; }
  const effectiveSettleMs = settleMs ?? profile?.settleMs ?? DEFAULT_SETTLE_MS;
  const terminalTexts = terminalTextsOf(profile);
  const strategy = profile?.strategy ?? [];
  if (!stopWhen && !terminalTexts.length) log('预设无 terminal.text 且未传 stopWhen：终态只能靠模型自报收束，建议补 terminal 配置');
  await waitReady(device, profile?.readyTimeoutMs ?? 0, log, deadline);
  const st = makeWebFlowState();

  for (let round = 1; round <= maxRounds; round++) {
    result.rounds = round;
    if (deadline && Date.now() > deadline) { result.error = '超时间预算（deadline），提前收束'; return result; }
    // —— 终态优先：每轮开头确定性检测（stopWhen / terminal.text），命中即收束 ——
    const terminalHit = await detectTerminal(device, { stopWhen, terminalTexts, timeoutMs: terminalTimeoutMs });
    if (terminalHit) {
      result.done = true;
      result.ok = true;
      log(`终态命中「${terminalHit}」（第 ${round} 轮）`);
      return result;
    }
    // —— 感知：fresh 树 + 压缩截图（失败重试+宽容口径见 perceiveWebRound）——
    const perceived = await perceiveWebRound(device, effectiveSettleMs, log);
    let tree = perceived.tree;
    const size = perceived.size;
    let flat = perceived.flat; // 护栏⑤代选时刷新重赋值
    const treeText = perceived.treeText;
    const validationError = perceived.validationError;
    const images = perceived.images;
    // —— 决策：VLM 单动作 ——
    let raw;
    try {
      raw = await chat(buildDecisionPrompt({ goal, strategy, treeText, validationError, expanded: st.justExpanded }), { images });
    } catch (e) { result.error = `VLM 调用失败: ${e?.message ?? e}`; return result; }
    const decision = parseFlowReply(raw);
    if (decision.action === 'invalid') {
      if (++st.invalidReplies > MAX_INVALID_REPLIES) { result.error = `VLM 回复无法解析: ${String(raw).slice(0, INVALID_REPLY_LOG_CHARS)}`; return result; }
      continue;
    }
    st.invalidReplies = 0;
    if (decision.action === 'done') {
      const selfDone = await confirmWebSelfDone({ device, stopWhen, terminalTexts, timeoutMs: terminalTimeoutMs, st, round, log });
      if (selfDone.confirmed) { result.done = true; result.ok = true; return result; }
      if (selfDone.error) { result.error = selfDone.error; return result; }
      continue;
    }
    st.doneWithoutTerminal = 0;
    // —— 护栏②：报错在场禁前进（见 guardWebAdvanceBlocked）——
    const blocked = guardWebAdvanceBlocked({ decision, validationError, st, round, log });
    if (blocked.error) { result.error = blocked.error; return result; }
    if (blocked.blocked) continue;
    // —— 护栏⑤①：expand 代选 + select 可见性（见 applyWebOptionGuards）——
    const guarded = await applyWebOptionGuards({ device, decision, flat, size, st, round, log });
    flat = guarded.flat;
    if (guarded.tree !== undefined) tree = guarded.tree; // 刷新成功才更新 hash 基线（失败保持旧树，与原行为一致）
    if (guarded.error) { result.error = guarded.error; return result; }
    if (guarded.skip) continue;
    if (decision.action === 'scroll') {
      const so = await executeWebScroll({ device, decision, st });
      if (so.error) { result.error = so.error; return result; }
      continue;
    }
    // —— 目标解析 + MISS/已选中/同目标重复收束（见 trackWebTarget）——
    const resolved = await resolveTargetNode(device, flat, decision.target, { ...locator, size });
    const tracked = trackWebTarget({ decision, resolved, st, round, log });
    if (tracked.error) { result.error = tracked.error; return result; }
    if (tracked.skip) continue;
    const hashBefore = tree?.hash ?? null;
    // —— 执行段分发（input / tap 家族），outcome 统一收束 ——
    const outcome = decision.action === 'input'
      ? await executeWebInput({ device, decision, resolved, st, settleMs: effectiveSettleMs, onAction, log })
      : await executeWebTapAction({ device, decision, resolved, st, hashBefore, validationError, settleMs: effectiveSettleMs, onAction, log });
    if (outcome.error) { result.error = outcome.error; return result; }
    result.answered += outcome.answered;
    result.pages += outcome.pages;
    if (outcome.next) continue;
    // —— 画面级无进展收束（见 assessWebFrozen：任务语义优先，报错消失算进展）——
    if (outcome.frozenCheck) {
      const frozen = await assessWebFrozen({ device, hashBefore, validationError });
      if (frozen.frozen) {
        if (++st.frozenRounds >= GENERIC_MAX_STALL_ROUNDS * 2) {
          result.error = `连续 ${st.frozenRounds} 轮画面无变化（渲染挂死或动作未生效），停止`;
          return result;
        }
      } else {
        st.frozenRounds = 0;
      }
    }
    await sleep(effectiveSettleMs);
  }
  // 轮数耗尽：终态最后再查一次（可能刚好在窗口边缘完成）
  const finalHit = await detectTerminal(device, { stopWhen, terminalTexts, timeoutMs: terminalTimeoutMs });
  if (finalHit) { result.done = true; result.ok = true; return result; }
  result.error = `maxRounds=${maxRounds} 轮耗尽仍未达终态`;
  return result;
}

// —— 通用流程原语导出（scenario.js 通用回退循环复用；单源在本模块）——
export {
  sleep,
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
};
