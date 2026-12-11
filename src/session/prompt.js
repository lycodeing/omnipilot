// 三层提示词装配（§6.1/6.2）：
//   L1 引擎层 prompts/system.md    —— append 模式加载；replace/none 跳过
//   L2 平台层 按平台包 l2PromptFile（android: prompts/system.android.md，web: prompts/system.web.md）—— 设备事实层
//   L3 用户层 --prompt / --prompt-file —— 追加在末尾（优先级最高）
// 总长超过预算（默认 12000 字符）时按 L3→L1→L2 顺序裁剪中段并 warn
// （L2 最后动；但仍可被裁——引擎层或平台层本身超预算时，用户段裁到 0 也补不齐缺口）。
// L2 的设备事实（{{SCREEN_SIZE}}/{{DEVICE_MODEL}}/{{ANDROID_VERSION}}/{{NET_PROFILE_SECTION}}）
// 由调用方运行时采集（facts 参数）填充；本模块不做任何设备访问，保持纯函数可单测。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePlatform } from '../platform/index.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(MODULE_DIR, '../..');
export const PROMPT_BUDGET = 12_000;

function readIfExists(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

// 裁剪标记必须标明是**哪一层**被裁——L1/L2 现在也走本函数，原硬编码的
// "用户段过长"对引擎段/安卓段是错误自述（模型会困惑为何引擎指令说"用户段"）。
function trimMiddle(text, budget, label = '提示词') {
  if (text.length <= budget) return text;
  const head = Math.floor(budget * 0.6);
  const tail = Math.max(0, budget - head - 20);
  return text.slice(0, head) + `\n…[${label}过长，中段已裁剪]…\n` + (tail > 0 ? text.slice(-tail) : '');
}

// net 段按探测结果三态：支持 → 档位语义；不支持 → 设备差异说明；未探测 → 先探测提示
function netSectionText(netSupported, platformName = 'android') {
  if (netSupported === true) {
    return '- 档位语义：`off` 断网恢复默认、`2g`/`3g`/`4g`/`5g` 弱网档、`airplane` 飞行模式、`cut` 阶梯限速、`custom` 自定义。'
      + '\n- 弱网观察必须**先点击再切档**（让请求发生在弱网生效后），观察完立即恢复 `off`。';
  }
  if (netSupported === false) {
    const reason = platformName === 'web' ? '浏览器平台无系统级网络档位' : '设备差异，redroid 之外常见';
    return `- 本${platformName === 'web' ? '平台' : '设备'}不支持 \`net\` 命令（${reason}）：\`net_profile\` 会返回 ok=false，**属预期而非故障**，`
      + '不要重试切档，也不要设计依赖弱网档位的步骤。';
  }
  return '- 本设备的网络档位支持情况未探测：先用 `net_status` 确认；若 `net_profile` 返回 ok=false，'
    + '说明本设备不支持 `net` 命令（设备差异，属预期），放弃切档并改用其他方式观察。';
}

// L2 占位符填充：facts 由调用方采集传入；缺省/残缺时降级为查询提示并 warn（不虚构设备事实）。
// 审计键按平台声明（platform.factsProps）：android 审 androidVersion/deviceModel，
// web 审 browserVersion/userAgent，小程序只审它真正声明的事实，不误报 Android 字段缺失。
function fillDeviceFacts(l2, facts, warnings, platform = null) {
  const platformName = platform?.name ?? (typeof platform === 'string' ? platform : 'android');
  const has = facts != null && typeof facts === 'object';
  const size = has && facts.screenSize && Number(facts.screenSize.w) > 0 && Number(facts.screenSize.h) > 0
    ? `${Number(facts.screenSize.w)}×${Number(facts.screenSize.h)}` : null;
  const nonEmpty = (v) => (v != null && String(v).trim() !== '' ? String(v).trim() : null);
  const ver = has ? nonEmpty(facts.androidVersion) : null;
  const model = has ? nonEmpty(facts.deviceModel) : null;
  const browserVer = has ? nonEmpty(facts.browserVersion) : null;
  const userAgent = has ? nonEmpty(facts.userAgent) : null;
  // web 门面 netStatus 返回 {profile:'unknown'}（守契约形状），facts.netSupported
  // 据此判 false——平台性不支持，填『不支持』段，避免指引模型调必然失败的 net_status。
  const net = platformName === 'web'
    ? (has && facts.netSupported === true ? true : false)
    : (has && typeof facts.netSupported === 'boolean' ? facts.netSupported : null);
  const targetPkg = has ? nonEmpty(facts.targetPackage) : null;

  // 只对平台真实声明的事实判缺：android 用 factsProps，web 用 factsKeys
  // （browserVersion/userAgent）；小程序两类都空，不该每次装配误报 Android 字段。
  const declared = new Set([
    ...(platform?.factsProps ?? []).map((fact) => fact.key),
    ...(platform?.factsKeys ?? []),
  ]);
  const missing = [];
  if (!size) missing.push('screenSize');
  if (!ver && declared.has('androidVersion')) missing.push('androidVersion');
  if (!model && declared.has('deviceModel')) missing.push('deviceModel');
  if (!browserVer && declared.has('browserVersion')) missing.push('browserVersion');
  if (!userAgent && declared.has('userAgent')) missing.push('userAgent');
  if (net === null) missing.push('netSupported');
  if (missing.length) {
    warnings.push(`设备事实未采集完整（缺 ${missing.join('/')}），L2 对应内容已降级为查询提示`);
  }

  const targetFallback = platformName === 'web'
    ? '未声明，用 screen/assert_no_crash 确认当前页面 URL'
    : '未声明，用 screen/assert_no_crash 确认前台包名';
  return l2
    .replaceAll('{{SCREEN_SIZE}}', () => size ?? '未预读，先用 screen 工具获取实际分辨率')
    .replaceAll('{{DEVICE_MODEL}}', () => model ?? '型号未探测')
    .replaceAll('{{ANDROID_VERSION}}', () => ver ?? '未探测')
    .replaceAll('{{BROWSER_VERSION}}', () => browserVer ?? '未探测')
    .replaceAll('{{USER_AGENT}}', () => userAgent ?? '未探测')
    .replace('{{NET_PROFILE_SECTION}}', () => netSectionText(net, platformName))
    .replaceAll('{{TARGET_PACKAGE}}', () => targetPkg ?? targetFallback);
}

export function assemblePrompt({
  mode = 'append',
  prompt = '',
  promptFile = '',
  projectRoot = PROJECT_ROOT,
  budget = PROMPT_BUDGET,
  facts = null,
  platform = null,
} = {}) {
  const p = platform ?? resolvePlatform('android');
  const l2Name = p.name === 'android' ? 'L2-android' : `L2-${p.name}`;
  const warnings = [];
  const layers = [];

  if (mode === 'replace') warnings.push(`--prompt-mode replace：已跳过引擎层 L1，${p.displayName} 层 L2 仍强制保留`);
  if (mode === 'none') warnings.push('--prompt-mode none：L1 引擎层与 L3 用户层均跳过');

  if (mode === 'append') {
    const l1 = readIfExists(path.join(projectRoot, 'prompts/system.md'));
    if (l1) layers.push({ name: 'L1-engine', content: l1 });
    else warnings.push('prompts/system.md 不存在，L1 缺失');
  }

  let l2 = readIfExists(path.join(projectRoot, p.l2PromptFile));
  if (l2) {
    l2 = fillDeviceFacts(l2, facts, warnings, p);
    layers.push({ name: l2Name, content: l2 });
  } else {
    warnings.push(`${p.l2PromptFile} 不存在，L2 缺失`);
  }

  let user = prompt || '';
  if (promptFile) {
    const fromFile = readIfExists(promptFile);
    if (fromFile) user = (user ? user + '\n' : '') + fromFile;
    else warnings.push(`--prompt-file ${promptFile} 读取失败`);
  }
  if (mode !== 'none' && user) layers.push({ name: 'L3-user', content: user });

  const userLayer = layers.find((l) => l.name === 'L3-user');
  const total = layers.reduce((n, l) => n + l.content.length, 0);
  if (total > budget) {
    // 裁剪优先级：L3-user（用户段，可牺牲）→ L1（引擎段）→ L2（平台段，最后动）。
    // L1+L2 本身超预算时（引擎段或平台段变长），只裁用户段补不齐缺口，须逐层裁到预算内。
    let remaining = total - budget;
    if (userLayer && remaining > 0) {
      const cut = Math.min(remaining, userLayer.content.length);
      userLayer.content = trimMiddle(userLayer.content, userLayer.content.length - cut, '用户段');
      remaining -= cut;
    }
    if (remaining > 0) {
      const l1 = layers.find((l) => l.name === 'L1-engine');
      if (l1) {
        const cut = Math.min(remaining, l1.content.length);
        l1.content = trimMiddle(l1.content, l1.content.length - cut, '引擎段');
        remaining -= cut;
      }
    }
    if (remaining > 0) {
      const l2 = layers.find((l) => l.name === l2Name);
      if (l2) {
        const cut = Math.min(remaining, l2.content.length);
        // 裁剪标签按平台自述（L2-web 被裁时标「安卓段」是错误自述）
        const l2Label = p.name === 'android' ? '安卓段' : `${p.displayName} 段`;
        l2.content = trimMiddle(l2.content, l2.content.length - cut, l2Label);
        remaining -= cut;
      }
    }
    warnings.push(
      remaining > 0
        ? `系统提示词超预算（${total} > ${budget} 字符）且各层裁剪后仍超 ${remaining} 字符`
        : `系统提示词超预算（${total} > ${budget} 字符），已按 L3→L1→L2 顺序裁剪`,
    );
  }

  const systemPrompt = layers.map((l) => l.content.trim()).join('\n\n');
  return {
    systemPrompt,
    contextLayers: layers.map((l) => ({ name: l.name, chars: l.content.length })),
    warnings,
  };
}
