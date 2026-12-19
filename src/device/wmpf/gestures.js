// WMPF 手势层：渲染层合成触摸（主通道）+ CDP dispatchTouchEvent（兜底）+ 高层手势
// （tap / longPress / swipe）。
// ----------------------------------------------------------------------------
// 从 createDevice 闭包剥离。坐标一律是顶层视口坐标；换算到活动 frame 的细节
// 由 render-scripts 的脚本在页面内完成（本模块不再手写浏览器侧模板）。

import { buildPressScript, buildSwipeScript } from './render-scripts.js';
import { DEFAULT_LONG_PRESS_MS, DEFAULT_SWIPE_DURATION_MS } from './constants.js';
import { sleep, errorMessage, centerOf } from './util.js';

const TAP_HOLD_MS = 50;
const TAP_SETTLE_MS = 60;
const CDP_TOUCH_GAP_MS = 40;
const SWIPE_STEP_MS = 40;

/**
 * 创建手势集合。
 * @param {object} deps session（会话）、markDirty（树缓存置脏）、screenSize（区域名换算用）
 */
export function createGestures({ session, markDirty, screenSize }) {
  // 渲染层合成触摸点击（uni-app @tap 同语义）。
  async function synthTouchTap(x, y) {
    try {
      const result = await session.runScript(buildPressScript({ x, y, holdMs: TAP_HOLD_MS, label: '点击点' }));
      return result && result.ok === false ? result : { ok: true };
    } catch (error) {
      return { ok: false, error: `渲染层合成 touch 点击失败: ${errorMessage(error)}` };
    }
  }

  // CDP 原生触摸（合成事件不可用时兜底；也用于输入聚焦——合成分支不建立原生焦点）。
  // press 与 release 是两条独立 CDP 命令，unknown 的收尾取舍见各分支注释
  // （对齐 miniprogram cdp-mp.dispatchPointerGesture 的 press/release 分支）。
  async function cdpTouchTap(x, y) {
    try {
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y, radiusX: 1, radiusY: 1, force: 1 }],
      });
    } catch (error) {
      if (error?.code === 'ACTION_COMMIT_UNCERTAIN') {
        // press 可能已送达：不重发 press，但必须尽力补发一条 release，否则目标停在按下态。
        // 补发失败静默（连接不可用等），原错误照常上报。
        await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }).catch(() => {});
        return { ok: false, error: `CDP dispatchTouchEvent 失败: ${errorMessage(error)}（touchStart 可能已送达，已尝试补发 touchEnd 释放按下态）` };
      }
      return { ok: false, error: `CDP dispatchTouchEvent 失败: ${errorMessage(error)}` };
    }
    try {
      await sleep(CDP_TOUCH_GAP_MS);
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      return { ok: true };
    } catch (error) {
      // release 的 unknown 绝不再补发：unknown 的语义正是「这条 touchEnd 可能已送达」，
      // 重复 release 会在同一坐标再触发一次业务点击（重复提交）。按下态要么已释放，
      // 要么随旧连接废弃而失效，无需也不得再补。
      return { ok: false, error: `CDP dispatchTouchEvent 失败: ${errorMessage(error)}` };
    }
  }

  async function tap(bounds) {
    const startedAt = Date.now();
    try {
      const [x, y] = centerOf(bounds);
      const synthesized = await synthTouchTap(x, y);
      if (!synthesized.ok) {
        const fallback = await cdpTouchTap(x, y);
        if (!fallback.ok) {
          return { ok: false, latencyMs: Date.now() - startedAt, error: `${synthesized.error}; ${fallback.error}` };
        }
      }
      await sleep(TAP_SETTLE_MS);
      markDirty();
      return { ok: true, latencyMs: Date.now() - startedAt, error: null };
    } catch (error) {
      markDirty();
      return { ok: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
    }
  }

  async function longPress(bounds, durationMs = DEFAULT_LONG_PRESS_MS) {
    const startedAt = Date.now();
    try {
      const [x, y] = centerOf(bounds);
      const holdMs = Math.max(200, Number(durationMs) || DEFAULT_LONG_PRESS_MS);
      const result = await session.runScript(buildPressScript({ x, y, holdMs, label: '长按点' }));
      if (result && result.ok === false) return { ok: false, latencyMs: Date.now() - startedAt, error: result.error };
      markDirty();
      return { ok: true, latencyMs: Date.now() - startedAt, error: null };
    } catch (error) {
      markDirty();
      return { ok: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
    }
  }

  async function swipeXY(from, to, { durationMs = DEFAULT_SWIPE_DURATION_MS, stepMs = SWIPE_STEP_MS } = {}) {
    try {
      const steps = Math.max(2, Math.min(16, Math.round(Number(durationMs) / Number(stepMs) || 8)));
      const result = await session.runScript(
        buildSwipeScript({ from: centerOf(from), to: centerOf(to), steps, stepMs }),
        { timeoutMs: Math.max(3000, durationMs + 2000) },
      );
      markDirty();
      if (result && result.ok === false) return { ok: false, error: result.error };
      return { ok: true };
    } catch (error) {
      markDirty();
      return { ok: false, error: `渲染层合成 touch 拖拽失败: ${errorMessage(error)}` };
    }
  }

  function resolvePoint(point, size) {
    if (Array.isArray(point) && (point.length === 4 || point.length === 2)) return centerOf(point);
    const region = String(point ?? '').toLowerCase();
    if (region === 'top') return [Math.floor(size.w / 2), Math.floor(size.h * 0.15)];
    if (region === 'bottom') return [Math.floor(size.w / 2), Math.floor(size.h * 0.85)];
    if (region === 'left') return [Math.floor(size.w * 0.15), Math.floor(size.h / 2)];
    if (region === 'right') return [Math.floor(size.w * 0.85), Math.floor(size.h / 2)];
    throw new Error(`未知区域名: ${point}（可用: top/bottom/left/right）`);
  }

  async function swipe(from, to, { durationMs = DEFAULT_SWIPE_DURATION_MS } = {}) {
    const size = await screenSize();
    const fromPoint = resolvePoint(from, size);
    const toPoint = resolvePoint(to, size);
    const result = await swipeXY(fromPoint, toPoint, { durationMs });
    return { ok: result.ok, error: result.error ?? null };
  }

  return { synthTouchTap, cdpTouchTap, tap, longPress, swipeXY, swipe };
}
