// case 调度与运行资源身份：保持原有设备组骨架，只把锁键收敛到非敏感 runtimeKey。
import { acquireLock, releaseLock } from './lock.js';

function parseCdpEndpoint(serial) {
  const source = String(serial ?? '').trim();
  const matched = /^(?:cdp:)?([^:/\s?#]+):(\d+)$/i.exec(source);
  if (!matched) throw new Error('小程序 serial 必须是 host:port 或 cdp:host:port（serial 已脱敏）');
  const port = Number(matched[2]);
  if (port < 1 || port > 65535) throw new Error(`CDP 端口超出范围: ${matched[2]}`);
  return { host: matched[1].toLowerCase(), port };
}

function parseWmpfEndpoint(serial) {
  const source = String(serial ?? '').trim();
  const matched = /^(?:cdp:|wmpf:)?([^:/\s?#]+):(\d+)$/i.exec(source);
  if (!matched) throw new Error('WMPF serial 必须是 host:port、cdp:host:port 或 wmpf:host:port（serial 已脱敏）');
  const port = Number(matched[2]);
  if (port < 1 || port > 65535) throw new Error(`CDP 端口超出范围: ${matched[2]}`);
  return { host: matched[1].toLowerCase(), port };
}

export function describeRuntime(platform = 'android', serial) {
  const platformName = String(platform ?? 'android').toLowerCase();
  if (platformName === 'miniprogram') {
    const { host, port } = parseCdpEndpoint(serial);
    const endpoint = `cdp:${host}:${port}`;
    return { platform: platformName, host, port, serial: endpoint, runtimeKey: `miniprogram:${endpoint}` };
  }
  if (platformName === 'wmpf') {
    const { host, port } = parseWmpfEndpoint(serial);
    const endpoint = `${host}:${port}`;
    return { platform: platformName, host, port, serial: endpoint, runtimeKey: `wmpf:${endpoint}` };
  }
  const normalizedSerial = String(serial ?? '').trim();
  if (!normalizedSerial) throw new Error(`${platformName} 平台需要非空 serial`);
  // Android 继续以原 serial 作锁文件名，兼容仍在运行的旧 CLI 进程。
  return { platform: platformName, serial: normalizedSerial, runtimeKey: normalizedSerial };
}

export function distributeCasesToRuntimes(cases, serials) {
  const groups = new Map();
  cases.forEach((caseObj, index) => {
    const serial = serials[index % serials.length];
    const platform = String(caseObj.platform ?? 'android').toLowerCase();
    // projectPath 等外部描述绝不进入锁身份：同端点无条件同一 worker/锁键。
    const runtime = describeRuntime(platform, serial);
    if (!groups.has(runtime.runtimeKey)) groups.set(runtime.runtimeKey, { ...runtime, cases: [], aborted: false });
    groups.get(runtime.runtimeKey).cases.push(caseObj);
  });
  return [...groups.values()];
}

export async function runDeviceGroup(group, flags, sharedBridge, {
  lockRoot,
  acquireLock: acquire = acquireLock,
  releaseLock: release = releaseLock,
  runOne,
  onLockError = (message) => console.error(`[lock] ${message}`),
  onRunError = (message) => console.error(message),
  // 进程收到信号进入清理后，其它组不得再取新锁/开新 run：否则 process.exit 会留下无人释放的锁。
  isShuttingDown = () => false,
} = {}) {
  if (typeof lockRoot !== 'string' || !lockRoot.trim()) throw new TypeError('runDeviceGroup 需要非空 lockRoot');
  if (typeof acquire !== 'function') throw new TypeError('runDeviceGroup 需要 acquireLock 函数');
  if (typeof release !== 'function') throw new TypeError('runDeviceGroup 需要 releaseLock 函数');
  if (typeof runOne !== 'function') throw new TypeError('runDeviceGroup 需要 runOne 函数');
  if (!group || typeof group !== 'object' || !Array.isArray(group.cases)) throw new TypeError('runDeviceGroup 需要有效设备组');
  const runtimeKey = group.runtimeKey ?? group.serial;
  if (typeof runtimeKey !== 'string' || !runtimeKey) throw new TypeError('runDeviceGroup 设备组需要 runtimeKey 或 serial');
  const groupResults = [];
  for (const caseObj of group.cases) {
    if (group.aborted || isShuttingDown()) { groupResults.push({ case: caseObj.name, exitCode: 2, skipped: true }); continue; }
    const lock = acquire(lockRoot, runtimeKey);
    if (!lock.ok) {
      group.aborted = true;
      groupResults.push({ case: caseObj.name, exitCode: 2, error: lock.reason, kind: 'environment', code: 'RUNTIME_LOCK_CONFLICT' });
      onLockError(lock.reason);
      continue;
    }
    try {
      const exitCode = await runOne(caseObj, { flags, serial: group.serial, bridge: sharedBridge, runtimeKey });
      groupResults.push({ case: caseObj.name, exitCode });
      if (exitCode === 2) group.aborted = true;
    } catch (error) {
      // S6：单用例装配/执行异常不得外抛（否则 Promise.all 立即 reject，杀其它在跑组且不清理）；
      // 本组记环境错误并终止后续，锁由 finally 释放。
      const message = `[run] 用例 ${caseObj.name}（${group.serial}）执行异常：${error?.message ?? error}`;
      onRunError(message);
      groupResults.push({ case: caseObj.name, exitCode: 2, error: String(error?.message ?? error) });
      group.aborted = true;
    } finally {
      release(lockRoot, runtimeKey);
    }
  }
  return groupResults;
}
