// 目标设备发现：显式 serial 优先，缺省时按最终生效平台选择发现方式。
// miniprogram 只探测调用方注入的 CDP HTTP 端点；本模块不会启动或连接开发者工具。

const DEFAULT_MP_HOST = '127.0.0.1';
const DEFAULT_MP_PORT = 9333;
// WMPFDebugger 代理没有 /json/list 探测端，缺省端点与门面 parseWmpfSerial 的缺省保持一致。
const DEFAULT_WMPF_HOST = '127.0.0.1';
const DEFAULT_WMPF_PORT = 62000;
const CDP_DISCOVERY_TIMEOUT_MS = 3000;
const REDACTED = '<已脱敏>';
const SENSITIVE_QUERY_PATTERN = /([?&](?:token|secret|password|key|credential|api[-_]?key)=)[^&#\s]*/gi;

// 网络错误可能携带完整 URL/查询串，先按 key=value 脱敏，再把调用方提供的原始敏感值替换掉。
function redactDiagnostic(value, secrets = []) {
  let text = String(value ?? '').replace(SENSITIVE_QUERY_PATTERN, `$1${REDACTED}`);
  for (const secret of secrets) {
    if (secret == null || String(secret).length === 0) continue;
    text = text.split(String(secret)).join(REDACTED);
  }
  return text;
}

function parsePort(value) {
  const text = String(value ?? DEFAULT_MP_PORT).trim();
  if (!/^\d+$/.test(text)) throw new Error('ASK_MP_PORT 必须是数字端口（非法值已脱敏），合法端口为 1..65535');
  const port = Number(text);
  if (port < 1 || port > 65535) throw new Error(`ASK_MP_PORT 超出范围，合法端口为 1..65535，实际: ${text}`);
  return port;
}

/** 显式设备参数保持原优先级的边界，仅环境缺省改为按平台读取。 */
export async function resolveSerials(flags = {}, {
  platform = 'android',
  env = process.env,
  firstOnlineSerial,
  fetchImpl = fetch,
} = {}) {
  if (flags.devices) return String(flags.devices).split(',').map((serial) => serial.trim()).filter(Boolean);
  if (flags.device && flags.device !== true) return [flags.device];
  const platformName = typeof platform === 'string' ? platform : platform?.name;
  if (platformName === 'miniprogram' && env.ASK_MP_DEVICE) return [env.ASK_MP_DEVICE];
  if (platformName === 'wmpf' && env.ASK_WMPF_DEVICE) return [env.ASK_WMPF_DEVICE];
  if (platformName !== 'miniprogram' && env.ASK_DEVICE) return [env.ASK_DEVICE];
  if (platformName === 'miniprogram') return discoverMiniprogramSerial({ env, fetchImpl });
  if (platformName === 'wmpf') return [`${DEFAULT_WMPF_HOST}:${DEFAULT_WMPF_PORT}`];
  // web 由浏览器适配器自起，无 adb serial 语义；虚拟 serial 复用锁/分组/recorder 链路。
  if (platformName === 'web') return ['web'];
  const onlineSerial = await firstOnlineSerial?.();
  return onlineSerial ? [onlineSerial] : [];
}

/** CDP /json/list 可达且为合法列表即视为已开放的调试端点，不建立 WebSocket 连接。 */
export async function discoverMiniprogramSerial({ env = process.env, fetchImpl = fetch } = {}) {
  const host = String(env.ASK_MP_HOST || DEFAULT_MP_HOST).trim();
  const rawPort = env.ASK_MP_PORT ?? env.CDP_PORT;
  const port = parsePort(rawPort);
  if (!/^[^\s:/]+$/.test(host)) {
    throw new Error(`ASK_MP_HOST 必须是不含协议与端口的主机名，ASK_MP_PORT=${port}，实际主机: ${redactDiagnostic(host, [host])}`);
  }
  const url = `http://${host}:${port}/json/list`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CDP_DISCOVERY_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (!Array.isArray(await response.json())) throw new Error('返回的不是 target 数组');
  } catch {
    // 底层网络实现可在 message/stack/cause 中携带 URL、token 或任意秘密；对外只暴露固定归因码。
    throw new Error(`未找到微信小程序 CDP 端点（ASK_MP_HOST/ASK_MP_PORT，合法端口 ${port}）：CDP_HTTP_REQUEST_FAILED。请确认开发者工具已开放远程调试，或用 --device cdp:host:port 指定`);
  } finally {
    clearTimeout(timer);
  }
  return [`cdp:${host}:${port}`];
}

export function noSerialMessage(platform = 'android') {
  const name = typeof platform === 'string' ? platform : platform?.name;
  if (name === 'miniprogram') return '未找到微信小程序 CDP 端点，请配置 ASK_MP_HOST/ASK_MP_PORT，或用 --device cdp:host:port 指定';
  if (name === 'wmpf') return '未找到 WMPF CDP 端点，请配置 ASK_WMPF_DEVICE，或用 --device host:port 指定（默认 127.0.0.1:62000）';
  return '未找到在线设备（adb devices），请用 --device <serial> 或 --devices 指定';
}
