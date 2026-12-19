// 环境工具（§10）：net_profile / net_status / wait_idle / assert_no_crash / ui_dump
// 变化判定一律基于 UI 树 hash（§5.0.1），禁止截图判变。

import path from 'node:path';
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { NET_PROFILES } from '../device/android/net-profile.js';
import { confirmWrite, denied } from './action.js';

export function buildEnvTools(ctx) {
  const { device, recorder, opts } = ctx;
  const isWeb = ctx.platform?.name === 'web';
  // wait_element 默认超时按平台：轻量平台（web / wmpf / miniprogram，平台包 fastUi）转场快，
  // 单 selector 猜错白等满超时的代价更显眼（实测一次 10 秒、页面其实已加载）；Android 保持 10 秒。
  const defaultWaitTimeoutMs = ctx.platform?.fastUi === true ? 6_000 : 10_000;

  const netProfile = defineTool({
    name: 'net_profile',
    label: 'net_profile',
    description: '切换网络档位：off/2g/3g/4g/5g/airplane/cut/custom。弱网任务固定节奏：切档→观察→断言→恢复 off。',
    parameters: Type.Object({
      profile: Type.String({ description: NET_PROFILES.join('|') }),
    }),
    execute: async (_id, params) => {
      if (!NET_PROFILES.includes(params.profile)) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `未知档位 ${params.profile}，可选：${NET_PROFILES.join('/')}` }) }], details: { ok: false } };
      }
      const gate = await confirmWrite(ctx, 'net_profile', params.profile);
      if (!gate.allowed) return denied('net_profile');
      // 门面未实现 netSetProfile（typeof 探测）：预期 ok:false，不抛异常、不记账
      if (typeof device.netSetProfile !== 'function') {
        const body = { ok: false, error: '本平台不支持 net 命令（设备差异，属预期而非故障）', requested: params.profile };
        return { content: [{ type: 'text', text: JSON.stringify(body) }], details: { ok: false, profile: params.profile } };
      }
      // 切网前记录改动（§2.6）：run 收尾/中断时据此还原到改动前的档位。
      // recordNetMutation 读「当前档位」作 from，必须先于切换调用。
      try {
        const { recordNetMutation } = await import('../state-mutations.js');
        await recordNetMutation(ctx, device, params.profile);
      } catch (e) {
        console.warn(`[warn] 切网记账失败（${e.message}）：设备可能无法自动还原档位`);
        try { ctx.recorder?.addRollback?.({ stepIndex: ctx.currentStepIndex ?? null, reason: `切网记账失败：${e.message}`, recovered: false }); } catch { /* ignore */ }
      }
      const r = await device.netSetProfile(params.profile);
      if (!r.ok && ctx.stateMutations?.length) {
        // 切换失败（含 web 门面恒 ok:false 的预期降级）：页面网络状态未变，
        // 撤销刚记的 mutation——否则 run 收尾 restoreNetwork 对无档位平台
        // 报「网络还原失败需人工恢复」误导（spec §3 降级口径）。
        ctx.stateMutations.pop();
      }
      if (r.ok) {
        // 记账（§14.1 networkTimeline，at = 相对 run 起点的 ms）
        try {
          recorder?.addNetworkEvent?.({ at: Date.now() - (ctx.runStartMs || Date.now()), profile: params.profile });
        } catch { /* recorder 缺失不阻断 */ }
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ...r, requested: params.profile }) }], details: { ok: r.ok, profile: params.profile } };
    },
  });

  const netStatus = defineTool({
    name: 'net_status',
    label: 'net_status',
    description: '查询当前网络档位（记账 + 设备核验）。',
    parameters: Type.Object({}),
    execute: async () => {
      // 门面未实现 netStatus（typeof 探测）：返回预期 ok:false 而非抛异常
      if (typeof device.netStatus !== 'function') {
        const body = { ok: false, error: '本平台不支持 net 命令（设备差异，属预期而非故障）' };
        return { content: [{ type: 'text', text: JSON.stringify(body) }], details: body };
      }
      const r = await device.netStatus();
      // web 门面守契约形状返回 {profile:'unknown'}（spec §3 降级，与 Android 无 net 脚本
      // 设备同口径）：unknown 不是有效档位，按「不支持」回报，不伪装 ok:true。
      if (!NET_PROFILES.includes(r.profile)) {
        const body = { ok: false, profile: r.profile ?? null, error: '本平台不支持 net 命令（设备差异，属预期而非故障）' };
        return { content: [{ type: 'text', text: JSON.stringify(body) }], details: body };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...r }) }], details: { ok: true, profile: r.profile } };
    },
  });

  const waitIdle = defineTool({
    name: 'wait_idle',
    label: 'wait_idle',
    description: isWeb
      ? '等待画面稳定：连续两次 a11y 树 dump 相同即稳定（quiet=2，间隔 50ms；web 单次 dump ~100ms 级，通常亚秒完成）。点击/跳转后、断言前使用。'
      : '等待画面稳定：连续两次 UI 树 dump 相同即稳定（quiet=2，间隔 50ms；单次 dump 约 2.2s，故通常 4.5-5s）。点击/跳转后、断言前使用。',
    parameters: Type.Object({
      timeoutMs: Type.Optional(Type.Number({ description: '最长等待，默认 10000' })),
      quiet: Type.Optional(Type.Number({ description: '静默次数，默认 2' })),
    }),
    execute: async (_id, params) => {
      const timeoutMs = params.timeoutMs ?? 10_000;
      const r = await device.waitIdle({ quiet: params.quiet ?? 2, timeoutMs });
      // 未稳定不是成功终态：必须把 stable:false 如实交给模型/记账层，不能包装成 ok:true。
      if (!r.stable) {
        const error = `画面未在 ${timeoutMs}ms 内稳定（dump ${r.dumps} 次），请改用 wait_element 等标志元素或延长超时`;
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'WAIT_IDLE_TIMEOUT', error, ...r }) }],
          details: { ok: false, stable: false, code: 'WAIT_IDLE_TIMEOUT' },
        };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...r }) }], details: { ok: true, stable: r.stable } };
    },
  });

  const waitElement = defineTool({
    name: 'wait_element',
    label: 'wait_element',
    description: isWeb
      ? '等待元素出现（selector 同 read：text=/text*=/resourceId=/class=#index=）。支持 selectors 数组（任一命中即返回）。转场后**优先**用它等页面标志元素（web a11y 轮询 ~50ms 间隔，出现即返回，通常亚秒级）；只有无标志元素可等时才退回 wait_idle。'
      : '等待元素出现（selector 同 read：text=/text*=/resourceId=/class=#index=）。支持 selectors 数组（任一命中即返回，降低单 selector 猜错概率）。转场后**优先**用它等页面标志元素（出现即返回 2-6s）；只有无标志元素可等时才退回 wait_idle（动画期常等满超时 10-20s）。',
    parameters: Type.Object({
      selector: Type.Optional(Type.String({ description: '单个元素 selector' })),
      selectors: Type.Optional(Type.Array(Type.String(), { description: '多个候选 selector，任一出现即返回' })),
      timeoutMs: Type.Optional(Type.Number({ description: `最长等待，默认 ${defaultWaitTimeoutMs}` })),
    }),
    execute: async (_id, params) => {
      const sels = Array.isArray(params.selectors) && params.selectors.length
        ? params.selectors
        : (params.selector ? [params.selector] : []);
      if (!sels.length) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: '需要 selector 或 selectors 参数' }) }], details: { ok: false } };
      }
      const r = sels.length === 1
        ? await device.waitForElement(sels[0], { timeoutMs: params.timeoutMs ?? defaultWaitTimeoutMs })
        : await device.waitForAnyElement(sels, { timeoutMs: params.timeoutMs ?? defaultWaitTimeoutMs });
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: r.appeared, appeared: r.appeared, matched: r.matched ?? null, dumps: r.dumps }) }],
        details: { ok: r.appeared, appeared: r.appeared },
      };
    },
  });

  const assertNoCrash = defineTool({
    name: 'assert_no_crash',
    label: 'assert_no_crash',
    description: isWeb
      ? '断言页面未崩溃：浏览器存活 + 当前站点匹配。异常场景后必调。'
      : ctx.platform?.name === 'miniprogram'
        ? '断言小程序未崩溃：页面栈非空且当前页面存在。expectedPackage 只在明确知道目标页面路径时传；不确定请省略，不要猜路径。'
        : '断言目标应用未崩溃：前台包 + 进程存活。弱网/异常场景后必调。',
    parameters: Type.Object({
      expectedPackage: Type.Optional(Type.String({
        description: isWeb
          ? '期望的站点 origin（如 https://juejin.cn），缺省则只查页面存活'
          : ctx.platform?.name === 'miniprogram'
            ? '期望的小程序页面路径，缺省则只检查页面栈非空'
            : '期望的前台包名，缺省则只查当前前台进程存活',
      })),
    }),
    execute: async (_id, params) => {
      // 只认工具参数：opts.expectedPackage 从未被任何地方写入（全仓库零写入点），
      // 是个永不生效的回落配置——留着会让人以为可以在 CLI 层统一指定包名。
      const expected = params.expectedPackage || null;
      const r = await device.assertNoCrash(expected);
      const passed = r.ok && r.alive;
      try { recorder?.addAssertion?.({ text: `assert_no_crash ${expected || '(当前)'}`, passed, reason: r.error || null }); } catch { /* 忽略 */ }
      ctx.assertions?.push?.({ text: `assert_no_crash ${expected || '(当前)'}`, passed, reason: r.error || null });
      return { content: [{ type: 'text', text: JSON.stringify({ ...r, passed }) }], details: { ...r, passed } };
    },
  });

  const uiDump = defineTool({
    name: 'ui_dump',
    label: 'ui_dump',
    description: isWeb ? '把当前 a11y 树落盘取证（JSON），返回文件路径。' : '把当前 UI 树落盘取证（XML），返回文件路径。',
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: '落盘路径，缺省写到 run 目录' })),
    }),
    execute: async (_id, params) => {
      const ts = Date.now();
      // 缺省落 run 目录；无 recorder 时落工作区私有状态目录（不污染 cwd）
      const baseDir = recorder?.dir || ctx.stateDir || path.resolve('.ask');
      const fallback = path.join(baseDir, `ui-dump-${ts}.xml`);
      // 落盘范围限定在 run/state 目录内：模型给的 path 若直接采信（尤其绝对路径），
      // 就能把 UI dump 写到进程有权限的任意位置（/etc/passwd 等）。
      // 相对路径解析到 baseDir；绝对路径仅当已在 baseDir 内才接受，否则钳回。
      let target;
      if (!params.path) {
        target = fallback;
      } else {
        const abs = path.isAbsolute(params.path) ? path.resolve(params.path) : path.resolve(baseDir, params.path);
        const root = path.resolve(baseDir) + path.sep;
        target = abs.startsWith(root) ? abs : fallback;
        if (abs !== target) {
          console.warn(`[warn] ui_dump 路径 "${params.path}" 超出 run 目录，已改为 ${target}`);
        }
      }
      const p = await device.dumpToFile(target);
      // 取证登记（run.json artifacts.uiDumps 恒空修复）：仅当落点确实在 run 目录内才登记。
      // 路径基准与 steps[].screenshot 一致——posix 化、含 runsDir/runId 前缀
      // （见 recorder 的 toPosix(path.join(runsDir, runId, file))，同一 artifacts 对象内
      // 不许混基准）。无 recorder（ask 只读路径）或落 ctx.stateDir 兜底时无登记对象，跳过。
      try {
        if (recorder?.dir && typeof recorder.addUiDump === 'function') {
          const abs = path.resolve(p);
          if (abs.startsWith(path.resolve(recorder.dir) + path.sep)) {
            const rel = path.join(recorder.dir, path.relative(path.resolve(recorder.dir), abs));
            recorder.addUiDump(rel.split(path.sep).join('/'));
          }
        }
      } catch { /* 登记失败不阻断取证 */ }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, path: p }) }], details: { ok: true, path: p } };
    },
  });

  return [netProfile, netStatus, waitIdle, waitElement, assertNoCrash, uiDump];
}
