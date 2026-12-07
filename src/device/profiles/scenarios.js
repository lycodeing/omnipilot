// 场景识别（纯函数，无 IO）：goal 关键词 + 首屏树文本 → 匹配 profile.identify → 预设名。
// 设计 §3/§6：auto_flow 不传 scenario 时用它自动识别；命中不了返回 null 由调用方兜底。
// 依赖方向：本模块属 L4 设备层共享件，只 import profiles/index.js（同层），不碰 session/tools。
import { loadProfile, PROFILE_NAMES } from './index.js';

// 预设注册表缓存：identify 关键词来自 normalize 后的 profile（内置与自定义同一校验通路）。
// 注册表 = 内置 PROFILE_NAMES + $ASK_PROFILE_DIR 目录内全部 *.js 自定义场景（设计 §8-4：
// 自定义场景可加载**并被 auto_flow 识别**）。按 dir 键缓存——dir/env 变化即重建，
// 测试可用 resetScenarioRegistry() 清缓存。
let registryCache = null;
let registryDir = undefined; // undefined=未构建；null/字符串=已构建时的 dir

export function resetScenarioRegistry() {
  registryCache = null;
  registryDir = undefined;
}

// 枚举自定义目录内的场景模块名（与 loadProfile 白名单同口径：字母数字下划线连字符）。
// 目录不可读/不存在 → 空表（自定义是可选能力，不阻断内置识别）。
async function listCustomNames(dir) {
  if (!dir) return [];
  try {
    const { readdir } = await import('node:fs/promises');
    const files = await readdir(dir);
    return files
      .filter((f) => f.endsWith('.js'))
      .map((f) => f.slice(0, -3))
      .filter((name) => /^[A-Za-z0-9_-]+$/.test(name) && !PROFILE_NAMES.includes(name));
  } catch {
    return [];
  }
}

async function getRegistry({ dir = process.env.ASK_PROFILE_DIR || null } = {}) {
  if (registryCache && registryDir === dir) return registryCache;
  const entries = [];
  for (const name of PROFILE_NAMES) {
    const prof = await loadProfile(name, { dir });
    entries.push({ name, identify: prof.identify ?? [] });
  }
  // 自定义场景纳入自动识别；单个模块加载失败跳过（坏模块不拖垮整个注册表，
  // 显式 loadProfile 该名字时仍会响亮报错）。内置优先：同名已被过滤。
  for (const name of await listCustomNames(dir)) {
    try {
      const prof = await loadProfile(name, { dir });
      entries.push({ name, identify: prof.identify ?? [] });
    } catch { /* 坏模块跳过 */ }
  }
  registryCache = entries;
  registryDir = dir;
  return entries;
}

/**
 * matchScenario(goal, treeText) → Promise<string|null>
 * 纯函数语义：不改任何状态、不发设备请求；输入只有 goal 一句话与首屏树文本。
 * 规则：
 *  - 逐预设按 identify 关键词做大小写不敏感的子串匹配（中文原样、英文 toLowerCase）。
 *  - goal 命中优先于 treeText 命中（用户意图比页面噪声可信）。
 *  - 同一来源内按命中关键词数多者优先；平手按注册表顺序（PROFILE_NAMES 声明序）。
 *  - 无任何命中返回 null。
 */
export async function matchScenario(goal, treeText, opts = {}) {
  const registry = await getRegistry(opts);
  const g = String(goal ?? '').toLowerCase();
  const t = String(treeText ?? '').toLowerCase();
  let best = null;
  let bestScore = 0;
  let bestFromGoal = false;
  for (const { name, identify } of registry) {
    let goalHits = 0;
    let treeHits = 0;
    for (const kw of identify) {
      const k = String(kw).toLowerCase();
      if (!k) continue;
      if (g.includes(k)) goalHits += 1;
      if (t.includes(k)) treeHits += 1;
    }
    const fromGoal = goalHits > 0;
    const score = fromGoal ? goalHits : treeHits;
    if (score === 0) continue;
    // goal 命中整体压过仅 tree 命中；同源比分数；平手保持先注册者（严格大于才替换）。
    if ((fromGoal && !bestFromGoal) || (fromGoal === bestFromGoal && score > bestScore)) {
      best = name;
      bestScore = score;
      bestFromGoal = fromGoal;
    }
  }
  return best;
}