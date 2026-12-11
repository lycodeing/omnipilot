// 动作命令封装（§5.4）：基于 bounds 中心点 / 点 / 区域名 → adb input
// 点位几何（centerOf/regionPoint/scrollDistancePoints/pickPoint/resolvePoint）
// 已提至平台无关共享层 src/device/point.js；此处 re-export 保持既有 import 路径零改。
export { centerOf, regionPoint, scrollDistancePoints, pickPoint, resolvePoint } from '../point.js';

export const KEYCODES = {
  back: 4,
  home: 3,
  enter: 66,
  recent: 187,
  app_switch: 187,
  menu: 82,
  volume_up: 24,
  volume_down: 25,
  power: 26,
  tab: 61,
  delete: 67,
};

// 写操作统一检查远端退出码：input tap/swipe/keyevent 在设备侧失败时
// （如缺 INJECT_EVENTS 权限）stdout 为空、错误在 stderr 且退出码非 0。
// 不检查就会把失败当成功返回——引擎据此以为点击成功，进而报出
// renderer_unresponsive 之类指向错误方向的诊断。
async function runWrite(adb, cmd, { timeoutMs } = {}) {
  // 写命令断连后不自动重试：命令可能已送达并产生副作用，重放会点两次/退两页。
  const { code, stdout, stderr } = await adb.shell(cmd, {
    timeoutMs,
    withCode: true,
    withStderr: true,
    retryOnDisconnect: false,
  });
  if (code !== 0) {
    const detail = String(stderr || stdout || '').trim();
    throw new Error(`设备侧命令失败(exit ${code}): ${cmd}${detail ? ` — ${detail}` : ''}`);
  }
  return stdout;
}

export async function tap(adb, [x, y], { timeoutMs } = {}) {
  return runWrite(adb, `input tap ${x} ${y}`, { timeoutMs });
}

// input swipe 同点 + duration 即长按（§5.4.4）
export async function longPress(adb, [x, y], durationMs = 800, { timeoutMs } = {}) {
  return runWrite(adb, `input swipe ${x} ${y} ${x} ${y} ${durationMs}`, { timeoutMs });
}

export async function swipe(adb, [x1, y1], [x2, y2], durationMs = 300, { timeoutMs } = {}) {
  return runWrite(adb, `input swipe ${x1} ${y1} ${x2} ${y2} ${durationMs}`, { timeoutMs });
}

export async function key(adb, name, { timeoutMs } = {}) {
  const code = KEYCODES[String(name).toLowerCase()];
  if (!code) throw new Error(`不支持的按键: ${name}（可用: ${Object.keys(KEYCODES).join('/')}）`);
  return runWrite(adb, `input keyevent ${code}`, { timeoutMs });
}
