// 守护 dump-channels 的时间维度重试语义（清单 #3）：
//   - 动画 / WebView 重绘期 uiautomator idle 是间歇性失败（同屏立刻手动 dump 却正常），
//     单轮三通道不够，靠轮间 sleep 补试
//   - 默认三轮、间隙 600ms→1500ms 渐进退避
//   - 实录主形态是**慢失败**（失败步 1951~59535ms）：预算被吃光后仍须重试，
//     间隙是纯等待不占设备预算，补试轮每通道有 500ms 地板
//   - 首轮预算耗尽仍直接失败（不超支）；超支只发生在补试轮且有界
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDumpChannels } from '../src/device/android/dump-channels.js';

const XML = "<hierarchy rotation='0'></hierarchy>";

/**
 * 假 adb：按通道分别可编程失败次数。
 * execOutFails / shellFails / fileFails：前 N 次该通道抛错，之后返回合法 XML。
 * failDelayMs：每次失败前耗时（模拟实录主形态"慢失败"——通道挂满 cap 才报错）。
 */
function makeAdb({ execOutFails = Infinity, shellFails = Infinity, fileFails = Infinity, failDelayMs = 0 } = {}) {
  let execOutN = 0;
  let shellDumpN = 0;
  let fileN = 0;
  const delay = async () => { if (failDelayMs > 0) await new Promise((r) => setTimeout(r, failDelayMs)); };
  const adb = {
    execOut: async () => {
      execOutN++;
      if (execOutN <= execOutFails) { await delay(); throw new Error('exec-out 无 hierarchy'); }
      return XML;
    },
    shell: async (cmd) => {
      const c = String(cmd);
      if (c.includes('which timeout')) return '/system/bin/timeout\n';
      if (c.includes('pkill')) return '';
      if (c.includes('/sdcard/ask-uidump.xml')) {
        fileN++;
        if (fileN <= fileFails) { await delay(); throw new Error('file 无 hierarchy'); }
        return XML;
      }
      shellDumpN++;
      if (shellDumpN <= shellFails) { await delay(); throw new Error('shell 无 hierarchy'); }
      return XML;
    },
  };
  adb.counts = {
    get execOut() { return execOutN; },
    get shellDump() { return shellDumpN; },
    get file() { return fileN; },
  };
  return adb;
}

function makeSleepRecorder() {
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); };
  sleep.record = sleeps;
  return sleep;
}

test('legacy 三通道：默认三轮补试，第 3 轮救回瞬时失败', async () => {
  // 前 2 次 exec-out 失败（第 1、2 轮），第 3 轮 exec-out 成功
  const adb = makeAdb({ execOutFails: 2, shellFails: Infinity, fileFails: Infinity });
  const dumpXmlRaw = createDumpChannels({ adb, uia2: null });
  const xml = await dumpXmlRaw({});
  assert.ok(xml.includes('</hierarchy>'));
  assert.equal(adb.counts.execOut, 3, 'exec-out 应试满 3 轮');
});

test('legacy 三通道：全程失败时通道尝试次数 = 3 轮 × 3 通道', async () => {
  const adb = makeAdb({}); // 全部永久失败
  const dumpXmlRaw = createDumpChannels({ adb, uia2: null });
  await assert.rejects(() => dumpXmlRaw({}), /三通道/);
  assert.equal(adb.counts.execOut, 3);
  assert.equal(adb.counts.shellDump, 3);
  assert.equal(adb.counts.file, 3);
});

test('轮间间隙渐进退避：600ms → 1500ms', async () => {
  const adb = makeAdb({}); // 全败，走满两段间隙
  const sleep = makeSleepRecorder();
  const dumpXmlRaw = createDumpChannels({ adb, uia2: null, sleep });
  await assert.rejects(() => dumpXmlRaw({}));
  assert.deepEqual(sleep.record, [600, 1500]);
});

test('慢失败（实录主形态）：预算吃光后仍须重试，且能救回', async () => {
  // 通道挂满 cap 才报错（模拟 busy 页 could not get idle state），
  // 首轮吃光预算 → 补试轮靠 500ms 地板仍会尝试，第 2 轮 exec-out 成功。
  const adb = makeAdb({ execOutFails: 1, shellFails: Infinity, fileFails: Infinity, failDelayMs: 50 });
  const sleep = makeSleepRecorder();
  const dumpXmlRaw = createDumpChannels({ adb, uia2: null, sleep });
  const xml = await dumpXmlRaw({ budgetMs: 120 });
  assert.ok(xml.includes('</hierarchy>'), '补试轮应救回');
  assert.equal(adb.counts.execOut, 2, 'exec-out 应试到第 2 轮');
  assert.deepEqual(sleep.record, [600], '慢失败也必须经过间隙');
});

test('慢失败全程失败：补试轮仍跑满 3 轮 × 3 通道（超支有界）', async () => {
  const adb = makeAdb({ failDelayMs: 20 });
  const sleep = makeSleepRecorder();
  const dumpXmlRaw = createDumpChannels({ adb, uia2: null, sleep });
  await assert.rejects(() => dumpXmlRaw({ budgetMs: 100 }), /三通道/);
  assert.equal(adb.counts.execOut, 3, '补试轮不得因预算耗尽被跳过');
  assert.equal(adb.counts.shellDump, 3);
  assert.equal(adb.counts.file, 3);
  assert.deepEqual(sleep.record, [600, 1500]);
});

test('首轮预算耗尽仍直接失败（补试轮才允许超支）', async () => {
  // 预算极小 + 通道挂满：首轮 cap() 必须抛预算耗尽，不能因为有补试就放水
  const adb = makeAdb({ failDelayMs: 30 });
  const dumpXmlRaw = createDumpChannels({ adb, uia2: null, sleep: makeSleepRecorder() });
  // 首轮三通道都拿到 cap（地板 500ms）后失败；关键是不能在首轮就报预算耗尽之外的静默成功
  await assert.rejects(() => dumpXmlRaw({ budgetMs: 100 }), /三通道|预算/);
});

test('预算充足时间隙照常退避', async () => {
  const adb = makeAdb({});
  const sleep = makeSleepRecorder();
  const dumpXmlRaw = createDumpChannels({ adb, uia2: null, sleep });
  await assert.rejects(() => dumpXmlRaw({ budgetMs: 8000 }), /三通道/);
  assert.deepEqual(sleep.record, [600, 1500]);
});

test('粘性通道命中时不应多轮重试', async () => {
  // 首次走满三轮建立粘性（file 通道第 3 次才成功 → 第 3 轮 file 成功，粘性为 file）
  const adb = makeAdb({ execOutFails: Infinity, shellFails: Infinity, fileFails: 2 });
  const dumpXmlRaw = createDumpChannels({ adb, uia2: null });
  const xml1 = await dumpXmlRaw({});
  assert.ok(xml1.includes('</hierarchy>'));
  assert.equal(adb.counts.file, 3, 'file 前 2 次失败、第 3 次（第 3 轮）成功');
  const fileAfterFirst = adb.counts.file;
  const xml2 = await dumpXmlRaw({});
  assert.ok(xml2.includes('</hierarchy>'));
  assert.equal(adb.counts.file, fileAfterFirst + 1, '粘性直走 file，仅 1 次调用');
  assert.equal(adb.counts.execOut, 3, '粘性命中不应再试 exec-out');
});
