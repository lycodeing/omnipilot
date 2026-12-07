// 批次 G（Android 设备层边界）回归测试：D2 / D3 / D5 / D8 / D4(设备侧)
// 全部注入假 adb 执行器，不执行真实 adb、不碰真机。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Adb } from '../src/device/android/adb.js';
import { parseWmSize } from '../src/device/android/screen.js';
import { assertSafeActivity } from '../src/device/android/package-guard.js';
import { readSms } from '../src/device/android/sms.js';
import { createDeviceWithExecutor } from '../src/device/android/index.js';

const ok = (stdout) => ({ code: 0, stdout, stderr: '' });

// 按设备端命令片段路由的假执行器；log 记录全部命令（证明未执行真实 adb）
function makeExec(handlers) {
  const log = [];
  const exec = async (args) => {
    const cmd = args.slice(2).join(' ');
    const remote = cmd.replace(/^(shell|exec-out)\s+/, '');
    log.push(remote);
    const hit = handlers.find(([pred]) => pred(remote));
    return hit ? hit[1](remote) : ok('');
  };
  return { exec, log };
}

// ─── D2：waitForBoot 的 wm size 解析必须 Override 优先（与 parseWmSize 同口径） ───

test('D2 waitForBoot：有 Override size 时回传 Override 分辨率（不得取首个 Physical 匹配）', async () => {
  const wm = 'Physical size: 1080x2400\nOverride size: 720x1600\n';
  const adb = new Adb({
    serial: 'd2',
    exec: async (args) => {
      const j = args.join(' ');
      if (j.includes('getprop sys.boot_completed')) return ok('1\n');
      if (j.includes('wm size')) return ok(wm);
      return ok('');
    },
  });
  const r = await adb.waitForBoot({ timeoutMs: 2000, intervalMs: 50 });
  assert.equal(r.ready, true);
  assert.deepEqual(r.size, parseWmSize(wm), 'waitForBoot 回传尺寸必须与 parseWmSize（Override 优先）一致');
  assert.deepEqual(r.size, { w: 720, h: 1600 });
});

test('D2 waitForBoot：仅 Physical size 时行为不变', async () => {
  const adb = new Adb({
    serial: 'd2-physical',
    exec: async (args) => {
      const j = args.join(' ');
      if (j.includes('getprop sys.boot_completed')) return ok('1\n');
      if (j.includes('wm size')) return ok('Physical size: 1080x2400\n');
      return ok('');
    },
  });
  const r = await adb.waitForBoot({ timeoutMs: 2000, intervalMs: 50 });
  assert.equal(r.ready, true);
  assert.deepEqual(r.size, { w: 1080, h: 2400 });
});

test('D2 门面：waitReady 后会话级 screenSize 缓存 = Override 分辨率（seed 不再查 wm size）', async () => {
  const { exec, log } = makeExec([
    [(c) => c === 'get-state', () => ok('device\n')],
    [(c) => c.includes('getprop sys.boot_completed'), () => ok('1\n')],
    [(c) => c.includes('wm size'), () => ok('Physical size: 1080x2400\nOverride size: 720x1600\n')],
  ]);
  const device = await createDeviceWithExecutor({ serial: 'd2-facade', exec, waitReady: true });
  assert.deepEqual(await device.screenSize(), { w: 720, h: 1600 });
  assert.equal(log.filter((c) => c.includes('wm size')).length, 1, 'boot 已 seed 尺寸，screenSize 不应再打 wm size');
  await device.close();
});

// ─── D3：assertSafeActivity 允许相对类名（pkg/.Activity），仍拒绝注入字符 ───

test('D3 assertSafeActivity：.MainActivity 等合法相对类名放行', () => {
  assert.equal(assertSafeActivity('.MainActivity'), '.MainActivity');
  assert.equal(assertSafeActivity('.ui.MainActivity'), '.ui.MainActivity');
  assert.equal(assertSafeActivity('.Main$Inner'), '.Main$Inner');
  // 既有全限定形态不受影响
  assert.equal(assertSafeActivity('com.x.MainActivity'), 'com.x.MainActivity');
  assert.equal(assertSafeActivity('com.x$Inner'), 'com.x$Inner');
});

test('D3 assertSafeActivity：相对形态下的注入字符仍一律拒绝', () => {
  for (const bad of ['.Main; id', '.$(id)', '.Main|cat', '.Main && id', '.', '..', '.Main Activity', '.Main`id`', ".Main'id"]) {
    assert.throws(() => assertSafeActivity(bad), /Activity 名非法/, `应拒绝 "${bad}"`);
  }
});

test('D3 launch：显式 pkg/.MainActivity 走 am start（不再误判非法）', async () => {
  const { exec, log } = makeExec([
    [(c) => c === 'get-state', () => ok('device\n')],
    [(c) => c.startsWith('am start'), () => ok('Starting: Intent { flags=0x14000000 }\n')],
  ]);
  const device = await createDeviceWithExecutor({ serial: 'd3-explicit', exec });
  const res = await device.launch('com.example.app/.MainActivity');
  assert.equal(res.ok, true, `显式相对类名应启动成功，实际 error=${res.error}`);
  assert.ok(log.some((c) => c.startsWith('am start -n com.example.app/.MainActivity')), '应执行 am start 而非报错/monkey');
  await device.close();
});

test('D3 launch：resolve-activity --brief 短类名输出走 am start（不再退回 monkey）', async () => {
  const { exec, log } = makeExec([
    [(c) => c === 'get-state', () => ok('device\n')],
    [(c) => c.includes('resolve-activity'), () => ok('priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\ncom.example.app/.MainActivity\n')],
    [(c) => c.startsWith('am start'), () => ok('Starting: Intent { flags=0x14000000 }\n')],
    [(c) => c.startsWith('monkey'), () => ok('Events injected: 1\n')],
  ]);
  const device = await createDeviceWithExecutor({ serial: 'd3-resolve', exec });
  const res = await device.launch('com.example.app');
  assert.equal(res.ok, true);
  assert.ok(log.some((c) => c.startsWith('am start -n com.example.app/.MainActivity')), 'AOSP flattenToShortString 形态应被接受');
  assert.ok(!log.some((c) => c.startsWith('monkey')), '不应退回 monkey');
  await device.close();
});

// ─── D5：launch 失败判定只看真正的错误行/退出码，不扫描组件名 ───

test('D5 launch：包名含 error 的成功输出不得误判失败', async () => {
  const pkg = 'com.example.errorhandler';
  const component = `${pkg}/${pkg}.MainActivity`;
  const { exec } = makeExec([
    [(c) => c === 'get-state', () => ok('device\n')],
    [(c) => c.includes('resolve-activity'), () => ok(`priority=0\n${component}\n`)],
    [(c) => c.startsWith('am start'), () => ok(`Starting: Intent { cmp=${component} flags=0x14000000 }\n`)],
  ]);
  const device = await createDeviceWithExecutor({ serial: 'd5', exec });
  const res = await device.launch(pkg);
  assert.equal(res.ok, true, `成功 Starting 行含组件名 errorhandler 不应判失败，实际 error=${res.error}`);
  assert.equal(res.error, null);
  await device.close();
});

test('D5 launch：am start 真错误（Error type 3 / Exception）仍判失败', async () => {
  const cases = [
    'Starting: Intent { cmp=com.example.app/.MainActivity }\nError type 3\nError: Activity class {com.example.app/com.example.app.MainActivity} does not exist.\n',
    '\nException occurred while executing \'start\':\njava.lang.SecurityException: Permission Denial\n',
  ];
  for (const output of cases) {
    const { exec } = makeExec([
      [(c) => c === 'get-state', () => ok('device\n')],
      [(c) => c.startsWith('am start'), () => ok(output)],
    ]);
    const device = await createDeviceWithExecutor({ serial: 'd5-fail', exec });
    const res = await device.launch('com.example.app/.MainActivity');
    assert.equal(res.ok, false, `真错误输出应判失败: ${output}`);
    assert.ok(res.error, '失败必须带错误文案');
    await device.close();
  }
});

test('D5 launch：设备侧退出码非 0（stdout 空、错误在 stderr）判失败', async () => {
  const { exec } = makeExec([
    [(c) => c === 'get-state', () => ok('device\n')],
    [(c) => c.startsWith('am start'), () => ({ code: 1, stdout: '', stderr: '/system/bin/sh: am: not found' })],
  ]);
  const device = await createDeviceWithExecutor({ serial: 'd5-code', exec });
  const res = await device.launch('com.example.app/.MainActivity');
  assert.equal(res.ok, false, '退出码非 0 必须判失败（不看 stdout 是否有错误词）');
  assert.match(res.error, /not found/);
  await device.close();
});

test('D5 launch：monkey 兜底路径 ** No activities found 仍判失败', async () => {
  const { exec } = makeExec([
    [(c) => c === 'get-state', () => ok('device\n')],
    [(c) => c.includes('resolve-activity'), () => ok('No activity found\n')],
    [(c) => c.startsWith('monkey'), () => ok('** No activities found to run, monkey aborted.\n')],
  ]);
  const device = await createDeviceWithExecutor({ serial: 'd5-monkey', exec });
  const res = await device.launch('com.example.app');
  assert.equal(res.ok, false);
  await device.close();
});

test('D5 launch：monkey 兜底成功输出（含 errorhandler 包名回显）不误判失败', async () => {
  const pkg = 'com.example.errorhandler';
  const { exec, log } = makeExec([
    [(c) => c === 'get-state', () => ok('device\n')],
    [(c) => c.includes('resolve-activity'), () => ok('No activity found\n')],
    [(c) => c.startsWith('monkey'), () => ok(`:Sending Intent { cmp=${pkg}/${pkg}.MainActivity }\nEvents injected: 1\n`)],
  ]);
  const device = await createDeviceWithExecutor({ serial: 'd5-monkey-ok', exec });
  const res = await device.launch(pkg);
  assert.equal(res.ok, true, `monkey 成功回显含组件名不应判失败，实际 error=${res.error}`);
  assert.ok(log.some((c) => c.startsWith('monkey -p')), 'resolve 失败应走 monkey 兜底');
  await device.close();
});

test('D5 launch：Warning 行含组件名（Activity not started 提示）不误判失败', async () => {
  // am start 对已在栈顶的组件输出 "Warning: Activity not started, intent has been delivered…"
  // 该行不含失败词，但组件名含 error 时旧整段正则同样误伤——锁定按行判定后不受影响
  const pkg = 'com.example.errorhandler';
  const { exec } = makeExec([
    [(c) => c === 'get-state', () => ok('device\n')],
    [(c) => c.startsWith('am start'), () => ok(`Starting: Intent { cmp=${pkg}/${pkg}.MainActivity }\nWarning: Activity not started, intent has been delivered to currently running top-most instance.\n`)],
  ]);
  const device = await createDeviceWithExecutor({ serial: 'd5-warning', exec });
  const res = await device.launch(`${pkg}/.MainActivity`);
  assert.equal(res.ok, true, `Warning 提示不是失败，实际 error=${res.error}`);
  await device.close();
});

// ─── D8：scrollUntil 裸文本按 text= 处理（与工具描述「目标 selector 字符串」一致） ───

const SCROLL_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][720,1600]"><node index="0" text="热榜" resource-id="" class="android.widget.TextView" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[100,100][300,200]" /></node></hierarchy>`;

function makeScrollExec() {
  let swipes = 0;
  const { exec, log } = makeExec([
    [(c) => c === 'get-state', () => ok('device\n')],
    [(c) => c.includes('wm size'), () => ok('Physical size: 720x1600\n')],
    [(c) => c.includes('uiautomator dump'), () => ({ code: 0, stdout: Buffer.from(SCROLL_XML), stderr: '' })],
    [(c) => c.startsWith('input swipe'), () => { swipes++; return ok(''); }],
  ]);
  return { exec, log, swipes: () => swipes };
}

test('D8 scrollUntil：裸文本命中在屏节点 → found=true 且 0 滚动（与 text= 等价）', async () => {
  const { exec, swipes } = makeScrollExec();
  const device = await createDeviceWithExecutor({ serial: 'd8', exec });
  const bare = await device.scrollUntil('热榜', { max: 2 });
  assert.equal(bare.found, true, '树里有 text="热榜" 节点，裸文本必须命中');
  assert.equal(bare.scrolls, 0);
  assert.equal(swipes(), 0, '首检即命中，不应发生 swipe');
  const prefixed = await device.scrollUntil('text=热榜', { max: 2 });
  assert.equal(prefixed.found, true);
  await device.close();
});

test('D8 scrollUntil：带前缀 selector 语义不变；不存在的裸文本仍 found=false', async () => {
  const { exec } = makeScrollExec();
  const device = await createDeviceWithExecutor({ serial: 'd8-miss', exec });
  const miss = await device.scrollUntil('不存在的东西', { max: 1 });
  assert.equal(miss.found, false);
  const byId = await device.scrollUntil('resourceId=不存在', { max: 1 });
  assert.equal(byId.found, false);
  await device.close();
});

test('D8 scrollUntil：text*= 包含匹配与 re: 正则前缀语义不变（公开用例 c1/m1 形态）', async () => {
  const { exec, swipes } = makeScrollExec();
  const device = await createDeviceWithExecutor({ serial: 'd8-prefix', exec });
  const contains = await device.scrollUntil('text*=热', { max: 2 });
  assert.equal(contains.found, true, 'text*= 包含匹配必须命中 text="热榜"');
  const regex = await device.scrollUntil('re:^热榜$', { max: 2 });
  assert.equal(regex.found, true, 're: 正则必须命中');
  assert.equal(swipes(), 0, '首检即命中，不应发生 swipe');
  await device.close();
});

test('D8 scrollUntil：裸文本是精确匹配（部分文本不命中，与 text= 同口径）', async () => {
  const { exec } = makeScrollExec();
  const device = await createDeviceWithExecutor({ serial: 'd8-exact', exec });
  const partial = await device.scrollUntil('热', { max: 1 });
  assert.equal(partial.found, false, '裸文本按 text= 精确匹配，"热" ≠ "热榜" 不得命中');
  await device.close();
});

// ─── D4 设备侧：readSms 实现 sender 过滤（结果侧过滤，不拼 shell） ───

const SMS_OUT = 'Row: 0 address=10010, body=您的验证码 1111, date=1750000000001\nRow: 1 address=10086, body=您的验证码 2222, date=1750000000000\n';

function makeSmsAdb() {
  const commands = [];
  return {
    commands,
    shell: async (cmd) => {
      commands.push(cmd);
      return { stdout: SMS_OUT, stderr: '' };
    },
  };
}

test('D4 readSms：sender 过滤只返回匹配发送方的短信', async () => {
  const adb = makeSmsAdb();
  const r = await readSms(adb, { sender: '10086' });
  assert.equal(r.ok, true);
  assert.equal(r.messages.length, 1, 'sender=10086 应只返回 10086 那条');
  assert.equal(r.messages[0].address, '10086');
  assert.ok(adb.commands.every((c) => !c.includes('10086')), 'sender 是结果侧过滤，绝不拼进 shell 命令');
});

test('D4 readSms：sender 与 contains 组合过滤；sender 无匹配返回空', async () => {
  const adb = makeSmsAdb();
  const both = await readSms(adb, { sender: '10086', contains: '2222' });
  assert.equal(both.messages.length, 1);
  const conflict = await readSms(adb, { sender: '10086', contains: '1111' });
  assert.equal(conflict.messages.length, 0, 'sender 命中但正文不含 contains → 空');
  const none = await readSms(adb, { sender: '10000' });
  assert.equal(none.ok, true);
  assert.equal(none.messages.length, 0);
});

test('D4 readSms：不传 sender 行为不变（contains/limit 照旧）', async () => {
  const adb = makeSmsAdb();
  const all = await readSms(adb, {});
  assert.equal(all.messages.length, 2);
  const byContains = await readSms(adb, { contains: '2222' });
  assert.equal(byContains.messages.length, 1);
  assert.equal(byContains.messages[0].address, '10086');
  const limited = await readSms(adb, { limit: 1 });
  assert.equal(limited.messages.length, 1);
});

test('D4 readSms：sender 过滤发生在 limit 截断之前（先滤后截）', async () => {
  const adb = makeSmsAdb();
  // 10010 在前（date DESC），若先截断再过滤会漏掉 10086
  const r = await readSms(adb, { sender: '10086', limit: 1 });
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].address, '10086');
});

// ─── D9（Android 侧）：distancePct 语义 = 整屏百分比，门面 swipe 位移与 web wheel 同口径 ───
// 几何归一在共享层 point.js（H 批文件，本批不改）；此处锁定 Android 门面消费链路：
// scroll/scrollUntil 的 distancePct 经 performScrollSwipe → scrollDistancePoints 后，
// input swipe 的实际位移必须 = round(屏尺寸*pct/100)，不得再按安全区 0.76h 缩水。

function makeSwipeExec() {
  const swipes = [];
  const { exec, log } = makeExec([
    [(c) => c === 'get-state', () => ok('device\n')],
    [(c) => c.includes('wm size'), () => ok('Physical size: 1080x2400\n')],
    [(c) => c.includes('uiautomator dump'), () => ({ code: 0, stdout: Buffer.from(SCROLL_XML), stderr: '' })],
    [(c) => c.startsWith('input swipe'), (c) => { swipes.push(c); return ok(''); }],
  ]);
  return { exec, log, swipes };
}

test('D9 scroll：distancePct=100 的 input swipe 位移=整屏高（不再缩水到 76%）', async () => {
  const { exec, swipes } = makeSwipeExec();
  const device = await createDeviceWithExecutor({ serial: 'd9-scroll', exec });
  await device.scroll('down', { max: 1, distancePct: 100 });
  assert.equal(swipes.length, 1, 'max=1 应恰好一次 swipe');
  const m = /^input swipe (\d+) (\d+) (\d+) (\d+) \d+$/.exec(swipes[0]);
  assert.ok(m, `swipe 命令形态异常: ${swipes[0]}`);
  const displacement = Math.abs(Number(m[4]) - Number(m[2]));
  assert.equal(displacement, 2400, `distancePct=100 位移应为整屏高 2400px，实际 ${displacement}px`);
  await device.close();
});

test('D9 scroll：distancePct=50 位移=半屏高，起止点避开通知栏安全区', async () => {
  const { exec, swipes } = makeSwipeExec();
  const device = await createDeviceWithExecutor({ serial: 'd9-half', exec });
  await device.scroll('down', { max: 1, distancePct: 50 });
  const m = /^input swipe (\d+) (\d+) (\d+) (\d+) \d+$/.exec(swipes[0]);
  assert.ok(m, `swipe 命令形态异常: ${swipes[0]}`);
  const [, , y1, , y2] = m.map(Number);
  assert.equal(Math.abs(y2 - y1), 1200, '50% 位移应为 1200px');
  // 50% ≤ 76% 安全区跨度：起止点必须落在 [0.12h, 0.88h] 内（不触发下拉通知栏）
  assert.ok(y1 >= Math.round(2400 * 0.12) && y2 <= Math.round(2400 * 0.88), `起止点应在安全区内: ${swipes[0]}`);
  await device.close();
});

test('D9 scrollUntil：默认单步 30% 位移=round(h*30/100)，与 web wheel 增量同值', async () => {
  const { exec, swipes } = makeSwipeExec();
  const device = await createDeviceWithExecutor({ serial: 'd9-until', exec });
  // 目标不存在 → 每轮小步滚动；静态树 hash 不变 → 首轮后即停（changed=false）
  const r = await device.scrollUntil('text=不存在的目标', { max: 3 });
  assert.equal(r.found, false);
  assert.ok(swipes.length >= 1, '未命中应发生小步滚动');
  const m = /^input swipe (\d+) (\d+) (\d+) (\d+) \d+$/.exec(swipes[0]);
  assert.ok(m, `swipe 命令形态异常: ${swipes[0]}`);
  const displacement = Math.abs(Number(m[4]) - Number(m[2]));
  assert.equal(displacement, Math.round((2400 * 30) / 100), `scrollUntil 默认 30% 位移应为 ${Math.round((2400 * 30) / 100)}px`);
  await device.close();
});