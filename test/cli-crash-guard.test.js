// CLI 进程级崩溃兜底单测：unhandledRejection / uncaughtException 钩子。
// 真实子进程跑 bin/ask.js，三条路径分别验证：
//   1) main() 链路异常（doctor --cache-report 喂损坏 JSON）→ 退出码 2 + stderr 可归因；
//   2) 持锁期崩溃（假 adb + 坏 session 文件）→ exclusive 锁不残留；
//   3) 浮空 promise 拒绝（unhandledRejection）→ 兜底打印 + 退出码 2，不静默吞错。
// 另验证：他人（存活属主）持有的锁绝不被误删；ask 失败路径 shared 读锁不残留。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireLock, lockPath } from '../src/cli/lock.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const BIN = join(TEST_DIR, '..', 'bin', 'ask.js');
const FAKE_ADB = join(TEST_DIR, 'fixtures', 'fake-adb.sh');

// 每个测试独立的 ASK_HOME（锁根）+ 工作区，避免污染真实环境
function makeEnv(extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ask-crash-'));
  const workspace = join(home, 'ws');
  mkdirSync(workspace, { recursive: true });
  return {
    home,
    workspace,
    env: {
      ...process.env,
      ASK_HOME: home,
      ASK_WORKSPACE: workspace,
      // 清空模型配置与代理：测试不得打真实网关
      ASK_MODEL_URL: '', ASK_MODEL_KEY: '', ASK_MODEL_NAME: '',
      HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '',
      ...extra,
    },
  };
}

// 损坏的 run 报告：reportCacheStats 里 JSON.parse 同步抛 → main().catch 路径
function seedBrokenReport(ctx) {
  const p = join(ctx.workspace, 'broken-run.json');
  writeFileSync(p, '{ 这不是合法 JSON');
  return p;
}

function runCli(ctx, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    env: ctx.env, encoding: 'utf8', timeout: 60_000,
  });
}

test('崩溃兜底：main 链路异常退出码 2，stderr 含错误信息', () => {
  const ctx = makeEnv();
  try {
    const report = seedBrokenReport(ctx);
    const r = runCli(ctx, ['doctor', '--cache-report', report]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /JSON|Unexpected|不是合法/i);
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

test('崩溃兜底：取锁前失败（未知平台）不留任何锁文件', () => {
  const ctx = makeEnv();
  try {
    const caseFile = join(ctx.workspace, 'bad-platform.yaml');
    writeFileSync(caseFile, 'name: 坏平台\nplatform: nosuch\nsteps:\n  - aiTap: 热榜\n');
    const r = runCli(ctx, ['run', caseFile, '--device', 'crash-test-5554', '--yes']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /未知平台/);
    assert.equal(existsSync(lockPath(ctx.home, 'crash-test-5554')), false);
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

test('崩溃兜底：异常退出不误删其它进程持有的设备锁', () => {
  const ctx = makeEnv();
  try {
    // 父进程（本测试进程）持有 exclusive 锁；子进程崩溃清理不得动它
    const got = acquireLock(ctx.home, 'foreign-5556');
    assert.equal(got.ok, true);
    const report = seedBrokenReport(ctx);
    const r = runCli(ctx, ['doctor', '--cache-report', report]);
    assert.equal(r.status, 2);
    assert.equal(existsSync(lockPath(ctx.home, 'foreign-5556')), true,
      '他人（存活属主）的锁必须原样保留');
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

test('崩溃兜底：持锁期装配崩溃（坏 session 文件）后 exclusive 锁不残留', () => {
  // 假 adb 让 createDevice 快速"成功"，坏 session 文件在 assembleSessionPersistence
  // （已取 exclusive 锁、runHandle 未入册）抛错 → 走进程级异常出口。
  const ctx = makeEnv({ ASK_ADB: FAKE_ADB, ASK_BOOT_TIMEOUT_MS: '1' });
  try {
    const badSession = join(ctx.workspace, 'bad-session.jsonl');
    writeFileSync(badSession, '这不是合法的会话文件\n');
    const caseFile = join(ctx.workspace, 'case.yaml');
    writeFileSync(caseFile, 'name: 崩溃用例\nsteps:\n  - sleep: 1\n');
    const r = runCli(ctx, [
      'run', caseFile, '--device', 'fake-5554', '--yes', '--session', badSession,
      '--model-url', 'http://127.0.0.1:9', '--model-key', 'sk-test', '--model-name', 'test-model',
    ]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /session|会话/i);
    assert.equal(existsSync(lockPath(ctx.home, 'fake-5554')), false,
      '持锁期崩溃后 exclusive 锁必须被释放（否则设备被锁死到 stale 超时）');
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

test('崩溃兜底：ask 失败路径不残留 shared 读锁死 pid 文件', () => {
  const ctx = makeEnv({ ASK_ADB: FAKE_ADB, ASK_BOOT_TIMEOUT_MS: '1' });
  try {
    // ask 取 shared 读锁后、缺模型配置 fail() 同步退出：不得留死 pid 读锁文件
    const r = runCli(ctx, ['ask', '屏幕上是什么', '--device', 'ghost-5557', '--timeout', '1']);
    assert.notEqual(r.status, 0);
    const locksDir = join(ctx.home, '.ask', 'locks');
    const residual = existsSync(locksDir)
      ? readdirSync(locksDir).filter((f) => f.startsWith('ghost-5557.shared-'))
      : [];
    assert.deepEqual(residual, [], 'shared 读锁不得残留死 pid 文件');
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

test('崩溃兜底：unhandledRejection 打印可归因错误并以退出码 2 结束', async () => {
  // 子进程加载 CLI 后制造一个无人接管的 promise 拒绝（浮空 promise）。
  // -e 模式下 argv[1] 是 'data'（首个脚本参数），须改写为脚本名再补子命令，
  // 否则 CLI parseArgv 把 'help' 当命令、main 立即 exit(0) 掐掉 pending rejection。
  // 没有 process.on('unhandledRejection') 时 Node 默认以码 1 崩溃且无中文归因；
  // 有兜底时应打印「未处理的 Promise 拒绝」并 exit 2。
  const ctx = makeEnv();
  try {
    const child = spawn(process.execPath, [
      '--input-type=module', '-e',
      `process.argv[1]='ask.js'; process.argv.push('data','show','x','--limit','1');
       const loaded = import(${JSON.stringify(BIN)});
       Promise.reject(new Error('浮空拒绝探针'));
       await loaded;`,
    ], { env: ctx.env });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 2, `期望兜底退出码 2，实际 ${code}；stderr: ${stderr.slice(0, 300)}`);
    assert.match(stderr, /未处理的 Promise 拒绝/);
    assert.match(stderr, /浮空拒绝探针/);
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});

test('崩溃兜底：uncaughtException 打印可归因错误并以退出码 2 结束', async () => {
  // 子进程加载 CLI 后用 setTimeout 抛同步异常（逃出 main().catch 的唯一形态）。
  // data show 走异步读盘，main 尚未 exit 时定时器触发 → uncaughtException。
  const ctx = makeEnv();
  try {
    const child = spawn(process.execPath, [
      '--input-type=module', '-e',
      `process.argv[1]='ask.js'; process.argv.push('data','show','x','--limit','1');
       setTimeout(() => { throw new Error('逃逸异常探针'); }, 5);
       await import(${JSON.stringify(BIN)});`,
    ], { env: ctx.env });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 2, `期望兜底退出码 2，实际 ${code}；stderr: ${stderr.slice(0, 300)}`);
    assert.match(stderr, /未捕获异常/);
    assert.match(stderr, /逃逸异常探针/);
  } finally { rmSync(ctx.home, { recursive: true, force: true }); }
});