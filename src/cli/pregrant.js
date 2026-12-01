// run 前预授权（§2.7.2 第一层）：把"会弹的权限框"提前消灭。
// 只处理 android.permission.* 运行时权限（第三方 launcher 的自定义权限不碰）。

import { resolvePlatform } from '../platform/index.js';

// 版本解析本体在设备层 package-guard.js（纯函数，避免 device → cli 反向依赖）；
// re-export 保持测试既有的 `../src/cli/pregrant.js` import 路径可用。
export { parsePackageVersion } from '../device/android/package-guard.js';

// 从 `dumpsys package <pkg>` 输出里提取请求的运行时权限
export function parseRequestedPermissions(dumpsysText) {
  const out = new Set();
  for (const line of String(dumpsysText ?? '').split(/\r?\n/)) {
    const m = /^\s*(android\.permission\.[A-Z0-9_]+)\s*$/.exec(line);
    if (m) out.add(m[1]);
  }
  return [...out];
}

// 常见可 grant 的运行时权限白名单（避免对不可 grant 的反复尝试）
// 口径收敛到平台包：新增可 grant 权限只改 androidPlatform.grantablePermissions。
export const GRANTABLE = new Set(resolvePlatform('android').grantablePermissions);

// 对目标包预授权；返回 { granted: string[], failed: [{perm, error}] }
// platform 可传平台名或平台包对象（缺省 android，向后兼容）：grantablePermissions 为空的
// 平台（如 web，浏览器无 pm grant 概念）整体跳过，不触碰设备（spec §5.2）。
export async function pregrantPackage(device, pkg, platform = 'android') {
  const p = typeof platform === 'object' && platform !== null ? platform : resolvePlatform(platform);
  if (!p.grantablePermissions?.length) return { granted: [], failed: [] };
  const grantable = new Set(p.grantablePermissions);
  const text = await device.dumpsysPackage(pkg).catch(() => '');
  const wanted = parseRequestedPermissions(text).filter((perm) => grantable.has(perm));
  const granted = [];
  const failed = [];
  for (const perm of wanted) {
    const r = await device.pmGrant(perm, pkg).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
    if (r.ok) granted.push(perm); else failed.push({ perm, error: r.error });
  }
  return { granted, failed };
}
