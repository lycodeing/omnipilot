// family → 坐标策略映射（§5.5.2 registry）
import { Normalized1000Bbox, Normalized1000BboxYX, NormalizedUnitPoint, AbsolutePixel } from './strategy.js';

export const STRATEGIES = {
  xy1000: new Normalized1000Bbox(),
  yx1000: new Normalized1000BboxYX(),
  unitPoint: new NormalizedUnitPoint(),
  absolute: new AbsolutePixel(),
};

// §5.5.1 表格 + VLM 适配层扩展。
// 新增 family 只改此表，session/model.js 委托 inferFamilyFromModelName。
const FAMILY_ALIASES = {
  glm: STRATEGIES.xy1000,
  qwen: STRATEGIES.xy1000,
  deepseek: STRATEGIES.xy1000,
  doubao: STRATEGIES.xy1000,
  kimi: STRATEGIES.unitPoint,
  gemini: STRATEGIES.yx1000,
  gpt: STRATEGIES.absolute,
  openai: STRATEGIES.absolute,
  minimax: STRATEGIES.xy1000,
  'qwen-vl': STRATEGIES.xy1000,      // qwen3-vl/qwen3.8 系列（bbox_2d 0-1000）
  'qwen-legacy': STRATEGIES.absolute, // qwen2.5-vl（像素坐标）
  'tencent-hy': STRATEGIES.xy1000,   // hy4/hy4-flash（box_2d 0-1000）
};

// 模型名/family 前缀 → 规范 family 的特化映射（最长前缀优先）。
// 依据 Midscene 官方家族表（apps/site/docs model-api-setup）：qwen-vl-max/plus 属
// Qwen2.5-VL 世代（绝对像素），qwen3-vl 属 0-1000 归一化世代——短键 'qwen' 一律
// 命中 xy1000 会把 legacy 系错配。泛 family 'qwen' 本身仍走 FAMILY_ALIASES。
const FAMILY_NAME_SPECIALIZATIONS = [
  ['qwen2.5-vl', 'qwen-legacy'],
  ['qwen2-vl', 'qwen-legacy'],
  ['qwen-vl-max', 'qwen-legacy'],
  ['qwen-vl-plus', 'qwen-legacy'],
  ['qwen3-vl', 'qwen-vl'],
];

/**
 * 前缀匹配统一入口：特化映射与 FAMILY_ALIASES 键合并后按**最长前缀**匹配。
 * 短键优先会让 'qwen2.5-vl' 命中 'qwen'（xy1000）而非 'qwen-legacy'（绝对像素）。
 * @param {string} normalized - 已 lowercase+trim 的模型名或 family
 * @returns {string|null} 命中的规范 family 键（openai 归一化为 gpt）；未命中 null
 */
function matchFamilyKey(normalized) {
  const candidates = [
    ...FAMILY_NAME_SPECIALIZATIONS.map(([prefix, family]) => [prefix, family]),
    ...Object.keys(FAMILY_ALIASES).map((key) => [key, key === 'openai' ? 'gpt' : key]),
  ].sort(([left], [right]) => right.length - left.length);
  for (const [prefix, family] of candidates) {
    if (normalized.startsWith(prefix)) return family;
  }
  return null;
}

const custom = new Map();

export function registerStrategy(family, strategy) {
  custom.set(String(family).toLowerCase().trim(), strategy);
}

export function resolveStrategy(family) {
  if (!family) return null;
  const f = String(family).toLowerCase().trim();
  const exact = custom.get(f) ?? FAMILY_ALIASES[f];
  if (exact) return exact;
  // 自定义注册键优先（用户显式登记 > 内置推断），同样最长前缀匹配
  const customEntries = [...custom.entries()].sort(([left], [right]) => right.length - left.length);
  for (const [k, s] of customEntries) if (f.startsWith(k)) return s;
  const matched = matchFamilyKey(f);
  if (matched) return FAMILY_ALIASES[matched] ?? null;
  // 未命中返回 null——调用方走 probe 探测（probe.js inferFamily）或显式报错，不猜。
  return null;
}

/**
 * family 未显式配置时的策略解析兜底：先按显式 family 解析，
 * 空/未登记时按模型名推断（与 createModel / buildVlmLocate 同款），保证
 * locate 与 batchGroundTargets / runVisualAnswerMode 各消费点口径一致。
 * 两者都解析不出仍返回 null（调用方走 probe 或显式报错，不猜）。
 * @param {string|null|undefined} family - 显式配置的模型家族（ASK_MODEL_FAMILY）
 * @param {string} [modelName] - 模型名（ASK_MODEL_NAME，推断兜底用）
 * @returns {import('./strategy.js').CoordinateStrategy|null}
 */
export function resolveStrategyForModel(family, modelName = '') {
  return resolveStrategy(family) ?? resolveStrategy(inferFamilyFromModelName(modelName));
}

// 模型名 → family 推断：特化映射 + FAMILY_ALIASES 键最长前缀匹配，
// family 清单的单一真源——新增 family 只改 FAMILY_ALIASES，session/model.js 委托本函数。
export function inferFamilyFromModelName(modelName = '') {
  const normalizedName = String(modelName).toLowerCase().trim();
  if (!normalizedName) return null;
  return matchFamilyKey(normalizedName);
}

// 探测代表集：每个策略取 FAMILY_ALIASES 中首个登记的 family 作为代表，
// 从 STRATEGIES 派生——新增策略时 probe 无需再同步登记。
export const REPRESENTATIVES = Object.entries(STRATEGIES)
  .map(([sid, strategy]) => [Object.entries(FAMILY_ALIASES).find(([, s]) => s === strategy)?.[0] ?? sid, strategy]);

