// lint 规则集（§13.4）：行级正则实现，error 阻断 / warn 提示
// 行内豁免：# ask-lint: allow <rule-id> 理由（须有理由，否则豁免无效）

import { resolvePlatform, listPlatforms } from '../platform/index.js';

// 平台片段表从平台包读取：取**全部已注册平台**的 lintPlatformFragments 并集——
// 任何平台的拼装片段出现在顶层都是冲突（android 用例里写 web: 同样拦）。
// 新平台注册后自动纳入，lint 规则本身保持平台无关。
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PLATFORM_FRAGMENTS_RE = new RegExp(
  `^\\s*(${[...new Set(listPlatforms().flatMap((name) => resolvePlatform(name).lintPlatformFragments))].map(escapeRe).join('|')})`,
);

// 行内首个冒号（半角/全角，取更靠前者）
function colonIndex(text) {
  const half = text.indexOf(':');
  const full = text.indexOf('：');
  if (half < 0) return full;
  if (full < 0) return half;
  return Math.min(half, full);
}

function isAsciiIdentifier(value) {
  const text = String(value);
  if (!text) return false;
  const first = text.charAt(0);
  if (!((first >= 'A' && first <= 'Z') || (first >= 'a' && first <= 'z'))) return false;
  return [...text].every((ch) => isWordHyphen(ch));
}

function isWordChar(ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_';
}

function isWordHyphen(ch) {
  return isWordChar(ch) || ch === '-';
}

function isIntegerText(value) {
  let body = String(value);
  if (body.startsWith('-')) body = body.slice(1);
  return body.length > 0 && [...body].every((ch) => ch >= '0' && ch <= '9');
}

// 步骤区起始行下标（steps:/flow:）。parser 只认 steps 之前的顶层键，
// lint 的顶层键判定必须与之一致，否则出现「lint 放行、parser 拒绝」。
function isStepsHeaderLine(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed) return false;
  const last = trimmed.charAt(trimmed.length - 1);
  const name = last === ':' || last === '：' ? trimmed.slice(0, -1).trim() : trimmed;
  return name === 'steps' || name === 'flow';
}

function stepsStartIndex(allLines) {
  const lines = allLines ?? [];
  for (let i = 0; i < lines.length; i++) {
    if (isStepsHeaderLine(lines[i])) return i;
  }
  return lines.length;
}

function splitStepCommand(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.startsWith('-')) return null;
  const body = trimmed.slice(1).trimStart();
  const colon = colonIndex(body);
  if (colon <= 0) return null;
  const name = body.slice(0, colon).trim();
  if (!isAsciiIdentifier(name)) return null;
  return { name, value: body.slice(colon + 1).trim() };
}

function hasTopLevelKey(text, key) {
  const wanted = String(key).toLowerCase();
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    const lower = trimmed.toLowerCase();
    if (!lower.startsWith(wanted)) continue;
    let k = wanted.length;
    while (k < trimmed.length && (trimmed.charAt(k) === ' ' || trimmed.charAt(k) === '\t')) k += 1;
    if (trimmed.charAt(k) === ':' || trimmed.charAt(k) === '：') return true;
  }
  return false;
}

// 坐标步对象形态：{ x: N, y: N }（x 必须在 y 之前；键可带引号；值只认整数）
function hasCoordinateObject(value) {
  if (!value.startsWith('{')) return false;
  const close = value.lastIndexOf('}');
  if (close < 0) return false;
  const inner = value.slice(1, close);
  let seenX = false;
  let hasY = false;
  for (const part of inner.split(',')) {
    const colon = colonIndex(part);
    if (colon <= 0) continue;
    const key = part.slice(0, colon).replace(/["']/g, '').trim().toLowerCase();
    const raw = part.slice(colon + 1).trim();
    if (key === 'x' && isIntegerText(raw)) seenX = true;
    if (key === 'y' && isIntegerText(raw) && seenX) hasY = true;
  }
  return seenX && hasY;
}

function hasAllowCoords(text) {
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    const colon = colonIndex(trimmed);
    if (colon <= 0) continue;
    // 键名必须精确为 allowCoords：allowCoordsX: true / allowCoordsExtra: true 不得误放行
    if (trimmed.slice(0, colon).trim().toLowerCase() !== 'allowcoords') continue;
    const value = trimmed.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
    if (value === 'true' || value === 'yes' || value === 'on' || value === '1') return true;
  }
  return false;
}

function hasAdbInputCoords(line) {
  const tokens = String(line).replace(/\t/g, ' ').split(' ').filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].toLowerCase() !== 'input') continue;
    const action = (tokens[i + 1] || '').toLowerCase();
    if (action !== 'tap' && action !== 'swipe') continue;
    let numeric = 0;
    for (let j = i + 2; j < tokens.length; j++) {
      const cleaned = tokens[j].replace(/["'{}]/g, '').replace(/,$/, '');
      if (isIntegerText(cleaned)) numeric += 1;
      if (numeric >= 2) return true;
    }
  }
  return false;
}

// 文本裸坐标对：两个 3 位以上整数，逗号分隔（半角/全角，两侧可带空白），两侧不得紧邻数字或小数点
function hasBarePixelPair(text) {
  const source = String(text);
  let i = 0;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch < '0' || ch > '9') { i += 1; continue; }
    let start = i;
    if (source.charAt(i - 1) === '-') start = i - 1;
    if (start > 0) {
      const before = source.charAt(start - 1);
      if ((before >= '0' && before <= '9') || before === '.') { i += 1; continue; }
    }
    let end = i;
    while (end < source.length && source.charAt(end) >= '0' && source.charAt(end) <= '9') end += 1;
    if (end - i < 3 || source.charAt(end) === '.') { i = end; continue; }
    let k = end;
    while (k < source.length && (source.charAt(k) === ' ' || source.charAt(k) === '\t')) k += 1;
    // 必须显式逗号分隔：纯空格隔开的两个数字（如「订单 12345 67890」）不是坐标对
    const sep = source.charAt(k);
    if (sep !== ',' && sep !== '，') { i = end; continue; }
    k += 1;
    while (k < source.length && (source.charAt(k) === ' ' || source.charAt(k) === '\t')) k += 1;
    if (source.charAt(k) === '-') k += 1;
    const secondStart = k;
    while (k < source.length && source.charAt(k) >= '0' && source.charAt(k) <= '9') k += 1;
    if (k - secondStart >= 3) {
      const after = source.charAt(k);
      const digitAfter = after >= '0' && after <= '9';
      if (!digitAfter && after !== '.') return true;
    }
    i = end;
  }
  return false;
}

const RULES = [
  {
    id: 'pixel-coords',
    level: 'error',
    // 禁止把坐标写进用例（DESIGN.md:978）；用例顶层声明 allowCoords: true 时放行（DESIGN.md:449 逃生口）。
    // 形态覆盖三档：adb 原生 input tap/swipe、文本裸坐标对、以及步骤命令的 { x: N, y: N } 对象形态
    // ——最后一档需覆盖键名间带 `y:` 的写法（`{ x: 135, y: 2115 }`），否则坐标步会 lint 放行却静默失效。
    test: (line, allLines) => {
      // 步骤命令对象形态：`- tap: { x: 135, y: 2115 }`（键名 x/y，值整数）
      const step = splitStepCommand(line);
      const isCoordStep = Boolean(step && hasCoordinateObject(step.value));
      if (isCoordStep) {
        const prefix = (allLines ?? []).slice(0, stepsStartIndex(allLines)).join('\n');
        if (hasAllowCoords(prefix)) return false;
      }
      return (
        isCoordStep ||
        hasAdbInputCoords(line) ||
        hasBarePixelPair(line.replace(/[「」【】]/g, ' '))
      );
    },
    message: '出现 adb 原生 input tap/swipe 像素坐标或文本含像素坐标（2026-09-24 裁定：禁止裸坐标；确需请用顶层 allowCoords: true）',
  },
  {
    id: 'platform-fragment',
    level: 'error',
    test: (line) => PLATFORM_FRAGMENTS_RE.test(line),
    message: '顶层出现平台片段模式（平台拼装冲突）',
  },
  {
    id: 'undefined-var',
    level: 'error',
    test: (line) => /\$\{\s*([A-Za-z_][\w]*)\s*\}/.test(line),
    // 变量是否已定义需要全文上下文，见 lintCaseText 内闭环
    message: '引用了未定义的变量（${...}）——未定义时插值会静默保留字面量，输入到 UI 的将是 ${xxx} 原文',
  },
  {
    id: 'unreachable-scroll',
    level: 'error',
    test: (line, allLines, idx) => {
      // 有显式停止条件（until / maxScrolls）→ 该表述可达成，豁免（§2.4.5）。
      // 停止条件常写在下一步/同一步的后续行（YAML 多行形式），故查当前行 + 后续 2 行。
      for (let j = idx; j <= idx + 2 && j < (allLines?.length ?? 0); j++) {
        if (/\b(until|maxScrolls)\s*[:：]/.test(allLines[j])) return false;
      }
      return /(直到最后|最后一个.{0,6}(出现|显示|加载)|再往下[滑滚]{0,2}\s*\d+\s*行|让(所有|全部|每个).{0,12}(显示|展示|出现|可见))/.test(line);
    },
    message: '滚动目标不可达（直到最后一个/再往下N行/让所有…都显示）；若有显式停止条件（until/maxScrolls）则不拦',
  },
  {
    id: 'bad-ai-func',
    level: 'error',
    test: (line) => /\baiNumeral\b|aiInput\s*\(\s*\{/.test(line),
    message: 'aiNumeral 不存在，或 aiInput 参数为嵌套对象（语法参考）',
  },
  {
    id: 'inferred-assert',
    level: 'warn',
    // 仅对断言行生效：规则语义是"断言含推断式"，命中 ai:/aiTap: 等步骤的描述文本属误报
    // （外部框架用例的拖动/滚动描述常含"已进入/跳转到"字样，非断言）。
    // 中英双语：纯中文词表对英文用例零覆盖（会静默豁免），故补齐英文推断式。
    test: (line) => /(aiAssert|assert|断言)/.test(line) && (
      /(已进入|已跳转到|成功进入了?|导航到了?)\s*\S{0,10}(页|界面|页面)/.test(line)
      || /(navigated to|entered the|redirected to|now on the)\s*[\w\s]{0,16}(page|screen|dialog)/i.test(line)
    ),
    message: '断言含推断式"已进入 XX 页"，应描述当前屏幕可见元素',
  },
  {
    id: 'universal-assert',
    level: 'warn',
    // 仅对断言行生效：步骤描述里的"没有变化/有变化"（如拖动到底判定）不是断言判据。
    // 中英双语：全称量词/颜色/"已变化"判据同源脆弱（踩坑清单 §1）
    test: (line) => /(aiAssert|assert|断言)/.test(line) && (
      /(每个|所有|全部)[\u4e00-\u9fa5A-Za-z0-9_]{0,12}(都|均)|红色|绿色|蓝色|白色|黑色|已变化|有变化/.test(line)
      || /\ball\b[\w\s]{0,24}\b(are|have|has)\b/i.test(line)
      || /\b(red|green|blue|white|black)\b/i.test(line)
    ),
    message: '断言含全称量词/颜色词/"已变化"类脆弱判据（踩坑清单 §1）',
  },
  {
    id: 'assert-after-click',
    level: 'warn',
    test: (line, allLines, idx) => {
      const isAssert = /(assert|aiAssert|断言)/.test(line);
      if (!isAssert || idx === 0) return false;
      // 剥掉否定语境（"不要点击/勿启动/Don't click"等）再判定，否则防护性叮嘱会误报为点击动作
      const prev = (allLines[idx - 1] || '')
        .replace(/(不要|勿|禁止|严禁|切忌|切莫|别|不能|不得)[\u4e00-\u9fa5]{0,6}?(点击|跳转|启动|navigate|launch|tap)/g, '')
        .replace(/\b(do not|don't|never|avoid|without)\b[\w\s]{0,10}?\b(click|tap|launch|open|navigate|press)\b/gi, '');
      // 点击/跳转类动作：自然语言动词（tap/click/点击）+ 引擎命令（aiTap/aiInput/launch/…）
      if (!/(tap|click|点击|跳转|navigate|launch|启动|aiTap|aiInput|aiLongPress|aiKeyboardPress|\bopen\b|\bpress\b)/.test(prev)) return false;
      // 前一行是点击且之间没有 wait_idle/sleep/aiWaitFor，且当前行之前也没有
      // （aiWaitFor 是等待步骤：外部框架风格用例常用它分隔点击与断言）
      for (let j = idx - 1; j >= 0 && j >= idx - 2; j--) {
        if (/(wait_idle|aiWaitFor|sleep|等待)/.test(allLines[j])) return false;
      }
      return true;
    },
    message: '点击/跳转后紧跟断言而中间无 wait_idle/sleep（转场期断言必挂）',
  },
  {
    id: 'target-package-missing',
    level: 'warn',
    // pregrant 从步骤 JSON 抓第一个 com.* 时断言/URL 可能抢先误中。用例含
    // launch/terminate 而顶层未声明 targetPackage 时提示显式声明，使包名解析可审计。
    // 只在**首个** launch/terminate 行报一次（不逐行重复刷屏）。
    test: (line, allLines, idx) => {
      const step = splitStepCommand(line);
      if (!step || (step.name !== 'launch' && step.name !== 'terminate')) return false;
      if (hasTopLevelKey((allLines ?? []).join('\n'), 'targetpackage')) return false;
      const first = (allLines ?? []).findIndex((l) => {
        const candidate = splitStepCommand(l);
        return candidate && (candidate.name === 'launch' || candidate.name === 'terminate');
      });
      return first === idx;
    },
    message: '用例含 launch/terminate 但顶层未声明 targetPackage：--pregrant 将从步骤文本猜测包名（可能误中），建议顶层声明 targetPackage: <包名>',
  },
];

function isSpaceChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

// 取首个空白分隔 token 并校验为 [\w-]+
function readIdentifier(value) {
  const text = String(value ?? '').trim();
  let end = 0;
  while (end < text.length && !isSpaceChar(text.charAt(end))) end += 1;
  const token = text.slice(0, end);
  return /^[\w-]+$/.test(token) ? token : null;
}

// 取整行内容并校验为单个 [\w-]+（参数行 name: xxx 用）
function readWholeIdentifier(value) {
  const token = String(value ?? '').trim();
  return /^[\w-]+$/.test(token) ? token : null;
}

// 收集形如 "key: ${other}" 的变量定义（自引用不记）
function collectVarDefinitions(line, defs) {
  let from = 0;
  while (true) {
    const marker = line.indexOf('${', from);
    if (marker < 0) return;
    from = marker + 2;
    let cursor = marker - 1;
    while (cursor >= 0 && isSpaceChar(line.charAt(cursor))) cursor -= 1;
    if (cursor < 0) continue;
    const op = line.charAt(cursor);
    if (op !== ':' && op !== '：' && op !== '=') continue;
    let keyEnd = cursor;
    while (keyEnd > 0 && isSpaceChar(line.charAt(keyEnd - 1))) keyEnd -= 1;
    let keyStart = keyEnd;
    while (keyStart > 0 && isWordHyphen(line.charAt(keyStart - 1))) keyStart -= 1;
    const key = line.slice(keyStart, keyEnd);
    if (!key) continue;
    let inner = marker + 2;
    while (inner < line.length && isSpaceChar(line.charAt(inner))) inner += 1;
    const first = line.charAt(inner);
    if (!((first >= 'A' && first <= 'Z') || (first >= 'a' && first <= 'z') || first === '_')) continue;
    let innerEnd = inner;
    while (innerEnd < line.length && isWordChar(line.charAt(innerEnd))) innerEnd += 1;
    const name = line.slice(inner, innerEnd);
    if (name && key !== name) defs.add(key);
  }
}

// 收集"变量定义行"（data_extract: xxx / vars 定义 / set: 等）
function definedVars(text) {
  const defs = new Set();
  for (const line of text.split('\n')) {
    // 数据类命令：data_extract / aiQuery 的参数 name: 定义变量
    for (const m of line.matchAll(/\b(?:data_extract|data_query|aiQuery|aiExtract|set|var)\s*[:：]\s*([\w-]+)/g)) defs.add(m[1]);
    // 步骤项：`- name/as: xxx`
    const step = splitStepCommand(line);
    if (step && (step.name === 'name' || step.name === 'as')) {
      const defined = readIdentifier(step.value);
      if (defined) defs.add(defined);
    }
    // 步骤参数行（缩进行）：`name: xxx`（整行只有 name 与值）
    const isIndented = line.length > line.trimStart().length;
    if (isIndented) {
      const trimmed = line.trim();
      const colon = colonIndex(trimmed);
      if (colon > 0 && trimmed.slice(0, colon).trim().toLowerCase() === 'name') {
        const defined = readWholeIdentifier(trimmed.slice(colon + 1));
        if (defined) defs.add(defined);
      }
    }
    collectVarDefinitions(line, defs);
  }
  return defs;
}

export function lintCaseText(text) {
  const lines = text.split('\n');
  const defs = definedVars(text);
  const issues = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;

    // 行内豁免解析：# ask-lint: allow <rule-id> 理由
    const allowMatch = line.match(/#\s*ask-lint:\s*allow\s+([\w-]+)\s*(.*)/i);
    const allowed = new Map();
    if (allowMatch) {
      const ruleId = allowMatch[1];
      const reason = (allowMatch[2] || '').trim();
      allowed.set(ruleId, reason.length > 0 ? reason : null); // 无理由 → 豁免无效
    }

    for (const rule of RULES) {
      let hit = false;
      try { hit = !!rule.test(line, lines, i); } catch { hit = false; }
      if (!hit) continue;

      if (rule.id === 'undefined-var') {
        // 规则三：引用未定义变量（定义过的 ${var} 不算）
        for (const m of line.matchAll(/\$\{\s*([A-Za-z_][\w]*)\s*\}/g)) {
          if (!defs.has(m[1])) {
            pushIssue(issues, rule, m[1], i + 1, allowed);
          }
        }
        continue;
      }
      pushIssue(issues, rule, null, i + 1, allowed);
    }
  }
  return issues;
}

function pushIssue(issues, rule, detail, lineNo, allowed) {
  const it = issue(rule, detail, lineNo, allowed);
  if (it) issues.push(it);
}

function issue(rule, detail, lineNo, allowed) {
  const ruleId = rule.id;
  const reason = allowed.get(ruleId);
  // 有效豁免（写了理由）→ 不产生 issue；无理由豁免无效 → 维持原级别并注明
  if (reason) return null;
  if (reason === null) {
    return { level: rule.level, rule: ruleId, message: `${rule.message}；ask-lint: allow 豁免未写理由，豁免无效`, line: lineNo };
  }
  return { level: rule.level, rule: ruleId, message: detail ? `${rule.message}（${detail}）` : rule.message, line: lineNo };
}

export const ruleIds = RULES.map((r) => r.id);
