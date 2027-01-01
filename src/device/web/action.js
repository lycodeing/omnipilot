// 动作封装（web 平台设计 §3）：Playwright mouse/keyboard → 契约点位动作。
// 点位解析复用共享层 point.js 的纯几何函数（resolvePoint/pickPoint/regionPoint，
// 无平台依赖，bounds/[x,y]/区域名语法跨端一致）。动作成功后由门面统一 markDirty。
// tap 响应判定走 DESIGN §5.4.3 延迟确认（lazy verify）：动作后只置脏不立即 dump，
// 下一次读树（locate/read/assert）同时完成「确认上一步」与「定位当前元素」。

import { resolvePoint } from '../point.js';
import { realpathSync } from 'node:fs';
import { basename, isAbsolute, resolve as resolvePath } from 'node:path';
import { WIN_ABSOLUTE_RE, isAbsoluteAnywhere, isInsideAnyRoot } from './path-guard.js';

/** 长按默认时长（毫秒），与 Android 门面同值 */
export const DEFAULT_LONG_PRESS_DURATION_MS = 800;
/** swipe 默认时长（毫秒），与契约缺省一致 */
export const DEFAULT_SWIPE_DURATION_MS = 300;
/** scroll 默认最大滚动次数 */
export const DEFAULT_SCROLL_MAX = 5;
/** scrollUntil 默认最大滚动次数 */
export const DEFAULT_SCROLL_UNTIL_MAX = 12;
/** scrollUntil 默认单步距离（屏高百分比）：小步抗过冲 */
export const DEFAULT_SCROLL_UNTIL_DISTANCE_PCT = 30;
/** scroll 单步默认距离（屏高百分比）：distancePct 未给时按 60% 视口高 wheel */
const DEFAULT_SCROLL_DISTANCE_PCT = 60;
/** wheel 后等待渲染追上的延时（毫秒）：headless Chrome 合成器出帧需要一拍 */
const WHEEL_SETTLE_MS = 120;
/** 拖拽分步数（mouse.move steps）：太少会被页面当 flick 忽略 */
const DRAG_STEPS = 12;

/** 内容语义方向 → wheel 增量符号（down=看下方内容=滚轮向下=deltaY 正） */
const WHEEL_SIGNS = { down: [0, 1], up: [0, -1], right: [1, 0], left: [-1, 0] };

/**
 * 归一化滚动方向：非法 direction 兜底 down（与 Android normalizeScrollDirection 同口径）。
 * 同时识别**中文方向词/描述**——生成模型和手写用例常写「向上」「向下」「向上滚动到证件图区域」，
 * 只认英文 up/down 时这些会被兜底成 down，导致「本该向上滚却向下滚」（实测：申请详情页
 * aiScroll「向上滚动到证件图区域」→ 实际向下滚，证件图滚出视口，后续断言判「未见」）。
 * 优先级：先精确英文四方向；否则从文本里找「上/下/左/右」意图（「向上」「往下」都算）。
 */
export function normalizeScrollDirection(direction) {
  const raw = String(direction ?? 'down').trim();
  const key = raw.toLowerCase();
  if (WHEEL_SIGNS[key]) return key;
  // 中文/混合描述：按出现的方向字判定（"向上滚动到…" → up；"往下翻" → down）
  if (/[上]/.test(raw) && !/[下]/.test(raw)) return 'up';
  if (/[下]/.test(raw) && !/[上]/.test(raw)) return 'down';
  if (/[左]/.test(raw) && !/[右]/.test(raw)) return 'left';
  if (/[右]/.test(raw) && !/[左]/.test(raw)) return 'right';
  // 同时出现「上」「下」等歧义描述：回看常见短语
  if (/(向上|回去|回看|上面|上方|顶部)/.test(raw)) return 'up';
  if (/(向下|往下|下方|底部)/.test(raw)) return 'down';
  return 'down';
}

/**
 * tap：点击 bounds 中心。响应判定按 DESIGN §5.4.3 延迟确认（lazy verify）：
 * 动作后只标记脏（门面 beforeAction），不立即 dump/截图——下一次读树同时完成
 * 「确认上一步生效」与「定位当前元素」，dump 次数保持页面切换量级而非步数量级。
 * 与 Android tap（runPointAction）同口径：ok 表示动作送达，不做即时验证。
 * @param {object} deps - { page, getSize }
 * @param {number[]|string} bounds - bounds / [x,y] / 区域名
 * @returns {Promise<{ok: boolean, latencyMs: number, error: string|null}>}
 */
export async function tap({ page, getSize }, bounds) {
  const startedAt = Date.now();
  try {
    const [x, y] = resolvePoint(bounds, await getSize());
    await page.mouse.click(x, y);
    return { ok: true, latencyMs: Date.now() - startedAt, error: null };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - startedAt, error: String(error?.message ?? error) };
  }
}

/** 显式时长归一：0 是合法值（瞬时手势），仅 null/undefined/NaN 落缺省；负值钳 0 */
function normalizeDurationMs(durationMs, fallbackMs) {
  const n = Number(durationMs);
  if (durationMs == null || !Number.isFinite(n)) return fallbackMs;
  return Math.max(0, n);
}

/**
 * longPress：mouse.down → 延时 → mouse.up（§3 表）。
 */
export async function longPress(page, bounds, durationMs = DEFAULT_LONG_PRESS_DURATION_MS, getSize) {
  const startedAt = Date.now();
  try {
    const [x, y] = resolvePoint(bounds, await getSize());
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(normalizeDurationMs(durationMs, DEFAULT_LONG_PRESS_DURATION_MS));
    await page.mouse.up();
    return { ok: true, latencyMs: Date.now() - startedAt, error: null };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - startedAt, error: String(error?.message ?? error) };
  }
}

/**
 * iframe 回读兜底（2026-12-31 能力补齐）：输入发生在 iframe 内控件时，主文档的
 * document.activeElement 是 IFRAME 元素（焦点在子文档内），主文档回读不到控件。
 * 遍历 page.frames()（跳过主 frame），找 activeElement 为输入控件的子 frame，读 value。
 * frames 无此能力（假 page/注入页）时返回 null，不抛错。
 * @param {object} page - Playwright Page
 * @returns {Promise<{value:string,isPassword:boolean,coversPoint:boolean,pointValue:string|null}|null>}
 */
async function readActiveElementInFrames(page) {
  try {
    if (typeof page.frames !== 'function') return null;
    const frames = page.frames();
    for (const frame of frames) {
      try {
        if (frame === page.mainFrame?.()) continue;
        const info = await frame.evaluate(() => {
          const el = document.activeElement;
          if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable)) return null;
          const isPassword = el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'password';
          const value = el.isContentEditable ? String(el.textContent ?? '') : String(el.value ?? '');
          return { value, isPassword };
        });
        if (info) {
          // 子 frame 的 activeElement 就是输入控件 → 按「已聚焦在该控件」处理（coversPoint=true）
          return { value: info.value, isPassword: info.isPassword, coversPoint: true, pointValue: null };
        }
      } catch { /* 跨域 frame evaluate 可能失败，继续下一个 */ }
    }
    return null;
  } catch { return null; }
}

/**
 * inputText：click 聚焦 → 全选清空 → keyboard.insertText → DOM value 回读校验（§3 表）。
 * 回读从 DOM value 读（a11y 快照对 password 框可能掩码/恒空，DOM value 是真实值）；
 * 密码框回读脱敏为等长掩码（与 Android readTextAt 掩码口径一致，凭据不落明文）。
 * 置脏语义（契约 §5.0.6 R1，对齐 Android inputTextImpl android/index.js:437）：
 * click 一旦发出即 onActionSent()——后续回读失败/焦点异常时页面也可能已变
 * （点击副作用/文本已插入被脚本改写），门面不得因 ok:false 跳过置脏。
 * 回读校验目标位置（对齐 Android readTextAt(point) 口径）：活动元素 rect 须覆盖
 * 点击点位，防 autofocus/焦点转移把文本送进别的框却误判 ok:true。
 * @param {object} deps - { page, getSize, onActionSent }
 * @param {number[]|string} bounds - 输入框位置
 * @param {string} text - 待输入文本
 * @param {object} [options] - { clear=true }
 * @returns {Promise<{ok: boolean, readBack: string|null, error: string|null}>}
 */
export async function inputText({ page, getSize, onActionSent = null }, bounds, text, { clear = true } = {}) {
  try {
    const [x, y] = resolvePoint(bounds, await getSize());
    const expected = String(text ?? '');
    await page.mouse.click(x, y);
    // 动作已发出：无条件通知门面置脏（R1 按动作发出判定，不按校验结果）
    if (onActionSent) onActionSent();
    if (clear) {
      // 全选清空：ControlOrMeta 由 Playwright driver 进程按**自身平台**解析
      // （coreBundle.js resolveSmartModifierString：process.platform==='darwin'→Meta，
      // 否则 Control）。launch 本机模式 driver 与浏览器同机，即浏览器平台，正确；
      // 二期 cdp 接管远端异平台 Chrome 时此解析不成立，需另行处理（勿按错误前提实现）。
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Backspace');
    }
    await page.keyboard.insertText(expected);
    // 回读：document.activeElement 的 value，且其 rect 须覆盖目标点位
    // （焦点被页面脚本转移到别的框时如实报错，不拿 B 框的值冒充 A 框回读）
    //
    // iframe 情况（2026-12-31 能力补齐）：输入在 iframe 内控件时，主文档 activeElement 是
    // IFRAME 元素（焦点在子文档内），document.activeElement 的回读拿不到控件 → 需逐个
    // frame 找 activeElement。做法：主文档取 readInfo 失败（activeElement 非输入控件）时，
    // 遍历 page.frames() 找 activeElement 为输入控件的子 frame，读其 value + 该控件相对
    // 子文档的 rect（需换算主文档坐标才能与点击点比较）。
    // iframe 控件在主文档坐标 = frame 的 frameElement().boundingBox() 的 x/y + border/padding + 控件 rect。
    // 简化：直接比较 value 即可（点击已发生，子 frame 的 activeElement 就是输入控件），
    // coversPoint 用子 frame 的 rect（相对子文档）与点击点在**子文档**坐标比较即可——由
    // 调用方 Playwright 的 boundingBox 换算。这里用 frame 内 activeElement 的 value 判定。
    let readInfo = await page.evaluate(([px, py]) => {
      const el = document.activeElement;
      if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable)) return null;
      const r = el.getBoundingClientRect();
      const coversPoint = px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
      const isPassword = el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'password';
      const value = el.isContentEditable ? String(el.textContent ?? '') : String(el.value ?? '');
      // 点击点位下方输入控件的值：焦点被脚本转移时据此判断「点击的那个框」是否真写入了文本
      const asInput = (n) => {
        if (!n) return null;
        if (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA' || n.isContentEditable) return n;
        return n.querySelector?.('input, textarea, [contenteditable=""], [contenteditable="true"]') ?? null;
      };
      let box = null;
      let cand = document.elementFromPoint?.(px, py) ?? null;
      for (let i = 0; i < 4 && cand && !box; i++) { box = asInput(cand); cand = cand.parentElement; }
      const pointValue = box ? (box.isContentEditable ? String(box.textContent ?? '') : String(box.value ?? '')) : null;
      return { value, isPassword, coversPoint, pointValue };
    }, [x, y]);
    // iframe 回读兜底：主文档 activeElement 是 IFRAME / 非输入控件时，找子 frame 的 activeElement
    if (readInfo == null) {
      readInfo = await readActiveElementInFrames(page);
    }
    if (readInfo == null) return { ok: false, readBack: null, error: '回读失败：焦点不在输入控件上' };
    const readBack = readInfo.isPassword ? '•'.repeat(readInfo.value.length) : readInfo.value;
    const valueMatches = readInfo.isPassword ? readInfo.value.length === expected.length : readInfo.value === expected;
    // 焦点转移（coversPoint=false）：Element Plus 等包装层点击后 activeElement 的 rect
    // 不覆盖点击点，但值其实已写入。判失败会让 agent 误以为没输进去而重输覆盖（boss-sit 登录失败根因）。
    // 优先用「点击点位下方输入框的值」核对，防 B 框值冒充 A 框；取不到该值时才退回回读值判定。
    const pointMatches = readInfo.pointValue != null
      && (readInfo.isPassword ? readInfo.pointValue.length === expected.length : readInfo.pointValue === expected);
    if (!readInfo.coversPoint) {
      if (readInfo.pointValue != null ? pointMatches : valueMatches) {
        return { ok: true, readBack, error: null, warning: '焦点落点与目标不完全一致，但回读值与预期一致' };
      }
      return { ok: false, readBack: null, error: '回读失败：焦点已不在目标输入框（页面脚本转移了焦点）' };
    }
    return {
      ok: valueMatches,
      readBack,
      error: valueMatches ? null : (readInfo.isPassword ? '密码框回读长度不一致（掩码比对）' : `回读不一致: 期望「${expected}」实际「${readBack}」`),
    };
  } catch (error) {
    return { ok: false, readBack: null, error: String(error?.message ?? error) };
  }
}

/**
 * swipe：drag（mouse.down → 分步 move+每步延时 → up）。from/to 为 bounds/[x,y]/区域名，
 * 区域名按 viewport 换算（resolvePoint 复用）。wheel 不适合任意起止点拖拽，统一 drag。
 * durationMs 语义与 Android input swipe 对齐＝整段手势时长（页面侧 mousedown→mouseup）。
 * 每步 move/waitForTimeout 各一次 CDP 串行往返，RPC 耗时会叠加进按住时长——
 * 用 deadline 调度扣除已消耗时间：每步延时 = 目标进度时刻 - 当前时刻，
 * RPC 慢时自动压缩后续延时，整段时长收敛到 ≈durationMs（负载下不再数倍穿透）。
 */
export async function swipe(page, from, to, { durationMs = DEFAULT_SWIPE_DURATION_MS } = {}, getSize) {
  const startedAt = Date.now();
  try {
    const size = await getSize();
    const [x1, y1] = resolvePoint(from, size);
    const [x2, y2] = resolvePoint(to, size);
    const totalMs = normalizeDurationMs(durationMs, DEFAULT_SWIPE_DURATION_MS);
    await page.mouse.move(x1, y1);
    await page.mouse.down();
    const downAt = Date.now();
    for (let step = 1; step <= DRAG_STEPS; step++) {
      const progress = step / DRAG_STEPS;
      await page.mouse.move(Math.round(x1 + (x2 - x1) * progress), Math.round(y1 + (y2 - y1) * progress));
      // deadline 调度：第 step 步应在 downAt + totalMs*progress 时刻完成；
      // 剩余延时扣除本步 move 的 RPC 耗时，已过 deadline 则不延时（尽力收敛）。
      const remaining = downAt + totalMs * progress - Date.now();
      if (remaining > 0) await page.waitForTimeout(remaining);
    }
    await page.mouse.up();
    return { ok: true, latencyMs: Date.now() - startedAt, error: null };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - startedAt, error: String(error?.message ?? error) };
  }
}

/**
 * 单步 wheel：内容语义 direction（down=前进），距离按视口尺寸百分比换算。
 * 鼠标先移到视口中心（wheel 作用于指针下的可滚动容器）。
 */
export async function wheelOnce(page, direction, size, distancePct = DEFAULT_SCROLL_DISTANCE_PCT) {
  const [sx, sy] = WHEEL_SIGNS[normalizeScrollDirection(direction)];
  const pct = Math.max(1, Math.min(100, Number(distancePct) || DEFAULT_SCROLL_DISTANCE_PCT));
  const deltaX = Math.round((size.w * pct) / 100) * sx;
  const deltaY = Math.round((size.h * pct) / 100) * sy;
  await page.mouse.move(Math.floor(size.w / 2), Math.floor(size.h / 2));
  await page.mouse.wheel(deltaX, deltaY);
  await page.waitForTimeout(WHEEL_SETTLE_MS);
}

/**
 * scroll：小步多次 wheel + 树 hash 变化判定（禁止截图 hash 做变化判定，§5.0.1 同口径）。
 * Web 的 a11y 快照 ~100ms 级（spike 实测），无需 Android 的像素签名快通道——
 * 每步直接 fresh dump 比 hash，到底（hash 不变）且 stopWhenNoChange 时提前停。
 * @returns {Promise<{scrolls: number, changed: boolean}>}
 */
export async function scroll({ page, getSize, dumpTree }, direction, { max = DEFAULT_SCROLL_MAX, stopWhenNoChange = true, distancePct = null } = {}) {
  const size = await getSize();
  const normalized = normalizeScrollDirection(direction);
  let previousHash = (await dumpTree({ fresh: true })).hash;
  let scrolls = 0;
  let changed = false;
  while (scrolls < max) {
    await wheelOnce(page, normalized, size, distancePct ?? DEFAULT_SCROLL_DISTANCE_PCT);
    scrolls++;
    const currentHash = (await dumpTree({ fresh: true })).hash;
    const moved = currentHash !== previousHash;
    previousHash = currentHash;
    if (moved) changed = true;
    else if (stopWhenNoChange) break;
  }
  return { scrolls, changed };
}

/** 修饰键别名 → 语义名（ctrl/meta 统一归为 ctrl，press 时映射 ControlOrMeta 跨平台）。 */
const MODIFIER_SEMANTIC = {
  ctrl: 'ctrl', control: 'ctrl', meta: 'ctrl', cmd: 'ctrl', command: 'ctrl',
  shift: 'shift', alt: 'alt',
};

/** 语义名 → Playwright press 修饰符串。 */
const MODIFIER_PRESS = {
  ctrl: 'ControlOrMeta', shift: 'Shift', alt: 'Alt',
};

/** 常见命名键（非单个字母）的 press 键名映射；字母/数字键走 KeyA 形式。 */
const NAMED_KEYS = {
  enter: 'Enter', tab: 'Tab', delete: 'Delete', backspace: 'Backspace', escape: 'Escape', esc: 'Escape',
  space: 'Space', arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', menu: 'ContextMenu',
  volume_up: 'AudioVolumeUp', volume_down: 'AudioVolumeDown',
};

/**
 * key：enter→Enter、back→history.back()；home/recent 无对应物返回 ok:false 附原因
 * （不擅自发明「home=回起始页」语义，§3 表）。tab/delete 等编辑键顺带支持（键盘直达）。
 * 组合键（2026-12-31 能力补齐）：`modifiers` 数组（ctrl/shift/alt/meta）→
 * `page.keyboard.press('ControlOrMeta+Shift+KeyZ')`。实测（tmp/probe/keycode-probe.mjs）：
 * 带修饰键时须用 `ControlOrMeta` + `Key*` 码（`Control+A` 大写不触发全选；`ControlOrMeta+A`
 * 与 `ControlOrMeta+KeyA` 均可）。
 * @param {object} page - Playwright Page
 * @param {string} name - 键名（enter/back/tab/delete/menu/... 或单个字母 a-z/数字 0-9）
 * @param {{modifiers?: string[]}} [opts]
 */
export async function key(page, name, { modifiers = [] } = {}) {
  const keyName = String(name ?? '').toLowerCase();
  const mods = Array.isArray(modifiers) ? modifiers.map((m) => String(m).toLowerCase()) : [];
  try {
    if (keyName === 'back' && mods.length === 0) {
      // goBack 返回 null = 无历史可退（不算失败）；抛错 = 导航真失败（渲染器崩溃/超时），
      // 不得吞掉——引擎收到 ok:true 会以为已后退，在错误页面上继续定位。
      try {
        await page.goBack({ waitUntil: 'domcontentloaded' });
        return { ok: true, error: null };
      } catch (error) {
        return { ok: false, error: `back 导航失败: ${String(error?.message ?? error)}` };
      }
    }
    if (keyName === 'home' || keyName === 'recent' || keyName === 'app_switch') {
      return { ok: false, error: `web 平台不支持按键 ${keyName}：浏览器无 Home/最近任务对应物` };
    }
    let base = null;
    if (NAMED_KEYS[keyName]) base = NAMED_KEYS[keyName];
    // 字母走 Key*（KeyA），数字走 Digit*（Digit0..Digit9）：
    // Playwright USKeyboardLayout 键名（coreBundle 实测）：数字键不是 `Key1`（Unknown key）。
    else if (/^[a-z]$/i.test(keyName)) base = `Key${keyName.toUpperCase()}`;
    else if (/^[0-9]$/.test(keyName)) base = `Digit${keyName}`;
    if (!base) return { ok: false, error: `不支持的按键: ${name}（可用: enter/back/tab/delete/menu/单字母/数字/方向键等）` };
    const pressMods = [];
    for (const m of mods) {
      const semantic = MODIFIER_SEMANTIC[m];
      if (!semantic) return { ok: false, error: `不支持的修饰键: ${m}（可用: ctrl/shift/alt/meta）` };
      const press = MODIFIER_PRESS[semantic];
      if (!pressMods.includes(press)) pressMods.push(press);
    }
    await page.keyboard.press([...pressMods, base].join('+'));
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}
// Windows 绝对路径形态与「路径包含判定」共用 path-guard.js（download/storage_state 同口径）。
export function fileNameOf(filePath) {
  // basename 跨平台识别 / 与 \ 两种分隔符：node:path 的 basename 在 POSIX 上只认 `/`，
  // Windows 路径 C:\tmp\a.png 会把整串当文件名返回（回执里显示错误文件名）。
  const raw = String(filePath ?? '');
  const norm = raw.replace(/\\/g, '/');
  return basename(norm) || null;
}

/**
 * 路径约束：filePath 来自模型/外部胶水层，等于「外部输入 → 本地文件读取」直连通道。
 * 未配置 allowRoots 时（默认）拒绝绝对路径，只允许相对当前工作目录（上传目录）的路径；
 * 配置 allowRoots（数组，绝对目录）时，文件必须落在其中某个根内（字面 resolve 后比较，
 * 阻断 .. 逃逸）。符号链接的真实路径由 upload.apply 的 realpath 校验兜底。
 * 相对路径的基准：无 allowRoots 时为 cwd，有 allowRoots 时为 roots[0]。
 * @param {string} filePath 待上传路径
 * @param {string[]|null} allowRoots 允许的根目录列表（绝对路径）；null=只允许工作区内相对路径
 * @returns {{ok:boolean, resolved:string|null, error:string|null}}
 */
export function constrainFilePath(filePath, allowRoots = null) {
  const raw = String(filePath ?? '').trim();
  if (!raw) return { ok: false, resolved: null, error: '上传路径为空' };
  const roots = Array.isArray(allowRoots) && allowRoots.length
    ? allowRoots.map((r) => resolvePath(String(r)))
    : [process.cwd()];
  // 跨平台判绝对：Windows 盘符/UNC 在 POSIX 上也必须拒绝，否则会被当相对文件名
  // 拼到 cwd 后面（实测 `C:\Windows\system.ini` 曾返回 ok=true）。
  if (!allowRoots && isAbsoluteAnywhere(raw)) {
    return { ok: false, resolved: null, error: `上传路径必须是工作区内的相对路径（收到绝对路径 ${raw}）：如需上传任意目录请显式配置 allowRoots` };
  }
  // 配了 allowRoots 时，Windows 绝对路径本机无法解析成有意义的根内路径，
  // 一律拒绝（resolve 会把它拼成 <root>/C:\... 这种畸形路径）。
  if (allowRoots && WIN_ABSOLUTE_RE.test(raw)) {
    return { ok: false, resolved: null, error: `上传路径不在允许目录内（${roots.join(', ')}）：${raw}` };
  }
  const target = isAbsolute(raw) ? resolvePath(raw) : resolvePath(roots[0], raw);
  if (!isInsideAnyRoot(target, roots)) {
    return { ok: false, resolved: null, error: `上传路径不在允许目录内（${roots.join(', ')}）：${raw}` };
  }
  return { ok: true, resolved: target, error: null };
}

/**
 * 真实路径校验：constrainFilePath 只做字面 resolve，符号链接可以指向允许根之外。
 * 上传前必须解析真实路径（realpath）并重新校验仍在允许根内（按真实根比较），
 * 防止「根内符号链接 → 根外敏感文件」绕过 allowRoots。
 * 目标必须已存在：不存在/不可读在此显式报错，不把失败拖到 setInputFiles 的内部文案。
 * @param {{resolved:string}} constrained constrainFilePath 的结果
 * @param {string[]|null} allowRoots 允许的根目录列表（原始配置）
 * @returns {{ok:boolean, resolved:string|null, error:string|null}}
 */
function resolveRealUploadPath(constrained, allowRoots) {
  const roots = Array.isArray(allowRoots) && allowRoots.length
    ? allowRoots.map((r) => resolvePath(String(r)))
    : [process.cwd()];
  let realTarget;
  try {
    realTarget = realpathSync(constrained.resolved);
  } catch (error) {
    return { ok: false, resolved: null, error: `上传文件不存在或不可读（${constrained.resolved}）：${error?.code ?? error?.message ?? error}` };
  }
  let realRoots;
  try {
    realRoots = roots.map((root) => realpathSync(root));
  } catch (error) {
    return { ok: false, resolved: null, error: `上传允许目录不可读：${error?.message ?? error}` };
  }
  const inside = isInsideAnyRoot(realTarget, realRoots);
  if (!inside) {
    return { ok: false, resolved: null, error: `上传路径不在允许目录内（符号链接解析后为 ${realTarget}）：${constrained.resolved}` };
  }
  return { ok: true, resolved: realTarget, error: null };
}

/**
 * 校验并解析上传路径（支持单文件与多文件）。
 * 逐条走 constrainFilePath + realpath（防符号链接逃逸）；任一失败即整体拒绝，不触碰页面。
 * @param {string|string[]} filePaths - 本地文件路径（单个或数组）
 * @param {string[]|null} allowRoots - 允许的绝对目录根列表
 * @returns {{ok:boolean, resolved:string[], names:string[], error:string|null}}
 */
function resolveUploadPaths(filePaths, allowRoots) {
  const list = (Array.isArray(filePaths) ? filePaths : [filePaths]).map((p) => String(p ?? '').trim()).filter(Boolean);
  if (!list.length) return { ok: false, resolved: [], names: [], error: '上传路径为空' };
  const resolved = [];
  for (const filePath of list) {
    const constrained = constrainFilePath(filePath, allowRoots);
    if (!constrained.ok) return { ok: false, resolved: [], names: [], error: constrained.error };
    const real = resolveRealUploadPath(constrained, allowRoots);
    if (!real.ok) return { ok: false, resolved: [], names: [], error: real.error };
    resolved.push(real.resolved);
  }
  return { ok: true, resolved, names: resolved.map((p) => fileNameOf(p)), error: null };
}

/**
 * upload.apply：把本地文件塞进页面的 input[type=file]（Playwright setInputFiles）。
 * 原生文件选择框是系统对话框，VLM 点不到，只能走 DOM 层。
 * 定位策略按顺序尝试：spec.css → spec.label（按可见标签文本找最近的含 file-input 容器）
 * → 页面第一个 input[type=file]。
 * 用 label 时必须取「最小容器」：祖先容器也含同一段文本，会把多张图塞进第一个框。
 * CSS / label 命中多个控件时一律报歧义错误（不静默落到「页面第一个 file input」），
 * 多上传框页面下静默兜底会传错控件。
 *
 * 多文件（2027-01 评审 C4）：filePaths 为数组时**一次性** setInputFiles(数组)——逐次调用
 * 是替换语义（第二次会清掉第一次选的文件，实测最终只剩最后一个，工具却报 uploaded:2）。
 * 非 multiple 控件传多文件由浏览器/Playwright 报错，原样透传（不静默丢弃）。
 * @param {string|object} selectors - 选择器字符串，或 {css?, label?, within?}
 * @param {string|string[]} filePaths - 本地文件路径（单个或数组；受 allowRoots 约束）
 * @param {object} page - Playwright page
 * @param {{allowRoots?: string[]}} [opts] - allowRoots：允许上传的绝对目录根列表
 * @returns {Promise<{ok:boolean,error:string|null,fileName:string|null,fileNames:string[]}>}
 */
export const upload = {
  async apply(selectors, filePaths, page, opts = {}) {
    const spec = typeof selectors === 'string' ? { css: selectors } : (selectors || {});
    // 路径约束先行：不合规直接拒绝，不发任何网络/文件读请求。
    const prepared = resolveUploadPaths(filePaths, opts.allowRoots ?? null);
    if (!prepared.ok) return { ok: false, error: prepared.error, fileName: null, fileNames: [] };
    const { resolved, names } = prepared;
    const fileName = names[0] ?? null;
    // Playwright setInputFiles：单文件传字符串、多文件传数组（数组对单文件也合法，但保持
    // 既有单文件调用形态，兼容假 playwright 注入的既有测试桩）。
    const payload = resolved.length === 1 ? resolved[0] : resolved;
    const okResult = () => ({ ok: true, error: null, fileName, fileNames: names });
    const failResult = (error) => ({ ok: false, error, fileName: null, fileNames: [] });

    // 1) 显式 CSS 选择器：命中多个控件时报歧义（strict），不静默取首个。
    if (spec.css) {
      let count = 0;
      try { count = await page.locator(spec.css).count().catch(() => 0); } catch { count = 0; }
      if (count > 1) {
        return failResult(`CSS 选择器 "${spec.css}" 命中 ${count} 个文件控件，请用更精确的选择器或 label/within 限定`);
      }
      if (count === 1) {
        try {
          await page.locator(spec.css).setInputFiles(payload, { timeout: 15000 });
          return okResult();
        } catch (error) {
          return failResult(`CSS 命中控件但设置文件失败: ${String(error?.message ?? error)}`);
        }
      }
    }

    // 2) 按标签文本：用 TreeWalker 找到文本节点的最小含 file-input 祖先容器，
    //    只对该容器内的 input 设置文件。scope 可选（within 选择器）。
    //    命中多个不同控件说明标签不唯一，报歧义而不是静默用第一个。
    if (spec.label) {
      try {
        const scope = spec.within ? page.locator(spec.within) : page.locator('body');
        const handles = await scope.evaluateHandle((root, label) => {
          const found = [];
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            if (!node.textContent || !node.textContent.includes(label)) continue;
            let el = node.parentElement;
            while (el && el !== root.parentElement) {
              const input = el.querySelector('input[type=file]');
              if (input) { if (!found.includes(input)) found.push(input); break; }
              el = el.parentElement;
            }
          }
          return found;
        }, spec.label);
        const matched = await handles.evaluate((list) => (Array.isArray(list) ? list.length : 0)).catch(() => 0);
        if (matched > 1) {
          handleDispose(handles);
          return failResult(`标签 "${spec.label}" 命中 ${matched} 个文件控件，请用更精确的 label 或 within 限定`);
        }
        if (matched === 1) {
          // 直接对容器内的唯一 input 设置文件
          const element = await scope.evaluateHandle((root, label) => {
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
              if (!node.textContent || !node.textContent.includes(label)) continue;
              let el = node.parentElement;
              while (el && el !== root.parentElement) {
                const input = el.querySelector('input[type=file]');
                if (input) return input;
                el = el.parentElement;
              }
            }
            return null;
          }, spec.label);
          try {
            await element.asElement().setInputFiles(payload, { timeout: 15000 });
            return okResult();
          } finally {
            handleDispose(element);
            handleDispose(handles);
          }
        }
        handleDispose(handles);
      } catch (error) {
        return failResult(`按标签 "${spec.label}" 定位文件控件失败: ${String(error?.message ?? error)}`);
      }
    }

    // 3) 兜底：页面恰有 1 个 file input 才用；多个时报歧义（多上传框页面不得盲传第一个）。
    try {
      const all = page.locator('input[type=file]');
      const total = await all.count().catch(() => 0);
      if (total === 0) return failResult('未找到可用的文件输入控件');
      if (total > 1) return failResult(`页面有 ${total} 个文件控件，兜底路径无法确定目标：请提供 css 或 label 定位`);
      await all.first().setInputFiles(payload, { timeout: 15000 });
      return okResult();
    } catch (error) {
      return failResult(String(error?.message ?? error));
    }
  },
};

function handleDispose(handle) {
  try { handle?.dispose?.(); } catch { /* 释放失败不影响结果 */ }
}
