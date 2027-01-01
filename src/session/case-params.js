// 用例参数表与取值转换（从 case.js 抽出）。
//
// 抽出的理由：参数表（PARAM_KEYS_BY_TYPE 及其派生的 PARAM_KEYS）与取值转换
// （coerce / unquote）是一个独立单元——历史上两张表分处两处导致 maxScrolls
// 掉落、lint 放行但运行静默失效。让"参数表"成为显式模块，parseCaseText 专注解析。
//
// 单一事实源：PARAM_KEYS 由 PARAM_KEYS_BY_TYPE 的并集派生——两张表手工维护必然漂移
// （历史上 aiInput 的 clear 只在分类型表里，导致 "clear: true" 被当成文本拼进 text，
//  且因未进入 step 对象而完全绕过 warnUnknownParams 告警）。

// 步骤字段收哪些"参数行"（缩进续行）；不在表内且非命令名的续行仍按旧行为拼进 text。
export const PARAM_KEYS_BY_TYPE = {
  ai: ['timeout', 'until', 'maxRounds', 'batch', 'name'],
  aiAct: ['timeout', 'until', 'maxRounds', 'batch', 'name'],
  aiTap: ['timeout'],
  aiInput: ['value', 'clear', 'timeout'],
  aiLongPress: ['durationMs', 'timeout'],
  aiKeyboardPress: ['keyName', 'modifiers', 'timeout'],
  // maxScrolls 是 aiScroll 的历史参数名（滚动轮数上限）；工具参数名是 max。
  // 全局 PARAM_KEYS 由本表并集派生，本表与 lint 规则必须同步，否则该参数行会静默失效。
  aiScroll: ['direction', 'distancePct', 'until', 'max', 'maxScrolls', 'timeout'],
  aiTapEach: ['rows', 'tap', 'stopWhen', 'maxRounds', 'verify', 'verifyColor', 'profile', 'timeout'],
  // autoFlow → auto_flow（场景循环工具层）：goal 取步文本；scenario/until/maxRounds 参数行透传
  autoFlow: ['scenario', 'until', 'maxRounds', 'timeout'],
  uiDump: ['path', 'timeout'],
  launch: ['appId', 'clean', 'timeout'],
  terminate: ['package', 'packageName', 'timeout'],
  aiWaitFor: ['timeout', 'quiet', 'selector'],
  aiQuery: ['name', 'mode', 'quiet', 'timeout'],
  aiAssert: ['timeout'],
  sleep: ['ms'],
  net: ['profile'],
  // —— Web 能力补齐（2026-12-31）——
  // timeout 仅 aiWaitFor 支持：以下步骤均无 timeout 参数（M4 评审），移出避免误写告警噪声。
  aiHover: ['target'],
  aiDialog: ['action', 'promptText'],
  aiPages: ['action', 'index'],
  aiUpload: ['target', 'value', 'filePath', 'filePaths', 'files'],
  aiDownload: ['action', 'timeoutMs', 'saveTo', 'destPath', 'index'],
  aiViewport: ['preset', 'width', 'height'],
  aiMock: ['pattern', 'action', 'status', 'body', 'headers', 'contentType', 'delayMs'],
  aiStorage: ['action', 'path'],
};
export const PARAM_KEYS = new Set(Object.values(PARAM_KEYS_BY_TYPE).flat());
export const NUMBER_KEYS = new Set(['seconds', 'ms', 'max', 'timeout', 'maxScrolls', 'durationMs', 'distancePct',
  'width', 'height', 'status', 'delayMs', 'index', 'timeoutMs']);
// 布尔型参数：只收工具 schema 明确声明 Type.Boolean 的那些（clear / verify / clean）。
// 不收 batch —— 它在 resolveLoopPlan 里按 String(s.batch) 正则判定，字符串语义是既有契约。
export const BOOLEAN_KEYS = new Set(['clear', 'verify', 'clean']);
// 数组型参数（2026-12-31 Web 能力）：YAML 内联数组写法 `[a, b]` / 逗号分隔字符串 → 数组。
// filePaths/files/modifiers 工具 schema 声明 Type.Array —— 字符串会被 typebox 校验拒绝。
export const ARRAY_KEYS = new Set(['filePaths', 'files', 'modifiers']);
// JSON 字面量参数（headers 对象 / body 对象或数组）：`{"a":1}` / `[{...}]` → JSON.parse；
// 解析失败保留原字符串（body 还可为纯文本）。
export const JSON_KEYS = new Set(['headers', 'body']);

export function unquote(v) {
  const t = String(v ?? '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

// 组合键文本解析（2027-01 评审 M2）：buildKeyboardParams 与 key 工具共用同一套语义——
// 修饰键别名归一小写、顺序无关；恰好一个非修饰键作为主键。
// 支持 +/空格/逗号 三种分隔写法（`ctrl+a` / `ctrl a` / `ctrl,a`），覆盖组合键常见书写习惯。
// 边界语义：空串 / 纯修饰键（ctrl）/ 多个主键（`a b`）→ null，由调用方按原始文本兜底报错，
// 不静默取「最后一个非修饰键」（避免 `a b` 被解析成只按 b）。
const KEY_MODS = new Set(['ctrl', 'control', 'meta', 'cmd', 'command', 'shift', 'alt']);
export function parseKeyComboText(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const parts = raw.split(/[\s,+]+/).map((p) => p.trim()).filter(Boolean);
  const modifiers = [];
  let name = '';
  for (const part of parts) {
    const semantic = part.toLowerCase();
    if (KEY_MODS.has(semantic)) {
      if (!modifiers.includes(semantic)) modifiers.push(semantic);
    } else if (name) {
      return null;
    } else {
      name = part;
    }
  }
  if (!name) return null;
  return { name, modifiers };
}

export function coerce(key, val) {
  const v = unquote(val);
  if (NUMBER_KEYS.has(key)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : v;
  }
  // 布尔参数（clear / verify / clean）：工具 schema 声明的是 Type.Boolean，
  // 字符串 "true" 会被 typebox 校验拒绝——必须在此转成真布尔。
  if (BOOLEAN_KEYS.has(key)) {
    if (/^(true|yes|on|1)$/i.test(v)) return true;
    if (/^(false|no|off|0)$/i.test(v)) return false;
    return v;
  }
  // 数组参数（filePaths/files/modifiers）：
  //   - 内联数组 `[a, b]` / `[a]` → 解析元素（去空白、去引号）
  //   - 逗号分隔字符串 `a, b` → 数组
  //   - 其它字符串 → 单元素数组（如 filePaths: a.txt）
  // 注意用 v（unquote 后的值）：YAML 里 `'{"a":1}'` 带引号时，直接用 val 会把引号
  // 带进元素/JSON 解析（实测 body 带单引号时 JSON.parse 失败、headers 静默变字符串）。
  if (ARRAY_KEYS.has(key) && typeof val === 'string') {
    const raw = v.trim();
    if (raw.startsWith('[') && raw.endsWith(']')) {
      const inner = raw.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(',').map((s) => unquote(s.trim())).filter((s) => s !== '');
    }
    return raw.split(',').map((s) => unquote(s.trim())).filter(Boolean);
  }
  // JSON 字面量参数（headers 对象 / body 对象或数组）：解析为对象；失败保留字符串。
  if (JSON_KEYS.has(key) && typeof val === 'string') {
    const raw = v.trim();
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    return raw;
  }
  return v;
}
