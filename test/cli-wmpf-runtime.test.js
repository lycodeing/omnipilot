// WMPF CLI 设备发现与 runtime 归一测试：不连接真实 WMPFDebugger，不依赖 adb。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { noSerialMessage, resolveSerials } from '../src/cli/device-discovery.js';
import { describeRuntime, distributeCasesToRuntimes } from '../src/cli/runtime.js';

test('resolveSerials：WMPF 缺省返回默认端点，不调用 adb 发现', async () => {
  const serials = await resolveSerials({}, {
    platform: 'wmpf',
    env: {},
    firstOnlineSerial: () => { throw new Error('WMPF 不得走 adb'); },
  });
  assert.deepEqual(serials, ['127.0.0.1:62000']);
});

test('resolveSerials：WMPF 显式 --device / ASK_WMPF_DEVICE 优先于默认端点', async () => {
  assert.deepEqual(
    await resolveSerials({ device: '10.0.0.2:7000' }, { platform: 'wmpf', env: { ASK_WMPF_DEVICE: 'ignored:1' } }),
    ['10.0.0.2:7000'],
  );
  assert.deepEqual(
    await resolveSerials({}, {
      platform: { name: 'wmpf' },
      env: { ASK_WMPF_DEVICE: 'cdp:10.0.0.2:7000' },
      firstOnlineSerial: () => { throw new Error('不得调用 adb'); },
    }),
    ['cdp:10.0.0.2:7000'],
  );
  assert.match(noSerialMessage('wmpf'), /ASK_WMPF_DEVICE/);
});

test('runtime：WMPF serial 各种写法归一到同一 runtimeKey', () => {
  const a = describeRuntime('wmpf', 'cdp:LOCALHOST:062000');
  const b = describeRuntime('wmpf', 'wmpf:localhost:62000');
  const c = describeRuntime('wmpf', ' localhost:62000 ');
  assert.deepEqual(a, {
    platform: 'wmpf', host: 'localhost', port: 62000,
    serial: 'localhost:62000', runtimeKey: 'wmpf:localhost:62000',
  });
  assert.equal(a.runtimeKey, b.runtimeKey);
  assert.equal(a.runtimeKey, c.runtimeKey);
  assert.equal(a.serial, b.serial);
});

test('runtime：WMPF 同端点不同写法合并为一组，非法 serial 不回显敏感内容', () => {
  const groups = distributeCasesToRuntimes([
    { name: 'a', platform: 'wmpf' },
    { name: 'b', platform: 'wmpf' },
  ], ['cdp:127.0.0.1:62000', '127.0.0.1:62000']);
  assert.equal(groups.length, 1, '同端点别名不得拆成两个 runtime');
  assert.equal(groups[0].runtimeKey, 'wmpf:127.0.0.1:62000');
  assert.equal(groups[0].serial, '127.0.0.1:62000');
  assert.deepEqual(groups[0].cases.map((item) => item.name), ['a', 'b']);

  for (const serial of ['localhost:0', 'localhost:65536', 'localhost:abc', 'http://localhost:62000', 'localhost']) {
    assert.throws(() => describeRuntime('wmpf', serial), /host:port|端口/);
  }
  const secret = 'token-secret-value';
  assert.throws(() => describeRuntime('wmpf', `localhost:62000?token=${secret}`), (error) => {
    assert.match(error.message, /host:port/);
    assert.equal(error.message.includes(secret), false);
    return true;
  });
});
