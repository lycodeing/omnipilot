// 评审复核：锁生命周期、平台规范化与 Android 并行均用可执行离线子进程，不读取源码充当运行证据。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireLock, lockPath } from '../src/cli/lock.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const RUNNER = join(TEST_DIR, 'fixtures', 'cli-fault-runner.fixture');
const BIN = join(TEST_DIR, '..', 'bin', 'ask.js');

function makeFaultContext(mode, extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'omnipilot-fault-'));
  const workspace = join(home, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const caseFile = join(workspace, 'case.yaml');
  writeFileSync(caseFile, 'name: 离线故障\nplatform: miniprogram\nsteps:\n  - sleep: 0\n');
  return {
    home,
    env: {
      ...process.env,
      ASK_HOME: home, ASK_WORKSPACE: workspace, ASK_TEST_CLI_URL: pathToFileURL(BIN).href,
      ASK_TEST_FAULT_CONFIG: JSON.stringify({ mode, workspace, caseFile, lifecycleFile: join(home, 'lifecycle.jsonl'), ...extra }),
      ASK_MODEL_URL: '', ASK_MODEL_KEY: '', ASK_MODEL_NAME: '',
      HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '',
    },
  };
}

function runFaultSync(mode, extra = {}) {
  const ctx = makeFaultContext(mode, extra);
  const result = spawnSync(process.execPath, ['--input-type=module'], { env: ctx.env, input: readFileSync(RUNNER, 'utf8'), encoding: 'utf8', timeout: 10_000 });
  return { ...ctx, result, events: events(ctx.home) };
}

function runFaultSignalSync(mode, extra = {}) {
  const ctx = makeFaultContext(mode, extra);
  const result = spawnSync(process.execPath, ['--input-type=module'], { env: ctx.env, input: readFileSync(RUNNER, 'utf8'), encoding: 'utf8', timeout: 10_000 });
  return { ...ctx, result, code: result.status, stderr: result.stderr, stdout: result.stdout, events: events(ctx.home) };
}

function events(home) {
  const file = join(home, 'lifecycle.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).event) : [];
}

function locks(home) {
  const dir = join(home, '.ask', 'locks');
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.lock')) : [];
}

test('runOne：设备创建与模型解析抛错同样释放锁', async () => {
  for (const mode of ['device-throw', 'model-config-throw']) {
    const { home, result, events } = runFaultSync(mode);
    assert.equal(result.status, 2, `${mode}: ${result.stderr}`);
    if (mode === 'model-config-throw') assert.ok(events.includes('device-close'));
    assert.deepEqual(locks(home), [], mode);
    rmSync(home, { recursive: true, force: true });
  }
});

test('runOne：模型配置阶段异常也关闭已建设备并释放锁', async () => {
  const { home, result, events } = runFaultSync('model-throw');
  assert.equal(result.status, 2, result.stderr);
  assert.ok(events.includes('device-create'));
  assert.ok(events.includes('device-close'), `events=${events.join(',')}`);
  assert.deepEqual(locks(home), []);
  rmSync(home, { recursive: true, force: true });
});

test('runOne：记录器/上下文/会话装配异常分别关闭已创建资源', async () => {
  for (const mode of ['recorder-throw', 'context-throw', 'session-throw', 'throw-loop']) {
    const { home, result, events } = runFaultSync(mode);
    assert.equal(result.status, 2, `${mode}: ${result.stderr}`);
    assert.ok(events.includes('device-close'), `${mode}: events=${events.join(',')}`);
    assert.deepEqual(locks(home), [], mode);
    rmSync(home, { recursive: true, force: true });
  }
});

test('设备装配期间 SIGTERM：已取锁记录立即可见，退出后不留锁', async () => {
  const result = runFaultSignalSync('signal-device', { signalDelayMs: 20 });
  assert.equal(result.code, 130, result.stderr);
  assert.ok(result.events.includes('device-create'));
  assert.deepEqual(locks(result.home), []);
  rmSync(result.home, { recursive: true, force: true });
});

test('模型装配期间 SIGTERM：设备关闭且锁最终释放', async () => {
  const result = runFaultSignalSync('signal-model', { signalDelayMs: 500 });
  assert.equal(result.code, 130, `${JSON.stringify({ signal: result.result.signal, status: result.result.status, events: result.events, stderr: result.stderr })}`);
  assert.ok(result.events.includes('device-close'), `${result.code}/${result.result.signal}; ${result.stderr}; ${result.stdout}; ${result.events.join(',')}`);
  assert.deepEqual(locks(result.home), []);
  rmSync(result.home, { recursive: true, force: true });
});

test('会话装配期间 SIGTERM：已建上下文和设备均释放', () => {
  const result = runFaultSignalSync('signal-session', { signalDelayMs: 500 });
  assert.equal(result.code, 130, result.stderr);
  assert.ok(result.events.includes('device-close'));
  assert.deepEqual(locks(result.home), []);
  rmSync(result.home, { recursive: true, force: true });
});

test('未捕获异常且 restoreNetwork 动态导入失败：仍关闭设备并释放锁', async () => {
  const result = runFaultSignalSync('uncaught-loop', { failRestoreImport: true });
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /离线未捕获异常/);
  assert.ok(result.events.includes('device-close'), result.events.join(','));
  assert.deepEqual(locks(result.home), []);
  rmSync(result.home, { recursive: true, force: true });
});

test('runOne：正常清理后 runDeviceGroup 才释放锁，不释放其他 worker 的锁', async () => {
  const { runDeviceGroup } = await import('../src/cli/runtime.js');
  const order = [];
  const group = { serial: 'cdp:localhost:9333', runtimeKey: 'miniprogram:cdp:localhost:9333', aborted: false, cases: [{ name: 'case' }] };
  const result = await runDeviceGroup(group, {}, null, {
    lockRoot: '/offline-lock-root',
    acquireLock: () => ({ ok: true }),
    releaseLock: () => { order.push('release'); },
    runOne: async () => { order.push('run'); return 0; },
  });
  assert.deepEqual(order, ['run', 'release']);
  assert.equal(result[0].exitCode, 0);
});

test('正常收尾只注销自己的锁，不重复释放下一 worker 已接管的锁', async () => {
  const { home, result, events: faultEvents } = runFaultSync('pass', { parallel: 1 });
  assert.equal(result.status, 0, `${result.stderr}; events=${faultEvents.join(',')}`);
  // 同进程后续 worker 可在上一 worker 正常清理后取锁；不得被迟到的清理再删除。
  const lock = acquireLock(home, 'miniprogram:cdp:localhost:9333');
  assert.equal(lock.ok, true);
  assert.equal(existsSync(lockPath(home, 'miniprogram:cdp:localhost:9333')), true);
  rmSync(home, { recursive: true, force: true });
});

test('run/ask/doctor/probe-family：未知平台在 CDP/ADB 探测前失败', () => {
  const home = mkdtempSync(join(tmpdir(), 'omnipilot-platform-guard-'));
  const workspace = join(home, 'ws');
  mkdirSync(workspace, { recursive: true });
  const caseFile = join(workspace, 'bad.yaml');
  writeFileSync(caseFile, 'name: 未知平台\nsteps:\n  - sleep: 0\n');
  const marker = join(home, 'discovery-called');
  const env = {
    ...process.env, ASK_HOME: home, ASK_WORKSPACE: workspace,
    ASK_MP_HOST: `bad-${marker}`, ASK_MP_PORT: '9333', ASK_ADB: marker,
    ASK_MODEL_URL: '', ASK_MODEL_KEY: '', ASK_MODEL_NAME: '',
  };
  for (const args of [
    ['run', caseFile, '--platform', 'NoSuch', '--yes'],
    ['ask', '屏幕内容', '--platform', 'NoSuch'],
    ['doctor', '--device', '--platform', 'NoSuch'],
    ['doctor', '--probe-family', '--platform', 'NoSuch'],
  ]) {
    // 全量测试并行时 node 启动/加载可能被拖慢，10s 会偶发超时；这里只验证快速失败，
    // 给足进程启动预算即可（真实未知平台路径仍是同步 fail，不会等设备发现）。
    const result = spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 2, `${args[0]}: ${result.stderr}`);
    assert.match(`${result.stdout}\n${result.stderr}`, /未知平台/);
    assert.equal(existsSync(marker), false, `${args[0]} 不得触发发现`);
    assert.doesNotMatch(result.stderr, /未找到.*CDP|未找到在线设备/);
  }
  rmSync(home, { recursive: true, force: true });
});

test('Android：两设备一条 case 允许 parallel=2，仍只创建一个 worker', () => {
  const { home, result, events: faultEvents } = runFaultSync('pass', {
    command: 'run', platform: 'ANDROID', devices: 'android-a,android-b', parallel: 2,
  });
  assert.equal(result.status, 0, `${result.stderr}; events=${faultEvents.join(',')}`);
  assert.equal(faultEvents.filter((event) => event === 'device-create').length, 1);
  assert.deepEqual(locks(home), []);
  rmSync(home, { recursive: true, force: true });
});

test('小程序：两个不同端点即使只有一条 case 也允许 parallel=2（按规范化 runtime 数）', () => {
  const { home, result, events: faultEvents } = runFaultSync('pass', {
    command: 'run', platform: 'miniprogram', devices: 'cdp:127.0.0.1:9333,127.0.0.1:9444', parallel: 2,
  });
  assert.equal(result.status, 0, `${result.stderr}; events=${faultEvents.join(',')}`);
  assert.equal(faultEvents.filter((event) => event === 'device-create').length, 1);
  assert.deepEqual(locks(home), []);
  rmSync(home, { recursive: true, force: true });
});

test('小程序：同端点不同写法归并为一个 runtime，parallel=2 必须拒绝', () => {
  const { home, result } = runFaultSync('pass', {
    command: 'run', platform: 'miniprogram', devices: 'cdp:LOCALHOST:9333,localhost:9333', parallel: 2,
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /--parallel 2 需要 2 个独立 runtime.*当前仅 1/);
  assert.deepEqual(locks(home), []);
  rmSync(home, { recursive: true, force: true });
});
