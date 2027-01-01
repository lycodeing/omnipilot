// 工具注册表工厂（§1.2 / §10）：buildTools(ctx) → ToolDefinition[]
// 工具内只调 ctx.device / ctx.store / ctx.recorder / ctx.mcp，禁止直接跑 adb（§2.3）。
// ctx 可选扩展字段：mcp（MCP 桥）、confirm（交互确认钩子）、chat（小模型客户端，ai 提取用）、
//                   vlm（VLM 定位函数）、runStartMs、currentStepIndex、lastThought（最近模型文本）。
// 记账包装：每个工具调用记录为 run.json 的一个 step（§14.1：type=工具名、locate 透传、
// 写动作成功后自动留一张"动作后截图"），报告与定位统计的数据源都在这里。

import { buildPerceptionTools } from './perception.js';
import { buildActionTools, ENGINE_ONLY_TOOLS } from './action.js';
import { buildEnvTools } from './env.js';
import { buildBasicTools } from './basic.js';
import { buildDataTools } from './data.js';
import { buildMcpTools } from './mcp.js';
import { buildScenarioTools } from './scenario.js';
import { buildWebCapabilityTools } from './web-capabilities.js';
import { createCachedLocate } from './locate-cache.js';
import { PROMPT_IMAGE_MAX_WIDTH, PROMPT_IMAGE_QUALITY } from '../session/loop-primitives.js';

function ensureLocateCache(ctx) {
  // 带缓存的定位在工具层共享一份（§1.5）：locate/tap/long_press/input/swipe 统一入口，
  // 避免动作工具绕过缓存（否则 cache 命中率会掉到 3%）
  if (!ctx.locateWithCache) {
    ctx.locateWithCache = createCachedLocate({ device: ctx.device, store: ctx.store, opts: ctx.opts, ctx });
  }
}

// —— 动作后观察（附图）与提前结束（final）共用的策略 ——

// 动作/等待类工具：执行后附一张动作后的压缩截图，模型一次往返同时拿到「结果 + 画面」。
// 「先看后动」规则要求每次操作后确认画面，但动作工具的返回原先只有文字——模型只能再调
// 一次 screen（实测一次运行 10 次 screen：模型 26.1 秒 + 执行 3.8 秒，占总耗时 15%）。
// hover（2026-12-31 能力补齐）：悬停是鼠标写动作（悬停后可能弹出菜单）→ 与 tap 同款附图。
export const OBSERVED_TOOLS = new Set(['tap', 'long_press', 'input', 'swipe', 'scroll', 'key', 'wait_element', 'wait_idle', 'launch', 'terminate', 'hover']);

// 平台开关：截图便宜的轻量平台（web / wmpf / miniprogram，平台包 fastUi）默认开；
// Android 的 adb 截屏 0.5~1.5s，历史运行里模型主动看屏的频率 0.27（动作+等待步），按成本摊算
// 大致打平 → 默认关（实测真机数据后再定）。ASK_ACTION_SHOT=1/0 可强制开关。
export function actionShotEnabled(platform, env = process.env) {
  const flag = String(env?.ASK_ACTION_SHOT ?? '').trim().toLowerCase();
  if (['1', 'true', 'on'].includes(flag)) return true;
  if (['0', 'false', 'off'].includes(flag)) return false;
  return platform?.fastUi === true;
}

// 是否给这次调用附图：
// - 引擎直执行（engine- 前缀）与计划回放（plan- 前缀）不是模型在看，不附；
// - 同一轮模型消息里并行发了多个调用时，只给同批最后一个会附图的调用附（中间态没用，还多截屏）；
// - 没有批次信息（直接调用/测试）视为最后一个。
function wantsObservation(ctx, toolName, callId) {
  if (!OBSERVED_TOOLS.has(toolName) || !actionShotEnabled(ctx?.platform)) return false;
  if (/^(engine|plan)-/.test(String(callId ?? ''))) return false;
  const batch = Array.isArray(ctx._turnToolCalls) ? ctx._turnToolCalls : null;
  if (batch && batch.length) {
    const idx = batch.findIndex((b) => b?.id === callId);
    if (idx >= 0) {
      for (let j = idx + 1; j < batch.length; j++) {
        if (OBSERVED_TOOLS.has(batch[j]?.name)) return false;
      }
    }
  }
  return true;
}

// 动作后观察包装：只包 OBSERVED_TOOLS；失败步（details.ok === false）同样附图（画面就是诊断依据）。
// 截屏与取证共用同一次：遮罩后的原图经 details._rawShot 交给 withRecording 入档（不进会话），
// 压缩图附在结果里。截屏/压缩失败不附图，取证仍走 withRecording 的异步兜底。
// 计时口径：观察截屏同步发生在 withRecording 的计时窗口内（步骤 durationMs 含本次截屏/遮罩/压缩，
// 轻量平台每步多约 0.1~0.5s；模型往返耗时 modelMs 不受影响）——报告「引擎操作」因此含取图成本。
// 截屏与批次：工具统一 executionMode:'sequential'（见 buildTools），同批步骤按序执行，
// 「同批最后一个会附图的调用」附的可能就是批次终态画面，不存在并发竞态。
export function withObservation(tool, ctx) {
  // 无 recorder（ask 只读问答路径）不观察：既省一次截屏，也不让 _rawShot（Buffer）进内存会话
  if (!OBSERVED_TOOLS.has(tool.name) || !ctx?.recorder) return tool;
  const execute = tool.execute;
  return {
    ...tool,
    execute: async (id, params, signal, onUpdate, execCtx) => {
      const res = await execute(id, params, signal, onUpdate, execCtx);
      if (!wantsObservation(ctx, tool.name, id)) return res;
      try {
        const { compressForContext } = await import('../image/png.js');
        const shot = await ctx.device.screencap();
        const raw = await redactShot(shot.buffer, ctx);
        const compressed = await compressForContext(raw, { maxWidth: PROMPT_IMAGE_MAX_WIDTH, quality: PROMPT_IMAGE_QUALITY });
        const data = compressed.buffer.toString('base64');
        // 最近一次观察：下一步开始需附图且足够新时直接复用，省一次截屏（见 buildStepInputs）
        ctx.lastObservation = { data, mimeType: compressed.mimeType, at: Date.now() };
        return {
          ...res,
          content: [...(res?.content ?? []), { type: 'image', data, mimeType: compressed.mimeType }],
          details: { ...(res?.details ?? {}), _rawShot: raw },
        };
      } catch {
        return res;
      }
    },
  };
}

// —— 提前结束本步（final + SDK terminate）——
// SDK 的 agent 核心：同一批工具结果**全部**带 terminate:true 时，循环不再发起下一次模型请求
//（pi-agent-core 1.6.0 AgentToolResult.terminate）。让模型在「成功即代表本步目标达成」的
// 调用上标 final:true（如 wait_element 等到目标页标志、data_store 落库成功），成功即结束本步，
// 省掉单独一轮「已完成」收尾文本（实测 11 轮 25.7 秒、占总耗时 13%）。失败不带 terminate →
// 循环照常继续，模型看到失败自行处理。纯动作工具不接受 final：动作本身不确定是否达成目标，
// 必须由能确认达成的调用（wait_element / wait_idle / 落库类 / 场景引擎）收尾。
export const FINAL_CAPABLE_TOOLS = new Set(['wait_element', 'wait_idle', 'data_store', 'data_extract', 'data_query', 'auto_flow', 'tap_each_row', 'web_form_flow']);

// 纯本地工具（不依赖设备、不改变画面）：照常记 step，但跳过取证截图——
// 无设备动作可取证，避免每次白跑一次 adb screencap（Android 0.5~1.5s）。
export const LOCAL_ONLY_TOOLS = new Set(['get_time', 'random', 'uuid', 'calc']);

// 「成功」判据（final 提前结束用）：ok 且非拒绝，且工具结果没自报未达成——
// - done === false（tap_each_row 轮数耗尽 / auto_flow / web_form_flow 未完成）不算达成；
// - data_extract 提取 0 行或剔除了全空行（warning / droppedNullRows：selector 未命中）不算达成，
//   否则模型会失去按结果换 selector 重提的机会，漏数据还被当成完成。
export function isFinalSuccess(toolName, details = {}) {
  if (details.ok === false || details.denied === true || details.done === false) return false;
  if (toolName === 'data_extract') {
    if (details.warning || Number(details.droppedNullRows) > 0) return false;
    if (Number(details.count) === 0) return false;
  }
  return true;
}

export function withStepCompletion(tool, ctx) {
  if (!FINAL_CAPABLE_TOOLS.has(tool.name)) return tool;
  const params = tool.parameters;
  const schema = params && typeof params === 'object' && params.type === 'object'
    ? {
        ...params,
        properties: {
          ...(params.properties ?? {}),
          final: { type: 'boolean', description: '本步最后一个调用且成功即代表目标达成时置 true：成功后立即结束本步（不必再回复），失败照常继续' },
        },
      }
    : params;
  const execute = tool.execute;
  return {
    ...tool,
    parameters: schema,
    execute: async (id, callParams, signal, onUpdate, execCtx) => {
      const res = await execute(id, callParams, signal, onUpdate, execCtx);
      if (callParams?.final !== true) return res;
      if (/^(engine|plan)-/.test(String(id ?? ''))) return res; // 引擎直执行 / 计划回放：不是模型在收尾
      if (!isFinalSuccess(tool.name, res?.details ?? {})) return res;
      ctx.stepFinalHit = { stepIndex: ctx.currentStepIndex ?? null, tool: tool.name };
      return { ...res, terminate: true };
    },
  };
}

// 平台工具面裁剪表：只列「该平台上调用必然失败 / 明确不支持」的工具——与其让模型调用了再吃
// 一个 ok:false（白付一轮往返），不如不放进工具面。依据（设备门面实现）：
// web/wmpf/miniprogram 的 netSetProfile 恒返回不支持、无 readSms 能力；wmpf 的 launch/terminate
// 提示走外部 wmpfctl；miniprogram 的 terminate 不支持；web_form_flow 只支持 web（scenario.js）；
// Web 能力补齐的 9 个工具（hover/dialog/pages/upload/download/viewport/route/storage_state/frames）仅 web。
const WEB_CAPABILITY_TOOLS = ['hover', 'dialog', 'pages', 'upload', 'download', 'viewport', 'route', 'storage_state', 'frames'];
const PLATFORM_EXCLUDED_TOOLS = {
  android: new Set(['web_form_flow', ...WEB_CAPABILITY_TOOLS]),
  web: new Set(['net_profile', 'sms_read']),
  miniprogram: new Set(['web_form_flow', 'terminate', 'net_profile', 'sms_read', ...WEB_CAPABILITY_TOOLS]),
  wmpf: new Set(['web_form_flow', 'launch', 'terminate', 'net_profile', 'sms_read', ...WEB_CAPABILITY_TOOLS]),
};

// 返回该平台模型可见的工具子集（只影响交给会话的工具数组；toolMap 仍保留全部工具，
// 引擎直执行与计划回放要用）。未知平台不裁剪（保守）。
export function visibleToolsForPlatform(tools, platformName) {
  const excluded = PLATFORM_EXCLUDED_TOOLS[String(platformName ?? '').toLowerCase()];
  if (!excluded) return tools;
  return tools.filter((tool) => !excluded.has(tool.name));
}

// 契约工具（41 个，§10 清单 + 场景循环工具层设计 §7 新增 auto_flow/web_form_flow + 基础本地工具 4 个
// + Web 能力补齐 9 个 hover/dialog/pages/upload/download/viewport/route/storage_state/frames）：模型工具面 = 契约工具面。
// 引擎专用工具（point_tap，坐标点击）**不在此列**——它只服务 allowCoords 用例的引擎直执行步，
// 注册给模型等于在模型侧放行像素坐标（DESIGN.md:978 禁止裸坐标）。见 buildEngineTools。
export function buildTools(ctx) {
  ensureLocateCache(ctx);
  return [
    ...buildPerceptionTools(ctx),
    ...buildActionTools(ctx),
    ...buildEnvTools(ctx),
    ...buildBasicTools(ctx),
    ...buildDataTools(ctx),
    ...buildMcpTools(ctx),
    ...buildScenarioTools(ctx),
    ...buildWebCapabilityTools(ctx),
  ]
    .filter((t) => !ENGINE_ONLY_TOOLS.has(t.name))
    // executionMode:'sequential'：同批多个调用按 assistant 源顺序串行执行（SDK 默认并行；设备本就串行，
    // 且顺序执行才能保证「同批只给最后一个调用附动作后截图」拿到的是批次终态、混批 final 判定不竞态）
    .map((t) => withRecording(withStepCompletion(withObservation({ ...t, executionMode: 'sequential' }, ctx), ctx), ctx));
}

// 引擎专用工具（不在 EXPECTED_TOOLS / 模型工具面）：仅由 buildToolCall 产出的调用命中。
// 与契约工具同款记账包装（坐标步在报告里也要有 step + 动作后截图）。
export function buildEngineTools(ctx) {
  ensureLocateCache(ctx);
  return buildActionTools(ctx)
    .filter((t) => ENGINE_ONLY_TOOLS.has(t.name))
    .map((t) => withRecording(t, ctx));
}

// §10 工具清单（26 个：感知5 + 操作9 + 环境6 + 数据扩展6）+ 场景循环工具层（设计 §7）auto_flow/web_form_flow + 基础工具 4 个 + Web 能力 9 个 = 41
export const EXPECTED_TOOLS = [
  // 感知
  'screen', 'uitree', 'locate', 'screen_diff', 'read',
  // 操作
  'tap', 'long_press', 'input', 'swipe', 'scroll', 'tap_each_row', 'key', 'launch', 'terminate',
  // 环境
  'net_profile', 'net_status', 'wait_idle', 'wait_element', 'assert_no_crash', 'ui_dump',
  // 数据与扩展
  'data_extract', 'data_query', 'data_store', 'secret_get', 'sms_read', 'test_account',
  // 场景循环（设计 §7：auto_flow 通用引擎 + web_form_flow Web 快路径）
  'auto_flow', 'web_form_flow',
  // 基础（本地纯计算/信息，不依赖设备）
  'get_time', 'random', 'uuid', 'calc',
  // Web 能力补齐（2026-12-31）：hover/dialog/pages/upload/download/viewport/route/storage_state/frames
  'hover', 'dialog', 'pages', 'upload', 'download', 'viewport', 'route', 'storage_state', 'frames',
];

function targetOf(params = {}) {
  return params.target ?? params.appId ?? params.packageName ?? params.provider ?? params.name
    ?? params.profile ?? params.direction ?? params.label ?? params.question
    ?? params.selector ?? (Array.isArray(params.selectors) ? params.selectors.join('|') : null)
    ?? params.expression ?? params.timezone ?? params.offset ?? params.kind ?? null;
}

// 截图入档前遮罩：用最近一次 dumpTree 的缓存树（cache.peek()）找 password 节点 bounds，
// 把凭据图像面填灰。无缓存树 / 遮罩失败一律用原图（尽力而为，不额外 dump、不阻断取证）。
async function redactShot(buf, ctx) {
  try {
    const { redactScreenshotForDevice } = await import('../device/screenshot-redact.js');
    return redactScreenshotForDevice(buf, ctx.device);
  } catch { return buf; /* 遮罩失败用原图（尽力而为） */ }
}

// 记账包装：不动工具自身逻辑，只在外层记 step（§14.1）
export function withRecording(tool, ctx) {
  const recorder = ctx?.recorder;
  if (!recorder) return tool;
  const execute = tool.execute;
  return {
    ...tool,
    execute: async (id, params, signal, onUpdate, execCtx) => {
      const handle = recorder.startStep(tool.name, targetOf(params), ctx.currentStepIndex);
      const secretsBefore = ctx.secretCalls?.length ?? 0;
      try {
        const res = await execute(id, params, signal, onUpdate, execCtx);
        const d = res?.details ?? {};
        const denied = d.denied === true;
        // 观察包装（withObservation）或 screen 工具已同步截好的遮罩原图：拿出来供入档复用，
        // 不留在 details 里进会话（大 buffer 不能随工具结果进上下文）。
        let observedRaw = null;
        let result = res;
        if (d && typeof d === 'object' && '_rawShot' in d) {
          const { _rawShot, ...rest } = d;
          observedRaw = _rawShot;
          result = { ...res, details: rest };
        }
        handle.end({
          result: denied ? 'cancelled' : d.ok === false ? 'failed' : 'ok',
          locate: d.locate ?? null,
          error: d.ok === false ? (d.error ?? d.code ?? 'failed') : null,
          thought: ctx.lastThought ?? null,
        });
        // secret 类工具拿到的值登记给 recorder，收尾时全文兜底脱敏（§19.7）
        const secret = ctx.secretCalls?.[secretsBefore];
        if (secret?.value != null) {
          try { recorder.registerSecret?.(secret); } catch { /* ignore */ }
        }
        try {
          if (tool.name === 'screen' && res?.content?.[0]?.type === 'image') {
            // 入档复用工具自己截的遮罩原图（details._rawShot）；缺失才补截一次。
            // 同步入档（不甩后台）：screen 是取证工具，截图缺失会让报告缺证。
            try {
              const raw = observedRaw
                ?? (typeof ctx.device?.screencap === 'function' ? (await ctx.device.screencap().catch(() => null))?.buffer : null)
                ?? Buffer.from(res.content[0].data, 'base64');
              recorder.attachScreenshot(handle.index, await redactShot(raw, ctx));
            } catch { /* 取证失败不影响动作 */ }
          } else if (!denied && !LOCAL_ONLY_TOOLS.has(tool.name)) {
            if (observedRaw) {
              // 观察包装已截好（动作后附图）：直接入档，不再二次截屏
              recorder.attachScreenshot(handle.index, observedRaw);
            } else {
              // 报告截图**全覆盖**（纯本地工具 LOCAL_ONLY_TOOLS 除外）：每个设备工具步都留终态截图——失败步的截图
              // 恰是诊断依据，只读工具（read/uitree/wait_element）的截图则是"决策当时画面"的证据。取证截图移出关键路径
              // （性能）：不 await（adb 回传 0.5~1.5s），serial 队列保证"截图排在下一动作
              // 之前"的画面时序；Promise 挂 recorder 待写队列，finish 前统一排空不丢图。
              // busy 态下 serial 队列可能被 40-55s 的长 dump 堵住，screencap 15s 客户端预算
              // 会排队超时 → 失败后隔 2s 重试，最多 3 次（穿透拥堵窗口）
              const chain = (async () => {
                for (let i = 0; i < 3; i++) {
                  try {
                    const shot = await ctx.device.screencap();
                    recorder.attachScreenshot(handle.index, await redactShot(shot.buffer, ctx));
                    return;
                  } catch { if (i < 2) await new Promise((r) => setTimeout(r, 2000)); }
                }
              })();
              recorder.trackPending?.(chain);
            }
          }
        } catch { /* 取证截图失败不影响动作 */ }
        return result;
      } catch (e) {
        // 工具执行异常不再上抛：转成结构化失败返回，让模型看到原因并可自行重试。
        // 上抛会穿透到 run 的步骤级 catch → 整个 run 判 error 并 break（冷启动期
        // wm size 未就绪会中断整条用例，见 VERIFICATION-REPORT §10）。
        const msg = String(e?.message ?? e);
        try { handle.end({ result: 'error', error: msg, thought: ctx.lastThought ?? null }); } catch { /* ignore */ }
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: msg, tool: tool.name }) }],
          details: { ok: false, error: msg, thrown: true },
        };
      }
    },
  };
}
