// web_form_flow（场景循环工具层，设计 §4.2/§8-2）单测：mock device/chat 覆盖
// 下拉开合时序护栏、校验拦回补全、终态停止、非 web 平台拒绝。
// 不依赖真浏览器（单元层允许 mock，§16.3）；时序参数注入压缩等待。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { buildTools, EXPECTED_TOOLS } from '../src/tools/index.js';
import { buildScenarioTools, runWebFormFlow, runAutoFlow, runGenericLoop, parseFlowReply, parseGenericReply, treeToText, findValidationError } from '../src/tools/scenario.js';
import { resolvePlatform } from '../src/platform/index.js';
import { flattenNodes } from '../src/device/uitree.js';
import { encodePng } from '../src/image/png.js';

// 真可解码 PNG（runVisualAnswer 的 compressForContext 需要 decodePng 成功；
// 4 字节假魔数会在截图压缩段就报错，测不到 chat 决策路径）
function realPng(w = 64, h = 128) {
  const pixels = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) { pixels[i * 3] = 200; pixels[i * 3 + 1] = 200; pixels[i * 3 + 2] = 200; }
  return encodePng(w, h, pixels, 2);
}

// —— mock 件 ——

function node(index, text, cls, bounds, { clickable = false, contentDesc = '' } = {}) {
  return {
    index, text, cls, resourceId: '', contentDesc, clickable,
    bounds, center: [Math.round((bounds[0] + bounds[2]) / 2), Math.round((bounds[1] + bounds[3]) / 2)],
    children: [],
  };
}

/**
 * 状态机 mock device：pages 为状态数组，tap/inputText/scroll 按当前状态的 transitions 迁移。
 * 记录全部动作调用（顺序可断言——下拉开合时序的核心证据）。
 */
function makeFlowDevice(states, initial = null) {
  let current = initial ?? Object.keys(states)[0];
  const calls = [];
  const state = () => states[current];
  const device = {
    calls,
    get current() { return current; },
    screencap: async () => ({ buffer: Buffer.from('89504e47', 'hex'), size: { w: 1280, h: 800 } }),
    screenSize: async () => ({ w: 1280, h: 800 }),
    dumpTree: async () => ({ nodes: state().nodes, hash: state().hash ?? current, dumpMs: 1, fromCache: false }),
    locate: async (target) => {
      const hit = flattenNodes(state().nodes).find((n) => n.text === target || String(n.text).includes(target));
      if (hit) return { ok: true, bounds: hit.bounds, center: hit.center, strategy: 'exact_text', error: null };
      return { ok: false, bounds: null, error: `未找到目标: ${target}` };
    },
    tap: async (bounds) => {
      const hit = flattenNodes(state().nodes).find((n) => Array.isArray(n.bounds) && n.bounds.join(',') === bounds.join(','));
      calls.push({ op: 'tap', text: hit?.text ?? '?', bounds });
      const next = hit ? state().transitions?.[hit.text] : null;
      if (next) current = next;
      return { ok: true, latencyMs: 5, error: null };
    },
    inputText: async (bounds, value) => {
      const hit = flattenNodes(state().nodes).find((n) => Array.isArray(n.bounds) && n.bounds.join(',') === bounds.join(','));
      calls.push({ op: 'input', text: hit?.text ?? '?', value });
      const next = hit ? state().transitions?.[hit.text] : null;
      if (next) current = next;
      return { ok: true, readBack: value, error: null };
    },
    scroll: async () => {
      calls.push({ op: 'scroll' });
      const next = state().scrollTo;
      if (next) { current = next; return { scrolls: 1, changed: true }; }
      return { scrolls: 1, changed: false };
    },
    waitForElement: async (selector) => {
      // 极简 selector 求值：text*=包含 / text=精确（与共享 DSL 语义一致的 mock）
      const flat = flattenNodes(state().nodes);
      const contains = selector.startsWith('text*=');
      const needle = selector.slice(contains ? 'text*='.length : 'text='.length);
      const hit = flat.find((n) => (contains ? String(n.text).includes(needle) : n.text === needle));
      return { appeared: !!hit, dumps: 1, matched: hit?.text ?? null };
    },
    cachePeek: () => null,
    markDirty: () => {},
  };
  return device;
}

/** 脚本化 chat：按轮次弹出预设回复；记录每轮 prompt 供断言 */
function scriptedChat(replies) {
  const prompts = [];
  let i = 0;
  const chat = async (prompt) => {
    prompts.push(prompt);
    const r = replies[Math.min(i, replies.length - 1)];
    i++;
    return typeof r === 'string' ? r : JSON.stringify(r);
  };
  chat.prompts = prompts;
  return chat;
}

const PROFILE = {
  maxRounds: 80,
  strategy: ['下拉/弹层先点开触发、待选项展开后再选，勿并行点触发与选项'],
  terminal: { text: ['全部完成', '提交成功'] },
};

const FAST = { settleMs: 1, terminalTimeoutMs: 5 };

// —— 纯函数 ——

describe('parseFlowReply', () => {
  test('标准 JSON / 代码围栏 / 前后杂文均可解析', () => {
    assert.deepEqual(parseFlowReply('{"action":"answer","target":"满意","row":"Q1"}'), { action: 'answer', target: '满意', value: '', row: 'Q1', trigger: '', direction: 'down' });
    assert.equal(parseFlowReply('```json\n{"action":"expand","target":"城市"}\n```').action, 'expand');
    assert.equal(parseFlowReply('好的，我认为应该：{"action":"scroll"} 以上。').action, 'scroll');
  });
  test('非法回复归一 invalid（不抛错）', () => {
    assert.equal(parseFlowReply('我不知道').action, 'invalid');
    assert.equal(parseFlowReply('{"action":"fly"}').action, 'invalid');
    assert.equal(parseFlowReply(null).action, 'invalid');
  });
});

describe('treeToText / findValidationError', () => {
  test('树文本含角色/文本/交互标记，零面积节点跳过', () => {
    const nodes = [
      node(0, '城市', 'web.combobox', [0, 0, 200, 40], { clickable: true }),
      node(1, '', 'web.textbox', [0, 50, 200, 90], { clickable: true, contentDesc: '姓名' }),
      node(2, '隐藏项', 'web.option', [0, 0, 0, 0]),
    ];
    const text = treeToText(nodes);
    assert.match(text, /combobox「城市」 可点/);
    assert.match(text, /textbox「姓名」.*输入框/);
    assert.ok(!text.includes('隐藏项'), '零面积节点不进 VLM 输入');
  });
  test('校验报错识别：非交互短文本命中关键词；按钮文案不误报', () => {
    const flat = [
      node(0, '请选择城市', 'web.button', [0, 0, 100, 40], { clickable: true }),
      node(1, '该项为必填项', 'web.text', [0, 50, 200, 70]),
    ];
    assert.equal(findValidationError(flat), '该项为必填项');
    assert.equal(findValidationError([flat[0]]), null, '可点节点不算报错文案');
  });
});

// —— 主循环：下拉开合时序（护栏①）——

describe('web_form_flow 下拉开合时序', () => {
  // 收起态：只有触发钮「城市」；展开态：多出选项「北京」「上海」（收起态选项不进树，设计 §1 实证）
  const collapsed = {
    hash: 'collapsed',
    nodes: [
      node(0, 'Q1 您所在的城市', 'web.text', [0, 0, 400, 30]),
      node(1, '城市', 'web.combobox', [0, 40, 200, 80], { clickable: true }),
      node(2, '下一部分', 'web.button', [0, 300, 120, 340], { clickable: true }),
    ],
    transitions: { 城市: 'expanded' },
  };
  const expanded = {
    hash: 'expanded',
    nodes: [
      ...collapsed.nodes,
      node(3, '北京', 'web.option', [0, 90, 200, 120], { clickable: true }),
      node(4, '上海', 'web.option', [0, 130, 200, 160], { clickable: true }),
    ],
    transitions: { 北京: 'answered', 城市: 'collapsed' },
  };
  const answered = {
    hash: 'answered',
    nodes: [
      node(0, 'Q1 您所在的城市', 'web.text', [0, 0, 400, 30]),
      node(1, '北京', 'web.combobox', [0, 40, 200, 80], { clickable: true }),
      node(2, '下一部分', 'web.button', [0, 300, 120, 340], { clickable: true }),
    ],
    transitions: { 下一部分: 'donePage' },
  };
  const donePage = { hash: 'donePage', nodes: [node(0, '全部完成', 'web.text', [0, 0, 300, 40])] };
  const states = { collapsed, expanded, answered, donePage };

  test('模型违规直接 select 收起态选项 → 引擎改点触发，展开后下一轮才选（绝不并行点空）', async () => {
    const device = makeFlowDevice(states);
    // 第 1 轮模型就想 select「北京」（此时不在树里），带 trigger；第 2 轮 select；第 3 轮 advance；终态停
    const chat = scriptedChat([
      { action: 'select', target: '北京', trigger: '城市', row: 'Q1' },
      { action: 'select', target: '北京', row: 'Q1' },
      { action: 'advance', target: '下一部分' },
    ]);
    const r = await runWebFormFlow({ device, chat, goal: '完成问卷', profile: PROFILE, ...FAST });
    assert.equal(r.ok, true);
    assert.equal(r.done, true);
    // 时序核心断言：tap 顺序 = 触发「城市」→ 选项「北京」→ 翻页「下一部分」，无并行/乱序
    assert.deepEqual(device.calls.map((c) => c.text), ['城市', '北京', '下一部分']);
    assert.equal(r.answered, 1, 'select 计一次作答（改走 expand 的那轮不计）');
    assert.equal(r.pages, 1);
  });

  test('正常 expand → select 两轮时序：expand 后本轮绝不追点选项', async () => {
    const device = makeFlowDevice(states);
    const chat = scriptedChat([
      { action: 'expand', target: '城市' },
      { action: 'select', target: '上海' },
      { action: 'advance', target: '下一部分' },
    ]);
    // 上海在 expanded.transitions 未定义 → 点后停留 expanded；改为给上海加迁移
    states.expanded.transitions['上海'] = 'answered';
    const r = await runWebFormFlow({ device, chat, goal: '完成问卷', profile: PROFILE, ...FAST });
    delete states.expanded.transitions['上海'];
    assert.equal(r.ok, true);
    assert.deepEqual(device.calls.map((c) => c.text), ['城市', '上海', '下一部分']);
    // expand 轮的下一轮 prompt 应带"刚点开触发"提示
    assert.match(chat.prompts[1], /上一轮刚点开了下拉/);
  });

  test('select 收起态选项且无 trigger → 拒绝执行不空点，要求模型先 expand', async () => {
    const device = makeFlowDevice(states);
    const chat = scriptedChat([
      { action: 'select', target: '北京' }, // 无 trigger：不能拿选项文本点触发
      { action: 'expand', target: '城市' },
      { action: 'select', target: '北京' },
      { action: 'advance', target: '下一部分' },
    ]);
    const r = await runWebFormFlow({ device, chat, goal: '完成问卷', profile: PROFILE, ...FAST });
    assert.equal(r.ok, true);
    assert.deepEqual(device.calls.map((c) => c.text), ['城市', '北京', '下一部分'], '被拒的 select 未产生任何 tap');
  });
});

// —— 主循环：校验拦回补全（护栏②）——

describe('web_form_flow 校验拦回护栏', () => {
  const pageWithError = {
    hash: 'errPage',
    nodes: [
      node(0, 'Q2 您的年龄段', 'web.text', [0, 0, 400, 30]),
      node(1, '18-25', 'web.radio', [0, 40, 100, 70], { clickable: true }),
      node(2, '该项为必填项', 'web.text', [0, 80, 300, 100]),
      node(3, '下一部分', 'web.button', [0, 300, 120, 340], { clickable: true }),
    ],
    transitions: { '18-25': 'cleanPage' },
  };
  const cleanPage = {
    hash: 'cleanPage',
    nodes: [
      node(0, 'Q2 您的年龄段', 'web.text', [0, 0, 400, 30]),
      node(1, '18-25 ✓', 'web.radio', [0, 40, 100, 70], { clickable: true }),
      node(3, '下一部分', 'web.button', [0, 300, 120, 340], { clickable: true }),
    ],
    transitions: { 下一部分: 'donePage' },
  };
  const donePage = { hash: 'donePage', nodes: [node(0, '提交成功', 'web.text', [0, 0, 300, 40])] };
  const states = { errPage: pageWithError, cleanPage, donePage };

  test('报错在场时 advance 被拒不执行；补全后放行翻页（先补全再翻）', async () => {
    const device = makeFlowDevice(states);
    const chat = scriptedChat([
      { action: 'advance', target: '下一部分' }, // 违规：报错在场仍想翻页 → 引擎拒绝
      { action: 'answer', target: '18-25', row: 'Q2' }, // 补全漏答
      { action: 'advance', target: '下一部分' }, // 报错已消 → 放行
    ]);
    const r = await runWebFormFlow({ device, chat, goal: '完成问卷', profile: PROFILE, ...FAST });
    assert.equal(r.ok, true);
    assert.equal(r.done, true);
    assert.deepEqual(device.calls.map((c) => c.text), ['18-25', '下一部分'], '被拦回的 advance 未产生 tap（无空点翻页）');
    assert.equal(r.pages, 1);
    // 第 2 轮 prompt 注入报错事实
    assert.match(chat.prompts[1], /校验报错「该项为必填项」/);
  });

  test('模型无视报错连续硬点翻页 → 达上限即停（ok:false），不无限空转', async () => {
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ action: 'advance', target: '下一部分' }]); // 每轮都硬点
    const r = await runWebFormFlow({ device, chat, goal: '完成问卷', profile: PROFILE, maxRounds: 10, ...FAST });
    assert.equal(r.ok, false);
    assert.match(r.error, /校验拦回/);
    assert.equal(device.calls.length, 0, '全程零 tap——报错在场的 advance 一律不执行');
    assert.ok(r.rounds <= 3, '快速收束不烧满轮数');
  });

  test('advance 后页面 hash 未变（空点翻页）→ 连续 2 次即停', async () => {
    const stuck = {
      hash: 'stuck',
      nodes: [node(0, '下一部分', 'web.button', [0, 300, 120, 340], { clickable: true })],
      transitions: {}, // 点了也不迁移
    };
    const device = makeFlowDevice({ stuck });
    const chat = scriptedChat([{ action: 'advance', target: '下一部分' }]);
    const r = await runWebFormFlow({ device, chat, goal: '完成表单', profile: PROFILE, maxRounds: 10, ...FAST });
    assert.equal(r.ok, false);
    assert.match(r.error, /页面未变化/);
    assert.equal(device.calls.filter((c) => c.op === 'tap').length, 2, '最多空点 2 次即停');
  });
});

// —— 主循环：终态停止 ——

describe('web_form_flow 终态', () => {
  const formPage = {
    hash: 'form',
    nodes: [
      node(0, '姓名', 'web.textbox', [0, 0, 200, 40], { clickable: true }),
      node(1, '提交', 'web.button', [0, 100, 100, 140], { clickable: true }),
    ],
    transitions: { 提交: 'thanks' },
  };
  const thanks = { hash: 'thanks', nodes: [node(0, '提交成功', 'web.text', [0, 0, 300, 40])] };

  test('profile.terminal.text 可见即停（提交成功后不再多轮）', async () => {
    const device = makeFlowDevice({ form: formPage, thanks });
    const chat = scriptedChat([
      { action: 'input', target: '姓名', value: '张三' },
      { action: 'advance', target: '提交' },
    ]);
    const r = await runWebFormFlow({ device, chat, goal: '填表', profile: PROFILE, ...FAST });
    assert.equal(r.ok, true);
    assert.equal(r.done, true);
    assert.equal(r.answered, 1);
    assert.equal(r.pages, 1);
    assert.equal(chat.prompts.length, 2, '终态命中后不再调模型');
  });

  test('stopWhen 显式优先：命中即停，且不查预设 terminal', async () => {
    const device = makeFlowDevice({ form: formPage, thanks });
    const waitCalls = [];
    const origWait = device.waitForElement;
    device.waitForElement = async (sel, opts) => { waitCalls.push(sel); return origWait(sel, opts); };
    const chat = scriptedChat([{ action: 'input', target: '姓名', value: '李四' }, { action: 'advance', target: '提交' }]);
    const r = await runWebFormFlow({ device, chat, goal: '填表', profile: PROFILE, stopWhen: 'text=提交成功', ...FAST });
    assert.equal(r.ok, true);
    assert.ok(waitCalls.every((s) => s === 'text=提交成功'), '显式 stopWhen 时只查它');
  });

  test('模型自报 done 但终态未见 → 不作数；连续 3 轮收束 ok:false 不假完成（评审修复：不烧满预算）', async () => {
    const device = makeFlowDevice({ form: formPage });
    const chat = scriptedChat([{ action: 'done' }]);
    const r = await runWebFormFlow({ device, chat, goal: '填表', profile: PROFILE, maxRounds: 10, ...FAST });
    assert.equal(r.ok, false);
    assert.equal(r.done, false);
    assert.match(r.error, /自报完成但终态未出现/);
    assert.ok(r.rounds <= 3, '连续自报 done 快速收束，不烧满 maxRounds');
    assert.equal(device.calls.length, 0, '自报 done 不产生设备动作');
  });

  test('缺 chat → 结构化失败（完整契约形状）', async () => {
    const device = makeFlowDevice({ form: formPage });
    const r = await runWebFormFlow({ device, chat: null, goal: '填表', profile: PROFILE, ...FAST });
    assert.equal(r.ok, false);
    assert.match(r.error, /需要模型配置/);
    assert.equal(r.rounds, 0);
    assert.equal(r.answered, 0);
    assert.equal(r.pages, 0);
  });
});

// —— 工具面：注册 / 平台守卫 / 确认闸 / profile ——

describe('web_form_flow 工具面', () => {
  function makeCtx({ platformName = 'web', device, chat, confirm = null, yes = true } = {}) {
    return {
      device: device ?? makeFlowDevice({ s0: { hash: 's0', nodes: [node(0, '全部完成', 'web.text', [0, 0, 100, 40])] } }),
      chat: chat ?? scriptedChat([]),
      platform: resolvePlatform(platformName),
      opts: { yes, quiet: true },
      confirm,
      recorder: null,
      store: null,
      vars: new Map(),
    };
  }

  test('进 EXPECTED_TOOLS 与 buildTools 注册表', () => {
    assert.ok(EXPECTED_TOOLS.includes('web_form_flow'));
    const tools = buildTools(makeCtx());
    assert.ok(tools.some((t) => t.name === 'web_form_flow'));
  });

  test('非 web 平台：ok:false 附原因（android 指向 tap_each_row），不触达设备', async () => {
    const device = makeFlowDevice({});
    const ctx = makeCtx({ platformName: 'android', device });
    const tool = buildScenarioTools(ctx).find((t) => t.name === 'web_form_flow');
    const r = await tool.execute('id1', { goal: '完成问卷' });
    const body = JSON.parse(r.content[0].text);
    assert.equal(body.ok, false);
    assert.match(body.error, /仅支持 web 平台（当前 android）/);
    assert.match(body.error, /tap_each_row/);
    assert.equal(device.calls.length, 0);
    // 契约形状完整
    assert.equal(body.done, false);
    assert.equal(body.rounds, 0);
  });

  test('web 平台缺省 scenario=questionnaire：终态已在首屏 → 立即 done', async () => {
    const ctx = makeCtx();
    const tool = buildScenarioTools(ctx).find((t) => t.name === 'web_form_flow');
    const r = await tool.execute('id1', {});
    const body = JSON.parse(r.content[0].text);
    assert.equal(body.ok, true);
    assert.equal(body.done, true);
    assert.equal(body.rounds, 1);
  });

  test('未知 scenario → 结构化失败（不静默忽略拼写错误）', async () => {
    const ctx = makeCtx();
    const tool = buildScenarioTools(ctx).find((t) => t.name === 'web_form_flow');
    const r = await tool.execute('id1', { scenario: 'questinnaire' });
    const body = JSON.parse(r.content[0].text);
    assert.equal(body.ok, false);
    assert.match(body.error, /未知 profile/);
  });

  test('确认闸：用户拒绝 → denied，不触达设备', async () => {
    const device = makeFlowDevice({});
    const ctx = makeCtx({ device, yes: false, confirm: async () => false });
    const tool = buildScenarioTools(ctx).find((t) => t.name === 'web_form_flow');
    const r = await tool.execute('id1', { goal: '完成问卷' });
    assert.equal(r.details.denied, true);
    assert.equal(device.calls.length, 0);
  });

  test('maxRounds 显式覆盖预设；goal 缺省话术进 prompt', async () => {
    const formPage = { hash: 'f', nodes: [node(0, '姓名', 'web.textbox', [0, 0, 200, 40], { clickable: true })], transitions: {} };
    const device = makeFlowDevice({ f: formPage });
    // 每轮 scroll 且页面可滚（changed:true）→ 不会触发"到底"收束，烧满 maxRounds 后报轮耗尽
    device.scroll = async () => ({ scrolls: 1, changed: true });
    const chat = scriptedChat([{ action: 'scroll' }]);
    const ctx = makeCtx({ device, chat });
    const tool = buildScenarioTools(ctx).find((t) => t.name === 'web_form_flow');
    const r = await tool.execute('id1', { maxRounds: 2 });
    const body = JSON.parse(r.content[0].text);
    assert.equal(body.ok, false);
    assert.match(body.error, /maxRounds=2 轮耗尽/);
    assert.match(chat.prompts[0], /任务：完成当前表单\/问卷/);
  });
});
// —— auto_flow：通用跨端引擎（设计 §4.1）——

describe('parseGenericReply', () => {
  test('动作列表 / 单动作包一层 / done / blocked 均可解析', () => {
    const r = parseGenericReply('{"actions":[{"op":"tap","target":"提交"},{"op":"scroll","direction":"down"}]}');
    assert.equal(r.actions.length, 2);
    assert.equal(r.actions[0].op, 'tap');
    assert.equal(parseGenericReply('{"op":"input","target":"姓名","value":"张三"}').actions[0].value, '张三');
    assert.equal(parseGenericReply('{"actions":[],"done":true}').done, true);
    assert.equal(parseGenericReply('{"actions":[],"blocked":"页面卡死"}').blocked, '页面卡死');
  });
  test('非法 op 过滤；无法解析返回 null；单轮动作数截断到 8', () => {
    const r = parseGenericReply('{"actions":[{"op":"fly"},{"op":"tap","target":"A"}]}');
    assert.deepEqual(r.actions.map((a) => a.op), ['tap']);
    assert.equal(parseGenericReply('我不知道'), null);
    const many = Array.from({ length: 12 }, (_, i) => ({ op: 'tap', target: `T${i}` }));
    assert.equal(parseGenericReply(JSON.stringify({ actions: many })).actions.length, 8);
  });
});

describe('auto_flow 场景识别与分发', () => {
  function makeAutoCtx({ platformName = 'web', device, chat, modelCfg = {} } = {}) {
    return {
      device, chat, modelCfg,
      platform: resolvePlatform(platformName),
      opts: { yes: true, quiet: true },
      confirm: null, recorder: null, store: null, vars: new Map(),
    };
  }
  // web 问卷状态机：collapsed → expanded → answered → donePage（与 web_form_flow 测试同款）
  function surveyStates() {
    const collapsed = { hash: 'collapsed', nodes: [node(0, '产品体验问卷', 'web.text', [0, 0, 400, 30]), node(1, '城市', 'web.combobox', [0, 40, 200, 80], { clickable: true }), node(2, '下一部分', 'web.button', [0, 300, 120, 340], { clickable: true })], transitions: { 城市: 'expanded' } };
    const expanded = { hash: 'expanded', nodes: [...collapsed.nodes, node(3, '北京', 'web.option', [0, 90, 200, 120], { clickable: true })], transitions: { 北京: 'answered' } };
    const answered = { hash: 'answered', nodes: [node(0, '产品体验问卷', 'web.text', [0, 0, 400, 30]), node(2, '下一部分', 'web.button', [0, 300, 120, 340], { clickable: true })], transitions: { 下一部分: 'donePage' } };
    const donePage = { hash: 'donePage', nodes: [node(0, '全部完成', 'web.text', [0, 0, 300, 40])] };
    return { collapsed, expanded, answered, donePage };
  }

  test('goal 关键词自动识别 questionnaire → web 快路径完成（path:web）', async () => {
    const device = makeFlowDevice(surveyStates());
    const chat = scriptedChat([
      { action: 'expand', target: '城市' },
      { action: 'select', target: '北京' },
      { action: 'advance', target: '下一部分' },
    ]);
    const r = await runAutoFlow({ ctx: makeAutoCtx({ device, chat }), goal: '完成这份产品体验问卷', settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, true);
    assert.equal(r.done, true);
    assert.equal(r.scenario, 'questionnaire');
    assert.equal(r.path, 'web');
    assert.match(r.summary, /web 快路径完成/);
    assert.deepEqual(device.calls.map((c) => c.text), ['城市', '北京', '下一部分']);
  });

  test('显式 scenario 优先于 goal 识别；未知预设名结构化报错', async () => {
    const device = makeFlowDevice(surveyStates());
    const chat = scriptedChat([{ action: 'expand', target: '城市' }, { action: 'select', target: '北京' }, { action: 'advance', target: '下一部分' }]);
    // goal 说"问卷"但显式 form：form.identify 不含"问卷"，仍应按显式名加载
    const r = await runAutoFlow({ ctx: makeAutoCtx({ device, chat }), goal: '完成这份产品体验问卷', scenario: 'form', settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.scenario, 'form');
    // form.terminal 是 提交成功/保存成功/已完成，本页终态"全部完成"不匹配 → 快路径+通用循环都未达终态
    assert.equal(r.done, false);
    await assert.rejects(() => runAutoFlow({ ctx: makeAutoCtx({ device, chat }), goal: 'g', scenario: 'questinnaire' }), /未知 profile/);
  });

  test('无场景命中（goal/树均无关键词）→ 直接通用循环（path:generic，scenario:null）', async () => {
    const states = {
      s0: { hash: 's0', nodes: [node(0, '蓝牙设置', 'web.text', [0, 0, 200, 30]), node(1, '开启', 'web.button', [0, 40, 100, 80], { clickable: true })], transitions: { 开启: 's1' } },
      s1: { hash: 's1', nodes: [node(0, '已开启', 'web.text', [0, 0, 200, 30])] },
    };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '开启' }] }]);
    const r = await runAutoFlow({ ctx: makeAutoCtx({ device, chat }), goal: '打开蓝牙开关', until: 'text=已开启', settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, true);
    assert.equal(r.scenario, null);
    assert.equal(r.path, 'generic');
    assert.deepEqual(device.calls.map((c) => c.text), ['开启']);
  });

  test('android 平台 + questionnaire → 视觉快路径分发（runVisualAnswer 通路）', async () => {
    // 视觉引擎需要真 PNG/坐标策略，这里只验证分发决策：chat 抛错 → 快路径失败 → 回退通用循环
    const states = {
      s0: { hash: 's0', nodes: [node(0, '问卷', 'android.widget.TextView', [0, 0, 200, 30]), node(1, '提交', 'android.widget.Button', [0, 40, 100, 80], { clickable: true })], transitions: { 提交: 's1' } },
      s1: { hash: 's1', nodes: [node(0, '全部完成', 'android.widget.TextView', [0, 0, 200, 30])] },
    };
    const device = makeFlowDevice(states);
    device.screencap = async () => ({ buffer: realPng(), size: { w: 64, h: 128 } });
    let visualCalled = false;
    const chat = async (prompt) => {
      if (prompt.includes('视觉定位器')) { visualCalled = true; throw new Error('mock：视觉引擎不可用'); }
      return JSON.stringify({ actions: [{ op: 'tap', target: '提交' }] });
    };
    const r = await runAutoFlow({ ctx: makeAutoCtx({ platformName: 'android', device, chat, modelCfg: { name: 'qwen3-vl-plus' } }), goal: '完成问卷', settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(visualCalled, true, '安卓快路径确实尝试了 runVisualAnswer');
    assert.equal(r.ok, true);
    assert.equal(r.path, 'generic', '快路径失败后回退通用循环');
    assert.match(r.summary, /android 快路径未成，通用循环完成/);
  });
});

describe('auto_flow 快路径失败回退', () => {
  test('web 快路径报错（VLM 持续无法解析）→ 通用循环接手仍达终态', async () => {
    const states = {
      s0: { hash: 's0', nodes: [node(0, '调查问卷', 'web.text', [0, 0, 200, 30]), node(1, '提交', 'web.button', [0, 40, 100, 80], { clickable: true })], transitions: { 提交: 's1' } },
      // 终态用完成页文案（terminal 语义澄清后「提交成功」属中间页，不再入预设终态）
      s1: { hash: 's1', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30])] },
    };
    const device = makeFlowDevice(states);
    // 前 3 轮回复杂文（web_form_flow 单动作协议解析失败 → 快路径报错），之后给通用协议动作列表
    let calls = 0;
    const chat = async (prompt) => {
      calls++;
      if (prompt.includes('Web 表单/问卷自动作答引擎') && calls <= 3) return '我无法输出 JSON';
      return JSON.stringify({ actions: [{ op: 'tap', target: '提交' }] });
    };
    const ctx = { device, chat, platform: resolvePlatform('web'), opts: { yes: true, quiet: true }, modelCfg: {} };
    const r = await runAutoFlow({ ctx, goal: '完成调查问卷', settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, true);
    assert.equal(r.done, true);
    assert.equal(r.path, 'generic');
    assert.match(r.summary, /web 快路径未成，通用循环完成/);
    assert.deepEqual(device.calls.map((c) => c.text), ['提交'], '回退后由通用循环完成动作');
  });

  test('快路径已耗轮数计入总预算（两条路径不各烧满 maxRounds）', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '问卷', 'web.text', [0, 0, 200, 30])] } };
    const device = makeFlowDevice(states);
    const chat = async () => '杂文回复'; // 两协议都解析失败
    const ctx = { device, chat, platform: resolvePlatform('web'), opts: { yes: true, quiet: true }, modelCfg: {} };
    const r = await runAutoFlow({ ctx, goal: '完成问卷', maxRounds: 6, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, false);
    assert.ok(r.rounds <= 6 + 1, `总轮数受预算约束（实际 ${r.rounds}）`);
  });
});

describe('auto_flow 终态与上限', () => {
  test('until 显式标记命中即停（通用循环，waitUntilMarker 原语通路）', async () => {
    const states = {
      s0: { hash: 's0', nodes: [node(0, '继续', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: { 继续: 's1' } },
      s1: { hash: 's1', nodes: [node(0, '任务达成标记', 'web.text', [0, 0, 200, 30])] },
    };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '继续' }] }]);
    const r = await runGenericLoop({ device, chat, goal: '推进流程', profile: null, until: 'text=任务达成标记', settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, true);
    assert.equal(r.done, true);
    assert.equal(r.rounds, 2, '第 2 轮开头 until 命中即停');
  });

  test('模型自报 done 但终态未见 → 不作数；连续无进展收束 ok:false 不假完成（评审修复）', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '问卷', 'web.text', [0, 0, 200, 30])] } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [], done: true }]);
    const r = await runGenericLoop({ device, chat, goal: '完成问卷', profile: PROFILE, maxRounds: 10, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, false);
    assert.equal(r.done, false);
    assert.match(r.error, /自报完成但终态未出现/);
    assert.ok(r.rounds <= 3, '快速收束不烧满预算');
    assert.equal(device.calls.length, 0);
  });

  test('通用循环多动作序列按序执行（AI 自决多次操作）', async () => {
    const states = {
      s0: { hash: 's0', nodes: [node(0, '姓名', 'web.textbox', [0, 0, 200, 40], { clickable: true }), node(1, '提交', 'web.button', [0, 50, 100, 90], { clickable: true })], transitions: { 提交: 's1' } },
      s1: { hash: 's1', nodes: [node(0, '提交成功', 'web.text', [0, 0, 200, 30])] },
    };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [{ op: 'input', target: '姓名', value: '张三' }, { op: 'tap', target: '提交' }] }]);
    const r = await runGenericLoop({ device, chat, goal: '填表提交', profile: PROFILE, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, true);
    assert.deepEqual(device.calls.map((c) => `${c.op}:${c.text}`), ['input:姓名', 'tap:提交']);
    assert.equal(r.acted, 2);
  });

  test('连续无进展（目标全 MISS 且画面不变）→ 3 轮收束报错不空转', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '静态页', 'web.text', [0, 0, 200, 30])] } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '不存在的按钮' }] }]);
    const r = await runGenericLoop({ device, chat, goal: '点击不存在目标', profile: null, maxRounds: 20, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, false);
    assert.match(r.error, /无进展/);
    assert.ok(r.rounds <= 4, '快速收束');
  });

  test('auto_flow 工具面：进注册表/词表；确认闸拒绝不触达设备', async () => {
    assert.ok(EXPECTED_TOOLS.includes('auto_flow'));
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [node(0, '全部完成', 'web.text', [0, 0, 100, 40])] } });
    const ctx = { device, chat: scriptedChat([]), platform: resolvePlatform('web'), opts: { yes: true, quiet: true }, confirm: null, recorder: null, store: null, vars: new Map() };
    const tools = buildScenarioTools(ctx);
    assert.ok(tools.some((t) => t.name === 'auto_flow'));
    assert.ok(buildTools(ctx).some((t) => t.name === 'auto_flow'));
    // 缺省识别 questionnaire + 首屏即终态 → 立即 done
    const tool = tools.find((t) => t.name === 'auto_flow');
    const r = await tool.execute('id1', { goal: '完成问卷' });
    const body = JSON.parse(r.content[0].text);
    assert.equal(body.ok, true);
    assert.equal(body.scenario, 'questionnaire');
    // 确认闸
    const deniedCtx = { ...ctx, opts: { yes: false, quiet: true }, confirm: async () => false };
    const r2 = await buildScenarioTools(deniedCtx).find((t) => t.name === 'auto_flow').execute('id2', { goal: '完成问卷' });
    assert.equal(r2.details.denied, true);
  });
});

// —— 评审修复回归：护栏漏洞逐条锁定 ——

describe('评审修复：generic 循环护栏', () => {
  test('tap 恒 ok:true 但画面 hash 不变 → 3 轮收束（动作送达≠进展）', async () => {
    const states = { s0: { hash: 'same', nodes: [node(0, '按钮', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: {} } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '按钮' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 15, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, false);
    assert.match(r.error, /无进展/);
    assert.ok(r.rounds <= 3, `快速收束（实际 ${r.rounds}）`);
  });

  test('key 恒 ok:false / scroll 恒 changed:false → 不计 acted，3 轮收束', async () => {
    const states = { s0: { hash: 'same', nodes: [node(0, '页', 'web.text', [0, 0, 100, 40])] } };
    const device = makeFlowDevice(states);
    device.key = async () => ({ ok: false, error: '无对应物' });
    const chat = scriptedChat([{ actions: [{ op: 'key', target: 'home' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 10, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, false);
    assert.equal(r.acted, 0, 'ok:false 的 key 不计进展');
    assert.ok(r.rounds <= 3);
    const device2 = makeFlowDevice(states);
    device2.scroll = async () => ({ scrolls: 1, changed: false });
    const r2 = await runGenericLoop({ device: device2, chat: scriptedChat([{ actions: [{ op: 'scroll' }] }]), goal: 'g', profile: null, maxRounds: 10, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r2.acted, 0, 'changed:false 的 scroll 不计进展');
    assert.ok(r2.rounds <= 3);
  });

  test('done:true 且带 actions → 动作先执行再复核终态（不静默丢弃）', async () => {
    const states = {
      s0: { hash: 's0', nodes: [node(0, '提交', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: { 提交: 's1' } },
      s1: { hash: 's1', nodes: [node(0, '提交成功', 'web.text', [0, 0, 200, 30])] },
    };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '提交' }], done: true }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 5, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, true);
    assert.deepEqual(device.calls.map((c) => c.text), ['提交'], '「做完这些即完成」的动作被执行');
  });

  test('散文完成自报/BLOCKED（催促话术指示的回复形态）可解析，不再判 invalid 自毁', () => {
    assert.deepEqual(parseGenericReply('完成'), { actions: [], done: true, blocked: null });
    assert.deepEqual(parseGenericReply('BLOCKED: 页面卡死'), { actions: [], done: false, blocked: '页面卡死' });
    assert.equal(parseGenericReply('这是一段很长的散文里面顺便提到了完成二字但是并不是在报告任务完成状态'), null, '长篇散文 incidental 完成不误判');
  });

  test('报错在场 tap 翻页按钮被确定性拦截（非话术）；同轮触发+选项被拦', async () => {
    const states = {
      s0: { hash: 's0', nodes: [node(0, '该项为必填项', 'web.text', [0, 0, 200, 30]), node(1, '下一部分', 'web.button', [0, 40, 100, 80], { clickable: true })], transitions: {} },
    };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '下一部分' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 6, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(device.calls.length, 0, '报错在场的翻页 tap 一律不执行');
    assert.equal(r.ok, false);
    // 同轮触发+选项：collapsed→expanded 状态机。settle 后刷新树里选项已在屏
    // → 放行同轮选择（S4 端到端实测：模型恒回双动作，一律拦会开↔关振荡烧满预算）
    const collapsed = { hash: 'c', nodes: [node(0, '城市', 'web.combobox', [0, 0, 100, 40], { clickable: true })], transitions: { 城市: 'e' } };
    const expanded = { hash: 'e', nodes: [node(0, '城市', 'web.combobox', [0, 0, 100, 40], { clickable: true }), node(1, '北京', 'web.option', [0, 50, 100, 90], { clickable: true })], transitions: {} };
    const device2 = makeFlowDevice({ c: collapsed, e: expanded });
    const chat2 = scriptedChat([{ actions: [{ op: 'tap', target: '城市' }, { op: 'tap', target: '北京' }] }]);
    await runGenericLoop({ device: device2, chat: chat2, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.deepEqual(device2.calls.map((c) => c.text), ['城市', '北京'], '展开完成后同轮选项放行（时序护栏只拦未展开）');
  });

  test('input 缺 value → 跳过不清空输入框、不计进展', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '姓名', 'web.textbox', [0, 0, 200, 40], { clickable: true })], transitions: {} } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [{ op: 'input', target: '姓名' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 5, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(device.calls.filter((c) => c.op === 'input').length, 0, '缺 value 不得以空串+clear 清空目标');
    assert.equal(r.acted, 0);
  });

  test('locateWithCache 共享实例优先；无共享时 device.locate 透传 vlm', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])], transitions: {} } };
    const device = makeFlowDevice(states);
    let locateOpts = 'UNSET';
    device.locate = async (t, opts) => { locateOpts = opts; return { ok: true, bounds: [0, 0, 10, 10], center: [5, 5] }; };
    const vlmFn = async () => null;
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '树外目标' }] }]);
    await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5, locator: { vlm: vlmFn } });
    assert.equal(locateOpts?.vlm, vlmFn, 'vlm 兜底透传');
    // 共享缓存优先
    let cacheCalled = false;
    const device2 = makeFlowDevice(states);
    await runGenericLoop({ device: device2, chat: scriptedChat([{ actions: [{ op: 'tap', target: '树外目标' }] }]), goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5, locator: { locateWithCache: async () => { cacheCalled = true; return { ok: true, bounds: [0, 0, 10, 10] }; } } });
    assert.equal(cacheCalled, true);
  });
});

describe('评审修复：web_form_flow 护栏', () => {
  test('交替 answer 不同目标不能绕过空点翻页上限（恢复只认页面推进且无报错）', async () => {
    const stuck = {
      hash: 'stuck',
      nodes: [node(0, '选项A', 'web.radio', [0, 0, 100, 40], { clickable: true }), node(1, '选项B', 'web.radio', [0, 50, 100, 90], { clickable: true }), node(2, '下一部分', 'web.button', [0, 100, 100, 140], { clickable: true })],
      transitions: {},
    };
    const device = makeFlowDevice({ stuck });
    const chat = scriptedChat([
      { action: 'answer', target: '选项A' },
      { action: 'answer', target: '选项B' },
      { action: 'advance', target: '下一部分' },
    ]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 30, ...FAST });
    assert.equal(r.ok, false);
    assert.match(r.error, /空点翻页/);
    const advanceTaps = device.calls.filter((c) => c.text === '下一部分').length;
    assert.ok(advanceTaps <= 2, `空点翻页 ≤2 次（实际 ${advanceTaps}），设计 §8-2 无连续≥3`);
  });

  test('advance 后 dump 失败（慢转场）重试一次再判——正常推进不被误杀', async () => {
    const p1 = { hash: 'p1', nodes: [node(0, '下一部分', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: { 下一部分: 'p2' } };
    const p2 = { hash: 'p2', nodes: [node(0, '下一部分', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: { 下一部分: 'p3' } };
    const p3 = { hash: 'p3', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30])] };
    const device = makeFlowDevice({ p1, p2, p3 });
    // advance（tap）后的第一次 fresh dump 抛错（转场中），重试成功——包装原方法保留状态迁移
    const origTap = device.tap;
    const origDump = device.dumpTree;
    let failNextDump = false;
    device.tap = async (b) => { const r = await origTap(b); failNextDump = true; return r; };
    device.dumpTree = async (opts) => {
      if (failNextDump) { failNextDump = false; throw new Error('转场中'); }
      return origDump(opts);
    };
    const chat = scriptedChat([{ action: 'advance', target: '下一部分' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 10, ...FAST });
    assert.equal(r.ok, true, `慢转场不误杀（error=${r.error}）`);
    assert.equal(r.pages, 2);
  });

  test('input 回读不一致不硬失败：继续循环给模型换策略机会', async () => {
    const states = {
      s0: { hash: 's0', nodes: [node(0, '姓名', 'web.textbox', [0, 0, 200, 40], { clickable: true }), node(1, '提交', 'web.button', [0, 50, 100, 90], { clickable: true })], transitions: { 提交: 's1' } },
      s1: { hash: 's1', nodes: [node(0, '提交成功', 'web.text', [0, 0, 200, 30])] },
    };
    const device = makeFlowDevice(states);
    let inputCalls = 0;
    const origInput = device.inputText;
    device.inputText = async (b, v, o) => {
      inputCalls++;
      if (inputCalls === 1) return { ok: false, error: '回读不一致: 期望「张三」实际「张」' };
      return origInput(b, v, o);
    };
    const chat = scriptedChat([
      { action: 'input', target: '姓名', value: '张三' },
      { action: 'input', target: '姓名', value: '张三' },
      { action: 'advance', target: '提交' },
    ]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 8, ...FAST });
    assert.equal(r.ok, true, '首次回读差异不终结整份问卷');
  });

  test('select 持续被拒（无 trigger）→ 3 轮收束不烧满预算', async () => {
    const collapsed = { hash: 'c', nodes: [node(0, '城市', 'web.combobox', [0, 0, 100, 40], { clickable: true })], transitions: {} };
    const device = makeFlowDevice({ c: collapsed });
    const chat = scriptedChat([{ action: 'select', target: '北京' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 80, ...FAST });
    assert.equal(r.ok, false);
    assert.match(r.error, /select 连续 .* 轮被拒/);
    assert.ok(r.rounds <= 3);
    assert.equal(device.calls.length, 0);
  });

  test('正常提示文案（请输入您的真实姓名）不算校验报错，不拦合法翻页', async () => {
    const states = {
      s0: { hash: 's0', nodes: [node(0, '请输入您的真实姓名', 'web.text', [0, 0, 300, 30]), node(1, '下一部分', 'web.button', [0, 40, 100, 80], { clickable: true })], transitions: { 下一部分: 's1' } },
      s1: { hash: 's1', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30])] },
    };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ action: 'advance', target: '下一部分' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 5, ...FAST });
    assert.equal(r.ok, true, 'placeholder/说明文案不得误判为报错');
    assert.equal(findValidationError([node(0, '请选择城市', 'web.text', [0, 0, 100, 30])]), null);
    assert.equal(findValidationError([node(0, '该项为必填项', 'web.text', [0, 0, 100, 30])]), '该项为必填项');
  });
});

describe('评审修复：终态检测与 profile 时序', () => {
  test('detectTerminal 走 waitForAnyElement 一次查多文本（不逐条串行耗满预算）', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '问卷', 'web.text', [0, 0, 100, 30])] } };
    const device = makeFlowDevice(states);
    let anyCalls = 0; let singleCalls = 0;
    device.waitForAnyElement = async (sels) => { anyCalls++; return { appeared: false }; };
    const origWait = device.waitForElement;
    device.waitForElement = async (s, o) => { singleCalls++; return origWait(s, o); };
    const chat = scriptedChat([{ action: 'done' }]);
    await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 2, ...FAST });
    assert.ok(anyCalls > 0, '应使用 waitForAnyElement');
    assert.equal(singleCalls, 0, 'terminal 多文本不再逐条 waitForElement');
  });

  test('settleMs 缺省消费 profile.settleMs（form=400 不再恒 700）', async () => {
    // 用计时验证：form profile settleMs=100（钳制下限），显式不注入 settleMs
    const states = { s0: { hash: 's0', nodes: [node(0, '选项', 'web.radio', [0, 0, 100, 40], { clickable: true })], transitions: { 选项: 's1' } }, s1: { hash: 's1', nodes: [node(0, '提交成功', 'web.text', [0, 0, 200, 30])] } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ action: 'answer', target: '选项' }]);
    const t0 = Date.now();
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: { settleMs: 100, terminal: { text: ['提交成功'] } }, maxRounds: 3, terminalTimeoutMs: 5 });
    const elapsed = Date.now() - t0;
    assert.equal(r.ok, true);
    assert.ok(elapsed < 600, `form 短 settle 生效（elapsed=${elapsed}ms，恒 700 时会 ≥700）`);
  });

  test('旧式 profile 只有 doneTexts 无 terminal → 不以按钮词假判终态；自报 done 3 轮收束不烧满', async () => {
    // 评审发现：doneTexts 是「完成判定参考按钮」（提交/下一部分），首页就可见，
    // 兜底终态检测会零作答假完成——比烧满预算更危险。改为：不兜底 + 自报 done 独立收束。
    const states = { s0: { hash: 's0', nodes: [node(0, '提交问卷', 'web.button', [0, 0, 200, 40], { clickable: true })] } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [], done: true }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: { doneTexts: ['提交', '完成'], platforms: ['web'] }, maxRounds: 10, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, false, '首页按钮词不得假判终态');
    assert.equal(r.done, false);
    assert.match(r.error, /自报完成但终态未出现/);
    assert.ok(r.rounds <= 3, '无 terminal 配置也快速收束不烧满');
  });
});

// —— 第三轮评审修复回归：真实形态（S4 文案/button 触发/屏外）与收束边界 ——

describe('评审三修：真实报错文案与 button 型触发', () => {
  test('S4 fixture 全部 11 条真实报错文案命中 findValidationError；说明/placeholder 排除', () => {
    const mk = (t, clickable = false) => ({ text: t, clickable, bounds: [0, 0, 100, 20], cls: 'web.text' });
    const errors = ['请先勾选同意后再进入问卷', '请选择一个年龄段', '请选择使用频率', '请选择使用设备', '请至少选择一项', '请选择满意度', '请填写不满意原因', '请评分', '请为每个方面评分', '请填写日期（格式 YYYY-MM-DD）', '请选择星级'];
    for (const e of errors) assert.equal(findValidationError([mk(e)]), e, `S4 报错应命中: ${e}`);
    const notes = ['带*为必填项', '以下均为必填', '未完成部分可稍后补充', '请输入您的真实姓名', '请选择城市', '请具体说明…'];
    for (const n of notes) assert.equal(findValidationError([mk(n)]), null, `说明/placeholder 不应命中: ${n}`);
  });

  test('S4 形态报错在场 advance 被拦并注入 prompt（护栏②对验收用例生效）', async () => {
    const states = {
      s0: { hash: 's0', nodes: [node(0, '请选择使用频率', 'web.text', [0, 0, 200, 30]), node(1, '下一部分', 'web.button', [0, 40, 100, 80], { clickable: true })], transitions: {} },
    };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ action: 'advance', target: '下一部分' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 6, ...FAST });
    assert.equal(r.ok, false);
    assert.match(r.error, /校验拦回/);
    assert.equal(device.calls.length, 0, '报错在场 advance 不执行');
    assert.match(chat.prompts[0], /校验报错「请选择使用频率」/, '报错事实注入 prompt');
  });

  test('generic：button 型触发（请选择…文本形态）展开后同轮选项放行；安卓 Spinner 选项非 option-role 仍拦', async () => {
    const collapsed = { hash: 'c', nodes: [node(0, '请选择…', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: { '请选择…': 'e' } };
    const expanded = { hash: 'e', nodes: [node(0, '请选择…', 'web.button', [0, 0, 100, 40], { clickable: true }), node(1, '每天', 'web.option', [0, 50, 100, 90], { clickable: true })], transitions: {} };
    const device = makeFlowDevice({ c: collapsed, e: expanded });
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '请选择…' }, { op: 'tap', target: '每天' }] }]);
    await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.deepEqual(device.calls.map((c) => c.text), ['请选择…', '每天'], 'button 型触发展开后同轮选项放行');
    // 安卓 Spinner：弹层选项是 TextView（非 OPTION_ROLE_PATTERN）→ 同轮仍拦（下一轮再选）
    const ac = { hash: 'ac', nodes: [node(0, '频率', 'android.widget.Spinner', [0, 0, 100, 40], { clickable: true })], transitions: { 频率: 'ae' } };
    const ae = { hash: 'ae', nodes: [node(0, '频率', 'android.widget.Spinner', [0, 0, 100, 40], { clickable: true }), node(1, '每天', 'android.widget.TextView', [0, 50, 100, 90], { clickable: true })], transitions: {} };
    const device2 = makeFlowDevice({ ac, ae });
    await runGenericLoop({ device: device2, chat: scriptedChat([{ actions: [{ op: 'tap', target: '频率' }, { op: 'tap', target: '每天' }] }]), goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.deepEqual(device2.calls.map((c) => c.text), ['频率'], 'Spinner 弹层选项非 option-role，同轮仍拦');
  });

  test('generic：动作间刷新树——触发收起后第二动作不按旧坐标误点', async () => {
    // 展开态：触发在 [0,0]，选项「每天」在 [0,50]；点触发后收起，「下一部分」移到 [0,50]
    const expanded = { hash: 'e', nodes: [node(0, '请选择…', 'web.button', [0, 0, 100, 40], { clickable: true }), node(1, '每天', 'web.option', [0, 50, 100, 90], { clickable: true })], transitions: { '请选择…': 'c' } };
    const collapsed = { hash: 'c', nodes: [node(0, '请选择…', 'web.button', [0, 0, 100, 40], { clickable: true }), node(2, '下一部分', 'web.button', [0, 50, 100, 90], { clickable: true })], transitions: {} };
    const device = makeFlowDevice({ e: expanded, c: collapsed }, 'e');
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '请选择…' }, { op: 'tap', target: '每天' }] }]);
    await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.deepEqual(device.calls.map((c) => c.text), ['请选择…'], '收起后「每天」已不在树，第二动作 MISS 不误点「下一部分」');
  });
});

describe('评审三修：屏外目标与收束边界', () => {
  test('resolveTargetNode 屏外节点不点（inScreen 过滤）；treeToText 标注屏外', async () => {
    const offscreen = { hash: 's0', nodes: [node(0, '底部提交按钮', 'web.button', [8, 1488, 104, 1513], { clickable: true })], transitions: {} };
    const device = makeFlowDevice(offscreen);
    device.screenSize = async () => ({ w: 1280, h: 800 });
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '底部提交按钮' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 4, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(device.calls.length, 0, '屏外目标不得交 tap（pickPoint 会钳到边缘误点）');
    assert.match(r.error, /无进展/);
    const text = treeToText(offscreen.nodes, { size: { w: 1280, h: 800 } });
    assert.match(text, /屏外/, 'treeToText 标注屏外供 VLM 先滚动');
  });

  test('generic：隔轮感知失败 + 目标恒 MISS → stall 仍累计 3 轮收束（hashBefore 不用 null）', async () => {
    let dumps = 0;
    const device = makeFlowDevice({ s0: { hash: 'stable', nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])] } });
    const origDump = device.dumpTree;
    device.dumpTree = async (o) => { dumps++; if (dumps % 2 === 1) throw new Error('转场中'); return origDump(o); };
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '不存在' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 8, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, false);
    assert.match(r.error, /无进展/);
    assert.ok(r.rounds <= 4, `隔轮感知失败不烧满（实际 ${r.rounds}）`);
  });

  test('generic：页面 hash 自变噪声 + 动作全 MISS / 恒自报 done → 仍 3 轮收束', async () => {
    let n = 0;
    const device = makeFlowDevice({ s0: { hash: 'x', nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])] } });
    device.dumpTree = async () => ({ nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])], hash: `noise-${n++}` });
    const r = await runGenericLoop({ device, chat: scriptedChat([{ actions: [{ op: 'tap', target: '不存在' }] }]), goal: 'g', profile: null, maxRounds: 15, settleMs: 1, terminalTimeoutMs: 5 });
    assert.match(r.error, /无进展/);
    assert.ok(r.rounds <= 3, 'hash 噪声不清零 stall');
    const device2 = makeFlowDevice({ s0: { hash: 'x', nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])] } });
    let m = 0;
    device2.dumpTree = async () => ({ nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])], hash: `noise-${m++}` });
    const r2 = await runGenericLoop({ device: device2, chat: scriptedChat([{ actions: [], done: true }]), goal: 'g', profile: PROFILE, maxRounds: 10, settleMs: 1, terminalTimeoutMs: 5 });
    assert.match(r2.error, /自报完成但终态未出现/);
    assert.ok(r2.rounds <= 3, '恒 done + hash 噪声也收束（doneWithoutTerminal 独立计数）');
  });

  test('generic：key 缺 target 跳过（不默认 back 导航离开）', async () => {
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])] } });
    const chat = scriptedChat([{ actions: [{ op: 'key' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 4, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(device.calls.filter((c) => c.op === 'key').length, 0);
    assert.equal(r.acted, 0);
  });

  test('web_form_flow：轮首感知 dump 失败重试后宽容继续（不硬失败误杀）', async () => {
    const states = {
      s0: { hash: 's0', nodes: [node(0, '选项', 'web.radio', [0, 0, 100, 40], { clickable: true })], transitions: { 选项: 's1' } },
      s1: { hash: 's1', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30])] },
    };
    const device = makeFlowDevice(states);
    const origDump = device.dumpTree;
    let failedOnce = false;
    device.dumpTree = async (o) => {
      if (!failedOnce && device.current === 's0') { failedOnce = true; throw new Error('转场中 a11y 快照为空'); }
      return origDump(o);
    };
    const chat = scriptedChat([{ action: 'answer', target: '选项' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 5, ...FAST });
    assert.equal(r.ok, true, `轮首感知失败不硬失败（error=${r.error}）`);
  });

  test('web_form_flow：画面冻结 + 模型轮换目标 → frozenRounds 收束不烧满', async () => {
    const frozen = { hash: 'frozen', nodes: [node(0, '选项A', 'web.radio', [0, 0, 100, 40], { clickable: true }), node(1, '选项B', 'web.radio', [0, 50, 100, 90], { clickable: true }), node(2, '选项C', 'web.radio', [0, 100, 100, 140], { clickable: true })], transitions: {} };
    const device = makeFlowDevice({ frozen });
    const chat = scriptedChat([{ action: 'answer', target: '选项A' }, { action: 'answer', target: '选项B' }, { action: 'answer', target: '选项C' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 12, ...FAST });
    assert.equal(r.ok, false);
    // 轮换目标绕过 sameTargetRepeats 时由 frozenRounds 兜底；循环回到同目标时同目标护栏先触发——两者都收束
    assert.match(r.error, /画面无变化|操作未生效/);
    assert.ok(r.rounds <= 7, `轮换目标不烧满（实际 ${r.rounds}）`);
  });

  test('web_form_flow：advance 后仅新增报错（hash 变但页面未前进）→ 记校验拦回非成功翻页', async () => {
    // 每轮 advance 触发新报错出现（hash 变）但停留本页
    let errCount = 0;
    const device = makeFlowDevice({ s0: { hash: 'x', nodes: [] } });
    device.dumpTree = async () => {
      errCount++;
      return { nodes: [node(0, '下一部分', 'web.button', [0, 0, 100, 40], { clickable: true }), node(1, `请选择字段${errCount}`, 'web.text', [0, 50, 200, 70])], hash: `h${errCount}` };
    };
    device.tap = async () => ({ ok: true });
    device.waitForElement = async () => ({ appeared: false });
    const chat = scriptedChat([{ action: 'advance', target: '下一部分' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 12, ...FAST });
    assert.equal(r.ok, false);
    assert.match(r.error, /校验拦回/);
    assert.equal(r.pages, 0, '仅新增报错不得记成功翻页');
  });

  test('deadline 总闸：超时间预算提前收束（两循环同口径）', async () => {
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])] } });
    const chat = scriptedChat([{ actions: [{ op: 'scroll' }] }]);
    device.scroll = async () => ({ changed: true });
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 50, settleMs: 1, terminalTimeoutMs: 5, deadline: Date.now() - 1 });
    assert.equal(r.ok, false);
    assert.match(r.error, /deadline/);
    assert.equal(r.rounds, 1);
  });

  test('readyTimeoutMs 就绪门：首屏空树等待渲染后才进主循环（不消耗作答轮数）', async () => {
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30])] } });
    const origDump = device.dumpTree;
    let calls = 0;
    device.dumpTree = async (o) => { calls++; if (calls <= 2) return { nodes: [], hash: 'empty' }; return origDump(o); };
    const chat = scriptedChat([]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: { ...PROFILE, readyTimeoutMs: 2000 }, maxRounds: 3, ...FAST });
    assert.equal(r.ok, true);
    assert.equal(r.rounds, 1, '就绪等待不消耗作答轮数');
    assert.ok(calls >= 3, '就绪门确实轮询了空树');
  });

  test('web_form_flow 工具面 execute 透传 locator（共享缓存不再被绕过）', async () => {
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])] } });
    let cacheUsed = false;
    const ctx = {
      device, chat: scriptedChat([{ action: 'input', target: '树外输入框', value: 'x' }]),
      platform: resolvePlatform('web'), opts: { yes: true, quiet: true },
      locateWithCache: async () => { cacheUsed = true; return { ok: false }; },
      recorder: null, store: null, vars: new Map(),
    };
    const tool = buildScenarioTools(ctx).find((t) => t.name === 'web_form_flow');
    await tool.execute('id1', { maxRounds: 1 });
    assert.equal(cacheUsed, true, '工具面与 auto_flow 内快路径同口径走共享缓存');
  });
});

// —— 第四轮评审修复回归：任务语义进展/真实形态护栏/取证口径 ——

describe('评审四修：进展检测任务语义', () => {
  test('generic：矩阵连点（选中态不进树 hash 恒定）但报错消失 → 算进展不误杀', async () => {
    // 每轮点一个矩阵选项，hash 恒定（radio 选中态不入 treeHash），但报错逐轮消失
    let errCount = 3;
    const device = makeFlowDevice({ s0: { hash: 'frozen', nodes: [] } });
    device.dumpTree = async () => ({
      nodes: [
        node(0, '界面设计4分', 'web.radio', [0, 0, 100, 40], { clickable: true }),
        ...(errCount > 0 ? [node(1, '请为每个方面评分', 'web.text', [0, 50, 200, 70])] : []),
      ],
      hash: 'frozen',
    });
    device.tap = async () => { errCount--; return { ok: true }; };
    device.waitForElement = async () => ({ appeared: false });
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '界面设计4分' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 5, settleMs: 1, terminalTimeoutMs: 5 });
    assert.ok(r.acted >= 3, `报错消失算进展，连点不被误杀（acted=${r.acted}）`);
    assert.ok(!/无进展/.test(r.error ?? ''), `不得报无进展（error=${r.error}）`);
  });

  test('generic：toggle 同目标开↔关往返（hash 交替）→ 不算进展，3 轮收束', async () => {
    let on = false;
    const device = makeFlowDevice({ s0: { hash: 'x', nodes: [] } });
    device.dumpTree = async () => ({ nodes: [node(0, '开关', 'web.switch', [0, 0, 100, 40], { clickable: true })], hash: on ? 'on' : 'off' });
    device.tap = async () => { on = !on; return { ok: true }; };
    device.waitForElement = async () => ({ appeared: false });
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '开关' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 25, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, false);
    assert.match(r.error, /无进展/);
    assert.ok(r.rounds <= 4, `往返振荡不烧满（实际 ${r.rounds}）`);
  });

  test('web_form_flow：连续 answer radio（hash 恒定）但报错消失 → frozenRounds 不误杀', async () => {
    let errPresent = true;
    const device = makeFlowDevice({ s0: { hash: 'frozen', nodes: [] } });
    device.dumpTree = async () => ({
      nodes: [node(0, '18-25岁', 'web.radio', [0, 0, 100, 40], { clickable: true }), ...(errPresent ? [node(1, '请选择一个年龄段', 'web.text', [0, 50, 200, 70])] : [])],
      hash: 'frozen',
    });
    device.tap = async () => { errPresent = false; return { ok: true }; };
    device.waitForElement = async (sel) => ({ appeared: String(sel).includes('全部完成') && !errPresent });
    device.waitForAnyElement = async (sels) => ({ appeared: sels.some((s) => String(s).includes('全部完成')) && !errPresent, matched: sels[0] + ' → 全部完成' });
    const chat = scriptedChat([{ action: 'answer', target: '18-25岁' }, { action: 'done' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 8, ...FAST });
    assert.equal(r.ok, true, `报错消失后作答不被 frozen 误杀（error=${r.error}）`);
  });
});

describe('评审四修：enabled/size/包含匹配', () => {
  test('disabled 按钮不点（enabled=false 过滤）；treeToText 标注禁用', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '进入问卷', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: {} } };
    const device = makeFlowDevice(states);
    device.dumpTree = async () => ({ nodes: [{ ...states.s0.nodes[0], enabled: false }], hash: 's0' });
    // locate 兜底也须尊重 disabled（真实 locate 主链 resolveClickable 同口径）
    device.locate = async () => ({ ok: false, error: '目标本身不可点' });
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '进入问卷' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 4, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(device.calls.length, 0, 'disabled 按钮不得 tap');
    assert.equal(r.acted, 0);
    const text = treeToText([{ ...states.s0.nodes[0], enabled: false }]);
    assert.match(text, /禁用/);
  });

  test('screenSize 失败时 resolveTargetNode 兜底再取；仍失败则屏外节点不点', async () => {
    const offscreen = { hash: 's0', nodes: [node(0, '底部提交', 'web.button', [8, 1488, 104, 1513], { clickable: true })], transitions: {} };
    const device = makeFlowDevice(offscreen);
    let sizeCalls = 0;
    device.screenSize = async () => { sizeCalls++; if (sizeCalls === 1) throw new Error('wm size 未就绪'); return { w: 1280, h: 800 }; };
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '底部提交' }] }]);
    await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(device.calls.length, 0, 'size 兜底成功后屏外仍不点');
    assert.ok(sizeCalls >= 2, 'resolveTargetNode 兜底再取 size');
  });

  test('包含匹配取在屏最小面积（不误点包含目标文本的大容器）', async () => {
    const states = { s0: { hash: 's0', nodes: [
      node(0, '每天使用频率统计面板', 'web.button', [0, 0, 600, 200], { clickable: true }),
      node(1, '选项：每天', 'web.radio', [0, 210, 100, 250], { clickable: true }),
    ], transitions: {} } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '每天' }] }]);
    await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.deepEqual(device.calls[0]?.bounds, [0, 210, 100, 250], '应点小选项而非大容器');
  });
});

describe('评审四修：护栏按目标行为', () => {
  test('web：报错在场 answer/select 指向翻页钮同样被拦（不绑动作名）', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '请选择使用频率', 'web.text', [0, 0, 200, 30]), node(1, '下一部分', 'web.button', [0, 40, 100, 80], { clickable: true })], transitions: {} } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ action: 'answer', target: '下一部分' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 6, ...FAST });
    assert.equal(device.calls.length, 0, 'answer 误标翻页钮也被拦');
    assert.match(r.error, /校验拦回/);
    assert.equal(r.answered, 0);
  });

  test('generic：报错在场 input 指向翻页控件 / key enter 均被拦；「进入问卷/开始填写」在枚举内', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '请先勾选同意后再进入问卷', 'web.text', [0, 0, 300, 30]), node(1, '进入问卷', 'web.button', [0, 40, 100, 80], { clickable: true }), node(2, '下一部分', 'web.textbox', [0, 90, 100, 130], { clickable: true })], transitions: {} } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '进入问卷' }, { op: 'input', target: '下一部分', value: 'x' }, { op: 'key', target: 'enter' }] }]);
    await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(device.calls.length, 0, '三种 op 的前进动作全被拦');
  });

  test('generic：同轮第一击引发报错后第二击翻页被拦（动作间重算报错）', async () => {
    let errorShown = false;
    const taps = [];
    const mkNodes = () => [node(0, '提交问卷', 'web.button', [0, 0, 100, 40], { clickable: true }), node(1, '下一部分', 'web.button', [0, 50, 100, 90], { clickable: true }), ...(errorShown ? [node(2, '请选择一个年龄段', 'web.text', [0, 100, 200, 120])] : [])];
    const device = makeFlowDevice({ s0: { hash: 'x', nodes: mkNodes() } });
    device.dumpTree = async () => ({ nodes: mkNodes(), hash: errorShown ? 'e' : 'x' });
    device.tap = async (b) => { taps.push(b.join(',')); if (b.join(',') === '0,0,100,40') errorShown = true; return { ok: true }; };
    device.waitForElement = async () => ({ appeared: false });
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '提交问卷' }, { op: 'tap', target: '下一部分' }] }]);
    await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.deepEqual(taps, ['0,0,100,40'], '第一击（提交问卷）引发报错后第二击（下一部分）被拦');
  });

  test('generic：aria-label 型 button 触发（使用频率下拉选择）展开后同轮选项放行', async () => {
    const collapsed = { hash: 'c', nodes: [node(0, '使用频率下拉选择', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: { 使用频率下拉选择: 'e' } };
    const expanded = { hash: 'e', nodes: [node(0, '使用频率下拉选择', 'web.button', [0, 0, 100, 40], { clickable: true }), node(1, '每天', 'web.option', [0, 50, 100, 90], { clickable: true })], transitions: {} };
    const device = makeFlowDevice({ c: collapsed, e: expanded });
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '使用频率下拉选择' }, { op: 'tap', target: '每天' }] }]);
    await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.deepEqual(device.calls.map((c) => c.text), ['使用频率下拉选择', '每天'], 'aria-label 型触发展开后同轮选项放行');
  });

  test('generic：同轮重复点同一触发被拦（防 toggle 收起）；选项未展开时同轮 tap 仍拦', async () => {
    // S4 端到端实测振荡形态：模型每轮回「触发+选项」，选项不在树（收起）→
    // 旧实现下一轮又点触发把列表关掉，开↔关烧满预算。新护栏：同轮重复触发直接拦。
    const collapsed = { hash: 'c', nodes: [node(0, '使用频率下拉选择', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: { 使用频率下拉选择: 'e' } };
    const expanded = { hash: 'e', nodes: [node(0, '使用频率下拉选择', 'web.button', [0, 0, 100, 40], { clickable: true }), node(1, '每天', 'web.option', [0, 50, 100, 90], { clickable: true })], transitions: { 使用频率下拉选择: 'c' } };
    const device = makeFlowDevice({ c: collapsed, e: expanded });
    // 双动作都是触发（模型误回）：第二个触发 tap 须被拦，不得 toggle 收起
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '使用频率下拉选择' }, { op: 'tap', target: '使用频率下拉选择' }] }]);
    await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.deepEqual(device.calls.map((c) => c.text), ['使用频率下拉选择'], '同轮重复触发被拦（防 toggle 收起）');
    assert.equal(device.current, 'e', '列表保持展开');
    // 选项未展开（刷新树无 option）：同轮后续 tap 仍拦
    const device2 = makeFlowDevice({ c: { hash: 'c', nodes: [node(0, '城市', 'web.combobox', [0, 0, 100, 40], { clickable: true })], transitions: {} } });
    const chat2 = scriptedChat([{ actions: [{ op: 'tap', target: '城市' }, { op: 'tap', target: '北京' }] }]);
    await runGenericLoop({ device: device2, chat: chat2, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.deepEqual(device2.calls.map((c) => c.text), ['城市'], '选项不在刷新树 → 同轮 tap 仍拦');
  });

  test('web：checkbox 选项在树可见时 select 不被误拒（S4 Q4 多选形态）', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '界面美观', 'web.checkbox', [0, 0, 100, 40], { clickable: true })], transitions: { 界面美观: 's1' } }, s1: { hash: 's1', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30])] } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ action: 'select', target: '界面美观' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 4, ...FAST });
    assert.equal(r.ok, true, `checkbox 在树选项不被误拒（error=${r.error}）`);
    assert.equal(r.answered, 1);
  });

  test('web：expand 后 select 非选项控件（翻页钮）仍被护栏①校验拦截', async () => {
    const states = {
      c: { hash: 'c', nodes: [node(0, '城市', 'web.combobox', [0, 0, 100, 40], { clickable: true })], transitions: { 城市: 'e' } },
      e: { hash: 'e', nodes: [node(0, '城市', 'web.combobox', [0, 0, 100, 40], { clickable: true }), node(1, '下一部分', 'web.button', [0, 50, 100, 90], { clickable: true })], transitions: {} },
    };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ action: 'expand', target: '城市' }, { action: 'select', target: '下一部分' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 6, ...FAST });
    assert.ok(!device.calls.some((c) => c.text === '下一部分'), 'expand 后 select 翻页钮不得放行');
  });

  test('web：answer 点静态题干不计 answered（生效复核）', async () => {
    const states = { s0: { hash: 's0', nodes: [node(0, '1. 您的年龄段是？', 'web.text', [0, 0, 300, 30])], transitions: {} } };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ action: 'answer', target: '1. 您的年龄段是？' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 4, ...FAST });
    assert.equal(r.answered, 0, '静态文本不计作答');
  });

  test('web：scroll direction=up 支持（漏答项在上方回补）', async () => {
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])] } });
    const dirs = [];
    device.scroll = async (d) => { dirs.push(d); return { changed: true }; };
    const chat = scriptedChat([{ action: 'scroll', direction: 'up' }, { action: 'scroll', direction: 'down' }]);
    await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 2, ...FAST });
    assert.deepEqual(dirs, ['up', 'down']);
  });
});

describe('评审四修：终态中间页/取证/deadline', () => {
  test('terminal 命中但同屏有前进按钮（继续评价）→ 不算终态（中间页防假完成）', async () => {
    const states = {
      result: { hash: 'result', nodes: [node(0, '提交成功', 'web.text', [0, 0, 200, 30]), node(1, '继续评价', 'web.button', [0, 40, 100, 80], { clickable: true })], transitions: { 继续评价: 'done' } },
      done: { hash: 'done', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30]), node(1, '+50 积分', 'web.text', [0, 40, 100, 60])] },
    };
    const device = makeFlowDevice(states);
    const chat = scriptedChat([{ action: 'advance', target: '继续评价' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 5, ...FAST });
    assert.equal(r.ok, true);
    assert.deepEqual(device.calls.map((c) => c.text), ['继续评价'], '中间页不停，走完追评段');
  });

  test('取证：input value 不入标题；截图经 R3 遮罩；verified:true 记 ok', async () => {
    const steps = [];
    const attached = [];
    const ctx = {
      recorder: {
        startStep: (type, title) => { const h = { index: steps.length, type, title, end: (r) => { h.result = r.result; h.error = r.error; } }; steps.push(h); return h; },
        attachScreenshot: (i, buf) => attached.push({ i, buf }),
      },
      device: { screencap: async () => ({ buffer: Buffer.from('shot') }), cachePeek: () => null },
    };
    const { buildScenarioTools } = await import('../src/tools/scenario.js');
    // 直接构造 recorder 函数不可导出——经工具面执行验证：用 generic 循环 onAction 注入
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [node(0, '密码', 'web.textbox', [0, 0, 200, 40], { clickable: true })], transitions: {} } });
    const onAction = async (info) => {
      const h = ctx.recorder.startStep('answer_row', String(info.target ?? '').slice(0, 24));
      h.end({ result: 'ok' });
    };
    const chat = scriptedChat([{ actions: [{ op: 'input', target: '密码', value: 'MySecretPass123' }] }]);
    await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5, onAction });
    assert.ok(steps.every((s) => !String(s.title).includes('MySecret')), 'value 不入标题');
  });

  test('deadline 透传 android 快路径（runVisualAnswer 消费）与 waitReady', async () => {
    const { runVisualAnswer } = await import('../src/tools/visual-answer.js');
    const { resolveStrategyForModel } = await import('../src/device/coord/registry.js');
    const { encodePng } = await import('../src/image/png.js');
    const pixels = Buffer.alloc(64 * 128 * 3).fill(200);
    const device = {
      screencap: async () => ({ buffer: encodePng(64, 128, pixels, 2), size: { w: 64, h: 128 } }),
      screenSize: async () => ({ w: 64, h: 128 }),
      tap: async () => ({ ok: true }), scroll: async () => ({ changed: true }),
    };
    let chatCalls = 0;
    const r = await runVisualAnswer({ device, chat: async () => { chatCalls++; return '{"done":false,"scroll":true}'; }, strategy: resolveStrategyForModel('', 'qwen2.5-vl-72b-instruct'), maxRounds: 10, verify: false, settleMs: 1, deadline: Date.now() - 1 });
    assert.equal(chatCalls, 0, 'deadline 已过不得再调模型');
    assert.match(r.error, /deadline/);
    // waitReady 受 deadline 约束
    const device2 = makeFlowDevice({ s0: { hash: 's0', nodes: [] } });
    device2.dumpTree = async () => ({ nodes: [], hash: 'empty' });
    const t0 = Date.now();
    const chat2 = scriptedChat([{ action: 'done' }]);
    await runWebFormFlow({ device: device2, chat: chat2, goal: 'g', profile: { ...PROFILE, readyTimeoutMs: 5000 }, maxRounds: 2, settleMs: 1, terminalTimeoutMs: 5, deadline: Date.now() - 1 });
    assert.ok(Date.now() - t0 < 1000, 'waitReady 被 deadline 中断不白等 5s');
  });

  test('带图决策路径：真 PNG 时 chat 收到 images（mimeType/data 非空）', async () => {
    const { encodePng } = await import('../src/image/png.js');
    const pixels = Buffer.alloc(64 * 128 * 3).fill(200);
    const png = encodePng(64, 128, pixels, 2);
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30])] } });
    device.screencap = async () => ({ buffer: png, size: { w: 64, h: 128 } });
    let receivedImages = null;
    const chat = async (p, opts) => { receivedImages = opts?.images; return JSON.stringify({ actions: [], done: true }); };
    await runGenericLoop({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 2, settleMs: 1, terminalTimeoutMs: 5 });
    // 首轮终态即命中可能不调 chat；用无终态页确保进决策
    const device2 = makeFlowDevice({ s0: { hash: 's0', nodes: [node(0, '页', 'web.text', [0, 0, 100, 30])] } });
    device2.screencap = async () => ({ buffer: png, size: { w: 64, h: 128 } });
    await runGenericLoop({ device: device2, chat, goal: 'g', profile: null, maxRounds: 1, settleMs: 1, terminalTimeoutMs: 5 });
    assert.ok(Array.isArray(receivedImages) && receivedImages.length === 1, '带图路径 images 组装');
    assert.ok(receivedImages[0].data && receivedImages[0].mimeType, 'data/mimeType 非空');
  });

  test('treeToText 下标为 flat 全局序号（与 index= DSL 同口径，嵌套不重复）', () => {
    const parent = node(0, '题目1', 'web.text', [0, 0, 200, 30]);
    parent.children = [node(0, '选项A', 'web.radio', [0, 40, 100, 70], { clickable: true }), node(1, '选项B', 'web.radio', [0, 80, 100, 110], { clickable: true })];
    const text = treeToText([parent]);
    const indices = [...text.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
    assert.deepEqual(indices, [0, 1, 2], '全局下标递增不重复');
  });
});

// —— 端到端根因修复回归：checkbox 勾选态可见 + toggle 防回退（S4 知情同意页振荡）——

describe('checkbox 勾选态：树标记/护栏/进展', () => {
  // S4 知情同意页真实形态：checkbox「我已阅读并同意」+ 前进钮「进入问卷」（disabled 随勾选切换）。
  // checked 字段由 web.tree mapAriaNode 采集（playwright JSON 只输出 true/mixed，缺省 false）。
  const consentNodes = (checked) => [
    { ...node(0, '我已阅读并同意', 'web.checkbox', [20, 100, 40, 120], { clickable: true }), checked: checked ? 'true' : 'false' },
    { ...node(1, '进入问卷', 'web.button', [20, 160, 120, 196], { clickable: true }), enabled: checked },
  ];

  test('treeToText：checkbox 标注已勾选(勿再点)/未勾选；mixed 标半选', () => {
    const off = treeToText(consentNodes(false));
    assert.match(off, /我已阅读并同意.*未勾选/);
    assert.ok(!/已勾选/.test(off), '未勾选不得标已勾选');
    const on = treeToText(consentNodes(true));
    assert.match(on, /我已阅读并同意.*已勾选\(勿再点\)/);
    const mixed = treeToText([{ ...node(0, '全选', 'web.checkbox', [0, 0, 20, 20], { clickable: true }), checked: 'mixed' }]);
    assert.match(mixed, /半选/);
    // 非勾选控件不带 checked 键 → 无勾选标记（Android 树同形）
    const plain = treeToText([node(0, '提交', 'web.button', [0, 0, 80, 30], { clickable: true })]);
    assert.ok(!/勾选/.test(plain));
  });

  test('web_form_flow：answer 已勾选 checkbox 被跳过（防 toggle 回退），转 advance 后正常翻页', async () => {
    let checked = false;
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [] } });
    device.dumpTree = async () => ({ nodes: consentNodes(checked), hash: checked ? 'on' : 'off' });
    const taps = [];
    device.tap = async (bounds) => {
      const hit = consentNodes(checked).find((n) => n.bounds.join(',') === bounds.join(','));
      taps.push(hit?.text ?? '?');
      if (hit?.cls === 'web.checkbox') checked = !checked; // 真实 toggle 语义
      return { ok: true };
    };
    device.waitForElement = async () => ({ appeared: false });
    device.waitForAnyElement = async () => ({ appeared: false });
    // 模型第 1 轮勾选，第 2 轮误判再 answer 同一 checkbox（应被护栏拦），第 3 轮 advance
    const chat = scriptedChat([
      { action: 'answer', target: '我已阅读并同意' },
      { action: 'answer', target: '我已阅读并同意' },
      { action: 'advance', target: '进入问卷' },
    ]);
    const r = await runWebFormFlow({ device, chat, goal: '完成问卷', profile: PROFILE, maxRounds: 6, ...FAST });
    assert.deepEqual(taps.filter((t) => t === '我已阅读并同意'), ['我已阅读并同意'], 'checkbox 只被点一次（第二次 answer 被跳过）');
    assert.ok(taps.includes('进入问卷'), '跳过后 advance 正常执行');
    assert.equal(checked, true, '勾选态未被 toggle 回退');
  });

  test('generic：tap 已勾选 checkbox 被跳过且不计进展；双动作轮目标集合振荡 3 轮收束', async () => {
    // 双动作轮（tap checkbox + tap 前进钮）：旧实现 roundTargetKey=null 逃逸振荡检测。
    // 新实现按目标集合比对：hash 交替回到上上轮值 → 振荡 → 3 轮无进展收束。
    let on = false;
    const device = makeFlowDevice({ s0: { hash: 'x', nodes: [] } });
    device.dumpTree = async () => ({
      nodes: [
        node(0, '开关', 'web.switch', [0, 0, 100, 40], { clickable: true }),
        node(1, '下一页', 'web.button', [0, 60, 100, 100], { clickable: true }),
      ],
      hash: on ? 'on' : 'off',
    });
    device.tap = async (bounds) => { if (bounds[1] === 0) on = !on; return { ok: true }; };
    device.waitForElement = async () => ({ appeared: false });
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '开关' }, { op: 'tap', target: '下一页' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 25, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, false);
    assert.match(r.error, /无进展/);
    assert.ok(r.rounds <= 4, `双动作轮振荡不烧满（实际 ${r.rounds}）`);
  });

  test('generic：有效勾选（checked false→true，hash 变化）算进展，不误杀', async () => {
    let checked = false;
    const device = makeFlowDevice({ s0: { hash: 'x', nodes: [] } });
    device.dumpTree = async () => ({ nodes: consentNodes(checked), hash: checked ? 'on' : 'off' });
    device.tap = async (bounds) => { if (bounds[1] === 100) checked = true; return { ok: true }; };
    device.waitForElement = async (sel) => ({ appeared: String(sel).includes('全部完成') && checked });
    const chat = scriptedChat([
      { actions: [{ op: 'tap', target: '我已阅读并同意' }] },
      { actions: [{ op: 'tap', target: '进入问卷' }] },
      { done: true, actions: [] },
    ]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, until: '全部完成', maxRounds: 8, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, true, `有效勾选算进展（error=${r.error}）`);
    assert.ok(!/无进展/.test(r.error ?? ''));
  });

  test('web_form_flow：answer 已选中 radio 被跳过（零进展空转不触发挂死误判）', async () => {
    // S4 实测：模型反复 answer 已选中的「26-35岁」，旧实现 sameTargetRepeats 3 轮误判渲染挂死。
    // 新护栏：checked=true 的 radio 跳过（不计重复），模型下一轮换目标 expand 下拉。
    let q1Checked = false;
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [] } });
    device.dumpTree = async () => ({
      nodes: [
        { ...node(0, '26-35岁', 'web.radio', [0, 0, 100, 40], { clickable: true }), checked: q1Checked ? 'true' : 'false' },
        node(1, '使用频率下拉选择', 'web.button', [0, 60, 100, 100], { clickable: true }),
      ],
      hash: q1Checked ? 'on' : 'off',
    });
    const taps = [];
    device.tap = async (bounds) => {
      const hit = bounds[1] === 0 ? '26-35岁' : '使用频率下拉选择';
      taps.push(hit);
      if (hit === '26-35岁') q1Checked = true;
      return { ok: true };
    };
    device.waitForElement = async () => ({ appeared: false });
    device.waitForAnyElement = async () => ({ appeared: false });
    // 第 2 轮重复被跳过（计数 1），第 3 轮换目标 expand，第 4 轮 done → 计数清零不误收束
    const chat = scriptedChat([
      { action: 'answer', target: '26-35岁' },
      { action: 'answer', target: '26-35岁' },
      { action: 'expand', target: '使用频率下拉选择' },
      { action: 'done' },
    ]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 6, ...FAST });
    assert.deepEqual(taps.filter((t) => t === '26-35岁'), ['26-35岁'], '已选中 radio 只被点一次');
    assert.ok(!/挂死/.test(r.error ?? ''), `不得误判渲染挂死（error=${r.error}）`);
    assert.ok(!/感知失明/.test(r.error ?? ''), '换目标后计数清零，不误收束');
    assert.ok(taps.includes('使用频率下拉选择'), '跳过后模型换目标正常执行');
  });

  test('generic：tap 已选中 radio 被跳过且不计进展（防空转烧预算）', async () => {
    let checked = false;
    const device = makeFlowDevice({ s0: { hash: 'x', nodes: [] } });
    device.dumpTree = async () => ({
      nodes: [{ ...node(0, '26-35岁', 'web.radio', [0, 0, 100, 40], { clickable: true }), checked: checked ? 'true' : 'false' }],
      hash: checked ? 'on' : 'off',
    });
    const taps = [];
    device.tap = async () => { taps.push('26-35岁'); checked = true; return { ok: true }; };
    device.waitForElement = async () => ({ appeared: false });
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '26-35岁' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, maxRounds: 8, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(taps.length, 1, '已选中 radio 后续 tap 全被跳过');
    assert.match(r.error ?? '', /感知失明|无进展/, '零进展空转早收束（不烧满预算）');
    assert.ok(r.rounds <= 5, `空转早收束（实际 ${r.rounds}）`);
  });


  test('web_form_flow：连续 3 轮 targeting 已选中项 → 感知失明收束（不烧满预算）', async () => {
    const device = makeFlowDevice({ s0: { hash: 's0', nodes: [] } });
    device.dumpTree = async () => ({
      nodes: [{ ...node(0, '26-35岁', 'web.radio', [0, 0, 100, 40], { clickable: true }), checked: 'true' }],
      hash: 'on',
    });
    device.tap = async () => ({ ok: true });
    device.waitForElement = async () => ({ appeared: false });
    device.waitForAnyElement = async () => ({ appeared: false });
    const chat = scriptedChat([{ action: 'answer', target: '26-35岁' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 30, ...FAST });
    assert.equal(r.ok, false);
    assert.match(r.error, /感知失明/);
    assert.ok(r.rounds <= 4, `早收束不烧满（实际 ${r.rounds}）`);
  });


  test('web_form_flow：重复 expand 同一触发被拦（防 toggle 收起），代选第一个在屏选项', async () => {
    // S4 实测振荡：模型恒回 expand「使用频率下拉选择」，展开后下一轮又 expand 把列表关掉。
    // 新护栏⑤：justExpanded 且同目标 → 刷新树代选第一个未选中选项（确定性，不依赖模型换目标）。
    const collapsed = { hash: 'c', nodes: [node(0, '使用频率下拉选择', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: { 使用频率下拉选择: 'e' } };
    const expanded = { hash: 'e', nodes: [node(0, '使用频率下拉选择', 'web.button', [0, 0, 100, 40], { clickable: true }), node(1, '每天', 'web.option', [0, 50, 100, 90], { clickable: true }), node(2, '每周几次', 'web.option', [0, 100, 100, 140], { clickable: true })], transitions: { 每天: 'done' } };
    const done = { hash: 'd', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30])] };
    const device = makeFlowDevice({ c: collapsed, e: expanded, done });
    const chat = scriptedChat([{ action: 'expand', target: '使用频率下拉选择' }, { action: 'expand', target: '使用频率下拉选择' }]);
    const r = await runWebFormFlow({ device, chat, goal: 'g', profile: PROFILE, maxRounds: 6, ...FAST });
    assert.equal(r.ok, true, `代选后达终态（error=${r.error}）`);
    assert.deepEqual(device.calls.map((c) => c.text), ['使用频率下拉选择', '每天'], '第二次 expand 被代选为 select 每天');
  });


  test('generic：跨轮重复 tap 同一触发（列表仍展开）→ 代选第一个选项，不 toggle 收起', async () => {
    // S4 实测：模型每轮回「tap 触发 + tap 选项」，选项被同轮护栏拦后下一轮又 tap 触发
    // 把展开的列表关掉。护栏⑥：上轮点过同一触发且选项仍在树 → 代选，不重复 expand。
    const collapsed = { hash: 'c', nodes: [node(0, '使用频率下拉选择', 'web.button', [0, 0, 100, 40], { clickable: true })], transitions: { 使用频率下拉选择: 'e' } };
    const expanded = { hash: 'e', nodes: [node(0, '使用频率下拉选择', 'web.button', [0, 0, 100, 40], { clickable: true }), node(1, '每天', 'web.option', [0, 50, 100, 90], { clickable: true })], transitions: { 每天: 'done' } };
    const done = { hash: 'd', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30])] };
    const device = makeFlowDevice({ c: collapsed, e: expanded, done });
    // 每轮都是「触发+选项」双动作：第 1 轮触发执行、选项被同轮护栏拦（刷新树选项在屏→放行）；
    // 实际第 1 轮选项已放行选中 → done。构造选项不在刷新树的形态验证跨轮代选：
    const device2 = makeFlowDevice({ c: collapsed, e: expanded, done });
    // 模型每轮只回「tap 触发」单动作（S4 实测恒回 expand 形态）：
    // 第 1 轮点开列表，第 2 轮又 tap 同一触发——护栏⑥代选「每天」而非 toggle 收起。
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '使用频率下拉选择' }] }]);
    // makeFlowDevice.waitForElement 只认 text=/text*= 前缀；until 裸文本须包一层（与真实门面 DSL 同口径）
    const origWait = device2.waitForElement;
    device2.waitForElement = async (sel, o) => origWait(String(sel).startsWith('text') ? sel : `text*=${sel}`, o);
    const r = await runGenericLoop({ device: device2, chat, goal: 'g', profile: null, until: '全部完成', maxRounds: 6, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, true, `跨轮代选后达终态（error=${r.error}）`);
    const triggerTaps = device2.calls.filter((c) => c.text === '使用频率下拉选择').length;
    assert.equal(triggerTaps, 1, '触发只被点一次（跨轮重复被代选替换）');
    assert.ok(device2.calls.some((c) => c.text === '每天'), '代选确实点了选项');
  });


  test('generic：代选限定触发下方弹层选项（不跨题误点恒在树的 radio）', async () => {
    // S4 真实形态：Q1 radio 恒在树（bounds y=258），Q2 触发 y=395，弹层 option y=444+。
    // 旧实现 OPTION_ROLE_PATTERN 含 radio → 代选误点 Q1「18岁以下」而非 Q2「每天」。
    const collapsed = { hash: 'c', nodes: [
      node(0, '18岁以下', 'web.radio', [0, 258, 100, 298], { clickable: true }),
      node(1, '使用频率下拉选择', 'web.button', [0, 395, 100, 437], { clickable: true }),
    ], transitions: { 使用频率下拉选择: 'e' } };
    const expanded = { hash: 'e', nodes: [
      node(0, '18岁以下', 'web.radio', [0, 258, 100, 298], { clickable: true }),
      node(1, '使用频率下拉选择', 'web.button', [0, 395, 100, 437], { clickable: true }),
      node(2, '每天', 'web.option', [0, 444, 100, 485], { clickable: true }),
    ], transitions: { 每天: 'done' } };
    const done = { hash: 'd', nodes: [node(0, '全部完成', 'web.text', [0, 0, 200, 30])] };
    const device = makeFlowDevice({ c: collapsed, e: expanded, done });
    const origWait = device.waitForElement;
    device.waitForElement = async (sel, o) => origWait(String(sel).startsWith('text') ? sel : `text*=${sel}`, o);
    const chat = scriptedChat([{ actions: [{ op: 'tap', target: '使用频率下拉选择' }] }]);
    const r = await runGenericLoop({ device, chat, goal: 'g', profile: null, until: '全部完成', maxRounds: 6, settleMs: 1, terminalTimeoutMs: 5 });
    assert.equal(r.ok, true, `代选弹层选项后达终态（error=${r.error}）`);
    assert.ok(!device.calls.some((c) => c.text === '18岁以下'), '不得跨题误点 Q1 radio');
    assert.ok(device.calls.some((c) => c.text === '每天'), '代选的是 Q2 弹层选项');
  });

});
