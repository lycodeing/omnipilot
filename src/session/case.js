// 用例装载器（§13.2）：OmniPilot 步骤 DSL。
//
// 步骤命令集与类型集合见 case-steps.js；参数表与取值转换见 case-params.js；
// 循环计划与等待文本语义见 case-loop.js。本文件负责逐行解析：
// 顶层键 / appInit 块 / 步骤项 / 续行四类行各归其函数。
//
// 多行参数：`- aiInput: 输入框` 后跟缩进的 `value: xxx` 等行，按参数写入步骤字段。
// ${var} 执行期插值（§7.5）。

import { PARAM_KEYS_BY_TYPE, PARAM_KEYS, coerce, unquote } from './case-params.js';
import {
  QUERY_TYPES, WAIT_TYPES,
  ENGINE_TYPES, COORD_TYPES, ALL_TYPES,
  normalizeType, buildToolCall,
} from './case-steps.js';
import { waitSelectorFromText, resolveLoopPlan, extractWaitTimeout } from './case-loop.js';
export { waitSelectorFromText, resolveLoopPlan };
// 转口导出：兼容经 case.js 引用这些符号的既有消费者（test/ 直接 import；
// 生产代码 run-loop.js / viewer 已直连 case-steps.js）。
export {
  QUERY_TYPES, ENGINE_TYPES, COORD_TYPES,
  normalizeType, buildToolCall,
};

// 坐标字面量：`{ x: 135, y: 2115 }` / `{x:135,y:2115}` / `135, 2115` / `135 2115`
// 引号包裹的键名 JSON 形态也认（`{"x":135,"y":2115}`）。返回 {x,y} 或 null。
export function parseCoords(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  // 显式键名形态（x/y 或缺省 w/h 混写都不认，只要 x 与 y）
  const kx = /["']?x["']?\s*[:：]\s*(-?\d+(?:\.\d+)?)/i.exec(s);
  const ky = /["']?y["']?\s*[:：]\s*(-?\d+(?:\.\d+)?)/i.exec(s);
  if (kx && ky) return { x: Math.round(Number(kx[1])), y: Math.round(Number(ky[1])) };
  // 裸数字对形态（"135, 2115" / "135 2115"）
  const cleaned = s.replace(/["']/g, '').trim();
  const braceStart = cleaned.indexOf('{');
  const braceEnd = cleaned.indexOf('}');
  const inner = braceStart >= 0 && braceEnd > braceStart ? cleaned.slice(braceStart + 1, braceEnd).trim() : cleaned;
  if (inner.includes(' ') || inner.includes('\t')) {
    const parts = inner.replace(/[,，]/g, ' ').split(' ').filter(Boolean);
    if (parts.length === 2 && isCoordinateNumber(parts[0]) && isCoordinateNumber(parts[1])) {
      return { x: Math.round(Number(parts[0])), y: Math.round(Number(parts[1])) };
    }
  }
  return null;
}

// 裸坐标数字：可选负号 + 纯数字，最多一个小数点（拒绝 .5 / 1.2.3 / 1e3）
function isCoordinateNumber(token) {
  let body = String(token);
  if (body.startsWith('-')) body = body.slice(1);
  if (!body) return false;
  const segments = body.split('.');
  if (segments.length > 2) return false;
  return segments.every((segment) => segment.length > 0 && [...segment].every((ch) => ch >= '0' && ch <= '9'));
}

export class CaseParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CaseParseError';
  }
}

function stripComment(line) {
  // 去掉行尾注释（引号内的 # 不算）
  let out = '';
  let inS = false, inD = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inD) inS = !inS;
    else if (ch === '"' && !inS) inD = !inD;
    else if (ch === '#' && !inS && !inD) break;
    out += ch;
  }
  return out;
}

// —— DSL 解析器：按「顶层键 / appInit 块 / 步骤项 / 续行」四类行拆分 ——
// 各职责块为模块级命名函数，解析状态经 ctx 显式传入；warnings 统一带 `${source}:${lineNo}` 前缀。

// 真假字面量：真值口径与 case-params.js coerce 的布尔参数一致（true/yes/on/1）；
// 假值多认一个 0（stopOnFailure: 0 也视为 false）。
const TRUTHY_LITERAL = /^(true|yes|on|1)$/i;
const FALSY_LITERAL = /^(false|no|off|0)$/i;
const isTruthyLiteral = (s) => TRUTHY_LITERAL.test(s);

// 行视图：去注释后的文本 + 缩进 + 1 基行号
function toLineView(rawLine, lineNo) {
  const text = stripComment(rawLine);
  return { text: text.trim(), indent: text.match(/^\s*/)[0].length, lineNo };
}

// steps:/flow: 起始行（flow 是外部框架别名，sleep >100 在该形态下按毫秒兼容）
const STEPS_HEADER = /^(?:steps|flow)[:：]?$/;
const FLOW_HEADER = /^flow[:：]?$/;
const isStepsHeader = (text) => STEPS_HEADER.test(text);

// 顶层键表：识别 → 取值写入 caseObj。只在进入 steps 之前识别（调用方保证）。
// allowCoords 特殊：CLI --allow-coords（ctx.cliAllowCoords===true）优先，YAML 值不能关掉它。
const TOP_LEVEL_KEYS = [
  {
    re: /^name\s*[:：]/,
    apply: (caseObj, value) => { caseObj.name = unquote(value); },
  },
  {
    // 步骤上下文窗口（正整数=保留最近 N 步原文；all=保留全部；缺省 3）。
    // CLI --context-steps 优先于本值（设计依据 docs/CONTEXT-COMPRESSION-RESEARCH.md）。
    re: /^context\s*[:：]/,
    apply: (caseObj, value, view, ctx) => {
      const v = unquote(value).trim();
      if (/^(all|全部)$/i.test(v)) caseObj.context = 'all';
      else if (Number(v) >= 1) caseObj.context = Number(v);
      else ctx.warnings.push(`${ctx.source}:${view.lineNo} context 值 "${v}" 无法解析（应为正整数或 all），忽略`);
    },
  },
  {
    // 坐标步开关（DESIGN.md 的逃生口）。必须先于 steps: 声明。
    re: /^allowCoords\s*[:：]/i,
    apply: (caseObj, value, view, ctx) => {
      if (ctx.cliAllowCoords === true) return; // CLI 已强制开启，忽略 YAML 值
      caseObj.allowCoords = isTruthyLiteral(unquote(value).trim());
    },
  },
  {
    // 目标 App 显式声明，使 --pregrant 精确授权，不依赖从步骤文本猜测包名。
    re: /^targetPackage\s*[:：]/,
    apply: (caseObj, value) => { caseObj.targetPackage = unquote(value).trim(); },
  },
  {
    // 目标平台（android/web/…）。缺省不写 → 消费方按 android 兜底（向后兼容）。
    // 合法性在装配期由 resolvePlatform 校验（未知平台响亮报错），parser 只负责取值。
    re: /^platform\s*[:：]/,
    apply: (caseObj, value) => { caseObj.platform = unquote(value).trim().toLowerCase(); },
  },
  {
    // 步骤失败后是否终止后续执行（默认 true）；false 时继续跑完剩余步骤。
    re: /^stopOnFailure\s*[:：]/,
    apply: (caseObj, value) => { caseObj.stopOnFailure = !FALSY_LITERAL.test(unquote(value).trim()); },
  },
];

// 识别顶层键之一并写入 caseObj；未命中返回 false（appInit 块由主循环单独分派）
function parseTopLevelKey(caseObj, view, ctx) {
  for (const { re, apply } of TOP_LEVEL_KEYS) {
    if (re.test(view.text)) {
      apply(caseObj, view.text.replace(re, ''), view, ctx);
      return true;
    }
  }
  return false;
}

const APP_INIT_MAX_WAIT_MS = 120_000; // 上限对齐 profiles readyTimeoutMs 惯例
const APP_INIT_HEADER = /^appInit\s*[:：]\s*$/;

// appInit 子键归一：clearData 真假字面量 / launchWaitMs 数值钳制；非法值与未知子键 warn（带子键行号）
function applyAppInitSubKey(appInit, key, val, { source, lineNo, warnings }) {
  if (key === 'clearData') {
    appInit.clearData = isTruthyLiteral(val);
    return;
  }
  if (key === 'launchWaitMs') {
    const parsed = Number(val);
    if (Number.isFinite(parsed) && parsed >= 0) appInit.launchWaitMs = Math.min(parsed, APP_INIT_MAX_WAIT_MS);
    else warnings.push(`${source}:${lineNo} appInit.launchWaitMs "${val}" 无效（应为 ≥0 的数字），忽略`);
    return;
  }
  warnings.push(`${source}:${lineNo} appInit 未知子键 "${key}"，忽略`);
}

// 读取 appInit 块的缩进子键；空行/纯注释行跳过而非截断块。
// 返回新游标 nextIndex（指向块内最后消费的行），不改外层游标。
function parseAppInitBlock(lines, startIndex, parentIndent, ctx) {
  const appInit = {};
  let i = startIndex;
  while (i + 1 < lines.length) {
    const view = toLineView(lines[i + 1], i + 2);
    if (!view.text) { i++; continue; }
    if (view.indent <= parentIndent) break;
    i++;
    const subKv = view.text.match(/^(\w+)[ \t]*[:：](.*)$/);
    if (subKv) applyAppInitSubKey(appInit, subKv[1], unquote(subKv[2]).trim(), { ...ctx, lineNo: view.lineNo });
  }
  return { appInit, nextIndex: i };
}

// 坐标步（tap）：默认拒绝，需 allowCoords 显式开启（装载期门控，CLI true 已在 ctx 生效）
function parseCoordStep(type, rawValue, { source, lineNo, caseObj }) {
  const pt = parseCoords(unquote(rawValue));
  if (!pt) {
    throw new CaseParseError(
      `${source}:${lineNo} 步骤命令 "${type}:" 只接受坐标（如 { x: 135, y: 2115 }）；` +
      `语义点击请用 "aiTap: <可见文本>"（DESIGN.md 禁止把坐标写进用例，除 allowCoords 逃生口）`,
    );
  }
  if (!caseObj.allowCoords) {
    throw new CaseParseError(
      `${source}:${lineNo} 坐标步骤 "${type}: { x: ${pt.x}, y: ${pt.y} }" 被拒绝：` +
      '把坐标写进用例违反 DESIGN.md 的禁裸坐标裁定。' +
      '如确有需要，在用例顶层（steps: 之前）加 "allowCoords: true"，或运行时传 --allow-coords',
    );
  }
  return { type, x: pt.x, y: pt.y };
}

// sleep：flow 形态（外部框架）>100 按毫秒兼容并 warn；steps 形态 >100 秒/毫秒歧义一律报错
function parseSleepStep(rawValue, { source, lineNo, isFlow, warnings }) {
  const step = { type: 'sleep' };
  const rawV = Number(unquote(rawValue)) || 0;
  if (isFlow) {
    if (rawV > 100) {
      step.seconds = rawV / 1000;
      warnings.push(`${source}:${lineNo} sleep 值 ${rawV} 按毫秒解释为 ${step.seconds}s（外部框架写法）`);
    } else step.seconds = rawV;
    return step;
  }
  if (rawV > 100) {
    throw new CaseParseError(`${source}:${lineNo} sleep 值 ${rawV} 歧义（秒还是毫秒？）：秒请直接写 ≤100，毫秒请用参数行 ms: ${rawV}`);
  }
  step.seconds = rawV;
  return step;
}

// aiWaitFor 内联时长后缀：'等「热榜」出现 12s' → text + timeout（毫秒）。
// 引号内不提取（目标文案含数字+单位时不被误吞）；显式 timeout: 参数行优先（见 applyParamLine）。
function parseWaitStep(rawValue) {
  const extracted = extractWaitTimeout(unquote(rawValue));
  const step = { type: 'aiWaitFor', text: extracted.text };
  if (extracted.timeoutMs != null) {
    step.timeout = extracted.timeoutMs;
    step._inlineTimeout = true; // 内部标记：参数行同写时 warn 冲突用，warnUnknownParams 前清除
  }
  return step;
}

// 未知命令报错与提示文案：拼错命令整行当自然语言任务喂给 agent 会让命令语义静默降级、
// 断言全灭且无告警——ASCII 标识符形态的 "key: value" 几乎必然是写错的步骤命令，必须响亮报错。
function throwUnknownCommand(name, value, { source, lineNo }) {
  const isCoordLike = parseCoords(value) || /^\{.*\}$/.test(String(value).trim());
  const hint = isCoordLike
    ? `看起来是坐标/对象形态的步骤，但 DSL 只支持坐标 "tap: { x, y }"（且需顶层 allowCoords: true）。`
    : `可用命令见 cases/README.md 步骤命令表（aiTap/aiScroll/aiInput/aiAct/aiAssert/sleep 等）；` +
      `纯文本任务请直接写 "- <描述>"（不带冒号）。`;
  throw new CaseParseError(`${source}:${lineNo} 未知步骤命令 "${name}: ${unquote(value)}"。${hint}`);
}

// "- xxx" 行 → step 对象：已知命令按类型分派；未知 ASCII 命令名报错；纯文本行 → ai 任务
const isCommandName = (name) => ALL_TYPES.has(name) || name === 'aiAct';

// 已知命令的 "key: value" → 按类型构造 step
function buildKnownStep(type, rawValue, ctx) {
  if (COORD_TYPES.has(type)) return parseCoordStep(type, rawValue, ctx);
  if (type === 'sleep') return parseSleepStep(rawValue, ctx);
  if (type === 'net') return { type, profile: unquote(rawValue) };
  if (type === 'aiWaitFor') return parseWaitStep(rawValue);
  return { type, text: unquote(rawValue) };
}

function parseStepItem(view, ctx) {
  const body = view.text.slice(1).trimStart();
  if (!body) return null; // 空 "-" 行：不产生步骤
  const kv = body.match(/^([\w-]+)[ \t]*[:：](.*)$/);
  if (kv && isCommandName(kv[1])) return buildKnownStep(normalizeType(kv[1]), kv[2], ctx);
  // 已知参数名（如误缩进的 value:）不当作步骤；其余未知 "key: value" 视为任务文本
  if (kv && /^[A-Za-z][\w-]*$/.test(kv[1])) throwUnknownCommand(kv[1], kv[2], ctx);
  return { type: 'ai', text: unquote(body) };
}

// 续行参数：coerce 落字段；sleep 的 ms 换算；timeout 冲突/错位告警
function applyParamLine(current, key, rawValue, { source, lineNo, warnings }) {
  // aiWaitFor 内联后缀与显式 timeout: 参数行同写：参数行优先，warn 提示冲突
  if (key === 'timeout' && current._inlineTimeout) {
    warnings.push(`${source}:${lineNo} aiWaitFor 同时写了内联时长后缀与 timeout: 参数行，以参数行为准（内联后缀已忽略）`);
  }
  current[key] = coerce(key, rawValue);
  // sleep 的 ms 参数行：显式毫秒 → 秒（与 flow 形态的隐式换算同口径）；
  // 非法 ms（NaN/Infinity）不抛错、不赋 NaN seconds，只 warn 提示
  if (current.type === 'sleep' && key === 'ms') {
    const secs = Number(current.ms) / 1000;
    if (Number.isFinite(secs)) current.seconds = secs;
    else warnings.push(`${source}:${lineNo} sleep 的 ms 参数 "${current.ms}" 非法（应为数值毫秒），已忽略`);
  }
  // timeout 仅 aiWaitFor 支持；外部框架常给 ai/aiTap 步挂 timeout（毫秒），
  // 静默忽略会让作者误以为生效——装载期显式 warn（整 run 时长由 --timeout 控制）
  if (key === 'timeout' && !WAIT_TYPES.has(current.type)) {
    warnings.push(`${source}:${lineNo} ${current.type} 步骤的 timeout 参数被忽略（仅 aiWaitFor 支持）；单步/整 run 时长由 --timeout 控制`);
  }
}

// 缩进续行：参数行（value/direction/…）、误缩进的命令行（报错）、或文本换行空格拼接
function applyContinuationLine(ctx, view) {
  const p = view.text.match(/^([\w-]+)[ \t]*[:：](.*)$/);
  if (p && PARAM_KEYS.has(p[1])) {
    applyParamLine(ctx.current, p[1], p[2], { ...ctx, lineNo: view.lineNo });
    return;
  }
  if (p && isCommandName(p[1])) {
    throw new CaseParseError(`${ctx.source}:${view.lineNo} 步骤命令 "${p[1]}:" 缩进错误（应与同级步骤对齐，前面用 "- ${p[1]}:"）`);
  }
  ctx.current.text = (ctx.current.text ? ctx.current.text + ' ' : '') + view.text;
}

// 步骤区起始行处理：置 inSteps；flow: 形态额外标记 isFlow（sleep >100 按毫秒兼容）。
// 返回是否命中起始行。
function enterStepsIfHeader(view, state) {
  if (!isStepsHeader(view.text)) return false;
  state.inSteps = true;
  if (FLOW_HEADER.test(view.text)) state.ctx.isFlow = true;
  return true;
}

// 步骤区内的一行："- xxx" 步骤项，或已有步骤的缩进续行；返回是否已消费
function parseStepsRegionLine(view, state) {
  const { ctx, caseObj } = state;
  if (view.text.startsWith('-')) {
    const step = parseStepItem(view, { ...ctx, lineNo: view.lineNo });
    if (step) { ctx.current = step; caseObj.steps.push(step); }
    return true;
  }
  // 只有已有步骤且缩进 >0 才算续行
  if (ctx.current && view.indent > 0 && caseObj.steps.length > 0) {
    applyContinuationLine(ctx, view);
    return true;
  }
  return false;
}

// 顶层（steps 之前）的一行：普通键 / appInit 块。命中返回新游标，未命中返回 null。
function parseHeaderLine(view, state) {
  if (parseTopLevelKey(state.caseObj, view, state.ctx)) return view.index;
  if (APP_INIT_HEADER.test(view.text)) {
    const block = parseAppInitBlock(state.lines, view.index, view.indent, state.ctx);
    state.caseObj.appInit = block.appInit;
    return block.nextIndex;
  }
  return null;
}

export function parseCaseText(text, { source = 'text', allowCoords = null } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const caseObj = { name: source, source, steps: [], warnings: [] };
  // CLI --allow-coords 覆盖（true=强制放行 / false=强制拒绝 / null=按 YAML 顶层键）
  if (allowCoords === true) caseObj.allowCoords = true;
  const ctx = { source, caseObj, warnings: caseObj.warnings, cliAllowCoords: allowCoords, isFlow: false, current: null };
  const state = { ctx, caseObj, lines, inSteps: false };
  let i = 0;
  while (i < lines.length) {
    const view = toLineView(lines[i], i + 1);
    i += 1;
    if (!view.text) continue;
    if (!state.inSteps) {
      const next = parseHeaderLine({ ...view, index: i - 1 }, state);
      if (next !== null) { i = next + 1; continue; }
    }
    if (enterStepsIfHeader(view, state)) continue;
    if (state.inSteps) parseStepsRegionLine(view, state);
  }
  warnUnknownParams(caseObj, source);
  return caseObj;
}

// 每命令消费的参数表：全局 PARAM_KEYS 收集保持宽容，但装载期对
// "该命令不认的参数"显式 warn，避免写错位的参数（aiScroll 挂 value:）被静默收下、毫无作用。
// 注：batch 是 ai/aiAct 长任务步的续作形态（false=逐个处理 / true=每轮并行处理本屏全部项），
// 与 until/maxRounds 一起构成显式 loop 声明（见 resolveLoopPlan）；
// selector 是 aiWaitFor 的显式等待 selector（散文解析只作未声明时的兜底）。
function warnUnknownParams(caseObj, source) {
  caseObj.steps.forEach((s, i) => {
    delete s._inlineTimeout; // 内部标记不进未知参数告警，也不落 step 对象
    const known = PARAM_KEYS_BY_TYPE[s.type];
    if (!known) return;
    for (const k of Object.keys(s)) {
      if (k === 'type' || k === 'text' || k === 'seconds') continue;
      if (!known.includes(k)) {
        caseObj.warnings.push(`${source}: 步骤 ${i + 1}（${s.type}）的参数 "${k}" 不被该命令消费（已忽略），检查是否拼写错位`);
      }
    }
  });
}

// 自然语言任务文本 → 单步 Case（run "<文本>" / do "<文本>"）
export function caseFromText(text, { source = 'inline' } = {}) {
  return { name: text.slice(0, 40), source, steps: [{ type: 'ai', text: String(text) }] };
}

// ${var} 执行期插值：已知变量替换，未知变量原样保留（不抛错，§7.5）
export function interpolate(text, vars) {
  if (typeof text !== 'string') return text;
  return text.replace(/\$\{\s*([A-Za-z_][\w]*)\s*\}/g, (orig, name) => {
    if (vars && typeof vars.has === 'function' && vars.has(name)) {
      const v = vars.get(name);
      if (v === null || v === undefined) return '';
      // 数组/对象（data_extract 存的 rows）JSON 序列化，避免 "[object Object]"
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
    }
    return orig;
  });
}
