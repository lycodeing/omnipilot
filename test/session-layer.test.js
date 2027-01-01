// 会话层测试：prompt 三模式+裁剪 / persist 策略选择 / case 解析+${var} 插值 / model env 解析
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assemblePrompt, PROJECT_ROOT } from '../src/session/prompt.js';
import { resolveStrategy, createSessionManager } from '../src/session/persist.js';
import { parseCaseText, caseFromText, interpolate, buildToolCall, normalizeType, parseCoords, resolveLoopPlan, QUERY_TYPES } from '../src/session/case.js';
import { resolveModelConfig, validateModelConfig, baseUrlHash, ModelConfigError } from '../src/session/model.js';
import { cleanupDirAsync } from './helpers/cleanup.js';

// —— prompt 三层装配（§6.1/6.2） ——
// 设备事实由调用方运行时采集后以 facts 传入（prompt.js 不做设备访问，保持可单测）
const FULL_FACTS = {
  screenSize: { w: 1080, h: 2400 },
  androidVersion: '15',
  deviceModel: 'sdk_gphone64_x86_64',
  netSupported: true,
};

describe('prompt', () => {
  test('append 模式：L1 + L2 + L3 用户段在末尾，facts 填充占位符', () => {
    const r = assemblePrompt({ mode: 'append', prompt: 'USER-LAYER', projectRoot: PROJECT_ROOT, facts: FULL_FACTS });
    assert.ok(r.systemPrompt.includes('UI 测试 agent'), 'L1 引擎层在');
    assert.ok(r.systemPrompt.includes('1080×2400'), 'L2 分辨率来自运行时 facts');
    assert.ok(r.systemPrompt.includes('sdk_gphone64_x86_64'), 'L2 型号来自 facts');
    assert.ok(r.systemPrompt.includes('Android 15'), 'L2 系统版本来自 facts');
    assert.ok(r.systemPrompt.includes('档位语义'), 'net 支持时保留档位语义段');
    assert.ok(r.systemPrompt.trim().endsWith('USER-LAYER'), '用户段追加在末尾（优先级最高）');
    assert.deepEqual(r.contextLayers.map((l) => l.name), ['L1-engine', 'L2-android', 'L3-user']);
    assert.equal(r.warnings.length, 0);
    assert.ok(!r.systemPrompt.includes('{{'), '无残留占位符');
  });

  test('replace 模式：跳过 L1，L2 永远保留，且 warn 提示', () => {
    const r = assemblePrompt({ mode: 'replace', prompt: 'P', projectRoot: PROJECT_ROOT, facts: FULL_FACTS });
    assert.ok(!r.systemPrompt.includes('UI 测试 agent'), 'L1 被跳过');
    assert.ok(r.systemPrompt.includes('1080×2400'), 'L2 强制保留（facts 已填充）');
    assert.ok(r.systemPrompt.includes('P'), '用户段仍在');
    assert.ok(r.warnings.some((w) => w.includes('replace')));
  });

  test('none 模式：L1 与用户段都跳过，仅 L2', () => {
    const r = assemblePrompt({ mode: 'none', prompt: 'SHOULD-NOT-APPEAR', projectRoot: PROJECT_ROOT, facts: FULL_FACTS });
    assert.ok(!r.systemPrompt.includes('UI 测试 agent'));
    assert.ok(!r.systemPrompt.includes('SHOULD-NOT-APPEAR'));
    assert.ok(r.systemPrompt.includes('1080×2400'), '仅剩的 L2 也完成 facts 填充');
    assert.deepEqual(r.contextLayers.map((l) => l.name), ['L2-android']);
  });

  test('facts 缺省：占位符降级为查询提示并 warn，不残留 {{', () => {
    const r = assemblePrompt({ mode: 'none', projectRoot: PROJECT_ROOT });
    assert.ok(!r.systemPrompt.includes('{{'), '占位符不残留');
    assert.ok(r.systemPrompt.includes('先用 screen 工具获取实际分辨率'), '分辨率降级提示');
    assert.ok(r.systemPrompt.includes('型号未探测'), '型号降级提示');
    assert.ok(r.systemPrompt.includes('网络档位支持情况未探测'), 'net 未探测段');
    assert.ok(r.warnings.some((w) => w.includes('设备事实未采集完整')), '缺省降级 warn');
  });

  test('facts.netSupported=false：net 段替换为设备差异说明，档位语义不出现', () => {
    const r = assemblePrompt({
      mode: 'none', projectRoot: PROJECT_ROOT,
      facts: { ...FULL_FACTS, netSupported: false },
    });
    assert.ok(r.systemPrompt.includes('不支持 `net` 命令'), 'net 不可用说明在');
    assert.ok(r.systemPrompt.includes('ok=false'), '点明 net_profile 返回 ok=false 属预期');
    assert.ok(!r.systemPrompt.includes('档位语义'), '不出现档位语义（避免误导模型切档）');
  });

  test('facts 残缺：缺哪项降级哪项，其余正常填充', () => {
    const r = assemblePrompt({
      mode: 'none', projectRoot: PROJECT_ROOT,
      facts: { screenSize: { w: 1080, h: 2400 }, androidVersion: null, deviceModel: null, netSupported: null },
    });
    assert.ok(r.systemPrompt.includes('1080×2400'), '已采集的分辨率正常填充');
    assert.ok(!r.systemPrompt.includes('先用 screen 工具获取实际分辨率'), '分辨率未降级');
    assert.ok(r.systemPrompt.includes('型号未探测') && r.systemPrompt.includes('网络档位支持情况未探测'));
    const warn = r.warnings.find((w) => w.includes('设备事实未采集完整'));
    assert.ok(warn, '残缺也 warn');
    assert.ok(warn.includes('androidVersion') && warn.includes('deviceModel') && warn.includes('netSupported'));
    assert.ok(!warn.includes('screenSize'), '已采集项不进 warn');
  });

  test('超预算裁剪用户段中段并 warn', () => {
    const r = assemblePrompt({
      mode: 'append', projectRoot: PROJECT_ROOT, budget: 500, facts: FULL_FACTS,
      prompt: 'A'.repeat(300) + 'MIDDLE-MARKER' + 'B'.repeat(300),
    });
    assert.ok(r.warnings.some((w) => w.includes('超预算')));
    const l3 = r.contextLayers.find((l) => l.name === 'L3-user');
    assert.ok(l3.chars < 300 + 13 + 300, '用户段被裁短');
    // 保留首尾（§6.1：裁剪用户段中段，保留首尾）
    assert.ok(r.systemPrompt.includes('MIDDLE-MARKER') === false || l3.chars < 613, '中段被移除或整体裁短');
  });

  test('prompt-file 追加', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-prompt-'));
    t.after(() => cleanupDirAsync(dir));
    const f = path.join(dir, 'p.md');
    fs.writeFileSync(f, 'FILE-CONTENT');
    const r = assemblePrompt({ mode: 'append', promptFile: f, projectRoot: PROJECT_ROOT, facts: FULL_FACTS });
    assert.ok(r.systemPrompt.includes('FILE-CONTENT'));
  });
});

// —— persist 四策略（§9.1） ——
describe('persist', () => {
  test('默认 keep', () => {
    assert.equal(resolveStrategy({}).strategy, 'keep');
    assert.equal(resolveStrategy({ keep: true }).strategy, 'keep');
  });
  test('fresh / continue / session', () => {
    assert.equal(resolveStrategy({ fresh: true }).strategy, 'fresh');
    assert.equal(resolveStrategy({ cont: true }).strategy, 'continue');
    assert.equal(resolveStrategy({ session: 'x.jsonl' }).strategy, 'session');
  });
  test('含 secret 调用强制 fresh（§9.1 例外）', () => {
    const r = resolveStrategy({ keep: true, hasSecretCalls: true });
    assert.equal(r.strategy, 'fresh');
    assert.equal(r.forcedBySecret, true);
    assert.ok(r.reason.includes('secret_get'));
    // 已显式 fresh 的不重复标记
    const r2 = resolveStrategy({ fresh: true, hasSecretCalls: true });
    assert.equal(r2.forcedBySecret, false);
  });
  test('fresh → SessionManager.inMemory 不落盘', async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-persist-'));
    t.after(() => cleanupDirAsync(cwd));
    const sm = await createSessionManager({ strategy: 'fresh', cwd });
    assert.ok(sm, 'inMemory 实例创建成功');
  });
  test('session 策略缺文件名报错', async () => {
    await assert.rejects(() => createSessionManager({ strategy: 'session' }));
  });
});

// —— case 装载与插值（§13.2 / §7.5） ——
describe('case', () => {
  const yaml = `# 弱网相册用例
name: 相册弱网

steps:
  - net: off
  - ai: 打开我的示例
  - ai: 点击"电子相册"
  - sleep: 2
  - net: 3g
  - ai: 提取相册列表存为 album
  - aiAssert: 页面有 \${album.count} 张卡片
`;

  test('解析 name + 五种步骤，容忍注释与空行', () => {
    const c = parseCaseText(yaml, { source: 'cases/相册.yaml' });
    assert.equal(c.name, '相册弱网');
    assert.equal(c.steps.length, 7);
    // DSL 命名：ai / aiAssert
    assert.deepEqual(c.steps.map((s) => s.type), ['net', 'ai', 'ai', 'sleep', 'net', 'ai', 'aiAssert']);
    assert.equal(c.steps[0].profile, 'off');
    assert.equal(c.steps[3].seconds, 2);
    assert.equal(c.steps[6].text, '页面有 ${album.count} 张卡片');
  });

  test('纯文本任务行 "- 文本" 视为 agent 任务（ai）', () => {
    const c = parseCaseText('steps:\n  - 打开设置\n  - ai: 查看网络');
    assert.deepEqual(c.steps.map((s) => s.type), ['ai', 'ai']);
    assert.equal(c.steps[0].text, '打开设置');
    assert.equal(c.steps[1].text, '查看网络');
  });

  test('caseFromText 统一 Case 对象（run/do/ask 同构 §13.2）', () => {
    const c = caseFromText('打开设置查看网络');
    assert.equal(c.steps.length, 1);
    assert.equal(c.steps[0].type, 'ai');
    assert.equal(c.steps[0].text, '打开设置查看网络');
  });

  test('${var} 执行期插值：已知替换、未知保留', () => {
    const vars = new Map([['name', '春游']]);
    assert.equal(interpolate('相册 ${name} 于 2025', vars), '相册 春游 于 2025');
    assert.equal(interpolate('未知 ${nope} 保留', vars), '未知 ${nope} 保留');
  });
});

// —— model env 解析（全部 mock/注入，不真连） ——
describe('model', () => {
  test('ASK_MODEL_* 环境变量解析，--model-* 覆盖', () => {
    const env = { ASK_MODEL_URL: 'https://a.api/v1', ASK_MODEL_KEY: 'k1', ASK_MODEL_NAME: 'm1', ASK_MODEL_FAMILY: 'f1' };
    assert.deepEqual(resolveModelConfig({}, env), { url: 'https://a.api/v1', key: 'k1', name: 'm1', family: 'f1' });
    const over = resolveModelConfig({ modelUrl: 'https://b.api/v1' }, env);
    assert.equal(over.url, 'https://b.api/v1');
    assert.equal(over.key, 'k1', '未覆盖项回落环境变量');
  });

  test('缺配置抛 ModelConfigError', () => {
    assert.throws(() => validateModelConfig({ url: '', key: '', name: '', family: '' }), ModelConfigError);
  });

  test('inferFamilyFromName：模型名推断 family', async () => {
    const { inferFamilyFromName } = await import('../src/session/model.js');
    assert.equal(inferFamilyFromName('glm-5.3-flash'), 'glm');
    assert.equal(inferFamilyFromName('deepseek-v4.1-flash'), 'deepseek');
    assert.equal(inferFamilyFromName('qwen3.8-flash'), 'qwen');
    assert.equal(inferFamilyFromName('kimi-k3'), 'kimi');
    assert.equal(inferFamilyFromName('gemini-2.0-flash'), 'gemini');
    assert.equal(inferFamilyFromName('gpt-4o'), 'gpt');
    assert.equal(inferFamilyFromName('unknown-model'), null);
  });

  test('validateModelConfig：family 可选（url/key/name 必填）', () => {
    assert.doesNotThrow(() => validateModelConfig({ url: 'u', key: 'k', name: 'n', family: '' }));
    assert.throws(() => validateModelConfig({ url: '', key: 'k', name: 'n', family: '' }), ModelConfigError);
  });

  test('baseUrlHash = sha1(url).slice(0,8)', () => {
    const h = baseUrlHash('https://a.api/v1');
    assert.match(h, /^[0-9a-f]{8}$/);
    assert.equal(h.length, 8);
  });

  test('createModel 用注入的 modelRuntime（不真连）', async () => {
    const registered = [];
    const fakeModel = { provider: 'fam', id: 'mdl' };
    const fakeRuntime = {
      registerProvider(family, cfg) { registered.push({ family, cfg }); },
      getModel(family, name) { return family === 'fam' && name === 'mdl' ? fakeModel : null; },
    };
    const { createModel } = await import('../src/session/model.js');
    const r = await createModel({ url: 'https://x.api/v1', key: 'sk', name: 'mdl', family: 'fam' }, { modelRuntime: fakeRuntime });
    assert.equal(r.model, fakeModel);
    assert.equal(r.info.baseUrlHash.length, 8);
    assert.equal(registered[0].family, 'fam');
    assert.equal(registered[0].cfg.baseUrl, 'https://x.api/v1');
    assert.equal(registered[0].cfg.api, 'openai-completions');
  });
});

// —— 步骤 DSL 命名 ——
describe('step DSL naming', () => {
  test('新名解析：ai / aiTap / aiInput / aiAssert / aiScroll / aiKeyboardPress / launch / terminate', () => {
    const yaml = [
      'name: 新语法',
      'steps:',
      '  - ai: 打开首页看看',
      '  - aiTap: 热榜',
      '  - aiInput: 搜索框',
      '    value: Android',
      '  - aiKeyboardPress: 搜索框',
      '    keyName: enter',
      '  - aiScroll: down',
      '    distancePct: 75',
      '  - launch: com.daimajia.gold',
      '  - terminate: com.daimajia.gold',
      '  - aiAssert: 看到热榜列表',
      '  - sleep: 2',
    ].join('\n');
    const c = parseCaseText(yaml, { source: 'new.yaml' });
    assert.deepEqual(c.steps.map((s) => s.type),
      ['ai', 'aiTap', 'aiInput', 'aiKeyboardPress', 'aiScroll', 'launch', 'terminate', 'aiAssert', 'sleep']);
    assert.equal(c.steps[2].value, 'Android', '多行 value 参数');
    assert.equal(c.steps[3].keyName, 'enter');
    assert.equal(c.steps[4].distancePct, 75, '数值参数转 number');
    assert.equal(c.steps[8].seconds, 2);
  });

  test('非 DSL 命令（do/ask/assert 等）：统一走未知步骤命令报错', () => {
    assert.throws(() => parseCaseText('steps:\n  - do: 打开首页\n'), /未知步骤命令/);
    assert.throws(() => parseCaseText('steps:\n  - ask: 有几条\n'), /未知步骤命令/);
    assert.throws(() => parseCaseText('steps:\n  - assert: 看到列表\n'), /未知步骤命令/);
  });

  test('aiQuery 是独立步骤类型：不被静默降级为 ai（回归：ALL_TYPES 曾漏收）', () => {
    const c = parseCaseText('steps:\n  - aiQuery: 提取热榜标题\n    name: hotlist\n', { source: 'q.yaml' });
    assert.equal(c.steps.length, 1);
    assert.equal(c.steps[0].type, 'aiQuery', '应保留 aiQuery 类型，而非降级为 ai');
    assert.equal(c.steps[0].text, '提取热榜标题', '不应把 "aiQuery:" 命令名拼进文本');
    assert.equal(c.steps[0].name, 'hotlist', 'name 参数落库名');
    assert.ok(QUERY_TYPES.has('aiQuery'), 'QUERY_TYPES 应含 aiQuery');
    // 无 name 时同样是 aiQuery，且不报错
    const c2 = parseCaseText('steps:\n  - aiQuery: 页面有几条\n', { source: 'q2.yaml' });
    assert.equal(c2.steps[0].type, 'aiQuery');
  });

  test('normalizeType：aiAct→ai；新名原样返回', () => {
    assert.equal(normalizeType('aiAct'), 'ai');
    assert.equal(normalizeType('aiTap'), 'aiTap');
    assert.equal(normalizeType('aiAssert'), 'aiAssert');
  });

  // —— 坐标步 + allowCoords 逃生口（DESIGN.md:449 / DESIGN.md:978） ——
  describe('坐标步与 allowCoords', () => {
    test('parseCoords：对象/裸数字对/引号形态都认，语义文本返回 null', () => {
      assert.deepEqual(parseCoords('{ x: 135, y: 2115 }'), { x: 135, y: 2115 });
      assert.deepEqual(parseCoords('{x:135,y:2115}'), { x: 135, y: 2115 });
      assert.deepEqual(parseCoords('135, 2115'), { x: 135, y: 2115 });
      assert.deepEqual(parseCoords('135 2115'), { x: 135, y: 2115 });
      assert.deepEqual(parseCoords('{ "x": 1, "y": 2 }'), { x: 1, y: 2 });
      assert.equal(parseCoords('热榜'), null);
      assert.equal(parseCoords(''), null);
    });

    test('未声明 allowCoords：坐标步报解析错，不再静默降级为 ai', () => {
      // 守护：坐标步不得被当 ai 任务文本喂模型（点击不会发生且无告警），须报解析错
      assert.throws(() => parseCaseText('steps:\n  - tap: { x: 135, y: 2115 }\n'), /坐标步骤[\s\S]*allowCoords/);
      const src = 'steps:\n  - tap: { x: 135, y: 2115 }\n';
      assert.throws(() => parseCaseText(src), (e) => e.name === 'CaseParseError');
    });

    test('声明 allowCoords: true：解析出 {type:tap,x,y}，不再被当任务文本', () => {
      const c = parseCaseText('allowCoords: true\nsteps:\n  - tap: { x: 135, y: 2115 }\n  - sleep: 1\n');
      assert.equal(c.allowCoords, true);
      assert.equal(c.steps.length, 2);
      assert.deepEqual(c.steps[0], { type: 'tap', x: 135, y: 2115 });
      assert.equal(c.steps[1].type, 'sleep');
    });

    test('allowCoords 写 false 等同未声明（仍拒绝）', () => {
      assert.throws(() => parseCaseText('allowCoords: false\nsteps:\n  - tap: { x: 1, y: 2 }\n'), /坐标步骤/);
    });

    test('CLI --allow-coords 覆盖：无 YAML 声明也放行，且优先级高于 YAML false', () => {
      const a = parseCaseText('steps:\n  - tap: { x: 1, y: 2 }\n', { source: 'cli.yaml', allowCoords: true });
      assert.equal(a.allowCoords, true);
      assert.deepEqual(a.steps[0], { type: 'tap', x: 1, y: 2 });
      const b = parseCaseText('allowCoords: false\nsteps:\n  - tap: { x: 1, y: 2 }\n', { source: 'y.yaml', allowCoords: true });
      assert.equal(b.allowCoords, true, 'CLI true 压过 YAML false');
    });

    test('tap 传语义文本：报错并指引用 aiTap（该命令只收坐标）', () => {
      assert.throws(() => parseCaseText('allowCoords: true\nsteps:\n  - tap: 热榜\n'), /只接受坐标[\s\S]*aiTap/);
    });

    test('未知命令 + 坐标形态：响亮报错（不静默当任务文本）', () => {
      assert.throws(() => parseCaseText('steps:\n  - longpress: { x: 10, y: 20 }\n'), /未知步骤命令/);
    });

    test('buildToolCall：坐标 tap → point_tap（坐标为 number）', () => {
      assert.deepEqual(buildToolCall({ type: 'tap', x: 135, y: 2115 }), { tool: 'point_tap', params: { x: 135, y: 2115 } });
      // 字符串数值也归一为 number
      assert.deepEqual(buildToolCall({ type: 'tap', x: '10', y: '20' }), { tool: 'point_tap', params: { x: 10, y: 20 } });
      // 坐标缺失的 tap 不产出调用（不应悄悄点到 0,0）
      assert.equal(buildToolCall({ type: 'tap' }), null);
    });
  });

  test('buildToolCall：引擎直执行步骤 → 工具调用', () => {
    assert.deepEqual(buildToolCall({ type: 'aiTap', text: '热榜' }), { tool: 'tap', params: { target: '热榜' } });
    assert.deepEqual(buildToolCall({ type: 'aiInput', text: '搜索框', value: 'Android' }),
      { tool: 'input', params: { target: '搜索框', value: 'Android' } });
    assert.deepEqual(buildToolCall({ type: 'aiKeyboardPress', text: '搜索框', keyName: 'enter' }),
      { tool: 'key', params: { name: 'enter' } });
    assert.deepEqual(buildToolCall({ type: 'aiScroll', direction: 'down', distancePct: 75 }),
      { tool: 'scroll', params: { direction: 'down', distancePct: 75 } });
    assert.deepEqual(buildToolCall({ type: 'launch', appId: 'com.x' }), { tool: 'launch', params: { appId: 'com.x' } });
    assert.deepEqual(buildToolCall({ type: 'terminate', packageName: 'com.x' }), { tool: 'terminate', params: { packageName: 'com.x' } });
    assert.deepEqual(buildToolCall({ type: 'uiDump' }), { tool: 'ui_dump', params: {} }, 'uiDump 引擎直执行');
    assert.deepEqual(buildToolCall({ type: 'uiDump', path: '/tmp/a.xml' }), { tool: 'ui_dump', params: { path: '/tmp/a.xml' } });
    assert.equal(buildToolCall({ type: 'ai', text: '自由任务' }), null, 'agent 步骤不走引擎直执行');
    assert.equal(buildToolCall({ type: 'sleep' }), null);
  });

  // —— Web 能力补齐（2026-12-31）：新步骤 → 工具调用 ——
  test('buildToolCall：Web 能力新步骤（aiHover/aiDialog/aiPages/aiUpload/aiDownload/aiViewport/aiMock/aiStorage）', () => {
    assert.deepEqual(buildToolCall({ type: 'aiHover', text: '菜单' }), { tool: 'hover', params: { target: '菜单' } });
    assert.deepEqual(buildToolCall({ type: 'aiDialog', text: 'accept' }), { tool: 'dialog', params: { action: 'accept' } });
    assert.deepEqual(buildToolCall({ type: 'aiDialog', action: 'accept', promptText: '新名字' }), { tool: 'dialog', params: { action: 'accept', promptText: '新名字' } });
    assert.deepEqual(buildToolCall({ type: 'aiPages', text: 'list' }), { tool: 'pages', params: { action: 'list' } });
    assert.deepEqual(buildToolCall({ type: 'aiPages', action: 'activate', index: 1 }), { tool: 'pages', params: { action: 'activate', index: 1 } });
    assert.deepEqual(buildToolCall({ type: 'aiUpload', text: '附件', filePaths: ['a.txt'] }), { tool: 'upload', params: { target: '附件', filePaths: ['a.txt'] } });
    // value 是 aiInput 的通用字符串字段，未走 ARRAY_KEYS → builder 手动规范成数组（评审修复）
    assert.deepEqual(buildToolCall({ type: 'aiUpload', text: '附件', value: 'a.txt' }), { tool: 'upload', params: { target: '附件', filePaths: ['a.txt'] } });
    assert.deepEqual(buildToolCall({ type: 'aiUpload', text: '附件', value: 'a.txt, b.txt' }), { tool: 'upload', params: { target: '附件', filePaths: ['a.txt', 'b.txt'] } });
    assert.deepEqual(buildToolCall({ type: 'aiDownload', text: 'wait', timeoutMs: 3000 }), { tool: 'download', params: { action: 'wait', timeoutMs: 3000 } });
    assert.deepEqual(buildToolCall({ type: 'aiViewport', text: '375x667' }), { tool: 'viewport', params: { width: 375, height: 667 } });
    assert.deepEqual(buildToolCall({ type: 'aiViewport', text: 'mobile' }), { tool: 'viewport', params: { preset: 'mobile' } });
    assert.deepEqual(buildToolCall({ type: 'aiMock', text: '**/api/x', status: 500 }), { tool: 'route', params: { pattern: '**/api/x', action: 'fulfill', status: 500 } });
    assert.deepEqual(buildToolCall({ type: 'aiMock', pattern: '**/api/x', action: 'abort' }), { tool: 'route', params: { pattern: '**/api/x', action: 'abort' } });
    assert.deepEqual(buildToolCall({ type: 'aiMock', pattern: '*', action: 'clear' }), { tool: 'route', params: { pattern: '*', action: 'clear' } });
    assert.deepEqual(buildToolCall({ type: 'aiStorage', text: 'save', path: 's.json' }), { tool: 'storage_state', params: { action: 'save', path: 's.json' } });
    // 参数行 target: 优先（步文本为空时也必须生效）——评审回归：曾漏消费 target 参数行
    assert.deepEqual(buildToolCall({ type: 'aiHover', text: '', target: '操作' }), { tool: 'hover', params: { target: '操作' } });
    assert.deepEqual(buildToolCall({ type: 'aiUpload', text: '', target: '选择附件', filePaths: ['a.txt'] }),
      { tool: 'upload', params: { target: '选择附件', filePaths: ['a.txt'] } });
  });

  test('parseCaseText：Web 步骤 target 参数行不触发未知参数告警', () => {
    const c = parseCaseText([
      'steps:',
      '  - aiHover:',
      '    target: 操作',
      '  - aiUpload:',
      '    target: 选择附件',
      '    filePaths: [a.txt]',
    ].join('\n'), { source: 'web.yaml' });
    assert.deepEqual(c.warnings, []);
    assert.equal(c.steps[0].target, '操作');
    assert.deepEqual(buildToolCall(c.steps[0]), { tool: 'hover', params: { target: '操作' } });
    assert.equal(c.steps[1].target, '选择附件');
    assert.deepEqual(buildToolCall(c.steps[1]), { tool: 'upload', params: { target: '选择附件', filePaths: ['a.txt'] } });
  });

  test('buildToolCall：aiKeyboardPress 组合键（ctrl+a / a+modifiers / keyName）', () => {
    assert.deepEqual(buildToolCall({ type: 'aiKeyboardPress', text: 'ctrl+a' }), { tool: 'key', params: { name: 'a', modifiers: ['ctrl'] } });
    assert.deepEqual(buildToolCall({ type: 'aiKeyboardPress', text: 'ctrl+shift+z' }), { tool: 'key', params: { name: 'z', modifiers: ['ctrl', 'shift'] } });
    assert.deepEqual(buildToolCall({ type: 'aiKeyboardPress', text: 'a', modifiers: 'ctrl,shift' }), { tool: 'key', params: { name: 'a', modifiers: ['ctrl', 'shift'] } });
    assert.deepEqual(buildToolCall({ type: 'aiKeyboardPress', text: 'a', modifiers: ['meta'] }), { tool: 'key', params: { name: 'a', modifiers: ['meta'] } });
    assert.deepEqual(buildToolCall({ type: 'aiKeyboardPress', text: '回车键', keyName: 'enter' }), { tool: 'key', params: { name: 'enter' } });
  });

  // —— autoFlow → auto_flow（场景循环工具层，设计 §4.1/§7；与 aiTapEach→tap_each_row 同模式）——
  test('buildToolCall：autoFlow → auto_flow（goal 取步文本，until/maxRounds/scenario 透传）', () => {
    assert.deepEqual(buildToolCall({ type: 'autoFlow', text: '完成这份产品体验问卷', until: 'text=全部完成', maxRounds: 30 }),
      { tool: 'auto_flow', params: { goal: '完成这份产品体验问卷', until: 'text=全部完成', maxRounds: 30 } });
    assert.deepEqual(buildToolCall({ type: 'autoFlow', text: '填表', scenario: 'form' }),
      { tool: 'auto_flow', params: { goal: '填表', scenario: 'form' } });
    // 缺省参数省略（compactParams）；maxRounds 钳制与 aiTapEach 同口径
    assert.deepEqual(buildToolCall({ type: 'autoFlow', text: 'g' }), { tool: 'auto_flow', params: { goal: 'g' } });
    assert.deepEqual(buildToolCall({ type: 'autoFlow', text: 'g', maxRounds: 0 }), { tool: 'auto_flow', params: { goal: 'g', maxRounds: 1 } });
    assert.deepEqual(buildToolCall({ type: 'autoFlow', text: 'g', maxRounds: 7.9 }), { tool: 'auto_flow', params: { goal: 'g', maxRounds: 7 } });
  });

  test('autoFlow YAML 解析：参数行进 step 对象且无未知参数告警；ENGINE_TYPES 收录', async () => {
    const c = parseCaseText('steps:\n  - autoFlow: 完成这份产品体验问卷\n    until: text=全部完成\n    maxRounds: 30\n');
    assert.deepEqual(c.warnings, []);
    assert.equal(c.steps[0].type, 'autoFlow');
    assert.equal(c.steps[0].text, '完成这份产品体验问卷');
    assert.equal(c.steps[0].until, 'text=全部完成');
    // maxRounds 不在 NUMBER_KEYS（与 aiTapEach 同口径：原始字符串进 step，buildToolCall 负责 Number 化+钳制）
    assert.equal(c.steps[0].maxRounds, '30');
    assert.deepEqual(buildToolCall(c.steps[0]), { tool: 'auto_flow', params: { goal: '完成这份产品体验问卷', until: 'text=全部完成', maxRounds: 30 } });
    const { ENGINE_TYPES } = await import('../src/session/case-steps.js');
    assert.ok(ENGINE_TYPES.has('autoFlow'), 'autoFlow 必须是引擎直执行步（0 agent 往返）');
    // 拼错参数行仍被 warnUnknownParams 守护
    const bad = parseCaseText('steps:\n  - autoFlow: g\n    stopWhen: text=x\n');
    assert.ok(bad.warnings.some((w) => w.includes('stopWhen')), 'autoFlow 不消费 stopWhen（那是 aiTapEach 的），应告警');
  });

  test('aiWaitFor 解析为 wait 类型（带 timeout/text）', () => {
    const c = parseCaseText('steps:\n  - aiWaitFor: 页面显示加载完毕\n    timeout: 5000\n');
    assert.equal(c.steps[0].type, 'aiWaitFor');
    assert.equal(c.steps[0].timeout, 5000);
    assert.equal(c.steps[0].text, '页面显示加载完毕');
  });
});

// —— §21 语义化等待：从"等…出现"文本提取 selector ——
describe('wait selector', () => {
  test('waitSelectorFromText：显式 selector 原样 / 引号文本 / 关键词', async () => {
    const { waitSelectorFromText } = await import('../src/session/case.js');
    assert.equal(waitSelectorFromText('等 text=提交 出现'), 'text=提交');
    assert.equal(waitSelectorFromText('等 resourceId=com.x:id/btn 出现'), 'resourceId=com.x:id/btn');
    assert.equal(waitSelectorFromText('等「加载完毕」出现'), '加载完毕', '引号文本 → 裸文本（device 层 auto 链）');
    assert.equal(waitSelectorFromText('等 热榜 加载'), '热榜');
    assert.equal(waitSelectorFromText('等待“提交成功”显示'), '提交成功');
    // 「等待」必须优先于「等」：否则「等待登录完成」会被抽成「待登录」。
    assert.equal(waitSelectorFromText('等待登录完成'), '登录');
  });

  test('waitSelectorFromText：抽象描述 → null（退回等树稳定）', async () => {
    const { waitSelectorFromText } = await import('../src/session/case.js');
    for (const t of ['详情页稳定', '首页稳定', '热榜列表稳定', '列表第一项出现', '']) {
      assert.equal(waitSelectorFromText(t), null, `「${t}」应无法提取 selector`);
    }
  });

  // —— aiWaitFor 内联时长后缀（extractWaitTimeout + 装载期接线）——
  test('extractWaitTimeout：尾部数字+显式单位提取为毫秒，文本去后缀', async () => {
    const { extractWaitTimeout } = await import('../src/session/case-loop.js');
    assert.deepEqual(extractWaitTimeout('等「热榜」出现 12s'), { text: '等「热榜」出现', timeoutMs: 12000 });
    assert.deepEqual(extractWaitTimeout('页面显示确认弹窗 90秒'), { text: '页面显示确认弹窗', timeoutMs: 90000 });
    assert.deepEqual(extractWaitTimeout('等加载完成 500ms'), { text: '等加载完成', timeoutMs: 500 });
    assert.deepEqual(extractWaitTimeout('等加载完成 1.5s'), { text: '等加载完成', timeoutMs: 1500 }, '小数秒');
    assert.deepEqual(extractWaitTimeout('榜单稳定'), { text: '榜单稳定', timeoutMs: null }, '无后缀原样');
    assert.deepEqual(extractWaitTimeout('等 3 出现'), { text: '等 3 出现', timeoutMs: null }, '裸数字不猜单位');
  });

  test('extractWaitTimeout：引号内的数字+单位是目标文案，不提取', async () => {
    const { extractWaitTimeout } = await import('../src/session/case-loop.js');
    assert.deepEqual(extractWaitTimeout('等「倒计时 3s」出现'), { text: '等「倒计时 3s」出现', timeoutMs: null });
    assert.deepEqual(extractWaitTimeout("等'剩余 5秒'消失"), { text: "等'剩余 5秒'消失", timeoutMs: null }, '直引号同样保护');
    assert.deepEqual(extractWaitTimeout('等「热榜」出现 12s').timeoutMs, 12000, '引号外的后缀正常提取');
  });

  test('aiWaitFor 内联后缀装载：timeout 落字段、text 去后缀、selector 不受污染', () => {
    const c = parseCaseText('steps:\n  - aiWaitFor: 等「热榜」出现 12s\n', { source: 't.yaml' });
    assert.equal(c.steps[0].timeout, 12000);
    assert.equal(c.steps[0].text, '等「热榜」出现');
    assert.ok(!Object.hasOwn(c.steps[0], '_inlineTimeout'), '内部标记不落 step 对象');
    assert.equal((c.warnings || []).length, 0);
  });

  test('aiWaitFor 内联后缀与 timeout: 参数行同写：参数行优先 + warn', () => {
    const c = parseCaseText('steps:\n  - aiWaitFor: 等「热榜」出现 12s\n    timeout: 20000\n', { source: 't.yaml' });
    assert.equal(c.steps[0].timeout, 20000, '显式参数行覆盖内联后缀');
    assert.ok(c.warnings.some((w) => /以参数行为准/.test(w)), '冲突有 warn');
  });

  test('aiWaitFor 旧两行形态完全兼容（无后缀不触发提取）', () => {
    const c = parseCaseText('steps:\n  - aiWaitFor: 等「热榜」出现\n    timeout: 12000\n', { source: 't.yaml' });
    assert.equal(c.steps[0].timeout, 12000);
    assert.equal(c.steps[0].text, '等「热榜」出现');
    assert.equal((c.warnings || []).length, 0);
  });
});

test('外部框架兼容：flow: 顶层键等价 steps:，sleep 毫秒换算', () => {
  const c = parseCaseText('name: X\nflow:\n  - aiTap: 热榜\n  - sleep: 3000\n');
  assert.equal(c.steps.length, 2);
  assert.equal(c.steps[0].type, 'aiTap');
  assert.equal(c.steps[1].type, 'sleep');
  assert.equal(c.steps[1].seconds, 3, 'sleep: 3000 按毫秒换算为 3s');
  assert.ok((c.warnings || []).some((w) => /毫秒/.test(w)), '毫秒换算有 warn');
});

test('sleep ms 显式参数：steps 形态 >100 报错，ms 参数行生效', () => {
  assert.throws(() => parseCaseText('steps:\n  - sleep: 3000'), /毫秒|ms/);
  const c = parseCaseText('steps:\n  - sleep:\n    ms: 3000');
  assert.equal(c.steps[0].seconds, 3);
  const c2 = parseCaseText('steps:\n  - sleep: 2');
  assert.equal(c2.steps[0].seconds, 2);
});

test('外部框架兼容：ai 步的 timeout 参数保留但 warn 忽略；aiWaitFor 不 warn', () => {
  const c = parseCaseText('name: X\nsteps:\n  - ai: 做某事\n    timeout: 300000\n  - aiWaitFor: 等「x」出现\n    timeout: 30000\n');
  assert.equal(c.steps.length, 2);
  assert.equal(c.steps[0].timeout, 300000);
  const warns = c.warnings || [];
  assert.ok(warns.some((w) => /timeout 参数被忽略/.test(w)), 'ai 的 timeout 有忽略 warn');
  assert.ok(!warns.some((w) => /:6 /.test(w)), 'aiWaitFor 行（第6行）不应有 warn');
});

test('外部框架兼容：aiWaitFor 直引号文本可提取 selector', async () => {
  const { waitSelectorFromText } = await import('../src/session/case.js');
  assert.equal(waitSelectorFromText("屏幕底部出现'热榜'这一排导航栏"), '热榜');
});

test('lint：aiWaitFor 作为点击与断言之间的等待分隔，不误报 assert-after-click', async () => {
  const { lintCaseText } = await import('../src/lint/rules.js');
  const text = 'steps:\n  - aiTap: 提交\n  - aiWaitFor: 等「结果」出现\n    timeout: 20000\n  - aiAssert: 结果页有内容\n';
  const issues = lintCaseText(text);
  assert.equal(issues.filter((x) => x.rule === 'assert-after-click').length, 0);
});

test('buildToolCall：aiTapEach 全参透传（verify/verifyColor/maxRounds 字符串转数字）', () => {
  assert.deepEqual(buildToolCall({ type: 'aiTapEach', rows: 're:Q', tap: 'text=a|text=b', stopWhen: 'text=提交', maxRounds: '60', verify: 'false', verifyColor: '#FF0000' }),
    { tool: 'tap_each_row', params: { rows: 're:Q', tap: 'text=a|text=b', stopWhen: 'text=提交', maxRounds: 60, verify: false, verifyColor: '#FF0000' } });
  assert.deepEqual(buildToolCall({ type: 'aiTapEach', rows: 're:Q', tap: 'text=a' }),
    { tool: 'tap_each_row', params: { rows: 're:Q', tap: 'text=a' } });
});

test('buildToolCall：aiScroll until/max 透传', () => {
  assert.deepEqual(buildToolCall({ type: 'aiScroll', text: 'down', until: 'text*=搜索', max: 6 }),
    { tool: 'scroll', params: { direction: 'down', until: 'text*=搜索', max: 6 } });
});

test('resolveModelConfig：kebab-case CLI flag（parseArgv 保留连字符）', () => {
  const env = { ASK_MODEL_URL: '', ASK_MODEL_KEY: '', ASK_MODEL_NAME: '', ASK_MODEL_FAMILY: '' };
  assert.deepEqual(resolveModelConfig({ 'model-url': 'https://c.api/v1', 'model-name': 'm' }, env),
    { url: 'https://c.api/v1', key: '', name: 'm', family: '' });
});

test('interpolate：数组/对象值 JSON 序列化（data_extract rows）', () => {
  const vars = new Map([['rows', [{ title: 'a' }, { title: 'b' }]], ['n', 3]]);
  assert.equal(interpolate('${rows}', vars), '[{"title":"a"},{"title":"b"}]');
  assert.equal(interpolate('${n}', vars), '3');
});

  // —— 显式 loop 参数（resolveLoopPlan：引擎只读字段不猜词） ——
  describe('显式 loop 参数与 resolveLoopPlan', () => {
    test('解析：ai 步的 until/maxRounds/batch 参数行被收集（batch 新增 PARAM_KEYS）', () => {
      const c = parseCaseText('steps:\n  - ai: 逐题作答\n    until: text=提交\n    maxRounds: 4\n    batch: false\n');
      assert.equal(c.steps[0].type, 'ai');
      assert.equal(c.steps[0].until, 'text=提交');
      assert.equal(c.steps[0].maxRounds, '4', '装载期保持字符串（NUMBER_KEYS 不含 maxRounds，兼容 ${var} 插值）；数值归一在 resolveLoopPlan/引擎层');
      assert.equal(c.steps[0].batch, 'false');
    });

    test('resolveLoopPlan：无信号 → null（不猜词即不循环）', () => {
      assert.equal(resolveLoopPlan({ type: 'ai', text: '打开设置' }, '打开设置'), null);
    });

    test('resolveLoopPlan：显式参数优先——until 作终止标记、batch 缺省 false、maxRounds 生效', () => {
      const p = resolveLoopPlan({ until: 'text=立即提交', maxRounds: 4, batch: false }, '任意文本（不含关键词也触发）');
      assert.equal(p.source, 'explicit');
      assert.equal(p.marker, 'text=立即提交');
      assert.equal(p.batch, false);
      assert.equal(p.maxRounds, 4);
      // 显式但未声明 batch → 保守缺省 false（防"依次逐个"被催成整屏并行）
      assert.equal(resolveLoopPlan({ until: '提交' }, 'x').batch, false);
      // until 裸文本直接作 auto 链 selector
      assert.equal(resolveLoopPlan({ until: '立即提交' }, 'x').marker, '立即提交');
      // batch 字符串形态解析
      assert.equal(resolveLoopPlan({ until: 'x', batch: 'true' }, 'x').batch, true);
      assert.equal(resolveLoopPlan({ until: 'x', batch: 'off' }, 'x').batch, false);
      // maxRounds 非法值钳制与缺省
      assert.equal(resolveLoopPlan({ until: 'x', maxRounds: -3 }, 'x').maxRounds, 1);
      assert.equal(resolveLoopPlan({ until: 'x' }, 'x').maxRounds, 10, '缺省 10（与旧循环上限制一致）');
    });

    test('resolveLoopPlan：keyword 兼容路径——批量话术维持、显式在场时压过关键词', () => {
      const kw = resolveLoopPlan({ type: 'ai' }, '逐题作答直到出现「立即提交」按钮');
      assert.equal(kw.source, 'keyword');
      assert.equal(kw.batch, true, '兼容路径维持历史批量行为（存量语义不变）');
      assert.equal(kw.maxRounds, 10);
      // 显式 until 在场：source=explicit、until 压过引号提取
      const both = resolveLoopPlan({ until: 'text=提交' }, '直到出现「别的」');
      assert.equal(both.source, 'explicit');
      assert.equal(both.marker, 'text=提交');
    });
  });

// ---- 未知命令必须报错 / 参数不得被静默吞掉 ----

test('未知步骤命令抛错，不静默降级为自然语言任务', () => {
  // 守护：拼写错误的命令（如 "aiTapp"）须报"未知步骤命令"，不得整行当自然语言任务喂给 agent。
  assert.throws(() => parseCaseText('steps:\n  - aiTapp: 点击登录'), /未知步骤命令/);
});

test('纯文本任务（不含冒号）仍正常解析', () => {
  const c = parseCaseText('steps:\n  - 打开掘金看看热榜');
  assert.equal(c.steps.length, 1);
  assert.equal(c.steps[0].type, 'ai');
  assert.equal(c.steps[0].text, '打开掘金看看热榜');
});

test('aiInput 的 clear 参数被正确解析并转发（此前被拼进 text 且不生效）', () => {
  const c = parseCaseText('steps:\n  - aiInput: 输入框\n    clear: true\n    value: hello');
  assert.equal(c.steps[0].clear, true, 'clear 应解析为布尔');
  assert.equal(c.steps[0].text, '输入框', 'clear 不得被拼进 text');
  assert.equal(c.steps[0].value, 'hello');
  const call = buildToolCall(c.steps[0]);
  assert.equal(call.tool, 'input');
  assert.equal(call.params.clear, true, 'clear 必须转发给 input 工具');
});

test('aiScroll 的 maxScrolls 参数被正确识别（派生化改造曾致其掉落）', () => {
  // 守护：maxScrolls 须在 PARAM_KEYS_BY_TYPE 分类型表里（全局表由它并集派生），
  // 否则 "maxScrolls: 5" 续行会被拼进 text 污染 direction；lint 也须能识别该参数。
  const c = parseCaseText('steps:\n  - aiScroll: 向下滚动直到最后一个相册\n    maxScrolls: 5');
  assert.equal(c.steps[0].maxScrolls, 5, 'maxScrolls 应是独立数值参数');
  assert.equal(c.steps[0].text, '向下滚动直到最后一个相册', '不得被拼进 text');
  const call = buildToolCall(c.steps[0]);
  assert.equal(call.tool, 'scroll');
  assert.equal(call.params.direction, '向下滚动直到最后一个相册', 'direction 不得被污染');
  assert.equal(call.params.max, 5, 'maxScrolls 应映射到工具的 max 参数');
});

test('parseCaseText：appInit 顶层配置块解析', () => {
  const yaml = `name: 测试
targetPackage: com.example.app
appInit:
  clearData: true
  launchWaitMs: 5000
flow:
  - ai: 打开首页
`;
  const c = parseCaseText(yaml, { source: 'test.yaml' });
  assert.equal(c.targetPackage, 'com.example.app');
  assert.deepEqual(c.appInit, { clearData: true, launchWaitMs: 5000 });
});

test('parseCaseText：无 appInit 时 caseObj.appInit 为 undefined（向后兼容）', () => {
  const c = parseCaseText('name: test\nsteps:\n  - ai: hello\n', { source: 't.yaml' });
  assert.equal(c.appInit, undefined);
});

test('parseCaseText：platform 顶层键解析（小写归一；缺省 undefined 由消费方兜底 android）', () => {
  const c = parseCaseText('name: test\nplatform: Web\nsteps:\n  - ai: hello\n', { source: 't.yaml' });
  assert.equal(c.platform, 'web');
  const legacy = parseCaseText('name: test\nsteps:\n  - ai: hello\n', { source: 't.yaml' });
  assert.equal(legacy.platform, undefined, '旧用例不写 platform 保持 undefined（向后兼容）');
});

test('parseCaseText：appInit clearData=false 正确解析', () => {
  const yaml = `name: test
appInit:
  clearData: false
steps:
  - ai: hello
`;
  const c = parseCaseText(yaml, { source: 't.yaml' });
  assert.equal(c.appInit.clearData, false);
});

// —— DSL 解析器拆分前的特征测试：锁定告警行号 / sleep 边界 / 续行语义 ——

test('parseCaseText：appInit 未知子键与非法 launchWaitMs 的告警带子键所在行号', () => {
  const yaml = [
    'name: t',            // 1
    'appInit:',           // 2
    '  clearData: true',  // 3
    '',                   // 4 空行跳过不截断块
    '  # 纯注释行',        // 5 注释行跳过不截断块
    '  bogusKey: 1',      // 6 未知子键
    '  launchWaitMs: abc',// 7 非法值
    'steps:',             // 8
    '  - ai: x',          // 9
  ].join('\n');
  const c = parseCaseText(yaml, { source: 't.yaml' });
  assert.deepEqual(c.appInit, { clearData: true }, '空行/注释行后的子键仍被收进块');
  assert.deepEqual(c.warnings, [
    't.yaml:6 appInit 未知子键 "bogusKey"，忽略',
    't.yaml:7 appInit.launchWaitMs "abc" 无效（应为 ≥0 的数字），忽略',
  ], '告警文案、顺序与行号逐字保持');
  assert.equal(c.steps.length, 1, 'appInit 块结束后 steps 正常解析');
});

test('parseCaseText：appInit launchWaitMs 上限钳制 120000，负数告警', () => {
  const c = parseCaseText('appInit:\n  launchWaitMs: 999999\nsteps:\n  - ai: x\n', { source: 't.yaml' });
  assert.equal(c.appInit.launchWaitMs, 120000, '超上限钳到 120000');
  const c2 = parseCaseText('appInit:\n  launchWaitMs: -5\nsteps:\n  - ai: x\n', { source: 't.yaml' });
  assert.equal(c2.appInit.launchWaitMs, undefined);
  assert.ok(c2.warnings.some((w) => /t\.yaml:2 appInit\.launchWaitMs "-5" 无效/.test(w)));
});

test('parseCaseText：sleep 100/101 边界——steps 形态 100 放行 101 报错；flow 形态 101 按毫秒换算并 warn', () => {
  const ok = parseCaseText('steps:\n  - sleep: 100\n', { source: 't.yaml' });
  assert.equal(ok.steps[0].seconds, 100);
  assert.equal(ok.warnings.length, 0);
  assert.throws(() => parseCaseText('steps:\n  - sleep: 101\n', { source: 't.yaml' }),
    /t\.yaml:2 sleep 值 101 歧义（秒还是毫秒？）：秒请直接写 ≤100，毫秒请用参数行 ms: 101/);
  const flow = parseCaseText('flow:\n  - sleep: 100\n  - sleep: 101\n', { source: 't.yaml' });
  assert.equal(flow.steps[0].seconds, 100, 'flow 形态 100 仍按秒');
  assert.equal(flow.steps[1].seconds, 0.101, 'flow 形态 101 按毫秒换算');
  assert.deepEqual(flow.warnings, ['t.yaml:3 sleep 值 101 按毫秒解释为 0.101s（外部框架写法）']);
});

test('parseCaseText：sleep 非法 ms 参数只 warn 不抛错、不赋 NaN seconds', () => {
  const c = parseCaseText('steps:\n  - sleep: 2\n    ms: abc\n', { source: 't.yaml' });
  assert.equal(c.steps[0].seconds, 2, 'seconds 保持原值不被 NaN 污染');
  assert.ok(c.warnings.some((w) => /t\.yaml:3 sleep 的 ms 参数 "abc" 非法（应为数值毫秒），已忽略/.test(w)));
});

test('parseCaseText：timeout 参数行挂在非 aiWaitFor 步上——保留字段但 warn 忽略（带行号）', () => {
  const c = parseCaseText('steps:\n  - aiTap: 热榜\n    timeout: 5000\n', { source: 't.yaml' });
  assert.equal(c.steps[0].timeout, 5000, '字段保留（兼容外部框架资产）');
  assert.ok(c.warnings.some((w) => w === 't.yaml:3 aiTap 步骤的 timeout 参数被忽略（仅 aiWaitFor 支持）；单步/整 run 时长由 --timeout 控制'));
});

test('parseCaseText：续行文本用空格拼接；无缩进的行不算续行', () => {
  const c = parseCaseText('steps:\n  - ai: 打开首页\n    然后点击热榜\n');
  assert.equal(c.steps[0].text, '打开首页 然后点击热榜', '缩进续行以空格拼接');
  const c2 = parseCaseText('steps:\n  - ai: 打开首页\n然后点击热榜\n');
  assert.equal(c2.steps[0].text, '打开首页', '无缩进行不拼接');
  assert.equal(c2.steps.length, 1);
});

test('parseCaseText：已知命令名出现在缩进续行报"缩进错误"', () => {
  assert.throws(() => parseCaseText('steps:\n  - ai: 打开首页\n    aiTap: 热榜\n', { source: 't.yaml' }),
    /t\.yaml:3 步骤命令 "aiTap:" 缩进错误/);
});

test('parseCaseText：stopOnFailure 真假字面量（false/no/off/0 → false，其余 → true）', () => {
  for (const v of ['false', 'no', 'off', '0', 'FALSE']) {
    const c = parseCaseText(`stopOnFailure: ${v}\nsteps:\n  - ai: x\n`);
    assert.equal(c.stopOnFailure, false, `${v} → false`);
  }
  for (const v of ['true', 'yes', '随便写']) {
    const c = parseCaseText(`stopOnFailure: ${v}\nsteps:\n  - ai: x\n`);
    assert.equal(c.stopOnFailure, true, `${v} → true`);
  }
});

test('parseCaseText：allowCoords 真字面量（true/yes/on/1 → true，其余 → false）', () => {
  for (const v of ['true', 'yes', 'on', '1', 'TRUE']) {
    const c = parseCaseText(`allowCoords: ${v}\nsteps:\n  - tap: { x: 1, y: 2 }\n`);
    assert.equal(c.allowCoords, true, `${v} → true`);
  }
  const c = parseCaseText('allowCoords: 2\nsteps:\n  - ai: x\n');
  assert.equal(c.allowCoords, false, '非真字面量 → false');
});

test('parseCaseText：顶层键只在进入 steps 之前识别（steps 内的 name: 行是续行文本）', () => {
  const c = parseCaseText('name: 外层\nsteps:\n  - ai: 任务\n    name: 内层\n');
  assert.equal(c.name, '外层');
  assert.equal(c.steps[0].name, '内层', 'name 是 ai 步的合法参数（PARAM_KEYS），落字段而非改 caseObj.name');
});

// —— buildToolCall 直接特征测试：表驱动重构前锁定各类型参数映射 ——

test('buildToolCall：aiInput value 缺省为空串且必须保留（不被当空值剔除）', () => {
  assert.deepEqual(buildToolCall({ type: 'aiInput', text: '搜索框' }),
    { tool: 'input', params: { target: '搜索框', value: '' } });
  assert.deepEqual(buildToolCall({ type: 'aiInput', text: '搜索框', value: '', clear: 'false' }),
    { tool: 'input', params: { target: '搜索框', value: '', clear: false } });
});

test('buildToolCall：aiLongPress durationMs 数值化；非法值现行为保留 NaN（特征锁定，非期望语义）', () => {
  assert.deepEqual(buildToolCall({ type: 'aiLongPress', text: '图标', durationMs: '1500' }),
    { tool: 'long_press', params: { target: '图标', durationMs: 1500 } });
  assert.deepEqual(buildToolCall({ type: 'aiLongPress', text: '图标' }),
    { tool: 'long_press', params: { target: '图标' } });
  // 现行为：num('abc')=NaN，NaN != null 为 true → durationMs: NaN 被保留。
  // 纯重构不改此语义；是否过滤 NaN 属功能决策，另行评审。
  const call = buildToolCall({ type: 'aiLongPress', text: '图标', durationMs: 'abc' });
  assert.ok(Object.hasOwn(call.params, 'durationMs'), 'NaN 现行为不省略');
  assert.ok(Number.isNaN(call.params.durationMs));
});

test('buildToolCall：aiKeyboardPress keyName 优先于 text', () => {
  assert.deepEqual(buildToolCall({ type: 'aiKeyboardPress', text: '回车' }),
    { tool: 'key', params: { name: '回车' } });
  assert.deepEqual(buildToolCall({ type: 'aiKeyboardPress', text: '回车', keyName: 'enter' }),
    { tool: 'key', params: { name: 'enter' } });
});

test('buildToolCall：aiScroll max 优先于历史别名 maxScrolls；direction 兜底链', () => {
  assert.deepEqual(buildToolCall({ type: 'aiScroll', max: 3, maxScrolls: 9 }),
    { tool: 'scroll', params: { direction: 'down', max: 3 } }, 'max 压过 maxScrolls');
  assert.deepEqual(buildToolCall({ type: 'aiScroll', maxScrolls: 9 }),
    { tool: 'scroll', params: { direction: 'down', max: 9 } });
  assert.deepEqual(buildToolCall({ type: 'aiScroll', text: '向上翻' }),
    { tool: 'scroll', params: { direction: '向上翻' } }, 'direction 缺省时用 text');
  assert.deepEqual(buildToolCall({ type: 'aiScroll' }),
    { tool: 'scroll', params: { direction: 'down' } }, '全缺省兜底 down');
});

test('buildToolCall：aiTapEach verify 只有显式假字面量才 false；maxRounds 钳制与非有限省略', () => {
  const base = { type: 'aiTapEach', rows: 're:Q' };
  assert.deepEqual(buildToolCall({ ...base, verify: 'no' }).params.verify, false);
  assert.deepEqual(buildToolCall({ ...base, verify: 'OFF' }).params.verify, false);
  assert.deepEqual(buildToolCall({ ...base, verify: 'true' }).params.verify, true);
  assert.deepEqual(buildToolCall({ ...base, verify: '随便' }).params.verify, true, '任意非假字面量 → true');
  assert.ok(!Object.hasOwn(buildToolCall(base).params, 'verify'), 'verify 缺省省略');
  assert.deepEqual(buildToolCall({ ...base, maxRounds: '0' }).params.maxRounds, 1, '下限钳到 1');
  assert.deepEqual(buildToolCall({ ...base, maxRounds: '2.9' }).params.maxRounds, 2, 'trunc 取整');
  assert.ok(!Object.hasOwn(buildToolCall({ ...base, maxRounds: 'abc' }).params, 'maxRounds'), '非有限数省略');
  assert.deepEqual(buildToolCall({ ...base, verifyColor: 255, profile: 'p1' }).params,
    { rows: 're:Q', verifyColor: '255', profile: 'p1' }, 'verifyColor/profile String 化');
});

test('buildToolCall：launch clean 布尔化、appId 兜底 text；terminate 三级兜底', () => {
  assert.deepEqual(buildToolCall({ type: 'launch', text: 'com.x', clean: 'yes' }),
    { tool: 'launch', params: { appId: 'com.x', clean: true } });
  assert.deepEqual(buildToolCall({ type: 'launch', appId: 'com.a', text: 'com.b' }),
    { tool: 'launch', params: { appId: 'com.a' } }, 'appId 优先');
  assert.deepEqual(buildToolCall({ type: 'terminate', package: 'com.p', text: 'com.t' }),
    { tool: 'terminate', params: { packageName: 'com.p' } }, 'package 次优先');
  assert.deepEqual(buildToolCall({ type: 'terminate', text: 'com.t' }),
    { tool: 'terminate', params: { packageName: 'com.t' } });
});

test('buildToolCall：params 键序与 JSON.stringify 输出稳定（recorder/计划缓存存 params 原样）', () => {
  const call = buildToolCall({ type: 'aiTapEach', profile: 'p', verifyColor: '#fff', verify: 'false', maxRounds: '3', stopWhen: 'text=提交', tap: 'text=a', rows: 're:Q' });
  assert.deepEqual(Object.keys(call.params), ['rows', 'tap', 'stopWhen', 'maxRounds', 'verify', 'verifyColor', 'profile']);
  const scroll = buildToolCall({ type: 'aiScroll', max: 2, until: 'text=x', distancePct: 50, direction: 'up' });
  assert.deepEqual(Object.keys(scroll.params), ['direction', 'distancePct', 'until', 'max']);
});

test('buildToolCall：非引擎步与缺坐标 tap 返回 null', () => {
  assert.equal(buildToolCall(null), null);
  assert.equal(buildToolCall({}), null);
  assert.equal(buildToolCall({ type: 'aiAssert', text: 'x' }), null);
  assert.equal(buildToolCall({ type: 'aiQuery', text: 'x' }), null);
  assert.equal(buildToolCall({ type: 'aiWaitFor', text: 'x' }), null);
  assert.equal(buildToolCall({ type: 'net', profile: 'off' }), null);
  assert.equal(buildToolCall({ type: 'tap', x: 'abc', y: 2 }), null, '坐标非有限数不走 point_tap');
});
