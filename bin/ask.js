#!/usr/bin/env node
// ask CLI（§13）：run/do/ask/data/lint/doctor/mcp
// 退出码（§13.1）：0 通过 | 1 用例断言失败（lint：有 error）| 2 环境/配置错误
//                 | 3 ask 问答得到空回答（本机扩展，契约未定义该值）
// 设备独占锁 .ask/locks/<runtimeKey>.lock（PID+时间戳，存活拒绝、死进程 10min 自动清，§13.2.1）。

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgv } from '../src/cli/argv.js';
import { acquireLock, releaseLock } from '../src/cli/lock.js';
import { noSerialMessage, resolveSerials } from '../src/cli/device-discovery.js';
import { describeRuntime, distributeCasesToRuntimes, runDeviceGroup } from '../src/cli/runtime.js';
import { collectDeviceFacts } from '../src/cli/device-facts.js';
import { createContextGovernor } from '../src/session/context-governor.js';
import { runCaseLoop } from '../src/session/run-loop.js';
import { lastAssistantText } from '../src/session/run-loop-helpers.js';
import { createPlanCache } from '../src/session/plan-cache.js';
import { resolveWorkspace, ensureWorkspace } from '../src/cli/workspace.js';
import { diffByRun } from '../src/store/diff.js';
import { buildVlmLocate } from '../src/vlm/locate-factory.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(MODULE_DIR, '..');

// B3：版本单一真源 package.json（此前硬编码 'ask 0.1.0'，与包版本 0.2.0 漂移）。
// 启动路径一次性同步读（AGENTS.md：sync I/O 只许出现在启动/收尾路径）。
const PKG_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version; }
  catch { return 'unknown'; }
})();

// —— 命名常量（消除魔法数字）——
/** 退出码：通过 */
const EXIT_PASS = 0;
/** 退出码：用例断言失败（lint：有 error） */
const EXIT_CASE_FAIL = 1;
/** 退出码：环境/配置错误 */
const EXIT_ENV_ERROR = 2;
/** 退出码：ask 问答得到空回答（本机扩展，契约未定义该值） */
const EXIT_EMPTY_ANSWER = 3;
/** 退出码：收到 SIGINT/SIGTERM 中断退出（128 + SIGINT(2)） */
const EXIT_INTERRUPTED = 130;
/** adb devices 探活超时（毫秒） */
const ADB_DEVICES_TIMEOUT_MS = 5000;
/** doctor --model 探活请求超时（毫秒） */
const MODEL_PING_TIMEOUT_MS = 15000;
/** ask 催答重试上限：模型以纯 toolCall/空消息收尾时最多再催几轮 */
const ASK_NUDGE_MAX_ROUNDS = 2;
/** ask 缺省时间预算（秒）：--timeout 未传时的兜底 */
const ASK_DEFAULT_TIMEOUT_SECONDS = 60;
/** data show 缺省展示行数 */
const DATA_SHOW_DEFAULT_LIMIT = 5;
/** 诊断快照目录里 caseName slug 的最大长度（防路径过长） */
const CASE_SLUG_MAX_LENGTH = 60;
/** locate 缓存命中率保留小数位 */
const CACHE_HIT_RATE_DECIMALS = 3;

/**
 * .env 加载（零依赖）：逐行 KEY=VALUE，不覆盖已有环境变量。
 * 查找链（全局安装友好）：cwd/.env → 包根/.env（npm link 开发机把配置放仓库里，任意 cwd 可用）。
 * 先找到的文件生效；须在 WORKSPACE 解析前调用；无 .env 文件属正常情况，静默跳过。
 */
function loadEnvFile() {
  const candidates = [path.resolve('.env'), path.join(PROJECT_ROOT, '.env')];
  for (const envPath of candidates) {
    let envText;
    try { envText = fs.readFileSync(envPath, 'utf8'); } catch { continue; }
    for (const rawLine of envText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (!/^[A-Za-z_]\w*$/.test(key)) continue;
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      if (process.env[key] === undefined) process.env[key] = value;
    }
    return; // 首个命中的文件生效，不叠加（避免两处配置互相污染的歧义）
  }
}
loadEnvFile();

// 运行时产物与源码分离（见 src/cli/workspace.js）：用例/运行记录/报告/数据集/私有状态落工作区，
// 设备锁与 family 探测缓存落全局（跨实例共享）。
const WORKSPACE = resolveWorkspace();

// 进程级信号处理（§2.6.2 ④）：还原设备状态 + 释放锁，再退出。
// 必须注册在进程作用域（非 runOne 内，避免多 case/并行时累积处理器）。
// 在册集合而非单指针：--parallel 组间并发（Promise.all）时多个 runOne 同时在跑，
// 单指针会互相覆盖——信号处理只能看到最后一个，先结束的 run 还会把别人的 ctx 清掉。
const activeRuns = new Set();   // 每项 { ctx, device, bridge, serial }，runOne 开始时在册、finally 注销
let cleaningUp = false;
let sharedBridgeRef = null;      // cmdRun 级共享 MCP 桥：信号退出时也要能关（runOne 不持有）
let heldSharedLock = null;       // cmdAsk 持有的 shared 读锁：fail() 同步退出前据此自行释放（finally 不执行）

/**
 * 还原单个在册 run 的设备状态并释放其资源（信号退出路径专用）。
 * 顺序：网络还原 → 坐标缓存 flush → recorder 落盘 → cancelled 终态 → 关桥/设备 → 释放锁。
 * 每步独立 try/catch：任一失败不阻断后续清理。
 * @param {{ctx: object, device: object, bridge: object|null, serial: string}} activeRun 在册 run 记录
 */
async function cleanupActiveRun(activeRun) {
  try {
    try {
      const { restoreNetwork } = await import('../src/state-mutations.js');
      await restoreNetwork(activeRun.device, activeRun.ctx);
    } catch { /* 动态导入/还原失败不得跳过资源与锁清理 */ }
    try { await activeRun.ctx?.locateWithCache?.flush?.(); } catch { /* ignore */ }
    try { await activeRun.ctx?.recorder?.flushPending?.(); } catch { /* ignore */ }
    // N4：中断路径也删凭据文件（与 finalizeRun 同口径，§19.7）
    if (activeRun.ctx?.secretCalls?.length > 0) {
      try { const { removeTranscript } = await import('../src/recorder/transcript.js'); removeTranscript(activeRun.ctx.recorder.dir); } catch { /* ignore */ }
      try { if (activeRun.session?.sessionFile) fs.rmSync(activeRun.session.sessionFile, { force: true }); } catch { /* ignore */ }
    }
    try { await activeRun.ctx?.recorder?.finish?.('cancelled', { exitCode: EXIT_INTERRUPTED }); } catch { /* ignore */ }
    try { await activeRun.bridge?.close?.(); } catch { /* ignore */ }
    try { await activeRun.device?.close?.(); } catch { /* ignore */ }
  } finally {
    activeRuns.delete(activeRun);
    if (activeRun.lockKey) {
      try { releaseLock(WORKSPACE.lockRoot, activeRun.lockKey); } catch { /* ignore */ }
    }
  }
}

/**
 * 释放 cmdAsk 持有的 shared 读锁（若有）。
 * cmdAsk 不登记 activeRuns；fail() 同步退出与信号退出都须走这里，否则残留死 pid 锁文件。
 */
function releaseHeldSharedLock() {
  if (!heldSharedLock) return;
  try { releaseLock(heldSharedLock.root, heldSharedLock.serial, { mode: 'shared' }); } catch { /* ignore */ }
  heldSharedLock = null;
}

// 强制退出前的同步兜底：逐条释放已登记 run 的 runtime 锁。清理流程可能卡在设备/网络关闭，
// 用户第二次发信号时必须保证锁不残留（否则最长阻塞 10 分钟）。
function releaseActiveLocks() {
  for (const activeRun of activeRuns) {
    if (!activeRun.lockKey) continue;
    try { releaseLock(WORKSPACE.lockRoot, activeRun.lockKey); } catch { /* ignore */ }
  }
}

// 清理窗口内仍可能有其它设备组取到下一 case 的锁并登记；有界多轮排空，避免 process.exit
// 留下无人释放的新锁。
async function drainActiveRuns() {
  for (let round = 0; round < 3 && activeRuns.size > 0; round++) {
    for (const activeRun of [...activeRuns]) {
      await cleanupActiveRun(activeRun).catch(() => {});
    }
  }
}

/**
 * 进程级信号处理（§2.6.2 ④）：还原所有在册 run 的设备状态 + 释放锁，再退出。
 * 防重入（信号 + finally 双触发时只执行一次）。
 * @param {string} signalName 收到的信号名（SIGINT/SIGTERM）
 */
async function gracefulExit(signalName) {
  if (cleaningUp) {
    // 第二次信号：首次清理可能卡在设备关闭。先同步放锁再退出，避免锁残留。
    releaseActiveLocks();
    releaseHeldSharedLock();
    process.exit(EXIT_INTERRUPTED);
    return;
  }
  cleaningUp = true;
  console.error(`\n收到 ${signalName}，正在还原设备状态…`);
  try {
    await drainActiveRuns();
    try { await sharedBridgeRef?.close?.(); } catch { /* ignore */ }
  } finally {
    releaseActiveLocks();
    releaseHeldSharedLock();
    process.exit(EXIT_INTERRUPTED);
  }
}
process.once('SIGINT', () => gracefulExit('SIGINT'));
process.once('SIGTERM', () => gracefulExit('SIGTERM'));

// 崩溃兜底打印的原始堆栈可能夹带模型网关回写的内容；至少把环境里的密钥值替换掉。
function redactDiagnostics(text) {
  let out = String(text ?? '');
  const secret = process.env.ASK_MODEL_KEY;
  if (secret && secret.length > 0) out = out.split(secret).join('<已脱敏>');
  return out;
}

/**
 * 进程级崩溃兜底：unhandledRejection / uncaughtException 逃出 main().catch 时的最后出口。
 * 与 gracefulExit 共用防重入标记（崩溃 + 信号双触发只清理一次）；清理口径一致：
 * 还原在册 run 设备状态 → 关共享桥 → 释放 shared 读锁，再以环境错误码 2 退出。
 * 不做 restoreNetwork 之外的重试：程序错误后进程状态不可信，清完资源尽快退出。
 * @param {string} label 中文归因标签（打印用）
 * @param {unknown} reason 拒绝原因 / 未捕获异常
 */
async function crashExit(label, reason) {
  if (cleaningUp) {
    // 二次崩溃/信号：首次清理可能未完成，先同步放锁再退出。
    releaseActiveLocks();
    releaseHeldSharedLock();
    process.exit(EXIT_ENV_ERROR);
    return;
  }
  cleaningUp = true;
  const err = reason instanceof Error ? reason : new Error(String(reason));
  console.error(`\n${label}：${redactDiagnostics(err.stack || err.message)}`);
  try {
    await drainActiveRuns();
    try { await sharedBridgeRef?.close?.(); } catch { /* ignore */ }
  } finally {
    releaseActiveLocks();
    releaseHeldSharedLock();
    process.exit(EXIT_ENV_ERROR);
  }
}
// 事件回调不会接管 async 返回值：显式 void + catch，避免 crashExit 自身失败后
// 再产生 unhandledRejection（进程已在退出路径，兜底直接以环境错误码结束）。
process.on('unhandledRejection', (reason) => {
  void crashExit('未处理的 Promise 拒绝', reason).catch(() => process.exit(EXIT_ENV_ERROR));
});
process.on('uncaughtException', (err) => {
  void crashExit('未捕获异常', err).catch(() => process.exit(EXIT_ENV_ERROR));
});

/**
 * 同步报错退出：打印 Error 后尽力关闭共享桥、释放 shared 读锁，再以指定退出码结束进程。
 * fail 是同步函数、多处同步调用，而 MCP bridge.close 是 async：不 await，进程退出前尽力关闭
 * 共享桥子进程（不改成 async 以免波及全部调用方）；尽力关闭优于完全不关。
 * fail 同步 process.exit，Node 不展开调用栈、cmdAsk 的 finally 不会执行：取锁后若走到 fail
 * （createDevice 失败 / 缺模型配置等），必须在此主动释放 shared 读锁，否则残留死 pid 锁文件，
 * PID 复用时会被误判为存活 shared 而误拒 exclusive（最长 staleMs）。
 * @param {string} message 错误信息
 * @param {number} [exitCode=EXIT_ENV_ERROR] 退出码
 */
function fail(message, exitCode = EXIT_ENV_ERROR) {
  console.error(`Error: ${message}`);
  try { sharedBridgeRef?.close?.()?.catch?.(() => {}); } catch { /* ignore */ }
  // 同步 exit 前尽力发起设备关闭：至少让 uia2 session/adb forward 有机会被释放。
  for (const activeRun of activeRuns) {
    try {
      const closing = activeRun.device?.close?.();
      if (closing?.catch) closing.catch(() => {});
    } catch { /* ignore */ }
  }
  releaseHeldSharedLock();
  process.exit(exitCode);
}

// buildVlmLocate 已迁移至 src/vlm/locate-factory.js（顶部 import），三个调用点直接复用。
const usage = `omnipilot — 跨端场景测试 agent（当前支持：Android / Web / 微信小程序）

用法: omnipilot <command> [args] [flags]（短别名: op；子命令 ask 与命令名同名时以子命令优先）

子命令:
  run <file...>        执行 YAML 用例（--parallel N --devices a,b,c 批量并发）
  do "<task>"          自然语言任务（agent 自主决策）
  ask "<question>"     只读问答（读屏、查数据，不点击）
  data list|show|query|export|diff|clear   数据集操作
  lint <file...>       YAML 静态校验（--strict 把 warn 当 error）
  doctor               环境自检（--device / --model / --cache-report runs/x.json）
  mcp list|check|call  MCP 工具管理

全局参数:
  --device <serial>    Android 序列号、web 虚拟 serial（缺省 web），或小程序/WMPF cdp:host:port / host:port
  --platform <name>    目标平台（android / web / miniprogram / wmpf；覆盖 YAML 顶层 platform: 键；
                      web 用本机 Chrome/chromium，无需 adb 设备；doctor --device --platform web 可自检浏览器环境）
  --headed             web 平台有头浏览器（调试用；缺省 headless）
  --cdp <url>          web 平台接管既有 Chrome 的 CDP 地址（二期实现，当前响亮报错）
  --model-url/--model-key/--model-name/--model-family   覆盖 ASK_MODEL_* 环境变量
  --prompt <t> --prompt-file <f> --prompt-mode append|replace|none
  --vlm-locate         视觉定位兜底（run 默认启用；ask 需显式开启）
  --yes --timeout <sec> --fresh-locate --json --quiet --pregrant --clean-data
                      （--timeout：整 run 时间预算秒数；--clean-data：初始化时清空应用数据）
  --allow-coords      放行坐标步骤（tap: { x, y }）。默认禁止把坐标写进用例（项目裁定）；
                      用例顶层 allowCoords: true 等效，CLI 优先级更高
  --keep-images <n>   会话历史保留最近 n 张截图（默认 3；断言密集用例可设 2 省 token）
  --context-steps <n|all> 步骤上下文窗口：保留最近 n 步原文 + 整体描述（默认 3；all=全部保留；
                      优先级高于用例 YAML 顶层 context: 键）
  --events [stdout|stderr|file]  进度事件流（NDJSON，每行一个事件；缺省 stdout）。
                      供平台侧实时跟踪执行进度；事件只读，不含可写指令。
                      file 模式落 <工作区>/run/<runId>.events.jsonl。
                      与 --json 同开时自动改走 stderr（stdout 须保持纯 JSON）。
                      ⚠ 形如 --events <文件> 会把该值当模式解析并因非法而报错，
                      用例文件请写在 --events 之前（--events=stderr 是无歧义写法）
  会话保留: --keep(默认) --fresh --continue --session <file> --keep-data（历史 flag，当前 no-op）
`;

// —— 输出辅助 ——
/**
 * 双形态输出：--json 时打印结构化 JSON，否则打印人类可读文本（若提供）。
 * @param {object} flags CLI flags（读 json 位）
 * @param {*} data 结构化数据
 * @param {string} [human] 人类可读文本
 */
function out(flags, data, human) {
  if (flags.json) console.log(JSON.stringify(data, null, 2));
  else if (human !== undefined) console.log(human);
}

async function normalizeCommandPlatform(value) {
  const name = String(value || 'android').toLowerCase();
  const { resolvePlatform } = await import('../src/platform/index.js');
  return resolvePlatform(name).name;
}

// —— 默认设备（§13.3：--device 缺省取首个在线设备） ——
/**
 * 执行 adb devices，返回首个在线设备的序列号；adb 不可用/无设备时返回 null。
 * @returns {Promise<string|null>}
 */
async function firstOnlineSerial() {
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { stdout } = await promisify(execFile)(process.env.ASK_ADB || 'adb', ['devices'], { timeout: ADB_DEVICES_TIMEOUT_MS });
    const deviceLine = stdout.split('\n').map((line) => line.trim()).find((line, index) => index > 0 && line.endsWith('\tdevice'));
    return deviceLine ? deviceLine.split('\t')[0] : null;
  } catch {
    return null;
  }
}

/**
 * 用例文件路径解析：给定路径优先（cwd 相对/绝对），不存在依次回退
 * 工作区 case 目录 → 包内 cases/ 示例目录（全局安装时 `omnipilot run s1-hotlist.yaml` 随处可跑）。
 * @param {string} casePathArg 用户给定的用例路径
 * @returns {string} 解析后的绝对路径（都不存在时返回 direct，交给调用方报错并带上已尝试路径）
 */
function resolveCasePath(casePathArg) {
  const directPath = path.resolve(casePathArg);
  if (fs.existsSync(directPath)) return directPath;
  const workspacePath = path.join(WORKSPACE.caseDir, casePathArg);
  if (fs.existsSync(workspacePath)) return workspacePath;
  const packagedPath = path.join(PROJECT_ROOT, 'cases', casePathArg);
  if (fs.existsSync(packagedPath)) return packagedPath;
  return directPath; // 交给调用方报错，错误信息里带上已尝试路径
}

// —— 交互确认（§13.3：未 --yes 且 TTY 时写操作/MCP 需确认） ——
/**
 * 终端 y/N 交互确认：仅接受 y/yes（大小写不敏感）为确认。
 * @param {string} message 提示语
 * @returns {Promise<boolean>} 用户是否确认
 */
async function makeConfirm(message) {
  process.stdout.write(`${message} (y/N) `);
  const readline = await import('node:readline/promises');
  const readlineInterface = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await readlineInterface.question('')).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    readlineInterface.close();
  }
}

// —— 设备事实采集见 src/cli/device-facts.js ——

// —— 子命令实现 ——

/**
 * 装载用例：文件（.yaml/.yml）→ parseCaseText；纯文本 → caseFromText 单步 do。
 * 路径解析先按给定路径（cwd 相对），找不到再回退工作区 case 目录的同名文件。
 * 装载期告警（外部框架兼容提示：sleep 毫秒换算、被忽略的 timeout 等）直接 console.warn。
 * @param {string[]} targets 位置参数中的用例文件路径或任务文本
 * @param {object} flags CLI flags（读 allow-coords）
 * @returns {Promise<object[]>} 解析后的 case 对象数组
 */
async function loadCases(targets, flags) {
  const { parseCaseText, caseFromText } = await import('../src/session/case.js');
  const cases = [];
  for (const target of targets) {
    if (/\.(ya?ml)$/i.test(target)) {
      const resolvedPath = resolveCasePath(target);
      let caseText;
      try { caseText = fs.readFileSync(resolvedPath, 'utf8'); } catch { fail(`用例文件不可读：${target}（已尝试 ${resolvedPath}）`); }
      const parsedCase = parseCaseText(caseText, { source: target, allowCoords: flags['allow-coords'] ? true : null });
      // 装载期告警（外部框架兼容提示：sleep 毫秒换算、被忽略的 timeout 等）
      for (const warning of parsedCase.warnings || []) console.warn(`[warn] ${warning}`);
      cases.push(parsedCase);
    } else {
      cases.push(caseFromText(target, { source: target }));
    }
  }
  return cases;
}

/**
 * 设备分组（§13.2.1）：round-robin 分配用例到设备，组内串行、组间并发；同设备靠锁互斥。
 * aborted 按组隔离：环境错误（exitCode 2）/取锁失败只终止本组后续用例，不跨组传播。
 * @param {object[]} cases 已装载的用例
 * @param {string[]} serials 在线设备序列号清单
 * @returns {{serial: string, cases: object[], aborted: boolean}[]} 有用例的设备组（空组已滤除）
 */
function distributeCasesToDevices(cases, serials) {
  return distributeCasesToRuntimes(cases.map((caseObj) => ({ ...caseObj, platform: caseObj.platform || 'android' })), serials);
}

/**
 * 创建 cmdRun 级共享 MCP 桥（性能）：每条用例都重建连接会付 N 次 stdio 子进程冷启动
 * （1-5s/server + listTools）握手税。这里建一次、跨用例共享、收尾统一关。
 * 创建失败仅告警不阻断；成功后登记 sharedBridgeRef 供信号退出路径关闭。
 * @param {object} flags CLI flags（读 quiet 控制日志）
 * @returns {Promise<object|null>} MCP 桥实例；无配置或创建失败时为 null
 */
async function createSharedMcpBridge(flags) {
  try {
    const { loadMcpConfig } = await import('../src/mcp/config.js');
    const { createMcpBridge } = await import('../src/mcp/bridge.js');
    const mcpConfig = loadMcpConfig(path.join(PROJECT_ROOT, 'mcp.json'));
    if (!mcpConfig.missing && Object.keys(mcpConfig.servers).length) {
      const bridge = await createMcpBridge({ config: mcpConfig, logger: (message) => !flags.quiet && console.warn(message) });
      sharedBridgeRef = bridge; // 供信号退出路径关闭
      return bridge;
    }
  } catch (error) {
    console.warn(`[mcp] 桥创建失败（不阻断）：${error?.message ?? error}`);
  }
  return null;
}

/**
 * run/do 子命令：装载用例 → 设备解析（合并用例 platform）→ 设备分组 → 共享 MCP 桥
 * → 组间按 --parallel N 限流并发执行 → 汇总退出码。
 * @param {{positional: string[], flags: object}} args 解析后的 CLI 参数
 * @returns {Promise<number>} 退出码（任一环境错误 2 > 任一断言失败 1 > 全通过 0）
 */
async function cmdRun({ positional, flags }) {
  const targets = positional.filter((argument) => !argument.startsWith('-'));
  if (!targets.length) fail('run 需要至少一个用例文件或任务文本');
  const parallelCount = Number(flags.parallel || 1);

  // B1：先装载用例再解析设备——YAML 顶层 platform: web 须参与设备解析
  // （旧顺序先 resolveSerials 只认 CLI flag，web 用例不传 --platform 且无安卓设备时误 exit 2）。
  // 设备清单在最终生效平台解析后获取；CLI 覆盖优先，多平台混跑在下方拒绝。
  const cases = await loadCases(targets, flags);
  const { resolvePlatform } = await import('../src/platform/index.js');
  for (const caseObj of cases) {
    caseObj.platform = String(flags.platform || caseObj.platform || 'android').toLowerCase();
    try { resolvePlatform(caseObj.platform); }
    catch (error) { fail(error.message); }
  }
  // 设备清单在最终生效平台解析后获取；CLI 覆盖优先，多平台混跑拒绝。
  const distinctPlatforms = new Set(cases.map((caseObj) => caseObj.platform));
  if (distinctPlatforms.size > 1) fail('单次 run 不支持混合平台用例，请按平台分别执行');
  const platformName = cases[0]?.platform || String(flags.platform || 'android').toLowerCase();

  // web 平台首期单实例（设计 §3.1/§7）：多 context 并发未实现，响亮报错不静默起多浏览器。
  if (platformName === 'web' && parallelCount > 1) {
    fail(`web 平台暂不支持 --parallel ${parallelCount}（首期单浏览器实例；多 context 并发二期交付）`);
  }

  let serials;
  try {
    serials = (await resolveSerials(flags, { platform: platformName, firstOnlineSerial }))
      .map((serial) => describeRuntime(platformName, serial).serial);
  } catch (error) { fail(error.message); }
  if (!serials.length) fail(noSerialMessage(platformName));
  const activeGroups = distributeCasesToDevices(cases, serials);
  // 小程序并发上限按「规范化 runtime 数」校验（与 README/用户裁定一致），而不是「凑巧有用例的
  // 分组数」：两个不同端点即使本次只有一条 case，也代表两个可独占 runtime。Android 保持原
  // serial 数口径不变。
  const miniprogramRuntimeCount = platformName === 'miniprogram'
    ? new Set(serials.map((serial) => describeRuntime(platformName, serial).runtimeKey)).size
    : 0;
  const resourceCount = platformName === 'miniprogram' ? miniprogramRuntimeCount : serials.length;
  if (parallelCount > resourceCount) {
    const resourceLabel = platformName === 'miniprogram' ? '个独立 runtime' : '台设备';
    fail(`--parallel ${parallelCount} 需要 ${parallelCount} ${resourceLabel}，当前仅 ${resourceCount} ${resourceLabel}`);
  }

  // 平台在设备发现前已统一写入 caseObj，此处不再重复校验。
  const sharedBridge = await createSharedMcpBridge(flags);

  let results = [];
  try {
    // B4：按 parallelCount 限流并发组数；S6：每组独立 catch，单组异常不中断其它组。
    results = await runGroupsWithLimit(activeGroups, parallelCount, flags, sharedBridge, {
      lockRoot: WORKSPACE.lockRoot,
      acquireLock,
      releaseLock,
      runOne,
      isShuttingDown: () => cleaningUp,
    });
  } finally {
    try { await sharedBridge?.close?.(); } catch { /* ignore */ }
  }
  // --events=stdout 时 NDJSON 独占 stdout，汇总行同样不得混入。
  let eventModeForOutput = null;
  try { eventModeForOutput = resolveEventMode(flags); } catch { /* runOne 会响亮报错，此处只管输出抑制 */ }
  if (!flags.quiet && !flags.json && eventModeForOutput !== 'stdout' && parallelCount > 1) {
    for (const result of results) console.log(`run ${result.case} → exit ${result.exitCode}${result.skipped ? '（已跳过）' : ''}`);
  }
  if (results.some((result) => result.exitCode === EXIT_ENV_ERROR)) return EXIT_ENV_ERROR;
  const hasCaseFailure = results.some((result) => result.exitCode === EXIT_CASE_FAIL);
  return hasCaseFailure ? EXIT_CASE_FAIL : EXIT_PASS;
}

/**
 * 组间限流并发调度（B4）：最多 limit 个 worker 同时从游标取组执行，组内仍串行。
 * S6：每组包 catch——runDeviceGroup 外抛的异常转为本组全部用例的 error 结果，
 * 不影响其它组继续执行；所有组跑完后统一返回扁平结果（顺序按组序稳定）。
 * @param {{serial: string, cases: object[], aborted: boolean}[]} groups 设备组
 * @param {number} limit 最大并发组数（--parallel N）
 * @param {object} flags CLI flags
 * @param {object|null} sharedBridge cmdRun 级共享 MCP 桥
 * @returns {Promise<object[]>} 全部组的用例结果（扁平）
 */
async function runGroupsWithLimit(groups, limit, flags, sharedBridge, runOpts = null) {
  const resultsByGroup = new Array(groups.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < groups.length) {
      const index = nextIndex++;
      const group = groups[index];
      try {
        resultsByGroup[index] = await runDeviceGroup(group, flags, sharedBridge, runOpts);
      } catch (error) {
        // S6：单组未捕获异常不外抛（否则 Promise.all 立即 reject 杀其它在跑组）。
        // 本组全部用例记环境错误；锁释放由 runDeviceGroup 的 finally 保证。
        console.error(`[run] 设备组 ${group.runtimeKey ?? group.serial} 执行异常：${error?.message ?? error}`);
        resultsByGroup[index] = group.cases.map((caseObj) => ({
          case: caseObj.name, exitCode: EXIT_ENV_ERROR, error: String(error?.message ?? error),
        }));
      }
    }
  };
  const workerCount = Math.max(1, Math.min(limit, groups.length));
  await Promise.all(Array.from({ length: workerCount }, worker));
  return resultsByGroup.flat();
}

/**
 * 从 CLI flags 构建 run 级执行选项与整 run 截止时间。
 * timeoutMs：整 run 时间预算（cases/README："整 run 时长由 --timeout 控制"），runDeadline 在
 * 主循环/马拉松/空轮重试各处生效。缺省 0 = 不限（兼容未传 flag 的既有调用），传了才生效。
 * @param {object} flags CLI flags
 * @returns {{opts: object, runDeadline: number}} opts 供 createRunContext；runDeadline 为 0 表示不限
 */
function buildRunOptions(flags, caseObj = null) {
  const opts = {
    yes: !!flags.yes,
    timeoutMs: flags.timeout != null ? Number(flags.timeout) * 1000 : 0,
    vlmLocate: !!flags['vlm-locate'],
    freshLocate: !!flags['fresh-locate'],
    // 平台优先级：CLI --platform > YAML 顶层 platform: > android（向后兼容）。
    // createRunContext 内 resolvePlatform 校验合法性，未知平台响亮报错。
    platform: flags.platform || caseObj?.platform || 'android',
  };
  const runDeadline = opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : 0;
  return { opts, runDeadline };
}

/**
 * 连接目标设备，按 case 隔离诊断快照目录：避免 workspace 级共享导致长马拉松后上限静默失效，
 * 也避免 --parallel 多 run 并发计数竞态。caseName sanitize 防路径注入。
 * 连接失败打印错误并返回 null（调用方以退出码 2 结束本条用例）。
 * @param {object} caseObj 用例对象（取 name 生成 slug、platform 选设备实现）
 * @param {string} serial 设备序列号
 * @param {object} flags CLI flags（--platform 覆盖 YAML）
 * @returns {Promise<object|null>} 设备实例；连接失败为 null
 */
async function assembleDevice(caseObj, serial, flags = {}) {
  const { createDevice } = await import('../src/device/index.js');
  const caseSlug = String(caseObj.name ?? 'unknown').replace(/[^a-zA-Z0-9一-鿿_-]/g, '_').slice(0, CASE_SLUG_MAX_LENGTH);
  const platform = flags.platform || caseObj.platform || 'android';
  // web 浏览器选项透传（设计 §4.4 cdp 留缝需要 CLI 入口）：--headed 调试、--cdp <url> 二期接管。
  const webOpts = String(platform).toLowerCase() === 'web'
    ? { headless: flags.headed !== true, ...(flags.cdp ? { mode: 'cdp', cdpUrl: String(flags.cdp) } : {}) }
    : {};
  try {
    return await createDevice({ platform, serial, probeFile: WORKSPACE.probeFile, missDumpDir: path.join(WORKSPACE.runDir, 'locate-miss', caseSlug), ...webOpts });
  } catch (error) {
    console.error(`设备连接失败（${serial}）：${error.message}`);
    return null;
  }
}

/**
 * 解析 --events flag → 事件模式；未开启返回 null。
 * 裸 --events（true）按 stdout 处理；与 --json 同开时自动改走 stderr——
 * stdout 须保持纯 JSON（终态 JSON 是既有契约，事件不得污染）。
 * @param {object} flags CLI flags（读 events / json 位）
 * @returns {string|null} stdout | stderr | file；未开启为 null
 * @throws {Error} 模式非法时响亮报错（静默退化会让平台以为事件流开了，实际一条都没收到）
 */
function resolveEventMode(flags) {
  const raw = flags.events;
  if (raw === undefined || raw === false) return null;
  // 裸 --events 解析为 true；--events=<值> / --events <值> 解析为字符串
  const mode = raw === true ? 'stdout' : String(raw);
  if (!['stdout', 'stderr', 'file'].includes(mode)) {
    throw new Error(`--events 模式非法："${mode}"（可选 stdout / stderr / file；用例文件请写在 --events 之前，或用 --events=<模式> 无歧义写法）`);
  }
  // stdout 已被 --json 的终态 JSON 占用，事件让到 stderr
  if (mode === 'stdout' && flags.json) return 'stderr';
  return mode;
}

/**
 * 创建运行记录器（RunRecorder）：run.json / HTML 报告落工作区对应目录。
 * @param {object} caseObj 用例对象
 * @param {object} device 已连接的设备
 * @param {object} modelConfig 模型配置（family/name/url 摘要入档）
 * @param {string|null} eventMode 事件模式（resolveEventMode 产物）；null = 不发事件
 * @returns {Promise<object>} RunRecorder 实例
 */
async function assembleRecorder(caseObj, device, modelConfig, eventMode = null) {
  const { RunRecorder } = await import('../src/recorder/index.js');
  const { baseUrlHash: hashUrl } = await import('../src/session/model.js');
  const { buildCaseSnapshot } = await import('../src/session/case-snapshot.js');
  const { createEventSink } = await import('../src/recorder/events.js');
  return new RunRecorder({
    runsDir: WORKSPACE.runDir,
    reportDir: WORKSPACE.reportDir,   // HTML 报告落 <instance>/report/（与布局承诺一致）
    caseName: caseObj.name,
    // 用例身份快照：让 run.json 自证「跑的是哪版用例」，平台据此比对报告与当前用例。
    caseSnapshot: buildCaseSnapshot(caseObj),
    // 事件流工厂：runId 由 recorder 构造内生成，file 模式路径依赖它，故传工厂而非实例。
    eventSinkFactory: eventMode
      ? (runId) => createEventSink({ mode: eventMode === 'file' ? 'jsonl-file' : `ndjson-${eventMode}`, filePath: path.join(WORKSPACE.runDir, `${runId}.events.jsonl`) })
      : null,
    device,
    model: { family: modelConfig.family || 'unknown', name: modelConfig.name || 'unknown', baseUrlHash: modelConfig.url ? hashUrl(modelConfig.url) : '' },
  });
}

/**
 * 解析本 run 的 MCP 桥：复用 cmdRun 级共享桥（跨用例免重复握手）；未注入时退回自建
 * （兼容 do/ask 直调）。共享桥由 cmdRun 收尾关闭，runOne 不得关（ownedBridge 为 null）。
 * @param {object|null} sharedBridge cmdRun 级共享桥
 * @param {object} flags CLI flags（读 quiet 控制日志）
 * @returns {Promise<{bridge: object|null, ownedBridge: object|null}>} bridge 挂到 ctx.mcp；
 *          ownedBridge 仅自建时非空，供 runHandle 登记与 finally 关闭
 */
async function resolveRunMcpBridge(sharedBridge, flags) {
  if (sharedBridge) return { bridge: sharedBridge, ownedBridge: null };
  const { loadMcpConfig } = await import('../src/mcp/config.js');
  const { createMcpBridge } = await import('../src/mcp/bridge.js');
  const mcpConfig = loadMcpConfig(path.join(PROJECT_ROOT, 'mcp.json'));
  if (!mcpConfig.missing && Object.keys(mcpConfig.servers).length) {
    const bridge = await createMcpBridge({ config: mcpConfig, logger: (message) => !flags.quiet && console.warn(message) });
    return { bridge, ownedBridge: bridge };
  }
  return { bridge: null, ownedBridge: null };
}

/**
 * 目标包名解析（单一真源）：YAML targetPackage > ASK_APP_PACKAGE > launch 步 appId > 正则兜底。
 * pregrant / initializeApp / collectAppVersion 三处统一复用，避免逻辑漂移。
 * @param {object} caseObj 用例对象
 * @returns {string|null} 包名或 null
 */
function resolveTargetPackage(caseObj) {
  if (caseObj.targetPackage) return String(caseObj.targetPackage);
  if (process.env.ASK_APP_PACKAGE) return process.env.ASK_APP_PACKAGE;
  const launchStep = (caseObj.steps || []).find((step) => step.type === 'launch' && (step.appId || step.text));
  if (launchStep) return String(launchStep.appId || launchStep.text).split('/')[0];
  const caseText = JSON.stringify(caseObj.steps || []);
  const inferred = (caseText.match(/com\.[a-zA-Z][\w]*(?:\.[\w]+)+/) || [])[0] || null;
  if (inferred) console.warn(`[warn] 未声明 targetPackage，从步骤文本提取到 "${inferred}"（可能误中；建议用例顶层声明 targetPackage 或设置 ASK_APP_PACKAGE）`);
  return inferred;
}

/**
 * preflight 预授权（§2.7.2 一层）：**默认关闭**，`--pregrant` 显式开启。
 * `pm grant` 会杀掉**正在运行**的 App，部分 App（如掘金）批量授权后启动即崩溃
 * （logcat: Application Error ... / Process has died）。故默认不启用；确需消灭授权框时
 * 用 --pregrant（并先停止 App）。任何失败均不阻断用例执行。
 * 目标包名解析：顶层 targetPackage > launch 步 appId > 正则兜底（断言/URL 里任何
 * com.* 都可能抢先误中；兜底命中时显式 warn 提示声明）。
 * @param {object} caseObj 用例对象
 * @param {object} device 已连接的设备
 * @param {object} flags CLI flags（读 pregrant）
 * @param {object|string|null} [platform] 平台包或平台名（runOne 传 ctx.platform；缺省 android）。
 *   注意：本函数作用域内没有 ctx（ctx 是 runOne 局部变量），平台必须由调用点显式传入。
 */
async function applyPregrant(caseObj, device, flags, platform = null) {
  if (flags.pregrant !== true) return;
  try {
    const packageName = resolveTargetPackage(caseObj);
    if (packageName) {
      const { pregrantPackage } = await import('../src/cli/pregrant.js');
      // terminate 内含 assertSafePackage：非法包名抛错时不再吞掉后继续 grant，
      // 显式告警并跳过整段预授权（否则会对着一个未停止/非法的包执行 pm grant）。
      let terminated = true;
      try { await device.terminate(packageName); }
      catch (error) { console.warn(`[pregrant] 终止 ${packageName} 失败（${error.message}），跳过预授权`); terminated = false; }
      if (terminated) {
        const pregrantResult = await pregrantPackage(device, packageName, platform ?? 'android');
        if (pregrantResult.granted.length) console.warn(`[preflight] 预授权 ${pregrantResult.granted.length} 项（已先停止 App）：${pregrantResult.granted.join(', ')}`);
        else if (pregrantResult.failed.length) console.warn(`[preflight] 预授权 ${pregrantResult.failed.length} 项失败（不阻断）`);
      }
    }
  } catch { /* 预授权失败不阻断 */ }
}

/**
 * plan-cache 跨设备/跨版本失效键：采一次目标 App 的 versionName。
 * 目标包来源与 pregrant 一致（顶层 targetPackage > launch 步 appId）；无目标包时
 * 不查设备、appVersion=null（planKey 缺省 'unknown'）。采集失败一律降级为 null。
 * @param {object} caseObj 用例对象
 * @param {object} device 已连接的设备
 * @param {object|string|null} [platform] 平台包或平台名（缺省 android）：非 android 平台无
 *   packageVersion/dumpsys 语义（web 目标是 URL），直接返回 null 不触碰设备。
 * @returns {Promise<string|null>} 目标 App 版本号
 */
async function collectAppVersion(caseObj, device, platform = null) {
  const platformName = typeof platform === 'object' && platform !== null ? platform.name : (platform ?? 'android');
  if (platformName !== 'android') return null;
  const targetPackage = resolveTargetPackage(caseObj);
  return targetPackage
    ? await device.packageVersion(targetPackage).catch(() => null)
    : null;
}

/**
 * 会话保留策略（§9.1）：secret 类静态预扫 + 运行期兜底删除。
 * 步骤文本含 secret_get/sms_read 时强制 fresh（forcedBySecret 时打印原因）。
 * @param {object} caseObj 用例对象
 * @param {object} flags CLI flags（fresh/continue/session/keep）
 * @returns {Promise<{persist: object, sessionManager: object}>} persist 供运行期兜底判断
 */
async function assembleSessionPersistence(caseObj, flags) {
  const { resolveStrategy, createSessionManager } = await import('../src/session/persist.js');
  const secretMentioned = /secret_get|sms_read/.test(JSON.stringify(caseObj.steps || []));
  const persist = resolveStrategy({ fresh: !!flags.fresh, cont: !!flags.continue, session: flags.session, keep: flags.keep === undefined ? true : !!flags.keep, hasSecretCalls: secretMentioned });
  if (persist.forcedBySecret) console.warn(persist.reason);
  const sessionManager = await createSessionManager({ strategy: persist.strategy, sessionFile: flags.session, cwd: PROJECT_ROOT });
  return { persist, sessionManager };
}

/**
 * 装配模型 + 小模型客户端（ai 提取 / VLM 兜底共用），并把 chat/vlm/modelCfg 注入 ctx。
 * --vlm-locate：把 chat 客户端包装成视觉定位函数注入 locate 策略链第 5 环（§5.1）。
 * 视觉定位默认启用：引擎定位 MISS 时做确定性视觉接地（截图→坐标→tap），不耗 agent 轮。
 * @param {object} ctx 运行上下文
 * @param {object} modelConfig 已通过完整性校验的模型配置
 * @returns {Promise<{model: object|null, modelRuntime: object|null}>}
 */
async function assembleModelClient(ctx, modelConfig) {
  const { createModel } = await import('../src/session/model.js');
  const { createChatClient } = await import('../src/tools/ai.js');
  if (!modelConfig.url || !modelConfig.key) return { model: null, modelRuntime: null };
  const built = await createModel(modelConfig);
  // transcript 落盘：本 run 的每次小模型/VLM 请求响应写 <runDir>/transcript.jsonl，run 结束保留供排查
  let transcriptWriter = null;
  if (ctx.recorder?.dir) {
    try {
      const { createTranscriptWriter } = await import('../src/recorder/transcript.js');
      transcriptWriter = createTranscriptWriter(ctx.recorder.dir);
    } catch { /* transcript 初始化失败不阻断用例 */ }
  }
  // recorder：小模型/VLM 调用的往返耗时记账（报告「模型往返」的数据源）；ask 只读路径无 recorder
  ctx.chat = createChatClient({ url: modelConfig.url, key: modelConfig.key, model: modelConfig.name, transcriptWriter, recorder: ctx.recorder });
  ctx._transcriptWriter = transcriptWriter; // assembleAgentSession 订阅 agent 主循环用
  ctx.modelCfg = modelConfig; // 视觉作答（tap_each_row 缺省形态）需要坐标族
  ctx.vlm = await buildVlmLocate(ctx, modelConfig);
  return { model: built.model, modelRuntime: built.modelRuntime };
}

/**
 * 设备事实采集（L2 占位符填充）+ 启动自检（§2.6.2 ⑤）。
 * 采集失败降级为 null（不传 facts）。上次 run 可能没还原干净：仅当设备支持 net 时才检查，
 * 避免噪音；复用 facts 已采的 netProfile（避免重复查一次 netStatus）。
 * @param {object} device 已连接的设备
 * @param {string} serial 设备序列号
 * @returns {Promise<object|null>} 设备事实；采集失败为 null
 */
async function collectFactsAndSelfCheck(device, serial, platform = null) {
  let deviceFacts = null;
  try { deviceFacts = await collectDeviceFacts(device, { serial, platform }); } catch { /* 降级 */ }
  if (deviceFacts && deviceFacts.netSupported === true) {
    try {
      const netProfile = deviceFacts.netProfile ?? null;
      if (netProfile && netProfile !== 'off' && netProfile !== 'unknown') {
        console.warn(`[warn] 设备网络档位为 ${netProfile}（上次 run 未还原？），已自动恢复为 off`);
        await device.netSetProfile('off');
      }
    } catch { /* 自检失败不阻断 */ }
  }
  return deviceFacts;
}

/**
 * 装配三层提示词（§6）+ agent 会话 + 工具表 + 上下文治理后端 + 动作计划缓存。
 * 工具实例只建一次（性能+一致性）：建两套会让 screen_diff 的基线 hash 等闭包状态分裂成两份。
 * 同一数组同时给 agent 与引擎直执行；buildTools 只含契约工具（25 个），引擎专用工具
 * （point_tap）不进模型面——模型仍被禁止给像素坐标（DESIGN.md:978 禁裸坐标约束）。
 * @param {object} params 装配所需上下文
 * @param {object} params.ctx 运行上下文
 * @param {object} params.flags CLI flags（prompt/prompt-file/prompt-mode）
 * @param {object|null} params.deviceFacts 设备事实（L2 占位符）
 * @param {object} params.sessionManager 会话持久化管理器
 * @param {object|null} params.model 模型实例
 * @param {object|null} params.modelRuntime 模型运行时
 * @returns {Promise<{session: object, toolMap: Map<string, object>, governor: object, planCache: object}>}
 */
async function assembleAgentSession({ ctx, flags, deviceFacts, sessionManager, model, modelRuntime }) {
  const { assemblePrompt } = await import('../src/session/prompt.js');
  const { createAskSession } = await import('../src/session/create.js');
  const { buildTools, buildEngineTools, visibleToolsForPlatform } = await import('../src/tools/index.js');

  const prompt = assemblePrompt({
    mode: flags['prompt-mode'] || 'append',
    prompt: flags.prompt || '',
    promptFile: flags['prompt-file'] || '',
    projectRoot: PROJECT_ROOT,
    facts: deviceFacts,
    platform: ctx.platform, // L2 按平台包选（android/web/…），与设备实现同源
  });
  for (const warning of prompt.warnings) console.warn(`[warn] ${warning}`);
  // 三层提示词装配证据落 run.json（contextLayers 恒空修复）：assemblePrompt 已算出各层
  // 名称与字符数，此前只取 systemPrompt/warnings 把它丢了。赋值时机：recorder 在本函数
  // 调用前（runOne 装配段）创建，此处远早于 runCaseLoop/finish，不在收尾窗口内。
  // ask 只读路径无 recorder（ctx.recorder=null），可选调用天然跳过。
  ctx.recorder?.setContextLayers?.(prompt.contextLayers);

  const runTools = buildTools(ctx);
  const session = await createAskSession(ctx, {
    systemPrompt: prompt.systemPrompt,
    sessionManager,
    model,
    modelRuntime,
    // 模型工具面按平台裁剪：该平台上调用必然失败或明确不支持的工具不放进工具面
    // （web 的 net_profile/sms_read，wmpf 的 launch/terminate/net_profile/sms_read 等）。
    // toolMap（引擎直执行与计划回放用）仍保留全部工具，见下方。
    tools: visibleToolsForPlatform(runTools, ctx.platform?.name),
  });
  // agent 主循环 transcript：订阅 session 事件，每轮 assistant 回复写 transcript.jsonl
  if (ctx._transcriptWriter) {
    try {
      const { subscribeAgentTranscript } = await import('../src/recorder/transcript.js');
      subscribeAgentTranscript(session, ctx._transcriptWriter, ctx);
    } catch { /* 订阅失败不阻断用例 */ }
  }
  // 模型往返耗时记账：agent 每轮 message_end 的 durationMs → recorder（steps[].modelMs 与
  // modelStats，报告「模型往返」的数据源）。与上面的 transcript 订阅相互独立——transcript
  // 只在有 writer 时落盘，记账只要有 recorder 就要接；ask 只读路径无 recorder，天然跳过。
  if (ctx.recorder) {
    try {
      const { subscribeModelTurns } = await import('../src/recorder/transcript.js');
      subscribeModelTurns(session, ctx.recorder);
    } catch { /* 订阅失败不阻断用例 */ }
  }
  // 动作后观察的批次信息：每轮 message_end 记下本轮工具调用清单（同批只给最后一个会附图的
  // 调用附图），并清掉上一批的 final 命中标记。订阅失败不阻断用例。
  try {
    const { subscribeTurnToolCalls } = await import('../src/session/run-loop-helpers.js');
    subscribeTurnToolCalls(session, ctx);
  } catch { /* 订阅失败不阻断用例 */ }
  // 上下文治理执行后端：四道治理经 appendContextEdit 对实际请求生效，
  // 持久化历史保留原文（append-only）。原地改写 state.messages 会被 SDK
  // 请求前投影重建覆盖，治理到不了模型——governor 是唯一执行路径。
  const governor = createContextGovernor({ sessionManager });

  // 引擎直执行步骤用：工具名 → 工具。契约工具与引擎专用工具（point_tap）合并，
  // 使 buildToolCall 产出的坐标调用也能命中有记账包装的实例。
  const toolMap = new Map([...runTools, ...buildEngineTools(ctx)].map((tool) => [tool.name, tool]));

  // —— 动作计划缓存（重复执行 0 模型往返）——
  // 只建缓存实例；工具调用记账包装与 planKey 构造已下沉到 runCaseLoop（toolMap 与
  // session 共享实例，run-loop 内就地包装 execute 即可记录模型路径的调用序列）。
  const planCache = createPlanCache(WORKSPACE.stateDir);
  return { session, toolMap, governor, planCache };
}

/**
 * 运行收尾：secret 兜底删会话文件 → recorder 终态落盘 → 人类可读/JSON 输出 → 映射退出码。
 * 网络还原不在此处（已移至 runOne 的 finally，保证异常/中断路径也执行，§2.6.2 ①）。
 * @param {object} params 收尾所需上下文
 * @returns {number} 退出码（pass 0 / fail 1 / 其他 2）
 */
async function finalizeRun({ ctx, session, recorder, persist, status, caseObj, flags }) {
  // 运行期兜底：secret 类调用发生过 → 会话文件不得留盘（§9.1 例外）
  if (ctx.secretCalls.length > 0 && persist.strategy !== 'fresh' && session.sessionFile) {
    try { fs.rmSync(session.sessionFile, { force: true }); console.warn('检测到 secret_get/sms_read 调用，已删除会话文件（凭据不落盘）'); } catch { /* ignore */ }
  }
  // transcript 同口径：含凭据的模型交互记录不得留盘（P0-2 安全修复）
  if (ctx.secretCalls.length > 0 && ctx.recorder?.dir) {
    try { const { removeTranscript } = await import('../src/recorder/transcript.js'); removeTranscript(ctx.recorder.dir); } catch { /* ignore */ }
  }
  recorder.setEngineLog(ctx.engineLog); // 引擎步记录落 run.json（失败排查依据）
  await recorder.finish(status === 'pass' ? 'pass' : status, { exitCode: status === 'pass' ? EXIT_PASS : status === 'fail' ? EXIT_CASE_FAIL : EXIT_ENV_ERROR });
  session.dispose?.();
  // --json 时 stdout 只输出下方结构化 JSON，人读终态行不得混入。
  if (!flags.quiet && !flags.json) {
    const htmlPath = recorder.htmlPath;
    console.log(
      `run ${caseObj.name} → ${status}（报告: ${htmlPath ?? recorder.jsonPath}${htmlPath ? '；数据: ' + recorder.jsonPath : ''}）`,
    );
  }
  if (flags.json) {
    out(flags, {
      case: caseObj.name,
      status,
      runId: recorder.runId,
      report: recorder.htmlPath ?? recorder.jsonPath,
      data: recorder.jsonPath,
    });
  }
  return status === 'pass' ? EXIT_PASS : status === 'fail' ? EXIT_CASE_FAIL : EXIT_ENV_ERROR;
}

/**
 * runOne 的 finally 清理：网络还原（§2.6.2 ① + ③，无条件执行，失败要 warn + 记 rollback，
 * 不静默）→ 坐标缓存攒批 flush（run 中途抛错也要排空，否则去抖 timer 被 process.exit 掐掉，
 * pending 缓存行丢失）→ 关本 run 自建桥（共享桥由 cmdRun 收尾统一关闭）→ 关设备 → 注销在册记录。
 * @param {object} params 清理所需上下文（ctx/runHandle 可能为 null：装配早期失败）
 */
async function cleanupRun(runHandle) {
  if (!runHandle) return;
  try {
    try {
      const { restoreNetwork } = await import('../src/state-mutations.js');
      const restoreResult = await restoreNetwork(runHandle.device, runHandle.ctx ?? { stateMutations: [] });
      if (restoreResult && restoreResult.ok === false) {
        console.error(`[warn] 网络还原失败：设备可能仍处于异常档位，需人工恢复（${restoreResult.error}）`);
        try { runHandle.ctx?.recorder?.addRollback?.({ stepIndex: null, reason: '网络还原失败', recovered: false }); } catch { /* ignore */ }
      }
    } catch (error) {
      console.error(`[warn] 网络还原异常：${error?.message ?? error}`);
    }
    try { await runHandle.ctx?.locateWithCache?.flush?.(); } catch { /* 缓存 flush 失败不阻断收尾 */ }
    try { await runHandle.session?.dispose?.(); } catch { /* ignore */ }
    // 只关本 run 自建的桥；cmdRun 级共享桥由其收尾统一关闭（runHandle.bridge 为 null）
    try { await runHandle.bridge?.close?.(); } catch { /* ignore */ }
    try { await runHandle.device?.close?.(); } catch { /* ignore */ }
  } finally {
    // 正常收尾只注销在册记录，不在这里放锁：runDeviceGroup 是锁的唯一正常释放者，
    // 避免同 runtime 下一 worker 已取锁后被上一 worker 的迟到清理误删。
    activeRuns.delete(runHandle);
  }
}

// 单条用例执行：锁 → createDevice → RunRecorder → createAskSession → 逐步 prompt → finish
/**
 * 单条用例执行的装配编排：设备/记录器/上下文/MCP/预授权/会话策略/模型/提示词逐项装配后，
 * 把循环编排交给 runCaseLoop；本函数只保留收尾（finalizeRun）与
 * finally 的设备还原（cleanupRun）。status 由 runCaseLoop 判定（断言失败 > 引擎失败 > timeout/error）。
 * @param {object} caseObj 用例对象
 * @param {{flags: object, serial: string, bridge?: object|null}} params 执行参数
 * @returns {Promise<number>} 退出码（0 通过 / 1 断言失败 / 2 环境错误）
 */
async function runOne(caseObj, { flags, serial, bridge: sharedBridge = null, runtimeKey = null }) {
  // runDeviceGroup 已取锁；设备创建前即登记，信号/未捕获异常在任意装配阶段都能找到同一记录。
  const runHandle = { ctx: null, device: null, bridge: null, session: null, serial, lockKey: runtimeKey ?? serial };
  activeRuns.add(runHandle);
  try {
    const { openDataset } = await import('../src/store/dataset.js');
    const { createRunContext } = await import('../src/session/create.js');
    const { resolveModelConfig } = await import('../src/session/model.js');
    const { opts, runDeadline } = buildRunOptions(flags, caseObj);

    // 事件模式在连设备之前校验：非法模式要早失败，不能等跑完才暴露
    // （静默退化成无事件会让平台误以为事件流开了，实际一条都没收到）。
    let eventMode;
    try {
      eventMode = resolveEventMode(flags);
    } catch (e) {
      console.error(String(e?.message ?? e));
      return EXIT_ENV_ERROR;
    }

    runHandle.device = await assembleDevice(caseObj, serial, flags);
    if (!runHandle.device) return EXIT_ENV_ERROR;
    const modelConfig = resolveModelConfig(flags);
    // 配置缺失早失败：若继续跑完整条用例只打一条 warn，会浪费真机时间且
    // agent 轮全程无模型可用。缺 url/key/name 任一即退出码 2（环境/配置错误）。
    if (!modelConfig.url || !modelConfig.key || !modelConfig.name) {
      console.error('模型配置缺失：需 ASK_MODEL_URL / ASK_MODEL_KEY / ASK_MODEL_NAME（或用 --model-* 覆盖）；可复制 .env.example 为 .env 后由 CLI 自动加载');
      return EXIT_ENV_ERROR;
    }
    const store = openDataset({ dataDir: WORKSPACE.datasetDir });
    runHandle.recorder = await assembleRecorder(caseObj, runHandle.device, modelConfig, eventMode);
    const ctx = createRunContext({ device: runHandle.device, recorder: runHandle.recorder, store, opts });
    runHandle.ctx = ctx;
    ctx.stateDir = WORKSPACE.stateDir;
    ctx.runStartMs = Date.now();
    if (!opts.yes && process.stdin.isTTY) ctx.confirm = makeConfirm; // 交互确认钩子（§13.3）

    const { bridge, ownedBridge } = await resolveRunMcpBridge(sharedBridge, flags);
    if (bridge) ctx.mcp = bridge;
    runHandle.bridge = ownedBridge; // 共享桥时为 null：由 cmdRun 收尾关闭，runOne 不得关

    await applyPregrant(caseObj, runHandle.device, flags, ctx.platform);

    // APP 初始化仅适用于 Android；小程序首页恢复由显式 launch 页面路径步骤负责。
    const initPackageName = ctx.platform?.name === 'android' ? resolveTargetPackage(caseObj) : null;
    if (initPackageName) {
      const { initializeApp } = await import('../src/device/android/app-init.js');
      const appInitConfig = caseObj.appInit || {};
      const shouldClearData = flags['clean-data'] === true || appInitConfig.clearData === true;
      const initResult = await initializeApp(runHandle.device, {
        packageName: initPackageName,
        clearData: shouldClearData,
        launchWaitMs: appInitConfig.launchWaitMs,
        resetAccessibility: () => runHandle.device.resetUia2(),
        dismissPopups: async () => {
          const { cleanLaunchPopups } = await import('../src/tools/action.js');
          await cleanLaunchPopups(ctx, runHandle.device);
        },
      });
      if (!initResult.ok) {
        console.warn(`[app-init] 初始化失败: ${initResult.error}（继续执行用例）`);
      } else if (!flags.quiet && !flags.json && eventMode !== 'stdout') {
        // --json / --events=stdout 时人读初始化完成行不得混入 stdout。
        console.log(`[app-init] ${initPackageName} 初始化完成 (${initResult.steps.join(' → ')})`);
      }
    }

    ctx.appVersion = await collectAppVersion(caseObj, runHandle.device, ctx.platform);

    const { persist, sessionManager } = await assembleSessionPersistence(caseObj, flags);
    const { model, modelRuntime } = await assembleModelClient(ctx, modelConfig);
    const deviceFacts = await collectFactsAndSelfCheck(runHandle.device, serial, ctx.platform);
    // targetPackage 是 Android 包语义；小程序 appId 是页面路径，不能把首段 pages 当包名注入。
    if (deviceFacts && caseObj && ctx.platform.name === 'android') deviceFacts.targetPackage = resolveTargetPackage(caseObj) || null;
    const { session, toolMap, governor, planCache } = await assembleAgentSession({ ctx, flags, deviceFacts, sessionManager, model, modelRuntime });
    runHandle.session = session;

    // —— 逐步执行编排（runCaseLoop）——
    // run-loop 的逐步进度日志只认 flags.quiet；--json 时合并 quiet 抑制其人读 stdout。
    // --events=stdout 时同样必须 quiet：NDJSON 事件独占 stdout，
    // 逐步日志（run-loop 的 console.log）会插进行间破坏「每行一个 JSON」的约定。
    const stdoutIsStructured = flags.json || eventMode === 'stdout';
    const loopFlags = stdoutIsStructured ? { ...flags, quiet: true } : flags;
    const { status } = await runCaseLoop({
      ctx, session, recorder: runHandle.recorder, toolMap, planCache, gov: governor, flags: loopFlags, caseObj, runDeadline, modelCfg: modelConfig,
    });
    return await finalizeRun({ ctx, session, recorder: runHandle.recorder, persist, status, caseObj, flags: loopFlags });
  } finally {
    await cleanupRun(runHandle);
  }
}

// ask "<question>" — 只读问答：只放行感知/等待/数据查询类工具
/** ask 只读工具白名单：感知/等待/数据查询/基础本地工具类，绝不点击或输入 */
const ASK_READ_ONLY_TOOLS = new Set(['screen', 'uitree', 'locate', 'screen_diff', 'read', 'wait_idle', 'wait_element', 'net_status', 'ui_dump', 'data_query', 'get_time', 'random', 'uuid', 'calc']);

/**
 * 装配 ask 的模型与视觉兜底：缺配置直接 fail（ask 必须有模型才能回答）。
 * --vlm-locate 时同样接视觉兜底（只读白名单含 locate，与 run 一致）。
 * @param {object} ctx 运行上下文
 * @param {object} flags CLI flags
 * @returns {Promise<{model: object, modelRuntime: object}>}
 */
async function assembleAskModel(ctx, flags) {
  const { resolveModelConfig, createModel } = await import('../src/session/model.js');
  const modelConfig = resolveModelConfig(flags);
  if (!modelConfig.url || !modelConfig.key) {
    fail('ask 命令需要模型（ASK_MODEL_*），用于回答问题');
  }
  const built = await createModel(modelConfig);
  if (ctx.opts.vlmLocate) {
    const { createChatClient } = await import('../src/tools/ai.js');
    // ask 无 RunRecorder：transcript 落工作区 run/ask-<时间戳>/，与用例 run 目录并列保留
    let transcriptWriter = null;
    try {
      const { createTranscriptWriter } = await import('../src/recorder/transcript.js');
      transcriptWriter = createTranscriptWriter(path.join(WORKSPACE.runDir, `ask-${Date.now()}`));
    } catch { /* transcript 初始化失败不阻断问答 */ }
    ctx.chat = createChatClient({ url: modelConfig.url, key: modelConfig.key, model: modelConfig.name, transcriptWriter });
    ctx.vlm = await buildVlmLocate(ctx, modelConfig);
  }
  return { model: built.model, modelRuntime: built.modelRuntime };
}

/**
 * 装配 ask 的只读会话：replace 模式提示词（跳过 L1 引擎层、保留 L2 平台层（按 ctx.platform 选 android/web），并把只读约束
 * 作为 L3 用户层注入；不能用 none——none 模式下 L3 也被跳过，只读约束会整个丢掉）
 * + 白名单过滤后的工具 + fresh 会话管理器 + 治理执行后端（与 runOne 同款）。
 * @param {object} params 装配所需上下文（ctx/device/serial/model/modelRuntime）
 * @returns {Promise<{session: object, governor: object}>}
 */
async function assembleAskSession({ ctx, device, serial, model, modelRuntime }) {
  const { assemblePrompt } = await import('../src/session/prompt.js');
  const { createAskSession } = await import('../src/session/create.js');
  const { createSessionManager } = await import('../src/session/persist.js');
  const { buildTools } = await import('../src/tools/index.js');

  // 设备事实采集（L2 占位符填充）：try/catch 包住，采集失败降级为不传
  let deviceFacts = null;
  try { deviceFacts = await collectDeviceFacts(device, { serial, platform: ctx.platform }); } catch { /* 降级 */ }
  const prompt = assemblePrompt({
    mode: 'replace',
    prompt: '你是只读问答助手。只允许观察（screen/uitree/read/data_query），绝不点击或输入。回答要基于工具返回的事实。',
    projectRoot: PROJECT_ROOT,
    facts: deviceFacts,
    platform: ctx.platform,
  });
  for (const warning of prompt.warnings) console.warn(`[warn] ${warning}`);
  // 只读工具白名单过滤
  const readOnlyTools = buildTools(ctx).filter((tool) => ASK_READ_ONLY_TOOLS.has(tool.name));
  const sessionManager = await createSessionManager({ strategy: 'fresh', cwd: PROJECT_ROOT });
  const session = await createAskSession(ctx, {
    systemPrompt: prompt.systemPrompt,
    sessionManager,
    model,
    modelRuntime,
    tools: readOnlyTools,
  });
  // 治理执行后端：催答轮折叠经 appendContextEdit 对请求生效
  const governor = createContextGovernor({ sessionManager });
  return { session, governor };
}

/**
 * 提问并取最终文本回答：模型以纯 toolCall 或空消息收尾时催答重试（上限 ASK_NUDGE_MAX_ROUNDS）。
 * 催答前折叠 role:tool 历史（网关 400 防护，与 runOne 同款）。
 * @param {object} session agent 会话
 * @param {object} governor 上下文治理后端
 * @param {string} question 用户问题
 * @returns {Promise<string>} 最终回答文本（可能为空串）
 */
async function askWithNudge(session, governor, question) {
  const { assertModelOk } = await import('../src/session/run-loop-helpers.js');
  await session.prompt(question);
  assertModelOk(session); // 模型接口报错（stopReason=error）→ 打日志并抛出，不再静默重试成「无回答」
  // 回显回答：复用 lastAssistantText（否则命令静默退出，用户看不到答案）
  let answer = lastAssistantText(session) ?? '';
  for (let nudgeRound = 0; nudgeRound < ASK_NUDGE_MAX_ROUNDS && !answer; nudgeRound++) {
    try { governor.foldToolHistory(); } catch { /* 折叠失败不阻断 */ }
    await session.prompt('不要再调用工具。直接用一段文本回答上面的问题。', { images: [] });
    assertModelOk(session);
    answer = lastAssistantText(session) ?? '';
  }
  return answer;
}

/**
 * ask 子命令：只读问答。shared 读锁（与 run 的 exclusive 互斥，多个 ask 可并发读同设备）→
 * 设备/模型/只读会话装配 → 提问（含催答）→ 输出回答。空回答退出码 3（本机扩展）。
 * @param {{positional: string[], flags: object}} args 解析后的 CLI 参数
 * @returns {Promise<number>} 退出码（有回答 0 / 空回答 3）
 */
async function cmdAsk({ positional, flags }) {
  const question = positional.join(' ');
  if (!question) fail('ask 需要一个问题文本');
  const { createDevice } = await import('../src/device/index.js');
  const { openDataset } = await import('../src/store/dataset.js');
  const { createRunContext } = await import('../src/session/create.js');

  const platformName = await normalizeCommandPlatform(flags.platform);
  const serialList = await resolveSerials(flags, { platform: platformName, firstOnlineSerial });
  if (!serialList.length) fail(noSerialMessage(platformName));
  const runtime = describeRuntime(platformName, serialList[0]);
  const serial = runtime.serial;
  // ask 是只读问答：与 run 使用同一 runtime 锁身份，避免 serial 别名绕过互斥。
  const lock = acquireLock(WORKSPACE.lockRoot, runtime.runtimeKey, { mode: 'shared' });
  if (!lock.ok) fail(lock.reason);
  heldSharedLock = { root: WORKSPACE.lockRoot, serial: runtime.runtimeKey };
  let device;
  let ctx = null; // 提升到 try 外：finally 的坐标缓存 flush 需要可见
  let askHandle = null;
  try { device = await createDevice({ platform: platformName, serial, probeFile: WORKSPACE.probeFile }); } catch (error) { fail(`设备连接失败（${serial}）：${error.message}`); }
  // 登记到统一清理集合：后续 fail()/SIGINT/SIGTERM 也能关闭设备（uia2 会话/adb forward）。
  askHandle = { device, ctx: null, bridge: null, lockKey: null };
  activeRuns.add(askHandle);
  try {
    const store = openDataset({ dataDir: WORKSPACE.datasetDir });
    ctx = createRunContext({ device, recorder: null, store, opts: { yes: true, timeoutMs: Number(flags.timeout || ASK_DEFAULT_TIMEOUT_SECONDS) * 1000, vlmLocate: !!flags['vlm-locate'], platform: platformName } }); ctx.stateDir = WORKSPACE.stateDir;
    askHandle.ctx = ctx;
    const { model, modelRuntime } = await assembleAskModel(ctx, flags);
    const { session, governor } = await assembleAskSession({ ctx, device, serial, model, modelRuntime });
    const answer = await askWithNudge(session, governor, question);
    const messageCount = (session?.agent?.state?.messages ?? session?.messages ?? []).length;
    session.dispose?.();
    if (flags.json) out(flags, { answer, messageCount });
    else console.log(answer || '(无回答)');
    return answer ? EXIT_PASS : EXIT_EMPTY_ANSWER;
  } finally {
    if (askHandle) activeRuns.delete(askHandle);
    try { await ctx?.locateWithCache?.flush?.(); } catch { /* ignore */ }
    try { await device?.close?.(); } catch { /* ignore */ }
    releaseLock(WORKSPACE.lockRoot, runtime.runtimeKey, { mode: 'shared' });
    heldSharedLock = null; // 正常路径已释放，避免后续 fail() 再重复释放
  }
}

// data — 数据集子命令
/**
 * data list：扫描工作区 dataset 目录的 .jsonl 文件，统计各数据集行数。
 * @param {object} flags CLI flags
 * @returns {number} 退出码（恒 0）
 */
function listDatasets(flags) {
  const datasetDir = WORKSPACE.datasetDir;
  const datasetFiles = fs.existsSync(datasetDir) ? fs.readdirSync(datasetDir).filter((fileName) => fileName.endsWith('.jsonl')) : [];
  const datasetRows = datasetFiles.map((fileName) => {
    const lineCount = fs.readFileSync(path.join(datasetDir, fileName), 'utf8').split('\n').filter((line) => line.trim()).length;
    return { name: fileName.replace(/\.jsonl$/, ''), rows: lineCount };
  });
  out(flags, datasetRows, datasetRows.map((dataset) => `${dataset.name}  ${dataset.rows} rows`).join('\n') || '(无数据集)');
  return EXIT_PASS;
}

/**
 * 把数据行序列化为 CSV 文本：列取所有行键的并集（保持首次出现顺序），单元格 JSON 转义。
 * @param {object[]} rows 数据行
 * @returns {string} CSV 文本（首行为表头）
 */
function rowsToCsv(rows) {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return [columns.join(','), ...rows.map((row) => columns.map((column) => JSON.stringify(row[column] ?? '')).join(','))].join('\n');
}

/**
 * data export：导出数据集为 json/csv。默认导出到工作区 dataset 目录，不污染项目根/cwd。
 * @param {object} store 数据集存储
 * @param {string} datasetName 数据集名
 * @param {object} flags CLI flags（format/out/quiet）
 * @returns {Promise<number>} 退出码（恒 0）
 */
async function exportDataset(store, datasetName, flags) {
  const rows = await store.read(datasetName);
  const format = flags.format || 'csv';
  const destPath = flags.out || path.join(WORKSPACE.datasetDir, `${datasetName}.${format === 'json' ? 'json' : 'csv'}`);
  if (format === 'json') {
    fs.writeFileSync(destPath, JSON.stringify(rows, null, 2));
  } else {
    fs.writeFileSync(destPath, rowsToCsv(rows));
  }
  // --json 时人读导出提示不得混入 stdout（本命令无结构化输出，stdout 保持空）。
  if (!flags.quiet && !flags.json) console.log(`exported ${datasetName} → ${destPath}`);
  return EXIT_PASS;
}

/**
 * data 子命令分发：list/show/query/export/diff/clear。除 list 外均需数据集名。
 * @param {{positional: string[], flags: object}} args 解析后的 CLI 参数
 * @returns {Promise<number>} 退出码（恒 0；参数错误 fail 退出 2）
 */
async function cmdData({ positional, flags }) {
  const subCommand = positional[0] || 'list';
  const { openDataset } = await import('../src/store/dataset.js');
  const store = openDataset({ dataDir: WORKSPACE.datasetDir });
  const datasetName = positional[1];

  if (subCommand === 'list') {
    return listDatasets(flags);
  }
  if (!datasetName) fail(`data ${subCommand} 需要数据集名`);
  if (subCommand === 'show') {
    const rows = (await store.read(datasetName)).slice(0, Number(flags.limit || DATA_SHOW_DEFAULT_LIMIT));
    out(flags, rows, JSON.stringify(rows, null, 2));
    return EXIT_PASS;
  }
  if (subCommand === 'query') {
    const rows = await store.query(datasetName, {
      where: flags.where, select: flags.select ? String(flags.select).split(',') : undefined,
      limit: flags.limit ? Number(flags.limit) : undefined, orderBy: flags['order-by'] || flags.orderBy,
    });
    out(flags, rows, JSON.stringify(rows, null, 2));
    return EXIT_PASS;
  }
  if (subCommand === 'export') {
    return exportDataset(store, datasetName, flags);
  }
  if (subCommand === 'clear') {
    await store.clear(datasetName);
    // --json 时人读清除提示不得混入 stdout。
    if (!flags.quiet && !flags.json) console.log(`cleared ${datasetName}`);
    return EXIT_PASS;
  }
  if (subCommand === 'diff') {
    const rows = await store.read(datasetName);
    // 按 _run 分组取最近两个 distinct run：cur=最近 run，prev=次近 run（"与上一次 run 对比"）。
    const summary = { dataset: datasetName, ...diffByRun(rows) };
    out(flags, summary, JSON.stringify(summary, null, 2));
    return EXIT_PASS;
  }
  fail(`未知 data 子命令：${subCommand}`);
}

// lint — 静态校验（§13.4）
/**
 * lint 子命令：逐文件静态校验，--strict 把 warn 当 error。有 error 退出码 1。
 * @param {{positional: string[], flags: object}} args 解析后的 CLI 参数
 * @returns {Promise<number>} 退出码（无 error 0 / 有 error 1）
 */
async function cmdLint({ positional, flags }) {
  const caseFiles = positional.filter((argument) => !argument.startsWith('-'));
  if (!caseFiles.length) fail('lint 需要至少一个用例文件');
  const { lintCaseText } = await import('../src/lint/rules.js');
  const findings = [];
  for (const caseFile of caseFiles) {
    let caseText;
    try { caseText = fs.readFileSync(path.resolve(caseFile), 'utf8'); } catch { fail(`用例文件不可读：${caseFile}`); }
    for (const finding of lintCaseText(caseText)) findings.push({ file: caseFile, ...finding });
  }
  const strict = !!flags.strict;
  const errors = findings.filter((finding) => finding.level === 'error' || (strict && finding.level === 'warn'));
  // --json 时 stdout 只输出结构化 JSON，人读 finding 行/汇总行不得混入。
  if (!flags.quiet && !flags.json) {
    for (const finding of findings) console.log(`${finding.file}:${finding.line}  [${finding.level}] ${finding.rule}: ${finding.message}`);
    console.log(`\n${findings.length} finding(s), ${errors.length} error(s)${strict ? '（strict：warn 计入 error）' : ''}`);
  }
  out(flags, { findings, errors: errors.length });
  return errors.length ? EXIT_CASE_FAIL : EXIT_PASS;
}

// doctor — 环境自检
/**
 * 在设备上找"返回箭头"类已知位置元素的 bounds：优先 locate('返回')，
 * 否则从 UI 树找 contentDesc 含"返回"的节点 bounds。找不到返回 null。
 * @param {object} device 已连接的设备
 * @returns {Promise<object|null>} 元素 bounds
 */
async function findKnownBackBounds(device) {
  const { flattenNodes } = await import('../src/device/uitree.js');
  const locateHit = await device.locate('返回', { vlm: null }).catch(() => null);
  let bounds = locateHit?.bounds ?? null;
  if (!bounds) {
    const uiTree = await device.dumpTree({ fresh: true }).catch(() => null);
    const backNode = uiTree?.nodes?.length
      ? flattenNodes(uiTree.nodes).find((node) => /返回/.test(node.contentDesc || '') && node.bounds)
      : null;
    bounds = backNode?.bounds ?? null;
  }
  return bounds;
}

/**
 * web 平台已知锚点（doctor --probe-family 用）：HN 顶栏「Hacker News」链接恒在且位置稳定。
 * @param {object} device 已连接的 web 设备
 * @returns {Promise<object|null>} 元素 bounds
 */
async function findKnownWebAnchorBounds(device) {
  const hit = await device.locate('Hacker News', { vlm: null }).catch(() => null);
  return hit?.ok ? hit.bounds : null;
}

/**
 * doctor --probe-family：用一次 VLM 调用探测模型坐标 family，结果落 probe 缓存供坐标策略复用。
 * 需要屏幕上有"返回箭头"类已知位置元素，且已配置 ASK_MODEL_*。
 * @param {object} flags CLI flags
 * @returns {Promise<object>} 检查结果条目 { item: 'probe-family', ok, ... }
 */
async function checkProbeFamily(flags) {
  const platformName = await normalizeCommandPlatform(flags.platform);
  const { resolveModelConfig } = await import('../src/session/model.js');
  const modelConfig = resolveModelConfig(flags);
  if (!modelConfig.url || !modelConfig.key || !modelConfig.name) {
    return { item: 'probe-family', ok: false, error: '未配置 ASK_MODEL_*，无法探测 family' };
  }
  let device = null;
  try {
    const { createDevice } = await import('../src/device/index.js');
    const { createChatClient } = await import('../src/tools/ai.js');
    const { probeFamily } = await import('../src/device/coord/probe.js');
    const serials = await resolveSerials(flags, { platform: platformName, firstOnlineSerial });
    const serial = serials.length ? describeRuntime(platformName, serials[0]).serial : null;
    if (!serial) return { item: 'probe-family', ok: false, error: noSerialMessage(platformName) };
    device = await createDevice({ platform: platformName, serial, probeFile: WORKSPACE.probeFile });
    const isWeb = platformName === 'web';
    if (isWeb) {
      // web 无 Android 导航栏「返回」箭头：先导航到稳定公开页，用页面恒在元素做已知锚点。
      await device.launch('https://news.ycombinator.com/').catch(() => null);
    }
    const screenSize = await device.screenSize();
    const screenshot = await device.screencap();
    const bounds = isWeb ? await findKnownWebAnchorBounds(device) : await findKnownBackBounds(device);
    if (!bounds) {
      return { item: 'probe-family', ok: false, error: isWeb
        ? '未找到已知位置元素（Hacker News 顶栏链接），请确认网络可达后重试；或设置 ASK_MODEL_FAMILY 跳过探测'
        : '未找到已知位置元素（返回箭头），请把屏幕停在含"返回"按钮的页面后重试' };
    }
    const knownElement = { target: isWeb ? 'Hacker News 顶栏首链接' : '返回箭头', bounds };
    // 复用 runOne/cmdAsk 的视觉定位工厂：chat 客户端 + 截图压缩 + 策略提示词
    // transcript 落工作区 run/doctor-probe-<时间戳>/，探测请求响应留档供排查
    let probeTranscriptWriter = null;
    try {
      const { createTranscriptWriter } = await import('../src/recorder/transcript.js');
      probeTranscriptWriter = createTranscriptWriter(path.join(WORKSPACE.runDir, `doctor-probe-${Date.now()}`));
    } catch { /* transcript 初始化失败不阻断探测 */ }
    const chatCtx = { chat: createChatClient({ url: modelConfig.url, key: modelConfig.key, model: modelConfig.name, transcriptWriter: probeTranscriptWriter }) };
    const vlmLocate = await buildVlmLocate(chatCtx, modelConfig);
    const probeResult = await probeFamily({ vlm: vlmLocate, png: screenshot.buffer, size: screenSize, known: knownElement, file: WORKSPACE.probeFile });
    if (probeResult.family) return { item: 'probe-family', ok: true, family: probeResult.family, note: `已写入 ${WORKSPACE.probeFile}` };
    return { item: 'probe-family', ok: false, raw: probeResult.raw, error: '探测失败：无唯一命中策略' };
  } catch (error) {
    return { item: 'probe-family', ok: false, error: `探测异常：${error.message}` };
  } finally {
    try { await device?.close?.(); } catch { /* ignore */ }
  }
}

/**
 * doctor --cache-report：读 run 报告统计 locate 缓存命中率与累计 dump 耗时。
 * @param {object} flags CLI flags（读 cache-report 路径）
 * @returns {number} 退出码（恒 0；报告不存在时 fail 退出 2）
 */
function reportCacheStats(flags) {
  const reportPath = path.resolve(flags['cache-report']);
  if (!fs.existsSync(reportPath)) fail(`找不到 run 报告：${reportPath}`);
  const runReport = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const locateSteps = (runReport.steps || []).filter((step) => step.locate);
  const cacheHits = locateSteps.filter((step) => step.locate.treeCacheHit || step.locate.vlmCacheHit).length;
  const totalDumpMs = locateSteps.reduce((sum, step) => sum + (step.locate.dumpMs || 0), 0);
  const summary = {
    locateCalls: locateSteps.length, cacheHits,
    hitRate: locateSteps.length ? +(cacheHits / locateSteps.length).toFixed(CACHE_HIT_RATE_DECIMALS) : null,
    totalDumpMs,
  };
  out(flags, summary, `缓存命中: ${summary.cacheHits}/${summary.locateCalls} (${summary.hitRate})，累计 dump ${summary.totalDumpMs}ms`);
  return EXIT_PASS;
}

/**
 * doctor 设备检查项（web）：浏览器可启动 + 空白页截图成功（spec §5.2）。
 * 缺 playwright 依赖或 Chromium 二进制时给出安装命令提示，不静默。
 * @returns {Promise<object>} 检查结果条目 { item: 'device', ok, platform: 'web', size?, error? }
 */
async function checkWebDevice() {
  try {
    const { launchWebBrowser, WEB_VIEWPORT } = await import('../src/device/web/browser-facts.js');
    const { decodePng } = await import('../src/device/png.js');
    const { browser, page } = await launchWebBrowser();
    try {
      await page.goto('about:blank');
      const shot = await page.screenshot({ type: 'png' });
      const png = decodePng(shot); // 解码校验：确认产物是合法 PNG 而非空缓冲
      return { item: 'device', ok: true, platform: 'web', size: { w: png.width, h: png.height }, viewport: WEB_VIEWPORT };
    } finally {
      await browser.close().catch(() => {});
    }
  } catch (error) {
    const hint = /Cannot find package|ERR_MODULE_NOT_FOUND/.test(String(error?.message))
      ? '（缺依赖：先 npm i playwright）'
      : '（缺浏览器二进制：npx playwright install chromium，或安装本机 Chrome 走 channel 免下载）';
    return { item: 'device', ok: false, platform: 'web', error: `${error.message}${hint}` };
  }
}

/**
 * doctor 设备检查项：连接设备并读屏幕尺寸；--device 为布尔（未给值）时自动选设备。
 * --platform web 走浏览器自检分支（checkWebDevice）。
 * @param {object} flags CLI flags（读 device/platform）
 * @returns {Promise<object>} 检查结果条目 { item: 'device', ok, serial?, size?, error? }
 */
async function checkDevice(flags) {
  if (String(flags.platform || 'android').toLowerCase() === 'web') return checkWebDevice();
  const { createDevice } = await import('../src/device/index.js');
  let device = null;
  try {
    const platformName = await normalizeCommandPlatform(flags.platform);
    const serials = await resolveSerials(flags, { platform: platformName, firstOnlineSerial });
    if (!serials.length) return { item: 'device', ok: false, error: noSerialMessage(platformName) };
    const serial = describeRuntime(platformName, serials[0]).serial;
    device = await createDevice({ platform: platformName, serial });
    const screenSize = await device.screenSize().catch((error) => ({ error: error.message }));
    return { item: 'device', ok: !screenSize.error, serial, size: screenSize };
  } catch (error) {
    return { item: 'device', ok: false, error: error.message };
  } finally {
    try { await device?.close(); } catch { /* ignore */ }
  }
}

/**
 * doctor 模型检查项：发一次真实请求探活——只校验配置非空无法判断网关是否可达。
 * @param {object} flags CLI flags（--model-* 覆盖）
 * @returns {Promise<object>} 检查结果条目 { item: 'model', ok, url?, name?, note?, error? }
 */
async function checkModel(flags) {
  const { resolveModelConfig } = await import('../src/session/model.js');
  const modelConfig = resolveModelConfig(flags);
  if (!modelConfig.url || !modelConfig.key || !modelConfig.name) {
    return { item: 'model', ok: false, note: '未配置 ASK_MODEL_*' };
  }
  try {
    const { createChatClient } = await import('../src/tools/ai.js');
    // transcript 落工作区 run/doctor-model-<时间戳>/，探活请求响应留档（失败原因可回放）
    let pingTranscriptWriter = null;
    try {
      const { createTranscriptWriter } = await import('../src/recorder/transcript.js');
      pingTranscriptWriter = createTranscriptWriter(path.join(WORKSPACE.runDir, `doctor-model-${Date.now()}`));
    } catch { /* transcript 初始化失败不阻断探活 */ }
    const chat = createChatClient({ url: modelConfig.url, key: modelConfig.key, model: modelConfig.name, timeoutMs: MODEL_PING_TIMEOUT_MS, transcriptWriter: pingTranscriptWriter });
    await chat('ping', { maxRetries: 0 });
    return { item: 'model', ok: true, url: modelConfig.url, name: modelConfig.name, note: '探活通过' };
  } catch (error) {
    return { item: 'model', ok: false, url: modelConfig.url, name: modelConfig.name, error: `探活失败：${error.message}` };
  }
}

/**
 * doctor 子命令分发：--probe-family / --cache-report 各自独立出口；
 * 否则按 flags 组合执行设备/模型检查项，全部 ok 才返回 0。
 * @param {{flags: object}} args 解析后的 CLI 参数
 * @returns {Promise<number>} 退出码（全通过 0 / 任一失败 2）
 */
async function cmdDoctor({ flags }) {
  if (flags['probe-family']) {
    const checks = [await checkProbeFamily(flags)];
    const allOk = checks.every((check) => check.ok);
    const humanText = checks.map((check) => `${check.ok ? 'OK  ' : 'FAIL'} ${check.item}${check.error ? ' — ' + check.error : (check.family ? ` — ${check.family}${check.note ? '（' + check.note + '）' : ''}` : '')}`).join('\n');
    out(flags, { ok: allOk, checks }, humanText);
    return allOk ? EXIT_PASS : EXIT_ENV_ERROR;
  }
  if (flags['cache-report']) {
    return reportCacheStats(flags);
  }
  const checks = [];
  if (flags.device || !flags.model) {
    checks.push(await checkDevice(flags));
  }
  if (flags.model || (!flags.device && !flags['cache-report'])) {
    checks.push(await checkModel(flags));
  }
  const allOk = checks.every((check) => check.ok);
  out(flags, { ok: allOk, checks }, checks.map((check) => `${check.ok ? 'OK  ' : 'FAIL'} ${check.item}${check.error ? ' — ' + check.error : ''}`).join('\n'));
  return allOk ? EXIT_PASS : EXIT_ENV_ERROR;
}

// mcp — MCP 管理子命令
/**
 * mcp call：解析工具参数（--args 优先，其次第三个位置参数的 JSON）并调用桥上的工具。
 * @param {object} bridge MCP 桥
 * @param {string[]} positional 位置参数（[call, toolName, jsonArgs?]）
 * @param {object} flags CLI flags（读 args）
 * @returns {Promise<number>} 退出码（成功 0；参数/调用错误 fail 退出 2）
 */
async function callMcpTool(bridge, positional, flags) {
  const toolName = positional[1];
  if (!toolName) fail('mcp call 需要 tool 名');
  let toolArgs = {};
  // 参数来源：--args 优先，其次接受第三个位置参数的 JSON（ask mcp call tool '{"k":v}'）
  const rawArgs = flags.args !== undefined ? flags.args : positional[2];
  if (rawArgs !== undefined) { try { toolArgs = JSON.parse(rawArgs); } catch { fail('--args 不是合法 JSON'); } }
  try {
    const { text } = await bridge.callByName(toolName, toolArgs);
    out(flags, { tool: toolName, result: text }, text);
    return EXIT_PASS;
  } catch (error) {
    fail(`MCP 调用失败：${error.message}`);
  }
}

/**
 * mcp 子命令分发：list/check/call。无 server 配置时输出提示并返回 0；
 * 桥在 finally 统一关闭。
 * @param {{positional: string[], flags: object}} args 解析后的 CLI 参数
 * @returns {Promise<number>} 退出码（check 有失败 server 时 2，其余成功路径 0）
 */
async function cmdMcp({ positional, flags }) {
  const subCommand = positional[0] || 'list';
  const { loadMcpConfig } = await import('../src/mcp/config.js');
  const { createMcpBridge } = await import('../src/mcp/bridge.js');
  const mcpConfig = loadMcpConfig(path.join(PROJECT_ROOT, 'mcp.json'));
  if (mcpConfig.missing || !Object.keys(mcpConfig.servers).length) {
    out(flags, { servers: [], note: 'mcp.json 无 server 配置' }, 'mcp.json 无 server 配置');
    return EXIT_PASS;
  }
  const bridge = await createMcpBridge({ config: mcpConfig, logger: (message) => console.warn(message) });
  try {
    if (subCommand === 'list') {
      const serverRows = bridge.servers.map((server) => ({ server: server.name, status: server.status, tools: bridge.tools.filter((tool) => tool.server === server.name).map((tool) => tool.finalName) }));
      out(flags, serverRows, serverRows.map((row) => `${row.server} [${row.status}] ${row.tools.join(', ') || '(无放行工具)'}`).join('\n'));
      return EXIT_PASS;
    }
    if (subCommand === 'check') {
      const serverRows = bridge.servers.map((server) => ({ server: server.name, status: server.status, error: server.error }));
      out(flags, serverRows, serverRows.map((row) => `${row.status === 'ok' ? 'OK  ' : 'FAIL'} ${row.server}${row.error ? ' — ' + row.error : ''}`).join('\n'));
      return serverRows.every((row) => row.status === 'ok') ? EXIT_PASS : EXIT_ENV_ERROR;
    }
    if (subCommand === 'call') {
      return await callMcpTool(bridge, positional, flags);
    }
    fail(`未知 mcp 子命令：${subCommand}`);
  } finally {
    await bridge.close();
  }
}

/**
 * CLI 入口：解析 argv → help/version 短路 → 确保工作区目录 → 分发子命令。
 * do 是 run 的单文本形态（合成一条任务文本用例）。
 * @returns {Promise<number>} 退出码
 */
async function main() {
  const { cmd: command, positional, flags } = parseArgv(process.argv.slice(2));
  if (flags.version) { console.log(`omnipilot ${PKG_VERSION}`); return EXIT_PASS; }
  if (command === 'help' || flags.help) { console.log(usage); return EXIT_PASS; }
  // 需要落盘的子命令先确保工作区目录存在（lint 只读，跳过）
  if (command !== 'lint') {
    try { ensureWorkspace(WORKSPACE); } catch (error) { console.warn(`[warn] 工作区目录创建失败：${error?.message ?? error}`); }
  }
  switch (command) {
    case 'run': return cmdRun({ positional, flags });
    case 'do': return cmdRun({ positional: [positional.join(' ')], flags });
    case 'ask': return cmdAsk({ positional, flags });
    case 'data': return cmdData({ positional, flags });
    case 'lint': return cmdLint({ positional, flags });
    case 'doctor': return cmdDoctor({ flags });
    case 'mcp': return cmdMcp({ positional, flags });
    default:
      console.error(`未知命令：${command}\n`);
      console.log(usage);
      return EXIT_ENV_ERROR;
  }
}

main().then((exitCode) => process.exit(exitCode ?? EXIT_PASS)).catch(async (error) => {
  console.error(redactDiagnostics(error?.stack || error?.message || error));
  // 未捕获异常路径必须清理在册 run（还原网络、落 recorder 终态、关设备并放锁），
  // 只放锁会留下未关闭的设备与半截记录；drainActiveRuns 有界多轮，最后再兜底放锁。
  await drainActiveRuns().catch(() => {});
  releaseActiveLocks();
  releaseHeldSharedLock();
  process.exit(EXIT_ENV_ERROR);
});
