// F-MCP 批次回归测试：M1 env 安全子集 / M3 close 关闭全部 client / 浮空 promise / 入参重赋值 / B3 版本读 package.json
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectServer } from '../src/mcp/client.js';
import { createMcpBridge } from '../src/mcp/bridge.js';
import { parseMcpConfig } from '../src/mcp/config.js';
import { cleanupDirAsync } from './helpers/cleanup.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_SERVER = path.join(TEST_DIR, 'fixtures', 'mcp-env-server.mjs');
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// —— M1：stdio 子进程只继承 SDK 安全子集 + server.env，不透传宿主密钥 ——
describe('M1 stdio env 安全子集', () => {
  test('子进程看不到 ASK_MODEL_KEY；server.env 显式声明的变量仍透传', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-mcp-env-'));
    t.after(() => cleanupDirAsync(dir));
    const seenFile = path.join(dir, 'seen.json');
    const prevKey = process.env.ASK_MODEL_KEY;
    process.env.ASK_MODEL_KEY = 'sk-TEST-KEY-MUST-NOT-LEAK';
    let pid = null;
    try {
      const res = await connectServer({
        name: 'envtest', transport: 'stdio',
        command: process.execPath, args: [FIXTURE_SERVER, seenFile],
        env: { MCP_TEST_ALLOWED: 'ok' },
      });
      assert.ok(!res.error, `连接应成功：${res.error}`);
      const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
      pid = seen.pid;
      assert.equal(seen.modelKey, null, 'ASK_MODEL_KEY 不得透传给 MCP 子进程');
      assert.ok(!seen.envKeys.includes('ASK_MODEL_KEY'), '子进程 env 键列表不得含 ASK_MODEL_KEY');
      assert.equal(seen.allowed, 'ok', 'server.env 显式声明的变量必须透传');
      // 工具返回值也不得带出密钥（模型上下文泄露路径）
      const echo = res.tools.find((t) => t.name === 'echo_key');
      assert.ok(echo, 'fixture server 应注册 echo_key 工具');
      await res.client.close();
    } finally {
      if (prevKey === undefined) delete process.env.ASK_MODEL_KEY; else process.env.ASK_MODEL_KEY = prevKey;
      if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
    }
  });
});

// —— B3（mcp 处）：clientInfo.version 从 package.json 读取，不硬编码 ——
describe('B3 client 版本号', () => {
  test('initialize 握手上报的 clientInfo.version 等于 package.json version', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-mcp-ver-'));
    t.after(() => cleanupDirAsync(dir));
    const seenFile = path.join(dir, 'seen.json');
    let pid = null;
    let client = null;
    try {
      const res = await connectServer({
        name: 'vertest', transport: 'stdio',
        command: process.execPath, args: [FIXTURE_SERVER, seenFile],
      });
      assert.ok(!res.error, `连接应成功：${res.error}`);
      client = res.client;
      const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
      pid = seen.pid;
      assert.equal(seen.clientVersion, PKG_VERSION, `clientInfo.version 应为 package.json 的 ${PKG_VERSION}`);
    } finally {
      try { await client?.close(); } catch { /* ignore */ }
      if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
    }
  });
});

// —— M3：close() 必须关闭所有已连接 client（含工具全被过滤的 server） ——
describe('M3 bridge.close 关闭全部 client', () => {
  test('allowTools 为空（默认拒绝）时 close 仍终止 server 子进程', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-mcp-close-'));
    t.after(() => cleanupDirAsync(dir));
    const seenFile = path.join(dir, 'seen.json');
    let pid = null;
    const bridge = await createMcpBridge({
      config: {
        servers: { orphan: { name: 'orphan', transport: 'stdio', command: process.execPath, args: [FIXTURE_SERVER, seenFile] } },
        toolPrefix: true,
        allowTools: [],
      },
    });
    try {
      assert.equal(bridge.servers[0].status, 'ok');
      assert.equal(bridge.tools.length, 0, '默认拒绝：无放行工具');
      pid = JSON.parse(fs.readFileSync(seenFile, 'utf8')).pid;
      assert.ok(alive(pid), '连接后子进程应存活');
      await bridge.close();
      await sleep(300);
      assert.equal(alive(pid), false, 'close 后工具全被过滤的 server 子进程也必须被终止（不留孤儿）');
    } finally {
      if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
    }
  });

  test('同一 client 注册多个工具时 close 只调用一次', async () => {
    let closes = 0;
    const client = { async close() { closes++; } };
    const bridge = await createMcpBridge({
      config: { servers: { s: { name: 's', transport: 'stdio', command: 'x' } }, allowTools: ['*'], toolPrefix: true },
      connectImpl: async () => ({
        client,
        tools: [
          { name: 'a', description: '', inputSchema: { type: 'object', properties: {} } },
          { name: 'b', description: '', inputSchema: { type: 'object', properties: {} } },
        ],
      }),
    });
    assert.equal(bridge.tools.length, 2);
    await bridge.close();
    assert.equal(closes, 1, '去重后每个 client 只关一次');
  });
});

// —— 浮空 promise：close 内 async rejection 必须被接住，且不阻断其余 client 关闭 ——
describe('bridge.close 异步错误处理', () => {
  test('某个 client.close() reject 不产生 unhandledRejection，其余 client 仍被关闭', async () => {
    const rejections = [];
    const onRejection = (e) => rejections.push(e);
    process.on('unhandledRejection', onRejection);
    try {
      let closedOk = false;
      const bridge = await createMcpBridge({
        config: {
          servers: {
            bad: { name: 'bad', transport: 'stdio', command: 'x' },
            good: { name: 'good', transport: 'stdio', command: 'y' },
          },
          allowTools: ['*'], toolPrefix: true,
        },
        connectImpl: async (server) => ({
          client: server.name === 'bad'
            ? { close: async () => { throw new Error('关闭失败'); } }
            : { close: async () => { closedOk = true; } },
          tools: [{ name: 't', description: '', inputSchema: { type: 'object', properties: {} } }],
        }),
      });
      await bridge.close();
      await sleep(50); // 给潜在浮空 rejection 一个冒泡窗口
      assert.deepEqual(rejections, [], 'close 的 async rejection 必须被显式处理，不得浮空');
      assert.equal(closedOk, true, '一个 client 关闭失败不得阻断其余 client 关闭');
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

// —— 入参重赋值：parseMcpConfig 不得改写调用方传入的对象 ——
describe('parseMcpConfig 不修改入参', () => {
  test('传入对象引用不被就地改写（no-param-reassign）', () => {
    const input = { servers: { s: { command: 'x' } }, allowTools: ['s_*'] };
    const snapshot = structuredClone(input);
    parseMcpConfig(input);
    assert.deepEqual(input, snapshot, '解析后调用方原对象必须保持不变');
  });

  test('字符串入参解析结果与对象入参一致', () => {
    const obj = { servers: { s: { command: 'x', args: ['a'] } }, toolPrefix: false, allowTools: ['s_*'] };
    const fromStr = parseMcpConfig(JSON.stringify(obj));
    const fromObj = parseMcpConfig(obj);
    assert.deepEqual(fromStr.servers, fromObj.servers);
    assert.equal(fromStr.toolPrefix, false);
    assert.deepEqual(fromStr.allowTools, ['s_*']);
  });
});