// 阶段 4 CLI 平台接线与 4A runtime 调度：全部注入离线替身，不启动 IDE、不连 CDP/模型/设备。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noSerialMessage, resolveSerials } from '../src/cli/device-discovery.js';
import { describeRuntime, distributeCasesToRuntimes, runDeviceGroup } from '../src/cli/runtime.js';
import { acquireLock, lockPath } from '../src/cli/lock.js';
import { cleanupDirAsync } from './helpers/cleanup.js';

const cliSource = () => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ask.js'), 'utf8');

function successfulResponse() {
  return { ok: true, json: async () => [] };
}

test('resolveSerials：显式 flags.devices/device 在小程序平台保持最高优先级', async () => {
  const devices = await resolveSerials({ devices: 'cdp:LOCALHOST:9333, 127.0.0.1:9555' }, {
    platform: 'miniprogram', env: { ASK_MP_DEVICE: 'cdp:ignored:9444' },
    firstOnlineSerial: () => { throw new Error('小程序不得走 adb'); },
  });
  assert.deepEqual(devices, ['cdp:LOCALHOST:9333', '127.0.0.1:9555']);
  assert.deepEqual(await resolveSerials({ device: 'localhost:9444' }, { platform: 'miniprogram', env: {} }), ['localhost:9444']);
});

test('resolveSerials：ASK_MP_DEVICE 优先于 CDP 探测，不调用 Android 注入', async () => {
  const serials = await resolveSerials({}, {
    platform: { name: 'miniprogram' }, env: { ASK_MP_DEVICE: 'cdp:localhost:9333' },
    firstOnlineSerial: () => { throw new Error('不得调用 adb'); },
    fetchImpl: () => { throw new Error('显式设备不应探测'); },
  });
  assert.deepEqual(serials, ['cdp:localhost:9333']);
  assert.match(noSerialMessage('miniprogram'), /ASK_MP_HOST\/ASK_MP_PORT/);
});

test('resolveSerials：小程序缺省按 ASK_MP_HOST/PORT 探测并返回规范 serial', async () => {
  const requests = [];
  const serials = await resolveSerials({}, {
    platform: 'miniprogram', env: { ASK_MP_HOST: ' localhost ', ASK_MP_PORT: '9444' },
    fetchImpl: async (url) => { requests.push(url); return successfulResponse(); },
  });
  assert.deepEqual(requests, ['http://localhost:9444/json/list']);
  assert.deepEqual(serials, ['cdp:localhost:9444']);
});

test('resolveSerials：CDP 端口非法与端点不可达响亮失败', async () => {
  await assert.rejects(() => resolveSerials({}, { platform: 'miniprogram', env: { ASK_MP_PORT: '0' } }), /ASK_MP_PORT/);
  await assert.rejects(() => resolveSerials({}, { platform: 'miniprogram', env: { ASK_MP_PORT: '70000' } }), /ASK_MP_PORT/);
  await assert.rejects(() => resolveSerials({}, {
    platform: 'miniprogram', env: {}, fetchImpl: async () => { throw new Error('离线拒绝'); },
  }), /未找到微信小程序 CDP 端点.*CDP_HTTP_REQUEST_FAILED/);
});

test('发现诊断：ASK_MP_HOST/PORT 与嵌套错误 URL 的敏感值统一脱敏', async () => {
  const secret = 'host-secret-token';
  await assert.rejects(() => resolveSerials({}, {
    platform: 'miniprogram', env: { ASK_MP_HOST: `bad/${secret}`, ASK_MP_PORT: '9333' },
  }), (error) => {
    assert.match(error.message, /ASK_MP_HOST/);
    assert.equal(error.message.includes(secret), false);
    assert.equal(error.message.includes('9333'), true);
    return true;
  });
  for (const port of [`${secret}`, '0', '70000']) {
    await assert.rejects(() => resolveSerials({}, {
      platform: 'miniprogram', env: { ASK_MP_HOST: 'localhost', ASK_MP_PORT: port },
    }), (error) => {
      assert.match(error.message, /ASK_MP_PORT/);
      assert.equal(error.message.includes(secret), false);
      return true;
    });
  }
  await assert.rejects(() => resolveSerials({}, {
    platform: 'miniprogram', env: { ASK_MP_HOST: 'localhost', ASK_MP_PORT: '9333' },
    fetchImpl: async () => { throw new Error(`连接 http://${secret}:9333/json/list?token=${secret} 失败`); },
  }), (error) => {
    assert.equal(error.message.includes(secret), false);
    assert.equal(error.message.includes('ASK_MP_HOST'), true);
    assert.equal(error.message.includes('ASK_MP_PORT'), true);
    assert.equal(error.message.includes('9333'), true);
    return true;
  });
});

test('发现诊断：任意底层 message/stack/cause 中的秘密均不得穿透对外 Error', async () => {
  const arbitrarySecret = 'diagnostic-secret-not-present-in-env';
  const querySecret = 'query-token-secret';
  await assert.rejects(() => resolveSerials({}, {
    platform: 'miniprogram', env: { ASK_MP_HOST: 'localhost', ASK_MP_PORT: '9333' },
    fetchImpl: async () => {
      const error = new Error(`底层 ${arbitrarySecret}，URL http://internal.invalid/json/list?token=${querySecret}`);
      error.stack += `\n敏感堆栈 ${arbitrarySecret}`;
      throw error;
    },
  }), (error) => {
    const serialized = JSON.stringify({
      message: error.message, stack: error.stack,
      causeMessage: error.cause?.message, causeStack: error.cause?.stack,
      causeString: String(error.cause),
    });
    assert.equal(serialized.includes(arbitrarySecret), false, serialized);
    assert.equal(serialized.includes(querySecret), false, serialized);
    assert.match(error.message, /ASK_MP_HOST\/ASK_MP_PORT/);
    assert.match(error.message, /9333/);
    assert.equal(error.cause, undefined, '不得保留未经脱敏的底层 cause');
    return true;
  });
});

test('resolveSerials：doctor 裸 --device 不代表 serial=true，仍走平台自动发现', async () => {
  assert.deepEqual(await resolveSerials({ device: true }, {
    platform: 'miniprogram', env: { ASK_MP_DEVICE: 'cdp:localhost:9333' },
  }), ['cdp:localhost:9333']);
  assert.deepEqual(await resolveSerials({ device: true }, {
    platform: 'android', env: {}, firstOnlineSerial: async () => 'android-auto',
  }), ['android-auto']);
});

test('resolveSerials：Android 沿用 ASK_DEVICE 与 firstOnlineSerial 注入', async () => {
  assert.deepEqual(await resolveSerials({}, { platform: 'android', env: { ASK_DEVICE: 'serial-env' } }), ['serial-env']);
  assert.deepEqual(await resolveSerials({}, { platform: 'android', env: {}, firstOnlineSerial: async () => 'serial-adb' }), ['serial-adb']);
  assert.match(noSerialMessage('android'), /adb devices/);
});

test('runtime：cdp:host:port 与 host:port、大小写及前导零端口归一到同一 runtimeKey', () => {
  const a = describeRuntime('miniprogram', 'cdp:LOCALHOST:09333');
  const b = describeRuntime('miniprogram', ' localhost:9333 ');
  assert.deepEqual(a, {
    platform: 'miniprogram', host: 'localhost', port: 9333,
    serial: 'cdp:localhost:9333', runtimeKey: 'miniprogram:cdp:localhost:9333',
  });
  assert.equal(a.runtimeKey, b.runtimeKey);
  assert.equal(a.serial, b.serial);
});

test('runtime：projectPath 提供、省略或不同路径都不得改变同端点锁键与分组', () => {
  const omitted = describeRuntime('miniprogram', '127.0.0.1:9333');
  const projectA = describeRuntime('miniprogram', '127.0.0.1:9333', { projectPath: '/tmp/project-a' });
  const projectB = describeRuntime('miniprogram', 'cdp:127.0.0.1:9333', { projectPath: '/tmp/project-b' });
  assert.equal(projectA.runtimeKey, omitted.runtimeKey);
  assert.equal(projectB.runtimeKey, omitted.runtimeKey);
  assert.equal(Object.hasOwn(projectA, 'projectPath'), false, 'runtime 描述不得携带项目路径或其摘要');
  const groups = distributeCasesToRuntimes([
    { name: 'a', platform: 'miniprogram', projectPath: '/tmp/project-a' },
    { name: 'b', platform: 'miniprogram', projectPath: '/tmp/project-b' },
    { name: 'c', platform: 'miniprogram' },
  ], ['127.0.0.1:9333', 'cdp:127.0.0.1:9333']);
  assert.equal(groups.length, 1, 'projectPath 不得成为互斥旁路');
  assert.deepEqual(groups[0].cases.map((item) => item.name), ['a', 'b', 'c']);
});

test('runtime：端口非法拒绝，项目路径不回显', () => {
  for (const serial of ['localhost:0', 'localhost:65536', 'localhost:abc', 'http://localhost:9333', 'localhost']) {
    assert.throws(() => describeRuntime('miniprogram', serial), /host:port|端口/);
  }
  const secret = 'token-secret-value';
  const safe = describeRuntime('miniprogram', 'localhost:9333', { projectPath: `/tmp/${secret}` });
  assert.equal(JSON.stringify(safe).includes(secret), false);
});

test('runtime：无效 serial 错误不反射 token 等敏感配置', () => {
  assert.throws(() => describeRuntime('miniprogram', 'localhost:9333?token=token-secret-value'), (error) => {
    assert.match(error.message, /host:port/);
    assert.equal(error.message.includes('token-secret-value'), false);
    return true;
  });
});

test('runtime：Android 保留 serial 锁身份', () => {
  assert.deepEqual(describeRuntime('android', 'emulator-5554'), {
    platform: 'android', serial: 'emulator-5554', runtimeKey: 'emulator-5554',
  });
});

test('分组：同 runtime 的多个 case 与 serial 别名只创建一个 worker', async () => {
  const groups = distributeCasesToRuntimes([
    { name: 'case-1', platform: 'miniprogram' },
    { name: 'case-2', platform: 'miniprogram' },
    { name: 'case-3', platform: 'miniprogram' },
  ], ['cdp:LOCALHOST:9333', 'localhost:9333']);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].serial, 'cdp:localhost:9333');
  assert.equal(groups[0].runtimeKey, 'miniprogram:cdp:localhost:9333');
  assert.deepEqual(groups[0].cases.map((item) => item.name), ['case-1', 'case-2', 'case-3']);
});

test('分组：只有独立 runtime 才分别分组，Android 保留 round-robin', async () => {
  const cases = [{ name: '1' }, { name: '2' }, { name: '3' }];
  const mpGroups = distributeCasesToRuntimes(cases.map((item) => ({ ...item, platform: 'miniprogram' })), ['127.0.0.1:9333', '127.0.0.1:9444']);
  assert.equal(mpGroups.length, 2);
  assert.deepEqual(mpGroups.map((group) => group.cases.map((item) => item.name)), [['1', '3'], ['2']]);
  const androidGroups = distributeCasesToRuntimes(cases, ['a', 'b']);
  assert.equal(androidGroups.length, 2);
  assert.deepEqual(androidGroups.map((group) => group.cases.map((item) => item.name)), [['1', '3'], ['2']]);
  assert.equal(androidGroups[0].runtimeKey, 'a');
});

test('runDeviceGroup：组内严格串行，锁与释放使用 runtimeKey，runOne 使用规范 serial', async () => {
  const order = [];
  const calls = [];
  let active = 0;
  const group = {
    serial: 'cdp:localhost:9333', runtimeKey: 'miniprogram:cdp:localhost:9333', aborted: false,
    cases: [{ name: 'case-1' }, { name: 'case-2' }],
  };
  const results = await runDeviceGroup(group, {}, null, {
    lockRoot: '/offline-lock-root',
    acquireLock: (root, key) => { calls.push(['acquire', root, key]); return { ok: true }; },
    releaseLock: (root, key) => { calls.push(['release', root, key]); },
    runOne: async (caseObj, { serial }) => {
      calls.push(['run', caseObj.name, serial]);
      assert.equal(++active, 1);
      order.push(`start:${caseObj.name}`);
      await new Promise((resolve) => setTimeout(resolve, 2));
      order.push(`end:${caseObj.name}`);
      active--;
      return 0;
    },
  });
  assert.deepEqual(order, ['start:case-1', 'end:case-1', 'start:case-2', 'end:case-2']);
  assert.deepEqual(calls, [
    ['acquire', '/offline-lock-root', 'miniprogram:cdp:localhost:9333'],
    ['run', 'case-1', 'cdp:localhost:9333'],
    ['release', '/offline-lock-root', 'miniprogram:cdp:localhost:9333'],
    ['acquire', '/offline-lock-root', 'miniprogram:cdp:localhost:9333'],
    ['run', 'case-2', 'cdp:localhost:9333'],
    ['release', '/offline-lock-root', 'miniprogram:cdp:localhost:9333'],
  ]);
  assert.deepEqual(results.map((result) => result.exitCode), [0, 0]);
});

test('runDeviceGroup：锁冲突的 case 不触达 runOne，本 runtime 后续 case 跳过', async () => {
  const runs = [];
  const group = { serial: 'cdp:localhost:9333', runtimeKey: 'miniprogram:cdp:localhost:9333', aborted: false, cases: [{ name: 'blocked' }, { name: 'after' }] };
  const results = await runDeviceGroup(group, {}, null, {
    lockRoot: '/offline-lock-root',
    acquireLock: () => ({ ok: false, reason: 'runtime 已独占' }),
    releaseLock: () => { throw new Error('未获取的锁不得释放'); },
    runOne: async (caseObj) => { runs.push(caseObj.name); return 0; },
  });
  assert.deepEqual(runs, []);
  assert.deepEqual(results[0], { case: 'blocked', exitCode: 2, error: 'runtime 已独占', kind: 'environment', code: 'RUNTIME_LOCK_CONFLICT' });
  assert.equal(results[1].skipped, true);
});

test('runDeviceGroup：runOne 异常转为组内 error 结果并释放锁', async () => {
  const releases = [];
  const group = { serial: 'cdp:localhost:9333', runtimeKey: 'miniprogram:cdp:localhost:9333', aborted: false, cases: [{ name: 'boom' }] };
  const results = await runDeviceGroup(group, {}, null, {
    lockRoot: '/offline-lock-root',
    acquireLock: () => ({ ok: true }),
    releaseLock: (root, key) => releases.push([root, key]),
    runOne: async () => { throw new Error('注入异常'); },
    onRunError: () => {},
  });
  assert.deepEqual(results, [{ case: 'boom', exitCode: 2, error: '注入异常' }]);
  assert.deepEqual(releases, [['/offline-lock-root', 'miniprogram:cdp:localhost:9333']]);
});

test('runDeviceGroup：lockRoot 与执行依赖不可伪可选，fail-fast 且不触达锁或 runOne', async () => {
  const group = { serial: 'cdp:localhost:9333', runtimeKey: 'miniprogram:cdp:localhost:9333', aborted: false, cases: [{ name: 'case' }] };
  let calls = 0;
  const dependencies = {
    acquireLock: () => { calls++; return { ok: true }; },
    releaseLock: () => { calls++; },
    runOne: async () => { calls++; return 0; },
  };
  for (const options of [undefined, {}, { ...dependencies, lockRoot: '' }, { lockRoot: '/offline', acquireLock: dependencies.acquireLock, releaseLock: dependencies.releaseLock }]) {
    await assert.rejects(() => runDeviceGroup(group, {}, null, options), /lockRoot|runOne/);
  }
  assert.equal(calls, 0);
});

test('真实锁：同端点别名使用同一 runtimeKey，runOne 不触达且锁文件不残留', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'omnipilot-runtime-'));
  t.after(() => cleanupDirAsync(root));
  const held = acquireLock(root, 'miniprogram:cdp:localhost:9333');
  assert.equal(held.ok, true);
  const group = { serial: 'cdp:localhost:9333', runtimeKey: 'miniprogram:cdp:localhost:9333', aborted: false, cases: [{ name: 'blocked' }] };
  let runCalls = 0;
  const results = await runDeviceGroup(group, {}, null, {
    lockRoot: root,
    runOne: async () => { runCalls++; return 0; },
  });
  assert.equal(runCalls, 0);
  assert.equal(results[0].exitCode, 2);
  assert.equal(existsSync(lockPath(root, 'miniprogram:cdp:localhost:9333')), true);
});

test('真实锁：Android runtimeKey 与旧 serial 锁文件归一，避免升级期间绕过互斥', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'omnipilot-runtime-android-'));
  t.after(() => cleanupDirAsync(root));
  const group = { serial: 'android-serial', runtimeKey: describeRuntime('android', 'android-serial').runtimeKey, aborted: false, cases: [{ name: 'blocked' }] };
  const held = acquireLock(root, 'android-serial');
  assert.equal(held.ok, true);
  let runCalls = 0;
  const results = await runDeviceGroup(group, {}, null, {
    lockRoot: root,
    runOne: async () => { runCalls++; return 0; },
  });
  assert.equal(runCalls, 0);
  assert.equal(results[0].exitCode, 2);
});

test('生产接线：bin/ask.js 移除 Android-only resolveSerials，并接入 runtimeKey 与平台守卫', () => {
  const source = cliSource();
  assert.equal(source.includes('async function resolveSerials(flags)'), false, 'bin/ask.js 不得保留重复设备发现实现');
  assert.match(source, /from '\.\.\/src\/cli\/device-discovery\.js'/);
  assert.match(source, /firstOnlineSerial/);
  assert.match(source, /noSerialMessage/);
  assert.match(source, /runDeviceGroup\(group, flags, sharedBridge/);
  assert.match(source, /runGroupsWithLimit\(activeGroups, parallelCount, flags, sharedBridge, \{/);
  assert.match(source, /ctx\.platform\.name === 'android'/);
  assert.match(source, /checkDevice：|async function checkDevice/);
});

test('doctor 设备检查按最终平台发现 serial，而非 Android-only 自动设备', () => {
  const source = cliSource();
  const start = source.indexOf('async function checkDevice(flags)');
  const end = source.indexOf('\n}', start);
  const body = source.slice(start, end);
  assert.match(body, /resolveSerials\(flags/);
  assert.match(body, /const platformName = await normalizeCommandPlatform\(flags\.platform\)/);
  assert.match(body, /createDevice\(\{ platform: platformName, serial \}\)/);
});

test('小程序环境变量说明进入 .env.example', () => {
  const example = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.env.example'), 'utf8');
  for (const name of ['ASK_MP_HOST', 'ASK_MP_PORT', 'ASK_MP_DEVICE']) assert.match(example, new RegExp(name));
  assert.match(example, /9333/);
});
