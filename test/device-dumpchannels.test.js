// 守护 dump-channels 的时间维度重试语义（清单 #3）：
//   - 动画 / WebView 重绘期 uiautomator idle 是间歇性失败（同屏立刻手动 dump 却正常），
//     单轮三通道不够，靠轮间 sleep 补试
//   - 默认三轮、间隙 600ms→1500ms 渐进退避
//   - 间隙受剩余预算守卫：剩余不够「睡满间隙 + 下一轮最小通道 500ms」时不空等，
//     避免把预算浪费在 sleep 上、下一轮 cap() 直接报"预算耗尽"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDumpChannels } from '../src/device/android/dump-channels.js';

const XML = "<hierarchy rotation='0'></hierarchy>";

/**
 * 假 adb：按通道分别可编程失败次数。
 * execOutFails / shellFails / fileFails：前 N 次该通道抛错，之后返回合法 XML。
 */
function makeAdb({ execOutFails = Infinity, shellFails = Infinity, fileFails = Infinity } = {}) {
  let execOutN = 0;
  let shellDumpN = 0;
  let fileN = 0;
  const adb = {
    execOut: async () => {
      execOutN++;
      if (execOutN <= execOutFails) throw new Error('exec-out 无 hierarchy');
      return XML;
    },
    shell: async (cmd) => {
      const c = String(cmd);
      if (c.includes('which timeout')) return '/system/bin/timeout\n';
      if (c.includes('pkill')) return '';
      if (c.includes('/sdcard/ask-uidump.xml')) {
        fileN++;
        if (fileN <= fileFails) throw new Error('file 无 hierarchy');
        return XML;
      }
      shellDumpN++;
      if (shellDumpN <= shellFails) throw new Error('shell 无 hierarchy');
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

test('间隙受预算守卫：剩余不够睡满再试一轮时不空等', async () => {
  // budgetMs=800：pass 0 后剩余 ~800，不足以「600ms 间隙 + 500ms 最小通道」
  const adb = makeAdb({});
  const sleep = makeSleepRecorder();
  const dumpXmlRaw = createDumpChannels({ adb, uia2: null, sleep });
  await assert.rejects(() => dumpXmlRaw({ budgetMs: 800 }), /三通道|预算/);
  assert.deepEqual(sleep.record, [], '预算紧张时不应空等间隙');
});

test('预算充足时间隙照常退避，且总空等不超预算', async () => {
  const adb = makeAdb({});
  const sleep = makeSleepRecorder();
  const dumpXmlRaw = createDumpChannels({ adb, uia2: null, sleep });
  await assert.rejects(() => dumpXmlRaw({ budgetMs: 8000 }), /三通道/);
  assert.deepEqual(sleep.record, [600, 1500]);
  assert.ok(sleep.record.reduce((a, b) => a + b, 0) <= 8000);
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
