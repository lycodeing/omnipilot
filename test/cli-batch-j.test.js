// 批次 J-CLI 回归测试：B1（用例 platform 参与设备解析）/ B3（--version/-v 可达 + 版本读 package.json）
// / B4（--parallel N 约束并发组数）/ B6（shared/exclusive 锁原子获取）/ B7（--json 抑制人读 stdout）
// / S6（parallel 单组异常不杀其它组、锁必释放）。
// bin/ask.js import 即执行 main()，不可直接单测：纯函数用 new Function 切真实函数体执行
// （沿用 test/platform-web.test.js 的 extractAskFunction 模式），进程级行为用子进程实跑。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgv } from '../src/cli/argv.js';
import { acquireLock, releaseLock, lockPath, sharedLockPath } from '../src/cli/lock.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(TEST_DIR, '..');
const BIN = join(PROJECT_ROOT, 'bin', 'ask.js');
const FAKE_ADB = join(TEST_DIR, 'fixtures', 'fake-adb.sh');
const ASK_SRC = fs.readFileSync(BIN, 'utf8');
const PKG_VERSION = JSON.parse(fs.readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8')).version;

// 提取 bin/ask.js 中指定函数的真实源码（同步/异步声明都支持）
function extractAskFunction(name) {
  let start = ASK_SRC.indexOf(`async function ${name}(`);
  if (start < 0) start = ASK_SRC.indexOf(`function ${name}(`);
  assert.ok(start > 0, `找到 ${name}`);
  const end = ASK_SRC.indexOf('\n}', start);
  assert.ok(end > start, `找到 ${name} 函数体结束`);
  return ASK_SRC.slice(start, end + 2);
}

// 子进程环境：独立 ASK_HOME/工作区，清空模型配置与代理（不打真实网关）
function makeEnv(extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ask-j-'));
  const workspace = join(home, 'ws');
  mkdirSync(workspace, { recursive: true });
  return {
    home,
    workspace,
    env: {
      ...process.env,
      ASK_HOME: home,
      ASK_WORKSPACE: workspace,
      ASK_MODEL_URL: '', ASK_MODEL_KEY: '', ASK_MODEL_NAME: '',
      ASK_DEVICE: '',
      HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '',
      ...extra,
    },
  };
}

function runCli(ctx, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    env: ctx.env, encoding: 'utf8', timeout: 60_000,
  });
}

// —— B3：裸 --version/-v 短路 + 版本从 package.json 读 ——

test('B3 parseArgv：裸 --version / -v 识别为 version flag，不当作命令', () => {
  const long = parseArgv(['--version']);
  assert.equal(long.flags.version, true, '裸 --version 须置 flags.version');
  assert.notEqual(long.cmd, '--version', '不得把 --version 当命令');
  const short = parseArgv(['-v']);
  assert.equal(short.flags.version, true, '裸 -v 须等效 --version');
  assert.notEqual(short.cmd, '-v', '不得把 -v 当命令');
});

test('B3 parseArgv：裸 --help / -h 识别为 help flag（同根问题：argv[0] 被当命令）', () => {
  assert.equal(parseArgv(['--help']).flags.help, true);
  assert.equal(parseArgv(['-h']).flags.help, true);
});

test('B3 parseArgv：子命令后的 --version/-v 仍正常解析（既有行为不回归）', () => {
  assert.equal(parseArgv(['run', '--version']).flags.version, true);
  assert.equal(parseArgv(['run', '-v']).flags.version, true);
  assert.equal(parseArgv(['run', 'cases/a.yaml', '--device', 'x']).flags.device, 'x');
});

test('B3 子进程：裸 --version / -v 输出 package.json 版本且退出码 0', () => {
  const ctx = makeEnv();
  try {
    for (const arg of ['--version', '-v']) {
      const r = runCli(ctx, [arg]);
      assert.equal(r.status, 0, `${arg} 应退出 0，stderr: ${r.stderr.slice(0, 200)}`);
      assert.ok(r.stdout.includes(PKG_VERSION), `${arg} 输出须含 package.json 版本 ${PKG_VERSION}，实际: ${r.stdout.slice(0, 100)}`);
      assert.ok(!r.stdout.includes('未知命令'), '不得走未知命令分支');
    }
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

test('B3 子进程：run --version 输出不再硬编码 ask 0.1.0', () => {
  const ctx = makeEnv();
  try {
    const r = runCli(ctx, ['run', '--version']);
    assert.equal(r.status, 0);
    assert.ok(r.stdout.includes(PKG_VERSION), `须输出 package.json 版本 ${PKG_VERSION}`);
    assert.ok(!r.stdout.includes('ask 0.1.0'), '不得残留硬编码版本串');
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

// —— B6：shared/exclusive 锁获取原子化（wx 先建后验，消除 TOCTOU） ——

test('B6 acquireLock shared：先 wx 建文件再验 exclusive——exclusive 存活时拒绝且不留本进程读锁残留', () => {
  const root = mkdtempSync(join(tmpdir(), 'ask-j-lock-'));
  try {
    // 父进程持 exclusive（存活属主）
    const ex = acquireLock(root, 'dev', { pid: process.pid });
    assert.equal(ex.ok, true);
    const sh = acquireLock(root, 'dev', { mode: 'shared', pid: process.pid });
    assert.equal(sh.ok, false, 'exclusive 存活时 shared 必须被拒');
    // 原子化关键：拒绝路径不得留下「已创建但无效」的 shared 文件（旧实现先验后建无此问题，
    // 新实现先建后验必须在拒绝时回滚删除，否则死 pid 读锁残留会误拒后续 exclusive）
    assert.equal(existsSync(sharedLockPath(root, 'dev', process.pid)), false,
      'shared 被拒时不得残留本进程读锁文件');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('B6 acquireLock exclusive：先 wx 建文件再扫 shared——shared 存活时拒绝且回滚自己的锁文件', () => {
  const root = mkdtempSync(join(tmpdir(), 'ask-j-lock-'));
  try {
    const sh = acquireLock(root, 'dev', { mode: 'shared', pid: process.pid });
    assert.equal(sh.ok, true);
    const ex = acquireLock(root, 'dev', { mode: 'exclusive', pid: process.pid });
    assert.equal(ex.ok, false, 'shared 存活时 exclusive 必须被拒');
    assert.match(ex.reason, /shared|读锁/);
    // 原子化关键：exclusive 被拒时必须删掉自己刚 wx 创建的锁文件，
    // 否则残留的死 pid exclusive 锁会反过来拒绝后续 shared（最长 staleMs）
    assert.equal(existsSync(lockPath(root, 'dev')), false,
      'exclusive 被拒时不得残留自己刚创建的锁文件');
    // 回滚后 shared 仍可正常获取（互斥语义不被残留文件破坏）
    const sh2 = acquireLock(root, 'dev', { mode: 'shared', pid: process.pid + 1 });
    assert.equal(sh2.ok, true, 'exclusive 回滚后其它进程 shared 应可获取');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('B6 acquireLock：wx 创建与写入之间被并发读到空文件——新鲜损坏锁保守拒绝（既有守护不回归）', () => {
  const root = mkdtempSync(join(tmpdir(), 'ask-j-lock-'));
  try {
    const p = lockPath(root, 'dev');
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, '', 'utf8'); // 模拟属主 openSync('wx') 后、写入前被读到
    const r = acquireLock(root, 'dev', { staleMs: 10 * 60_000 });
    assert.equal(r.ok, false, '损坏但新鲜的锁必须拒绝接管');
    assert.ok(existsSync(p), '拒绝时不得删除他人锁文件');
    // shared 侧对称：新鲜损坏 exclusive 也拒绝
    const sh = acquireLock(root, 'dev', { mode: 'shared', staleMs: 10 * 60_000 });
    assert.equal(sh.ok, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('B6 TOCTOU 窗口注入：shared 验 ex 与建文件之间插入活 exclusive——新实现拒绝且回滚（旧实现 ok:true 并存）', () => {
  // 确定性复现竞态窗口：patch fs.openSync，在本进程 shared 锁 wx 创建的瞬间之前
  // 写入一个存活 exclusive 锁（模拟另一进程在「验证通过后、落盘前」抢先）。
  // 旧实现（先验后建）：验证时 ex 不存在 → 建 shared 成功 → 两锁并存（TOCTOU bug）。
  // 新实现（先建后验）：shared 文件先落盘，验证阶段读到刚插入的活 ex → 拒绝并回滚。
  const root = mkdtempSync(join(tmpdir(), 'ask-j-toctou-'));
  const origOpen = fs.openSync;
  let injected = false;
  try {
    const exPath = lockPath(root, 'dev');
    mkdirSync(dirname(exPath), { recursive: true });
    fs.openSync = function (p, flags_, ...rest) {
      if (!injected && String(p).includes('.shared-') && flags_ === 'wx') {
        injected = true;
        writeFileSync(exPath, JSON.stringify({ pid: process.pid, ts: Date.now(), serial: 'dev' }));
      }
      return origOpen.call(fs, p, flags_, ...rest);
    };
    const r = acquireLock(root, 'dev', { mode: 'shared', pid: process.pid + 1 });
    assert.equal(r.ok, false, '窗口内插入的活 exclusive 必须让 shared 被拒（先建后验消除 TOCTOU）');
    assert.match(r.reason, /独占|exclusive/);
    assert.equal(existsSync(sharedLockPath(root, 'dev', process.pid + 1)), false,
      '拒绝时须回滚自己刚建的 shared 文件');
    assert.ok(existsSync(exPath), '不得动他人（窗口内插入）的 exclusive 锁');
  } finally {
    fs.openSync = origOpen;
    rmSync(root, { recursive: true, force: true });
  }
});

test('B6 acquireLock：正常获取/释放/互斥语义不回归（exclusive↔shared 双向）', () => {
  const root = mkdtempSync(join(tmpdir(), 'ask-j-lock-'));
  try {
    // 无竞争时两种模式都能获取
    const s1 = acquireLock(root, 'dev', { mode: 'shared', pid: process.pid });
    assert.equal(s1.ok, true);
    const s2 = acquireLock(root, 'dev', { mode: 'shared', pid: process.pid + 1 });
    assert.equal(s2.ok, true, '多个 shared 共存');
    releaseLock(root, 'dev', { mode: 'shared', pid: process.pid });
    releaseLock(root, 'dev', { mode: 'shared', pid: process.pid + 1 });
    const ex = acquireLock(root, 'dev', { pid: process.pid });
    assert.equal(ex.ok, true, 'shared 全释放后 exclusive 可获取');
    // exclusive 持有期间第二个 exclusive 被拒（O_EXCL 互斥）
    const ex2 = acquireLock(root, 'dev', { pid: process.pid + 1 });
    assert.equal(ex2.ok, false);
    releaseLock(root, 'dev', { pid: process.pid });
    assert.equal(existsSync(lockPath(root, 'dev')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// —— B1：用例顶层 platform 参与设备解析（resolveSerials 延后到 loadCases 之后） ——

test('B1 cmdRun 源码守护：设备解析在用例装载之后，且用合并 platform（flags.platform || caseObj.platform）', () => {
  const body = extractAskFunction('cmdRun');
  const loadAt = body.indexOf('loadCases(');
  const resolveAt = body.indexOf('resolveSerials(');
  assert.ok(loadAt > 0, 'cmdRun 须调用 loadCases');
  assert.ok(resolveAt > 0, 'cmdRun 须调用 resolveSerials');
  assert.ok(loadAt < resolveAt, '设备解析必须在用例装载之后（否则 YAML platform: web 不参与解析）');
  // 合并 platform 须体现在 resolveSerials 的入参或前置计算中
  assert.ok(/caseObj\.platform|cases\[0\]\?\.platform|firstCasePlatform|mergedPlatform/.test(body),
    'resolveSerials 须消费用例顶层 platform（CLI flag 优先）');
});

test('B1 resolveSerials：合并 platform=web 时豁免 adb（真实函数体执行）', async () => {
  const body = extractAskFunction('resolveSerials');
  // firstOnlineSerial 是模块内函数：注入探针，web 路径不得触发 adb 查询
  let adbProbed = false;
  const fn = new Function('firstOnlineSerial', 'process',
    `${body}; return resolveSerials;`)(async () => { adbProbed = true; return null; }, { env: {} });
  const serials = await fn({ platform: 'web' });
  assert.deepEqual(serials, ['web'], 'web 平台给虚拟 serial，不查 adb');
  assert.equal(adbProbed, false, 'web 平台不得触发 adb devices');
  // android 缺省路径仍查 adb（既有行为）
  const serials2 = await fn({});
  assert.equal(adbProbed, true, '非 web 平台仍走 adb 探活');
  assert.deepEqual(serials2, []);
});

test('B1 子进程：platform: web 用例不传 --platform、无 adb 设备时不再 exit 2「未找到在线设备」', () => {
  const ctx = makeEnv({ ASK_ADB: '/nonexistent-adb-j' });
  try {
    const caseFile = join(ctx.workspace, 'web-case.yaml');
    writeFileSync(caseFile, 'name: B1回归\nplatform: web\nsteps:\n  - sleep: 1\n');
    const r = runCli(ctx, ['run', caseFile, '--yes']);
    // 修复前：exit 2 + 「未找到在线设备」。修复后：设备解析通过（web 虚拟 serial），
    // 后续装配可能因缺模型配置失败（exit 2 但错误信息不同），不得再报「未找到在线设备」。
    assert.ok(!/未找到在线设备/.test(r.stderr),
      `web 用例不得因无安卓设备被拒，stderr: ${r.stderr.slice(0, 300)}`);
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

// —— B4：--parallel N 约束并发组数（N < 设备数时按 N 路 worker pool） ——

test('B4 cmdRun 源码守护：并发执行按 parallelCount 限制同时在跑的组数', () => {
  const body = extractAskFunction('cmdRun');
  // 旧实现：Promise.all(activeGroups.map(...)) 全量并发。
  // 新实现须有按 N 取组的 worker/池结构（索引游标或分组切片），不得对全部组一次性 map 并发。
  assert.ok(!/Promise\.all\(activeGroups\.map/.test(body),
    '不得对全部设备组一次性 Promise.all 并发（N<设备数时仍全并发）');
  assert.ok(/parallelCount/.test(body), '并发调度须消费 parallelCount');
});

test('B4 worker pool：N=2 设备=4 时同时在跑的组数 ≤2（真实调度逻辑执行）', async () => {
  // 从 cmdRun 提取并发调度段不可行（内联在函数中部）：改为守护新抽出的调度函数。
  // 若实现选择内联 worker pool，则本测试以源码断言兜底（见上一条）；
  // 若抽出 runGroupsWithLimit（推荐，便于单测），则在此行为化验证。
  const hasHelper = /function runGroupsWithLimit|async function runGroupsWithLimit/.test(ASK_SRC);
  if (!hasHelper) {
    // 内联实现：源码须含游标式 worker 结构（nextIndex/shared cursor + while 取组）
    const body = extractAskFunction('cmdRun');
    assert.ok(/while\s*\(/.test(body) && /parallelCount/.test(body),
      '内联 worker pool 须有 while 游标结构按 N 限流');
    return;
  }
  const body = extractAskFunction('runGroupsWithLimit');
  let running = 0;
  let maxRunning = 0;
  const groups = [1, 2, 3, 4].map((n) => ({ serial: `dev${n}`, cases: [{ name: `c${n}` }], aborted: false }));
  const runGroup = async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
    return [{ case: 'x', exitCode: 0 }];
  };
  const fn = new Function('runDeviceGroup', `${body}; return runGroupsWithLimit;`)(runGroup);
  const results = await fn(groups, 2, {}, null);
  assert.equal(results.length, 4, '全部组都要跑完');
  assert.ok(maxRunning <= 2, `同时在跑的组数须 ≤2，实际峰值 ${maxRunning}`);
  assert.ok(maxRunning >= 2, '应真正并发到 2 路（不是串行退化）');
});

// —— B4 子进程行为验证：N < 设备数时真实并发被限流（run.json startedAt 时间轴） ——

test('B4 子进程：--parallel 2 + 4 设备 4 用例，同时在跑的组数 ≤2（startedAt+durationMs 区间重叠峰值）', () => {
  const ctx = makeEnv({
    ASK_ADB: FAKE_ADB, ASK_BOOT_TIMEOUT_MS: '1',
    ASK_MODEL_URL: 'http://127.0.0.1:9', ASK_MODEL_KEY: 'sk-test', ASK_MODEL_NAME: 'test-model',
  });
  try {
    const caseFiles = [];
    for (let i = 1; i <= 4; i++) {
      const f = join(ctx.workspace, `p${i}.yaml`);
      // sleep 5s：第二波在首波 sleep 结束前 ~120ms 启动（worker 一空闲即取下一组，
      // 装配 ~200ms < sleep 时长），峰值重叠恰为 2。时长须显著大于装配耗时与
      // runId 秒级 stamp 的截断误差（<1s），避免边界假重叠/假串行。
      writeFileSync(f, `name: B4并发${i}\nsteps:\n  - sleep: 5\n`);
      caseFiles.push(f);
    }
    const r = runCli(ctx, ['run', ...caseFiles, '--devices', 'fake-1,fake-2,fake-3,fake-4', '--parallel', '2', '--yes', '--json']);
    assert.equal(r.status, 0, `4 条 sleep 用例应全 pass，stderr: ${r.stderr.slice(0, 300)}`);
    // stdout 是逐条 JSON 拼接（B7），按 pretty JSON 边界逐个取出拿 data（run.json）路径
    const docs = [];
    let rest = r.stdout.trim();
    while (rest.length) {
      // 每个 JSON 对象以行首 '{' 开始、行首 '}' 结束（JSON.stringify(…, null, 2) 形态）
      const end = rest.indexOf('\n}');
      assert.ok(end > 0, 'stdout 须为逐条 pretty JSON');
      docs.push(JSON.parse(rest.slice(0, end + 2)));
      rest = rest.slice(end + 2).trim();
    }
    assert.equal(docs.length, 4, '4 条用例各有一份结构化结果');
    const spans = docs.map((d) => {
      const run = JSON.parse(readFileSync(d.data, 'utf8'));
      // 时间基准：runId 内嵌秒级 stamp（run-YYYYMMDD-HHMMSS-hex，与 recorder _startMs 同源）。
      // startedAt 是秒精度 ISO，直接 Date.parse 有 <1s 截断误差，不可用。
      // runId stamp 本身也截断到秒（_startMs 可能落在该秒内任意毫秒），因此把每个 run 的
      // 区间表示为 [stamp+rel, stamp+rel+dur]，峰值重叠判定容忍 1s 的基准不确定度：
      // 只有「第二波起点 + 1000ms < 首波终点」才算真重叠（消除截断假阳性）。
      const m = /^run-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/.exec(run.runId);
      assert.ok(m, 'runId 须含时间戳');
      const base = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
      const sleepStep = run.steps.find((s) => s.type === 'sleep');
      assert.ok(sleepStep && Number.isFinite(sleepStep.startedAt), 'run.json 须有 sleep 步相对时间戳');
      const start = base + sleepStep.startedAt;
      return { name: run.case, start, end: start + sleepStep.durationMs };
    });
    // 扫描线求峰值重叠；同一时刻先减后加。为消除 runId 秒级截断（每个 base 最多早 999ms），
    // 把每个区间的起点视为 [start, start+999] 的不确定带：只有当另一区间在 start+999 之后
    // 仍与其重叠才计入并发。等价做法：起点加 999ms 保守化后再求峰值（宁可漏报不可误报）。
    const events = [];
    for (const s of spans) { events.push([s.start + 999, 1]); events.push([s.end, -1]); }
    events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = 0; let peak = 0;
    for (const [, delta] of events) { cur += delta; peak = Math.max(peak, cur); }
    assert.ok(peak <= 2, `--parallel 2 时峰值并发须 ≤2，实际 ${peak}（时间轴: ${JSON.stringify(spans)}）`);
    // 串行退化检测：4 组各 sleep 5s，若全串行总跨度 ≥20s；限流 2 路应 ~10s。
    const span = Math.max(...spans.map((s) => s.end)) - Math.min(...spans.map((s) => s.start));
    assert.ok(span < 15_000, `应真正并发（总跨度 ${span}ms 须显著小于串行的 ~20s）`);
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

// —— S6：parallel 单组异常不杀其它组，锁必释放 ——

test('S6 runDeviceGroup：runOne 抛异常时本组记 error 结果、锁释放、异常不外抛（真实函数体执行）', async () => {
  const body = extractAskFunction('runDeviceGroup');
  const root = mkdtempSync(join(tmpdir(), 'ask-j-s6-'));
  try {
    const released = [];
    const group = { serial: 'devA', cases: [{ name: 'boom' }, { name: 'after' }], aborted: false };
    const runOne = async (caseObj) => {
      if (caseObj.name === 'boom') throw new Error('S6 探针异常');
      return 0;
    };
    const fn = new Function('acquireLock', 'releaseLock', 'runOne', 'WORKSPACE', 'EXIT_ENV_ERROR', 'console',
      `${body}; return runDeviceGroup;`)(
      () => ({ ok: true }),
      (root_, serial) => { released.push(serial); },
      runOne,
      { lockRoot: root },
      2,
      { error: () => {} },
    );
    // 修复前：异常直接外抛 → Promise.all reject → 其它组被杀。
    // 修复后：本组捕获异常记 error 结果（或组级 catch），不得外抛。
    let results;
    let threw = null;
    try { results = await fn(group, {}, null); } catch (e) { threw = e; }
    assert.equal(threw, null, 'runOne 异常不得逃出 runDeviceGroup（否则 Promise.all 立即 reject 杀其它组）');
    assert.ok(Array.isArray(results), '须返回本组结果数组');
    const boomResult = results.find((r) => r.case === 'boom');
    assert.ok(boomResult, '异常用例须有结果记录');
    assert.equal(boomResult.exitCode, 2, '异常用例记环境错误码 2');
    assert.ok(released.includes('devA'), '异常路径锁必须释放（finally）');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('S6 cmdRun 源码守护：组间并发单组失败不中断其它组（allSettled / 每组 catch / 调度函数内 catch）', () => {
  const body = extractAskFunction('cmdRun');
  // 实现把组级 catch 收敛进 runGroupsWithLimit（worker 内 try/catch），cmdRun 只调它。
  const delegatesToScheduler = /runGroupsWithLimit\(/.test(body);
  const hasAllSettled = /Promise\.allSettled/.test(body);
  const hasPerGroupCatch = /\.catch\(/.test(body);
  assert.ok(delegatesToScheduler || hasAllSettled || hasPerGroupCatch,
    '组间并发须用 allSettled / 每组 catch / 带组级 catch 的调度函数（Promise.all 立即 reject 会杀其它在跑组且不清理）');
  if (delegatesToScheduler) {
    const scheduler = extractAskFunction('runGroupsWithLimit');
    assert.ok(/try\s*\{[\s\S]*runDeviceGroup[\s\S]*\}\s*catch/.test(scheduler),
      'runGroupsWithLimit 须对每组 runDeviceGroup 包 try/catch');
    assert.ok(!/Promise\.all\(groups\.map|Promise\.all\(activeGroups\.map/.test(scheduler),
      '调度函数不得对全部组一次性无保护 Promise.all');
  }
});

// —— B7：--json 模式 stdout 只含 JSON ——

test('B7 子进程：lint --json 的 stdout 是纯 JSON（不得混入 finding 人读行）', () => {
  const ctx = makeEnv();
  try {
    const caseFile = join(ctx.workspace, 'lint-case.yaml');
    writeFileSync(caseFile, 'name: B7回归\nsteps:\n  - sleep: 1\n');
    const r = runCli(ctx, ['lint', caseFile, '--json']);
    assert.equal(r.status, 0);
    const parsed = JSON.parse(r.stdout); // 混入人读文本时此处抛错
    assert.ok(Object.hasOwn(parsed, 'findings'), 'JSON 须含 findings');
    assert.ok(!/finding\(s\)/.test(r.stdout), 'stdout 不得含人读汇总行');
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

test('B7 子进程：run --json 的 stdout 是纯 JSON（不得混入 [step] 进度与 run→pass 人读行）', () => {
  const ctx = makeEnv({
    ASK_ADB: FAKE_ADB, ASK_BOOT_TIMEOUT_MS: '1',
    ASK_MODEL_URL: 'http://127.0.0.1:9', ASK_MODEL_KEY: 'sk-test', ASK_MODEL_NAME: 'test-model',
  });
  try {
    const caseFile = join(ctx.workspace, 'sleep-case.yaml');
    writeFileSync(caseFile, 'name: B7run回归\nsteps:\n  - sleep: 1\n');
    const r = runCli(ctx, ['run', caseFile, '--device', 'fake-5554', '--yes', '--json']);
    assert.equal(r.status, 0, `纯 sleep 用例应 pass，stderr: ${r.stderr.slice(0, 300)}`);
    const parsed = JSON.parse(r.stdout); // 混入 [step]/run→pass 文本时此处抛错
    assert.equal(parsed.case, 'B7run回归');
    assert.equal(parsed.status, 'pass');
    assert.ok(!/\[step /.test(r.stdout), 'stdout 不得含步骤进度日志');
    assert.ok(!/→ pass/.test(r.stdout), 'stdout 不得含人读终态行');
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

test('B7 子进程：run --json --parallel 2 的 stdout 不含 parallel 人读汇总行', () => {
  const ctx = makeEnv({
    ASK_ADB: FAKE_ADB, ASK_BOOT_TIMEOUT_MS: '1',
    ASK_MODEL_URL: 'http://127.0.0.1:9', ASK_MODEL_KEY: 'sk-test', ASK_MODEL_NAME: 'test-model',
  });
  try {
    const caseA = join(ctx.workspace, 'a.yaml');
    const caseB = join(ctx.workspace, 'b.yaml');
    writeFileSync(caseA, 'name: B7并行A\nsteps:\n  - sleep: 1\n');
    writeFileSync(caseB, 'name: B7并行B\nsteps:\n  - sleep: 1\n');
    const r = runCli(ctx, ['run', caseA, caseB, '--devices', 'fake-5554,fake-5555', '--parallel', '2', '--yes', '--json']);
    assert.equal(r.status, 0, `两条 sleep 用例应 pass，stderr: ${r.stderr.slice(0, 300)}`);
    // parallel 汇总人读行（run X → exit 0）不得出现在 stdout；
    // 多用例 JSON 形态：逐条 JSON 拼接或数组均可，但不得含人读行。
    assert.ok(!/→ exit/.test(r.stdout), 'stdout 不得含 parallel 人读汇总行');
    assert.ok(!/\[step /.test(r.stdout), 'stdout 不得含步骤进度日志');
    assert.ok(r.stdout.includes('"status"'), 'stdout 须含结构化结果');
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

test('B7 finalizeRun 源码守护：人读终态行同时检查 json 与 quiet', () => {
  const body = extractAskFunction('finalizeRun');
  // 旧实现 if (!flags.quiet) 打印人读行 → --json 时混入。
  // 新实现须 !flags.quiet && !flags.json（或等效合并）。
  assert.ok(/!flags\.quiet\s*&&\s*!flags\.json|!flags\.json\s*&&\s*!flags\.quiet|flags\.quiet\s*\|\|\s*flags\.json/.test(body),
    'finalizeRun 人读输出须同时被 json 抑制');
});