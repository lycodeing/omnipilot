// 设备锁（§13.2.1）：exclusive 锁 <lockDir>/<serial>.lock 存 {pid, ts, serial}；
// shared 读锁 <lockDir>/<serial>.shared-<pid>.lock 存 {pid, ts, serial, mode:'shared'}，
// 同设备多进程可共存，供 ask 只读问答并发使用。属主存活 → 拒绝；属主已退出但未过
// staleMs → 拒绝（防误清正在退出的进程）；超过 staleMs → 自动清理后接管。
// 从 bin/ask.js 抽出以便单测。

import fs from 'node:fs';
import path from 'node:path';

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export function lockDir(root) { return path.join(root, '.ask', 'locks'); }
export function lockPath(root, serial) {
  return path.join(lockDir(root), `${String(serial).replace(/[^\w.-]/g, '_')}.lock`);
}
// shared 读锁按 pid 分文件：<serial>.shared-<pid>.lock，同设备多个读锁互不冲突。
export function sharedLockPath(root, serial, pid) {
  return path.join(lockDir(root), `${String(serial).replace(/[^\w.-]/g, '_')}.shared-${pid}.lock`);
}

/**
 * 读取锁记录并计算年龄。age 优先 now - record.ts；记录损坏/缺 ts（属主可能刚以
 * 'wx' 创建还没写入）时按 mtime 保守判活，stat 也失败则 age = 0（视为新鲜）。
 * @returns {{record: Object|null, age: number}|null} 文件不存在返回 null
 */
function readLockRecord(p, { now }) {
  let record = null;
  try { record = JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { if (e?.code === 'ENOENT') return null; }
  const age = record && Number.isFinite(record.ts)
    ? now() - record.ts
    : mtimeAge(p, now);
  return { record, age };
}

function mtimeAge(p, now) {
  try { return now() - fs.statSync(p).mtimeMs; } catch { return 0; }
}

/** 以 'wx'（O_CREAT|O_EXCL）原子创建锁文件并写入 payload；EEXIST 等错误原样上抛。 */
function createLockFile(p, payload) {
  const fd = fs.openSync(p, 'wx');
  try { fs.writeFileSync(fd, JSON.stringify(payload)); }
  finally { fs.closeSync(fd); }
}

/**
 * 取 shared 读锁：先以 'wx' 原子创建本进程读锁文件，再验 exclusive。
 * 先建后验消除 TOCTOU：读锁文件一旦落盘，exclusive 的 wx 创建/扫描必能看到它；
 * 若反过来「先验后建」，验证通过后、建文件前另一进程可插入 exclusive 导致两锁并存。
 * 验证失败则回滚删除自己刚建的文件（不留死 pid 残留误拒后续 exclusive）。
 */
function acquireSharedLock(root, serial, { staleMs, now, pid }) {
  const p = sharedLockPath(root, serial, pid);
  try { createLockFile(p, { pid, ts: now(), serial, mode: 'shared' }); }
  catch (e) {
    if (e.code === 'EEXIST') return { ok: true, path: p }; // 本进程已持有该读锁
    throw e;
  }
  // exclusive 存活 → 拒绝（读锁不得与独占锁并存）
  const exPath = lockPath(root, serial);
  const ex = readLockRecord(exPath, { now });
  let rejectReason = null;
  if (ex) {
    if (!ex.record) {
      // 锁文件解析失败/为空：按 mtime 保守判活——新鲜则拒绝 shared，防偷走活锁；
      // 超 staleMs 才清理该残留并继续取读锁。
      if (!Number.isFinite(ex.age) || ex.age < staleMs) {
        rejectReason = `设备 ${serial} 的 exclusive 锁未写完/损坏且未到清理期（拒绝取 shared 读锁）`;
      } else {
        try { fs.rmSync(exPath); } catch { /* ignore */ }
      }
    } else if (Number.isFinite(ex.record.pid) && pidAlive(ex.record.pid)) {
      rejectReason = `设备 ${serial} 正被 PID ${ex.record.pid} 独占（exclusive 锁）`;
    }
  }
  if (rejectReason) {
    try { fs.rmSync(p); } catch { /* ignore */ } // 回滚自己刚建的读锁，不留残留
    return { ok: false, reason: rejectReason };
  }
  return { ok: true, path: p };
}

/**
 * EEXIST 时的处置：区分 属主存活 / 未到清理期（含文件损坏——属主可能刚创建还没写入，
 * 用 mtime 做保守判断）/ 死进程已过期（清掉后重试一次）。
 * @returns {{ok: false, reason: string}|{fd: number}} 拒绝结果或重试成功的文件句柄
 */
function reclaimExistingLock(p, serial, { staleMs, now }) {
  const existing = readLockRecord(p, { now });
  const rec = existing?.record ?? null;
  if (rec && Number.isFinite(rec.pid) && pidAlive(rec.pid)) {
    return { ok: false, reason: `设备 ${serial} 正被 PID ${rec.pid} 占用（lock: ${p}）` };
  }
  const age = existing ? existing.age : 0;
  if (Number.isFinite(age) && age < staleMs) {
    return { ok: false, reason: `设备 ${serial} 的锁属主已退出但未到清理期（${Math.ceil((staleMs - age) / 1000)}s 后可自动清理）` };
  }
  try { fs.rmSync(p); } catch { /* 删不掉 → 下面的 wx 会再失败并拒绝 */ }
  try {
    return { fd: fs.openSync(p, 'wx') };
  } catch (e2) {
    if (e2.code === 'EEXIST') {
      return { ok: false, reason: `设备 ${serial} 的锁正被其它进程接管（lock: ${p}）` };
    }
    throw e2;
  }
}

/**
 * 取 exclusive 独占锁：先以 'wx' 原子创建 <serial>.lock 占位，再扫存活 shared 锁。
 * 先建后验消除 TOCTOU：exclusive 文件一旦落盘，shared 路径的验证必能看到它；
 * 若反过来「先扫后建」，扫描通过后另一进程可插入 shared 读锁导致两锁并存。
 * 发现存活 shared 则回滚删除自己的占位文件。
 */
function acquireExclusiveLock(root, serial, { staleMs, now, pid }) {
  const p = lockPath(root, serial);
  let fd;
  try {
    fd = fs.openSync(p, 'wx');
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const outcome = reclaimExistingLock(p, serial, { staleMs, now });
    if (outcome.ok === false) return outcome;
    fd = outcome.fd;
  }
  try { fs.writeFileSync(fd, JSON.stringify({ pid, ts: now(), serial })); }
  finally { fs.closeSync(fd); }
  // 占位已落盘：扫存活 shared 锁（任一属主存活即拒绝并回滚占位）
  const prefix = `${String(serial).replace(/[^\w.-]/g, '_')}.shared-`;
  let files = [];
  try { files = fs.readdirSync(lockDir(root)); } catch { files = []; }
  for (const f of files) {
    if (!f.startsWith(prefix)) continue;
    const fp = path.join(lockDir(root), f);
    const shared = readLockRecord(fp, { now });
    if (!shared) continue;
    if (shared.record && Number.isFinite(shared.record.pid) && pidAlive(shared.record.pid)) {
      try { fs.rmSync(p); } catch { /* ignore */ } // 回滚自己的占位，不留死 pid exclusive 残留
      return { ok: false, reason: `设备 ${serial} 正被 PID ${shared.record.pid} 以 shared 读锁占用` };
    }
    // 死进程 shared 锁：超 staleMs 清理（损坏/新鲜文件保守保留，不误删活锁）
    if (shared.age >= staleMs) { try { fs.rmSync(fp); } catch { /* ignore */ } }
  }
  return { ok: true, path: p };
}

export function acquireLock(root, serial, { staleMs = 10 * 60_000, now = Date.now, pid = process.pid, mode = 'exclusive' } = {}) {
  fs.mkdirSync(lockDir(root), { recursive: true });
  return mode === 'shared'
    ? acquireSharedLock(root, serial, { staleMs, now, pid })
    : acquireExclusiveLock(root, serial, { staleMs, now, pid });
}

function releaseSharedLock(root, serial, pid) {
  // 只删本进程的读锁文件，绝不动他人持有的 shared 锁
  try { fs.rmSync(sharedLockPath(root, serial, pid)); } catch { /* ignore */ }
}

function releaseExclusiveLock(root, serial) {
  const p = lockPath(root, serial);
  try {
    const { pid: owner } = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (owner === process.pid) fs.rmSync(p);
  } catch { /* ignore */ }
}

export function releaseLock(root, serial, { mode = 'exclusive', pid = process.pid } = {}) {
  if (mode === 'shared') return releaseSharedLock(root, serial, pid);
  return releaseExclusiveLock(root, serial);
}