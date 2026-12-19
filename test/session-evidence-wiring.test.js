// 运行证据接线回归测试（run.json 恒空字段修复的守卫）
// ① run 路径：三层提示词装配产出的 contextLayers 必须经 recorder 落 run.json
//    （此前只取 systemPrompt/warnings，字段恒空）。用离线子进程 + 模块钩子驱动真实 CLI 装配链。
// ② ui_dump：落盘成功后必须登记 artifacts.uiDumps，路径基准与 steps[].screenshot 一致。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RunRecorder } from '../src/recorder/index.js';
import { buildEnvTools } from '../src/tools/env.js';
import { cleanupDir } from './helpers/cleanup.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(TEST_DIR, '..');
const BIN = path.join(PROJECT_ROOT, 'bin', 'ask.js');

// 离线运行器（子进程 stdin 输入）：模块钩子只替换设备/模型/会话/记录器/循环，
// 不触达真实设备或网络；bin/ask.js 与 src/session/prompt.js（真实三层装配）照常执行。
// recorder mock 把方法调用写进 evidenceFile（JSON 数组，顺序可断言）。
const RUNNER_SOURCE = `
import { registerHooks } from 'node:module';
const config = JSON.parse(process.env.ASK_TEST_EVIDENCE_CONFIG);
const NL = String.fromCharCode(10);
const source = (text) => 'data:text/javascript,' + encodeURIComponent(text);
const prelude = [
  'import { readFileSync, writeFileSync } from "node:fs";',
  'const config = JSON.parse(process.env.ASK_TEST_EVIDENCE_CONFIG);',
  'const record = (event, payload = null) => {',
  '  const file = config.evidenceFile;',
  '  let events = [];',
  '  try { events = JSON.parse(readFileSync(file, "utf8")); } catch { events = []; }',
  '  events.push({ event, payload });',
  '  writeFileSync(file, JSON.stringify(events));',
  '};',
].join(NL);
const modules = new Map([
  ['@earendil-works/pi-coding-agent', [
    'export async function createAgentSession() { return { session: {} }; }',
    'export function defineTool(definition) { return definition; }',
    'export class DefaultResourceLoader { async reload() {} }',
    'export function getAgentDir() { return process.cwd(); }',
    'export class SessionManager { static inMemory() { return {}; } static continueRecent() { return {}; } static open() { return {}; } static create() { return {}; } }',
  ].join(NL)],
  ['/device/index.js', prelude + NL + [
    'export async function createDevice({ serial }) {',
    '  record("device-create");',
    '  return {',
    '    serial,',
    '    platform: "miniprogram",',
    '    async screenSize() { return { w: 390, h: 844 }; },',
    '    async netStatus() { return { profile: "unknown" }; },',
    '    async close() { record("device-close"); },',
    '  };',
    '}',
  ].join(NL)],
  ['/session/model.js', prelude + NL + [
    'export function resolveModelConfig() { return { url: "http://offline.invalid", key: "offline", name: "offline", family: "qwen-vl" }; }',
    'export function baseUrlHash() { return "offline"; }',
    'export async function createModel() { return { model: {}, modelRuntime: {} }; }',
  ].join(NL)],
  ['/recorder/index.js', prelude + NL + [
    'export class RunRecorder {',
    '  constructor() {',
    '    record("recorder");',
    '    this.runId = "offline-run";',
    '    this.dir = config.workspace + "/offline-run";',
    '    this.jsonPath = this.dir + ".json";',
    '    this.htmlPath = null;',
    '  }',
    '  startStep() { return { index: 0, end() {} }; }',
    '  attachScreenshot() {} attachAssertionShot() {} addAssertion() {} addNetworkEvent() {} addRollback() {} addUiDump() {} setEngineLog() {}',
    '  setContextLayers(layers) { record("recorder-setContextLayers", layers); }',
    '  recordModelTurn(turn) { record("recorder-model-turn", turn); }',
    '  async flushPending() {}',
    '  async finish(status) { record("recorder-finish"); return { status }; }',
    '}',
  ].join(NL)],
  ['/session/create.js', prelude + NL + [
    'export function createRunContext({ device, recorder, store, opts }) {',
    '  record("context");',
    '  return {',
    '    device, recorder, store, opts: { yes: true, ...opts },',
    '    platform: { name: "miniprogram", systemDialogPackagePattern: null, l2PromptFile: "prompts/system.miniprogram.md" },',
    '    vars: new Map(), secretCalls: [], stateMutations: [], engineLog: [], assertions: [],',
    '    locateWithCache: { flush: async () => {} },',
    '  };',
    '}',
    'export async function createAskSession() {',
    '  record("session");',
    '  // 模拟 SDK 事件流：被订阅时立刻推一轮带耗时的 assistant message_end——',
    '  // bin/ask.js 若把 session 接到 recorder.recordModelTurn，证据文件里就会出现 recorder-model-turn',
    '  return {',
    '    sessionFile: null, agent: { state: { messages: [] } }, dispose() {},',
    '    subscribe(listener) {',
    '      listener({ type: "message_end", message: { role: "assistant", durationMs: 7, content: [] } });',
    '      return () => {};',
    '    },',
    '  };',
    '}',
  ].join(NL)],
  ['/session/run-loop.js', prelude + NL + [
    'export async function runCaseLoop() {',
    '  record("loop");',
    '  return { status: "pass", engineFailed: false };',
    '}',
  ].join(NL)],
  ['/state-mutations.js', prelude + NL + [
    'export function restoreNetwork() { return { ok: true }; }',
  ].join(NL)],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    for (const [suffix, text] of modules) {
      if (specifier === suffix || specifier.endsWith(suffix)) return { shortCircuit: true, url: source(text) };
    }
    return nextResolve(specifier, context);
  },
});
process.argv = [process.execPath, process.env.ASK_TEST_CLI_URL, 'run', config.caseFile, '--platform', 'miniprogram', '--devices', 'cdp:localhost:9333', '--yes'];
await import(process.env.ASK_TEST_CLI_URL);
`;

/**
 * 离线跑一次 `ask run`（模块钩子替换外部依赖），返回 {
 *   result: spawnSync 结果, events: recorder/mock 调用序列（[{event, payload}]）
 * }
 * @param {string} home 进程工作目录（ASK_HOME/ASK_WORKSPACE 指到其下的 workspace）
 */
function runOffline(home) {
  const workspace = path.join(home, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const caseFile = path.join(workspace, 'case.yaml');
  fs.writeFileSync(caseFile, 'name: 证据接线\nplatform: miniprogram\nsteps:\n  - sleep: 0\n');
  const evidenceFile = path.join(home, 'evidence.json');
  const env = {
    ...process.env,
    ASK_HOME: home,
    ASK_WORKSPACE: workspace,
    ASK_TEST_CLI_URL: pathToFileURL(BIN).href,
    ASK_TEST_EVIDENCE_CONFIG: JSON.stringify({ workspace, caseFile, evidenceFile }),
    ASK_MODEL_URL: '', ASK_MODEL_KEY: '', ASK_MODEL_NAME: '',
    HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '',
  };
  const result = spawnSync(process.execPath, ['--input-type=module'], { env, input: RUNNER_SOURCE, encoding: 'utf8', timeout: 30_000 });
  const events = fs.existsSync(evidenceFile) ? JSON.parse(fs.readFileSync(evidenceFile, 'utf8')) : [];
  return { workspace, result, events };
}

test('run 路径：三层提示词 contextLayers 经 recorder 落 run.json（恒空修复）', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipilot-evidence-'));
  t.after(() => cleanupDir(home));
  const { result, events } = runOffline(home);
  assert.equal(result.status, 0, `run 应通过：${result.stderr}`);

  const names = events.map((e) => e.event);
  const contextLayersEvent = events.find((e) => e.event === 'recorder-setContextLayers');
  assert.ok(contextLayersEvent, `未接线：recorder.setContextLayers 未被调用（事件=${names.join(',')}）`);
  const layers = contextLayersEvent.payload;
  // 真实 assemblePrompt 的产物：append 模式 → L1-engine + L2-miniprogram（miniprogram 平台）
  assert.deepEqual(layers.map((l) => l.name), ['L1-engine', 'L2-miniprogram']);
  assert.ok(layers.every((l) => Number.isInteger(l.chars) && l.chars > 0), JSON.stringify(layers));
  // L1 无占位符替换：chars 恒等于 prompts/system.md 长度（证明是真实装配结果而非占位）
  const l1 = fs.readFileSync(path.join(PROJECT_ROOT, 'prompts', 'system.md'), 'utf8');
  assert.equal(layers[0].chars, l1.length);
  // 时序：必须在 recorder finish 之前登记（finish 后赋值不再进 run.json）
  assert.ok(names.includes('recorder-finish'), `run 未收尾：事件=${names.join(',')}`);
  assert.ok(names.indexOf('recorder-setContextLayers') < names.indexOf('recorder-finish'));
});

// —— ①b agent 每轮模型耗时 → recorder（报告「模型往返」恒为 0 的修复守卫）——

test('run 路径：agent 每轮 message_end 的模型耗时经 recorder 记账（撤掉接线即转红）', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipilot-evidence-'));
  t.after(() => cleanupDir(home));
  const { result, events } = runOffline(home);
  assert.equal(result.status, 0, `run 应通过：${result.stderr}`);

  const names = events.map((e) => e.event);
  const turn = events.find((e) => e.event === 'recorder-model-turn');
  assert.ok(turn, `未接线：recorder.recordModelTurn 未被调用（事件=${names.join(',')}）`);
  assert.equal(turn.payload.durationMs, 7);
  assert.equal(turn.payload.toolCalls, 0);
  assert.ok(names.indexOf('recorder-model-turn') < names.indexOf('recorder-finish'), '须在 recorder 收尾前记账');
});

// —— ② ui_dump → artifacts.uiDumps ——

const toPosix = (p) => p.split(path.sep).join('/');

function makeUiDumpDevice() {
  return {
    async dumpToFile(target) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '<hierarchy/>');
      return target;
    },
  };
}

function findUiDumpTool(ctx) {
  const tool = buildEnvTools(ctx).find((candidate) => candidate.name === 'ui_dump');
  assert.ok(tool, 'ui_dump 工具应注册');
  return tool;
}

const parseBody = (result) => JSON.parse(result.content.find((c) => c.type === 'text').text);

test('ui_dump：落盘后登记 artifacts.uiDumps，与 steps[].screenshot 同基准', async (t) => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipilot-uidep-'));
  t.after(() => cleanupDir(runsDir));
  const rec = new RunRecorder({ runsDir, caseName: 'case.yaml' });
  const ctx = { device: makeUiDumpDevice(), recorder: rec, stateDir: path.join(runsDir, 'state'), opts: {}, platform: { name: 'web' } };
  const body = parseBody(await findUiDumpTool(ctx).execute('id1', {}, undefined, undefined, {}));
  assert.equal(body.ok, true);
  assert.ok(fs.existsSync(body.path), '取证文件应已落盘');

  const shotRel = rec.attachScreenshot(0, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const doc = await rec.finish('pass');
  assert.equal(doc.artifacts.uiDumps.length, 1, 'ui_dump 落盘后应登记一条');
  const [rel] = doc.artifacts.uiDumps;
  assert.equal(rel, toPosix(body.path), '登记值应为 posix 化路径');
  // 与截图同基准：同为 runsDir/runId 前缀的 posix 路径（dirname 相等）
  assert.equal(path.posix.dirname(rel), path.posix.dirname(shotRel));
  assert.equal(path.posix.dirname(rel), toPosix(path.join(runsDir, rec.runId)));
  const onDisk = JSON.parse(fs.readFileSync(rec.jsonPath, 'utf8'));
  assert.deepEqual(onDisk.artifacts.uiDumps, [rel], '落盘 run.json 与内存 doc 一致');
});

test('ui_dump：显式 path 相对 run 目录解析后按该文件登记', async (t) => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipilot-uidep-'));
  t.after(() => cleanupDir(runsDir));
  const rec = new RunRecorder({ runsDir, caseName: 'case.yaml' });
  const ctx = { device: makeUiDumpDevice(), recorder: rec, stateDir: path.join(runsDir, 'state'), opts: {}, platform: { name: 'web' } };
  const body = parseBody(await findUiDumpTool(ctx).execute('id1', { path: 'evidence/list.json' }, undefined, undefined, {}));
  assert.equal(body.ok, true);
  const doc = await rec.finish('pass');
  assert.deepEqual(doc.artifacts.uiDumps, [`${toPosix(path.join(runsDir, rec.runId))}/evidence/list.json`]);
});

test('ui_dump：无 recorder（ask 只读路径）落 stateDir，不登记不崩', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipilot-uidep-state-'));
  t.after(() => cleanupDir(stateDir));
  const ctx = { device: makeUiDumpDevice(), recorder: null, stateDir, opts: {}, platform: { name: 'android' } };
  const body = parseBody(await findUiDumpTool(ctx).execute('id1', {}, undefined, undefined, {}));
  assert.equal(body.ok, true);
  assert.ok(body.path.startsWith(stateDir), '无 recorder 时应落 stateDir 兜底');
  assert.ok(fs.existsSync(body.path));
});
