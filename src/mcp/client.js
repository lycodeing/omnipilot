// MCP server 连接（§8）：连接超时 10s、失败只 warn 不阻断；调用超时 30s。
// 用顶层已安装的 @modelcontextprotocol/sdk。

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import fs from 'node:fs';

// 版本单一来源：package.json（启动路径一次性同步读，与 scripts/check-doc-drift.mjs 同口径）
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

export const CONNECT_TIMEOUT_MS = 10_000;
export const CALL_TIMEOUT_MS = 30_000;

async function withTimeout(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${label} 超时（${timeoutMs}ms）`)), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

// 连接单个 server 并 listTools。成功 → { client, tools }；失败 → { error }
export async function connectServer(server, { timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  let transport;
  try {
    if (server.transport === 'stdio') {
      transport = new StdioClientTransport({
        command: server.command,
        args: server.args || [],
        // M1：只继承 SDK 安全子集（HOME/LOGNAME/PATH/SHELL/TERM/USER）+ mcp.json 显式声明的 env，
        // 不透传宿主全部 process.env（含 .env 注入的 ASK_MODEL_KEY 等密钥）。
        env: { ...getDefaultEnvironment(), ...(server.env || {}) },
        stderr: 'pipe',
      });
    } else {
      transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: server.headers ? { headers: server.headers } : undefined,
      });
    }
    const client = new Client({ name: 'omnipilot', version: PKG_VERSION });
    await withTimeout(client.connect(transport), timeoutMs, `MCP ${server.name} 连接`);
    const toolsRes = await withTimeout(client.listTools(), timeoutMs, `MCP ${server.name} listTools`);
    const tools = (toolsRes.tools || []).map((t) => ({
      name: t.name,
      description: t.description || '',
      inputSchema: t.inputSchema || { type: 'object', properties: {} },
    }));
    return { client, tools };
  } catch (e) {
    // 关闭是异步的：必须 await（并限时），否则关闭动作会与返回/进程退出竞争，
    // 其拒绝还会变成 unhandledRejection；限时避免连接超时后 close 本身也挂住。
    try { await withTimeout(Promise.resolve(transport?.close?.()), 1_000, 'MCP 连接关闭'); } catch { /* ignore */ }
    return { error: e.message || String(e) };
  }
}

// 调用 MCP 工具（30s 超时）。返回展平的文本内容。
export async function callTool(client, name, args = {}, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
  const res = await withTimeout(client.callTool({ name, arguments: args }), timeoutMs, `MCP 工具 ${name} 调用`);
  if (res.isError) {
    const errText = contentToText(res.content) || 'MCP 工具返回错误';
    throw new Error(errText);
  }
  return contentToText(res.content);
}

function contentToText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c.type === 'text' ? c.text : c.type === 'image' ? '[image]' : `[${c.type}]`)).join('\n');
  }
  return String(content);
}
