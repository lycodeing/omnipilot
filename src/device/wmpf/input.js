// WMPF 输入层：文本输入（原生聚焦通道 + 回读校验）与按键（enter/back/home）。
// ----------------------------------------------------------------------------
// 从 createDevice 闭包剥离。要点：
//   - 原生聚焦必须走真实输入通道：合成 TouchEvent 不会建立焦点，Input.insertText 会落空
//     （所以用 touch.cdpTouchTap 聚焦，而非手势层默认的合成点击）。
//   - 三个键位各对应一条渲染层脚本（render-scripts 单点管理），home 需要 ASK_WMPF_HOME。

import { buildActiveElementExpression, buildFillValueExpression, buildWxHomeExpression, buildWxBackExpression } from './render-scripts.js';
import { normalizeHomePath } from './targets.js';
import { sleep, errorMessage, centerOf } from './util.js';

const FOCUS_SETTLE_MS = 150;
const INSERT_SETTLE_MS = 120;
const HOME_RENDER_SETTLE_MS = 300;

/**
 * 创建输入/按键集合。
 * @param {object} deps session（会话）、touch（cdpTouchTap 真实触摸）、markDirty、homePath
 */
export function createInput({ session, touch, markDirty, homePath = null }) {
  async function readActiveInputValue() {
    const raw = await session.evaluate(buildActiveElementExpression());
    return raw ? JSON.parse(raw) : { tag: '', value: null };
  }

  async function inputText(bounds, text) {
    const value = String(text ?? '');
    try {
      const focus = await touch.cdpTouchTap(...centerOf(bounds));
      if (!focus.ok) return { ok: false, readBack: null, error: focus.error };
      await sleep(FOCUS_SETTLE_MS);
      await session.send('Input.insertText', { text: value });
      await sleep(INSERT_SETTLE_MS);
      let readBack = (await readActiveInputValue()).value;
      if (readBack !== value) {
        // 兜底：直接给聚焦元素赋 value 并派发 input（wx-input 的内层 input 也能收到）
        const fallback = await session.evaluate(buildFillValueExpression(value));
        const fallbackResult = fallback ? JSON.parse(fallback) : null;
        readBack = fallbackResult ? fallbackResult.value : null;
      }
      if (readBack != null && readBack !== value) {
        return { ok: false, readBack, error: `输入回读不一致: ${readBack} != ${value}` };
      }
      markDirty();
      return { ok: true, readBack, error: null };
    } catch (error) {
      markDirty();
      return { ok: false, readBack: null, error: errorMessage(error) };
    }
  }

  async function pressEnter() {
    try {
      await session.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      });
      await session.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r' });
      await session.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      });
      markDirty();
      return { ok: true };
    } catch (error) {
      markDirty();
      return { ok: false, error: `enter 失败: ${errorMessage(error)}` };
    }
  }

  async function goHome() {
    // 一键回首页（实测 2026-12-18）：wx.reLaunch 关闭所有页面后打开首页，页面栈与
    // 筛选状态一并重置——比逐级 back + 点底部 tab 快得多。首页路径需显式配置：
    // 渲染层 wx 没有 getLaunchOptionsSync，无法自动发现。
    const route = normalizeHomePath(homePath);
    if (!route) {
      return { ok: false, error: 'wmpf 回首页需要首页路径：设置环境变量 ASK_WMPF_HOME（如 pages/homenew/uptodateindex）或 createDevice({ homePath })' };
    }
    try {
      const raw = await session.evaluate(buildWxHomeExpression(route));
      const result = raw ? JSON.parse(raw) : null;
      markDirty();
      await sleep(HOME_RENDER_SETTLE_MS); // 页面栈切换是异步的，留一个渲染窗口；落点由调用方 wait_element 校验
      return result && result.ok ? { ok: true, url: result.url } : { ok: false, error: result?.error ?? 'home 失败' };
    } catch (error) {
      markDirty();
      return { ok: false, error: `home 失败: ${errorMessage(error)}` };
    }
  }

  async function goBack() {
    try {
      const raw = await session.evaluate(buildWxBackExpression());
      const result = raw ? JSON.parse(raw) : null;
      markDirty();
      return result && result.ok ? { ok: true } : { ok: false, error: result?.error ?? 'back 失败' };
    } catch (error) {
      markDirty();
      return { ok: false, error: `back 失败: ${errorMessage(error)}` };
    }
  }

  async function key(name) {
    const normalized = String(name ?? '').toLowerCase();
    if (normalized === 'enter' || normalized === 'return') return pressEnter();
    if (normalized === 'home') return goHome();
    if (normalized === 'back') return goBack();
    return { ok: false, error: `wmpf 平台暂不支持 key(${name})（仅 back/enter/home）` };
  }

  return { inputText, key, readActiveInputValue };
}
