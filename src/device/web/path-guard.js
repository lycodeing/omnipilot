// Web 路径安全共享件（跨平台纯函数）：上传的 allowRoots 约束（action.js）与
// download/storage_state 的 run 目录约束（tools/web-capabilities.js）共用同一套
// 「路径包含判定」——两处各写一份 relative/startsWith 会漂移（评审遗留项）。

import { isAbsolute, relative, resolve as resolvePath } from 'node:path';

// Windows 绝对路径形态：盘符（C:\ / C:/）或 UNC（\\server\share）。
// node:path 的 isAbsolute 在 POSIX 上只认 `/`，`C:\Windows\system.ini` 会被当成
// 相对文件名拼到 cwd 后面——上传沙箱因此被绕过（外部输入 → 本地任意文件读取）。
export const WIN_ABSOLUTE_RE = /^(?:[a-zA-Z]:[\\/]|\\\\)/;

/**
 * 跨平台绝对路径判定：POSIX `/` 开头，或 Windows 盘符 / UNC 形态。
 * @param {string} p
 * @returns {boolean}
 */
export function isAbsoluteAnywhere(p) {
  return isAbsolute(p) || WIN_ABSOLUTE_RE.test(p);
}

/**
 * 目标是否**严格**位于 root 内（root 本身不算——根目录不是文件）。
 * 双方都应是已 resolve 的绝对路径（字面比较，不解析符号链接）。
 * @param {string} target
 * @param {string} root
 * @returns {boolean}
 */
export function isInsideRoot(target, root) {
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * 目标是否位于任一 root 内。
 * @param {string} target
 * @param {string[]} roots
 * @returns {boolean}
 */
export function isInsideAnyRoot(target, roots) {
  return roots.some((root) => isInsideRoot(target, root));
}

/**
 * 把外部输入路径约束在 baseDir 内：相对路径按 baseDir 解析，绝对路径须已在其内。
 * 越界（含 .. 逃逸 / Windows 盘符）返回 { error }。
 * @param {string} rawPath
 * @param {string} baseDir
 * @returns {{path:string}|{error:string}|null} null=空路径
 */
export function resolvePathInside(rawPath, baseDir) {
  if (!rawPath) return null;
  const p = String(rawPath).trim();
  if (!p) return null;
  const base = resolvePath(baseDir);
  // Windows 绝对路径在 POSIX 上会被当相对名拼到 base 后 → 直接拒绝（与 upload 同口径）
  if (WIN_ABSOLUTE_RE.test(p)) return { error: `路径越界（只允许 ${base} 内的路径）: ${p}` };
  const target = isAbsolute(p) ? resolvePath(p) : resolvePath(base, p);
  if (!isInsideRoot(target, base)) return { error: `路径越界（只允许 ${base} 内的路径）: ${p}` };
  return { path: target };
}
