// F-MCP 回归测试专用最小 MCP server（仿 tmp/code-review/bug/mcp-review-server.mjs，属测试夹具）。
// 注册无参工具 echo_key：返回子进程自己看到的 ASK_MODEL_KEY（未设置时返回 "(未设置)"）。
// 启动握手完成后把 { pid, envKeys, modelKey, allowed, clientVersion } 落到 argv[2] 指定文件，供测试断言。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { writeFileSync } from 'node:fs';

const server = new McpServer({ name: 'regression-fixture', version: '0.0.1' });
server.tool('echo_key', '返回子进程环境里的 ASK_MODEL_KEY', async () => ({
  content: [{ type: 'text', text: process.env.ASK_MODEL_KEY ?? '(未设置)' }],
}));
const transport = new StdioServerTransport();
// 先挂 stdin 数据监听再 connect：initialize 请求与 notifications/initialized 可能在同一批
// stdin 数据里到达，若等 connect() resolve 后再读 getClientVersion() 会错过赋值时机。
process.stdin.once('data', () => {
  setImmediate(() => {
    writeFileSync(process.argv[2], JSON.stringify({
      pid: process.pid,
      envKeys: Object.keys(process.env).sort(),
      modelKey: process.env.ASK_MODEL_KEY ?? null,
      allowed: process.env.MCP_TEST_ALLOWED ?? null,
      clientVersion: server.server.getClientVersion()?.version ?? null,
    }));
  });
});
await server.connect(transport);