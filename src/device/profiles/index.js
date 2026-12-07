// 场景 profile（skills 式按需加载）：把"某类页面的调优参数 + 场景共性知识"从引擎里挪出来。
//
// 设计边界（重要）：profile 只提供**时序调优参数**（settleMs / maxRounds / verifyColor /
// readyTimeoutMs）与**场景共性知识**（identify 识别关键词 / strategy 策略提示 /
// terminal 终态文本 / platforms 适用端），**不含任何 App 专有选择器**——题面、选项集
// 仍全部由用例的 rows / tap / stopWhen 表达，运行时感知。这样 profile 不会变成
// "硬编码某 App"的后门，而只是"同类页面共性知识"的可复用预设。
// （场景循环工具层设计 §5：docs/superpowers/specs/2026-12-07-scenario-loop-tools-design.md）
//
// 加载方式：调用方显式传 profile 名（tap_each_row 的 profile 参数 / 用例 aiTapEach 的
// profile: 行）。未传则不 import 任何东西，零成本。
//
// 内置 profile：
//   questionnaire  —— 长表单/问卷（WebView 渲染，选中即 scroll-into-view）：
//                      settleMs 更长（选中高亮 + 自动滚动动画），maxRounds 放宽。
//
// 自定义：环境变量语义同 `--profile-dir` 或 $ASK_PROFILE_DIR 指向目录，目录内同名 .js
// 模块 export default { settleMs, maxRounds, verifyColor }。用于团队沉淀自有场景。
//
// 校验：所有数值做硬边界钳制，避免 profile 把引擎推进病态参数（如 settleMs=0 导致
// 选中态未渲染就判定失败）。

const BUILTIN = {
  // 长问卷：WebView 里选中会触发 scroll-into-view，动画比普通点击长；题量常 20-50。
  // readyTimeoutMs 给大一些：从列表页点进问卷的转场 + 首屏渲染在 WebView 上可达数秒。
  questionnaire: {
    settleMs: 700, maxRounds: 80, verifyColor: 'auto', readyTimeoutMs: 45_000,
    doneTexts: ['提交', '下一部分', '完成'],
    identify: ['问卷', '调查', '表单', 'survey', 'questionnaire'],
    strategy: [
      '下拉/弹层先点开触发、待选项展开后再选，勿并行点触发与选项',
      '翻页/提交前确认本页必填已答完；被校验拦回先补全漏答题再翻，勿空点翻页',
      '矩阵每行选一个分；日期按 YYYY-MM-DD 填',
      'checkbox 标「已勾选」的勿再点（再点会取消）；同意条款勾选后应 advance 进入下一页',
    ],
    // 终态只放**流程真正结束**的完成页共性文案。中间页文案（如「提交成功」后还有
    // 追评/确认段的场景）与 App 专有奖励文案（如「+50 积分」）不得入列——任一可见即停
    // 会提前收束多阶段流程（评审发现）。此类流程由用例显式 until 指定终态。
    terminal: { text: ['全部完成', '问卷已完成', '感谢参与'] },
    platforms: ['web', 'android'],
  },
  // 普通表单（原生控件，选中即生效，无自动滚动）：settle 可更短，就绪也更快。
  form: {
    settleMs: 400, maxRounds: 60, verifyColor: 'auto', readyTimeoutMs: 15_000,
    doneTexts: ['提交', '保存', '完成'],
    identify: ['填写', '注册', '登录', 'form', '报名'],
    strategy: [
      '下拉/弹层先点开触发、待选项展开后再选，勿并行点触发与选项',
      '提交前确认必填项已填完；被校验拦回先补全漏填项再提交，勿空点提交',
    ],
    terminal: { text: ['提交成功', '保存成功', '已完成'] },
    platforms: ['web', 'android'],
  },
};

// 新字段形状约束（设计 §5）：字符串数组截断上限 / platforms 枚举。
const TEXT_LIST_MAX = 8;          // identify/strategy/doneTexts/terminal.text 统一截断上限
const STRATEGY_ITEM_MAX = 300;    // 单条策略提示长度上限（防病态超长 prompt 注入）
const PLATFORM_ENUM = ['web', 'android'];

const LIMITS = {
  settleMs: [100, 5000],
  maxRounds: [1, 300],
  readyTimeoutMs: [0, 120_000],
};

function clamp(name, v) {
  const range = LIMITS[name];
  if (!range || !Number.isFinite(v)) return v;
  return Math.min(range[1], Math.max(range[0], Math.trunc(v)));
}

// 字符串数组归一：非数组包一层（与 doneTexts 既有行为一致），逐项 String + trim，
// 去空、截断到 TEXT_LIST_MAX；itemMax 给定时超长项拒绝（strategy 防病态 prompt）。
// 形状非法（元素是对象/数组等不可读文本）直接抛错，不静默吞掉。
function normalizeTextList(raw, field, source, itemMax = null) {
  const arr = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of arr) {
    if (item == null || typeof item === 'object') throw new Error(`profile ${source} 的 ${field} 元素必须是字符串`);
    const s = String(item).trim();
    if (!s) continue;
    if (itemMax != null && s.length > itemMax) throw new Error(`profile ${source} 的 ${field} 单条超过 ${itemMax} 字`);
    out.push(s);
    if (out.length >= TEXT_LIST_MAX) break;
  }
  return out;
}

function normalize(raw, source) {
  if (!raw || typeof raw !== 'object') throw new Error(`profile ${source} 必须是对象`);
  const out = {};
  if (raw.settleMs != null) out.settleMs = clamp('settleMs', Number(raw.settleMs));
  if (raw.maxRounds != null) out.maxRounds = clamp('maxRounds', Number(raw.maxRounds));
  if (raw.verifyColor != null) out.verifyColor = String(raw.verifyColor);
  if (raw.readyTimeoutMs != null) out.readyTimeoutMs = clamp('readyTimeoutMs', Number(raw.readyTimeoutMs));
  // doneTexts：视觉作答"已完成"判定的参考按钮词（喂给 VLM 的提示，非选择器）。
  // 缺省（自定义 profile 未设）用 visual-answer 内置中文缺省；英文/其它形态问卷经自定义 profile 注入。
  // **既有字段保持 HEAD 宽容口径**（任意元素 String() 化 + filter(Boolean) + slice(0,8)）：
  // 设计 §5 只授权「新字段做形状校验」，收紧旧字段会破坏旧自定义 profile（评审发现，§9 边界）。
  if (raw.doneTexts != null) {
    out.doneTexts = (Array.isArray(raw.doneTexts) ? raw.doneTexts : [raw.doneTexts]).map((s) => String(s)).filter(Boolean).slice(0, TEXT_LIST_MAX);
  }
  // —— 场景知识字段（设计 §5）：identify / strategy / terminal / platforms ——
  if (raw.identify != null) out.identify = normalizeTextList(raw.identify, 'identify', source);
  if (raw.strategy != null) out.strategy = normalizeTextList(raw.strategy, 'strategy', source, STRATEGY_ITEM_MAX);
  if (raw.terminal != null) {
    if (typeof raw.terminal !== 'object' || Array.isArray(raw.terminal)) {
      throw new Error(`profile ${source} 的 terminal 必须是对象（{ text: [...] }）`);
    }
    if (raw.terminal.text != null) out.terminal = { text: normalizeTextList(raw.terminal.text, 'terminal.text', source) };
  }
  if (raw.platforms != null) {
    const arr = Array.isArray(raw.platforms) ? raw.platforms : [raw.platforms];
    const seen = new Set();
    for (const p of arr) {
      const s = String(p).trim().toLowerCase();
      if (!PLATFORM_ENUM.includes(s)) {
        throw new Error(`profile ${source} 的 platforms 含不支持的端: "${p}"（只允许 ${PLATFORM_ENUM.join('/')}）`);
      }
      seen.add(s);
    }
    if (seen.size) out.platforms = [...seen];
  }
  return out;
}

// profile 名白名单：字母数字下划线连字符（与 store/dataset.js assertName 同思路，更收紧）。
// profile 名是模型可控参数（tap_each_row / aiTapEach 的 profile），必须挡住 ../ 与路径分隔符，
// 否则可从 ASK_PROFILE_DIR 之外动态 import 任意 .js → 代码执行（评审 D15）。
const PROFILE_NAME_RE = /^[A-Za-z0-9_-]+$/;

// 加载 profile：内置优先；名字含路径分隔符或指定 dir 时读自定义模块。
// 返回 {} 表示"无此 profile"由调用方决定是否报错（当前实现：报错，避免静默忽略拼写错误）。
export async function loadProfile(name, { dir = process.env.ASK_PROFILE_DIR || null } = {}) {
  const key = String(name ?? '').trim();
  if (!key) throw new Error('profile 名为空');
  if (BUILTIN[key]) return normalize(BUILTIN[key], `builtin:${key}`);
  if (!PROFILE_NAME_RE.test(key)) throw new Error(`profile 名不合法: "${key}"（只允许字母、数字、下划线、连字符）`);
  if (!dir) throw new Error(`未知 profile: ${key}（内置: ${Object.keys(BUILTIN).join(', ')}；自定义需设 ASK_PROFILE_DIR）`);
  const path = await import('node:path');
  const url = await import('node:url');
  const file = path.join(dir, `${key}.js`);
  // 双保险：解析后确认仍在 profile 目录内（防符号链接/异常 dir 绕过白名单）。
  const root = path.resolve(dir);
  const resolved = path.resolve(file);
  if (resolved !== path.join(root, `${key}.js`) || !resolved.startsWith(root + path.sep)) {
    throw new Error(`profile 路径越界: "${key}" 解析到 ${resolved}，不在 ${root} 内`);
  }
  let mod;
  try {
    mod = await import(url.pathToFileURL(file).href);
  } catch (e) {
    throw new Error(`profile 加载失败 ${file}: ${e?.message ?? e}`);
  }
  return normalize(mod.default ?? mod.profile, `file:${file}`);
}

export const PROFILE_NAMES = Object.keys(BUILTIN);

// tap_each_row 两形态（selector / 视觉）共用的时序优先级：显式参数 > profile > 内置缺省。
// 两形态共用一个函数，避免 settle/maxRounds/verifyColor 缺省值分叉。
// settleMs 不暴露为工具参数（点击后停留时长属场景预设职责，用例作者不该逐用例调），
// 只认 profile 与缺省；maxRounds / verifyColor 允许用例显式覆盖。
export function resolveTiming({ maxRounds = null, verifyColor = null } = {}, prof = null) {
  return {
    maxRounds: Math.max(1, Math.trunc(Number(maxRounds ?? prof?.maxRounds ?? 60)) || 60),
    verifyColor: verifyColor ?? prof?.verifyColor ?? 'auto',
    settleMs: Number.isFinite(prof?.settleMs) ? prof.settleMs : 700,
  };
}
