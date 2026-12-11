// 动作封装（web 平台设计 §3）：Playwright mouse/keyboard → 契约点位动作。
// 点位解析复用共享层 point.js 的纯几何函数（resolvePoint/pickPoint/regionPoint，
// 无平台依赖，bounds/[x,y]/区域名语法跨端一致）。动作成功后由门面统一 markDirty。
// tap 响应判定走 DESIGN §5.4.3 延迟确认（lazy verify）：动作后只置脏不立即 dump，
// 下一次读树（locate/read/assert）同时完成「确认上一步」与「定位当前元素」。

import { resolvePoint } from '../point.js';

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
    const readInfo = await page.evaluate(([px, py]) => {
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
    if (readInfo == null) return { ok: false, readBack: null, error: '回读失败：焦点不在输入控件上' };
    const readBack = readInfo.isPassword ? '•'.repeat(readInfo.value.length) : readInfo.value;
    const valueMatches = readInfo.isPassword ? readInfo.value.length === expected.length : readInfo.value === expected;
    // 焦点转移但值确实写入点击的那个框（Element Plus 等包装层点击后 activeElement 的 rect
    // 不覆盖点击点）：以「点击点输入框的值」为准判成功，避免 agent 误以为没输进去而重输覆盖。
    const pointMatches = readInfo.pointValue != null
      && (readInfo.isPassword ? readInfo.pointValue.length === expected.length : readInfo.pointValue === expected);
    if (!readInfo.coversPoint) {
      if (valueMatches && pointMatches) {
        return { ok: true, readBack, error: null, warning: '焦点落点与目标不完全一致，但点击点所在的输入框值一致' };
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

/**
 * key：enter→Enter、back→history.back()；home/recent 无对应物返回 ok:false 附原因
 * （不擅自发明「home=回起始页」语义，§3 表）。tab/delete 等编辑键顺带支持（键盘直达）。
 */
export async function key(page, name) {
  const keyName = String(name ?? '').toLowerCase();
  try {
    if (keyName === 'enter') {
      await page.keyboard.press('Enter');
      return { ok: true, error: null };
    }
    if (keyName === 'back') {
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
    const EDIT_KEYS = { tab: 'Tab', delete: 'Delete', menu: 'ContextMenu', volume_up: 'AudioVolumeUp', volume_down: 'AudioVolumeDown' };
    if (EDIT_KEYS[keyName]) {
      await page.keyboard.press(EDIT_KEYS[keyName]);
      return { ok: true, error: null };
    }
    return { ok: false, error: `不支持的按键: ${name}（可用: enter/back/tab/delete）` };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}
function fileNameOf(filePath) {
  const parts = String(filePath).split(/[\/]/);
  return parts[parts.length - 1] || null;
}

/**
 * upload.apply：把本地文件塞进页面的 input[type=file]（Playwright setInputFiles）。
 * 原生文件选择框是系统对话框，VLM 点不到，只能走 DOM 层。
 * 定位策略按顺序尝试：spec.css → spec.label（按可见标签文本找最近的含 file-input 容器）
 * → 页面第一个 input[type=file]。
 * 用 label 时必须取「最小容器」：祖先容器也含同一段文本，会把多张图塞进第一个框。
 * @param {string|object} selectors - 选择器字符串，或 {css?, label?, within?}
 * @param {string} filePath - 本地文件绝对路径
 * @param {object} page - Playwright page
 * @returns {Promise<{ok:boolean,error:string|null,fileName:string|null}>}
 */
export const upload = {
  async apply(selectors, filePath, page) {
    const spec = typeof selectors === 'string' ? { css: selectors } : (selectors || {});

    // 1) 显式 CSS 选择器
    if (spec.css) {
      try {
        const locator = page.locator(spec.css);
        if (await locator.count().catch(() => 0)) {
          await locator.setInputFiles(filePath, { timeout: 15000 });
          return { ok: true, error: null, fileName: fileNameOf(filePath) };
        }
      } catch { /* 落到下一策略 */ }
    }

    // 2) 按标签文本：用 TreeWalker 找到文本节点的最小含 file-input 祖先容器，
    //    只对该容器内的 input 设置文件。scope 可选（within 选择器）。
    if (spec.label) {
      try {
        const scope = spec.within ? page.locator(spec.within) : page.locator('body');
        const handle = await scope.evaluateHandle((root, label) => {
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
        const element = handle.asElement();
        if (element) {
          await element.setInputFiles(filePath, { timeout: 15000 });
          return { ok: true, error: null, fileName: fileNameOf(filePath) };
        }
      } catch { /* 落到兜底 */ }
    }

    // 3) 兜底：页面第一个 file input
    try {
      const locator = page.locator('input[type=file]').first();
      if (!(await locator.count().catch(() => 0))) {
        return { ok: false, error: '未找到可用的文件输入控件', fileName: null };
      }
      await locator.setInputFiles(filePath, { timeout: 15000 });
      return { ok: true, error: null, fileName: fileNameOf(filePath) };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error), fileName: null };
    }
  },
};
