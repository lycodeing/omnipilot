// Web 浏览器能力工具（2026-12-31 能力补齐）：hover / dialog / pages / upload / download /
// viewport / route / storage_state / frames。
// 设计：设备门面契约扩展（src/device/web/index.js）；android/miniprogram/wmpf 不实现这些方法，
// 工具入口用 `typeof device.xxx === 'function'` 探测 → 明确 ok:false（不静默失败）。
// 本文件只调 ctx.device 门面（§2.3），不 import 平台实现内部模块。
// 通用逻辑，不含任何站点/业务专用知识（能力语义靠 L2 提示词 + skills/web-browser-capabilities.md）。

import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { textResult } from './perception.js';
import { confirmWrite, denied } from './action.js';
import { resolvePathInside } from '../device/web/path-guard.js';
import path from 'node:path';

/** 错误文案：平台不支持某能力时的统一格式 */
function unsupported(device, method) {
  return { ok: false, error: `当前平台不支持 ${method}（仅 web 平台可用）` };
}

/** 设备门面是否实现了该方法（跨平台降级探测） */
function has(device, method) {
  return typeof device?.[method] === 'function';
}

/**
 * 构造 Web 能力工具集（9 个：hover/dialog/pages/upload/download/viewport/route/storage_state/frames）。
 * @param {object} ctx - 运行上下文（device/recorder/stateDir/platform）
 * @returns {Array<object>} 工具定义数组
 */
export function buildWebCapabilityTools(ctx) {
  const { device, recorder } = ctx;
  const isWeb = ctx.platform?.name === 'web';
  const baseDir = recorder?.dir || ctx.stateDir || path.resolve('.ask');
  const locateWithCache = ctx.locateWithCache ?? ((target) => device.locate(target));

  // —— hover：语义定位并悬停（hover 菜单/tooltip 需悬停才进树）——
  const hover = defineTool({
    name: 'hover',
    label: 'hover',
    description: '语义定位并鼠标悬停到目标中心（hover 菜单/tooltip 需悬停才出现）。web 专用。',
    parameters: Type.Object({
      target: Type.String({ description: '目标描述（可见文本 / resource-id）' }),
    }),
    execute: async (_id, params) => {
      if (!isWeb || !has(device, 'hover')) return textResult(unsupported(device, 'hover'));
      const gate = await confirmWrite(ctx, 'hover', params.target);
      if (!gate.allowed) return denied('hover');
      const locate = await locateWithCache(params.target);
      if (!locate.ok || !locate.bounds) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'LOCATE_MISS', target: params.target, error: locate.error }) }], details: { ok: false, code: 'LOCATE_MISS', error: locate.error ?? '未找到目标' } };
      }
      const deviceResult = await device.hover(locate.bounds);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: deviceResult.ok, target: params.target, strategy: locate.strategy, bounds: locate.bounds, latencyMs: deviceResult.latencyMs, error: deviceResult.error }) }], details: { ok: deviceResult.ok, locate, error: deviceResult.error ?? null } };
    },
  });

  // —— dialog：设定下一次原生 alert/confirm/prompt 的处理策略（先设后触发）——
  const dialog = defineTool({
    name: 'dialog',
    label: 'dialog',
    description: '设定下一次浏览器原生对话框（alert/confirm/prompt）的处理策略：accept 接受 / dismiss 关闭 / auto 复位默认 dismiss / list 查看已处理记录。必须先设策略再触发点击（对话框出现会阻塞页面）。',
    parameters: Type.Object({
      action: Type.String({ description: 'accept | dismiss | auto（复位）| list（查看记录）' }),
      promptText: Type.Optional(Type.String({ description: 'prompt 对话框的输入文本（action=accept 时用）' })),
    }),
    execute: async (_id, params) => {
      if (!isWeb || !has(device, 'dialogPolicy')) return textResult(unsupported(device, 'dialog'));
      const action = String(params.action ?? '').toLowerCase();
      if (action === 'list') {
        const listed = await device.listDialogs();
        return textResult({ ok: true, ...listed });
      }
      if (action === 'accept' || action === 'dismiss') {
        const gate = await confirmWrite(ctx, 'dialog', `${action}${params.promptText ? `:${params.promptText}` : ''}`);
        if (!gate.allowed) return denied('dialog');
      }
      const r = await device.dialogPolicy({ action, promptText: params.promptText });
      return textResult(r);
    },
  });

  // —— pages：多标签管理（list / activate / close）——
  const pages = defineTool({
    name: 'pages',
    label: 'pages',
    description: '多标签管理：list 列出所有标签页（index/url/title/active）/ activate 切换到指定标签（index）/ close 关闭指定标签（缺省关当前；不能关最后一个）。',
    parameters: Type.Object({
      action: Type.String({ description: 'list | activate | close' }),
      index: Type.Optional(Type.Number({ description: '标签索引（从 0 开始；activate/close 用）' })),
    }),
    execute: async (_id, params) => {
      if (!isWeb || !has(device, 'listPages')) return textResult(unsupported(device, 'pages'));
      const action = String(params.action ?? 'list').toLowerCase();
      if (action === 'list') return textResult(await device.listPages());
      if (action === 'activate') {
        if (!has(device, 'activatePage')) return textResult(unsupported(device, 'activatePage'));
        const gate = await confirmWrite(ctx, 'pages', `activate ${params.index ?? ''}`);
        if (!gate.allowed) return denied('pages');
        return textResult(await device.activatePage(params.index));
      }
      if (action === 'close') {
        if (!has(device, 'closePage')) return textResult(unsupported(device, 'closePage'));
        const gate = await confirmWrite(ctx, 'pages', `close ${params.index ?? '当前'}`);
        if (!gate.allowed) return denied('pages');
        return textResult(await device.closePage(params.index));
      }
      return textResult({ ok: false, error: `未知 pages action: ${action}（可用 list/activate/close）` });
    },
  });

  // —— upload：把本地文件塞进 input[type=file] ——
  const upload = defineTool({
    name: 'upload',
    label: 'upload',
    description: '给文件输入控件（input[type=file]）设置本地文件。target 为输入框描述（或传 selector）；filePaths 为文件路径列表（只允许工作区内相对路径或允许目录内路径）。多文件会一次性设置（需控件支持 multiple）。',
    parameters: Type.Object({
      target: Type.Optional(Type.String({ description: '文件输入框的可见文本/标签描述（可选，缺省用页面唯一的 file input）' })),
      filePaths: Type.Array(Type.String(), { description: '要上传的文件路径列表' }),
    }),
    execute: async (_id, params) => {
      if (!isWeb || !has(device, 'uploadFile')) return textResult(unsupported(device, 'upload'));
      const files = (params.filePaths ?? []).map((f) => String(f ?? '').trim()).filter(Boolean);
      if (!files.length) return textResult({ ok: false, error: 'upload 需要 filePaths（至少一个文件路径）' });
      const gate = await confirmWrite(ctx, 'upload', files.join(', '));
      if (!gate.allowed) return denied('upload');
      // target → 语义定位。resourceId 可能是 DOM id 也可能是 data-testid（tree.js 两者
      // 合并在 resourceId），无法区分时拼 `#<testid>` 会指向不存在的元素（评审 I3 实测：
      // data-testid=file-main → #file-main 未命中，退回兜底后多控件页面报歧义）。
      // 对策：css 与 label 同时给出——upload.apply 的 css 分支 count=0 时会继续走
      // label 分支，两种锚（真 id / 可见标签）都能命中；testid 拼错也不会短路。
      let selectors = null;
      if (params.target) {
        const locate = await locateWithCache(params.target);
        const id = locate.ok && locate.identity ? (locate.identity.resourceId || '') : '';
        selectors = { ...(id ? { css: `#${cssEscape(id)}` } : {}), label: params.target };
      }
      // 多文件一次性设置（评审 C4：逐次调用是替换语义，最终只剩最后一个）
      if (files.length > 1) {
        if (!has(device, 'uploadFiles')) return textResult({ ok: false, error: '当前设备不支持多文件上传（仅 web）' });
        const r = await device.uploadFiles(selectors, files);
        return textResult({ ok: r.ok, uploaded: r.ok ? files.length : 0, total: files.length, fileNames: r.fileNames ?? [], error: r.error ?? null });
      }
      const r = await device.uploadFile(selectors, files[0]);
      return textResult({ ok: r.ok, uploaded: r.ok ? 1 : 0, total: 1, fileName: r.fileName ?? null, error: r.error ?? null });
    },
  });

  // —— download：等待/列出/保存下载 ——
  const download = defineTool({
    name: 'download',
    label: 'download',
    description: '文件下载：wait 等待下载（缺省取最早尚未消费的下载，已入队直接返回；返回文件名/路径/大小）/ list 列出已捕获的下载 / save 把下载另存到 destPath（限 run 目录内）。点击下载链接后调用。',
    parameters: Type.Object({
      action: Type.String({ description: 'wait | list | save' }),
      timeoutMs: Type.Optional(Type.Number({ description: 'wait 的超时毫秒（缺省 10000）' })),
      destPath: Type.Optional(Type.String({ description: 'save 的目标路径（限 run 目录内相对路径）' })),
      index: Type.Optional(Type.Number({ description: '指定第几个下载（缺省最近一个）' })),
    }),
    execute: async (_id, params) => {
      if (!isWeb || !has(device, 'waitForDownload')) return textResult(unsupported(device, 'download'));
      const action = String(params.action ?? 'wait').toLowerCase();
      if (action === 'wait') return textResult(await device.waitForDownload({ timeoutMs: params.timeoutMs ?? 10_000, index: params.index ?? null }));
      if (action === 'list') return textResult(await device.listDownloads());
      if (action === 'save') {
        if (!has(device, 'saveDownload')) return textResult(unsupported(device, 'saveDownload'));
        const safe = resolvePathInside(params.destPath, baseDir);
        if (!safe || safe.error) return textResult({ ok: false, error: safe?.error ?? 'save 需要 destPath' });
        return textResult(await device.saveDownload(safe.path, { index: params.index ?? null }));
      }
      return textResult({ ok: false, error: `未知 download action: ${action}（可用 wait/list/save）` });
    },
  });

  // —— viewport：响应式视口切换 ——
  const viewport = defineTool({
    name: 'viewport',
    label: 'viewport',
    description: '设置浏览器视口尺寸（响应式）：width/height 或 preset（mobile 375x667 / tablet 768x1024 / desktop 1280x800）。web 专用。',
    parameters: Type.Object({
      preset: Type.Optional(Type.String({ description: 'mobile | tablet | desktop' })),
      width: Type.Optional(Type.Number()),
      height: Type.Optional(Type.Number()),
    }),
    execute: async (_id, params) => {
      if (!isWeb || !has(device, 'setViewport')) return textResult(unsupported(device, 'viewport'));
      const PRESETS = { mobile: { width: 375, height: 667 }, tablet: { width: 768, height: 1024 }, desktop: { width: 1280, height: 800 } };
      let dims = null;
      if (params.preset) {
        dims = PRESETS[String(params.preset).toLowerCase()] ?? null;
        if (!dims) return textResult({ ok: false, error: `未知 preset: ${params.preset}（可用 mobile/tablet/desktop）` });
      } else if (params.width != null && params.height != null) {
        dims = { width: params.width, height: params.height };
      } else {
        return textResult({ ok: false, error: 'viewport 需要 preset 或 width+height' });
      }
      const gate = await confirmWrite(ctx, 'viewport', `${dims.width}x${dims.height}`);
      if (!gate.allowed) return denied('viewport');
      return textResult(await device.setViewport(dims));
    },
  });

  // —— frames：iframe 诊断（2027-01 评审 I5）——
  // 列出当前页面所有 frame（主文档 + 子 iframe，含 url/name/depth）。
  // 定位 iframe 内元素前可用它确认帧结构；iframe 内元素直接用语义定位即可
  // （bounds 已由树层换算为主文档坐标，无需切帧）。web 专用。
  const framesTool = defineTool({
    name: 'frames',
    label: 'frames',
    description: '列出当前页面的所有 frame（主文档 + iframe，含 url/name/depth）。诊断用，定位 iframe 内元素前确认可先调用。web 专用。',
    parameters: Type.Object({}),
    execute: async (_id) => {
      if (!isWeb || !has(device, 'listFrames')) return textResult(unsupported(device, 'frames'));
      return textResult(await device.listFrames());
    },
  });

  // —— route：网络 mock ——
  const route = defineTool({
    name: 'route',
    label: 'route',
    description: '网络请求 mock：给 URL pattern（Playwright glob，如 **/api/users）配置应答（status/body/headers/delayMs）或中断（abort）；action=clear 移除该 pattern 的 mock。body 为对象自动 JSON。',
    parameters: Type.Object({
      pattern: Type.String({ description: 'URL pattern（Playwright glob 语法，如 **/api/users）；action=clear 且 pattern=* 清全部' }),
      action: Type.Optional(Type.String({ description: 'fulfill（默认）| abort | clear' })),
      status: Type.Optional(Type.Number({ description: 'HTTP 状态码（缺省 200）' })),
      body: Type.Optional(Type.Any({ description: '响应体（对象自动 JSON 序列化）' })),
      headers: Type.Optional(Type.Object({}, { additionalProperties: true })),
      contentType: Type.Optional(Type.String()),
      delayMs: Type.Optional(Type.Number({ description: '响应前延迟毫秒（模拟慢接口）' })),
    }),
    execute: async (_id, params) => {
      if (!isWeb || !has(device, 'route')) return textResult(unsupported(device, 'route'));
      const action = String(params.action ?? 'fulfill').toLowerCase();
      if (action !== 'clear') {
        const gate = await confirmWrite(ctx, 'route', `${action} ${params.pattern}`);
        if (!gate.allowed) return denied('route');
      }
      const r = await device.route({
        pattern: params.pattern,
        action,
        status: params.status,
        body: params.body,
        headers: params.headers,
        contentType: params.contentType,
        delayMs: params.delayMs,
      });
      return textResult(r);
    },
  });

  // —— storage_state：登录态复用（保存/载入/清除）——
  const storageState = defineTool({
    name: 'storage_state',
    label: 'storage_state',
    description: '登录态复用：save 保存当前 cookies+localStorage 到文件 / load 从文件载入（cookies + localStorage 一并恢复，同页立即生效、新标签自动继承）/ clear 清空 cookies 与存储。path 限 run 目录内。',
    parameters: Type.Object({
      action: Type.String({ description: 'save | load | clear' }),
      path: Type.Optional(Type.String({ description: '状态文件路径（相对 run 目录；缺省 storage-state.json）' })),
    }),
    execute: async (_id, params) => {
      if (!isWeb || !has(device, 'saveStorageState')) return textResult(unsupported(device, 'storage_state'));
      const action = String(params.action ?? '').toLowerCase();
      const fileName = params.path || 'storage-state.json';
      const safe = resolvePathInside(fileName, baseDir);
      if (!safe || safe.error) return textResult({ ok: false, error: safe?.error ?? 'path 非法' });
      if (action === 'save') {
        const gate = await confirmWrite(ctx, 'storage_state', `save ${fileName}`);
        if (!gate.allowed) return denied('storage_state');
        return textResult(await device.saveStorageState(safe.path));
      }
      if (action === 'load') {
        const gate = await confirmWrite(ctx, 'storage_state', `load ${fileName}`);
        if (!gate.allowed) return denied('storage_state');
        return textResult(await device.loadStorageState(safe.path));
      }
      if (action === 'clear') {
        const gate = await confirmWrite(ctx, 'storage_state', 'clear');
        if (!gate.allowed) return denied('storage_state');
        if (has(device, 'clearStorageState')) return textResult(await device.clearStorageState());
        try {
          if (has(device, 'getPage')) {
            const p = device.getPage();
            await p.context().clearCookies();
            await p.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch { /* ignore */ } });
            return textResult({ ok: true, cleared: true });
          }
          return textResult({ ok: false, error: 'clear 需要页面上下文' });
        } catch (error) { return textResult({ ok: false, error: String(error?.message ?? error) }); }
      }
      return textResult({ ok: false, error: `未知 storage_state action: ${action}（可用 save/load/clear）` });
    },
  });

  return [hover, dialog, pages, upload, download, viewport, route, storageState, framesTool];
}

/** CSS id 转义（id 以数字开头等场景） */
function cssEscape(id) {
  if (typeof globalThis.CSS?.escape === 'function') return globalThis.CSS.escape(id);
  return String(id).replace(/([^\w-])/g, '\\$1');
}
