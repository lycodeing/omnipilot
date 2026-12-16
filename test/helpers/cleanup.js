// 测试临时目录清理：run 结束后 recorder / 截图入档的异步写入可能尚未落盘，
// 直接 rmSync 会撞 ENOTEMPTY（实测 session-run-loop 整文件约 50% 概率复现，
// 断言本身从不失败——失败全来自清理钩子把用例判 fail）。
// 重试 + 最终容错：清理失败不得把用例判失败，残留交给 OS。
import fs from 'node:fs';

/**
 * 删除测试临时目录，容忍异步写入未落盘导致的 ENOTEMPTY。
 * @param {string} dir 临时目录路径
 */
export function cleanupDir(dir) {
  for (let i = 0; i < 5; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch { /* 等异步写入落盘后重试 */ }
    // 同步小睡（清理钩子是同步的，用不了 setTimeout）；无 SharedArrayBuffer 时退化为立即重试
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1)); } catch { /* ignore */ }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 残留留给 OS 清理，不阻断 */ }
}
