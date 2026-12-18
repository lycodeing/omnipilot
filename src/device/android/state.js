// 前台判定用 dumpsys activity 的 ResumedActivity；mCurrentFocus 不可信，禁用（§5.0.1）
import { assertSafePackage } from './package-guard.js';

function isWordChar(ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_';
}

// 从任意文本提取 package/activity：在 '/' 两侧按组件名字符集向左右扩展
function extractComponent(line) {
  for (let i = 0; i < line.length; i++) {
    if (line.charAt(i) !== '/') continue;
    let start = i;
    while (start > 0) {
      const ch = line.charAt(start - 1);
      if (isWordChar(ch) || ch === '.') start -= 1;
      else break;
    }
    let end = i + 1;
    while (end < line.length) {
      const ch = line.charAt(end);
      if (isWordChar(ch) || ch === '.' || ch === '$') end += 1;
      else break;
    }
    const pkg = line.slice(start, i);
    const activity = line.slice(i + 1, end);
    if (pkg && activity) return { package: pkg, activity };
  }
  return null;
}

export function parseResumedActivity(text) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((l) => /resumedactivity\s*[:=]/i.test(l));
  if (!line) return null;
  const m = /\{[^{}]*\s([\w.$]+)\/([\w.$]+)/.exec(line);
  if (m) return { package: m[1], activity: m[2], resumedActivity: `${m[1]}/${m[2]}` };
  const component = extractComponent(line);
  if (!component) return null;
  return { ...component, resumedActivity: `${component.package}/${component.activity}` };
}

export async function foreground(adb, { timeoutMs } = {}) {
  const out = await adb
    .shell('dumpsys activity activities | grep -iE "resumedactivity"', { timeoutMs })
    .catch(() => '');
  return parseResumedActivity(out) ?? { package: null, activity: null, resumedActivity: null };
}

export async function processAlive(adb, packageName, { timeoutMs } = {}) {
  const out = await adb.shell(`pidof ${packageName}`, { timeoutMs }).catch(() => '');
  return /\d+/.test(String(out).trim());
}

// 崩溃/被杀检测：进程存活 + 前台仍是预期包
// expectedPackage 缺省时退化为"当前前台应用存活"——不能拿 null 去 pidof（真机复现：agent 无参调用
// assert_no_crash 会被记成 "进程不存在: null" 的失败断言，污染 run 状态）
// 性能：expectedPackage 已知时把 dumpsys 与 pidof 合并为**一条** shell（省一次 adb spawn+排队）；
// 缺省时仍需先取前台包，保留两段式。
export async function assertNoCrash(adb, expectedPackage, { timeoutMs } = {}) {
  let fg;
  let alive;
  if (expectedPackage) {
    // 包名进 shell 命令串前必须校验：adb shell 是设备端 /bin/sh -c 执行，
    // 未校验可携带 "; ..." 之类元字符（与 launch/terminate 同一防线）。
    const pkg = assertSafePackage(expectedPackage);
    const out = await adb
      .shell(`dumpsys activity activities | grep -iE "resumedactivity"; pidof ${pkg}`, { timeoutMs })
      .catch(() => '');
    // 输出为两段拼接：dumpsys 的匹配行（可能为空）+ pidof 的 pid 行（可能为空）
    const lines = String(out).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // 冒号（mResumedActivity:）与等号（topResumedActivity=）两种 ROM 形态都接受，
    // 与 parseResumedActivity 的识别口径保持一致。
    const resumedLine = lines.find((l) => /resumedactivity\s*[:=]/i.test(l)) ?? '';
    const pidLine = lines.find((l) => /^\d+(\s+\d+)*$/.test(l)) ?? '';
    fg = parseResumedActivity(resumedLine) ?? { package: null, activity: null, resumedActivity: null };
    alive = /\d+/.test(pidLine);
  } else {
    fg = await foreground(adb, { timeoutMs });
    const pkg = fg.package;
    alive = pkg ? await processAlive(adb, pkg, { timeoutMs }) : false;
  }
  const pkg = expectedPackage ?? fg.package;
  const ok = alive && (expectedPackage ? fg.package === expectedPackage : true);
  let error = null;
  if (!alive) error = `进程不存在: ${pkg ?? 'unknown'}`;
  else if (expectedPackage && fg.package !== expectedPackage) error = `前台已离开 ${expectedPackage}（当前: ${fg.resumedActivity ?? 'unknown'}）`;
  return { ok, alive, foreground: fg.package, error };
}
