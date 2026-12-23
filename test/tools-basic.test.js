// 基础工具测试：get_time（时区/偏移/格式化）、random（各形态/seed 复现）、uuid、calc（安全求值）
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildBasicTools, computeTime, computeRandom, evaluateExpression } from '../src/tools/basic.js';
import { buildTools } from '../src/tools/index.js';

const FIXED_NOW = Date.UTC(2026, 11, 22, 2, 1, 23, 456); // 2026-12-22 02:01:23.456 UTC（星期二）

function makeTools() {
  return new Map(buildBasicTools({}).map((tool) => [tool.name, tool]));
}

async function callTool(tool, params = {}) {
  const res = await tool.execute('test-call', params);
  const text = res.content.find((c) => c.type === 'text')?.text ?? '';
  return { body: JSON.parse(text), details: res.details };
}

describe('get_time', () => {
  test('UTC 基准：年月日时分秒/星期/周数/格式字段齐全', async () => {
    const r = computeTime({ timezone: 'UTC', now: FIXED_NOW });
    assert.equal(r.ok, true);
    assert.equal(r.timezone, 'UTC');
    assert.equal(r.utcOffset, '+00:00');
    assert.equal(r.timestamp, FIXED_NOW);
    assert.equal(r.date, '2026-12-22');
    assert.equal(r.time, '02:01:23');
    assert.equal(r.datetime, '2026-12-22 02:01:23');
    assert.equal(r.iso, '2026-12-22T02:01:23.456+00:00');
    assert.equal(r.utc, '2026-12-22T02:01:23.456Z');
    assert.equal(r.year, 2026);
    assert.equal(r.month, 12);
    assert.equal(r.day, 22);
    assert.equal(r.hour, 2);
    assert.equal(r.minute, 1);
    assert.equal(r.second, 23);
    assert.equal(r.weekday, 2);
    assert.equal(r.weekdayCn, '星期二');
    assert.equal(r.weekdayEn, 'Tuesday');
    assert.equal(r.dayOfYear, 356);
    assert.equal(r.weekOfYear, 52);
    assert.equal(r.isWeekend, false);
    assert.deepEqual(r.formats, {
      dateSlash: '2026/12/22',
      dateCompact: '20261222',
      dateCn: '2026年12月22日',
      monthDay: '12-22',
      monthDayCn: '12月22日',
      timeShort: '02:01',
    });
  });

  test('IANA 时区换算：Asia/Shanghai 与 America/New_York（跨日）', () => {
    const sh = computeTime({ timezone: 'Asia/Shanghai', now: FIXED_NOW });
    assert.equal(sh.utcOffset, '+08:00');
    assert.equal(sh.date, '2026-12-22');
    assert.equal(sh.time, '10:01:23');
    assert.equal(sh.iso, '2026-12-22T10:01:23.456+08:00');
    assert.equal(sh.timestamp, FIXED_NOW);

    const ny = computeTime({ timezone: 'America/New_York', now: FIXED_NOW });
    assert.equal(ny.utcOffset, '-05:00');
    assert.equal(ny.date, '2026-12-21');
    assert.equal(ny.time, '21:01:23');
    assert.equal(ny.weekday, 1);
    assert.equal(ny.weekdayCn, '星期一');
    assert.equal(ny.isWeekend, false);
  });

  test('固定偏移：UTC+8 / +05:30 / -05:00', () => {
    const plus8 = computeTime({ timezone: 'UTC+8', now: FIXED_NOW });
    assert.equal(plus8.timezone, 'UTC+08:00');
    assert.equal(plus8.utcOffset, '+08:00');
    assert.equal(plus8.time, '10:01:23');

    const plus530 = computeTime({ timezone: '+05:30', now: FIXED_NOW });
    assert.equal(plus530.utcOffset, '+05:30');
    assert.equal(plus530.time, '07:31:23');

    const minus5 = computeTime({ timezone: '-05:00', now: FIXED_NOW });
    assert.equal(minus5.utcOffset, '-05:00');
    assert.equal(minus5.date, '2026-12-21');
    assert.equal(minus5.time, '21:01:23');
  });

  test('相对偏移：-1d / +2h / -1y 与月末夹取', () => {
    const yesterday = computeTime({ timezone: 'Asia/Shanghai', offset: '-1d', now: FIXED_NOW });
    assert.equal(yesterday.date, '2026-12-21');
    assert.equal(yesterday.time, '10:01:23');
    assert.equal(yesterday.weekday, 1);

    const twoHoursLater = computeTime({ timezone: 'Asia/Shanghai', offset: '+2h', now: FIXED_NOW });
    assert.equal(twoHoursLater.time, '12:01:23');

    const lastYear = computeTime({ timezone: 'Asia/Shanghai', offset: '-1y', now: FIXED_NOW });
    assert.equal(lastYear.date, '2025-12-22');

    // 1月31日 +1M → 2月28日；闰年 → 2月29日；2月29日 +1y → 2月28日
    const jan31 = Date.UTC(2026, 0, 31, 12, 0, 0);
    assert.equal(computeTime({ timezone: 'UTC', offset: '+1M', now: jan31 }).date, '2026-02-28');
    const leapJan31 = Date.UTC(2024, 0, 31, 12, 0, 0);
    assert.equal(computeTime({ timezone: 'UTC', offset: '+1M', now: leapJan31 }).date, '2024-02-29');
    const leapDay = Date.UTC(2024, 1, 29, 12, 0, 0);
    assert.equal(computeTime({ timezone: 'UTC', offset: '+1y', now: leapDay }).date, '2025-02-28');
  });

  test('周末判定与跨年偏移', () => {
    const saturday = Date.UTC(2026, 11, 26, 8, 0, 0);
    const r = computeTime({ timezone: 'UTC', now: saturday });
    assert.equal(r.weekday, 6);
    assert.equal(r.weekdayCn, '星期六');
    assert.equal(r.isWeekend, true);

    const newYear = computeTime({ timezone: 'UTC', offset: '+1d', now: Date.UTC(2026, 11, 31, 23, 30, 0) });
    assert.equal(newYear.date, '2027-01-01');
    assert.equal(newYear.time, '23:30:00');
    assert.equal(newYear.year, 2027);
  });

  test('非法时区与 offset 返回 ok:false 中文错误', async () => {
    const tools = makeTools();
    const getTime = tools.get('get_time');
    for (const bad of ['Mars/Phobos', 'UTC+15', 'UTC+14:30']) {
      const { body } = await callTool(getTime, { timezone: bad });
      assert.equal(body.ok, false, `${bad} 应判非法`);
      assert.match(body.error, /时区/);
    }
    for (const bad of ['+1x', 'abc', '1']) {
      const { body } = await callTool(getTime, { offset: bad });
      assert.equal(body.ok, false, `${bad} 应判非法`);
      assert.match(body.error, /offset/);
    }
  });

  test('缺省时区取本机时区，工具返回与纯函数一致', async () => {
    const tools = makeTools();
    const { body, details } = await callTool(tools.get('get_time'), {});
    assert.equal(body.ok, true);
    assert.ok(body.timezone);
    assert.match(body.utcOffset, /^[+-]\d{2}:\d{2}$/);
    assert.equal(details.ok, true);
    assert.ok(Math.abs(body.timestamp - Date.now()) < 5_000);
  });
});

describe('random', () => {
  test('int：区间闭区间、默认 0..100、非法区间报错', async () => {
    const tools = makeTools();
    const random = tools.get('random');
    const { body: fixed } = await callTool(random, { kind: 'int', min: 5, max: 5 });
    assert.equal(fixed.value, 5);
    for (let i = 0; i < 50; i++) {
      const { body } = await callTool(random, { kind: 'int', min: 1, max: 3 });
      assert.ok(Number.isInteger(body.value) && body.value >= 1 && body.value <= 3, `越界: ${body.value}`);
    }
    const { body: def } = await callTool(random, {});
    assert.equal(def.kind, 'int');
    assert.ok(def.value >= 0 && def.value <= 100);
    const { body: bad } = await callTool(random, { kind: 'int', min: 5, max: 1 });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /区间/);
  });

  test('float / bool / pick', async () => {
    const tools = makeTools();
    const random = tools.get('random');
    const { body: f } = await callTool(random, { kind: 'float', min: 10, max: 20 });
    assert.equal(f.kind, 'float');
    assert.ok(f.value >= 10 && f.value <= 20);
    const { body: fBad } = await callTool(random, { kind: 'float', min: 2, max: 2 });
    assert.equal(fBad.ok, false);

    const { body: b } = await callTool(random, { kind: 'bool' });
    assert.equal(typeof b.value, 'boolean');

    const { body: p } = await callTool(random, { kind: 'pick', items: ['a', 'b', 'c'] });
    assert.ok(['a', 'b', 'c'].includes(p.value));
    const { body: pBad } = await callTool(random, { kind: 'pick', items: [] });
    assert.equal(pBad.ok, false);
    const { body: pMissing } = await callTool(random, { kind: 'pick' });
    assert.equal(pMissing.ok, false);
  });

  test('string：默认长度/字符集、预设字符集、自定义字符集与非法参数', async () => {
    const tools = makeTools();
    const random = tools.get('random');
    const { body: def } = await callTool(random, { kind: 'string' });
    assert.equal(def.value.length, 8);
    assert.match(def.value, /^[A-Za-z0-9]{8}$/);

    const { body: digits } = await callTool(random, { kind: 'string', length: 16, charset: 'digits' });
    assert.match(digits.value, /^\d{16}$/);

    const { body: custom } = await callTool(random, { kind: 'string', length: 12, charset: 'ab' });
    assert.match(custom.value, /^[ab]{12}$/);

    const { body: badLength } = await callTool(random, { kind: 'string', length: 0 });
    assert.equal(badLength.ok, false);
    const { body: badCharset } = await callTool(random, { kind: 'string', charset: '' });
    assert.equal(badCharset.ok, false);
    const { body: badKind } = await callTool(random, { kind: 'dice' });
    assert.equal(badKind.ok, false);
    assert.match(badKind.error, /kind/);
  });

  test('seed：同 seed 结果可复现，不同 seed 不同', () => {
    const a1 = computeRandom({ kind: 'int', min: 0, max: 1_000_000, seed: 'case-1' });
    const a2 = computeRandom({ kind: 'int', min: 0, max: 1_000_000, seed: 'case-1' });
    assert.equal(a1.value, a2.value);
    assert.equal(a1.seed, 'case-1');
    const b = computeRandom({ kind: 'int', min: 0, max: 1_000_000, seed: 'case-2' });
    assert.notEqual(a1.value, b.value);

    const s1 = computeRandom({ kind: 'string', length: 20, seed: 42 });
    const s2 = computeRandom({ kind: 'string', length: 20, seed: 42 });
    assert.equal(s1.value, s2.value);
  });
});

describe('uuid', () => {
  const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  test('默认生成单个 UUID v4，并附带 value', async () => {
    const tools = makeTools();
    const { body } = await callTool(tools.get('uuid'), {});
    assert.equal(body.ok, true);
    assert.equal(body.count, 1);
    assert.equal(body.style, 'uuid');
    assert.equal(body.values.length, 1);
    assert.equal(body.value, body.values[0]);
    assert.match(body.value, UUID_V4_RE);
  });

  test('批量生成 count 个互不重复的短 ID', async () => {
    const tools = makeTools();
    const { body } = await callTool(tools.get('uuid'), { count: 5, style: 'short' });
    assert.equal(body.ok, true);
    assert.equal(body.values.length, 5);
    assert.equal('value' in body, false);
    assert.equal(new Set(body.values).size, 5);
    for (const v of body.values) assert.match(v, /^[0-9a-f]{12}$/);
  });

  test('非法 count / style 返回 ok:false', async () => {
    const tools = makeTools();
    const uuid = tools.get('uuid');
    for (const count of [0, 51, 1.5, -1]) {
      const { body } = await callTool(uuid, { count });
      assert.equal(body.ok, false, `count=${count} 应判非法`);
    }
    const { body: badStyle } = await callTool(uuid, { style: 'ulid' });
    assert.equal(badStyle.ok, false);
    assert.match(badStyle.error, /style/);
  });
});

describe('calc', () => {
  test('运算优先级、括号、一元正负号、取模', () => {
    assert.equal(evaluateExpression('1+2*3'), 7);
    assert.equal(evaluateExpression('(1+2)*3'), 9);
    assert.equal(evaluateExpression('10/4'), 2.5);
    assert.equal(evaluateExpression('-3+5'), 2);
    assert.equal(evaluateExpression('-(2+3)*2'), -10);
    assert.equal(evaluateExpression('+7'), 7);
    assert.equal(evaluateExpression('10%3'), 1);
    assert.equal(evaluateExpression(' 2 * ( 3 + 4 ) '), 14);
  });

  test('浮点误差消除与 precision 四舍五入', async () => {
    const tools = makeTools();
    const calc = tools.get('calc');
    assert.equal((await callTool(calc, { expression: '0.1+0.2' })).body.value, 0.3);
    assert.equal((await callTool(calc, { expression: '10/3', precision: 2 })).body.value, 3.33);
    assert.equal((await callTool(calc, { expression: '1.005', precision: 2 })).body.value, 1.01);
    assert.equal((await callTool(calc, { expression: '-1.005', precision: 2 })).body.value, -1.01);
    assert.equal((await callTool(calc, { expression: '2.5', precision: 0 })).body.value, 3);
    assert.equal((await callTool(calc, { expression: '1/3' })).body.value, 0.333333333333);
    const { body } = await callTool(calc, { expression: '(199+299)*0.85', precision: 2 });
    assert.equal(body.ok, true);
    assert.equal(body.expression, '(199+299)*0.85');
    assert.equal(body.value, 423.3);
  });

  test('除零、语法错误、注入字符与非法 precision 返回 ok:false', async () => {
    const tools = makeTools();
    const calc = tools.get('calc');
    for (const expression of ['1/0', '5%0', '1+', '(1+2', 'process.exit(1)', '', '2**3']) {
      const { body } = await callTool(calc, { expression });
      assert.equal(body.ok, false, `表达式 ${JSON.stringify(expression)} 应判非法`);
      assert.ok(body.error);
    }
    for (const precision of [-1, 11, 1.5]) {
      const { body } = await callTool(calc, { expression: '1+1', precision });
      assert.equal(body.ok, false, `precision=${precision} 应判非法`);
    }
  });
});

test('基础工具照常记 step，但跳过取证截图与设备截屏', async () => {
  const steps = [];
  let screencapCalls = 0;
  const recorder = {
    runId: 'run-test',
    dir: null,
    startStep(type, target) {
      const record = { type, target, ended: null };
      steps.push(record);
      return { index: 0, end(info) { record.ended = info; } };
    },
    attachScreenshot() { throw new Error('纯本地工具不应入档截图'); },
    trackPending() {},
  };
  const ctx = {
    device: { screencap: async () => { screencapCalls += 1; throw new Error('纯本地工具不应调用设备截屏'); } },
    recorder,
    store: null,
    vars: new Map(),
    opts: { yes: true },
    platform: { name: 'android' },
    secretCalls: [],
    runStartMs: Date.now(),
    assertions: [],
  };
  const tool = buildTools(ctx).find((t) => t.name === 'get_time');
  const res = await tool.execute('c1', { timezone: 'UTC' });
  assert.equal(res.details.ok, true);
  assert.equal(screencapCalls, 0);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].type, 'get_time');
  assert.equal(steps[0].target, 'UTC');
  assert.equal(steps[0].ended.result, 'ok');
});
