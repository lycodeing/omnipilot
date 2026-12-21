// WMPF CDP 会话管理：根连接生命周期 + 断线重连 + 命令级重试 + 渲染层求值。
// ----------------------------------------------------------------------------
// 从 createDevice 闭包剥离：此前连接/重连/求值嵌在门面里（~90 行），既难单测也难以
// 与其它职责隔离。本模块只关心「连上、保持、重连、把命令发出去、把 JS 求值结果拿回来」，
// 不感知小程序语义（树、手势、导航都建在它之上）。
//
// 重连语义（实测 2026-12-18）：小程序重载 / 调试器随 WMPF 主进程重启都会关闭根连接
// （miniapp 重连替换旧连接，代理连带关闭客户端 ws）——命令级 send 检测到可重试错误时
// 重连一次并重发命令；显式 close 后不再重连（响亮报错）。
// 重发只对只读命令成立：写命令（Input.*）投递状态未知时不得自动重发，见 send 注释。

import { connectWmpfCdp, WmpfCdpError } from './cdp/session.js';
import { pickTarget, appIdOf } from './targets.js';
import {
  DEFAULT_DUMP_TIMEOUT_MS, RECONNECT_ATTEMPTS, RECONNECT_DELAY_MS, RETRYABLE_CDP_CODES,
  SIDE_EFFECT_CDP_PREFIXES, NOT_SENT_CDP_CODES,
} from './constants.js';
import { sleep } from './util.js';

// 命令是否有副作用（输入/触摸：送达即改变页面状态）。
function hasSideEffect(method) {
  return SIDE_EFFECT_CDP_PREFIXES.some((prefix) => String(method).startsWith(prefix));
}

// 投递三态的传输层判定（与 miniprogram cdp-client 的 delivery 口径一致）：
// ws.send 抛异常 = 确认未发出（not_sent）；超时/断连未确认 = 响应可能丢失（unknown）。
function deliveryStateOf(error) {
  return NOT_SENT_CDP_CODES.has(error?.code) ? 'not_sent' : 'unknown';
}

/**
 * 建立 WMPF 设备会话。
 * @param {object} options endpoint（{host,port}）、appId、connect（连接工厂，测试可注入）、
 *   connectionOptions、onReconnect（重连成功回调，如置脏树缓存）、log（console 替身）
 * @returns {Promise<object>} 会话对象：send / evaluate / runScript / target / targetId / isAlive / close
 */
export async function createWmpfSession({
  endpoint = { host: '127.0.0.1', port: 62000 }, appId = null,
  connect = connectWmpfCdp, connectionOptions = {}, onReconnect = null, log = console,
} = {}) {
  let cdp = null;
  let target = null;
  let targetId = null;
  let sessionId = null;
  let closed = false;

  // 建立根连接 + 挑 target + attach（重连路径复用同一段逻辑）。
  async function connectSession() {
    const next = await connect({ ...endpoint, ...connectionOptions });
    try {
      const nextTarget = pickTarget(await next.targets(), appId);
      const nextSessionId = await next.attach(nextTarget.targetId);
      await next.send('Runtime.enable', {}, { sessionId: nextSessionId }).catch(() => {});
      await next.send('Page.enable', {}, { sessionId: nextSessionId }).catch(() => {});
      cdp = next;
      target = nextTarget;
      targetId = nextTarget.targetId;
      sessionId = nextSessionId;
    } catch (error) {
      try { next.close(); } catch { /* 已关闭 */ }
      throw error;
    }
  }

  await connectSession();

  // 断线重连：连接已关闭时按退避重试重建（主进程重启期间 target 列表短暂为空，重试覆盖窗口）。
  async function ensure() {
    if (cdp && !cdp.closed) return;
    if (closed) throw new WmpfCdpError('WMPF 设备已关闭', { code: 'WMPF_DEVICE_CLOSED' });
    let lastError = null;
    for (let attempt = 0; attempt < RECONNECT_ATTEMPTS; attempt++) {
      try {
        await connectSession();
        if (onReconnect) onReconnect(); // 重连后页面可能已变，宿主据此置脏树缓存
        log.warn(`[warn] WMPF CDP 重连成功（第 ${attempt + 1} 次尝试，appId=${appIdOf(target.url) ?? '?'}）`);
        return;
      } catch (error) {
        lastError = error;
        await sleep(RECONNECT_DELAY_MS);
      }
    }
    throw lastError ?? new WmpfCdpError('WMPF CDP 重连失败', { code: 'WMPF_CDP_RECONNECT_FAILED' });
  }

  // 命令级发送：只读命令断线/超时先重连再重试一次——长链路用例不因一次断链整条失败。
  // 写命令（Input.dispatchTouchEvent / Input.insertText / Input.dispatchKeyEvent 等）只在
  // 确认未发出（delivery=not_sent，如 ws.send 抛异常）时重试；投递状态未知（超时/断连未确认）
  // 时命令可能已被执行、只是响应丢了，重发会造成双次触摸/文本重复插入，故抛
  // ACTION_COMMIT_UNCERTAIN 交上层裁决（与 miniprogram cdp-mp.evalLogic 同口径）。
  async function send(method, params, { timeoutMs } = {}) {
    const sideEffect = hasSideEffect(method);
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      await ensure();
      try {
        return await cdp.send(method, params, { sessionId, timeoutMs });
      } catch (error) {
        lastError = error;
        if (attempt === 0 && RETRYABLE_CDP_CODES.has(error?.code)) {
          const delivery = deliveryStateOf(error);
          if (sideEffect && delivery !== 'not_sent') {
            const uncertain = new WmpfCdpError(
              `${method} 可能已执行但响应丢失（${error.code}），不自动重发`,
              { code: 'ACTION_COMMIT_UNCERTAIN', method, cause: error },
            );
            uncertain.delivery = delivery;
            throw uncertain;
          }
          // 重连重试前主动断开失效连接：超时/断连错误意味着当前连接不可用，不 close 的话
          // ensure() 会因 cdp.closed=false 直接复用同一条连接，重试形同虚设。
          try { cdp?.close(); } catch { /* 已关闭 */ }
          log.warn(`[warn] WMPF CDP ${error.code}（${method}），重连后重试一次`);
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  // Runtime.evaluate 求值（异常明细透出，不吞）。
  async function evaluate(expression, { timeoutMs = DEFAULT_DUMP_TIMEOUT_MS } = {}) {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, { timeoutMs });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`Runtime.evaluate 异常: ${description}`);
    }
    return result.result ? result.result.value : undefined;
  }

  // 渲染层执行并回传 JSON（awaitPromise 保证 async 表达式完成）。
  async function runScript(body, { timeoutMs = DEFAULT_DUMP_TIMEOUT_MS } = {}) {
    const expression = `(${body}).then((value) => JSON.stringify(value))`;
    const raw = await evaluate(expression, { timeoutMs });
    return typeof raw === 'string' && raw !== '' ? JSON.parse(raw) : null;
  }

  return {
    get target() { return target; },
    get targetId() { return targetId; },
    get sessionId() { return sessionId; },
    isAlive() { return !closed && !!cdp && !cdp.closed; },
    send,
    evaluate,
    runScript,
    close() {
      if (closed) return;
      closed = true;
      try { cdp?.close(); } catch { /* 已关闭 */ }
    },
  };
}
