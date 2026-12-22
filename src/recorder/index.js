// 执行记录器（§1.4 / §14.1）：run.json 的唯一写入口。
// - runId = run-YYYYMMDD-HHmmss-<4位随机>；目录 runs/<runId>/，记录 runs/<runId>.json
// - startStep/end 记 startedAt（相对 run 起点 ms）与 durationMs；locate 原样透传
// - recordModelTurn 记模型往返耗时：归属到步骤（steps[].modelMs，计时窗口外的部分另记 modelOutsideMs），并汇总为 run 级 modelStats
// - attachScreenshot 落 runs/<runId>/step-<i>.png，回填 step.screenshot 相对路径
// - attachAssertionShot 落 runs/<runId>/assert-<i>.png（断言判定输入，不挂 step 索引）
// - finish(status,{exitCode}) 组装 §14.1 完整形状，tmp+rename 原子写
// - 脱敏（§19.7）：secret 步结果字段强制替换 [REDACTED:<provider>:<key>]；
//   全文兜底扫描依赖已登记的 secret 值（end 的 secret.value 或 registerSecret）

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const STATUSES = ['pass', 'fail', 'error', 'timeout', 'cancelled'];
// YAML 步结果状态（报告契约 §2.2）：与 task 状态同词表，缺省（未出现在数组）= 未执行
const CASE_STEP_STATUSES = ['finished', 'failed', 'error', 'cancelled'];

const pad2 = (n) => String(n).padStart(2, '0');

function stamp(d) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function localIso(ms) {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

// device 可为 §1.1 门面（duck-type 调用）或 { serial, model, size } 描述对象
async function snapshotDevice(device) {
  if (!device) return null;
  const out = { serial: null, model: null, size: null };
  if (typeof device.serial === 'string') out.serial = device.serial;
  if (typeof device.model === 'string') out.model = device.model;
  // platform：门面自报（web 门面落 'web'；android 门面无此字段时缺省 'android'，
  // 报告 dump 端 deviceType 消费，向后兼容旧 run.json）。
  out.platform = typeof device.platform === 'string' ? device.platform : 'android';
  try {
    if (typeof device.screenSize === 'function') {
      const s = await device.screenSize();
      if (s) out.size = `${s.w}x${s.h}`;
    } else if (typeof device.size === 'string') {
      out.size = device.size;
    } else if (device.size && typeof device.size === 'object') {
      out.size = `${device.size.w}x${device.size.h}`;
    }
  } catch {
    // 设备快照失败不阻塞收尾
  }
  return out;
}

function pickModel(model) {
  if (!model) return null;
  // 只挑白名单字段，密钥类内容（如 apiKey）结构性不落盘
  return {
    family: model.family ?? null,
    name: model.name ?? null,
    baseUrlHash: model.baseUrlHash ?? null,
  };
}

// 全文兜底脱敏已抽到公共模块 ./redact.js（零依赖），解开与 report/recorder.js 的
// 双向动态 import 环（评审循环 import 硬伤）。此处 re-export 保持旧路径兼容，
// 外部消费方可继续从本模块或公共模块拿同一份 buildRedactor/redactDeep。
import { buildRedactor, redactDeep } from './redact.js';
import { EVENTS_PROTOCOL_VERSION } from './events.js';
export { buildRedactor, redactDeep } from './redact.js';

export class RunRecorder {
  // reportDir：HTML 报告的落点（工作区布局下的 <instance>/report/）。
  // 缺省与 runsDir 同级（历史行为：报告落在 run 目录内）。传入时报告写到该目录——
  // 与 README/工作区布局承诺的 "report/ 生成 HTML 报告" 一致。
  // caseSnapshot：用例身份快照（src/session/case-snapshot.js 的 buildCaseSnapshot 产物）。
  // 缺省 null → run.json 不落该键，旧 run.json 形状不变（报告契约的可选字段）。
  // eventSinkFactory：(runId) => sink（src/recorder/events.js 的 createEventSink 产物）。
  // 用工厂而非直接传 sink：runId 在本构造内生成，而 file 模式的事件文件路径依赖 runId，
  // 调用方无法在构造前拿到它。缺省 null → 不发事件，记账行为与旧版逐字节一致。
  constructor({ runsDir = 'runs', reportDir = null, caseName = null, device = null, model = null, caseSnapshot = null, eventSinkFactory = null } = {}) {
    this.runId = `run-${stamp(new Date())}-${crypto.randomBytes(2).toString('hex')}`;
    this._runsDir = runsDir;
    this._reportDir = reportDir ?? runsDir;
    this._dir = path.join(runsDir, this.runId);
    this._jsonPath = path.join(runsDir, `${this.runId}.json`);
    fs.mkdirSync(this._dir, { recursive: true });
    fs.mkdirSync(this._reportDir, { recursive: true });
    this._startMs = Date.now();
    this._startedAt = localIso(this._startMs);
    this._caseName = caseName ?? null;
    this._caseSnapshot = caseSnapshot ?? null;
    this._device = device;
    this._model = pickModel(model);
    this._steps = [];
    this._stepStarts = [];
    this._assertions = [];
    this._network = [];
    this._rollbacks = [];
    this._engineLog = [];
    this._caseStepResults = [];
    this._contextLayers = [];
    this._uiDumps = [];
    // 模型往返耗时（报告「模型往返」的数据源）：_modelStats 是 run 级总账，首次记账才建——
    // 从未记过则 run.json 不落 modelStats 键；_pendingModelMs 是步骤外「模型决定下一步工具
    // 调用」的耗时，等紧随其后开始的步骤来认领。
    this._modelStats = null;
    this._pendingModelMs = 0;
    this._secrets = []; // { provider, key, value }
    this._pendingWrites = []; // attachScreenshot 的后台写盘 Promise，finish 前统一 await
    this._finished = false;
    // 崩溃安全：run.json 若只在 finish() 落盘，SIGKILL/OOM/设备断连会让整条 run 的步骤、
    // 断言、网络时间线全部丢失。改为记账后去抖增量落盘，崩溃后仍留下可解析的 partial JSON
    // （_partial 标记），finish 时覆写为最终态。
    this._partialTimer = null;
    this._partialWriting = null;
    this._partialPending = false;
    // 进度事件流（旁路）：seq 单调递增，平台据此发现丢行。
    // 工厂在建目录之后调用——file 模式的事件文件落在 runsDir，目录此时已就绪。
    // 工厂抛错只降级为「无事件」，不中断 run：事件是旁路，run.json 才是权威结果。
    // （模式合法性由 CLI 侧显式校验并响亮报错，这里只兜运行期 IO 类失败。）
    this._eventSink = null;
    this._eventSeq = 0;
    if (eventSinkFactory) {
      try { this._eventSink = eventSinkFactory(this.runId) ?? null; } catch { this._eventSink = null; }
    }
    // run_start 在构造末尾发：平台拿到 runId 即可开始跟踪本 run。
    this._emit('run_start', { case: this._caseName, stepCount: this._caseSnapshot?.stepCount ?? null });
  }

  // 发一条进度事件。旁路语义：sink 写失败绝不能影响 run（run.json 才是权威结果）。
  // 事件体过一遍 redactDeep 兜底——error/target 可能夹带明文 secret，
  // 而 step.result 的强制脱敏只覆盖 result 字段。
  _emit(type, payload = {}) {
    if (!this._eventSink) return;
    try {
      const event = {
        v: EVENTS_PROTOCOL_VERSION,
        runId: this.runId,
        seq: this._eventSeq++,
        at: Date.now() - this._startMs,
        type,
        ...payload,
      };
      const redact = buildRedactor(this._secrets);
      if (redact) redactDeep(event, redact);
      this._eventSink.write(event);
    } catch { /* 事件发送失败不影响 run */ }
  }

  // 去抖触发一次增量快照落盘（崩溃安全）。timer 不可靠（进程可能随时被杀），
  // 故同时保证「至少已发起过一次写盘」，不追求严格去抖语义。
  _schedulePartial() {
    if (this._finished) return;
    this._partialPending = true;
    if (this._partialTimer) return;
    this._partialTimer = setTimeout(() => {
      this._partialTimer = null;
      this._flushPartial().catch(() => { /* 快照写失败不阻断 run */ });
    }, 500);
    // 不因快照挂住进程退出
    if (typeof this._partialTimer.unref === 'function') this._partialTimer.unref();
  }

  // 写增量快照：与 finish() 的最终写互斥（同一时刻只允许一个写盘在途）
  //
  // 关键：_partialWriting 必须在 await 之前赋值。若先 await _buildDoc()（内部有
  // snapshotDevice 的真实设备 IO，耗时可达数百 ms）再赋值，finish() 会看到
  // _partialWriting 仍是 null 而不等待——于是 finish 先写最终态，迟到的快照
  // 随后把已完成的 run 覆盖回 status:'running' + _partial:true（已复现）。
  async _flushPartial() {
    if (this._finished) return;
    // _partialWriting 是 Promise 哨兵（null=空闲）：显式与 null 比较，避免把 Promise
    // 直接当布尔条件（S6544），语义与真假判断完全一致。
    if (this._partialWriting !== null) {
      // 上一次还在写 → 标记待重试，等它结束再写
      this._partialPending = true;
      return;
    }
    this._partialPending = false;
    // 整个「构建 doc + 写盘」包进同一个 Promise，让 finish() 能正确等待
    this._partialWriting = (async () => {
      const doc = await this._buildDoc('running', 0, true);
      // 构建期间可能已被 finish() 收尾 → 放弃本次快照（最终态已由 finish 写好）
      if (this._finished) return;
      const redact = buildRedactor(this._secrets);
      if (redact) redactDeep(doc, redact);
      const tmp = `${this._jsonPath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
      try {
        await fsp.writeFile(tmp, JSON.stringify(doc, null, 2), 'utf8');
        // rename 前二次确认：finish 可能恰好在 writeFile 期间完成收尾
        if (this._finished) {
          await fsp.rm(tmp, { force: true }).catch(() => {});
          return;
        }
        await fsp.rename(tmp, this._jsonPath);
      } catch (e) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
    })();
    try {
      await this._partialWriting;
    } finally {
      this._partialWriting = null;
    }
    if (this._partialPending && !this._finished) {
      this._schedulePartial();
    }
  }

  get dir() {
    return this._dir;
  }

  // 已记账的步骤数（run 循环用于检测"空轮"：prompt 后无工具调用且无文本）
  get stepCount() {
    return this._steps.length;
  }

  // 最近一条已记账步骤的摘要（run 循环逐步日志用）
  get lastStepInfo() {
    const s = this._steps[this._steps.length - 1];
    if (!s) return null;
    return { index: s.index, type: s.type, result: s.result, durationMs: s.durationMs };
  }

  // 返回 index >= fromIndex 的已记账步骤（run 循环检测本轮是否调过动作类工具）
  stepsSince(fromIndex) {
    return this._steps.filter((s) => s.index >= fromIndex);
  }

  get jsonPath() {
    return this._jsonPath;
  }

  // B 的 secret_get/sms_read 拿到值后登记，供 finish 全文兜底扫描
  registerSecret({ provider, key, value }) {
    if (!provider || !key) throw new Error('registerSecret 需要 provider 与 key');
    this._secrets.push({ provider, key, value: value ?? null });
  }

  // 登记后台任务（取证截图链/写盘），finish 前循环排空。
  // 用循环而非单次 Promise.all：链 Promise resolve 时可能又挂入新的写盘 Promise。
  trackPending(promise) {
    if (promise && typeof promise.then === 'function') this._pendingWrites.push(promise);
  }

  // 公开排空入口：信号退出路径（gracefulExit）也需等齐在途截图写盘
  flushPending() {
    return this._drainPending();
  }

  async _drainPending() {
    while (this._pendingWrites.length) {
      const batch = this._pendingWrites.splice(0, this._pendingWrites.length);
      await Promise.all(batch);
    }
  }

  // caseStepIndex：本步所属 YAML 用例步索引（可选；跑侧装配期传入，报告侧据此把
  // 引擎记账步归回 YAML 步，侧边栏可按 YAML 步分组对照，不再读时启发式猜算）。
  startStep(type, target = null, caseStepIndex = null) {
    if (this._finished) throw new Error('run 已收尾，不能再 startStep');
    const absStart = Date.now();
    const index = this._steps.length;
    const step = {
      index,
      type,
      target,
      startedAt: absStart - this._startMs,
      durationMs: null,
      result: null,
      locate: null,
      screenshot: null,
      error: null,
    };
    if (caseStepIndex != null) step.caseStepIndex = caseStepIndex;
    this._steps.push(step);
    this._stepStarts.push(absStart);
    // 步骤外带工具调用的模型轮次（模型决定本次动作的时间）由本步认领，只认领一次。
    // 这段时间发生在本步计时窗口开始之前，不计入 durationMs——用 modelOutsideMs 标出，
    // 报告端才能把「总时长 = 各步耗时 + 步骤外的模型往返 + 未记账开销」对平。
    if (this._pendingModelMs > 0) {
      step.modelMs = this._pendingModelMs;
      step.modelOutsideMs = this._pendingModelMs;
      this._pendingModelMs = 0;
    }
    this._emit('step_start', { index, stepType: type, target });
    return {
      index,
      end: (opts = {}) => {
        if (this._finished) throw new Error('run 已收尾，不能再 end');
        if (step.result !== null) throw new Error(`step ${index} 已 end，不能重复收口`);
        const { result = 'ok', locate = null, secret = null, error = null, thought = null } = opts ?? {};
        step.durationMs = Date.now() - absStart;
        step.result = result;
        step.locate = locate; // 原样透传（§1.4）
        step.error = error;
        if (thought != null) step.thought = thought;
        if (secret) {
          if (!secret.provider || !secret.key) throw new Error('secret 需要 provider 与 key');
          // 结果字段强制脱敏（§14.1 / §19.7）
          step.result = `[REDACTED:${secret.provider}:${secret.key}]`;
          if (secret.value != null) this.registerSecret(secret);
        }
        this._schedulePartial();
        // 事件在脱敏之后发出：step.result 已替换，且 _emit 还会过一遍 redactDeep 兜底。
        // locate 只透传 strategy/bounds：完整对象含缓存字段，单行体积不可控。
        this._emit('step_end', {
          index,
          stepType: step.type,
          result: step.result,
          durationMs: step.durationMs,
          error: step.error,
          strategy: locate?.strategy ?? null,
          bounds: locate?.bounds ?? null,
        });
      },
    };
  }

  // 模型往返耗时记账。此前报告的「模型往返」按步骤类型汇总 ai* 步骤的耗时，而 agent 每轮
  // 调工具前的模型耗时不落在任何步骤上——实测一次 117 秒的运行模型调用合计 68.2 秒，报告显示 2ms。
  // 数据源：agent 主循环每轮 assistant 消息的 durationMs（subscribeModelTurns）、小模型
  // HTTP 调用的墙钟耗时（createChatClient）。
  // 归属规则：
  // - 步骤打开期间发生的轮次记到该步（steps[].modelMs；步骤嵌套时归最内层未收口的步骤），
  //   这段时间在本步计时窗口内，已计入 durationMs；
  // - 步骤外且带工具调用的轮次 = 模型「决定下一步动作」的时间，挂给紧随其后开始的步骤：
  //   同样累加进 steps[].modelMs，并用 steps[].modelOutsideMs 标出它在本步计时窗口之外
  //   （不计入 durationMs）；
  // - 步骤外且无工具调用的轮次（收尾文本轮）不归属任何步骤。
  // 全部轮次都进 run 级总账（modelStats）；未落到步骤上的部分由报告端用总账减去各步认领值得出。
  // durationMs 缺失或非法的轮次不记账（SDK 对未计时的消息不下发该字段）。
  recordModelTurn({ durationMs, toolCalls = 0 } = {}) {
    if (this._finished) return;
    const ms = Number(durationMs);
    if (!Number.isFinite(ms) || ms < 0) return;
    if (!this._modelStats) this._modelStats = { turns: 0, totalMs: 0, maxMs: 0 };
    this._modelStats.turns += 1;
    this._modelStats.totalMs += ms;
    if (ms > this._modelStats.maxMs) this._modelStats.maxMs = ms;
    for (let i = this._steps.length - 1; i >= 0; i--) {
      const step = this._steps[i];
      if (step.result === null) {
        step.modelMs = (step.modelMs ?? 0) + ms;
        return;
      }
    }
    if (Number(toolCalls) > 0) this._pendingModelMs += ms;
  }

  // 落 PNG（契约签名同步返回 string 路径）。写盘用异步后台，避免 writeFileSync
  // 在每个动作步阻塞事件循环（PNG 可达 MB 级，--parallel 时冻结其它设备 IO）。
  // 路径先同步算好返回，写盘挂入 _pendingWrites，finish() 前统一 await 保证收尾完整。
  attachScreenshot(stepIndex, pngBuffer) {
    const file = `step-${stepIndex}.png`;
    const abs = path.join(this._dir, file);
    const rel = toPosix(path.join(this._runsDir, this.runId, file));
    const step = this._steps[stepIndex];
    if (step) step.screenshot = rel;
    this._pendingWrites.push(fsp.writeFile(abs, pngBuffer).catch(() => { /* 截图写失败不阻断 run */ }));
    return rel;
  }

  // 断言判定输入截图（Task 14）：与 step 索引无关，文件名 assert-<i>.png。
  // 判定输入可能是压缩 JPEG（mimeType=image/jpeg），但文件名统一 .png 简化消费方——
  // MIME 由报告端 dataURL 头按文件魔数表达（见 report/recorder.js toDataURL）。
  // 与 attachScreenshot 同走 _pendingWrites 后台写盘，finish() 前统一排空保证落盘完整。
  attachAssertionShot(assertIndex, buffer) {
    const file = `assert-${assertIndex}.png`;
    const abs = path.join(this._dir, file);
    const rel = toPosix(path.join(this._runsDir, this.runId, file));
    this._pendingWrites.push(fsp.writeFile(abs, buffer).catch(() => { /* 截图写失败不阻断 run */ }));
    return rel;
  }

  addUiDump(relPath) {
    this._uiDumps.push(relPath);
    this._schedulePartial();
  }

  // 扩展字段（评审 C-P2）：screenshotId=判定输入截图相对路径、evidenceSource=判定依据
  // （dataset/screen）、nudges=催答轮数。三者可选，缺省不落键——旧调用点与旧报告形状不变。
  addAssertion({ text, passed, reason = null, screenshotId = null, evidenceSource = null, nudges = 0 } = {}) {
    const a = { text, passed, reason };
    if (screenshotId != null) a.screenshotId = screenshotId;
    if (evidenceSource != null) a.evidenceSource = evidenceSource;
    if (nudges > 0) a.nudges = nudges;
    this._assertions.push(a);
    this._schedulePartial();
    this._emit('assert', { text, passed: a.passed, reason, evidenceSource });
  }

  addNetworkEvent({ at, profile } = {}) {
    this._network.push({ at, profile });
    this._schedulePartial();
    this._emit('network', { profile });
  }

  addRollback({ stepIndex, reason, recovered } = {}) {
    this._rollbacks.push({ stepIndex, reason, recovered });
    this._schedulePartial();
    this._emit('rollback', { stepIndex, reason, recovered });
  }

  // 引擎直执行步骤的 run 内记录（ctx.engineLog）落 run.json：失败步（含降级后仍失败）
  // 是终态判定与排查的依据，不能只留在内存里
  setEngineLog(log) {
    this._engineLog = Array.isArray(log) ? log : [];
    this._schedulePartial();
  }

  // YAML 步级结果（报告契约 §2.2）：侧边栏按 YAML 步展示与详情面板「AI 回答」的数据源。
  // 未执行的 YAML 步（fail-fast / timeout 跳过）不落条目——缺省即未执行。
  recordCaseStep({ index, status, durationMs = 0, answer = null, error = null, datasets = null } = {}) {
    if (!Number.isInteger(index) || index < 0) throw new Error('recordCaseStep.index 必须是非负整数');
    if (!CASE_STEP_STATUSES.includes(status)) {
      throw new Error(`recordCaseStep.status 必须是 ${CASE_STEP_STATUSES.join('|')}，收到 "${status}"`);
    }
    const item = {
      index,
      status,
      durationMs: Number.isFinite(Number(durationMs)) ? Math.max(0, Number(durationMs)) : 0,
      answer: answer == null ? null : String(answer),
      error: error == null ? null : String(error),
    };
    // 提取结果（可选）：本步写入的数据集名与行数据；空数组/缺省不落键（旧形状不变）
    if (Array.isArray(datasets) && datasets.length) {
      item.datasets = datasets
        .filter((d) => d && typeof d === 'object' && typeof d.name === 'string' && d.name)
        .map((d) => ({
          name: d.name,
          count: Number.isFinite(Number(d.count)) ? Math.max(0, Number(d.count)) : 0,
          total: Number.isFinite(Number(d.total)) ? Math.max(0, Number(d.total)) : 0,
          rows: Array.isArray(d.rows) ? structuredClone(d.rows) : [],
        }));
      if (!item.datasets.length) delete item.datasets;
    }
    this._caseStepResults.push(item);
    this._schedulePartial();
  }

  setContextLayers(layers) {
    if (!Array.isArray(layers)) throw new Error('setContextLayers 需要数组');
    this._contextLayers = layers;
    this._schedulePartial();
  }

  // 组装 §14.1 形状的 run 文档。partial=true 时为崩溃安全的增量快照。
  async _buildDoc(status, exitCode, partial = false) {
    const doc = {
      runId: this.runId,
      case: this._caseName,
      status,
      exitCode,
      startedAt: this._startedAt,
      durationMs: Date.now() - this._startMs,
      device: await snapshotDevice(this._device),
      model: this._model,
      contextLayers: this._contextLayers,
      steps: this._steps,
      assertions: this._assertions,
      networkTimeline: this._network,
      rollbacks: this._rollbacks,
      engineLog: this._engineLog,
      artifacts: {
        // 与 steps[].screenshot 同一基准（相对 runsDir）——同一 artifacts 对象内
        // 混用绝对/相对路径会让跨机消费方无法用统一规则解析
        report: toPosix(path.join(this.runId, 'index.html')),
        uiDumps: this._uiDumps,
      },
    };
    // 增量快照标记：崩溃后据此判断 run 未正常收尾（最终态会覆写去掉该标记）
    if (partial) doc._partial = true;
    // 用例身份快照：可选字段，缺省不落键——旧调用点与旧 run.json 形状不变。
    // 深拷贝：快照须与运行期可能被改写的步骤对象解耦（报告端 redactDump 会原地改写）。
    if (this._caseSnapshot) doc.caseSnapshot = structuredClone(this._caseSnapshot);
    // YAML 步级结果：可选字段，从未记账不落键——旧 run.json 形状不变（报告契约 §2.2）。
    if (this._caseStepResults.length) doc.caseStepResults = this._caseStepResults.map((r) => ({ ...r }));
    // 模型往返总账：可选字段，从未记账不落键——旧 run.json 形状不变
    if (this._modelStats) doc.modelStats = { ...this._modelStats };
    return doc;
  }

  async finish(status, { exitCode = 0 } = {}) {
    if (this._finished) throw new Error('finish 不能重复调用');
    if (!STATUSES.includes(status)) {
      throw new Error(`finish.status 必须是 ${STATUSES.join('|')}，收到 "${status}"`);
    }
    this._finished = true;
    // 取消待触发的增量快照，并等在途快照写完，避免与最终写竞争
    if (this._partialTimer) {
      clearTimeout(this._partialTimer);
      this._partialTimer = null;
    }
    if (this._partialWriting !== null) {
      try { await this._partialWriting; } catch { /* 忽略 */ }
    }
    for (let i = 0; i < this._steps.length; i++) {
      if (this._steps[i].result === null) {
        this._steps[i].result = 'unfinished';
        this._steps[i].durationMs = Date.now() - this._stepStarts[i];
      }
    }
    const doc = await this._buildDoc(status, exitCode, false);
    const redact = buildRedactor(this._secrets);
    if (redact) redactDeep(doc, redact); // 无 secret 时短路，省一次全树遍历
    // 收尾前排空后台取证截图与写盘，保证 run.json 落盘时截图已在目录中
    await this._drainPending();
    const tmp = `${this._jsonPath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    await fsp.writeFile(tmp, JSON.stringify(doc, null, 2), 'utf8');
    await fsp.rename(tmp, this._jsonPath);
    // 默认产出 HTML 报告（与 JSON 同目录 report.html）：失败不阻断 run，只告警。
    // 截图以 assets 目录形态落盘（run 目录已有 png，无需再内联成 MB 级 base64）。
    // 传深拷贝：report 侧 redactDump 会原地改写 assertions.reason，不能污染返回给调用方的 doc。
    try {
      const { writeReport } = await import('../../report/recorder.js');
      // 报告写进 **report 目录**（工作区布局：<instance>/report/<runId>/index.html）。
      // writeReport 的 baseDir 取 dirname(outPath)，报告的截图副本会落到
      // <baseDir>/screenshots/ —— 若 outPath 在共享的 runs/ 根，全部 run 的截图副本都
      // 堆进同一个 runs/screenshots/，无上限增长且与 recorder 的原始 PNG 分离。
      // 放进 run 专属子目录后副本与原始截图同目录，随 run 一起归档。
      const htmlPath = path.join(this._reportDir, this.runId, 'index.html');
      await writeReport(structuredClone(doc), {
        outPath: htmlPath,
        mode: 'directory',
        groupName: this._caseName,
        runDir: this._runsDir,
        secrets: this._secrets,   // 全文兜底脱敏（与 CLI 路径同一份保证）
      });
      // 报告路径相对 runsDir（与 steps[].screenshot 同基准）
      doc.artifacts.report = toPosix(path.relative(this._runsDir, htmlPath));
      this._htmlPath = htmlPath;
      // 报告已生成：把 artifacts.report 同步回 JSON（二次写盘，代价可忽略）
      await fsp.writeFile(tmp, JSON.stringify(doc, null, 2), 'utf8');
      await fsp.rename(tmp, this._jsonPath);
    } catch (e) {
      console.warn(`[report] HTML 报告生成失败（run.json 已保存）：${e?.message ?? e}`);
    }
    // run_end 在 run.json 最终写盘之后发出：平台收到即可读完整结果，不会读到半成品。
    // 随后关闭 sink（jsonl-file 模式等缓冲落盘，否则进程退出可能截断末尾事件）。
    this._emit('run_end', { status, exitCode, durationMs: doc.durationMs });
    if (this._eventSink) {
      try { await this._eventSink.close(); } catch { /* 事件流关闭失败不影响 run */ }
    }
    return doc;
  }

  get htmlPath() {
    return this._htmlPath ?? null;
  }
}
