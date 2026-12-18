// 平台包测试（Task 22）：平台选择缝与安卓知识表形状
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePlatform, listPlatforms } from '../src/platform/index.js';
import { androidPlatform } from '../src/platform/android.js';
import { miniprogramPlatform } from '../src/platform/miniprogram.js';
import { wmpfPlatform } from '../src/platform/wmpf.js';
import { assemblePrompt } from '../src/session/prompt.js';

test('resolvePlatform：缺省 android，未知平台报错', () => {
  assert.equal(resolvePlatform().name, 'android');
  assert.equal(resolvePlatform('android').name, 'android');
  assert.throws(() => resolvePlatform('ios'), /未知平台/);
});

test('androidPlatform：知识表完整', () => {
  assert.ok(androidPlatform.l2PromptFile.includes('system.android.md'));
  assert.ok(androidPlatform.factsProps.some((f) => f.prop === 'ro.build.version.release'));
  assert.ok(androidPlatform.grantablePermissions.includes('android.permission.CAMERA'));
  assert.ok(androidPlatform.systemDialogPackages.includes('com.android.permissioncontroller'));
  assert.ok(androidPlatform.lintPlatformFragments.includes('android:'));
});

test('androidPlatform：清弹窗判定正则收敛在平台包（tools/action.js 消费）', () => {
  const re = androidPlatform.systemDialogPackagePattern;
  assert.ok(re instanceof RegExp);
  assert.ok(re.test('com.android.permissioncontroller'));
  assert.ok(re.test('com.google.android.packageinstaller'));
  assert.ok(!re.test('com.daimajia.gold'), '普通 App 包不得命中');
});

test('listPlatforms：注册 android、web、miniprogram 与 wmpf', () => {
  assert.deepEqual(listPlatforms(), ['android', 'web', 'miniprogram', 'wmpf']);
});

test('miniprogramPlatform：平台知识与 L2 装配一致', () => {
  assert.equal(resolvePlatform('MINIPROGRAM'), miniprogramPlatform);
  assert.equal(miniprogramPlatform.systemDialogPackagePattern, null);
  assert.ok(miniprogramPlatform.lintPlatformFragments.includes('miniprogram:'));
  const assembled = assemblePrompt({ platform: miniprogramPlatform, facts: { screenSize: { w: 390, h: 844 }, netSupported: false } });
  assert.ok(assembled.contextLayers.some((layer) => layer.name === 'L2-miniprogram'));
  assert.match(assembled.systemPrompt, /390×844/);
  assert.match(assembled.systemPrompt, /pages\/home\/home/);
  assert.match(assembled.systemPrompt, /不支持 `net`/);
  assert.doesNotMatch(assembled.systemPrompt, /{{SCREEN_SIZE}}|{{NET_PROFILE_SECTION}}/);
});

test('wmpfPlatform：平台知识与 L2 装配一致', () => {
  assert.equal(resolvePlatform('WMPF'), wmpfPlatform);
  assert.equal(wmpfPlatform.systemDialogPackagePattern, null);
  assert.ok(wmpfPlatform.lintPlatformFragments.includes('wmpf:'));
  const assembled = assemblePrompt({ platform: wmpfPlatform, facts: { screenSize: { w: 408, h: 774 }, netSupported: false } });
  assert.ok(assembled.contextLayers.some((layer) => layer.name === 'L2-wmpf'));
  assert.match(assembled.systemPrompt, /408×774/);
  assert.match(assembled.systemPrompt, /不支持 `net`/);
  assert.doesNotMatch(assembled.systemPrompt, /{{SCREEN_SIZE}}|{{NET_PROFILE_SECTION}}/);
});

// —— 设备门面工厂缝（createDevice 平台分发）——
import { createDevice, listDevicePlatforms } from '../src/device/index.js';

test('createDevice：未知平台响亮报错（不静默回退 android）', async () => {
  await assert.rejects(() => createDevice({ platform: 'ios' }), /未知设备平台/);
  // web 已注册（spec 阶段 1 适配器落地）：不再是未知平台；cdp 留缝分支响亮报错且不启动浏览器，
  // 用它验证「web 分发到了 web 实现」而不泄漏 Chrome 进程。
  await assert.rejects(() => createDevice({ platform: 'web', mode: 'cdp' }), /暂未实现/);
});

test('createDevice：缺省 android（向后兼容既有调用）', async () => {
  // 不真连设备：android 实现对连接失败是容错的（warn 后继续），故断言返回的门面
  // 具备 android 专有方法（readSms/netSetProfile）——证明缺省分发到了 android 实现。
  const prev = process.env.ASK_BOOT_TIMEOUT_MS;
  process.env.ASK_BOOT_TIMEOUT_MS = '1';
  try {
    const device = await createDevice({ serial: '__no_such_device__' });
    assert.equal(typeof device.readSms, 'function', 'android 门面应有 readSms');
    assert.equal(typeof device.netSetProfile, 'function', 'android 门面应有 netSetProfile');
    assert.equal(device.serial, '__no_such_device__');
    await device.close?.();
  } finally {
    if (prev === undefined) delete process.env.ASK_BOOT_TIMEOUT_MS;
    else process.env.ASK_BOOT_TIMEOUT_MS = prev;
  }
});

test('listDevicePlatforms：与平台注册表同步（android/web/miniprogram/wmpf）', () => {
  assert.deepEqual(listDevicePlatforms(), ['android', 'web', 'miniprogram', 'wmpf']);
  assert.deepEqual(listDevicePlatforms(), listPlatforms());
});
