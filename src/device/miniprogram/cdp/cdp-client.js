// CDP 底层客户端：零依赖的单 target Chrome DevTools Protocol 连接
// ----------------------------------------------------------------------------
// 基于 Node 内置 WebSocket（Node 22+）attach 到微信开发者工具（Electron 内核）。
// 传输错误统一携带 code/method/delivery，供输入层按“是否可能已提交”决定能否重放。

const DEFAULT_COMMAND_TIMEOUT_MS = 15000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;

const DefaultWebSocket = globalThis.WebSocket;


class CdpTransportError extends Error {
  constructor(message, { code = 'CDP_TRANSPORT_ERROR', method = null, delivery = 'not_sent', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CdpTransportError';
    this.code = code;
    this.method = method;
    this.delivery = delivery;
  }
}

function transportError(message, details) {
  return new CdpTransportError(message, details);
}

function socketOpenState(ws, factory) {
  const open = Number(factory && factory.OPEN);
  if (Number.isFinite(open)) return open;
  const instanceOpen = Number(ws && ws.OPEN);
  return Number.isFinite(instanceOpen) ? instanceOpen : 1;
}

function createSocket(factory, url) {
  try {
    return new factory(url);
  } catch (constructError) {
    // 允许测试和嵌入方注入普通工厂函数，同时保持 WebSocket 构造器兼容。
    // 只有「工厂不是构造器」这一种情况才降级调用：否则 class 构造器被无 new 调用必然抛出
    // 「cannot be invoked without 'new'」，那条错误会盖掉真正的构造失败原因（URL 非法、
    // 端口不可达等），排查成本极高。
    const notConstructor = /cannot be invoked without 'new'|is not a constructor/i.test(String(constructError.message || ''));
    if (!notConstructor) {
      throw constructError;
    }
    try {
      return factory(url);
    } catch (factoryError) {
      // 降级也失败时保留原始构造错误作为 cause，调用方仍能看到真实原因。
      // 两次调用可能抛出同一个 Error 对象（如工厂闭包缓存了错误）：直接赋 cause 会形成
      // error.cause === error 的自引用环，诊断遍历/序列化 cause 链时死循环。此时原样上抛
      // 该错误——它本身就是真实原因，无需再挂 cause。
      if (factoryError === constructError) throw factoryError;
      throw Object.assign(factoryError, { cause: constructError });
    }
  }
}

class CdpClient {
  constructor({
    webSocketUrl,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    webSocketFactory = DefaultWebSocket,
  } = {}) {
    if (!webSocketUrl) throw new Error('CdpClient 需要 webSocketUrl');
    if (typeof webSocketFactory !== 'function') throw new Error('webSocketFactory 必须为函数或构造器');
    this.webSocketUrl = webSocketUrl;
    this.commandTimeoutMs = Number(commandTimeoutMs) || DEFAULT_COMMAND_TIMEOUT_MS;
    this.connectTimeoutMs = Number(connectTimeoutMs) || DEFAULT_CONNECT_TIMEOUT_MS;
    this.webSocketFactory = webSocketFactory;
    this._ws = null;
    this._nextId = 0;
    this._pending = new Map();
    this._eventHandlers = new Map();
    this._closed = false;
    this._opened = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      let ws;
      const failHandshake = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._invalidate(error);
        reject(error);
      };

      try {
        ws = createSocket(this.webSocketFactory, this.webSocketUrl);
      } catch (error) {
        reject(transportError(`CDP 连接构造失败: ${error.message}`, {
          code: 'CDP_CONNECT_FAILED', method: 'connect', delivery: 'not_sent', cause: error,
        }));
        return;
      }
      this._ws = ws;

      const timer = setTimeout(() => {
        failHandshake(transportError(`CDP 连接握手超时(${this.connectTimeoutMs}ms)`, {
          code: 'CDP_CONNECT_TIMEOUT', method: 'connect', delivery: 'not_sent',
        }));
      }, this.connectTimeoutMs);

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._opened = true;
        resolve(this);
      });
      ws.addEventListener('message', (event) => this._onMessage(event.data));
      ws.addEventListener('error', (event) => {
        const raw = event && (event.message || event.error);
        const message = raw && raw.message ? raw.message : raw || 'WebSocket 错误';
        if (!settled) {
          failHandshake(transportError(`CDP 连接失败: ${message}`, {
            code: 'CDP_CONNECT_FAILED', method: 'connect', delivery: 'not_sent',
          }));
        }
      });
      ws.addEventListener('close', () => {
        if (!settled) {
          failHandshake(transportError('CDP 连接在握手完成前关闭', {
            code: 'CDP_CONNECT_CLOSED', method: 'connect', delivery: 'not_sent',
          }));
          return;
        }
        this._onClose();
      });
    });
  }

  send(method, params = {}) {
    const ws = this._ws;
    if (this._closed || !this._opened || !ws) {
      return Promise.reject(transportError(`CDP 已关闭，无法发送 ${method}`, {
        code: 'CDP_CONNECTION_CLOSED', method, delivery: 'not_sent',
      }));
    }
    if (ws.readyState !== socketOpenState(ws, this.webSocketFactory)) {
      const error = transportError(`CDP WebSocket 未处于 OPEN，无法发送 ${method}`, {
        code: 'CDP_SOCKET_NOT_OPEN', method, delivery: 'not_sent',
      });
      this._invalidate(error);
      return Promise.reject(error);
    }

    const id = ++this._nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        const error = transportError(`CDP 命令超时(${this.commandTimeoutMs}ms): ${method}`, {
          code: 'CDP_COMMAND_TIMEOUT', method, delivery: 'unknown',
        });
        reject(error);
        // 命令可能已被 IDE 执行但响应丢失；此连接已无法可靠配对后续响应，必须废弃。
        this._invalidate(error);
      }, this.commandTimeoutMs);

      this._pending.set(id, { resolve, reject, timer, method, sent: false });
      try {
        ws.send(JSON.stringify({ id, method, params }));
        const pending = this._pending.get(id);
        if (pending) pending.sent = true;
      } catch (error) {
        clearTimeout(timer);
        this._pending.delete(id);
        const wrapped = transportError(`CDP 命令发送失败 ${method}: ${error.message}`, {
          code: 'CDP_SEND_FAILED', method, delivery: 'not_sent', cause: error,
        });
        this._invalidate(wrapped);
        reject(wrapped);
      }
    });
  }

  async evaluate(expression, { returnByValue = true, awaitPromise = false } = {}) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue, awaitPromise });
    if (r && r.exceptionDetails) {
      throw new Error(`Runtime.evaluate 异常: ${r.exceptionDetails.text || 'unknown'}`);
    }
    return r && r.result ? r.result.value : undefined;
  }

  on(method, handler) {
    if (!this._eventHandlers.has(method)) this._eventHandlers.set(method, new Set());
    this._eventHandlers.get(method).add(handler);
    return () => {
      const set = this._eventHandlers.get(method);
      if (set) set.delete(handler);
    };
  }

  _onMessage(data) {
    let message;
    try {
      message = JSON.parse(data);
    } catch (error) {
      return;
    }
    if (message.id && this._pending.has(message.id)) {
      const { resolve, reject, timer, method } = this._pending.get(message.id);
      this._pending.delete(message.id);
      clearTimeout(timer);
      if (message.error) {
        reject(transportError(`CDP 错误 ${message.id}: ${JSON.stringify(message.error)}`, {
          code: 'CDP_PROTOCOL_ERROR', method, delivery: 'acknowledged',
        }));
      } else {
        resolve(message.result);
      }
      return;
    }
    if (message.method && this._eventHandlers.has(message.method)) {
      for (const handler of this._eventHandlers.get(message.method)) {
        try { handler(message.params); } catch (error) { /* 监听器异常不影响传输 */ }
      }
    }
  }

  _invalidate(reason) {
    if (this._closed) return;
    this._closed = true;
    this._opened = false;
    const ws = this._ws;
    if (ws) {
      try { ws.close(); } catch (error) { /* 忽略关闭异常 */ }
    }
    for (const [, pending] of this._pending) {
      clearTimeout(pending.timer);
      const delivery = pending.sent ? 'unknown' : 'not_sent';
      pending.reject(transportError(
        reason && reason.message ? `CDP 连接已关闭: ${reason.message}` : 'CDP 连接已关闭',
        { code: 'CDP_CONNECTION_CLOSED', method: pending.method, delivery, cause: reason },
      ));
    }
    this._pending.clear();
  }

  _onClose() {
    this._invalidate(transportError('CDP 连接已关闭', {
      code: 'CDP_CONNECTION_CLOSED', method: null, delivery: 'unknown',
    }));
  }

  get closed() {
    return this._closed;
  }

  close() {
    this._invalidate(transportError('CDP 连接已主动关闭', {
      code: 'CDP_CONNECTION_CLOSED', method: null, delivery: 'not_sent',
    }));
  }
}

async function createCdpClient({
  host = '127.0.0.1', port, targetId, commandTimeoutMs, connectTimeoutMs, webSocketFactory,
} = {}) {
  if (!port) throw new Error('createCdpClient 需要 port');
  if (!targetId) throw new Error('createCdpClient 需要 targetId');
  const webSocketUrl = `ws://${host}:${port}/devtools/page/${targetId}`;
  const client = new CdpClient({
    webSocketUrl, commandTimeoutMs, connectTimeoutMs, webSocketFactory,
  });
  await client.connect();
  return client;
}

export {
  CdpClient,
  CdpTransportError,
  createCdpClient,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
};

