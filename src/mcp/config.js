// mcp.json 解析（§8）。默认交付内容：{"servers":{},"toolPrefix":true,"allowTools":[]}
// server 形状：
//   stdio: { "transport":"stdio", "command":"npx", "args":[...], "env":{...} }
//   http:  { "transport":"http", "url":"https://...", "headers":{...} }
// transport 缺省：有 command 视为 stdio，有 url 视为 http。

import fs from 'node:fs';

export const DEFAULT_MCP_CONFIG = { servers: {}, toolPrefix: true, allowTools: [] };

/** 字符串 → 对象（不修改入参）；JSON 非法 / 顶层非对象即抛，错误文案带 source。 */
function parseRawConfig(raw, { source }) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch (e) { throw new Error(`${source} 不是合法 JSON：${e.message}`); }
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${source} 顶层必须是对象`);
  return parsed;
}

/** transport 缺省推断：显式声明优先，其次 command→stdio、url→http，都没有则 null。 */
function inferTransport(s) {
  if (s.transport) return s.transport;
  if (s.command) return 'stdio';
  if (s.url) return 'http';
  return null;
}

const toStringArray = (v) => (Array.isArray(v) ? v.map(String) : []);
const shallowCopyObject = (v) => (v && typeof v === 'object' ? { ...v } : {});

function normalizeStdioServer(name, s) {
  if (!s.command) return { warning: `server ${name}：stdio 缺 command，已跳过` };
  return {
    server: { name, transport: 'stdio', command: String(s.command), args: toStringArray(s.args), env: shallowCopyObject(s.env) },
  };
}

function normalizeHttpServer(name, s) {
  if (!s.url) return { warning: `server ${name}：http 缺 url，已跳过` };
  return {
    server: { name, transport: 'http', url: String(s.url), headers: shallowCopyObject(s.headers) },
  };
}

/** 单个 server 条目归一：非对象 / 未知 transport 返回 warning，否则分派到 stdio/http 归一。 */
function normalizeServerEntry(name, s) {
  if (!s || typeof s !== 'object') return { warning: `server ${name} 配置不是对象，已跳过` };
  const transport = inferTransport(s);
  if (transport === 'stdio') return normalizeStdioServer(name, s);
  if (transport === 'http') return normalizeHttpServer(name, s);
  return { warning: `server ${name}：无法识别 transport（缺 command/url），已跳过` };
}

export function parseMcpConfig(raw, { source = 'mcp.json' } = {}) {
  const warnings = [];
  if (raw === undefined || raw === null) return { ...DEFAULT_MCP_CONFIG, servers: {}, warnings };
  const parsed = parseRawConfig(raw, { source });
  const cfg = {
    servers: {},
    toolPrefix: parsed.toolPrefix !== false,
    allowTools: toStringArray(parsed.allowTools),
  };
  const servers = parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers) ? parsed.servers : {};
  for (const [name, s] of Object.entries(servers)) {
    const r = normalizeServerEntry(name, s);
    if (r.warning) warnings.push(r.warning);
    else cfg.servers[name] = r.server;
  }
  return { ...cfg, warnings };
}

export function loadMcpConfig(configPath = 'mcp.json') {
  let text;
  try { text = fs.readFileSync(configPath, 'utf8'); } catch {
    // 文件不存在 → 跳过 MCP（§8.1 C2 分支）
    return { ...DEFAULT_MCP_CONFIG, warnings: [], missing: true };
  }
  const parsed = parseMcpConfig(text, { source: configPath });
  return { ...parsed, missing: false };
}