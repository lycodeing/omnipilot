// 第 3 项：final 提前结束本步（SDK 的 terminate 机制）。
// 模型在「成功即代表本步目标达成」的调用上标 final:true，成功后同一批工具结果带 terminate:true，
// agent 循环不再发起下一次模型请求——省掉单独一轮「已完成」收尾文本（实测 11 轮 25.7 秒、占 13%）。
// 失败不带 terminate，循环照常继续；纯动作工具不接受 final（必须由能确认达成的调用来收尾）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunRecorder } from '../src/recorder/index.js';
import { createRunContext } from '../src/session/create.js';
import { buildTools } from '../src/tools/index.js';
import { cleanupDirAsync } from './helpers/cleanup.js';
import { fakeDevice } from './helpers/fakes.js';

function setup(t, { platform = 'wmpf', device, store = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-final-'));
  const recorder = new RunRecorder({ runsDir: path.join(dir, 'runs'), caseName: 'final' });
  t.after(() => cleanupDirAsync(dir, [recorder]));
  const ctx = createRunContext({ device: device ?? fakeDevice(), recorder, store, opts: { yes: true, platform } });
  const tools = new Map(buildTools(ctx).map((tool) => [tool.name, tool]));
  return { ctx, recorder, tools };
}
const fakeStore = () => ({ clear: async () => {}, append: async () => ({ written: 1 }), upsert: async () => ({ written: 1 }), read: async () => [] });

test('final 参数只加在「成功即代表目标达成」的工具上，纯动作工具不接受', (t) => {
  const { tools } = setup(t);
  for (const name of ['wait_element', 'wait_idle', 'data_store', 'auto_flow', 'tap_each_row']) {
    const schema = tools.get(name).parameters;
    assert.ok(schema.properties?.final, `${name} 应有 final 参数`);
    assert.equal(schema.properties.final.type, 'boolean');
    assert.equal((schema.required ?? []).includes('final'), false, 'final 必须可选');
  }
  for (const name of ['tap', 'key', 'input', 'swipe', 'scroll', 'screen', 'uitree']) {
    assert.equal(tools.get(name).parameters.properties?.final, undefined, `${name} 不应接受 final`);
  }
});

test('final：wait_element 成功 → 结果带 terminate 并记下命中；失败/未传 final 不带', async (t) => {
  const { ctx, tools } = setup(t);
  ctx.currentStepIndex = 3;
  const ok = await tools.get('wait_element').execute('c1', { selectors: ['text=重置'], final: true });
  assert.equal(ok.terminate, true, '成功且 final → terminate');
  assert.deepEqual(ctx.stepFinalHit, { stepIndex: 3, tool: 'wait_element' });
  const plain = await tools.get('wait_element').execute('c2', { selectors: ['text=重置'] });
  assert.equal(plain.terminate ?? false, false, '未标 final 不终止');
  const env2 = setup(t, { device: fakeDevice({ waitForElement: async () => ({ appeared: false, dumps: 3 }) }) });
  env2.ctx.currentStepIndex = 1;
  const miss = await env2.tools.get('wait_element').execute('c3', { selectors: ['text=不存在'], final: true });
  assert.equal(miss.terminate ?? false, false, '等待失败不带 terminate（循环照常继续）');
  assert.equal(env2.ctx.stepFinalHit ?? null, null, '失败不记命中');
});

test('final：wait_idle / data_store 成功 → terminate；data_store 落库失败 → 不终止', async (t) => {
  const { ctx, tools } = setup(t, { store: fakeStore() });
  ctx.currentStepIndex = 0;
  const idle = await tools.get('wait_idle').execute('c1', { final: true });
  assert.equal(idle.terminate, true);
  const stored = await tools.get('data_store').execute('c2', { name: 'initial', action: 'clear', final: true });
  assert.equal(stored.details.ok, true);
  assert.equal(stored.terminate, true);
  // data_store 返回给模型的文本里不回显 final（参数不是结果的一部分）
  assert.ok(!stored.content.some((c) => c.type === 'text' && c.text.includes('"final"')));
  // 失败：store 抛错 → ok:false → 不终止
  const broken = setup(t, { store: { clear: async () => { throw new Error('磁盘满'); }, append: async () => ({}), upsert: async () => ({}), read: async () => [] } });
  const failed = await broken.tools.get('data_store').execute('c3', { name: 'initial', action: 'clear', final: true });
  assert.equal(failed.details.ok, false);
  assert.equal(failed.terminate ?? false, false);
  assert.equal(broken.ctx.stepFinalHit ?? null, null);
});
