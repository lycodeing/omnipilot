// WMPF CDP 会话：WMPFDebugger 走「根 WebSocket + Target.attachToTarget(flatten)」模型，
// 与开发者工具的 ws://host:port/devtools/page/<id> 直连模型不同，因此单独实现最小会话层。
// 仅覆盖本平台用到的命令：Target.getTargets / Target.attachToTarget / Runtime.evaluate /
// Page.captureScreenshot / Input.dispatch*；没有事件订阅需求时事件直接丢弃。

const DEFAULT_COMMAND_TIMEOUT_MS = 15000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DefaultWebSocket = globalThis.WebSocket;

export class WmpfCdpError extends Error {
  constructor(message, { code = 'WMPF_CDP_ERROR', method = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'WmpfCdpError';
    this.code = code;
    this.method = method;
  }
}

function normalizePort(port) {
  const value = Number(port);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new WmpfCdpError(`CDP 端口非法: ${port}`, { code: 'WMPF_CDP_BAD_PORT' });
  }
  return value;
}

export function parseWmpfSerial(serial) {
  const source = String(serial ?? '').trim();
  const normalized = source || '127.0.0.1:62000';
  const matched = /^(?:cdp:|wmpf:)?([^:/\s]+):(\d+)$/.exec(normalized);
  if (!matched) {
    throw new WmpfCdpError(`wmpf 设备地址必须是 host:port 或 cdp:host:port，实际: ${source}`, { code: 'WMPF_CDP_BAD_SERIAL' });
  }
  return { host: matched[1], port: normalizePort(matched[2]) };
}

/**
 * 建立 WMPFDebugger CDP 根连接。
 * @param {object} options host/port/connectTimeoutMs/commandTimeoutMs/webSocketFactory
 * @returns {Promise<object>} { targets, attach, send, close, closed }
 */
export async function connectWmpfCdp({
  host = '127.0.0.1',
  port,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  webSocketFactory = DefaultWebSocket,
} = {}) {
  const safePort = normalizePort(port);
  if (typeof webSocketFactory !== 'function') throw new WmpfCdpError('webSocketFactory 必须是可调用构造器');
  const url = `ws://${host}:${safePort}/`;
  let ws;
  try {
    ws = new webSocketFactory(url);
  } catch (error) {
    throw new WmpfCdpError(`CDP 连接构造失败: ${error.message}`, { code: 'WMPF_CDP_CONNECT_FAILED', cause: error });
  }

  const pending = new Map();
  let nextId = 1;
  let closed = false;

  await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new WmpfCdpError(`CDP 连接握手超时(${connectTimeoutMs}ms): ${url}`, { code: 'WMPF_CDP_CONNECT_TIMEOUT' }));
    }, connectTimeoutMs);
    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', (event) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = event && (event.error || event.message);
      reject(new WmpfCdpError(`CDP 连接失败: ${raw && raw.message ? raw.message : raw || 'WebSocket 错误'}`, {
        code: 'WMPF_CDP_CONNECT_FAILED',
      }));
    });
  });

  const rejectAll = (message, code = 'WMPF_CDP_CLOSED') => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new WmpfCdpError(message, { code, method: entry.method }));
    }
    pending.clear();
  };

  ws.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.id == null) return; // 事件消息：本适配器不订阅，丢弃即可
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new WmpfCdpError(`${entry.method}: ${message.error.message ?? JSON.stringify(message.error)}`, {
        code: 'WMPF_CDP_COMMAND_FAILED', method: entry.method,
      }));
      return;
    }
    entry.resolve(message.result ?? {});
  });
  ws.addEventListener('close', () => {
    closed = true;
    rejectAll('CDP 连接已关闭');
  });

  function send(method, params = undefined, { sessionId = null, timeoutMs = commandTimeoutMs } = {}) {
    if (closed) return Promise.reject(new WmpfCdpError('CDP 连接已关闭', { code: 'WMPF_CDP_CLOSED', method }));
    const id = nextId++;
    const payload = { id, method };
    if (params !== undefined) payload.params = params;
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new WmpfCdpError(`${method} 超时(${timeoutMs}ms)`, { code: 'WMPF_CDP_TIMEOUT', method }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      try {
        ws.send(JSON.stringify(payload));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new WmpfCdpError(`${method} 发送失败: ${error.message}`, { code: 'WMPF_CDP_SEND_FAILED', method, cause: error }));
      }
    });
  }

  async function targets() {
    const result = await send('Target.getTargets');
    return Array.isArray(result.targetInfos) ? result.targetInfos : [];
  }

  async function attach(targetId) {
    const result = await send('Target.attachToTarget', { targetId, flatten: true });
    if (!result.sessionId) throw new WmpfCdpError('Target.attachToTarget 未返回 sessionId', { code: 'WMPF_CDP_ATTACH_FAILED' });
    return result.sessionId;
  }

  function close() {
    if (closed) return;
    closed = true;
    try { ws.close(); } catch { /* 已关闭 */ }
    rejectAll('CDP 连接已关闭');
  }

  return {
    url,
    targets,
    attach,
    send,
    close,
    get closed() { return closed; },
  };
}
