// 测试临时目录清理。
//
// 背景：RunRecorder 的截图/断言图写盘是后台 Promise（挂进 _pendingWrites），
// 只有 finish()/flushPending() 才会排空；而多数用例根本不调 finish()。
// 收尾时直接 rmSync 会与在途写入竞争 → ENOTEMPTY（用例被判"清理失败"）或目录残留
//（静默泄漏）。根治方式：删之前先把 recorder 的在途写盘排空（flushPending 是公开方法），
// 再删目录。
//
// 用法约定：
// - 新代码一律在 `t.after(() => cleanupDirAsync(dir, recorders))` 里调用异步版本；
//   涉及 RunRecorder 的必须把 recorder（单个或数组）传进去。
// - cleanupDir 是同步兜底，仅留给无法 await 的钩子（历史调用点）。
import fs from 'node:fs';

const RETRY_DELAYS_MS = [20, 40, 60, 80, 100];

/**
 * 同步兜底：删除测试临时目录，容忍异步写入未落盘导致的 ENOTEMPTY。
 * @param {string} dir 临时目录路径
 */
export function cleanupDir(dir) {
  for (let i = 0; i < RETRY_DELAYS_MS.length; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch { /* 等异步写入落盘后重试 */ }
    // 同步小睡（清理钩子是同步的，用不了 setTimeout）；无 SharedArrayBuffer 时退化为立即重试
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_DELAYS_MS[i]); } catch { /* ignore */ }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 残留留给 OS 清理，不阻断 */ }
}

/**
 * 异步清理（新代码统一用这个）：
 * 1) 先 await 所有 recorder.flushPending()，等齐在途截图/断言图写盘；
 * 2) 再递归删除目录；删除遇到 ENOTEMPTY 等瞬时错误由 maxRetries 线性退避重试。
 * 高负载下仍删不掉时不吞错——由 t.after 把清理失败上报，避免再次退化成静默泄漏。
 * @param {string} dir 临时目录路径
 * @param {object|object[]} [recorders] RunRecorder 实例（单个/数组/省略均可）
 * @returns {Promise<void>}
 */
export async function cleanupDirAsync(dir, recorders = []) {
  const list = Array.isArray(recorders) ? recorders : [recorders];
  await Promise.all(
    list.filter((r) => typeof r?.flushPending === 'function').map((r) => r.flushPending()),
  );
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
