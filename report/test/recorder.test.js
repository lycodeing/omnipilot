// recorder.js 测试（CONTRACT §5.4）：buildDump §19.5 映射逐项、redact 三处落点、标签转义、
// 增量 append + finalize 去重保最新、directory 模式、loadShell 兜底与内联、writeReport 端到端

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DUMP_TAG_TYPE, IMAGE_TAG_TYPE, REDACTED_PREFIX,
  buildDump, redactValue, redactDump, makeDumpTag, makeImageTag,
  ReportWriter, loadShell, writeReport,
} from '../recorder.js';
import { extractDumps } from '../tools.js';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/run.sample.json'), 'utf8'));
// B3 回归：sdkVersion 单一来源是 package.json，不再硬编码（与 src/mcp/client.js 同口径）
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]); // FFD8 魔数
const clone = (v) => JSON.parse(JSON.stringify(v));

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const countTag = (html, type) => html.split(`type="${type}"`).length - 1;

// ---------- buildDump ----------

test('buildDump 按 §19.5 映射表逐字段转换', () => {
  const run = clone(FIXTURE);
  const dump = buildDump(run, {
    groupName: '巡检组',
    screenshotIds: { 0: 'uuid-0', 1: 'uuid-1', 3: 'uuid-3' },
  });

  assert.equal(dump.sdkVersion, `ask-${PKG_VERSION}`); // B3：版本随 package.json，不硬编码
  assert.equal(dump.groupName, '巡检组');
  assert.equal(dump.groupDescription, '');
  assert.equal(dump.deviceType, 'android');
  assert.deepEqual(dump.device, run.device);
  assert.deepEqual(dump.modelBriefs, [{ intent: 'planning', name: 'glm-4.6v' }]);
  assert.equal(dump.durationMs, 48213);
  assert.equal(dump.status, 'fail');
  assert.deepEqual(dump.networkTimeline, run.networkTimeline);
  assert.deepEqual(dump.assertions, run.assertions);
  assert.deepEqual(dump.rollbacks, run.rollbacks);
  assert.ok(!('extracts' in dump) && !('contextLayers' in dump)); // 派生视图，非超集

  const [exec] = dump.executions;
  assert.equal(dump.executions.length, 1);
  assert.equal(exec.id, 'run-20261026-153012-ab12');
  assert.equal(exec.name, 'cases/相册列表.yaml');
  assert.equal(exec.logTime, '2026-10-26T15:30:12+08:00');
  assert.equal(exec.tasks.length, 6);

  const t0 = exec.tasks[0];
  assert.equal(t0.taskId, '0'); // taskId=String(index)
  assert.equal(t0.type, 'tap');
  assert.equal(t0.status, 'finished'); // ok→finished
  assert.equal(t0.thought, '首页点击电子相册入口');
  assert.deepEqual(t0.param, { target: '电子相册' }); // target→param.target
  assert.equal(t0.errorMessage, null);
  assert.deepEqual(t0.timing, { start: 4210, end: 4522, durationMs: 312 }); // end=startedAt+durationMs
  const { screenshotId, ...locateRest } = t0.locate;
  assert.equal(screenshotId, 'uuid-0'); // 回填 locate.screenshotId
  assert.deepEqual(locateRest, run.steps[0].locate); // locate 原样透传（含缓存字段）

  const t1 = exec.tasks[1];
  assert.equal(t1.type, 'key');
  assert.deepEqual(t1.param, { target: 'back' });
  assert.equal(t1.locate, undefined); // 无定位步骤 locate 整体缺省
  assert.equal(t1.screenshotId, 'uuid-1'); // 无 locate 的步骤仍持有截图引用

  const t2 = exec.tasks[2];
  assert.equal(t2.type, 'assert');
  assert.deepEqual(t2.param, { text: '列表按时间倒序' }); // assert 步 param 为 { text }

  const t3 = exec.tasks[3];
  assert.equal(t3.status, 'failed'); // 非 ok→failed
  assert.equal(t3.errorMessage, 'locate_miss_x3');
  assert.deepEqual(t3.locate, { ...run.steps[3].locate, screenshotId: 'uuid-3' });

  // secret 步的 result 是脱敏标记 [REDACTED:provider:key]（recorder 为防密钥落盘覆写），
  // 不是失败——按"未知值→failed"处理会把一次**成功**的 secret_get 报成 failed。
  // 脱敏标记必须识别为 finished。
  assert.equal(exec.tasks[4].status, 'finished');
  // 脱敏标记里的 provider/key 保留到 param（CONTRACT §5.1：param.key ?? param.provider）
  assert.equal(exec.tasks[4].param.provider, 'mcp-sms');
  assert.equal(exec.tasks[4].param.key, 'code');
  assert.deepEqual(Object.keys(dump.screenshots).sort(), ['uuid-0', 'uuid-1', 'uuid-3']);
  assert.deepEqual(Object.values(dump.screenshots), ['', '', '']); // single-html 值一律空串
});

test('buildDump 缺省与空 steps、runId 覆盖、随机 uuid', () => {
  const empty = buildDump({});
  assert.equal(empty.groupName, 'default');
  assert.deepEqual(empty.executions, [{ id: 'run-unknown', name: 'default', logTime: null, tasks: [] }]);
  assert.deepEqual(empty.screenshots, {});
  assert.deepEqual(empty.modelBriefs, []);
  assert.ok(!('device' in empty) && !('status' in empty) && !('durationMs' in empty));

  const named = buildDump({ steps: [] }, { groupName: '批次A', runId: 'run-x' });
  assert.equal(named.groupName, '批次A');
  assert.equal(named.executions[0].id, 'run-x');

  const noName = buildDump({ model: { family: 'glm' } });
  assert.deepEqual(noName.modelBriefs, []);

  const rand = buildDump({ steps: [{ index: 0, type: 'tap', target: 'x', startedAt: 1, durationMs: 2, screenshot: 'p.png' }] });
  const task = rand.executions[0].tasks[0];
  assert.match(task.screenshotId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(rand.screenshots, { [task.screenshotId]: '' });
  assert.deepEqual(task.timing, { start: 1, end: 3, durationMs: 2 });
  assert.equal(task.status, 'failed'); // result 缺失→failed
});

// ---------- 脱敏 ----------

test('redactValue 输出 [REDACTED:provider:key]', () => {
  assert.equal(redactValue('mcp-sms', 'code'), '[REDACTED:mcp-sms:code]');
  assert.ok(REDACTED_PREFIX === '[REDACTED');
});

test('redactDump：secret_get/sms_read 的 thought/param/result/errorMessage 整体替换；reason 按值脱敏（R4）', () => {
  const dump = {
    groupName: 'g',
    executions: [{
      id: 'r', name: 'n',
      tasks: [
        { taskId: '0', type: 'tap', status: 'finished', thought: '普通思考', param: { target: '按钮' } },
        { taskId: '1', type: 'secret_get', status: 'failed', thought: '验证码 654321', param: { target: 'sms_code' } },
        {
          taskId: '2', type: 'sms_read', status: 'failed', thought: '短信原文',
          param: { key: 'code', provider: 'mcp-sms', note: '原始值 654321' },
          result: '654321', errorMessage: '读取失败: 654321',
        },
      ],
    }],
    assertions: [
      { text: '登录成功', passed: true, reason: '验证码 654321 已提交' },
      { text: '余额正确', passed: false, reason: '余额为 0，预期 100' }, // 与密钥无关，必须保留
    ],
  };
  redactDump(dump);
  const tasks = dump.executions[0].tasks;

  assert.equal(tasks[0].thought, '普通思考'); // 非 secret 任务不动
  assert.deepEqual(tasks[0].param, { target: '按钮' });

  assert.equal(tasks[1].thought, '[REDACTED:secret_get:secret]'); // param 无 key/provider → 'secret'
  assert.deepEqual(tasks[1].param, { target: '[REDACTED:secret_get:secret]' });

  assert.equal(tasks[2].thought, '[REDACTED:sms_read:code]'); // param.key 优先
  assert.deepEqual(tasks[2].param, {
    key: '[REDACTED:sms_read:code]', provider: '[REDACTED:sms_read:code]', note: '[REDACTED:sms_read:code]',
  });
  assert.equal(tasks[2].result, '[REDACTED:sms_read:code]');
  assert.equal(tasks[2].errorMessage, '[REDACTED:sms_read:code]');

  // R4：reason 按值脱敏——含敏感值的只替换值本身（保留解释上下文），无关 reason 原样保留。
  // '验证码 654321' 同时是 secret_get 步的 thought 原文，整段命中时按该步 token 替换（先到先得）
  assert.equal(dump.assertions[0].reason, '[REDACTED:secret_get:secret] 已提交');
  assert.equal(dump.assertions[1].reason, '余额为 0，预期 100');
  assert.ok(JSON.stringify(dump).includes('654321') === false);
});

test('redactDump（R4 回归）：仅 1 个 secret 步时无关断言解释不丢失', () => {
  // 复现 tmp/code-review/bug/repro-05：登录用例只有 1 个 secret_get 步，
  // 两条与密钥无关的断言 reason 曾被整体替换成 [REDACTED:secret_get:prod]。
  const dump = {
    groupName: 'login',
    executions: [{
      id: 'r', name: 'login',
      tasks: [
        { taskId: '0', type: 'secret_get', status: 'finished', thought: '读取凭据', param: { provider: 'prod', key: 'password' }, result: '[REDACTED:secret_get:prod]' },
        { taskId: '1', type: 'tap', status: 'finished', thought: '点击登录', param: { target: '登录' } },
      ],
    }],
    assertions: [
      { text: '首页有欢迎语', passed: true, reason: '顶部显示「欢迎回来」' },
      { text: '余额显示正确', passed: false, reason: '余额为 0，预期 100' },
    ],
  };
  redactDump(dump);
  assert.equal(dump.assertions[0].reason, '顶部显示「欢迎回来」');
  assert.equal(dump.assertions[1].reason, '余额为 0，预期 100');
  // secret 步自身字段仍整体脱敏
  assert.equal(dump.executions[0].tasks[0].thought, '[REDACTED:secret_get:password]');
});

test('redactDump（R4）：多个 secret 值在 reason 中按各自 token 替换，短值不误伤长值子串', () => {
  const dump = {
    groupName: 'g',
    executions: [{
      id: 'r', name: 'n',
      tasks: [
        { taskId: '0', type: 'secret_get', status: 'finished', thought: 't', param: { provider: 'vault', key: 'pwd' }, result: 'p@ss' },
        { taskId: '1', type: 'sms_read', status: 'finished', thought: 't', param: { provider: 'device', key: 'sms' }, result: 'p@ssw0rd-long' },
      ],
    }],
    assertions: [
      { text: 'a', passed: true, reason: '输入 p@ssw0rd-long 后登录成功' },
      { text: 'b', passed: true, reason: '密码 p@ss 已回填' },
    ],
  };
  redactDump(dump);
  // 长值优先匹配：p@ssw0rd-long 不被短值 p@ss 截断成半截明文
  assert.equal(dump.assertions[0].reason, '输入 [REDACTED:sms_read:sms] 后登录成功');
  assert.equal(dump.assertions[1].reason, '密码 [REDACTED:secret_get:pwd] 已回填');
  assert.ok(!JSON.stringify(dump.assertions).includes('p@ss'));
});

test('redactDump 对无秘密/畸形输入安全', () => {
  const clean = { groupName: 'g', executions: [{ id: 'r', name: 'n', tasks: [{ taskId: '0', type: 'tap' }] }] };
  redactDump(clean);
  assert.equal(clean.executions[0].tasks[0].thought, undefined);
  assert.deepEqual(redactDump({ executions: [{ tasks: [{ type: 'secret_get' }] }] }),
    { executions: [{ tasks: [{ type: 'secret_get' }] }] });
  assert.equal(redactDump(null), null);
  assert.deepEqual(redactDump({}), {}); // 无 executions 直接返回
});

// ---------- 标签 ----------

test('makeDumpTag 转义 </script>、保留中文、可 round-trip', () => {
  const dump = { groupName: 'g1', note: '</script><script>alert(1)</script> 中文「电子相册」' };
  const tag = makeDumpTag('g1', dump);
  assert.ok(tag.startsWith('<script type="ask-dump" data-group-id="g1">'));
  assert.ok(tag.endsWith('</script>'));
  assert.equal(tag.split('</script>').length - 1, 1); // 体内无裸闭合
  assert.ok(tag.includes('\\u003c/script>'), '小于号被转义为 JSON 合法转义');
  assert.ok(tag.includes('电子相册'));
  const payload = tag.slice(tag.indexOf('>') + 1, -'</script>'.length);
  assert.deepEqual(JSON.parse(payload), dump); // < 是合法 JSON 转义，解析还原
});

test('makeDumpTag：HTML 解析器状态安全（jsdom 实测）', () => {
  // 守护：只转义 </ 不够——`<!--<script>` 会让 HTML 解析器进入
  // "script data double escaped" 状态，此后 </script> 不再闭合标签，
  // 后续全部内容被吞进 script 元素，整份报告损坏。
  const payloads = [
    '<!--<script>',
    '<!--<script>x',
    '<script>',
    '</script>',
    '<!--<script>-->',
    'a<!--<script>b',
  ];
  for (const note of payloads) {
    const tag = makeDumpTag('g1', { note });
    const html = `<!doctype html><html><body>${tag}<div id="root">DATA</div></body></html>`;
    const dom = new JSDOM(html);
    const el = dom.window.document.querySelector('script[type="ask-dump"]');
    assert.ok(el, `payload ${JSON.stringify(note)} 应产出完整闭合的 dump 元素`);
    assert.equal(el.textContent.includes('DATA'), false, '后续内容不应被吞进 script 元素');
    assert.ok(dom.window.document.querySelector('#root'), '报告后续内容应完好');
    const payload = el.textContent;
    assert.deepEqual(JSON.parse(payload), { note }, '内容应可完整 round-trip');
  }
});

test('loadShell 不内联 dist 目录外的文件（路径穿越防护）', () => {
  // 守护：path.resolve 会让 ../ 逃出 dist，须拒绝——
  // 否则 dist 外任意文件会被读进报告（报告是会被分享的产物）。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-shell-'));
  const dist = path.join(root, 'dist');
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(root, 'secret.js'), 'globalThis.__leaked = true;');
  fs.writeFileSync(path.join(root, 'secret.css'), 'body { --leaked: 1 }');
  fs.writeFileSync(path.join(dist, 'index.html'), [
    '<!doctype html><html><head>',
    '  <link rel="stylesheet" href="../secret.css">',
    '</head><body>',
    '  <div id="root"></div>',
    '  <script src="../secret.js"></script>',
    '  <script src="./ok.js"></script>',
    '</body></html>',
  ].join('\n'));
  fs.writeFileSync(path.join(dist, 'ok.js'), 'console.log("inlined-ok");');
  const shell = loadShell(dist);
  assert.ok(!shell.includes('__leaked'), 'dist 外 JS 不应被内联');
  assert.ok(!shell.includes('--leaked'), 'dist 外样式不应被内联');
  assert.ok(shell.includes('inlined-ok'), 'dist 内文件应正常内联');
  fs.rmSync(root, { recursive: true, force: true });
});

test('makeDumpTag 转义 groupId 属性，makeImageTag 原样输出', () => {
  assert.ok(makeDumpTag('a"b', {}).startsWith('<script type="ask-dump" data-group-id="a&quot;b">'));
  assert.equal(
    makeImageTag('id-1', 'data:image/png;base64,AAA'),
    '<script type="ask-image" data-id="id-1">data:image/png;base64,AAA</script>',
  );
  assert.equal(DUMP_TAG_TYPE, 'ask-dump');
  assert.equal(IMAGE_TAG_TYPE, 'ask-image');
});

// ---------- ReportWriter：single-html 增量 + finalize ----------

test('single-html：同 group append×2 → 文件 2 标签 → finalize 后 1 个且保最新，tmp 清理', async (t) => {
  const dir = tmpDir(t);
  const out = path.join(dir, 'r.html');
  const w = new ReportWriter({ outPath: out, shell: loadShell(null) });
  const dumpA = { groupName: 'g', executions: [{ id: 'exec-old', name: '旧', tasks: [] }] };
  const dumpB = { groupName: 'g', executions: [{ id: 'exec-new', name: '新', tasks: [] }] };
  await w.appendExecution(dumpA);
  await w.appendExecution(dumpB);
  let html = fs.readFileSync(out, 'utf8');
  assert.equal(countTag(html, DUMP_TAG_TYPE), 2); // 重复 append 允许
  await w.appendScreenshot('img-1', 'data:image/png;base64,QUFB');
  await w.appendScreenshot('img-2', PNG); // Buffer 亦可
  html = fs.readFileSync(out, 'utf8');
  assert.equal(countTag(html, IMAGE_TAG_TYPE), 2);
  assert.ok(html.startsWith('<!doctype html>')); // 壳在前

  await w.finalize();
  html = fs.readFileSync(out, 'utf8');
  assert.equal(countTag(html, DUMP_TAG_TYPE), 1); // 去重保最新
  assert.equal(countTag(html, IMAGE_TAG_TYPE), 2);
  const [entry] = extractDumps(html);
  assert.equal(entry.groupId, 'g');
  assert.equal(entry.dump.executions[0].id, 'exec-new');
  assert.ok(html.includes('data:image/png;base64,QUFB'));
  assert.ok(html.includes(PNG.toString('base64')));
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []); // tmp+rename 无残留
});

test('finalize 原子发布：仅 finalize（无 append）发布纯壳；壳含 </body>', async (t) => {
  const dir = tmpDir(t);
  const out = path.join(dir, 'r.html');
  const w = new ReportWriter({ outPath: out });
  await w.finalize();
  const html = fs.readFileSync(out, 'utf8');
  assert.ok(html.includes('<div id="root">'));
  assert.ok(html.includes('</body>'));
  assert.equal(countTag(html, DUMP_TAG_TYPE), 0);
});

// ---------- ReportWriter：directory 模式 ----------

test('directory：PNG 落盘 baseDir/screenshots、dump 标签带 mode 属性与相对路径、插入 <base>', async (t) => {
  const dir = tmpDir(t);
  const out = path.join(dir, 'index.html');
  const w = new ReportWriter({ outPath: out, mode: 'directory' });
  const dump = { groupName: 'g', executions: [{ id: 'e1', name: 'n', tasks: [] }], screenshots: { 'shot-1': '' } };
  await w.appendExecution(dump);
  await w.appendScreenshot('shot-1', PNG.toString('base64'));
  await w.finalize();

  const png = fs.readFileSync(path.join(dir, 'screenshots', 'shot-1.png'));
  assert.equal(png.subarray(0, 4).toString('latin1'), '\x89PNG');
  const html = fs.readFileSync(out, 'utf8');
  assert.ok(html.includes('data-screenshot-mode="directory"'));
  assert.ok(html.includes('<base href="./">'));
  assert.equal(countTag(html, IMAGE_TAG_TYPE), 0); // 不写 ask-image 标签
  const [entry] = extractDumps(html);
  assert.deepEqual(entry.dump.screenshots, { 'shot-1': './screenshots/shot-1.png' });
});

test('directory：dataURL 字符串与 Buffer 均可落盘，重复 id 覆盖', async (t) => {
  const dir = tmpDir(t);
  const w = new ReportWriter({ outPath: path.join(dir, 'i.html'), mode: 'directory', baseDir: dir });
  await w.appendScreenshot('s1', `data:image/png;base64,${PNG.toString('base64')}`);
  await w.appendScreenshot('s2', PNG);
  await w.appendScreenshot('s2', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02])); // 5 字节
  for (const id of ['s1', 's2']) {
    const f = fs.readFileSync(path.join(dir, 'screenshots', `${id}.png`));
    assert.equal(f.subarray(0, 4).toString('latin1'), '\x89PNG');
  }
  assert.equal(fs.readFileSync(path.join(dir, 'screenshots', 's2.png')).length, 5); // 覆盖为最新
});

// ---------- loadShell ----------

// 仓库自带的 viewer 构建产物（report/viewer/dist）不在版本库内（.gitignore 忽略 dist/），
// 需先 `npm --prefix report/viewer ci && npm --prefix report/viewer run build`。
// 未构建时下面的"真实壳"断言跳过，但纯逻辑断言（兜底 / 内联）始终执行——
// 否则新克隆或 CI 环境下该用例必然失败。
const VIEWER_DIST = path.join(__dirname, '..', 'viewer', 'dist', 'index.html');
const HAS_VIEWER_DIST = fs.existsSync(VIEWER_DIST);

test('loadShell：缺省用仓库自带 viewer/dist；显式坏路径才兜底', (t) => {
  // 缺省 = 开箱即用（真实构建壳内联），兜底壳只在显式路径不存在时出现
  const def = loadShell(null);
  if (HAS_VIEWER_DIST) {
    assert.ok(def.includes('ASK 测试报告'), '应内联仓库自带构建壳');
    assert.ok(!def.includes('报告壳未构建'));
  } else {
    t.skip('viewer/dist 未构建（先跑 npm --prefix report/viewer run build）');
  }
  for (const shell of [loadShell(path.join(os.tmpdir(), 'no-such-dist-xyz'))]) {
    assert.ok(shell.includes('<div id="root">报告壳未构建，仅数据可解析</div>'));
    assert.ok(shell.includes('</body>'));
  }
});

test('loadShell：未构建 viewer 时缺省走兜底壳（构建产物缺失时的确定行为）', () => {
  // dist 不存在时必须稳定落到兜底壳——报告仍可解析数据，只缺可视化
  const missing = loadShell(path.join(os.tmpdir(), 'no-such-dist-xyz'));
  assert.ok(missing.includes('报告壳未构建'));
  assert.ok(missing.includes('<title>ASK Report</title>'));
  // 兜底壳必须能被后续标签插入（writeReport 依赖 </body> 锚点）
  assert.ok(missing.includes('</body>'));
});

test('loadShell 内联本地 <script src> 与 <link rel=stylesheet>，外链保留', (t) => {
  const dist = tmpDir(t);
  fs.mkdirSync(path.join(dist, 'assets'));
  fs.writeFileSync(path.join(dist, 'assets', 's.css'), 'body{color:red}');
  fs.writeFileSync(path.join(dist, 'assets', 'm.js'), "console.log('inlined-module');");
  fs.writeFileSync(path.join(dist, 'index.html'), [
    '<!doctype html>',
    '<html>',
    '<head>',
    '  <link rel="stylesheet" href="./assets/s.css">',
    '</head>',
    '<body>',
    '  <div id="root"></div>',
    '  <script type="module" crossorigin src="./assets/m.js"><\/script>',
    '  <script src="https://cdn.example.com/x.js"><\/script>',
    '</body>',
    '</html>',
  ].join('\n'));
  const shell = loadShell(dist);
  assert.ok(shell.includes('<style>\nbody{color:red}\n</style>'));
  assert.ok(shell.includes('<script type="module">')); // 保留 type，去 crossorigin
  assert.ok(shell.includes("console.log('inlined-module');"));
  assert.ok(shell.includes('src="https://cdn.example.com/x.js"')); // 外链不动
  assert.ok(!shell.includes('href="./assets/s.css"'));
  assert.ok(!shell.includes('crossorigin'));
});

// ---------- writeReport 端到端 ----------

function runWithRealShots(run, dir) {
  const r = clone(run);
  for (const i of [0, 1, 3]) {
    const p = path.join(dir, `step-${i}.png`);
    fs.writeFileSync(p, PNG);
    r.steps[i].screenshot = p; // 绝对路径，测试内直接可读
  }
  return r;
}

test('writeReport single-html：嵌图 dataURL、脱敏生效、缺失截图跳过', async (t) => {
  const dir = tmpDir(t);
  const run = runWithRealShots(FIXTURE, dir);
  run.steps[5].screenshot = 'no/such/file.png'; // 缺失文件
  const out = await writeReport(run, { outPath: path.join(dir, 'r.html'), groupName: 'E2E组' });
  const html = fs.readFileSync(out, 'utf8');
  assert.equal(countTag(html, IMAGE_TAG_TYPE), 3); // 缺失文件被跳过
  assert.equal(html.split('data:image/png;base64,').length - 1, 3);

  const [{ groupId, dump }] = extractDumps(html);
  assert.equal(groupId, 'E2E组');
  assert.equal(dump.executions[0].tasks[4].thought, '[REDACTED:secret_get:code]'); // 构建即脱敏
  // R4：fixture 两条断言 reason 与密钥无关，必须原样保留（曾被整体抹成脱敏标记）
  assert.deepEqual(dump.assertions.map((a) => a.reason), ['模型确认排序正确', '页面未跳转']);
  assert.ok(!html.includes('654321'));
  assert.deepEqual(Object.keys(dump.screenshots).length, 4); // 含缺失文件的占位
});

test('writeReport directory：PNG 落盘与 screenshots 相对路径一一对应', async (t) => {
  const dir = tmpDir(t);
  const run = runWithRealShots(FIXTURE, dir);
  const out = await writeReport(run, { outPath: path.join(dir, 'rep', 'index.html'), mode: 'directory' });
  const html = fs.readFileSync(out, 'utf8');
  assert.ok(html.includes('data-screenshot-mode="directory"'));
  assert.ok(html.includes('<base href="./">'));
  const [{ dump }] = extractDumps(html);
  for (const id of Object.keys(dump.screenshots)) {
    assert.equal(dump.screenshots[id], `./screenshots/${id}.png`);
    assert.ok(fs.existsSync(path.join(dir, 'rep', 'screenshots', `${id}.png`)));
  }
});

test('writeReport：断言截图嵌入报告（screenshotId → screenshots map）', async (t) => {
  const dir = tmpDir(t);
  const run = clone(FIXTURE);
  const shotPath = path.join(dir, 'assert-0.png');
  fs.writeFileSync(shotPath, PNG);
  run.assertions = [{ text: '列表倒序', passed: true, reason: 'ok', screenshotId: shotPath }];
  const out = await writeReport(run, { outPath: path.join(dir, 'r.html') });
  const html = fs.readFileSync(out, 'utf8');
  const [{ dump }] = extractDumps(html);
  const sid = dump.assertions[0].screenshotId;
  assert.ok(sid, '断言应有 screenshotId');
  assert.notEqual(sid, shotPath, 'screenshotId 应由原始文件路径替换为 uuid');
  assert.ok(dump.screenshots[sid] !== undefined, 'screenshots map 应含断言截图');
  assert.ok(
    String(dump.screenshots[sid]).length > 0 || countTag(html, IMAGE_TAG_TYPE) === 1,
    '应有图标签（single-html 下 map 为占位空串，以 ask-image 标签数为准）',
  );

  // I1 兜底：断言截图文件缺失时不抛、不改 dump、并清掉原始路径（既不外泄也不与 uuid 口径混用）
  const missing = clone(FIXTURE);
  missing.assertions = [{ text: '缺失图', passed: false, reason: 'no', screenshotId: path.join(dir, 'gone.png') }];
  const out2 = await writeReport(missing, { outPath: path.join(dir, 'r2.html') });
  const html2 = fs.readFileSync(out2, 'utf8');
  const [{ dump: dump2 }] = extractDumps(html2);
  assert.equal(dump2.assertions[0].screenshotId, undefined, '缺失文件应 delete 掉原始路径');
  assert.ok(!html2.includes('gone.png'), '原始路径不应随报告外泄');
  assert.equal(countTag(html2, IMAGE_TAG_TYPE), 0, '缺失文件不应产生 ask-image 标签');
});

test('writeReport：断言截图与 step 截图共存（两个 ask-image、screenshotId 不冲突）', async (t) => {
  const dir = tmpDir(t);
  const run = clone(FIXTURE);
  // 给一个 step 截一张真 PNG；fixture 其余 step 截图路径不存在 → 会被跳过，不产生额外 ask-image
  const stepPath = path.join(dir, 'step-0.png');
  fs.writeFileSync(stepPath, PNG);
  run.steps[0].screenshot = stepPath;
  const shotPath = path.join(dir, 'assert-0.png');
  fs.writeFileSync(shotPath, PNG);
  run.assertions = [{ text: '共存校验', passed: true, reason: 'ok', screenshotId: shotPath }];
  const out = await writeReport(run, { outPath: path.join(dir, 'r.html') });
  const html = fs.readFileSync(out, 'utf8');
  const [{ dump }] = extractDumps(html);
  const assertSid = dump.assertions[0].screenshotId;
  const stepSid = dump.executions[0].tasks[0].screenshotId;
  assert.notEqual(assertSid, shotPath, '断言截图应替换为 uuid');
  assert.ok(stepSid, 'step 截图应持有 screenshotId');
  assert.notEqual(assertSid, stepSid, '断言与 step 的两个 screenshotId 不冲突');
  assert.equal(countTag(html, IMAGE_TAG_TYPE), 2, '断言图 + step 图共 2 个 ask-image 标签');
});

test('writeReport：JPEG 断言截图按 FFD8 魔数产出 image/jpeg dataURL', async (t) => {
  const dir = tmpDir(t);
  const run = clone(FIXTURE);
  const shotPath = path.join(dir, 'assert-0.png'); // 文件名沿用 .png，内容为 JPEG
  fs.writeFileSync(shotPath, JPEG);
  run.assertions = [{ text: 'JPEG 校验', passed: true, reason: 'ok', screenshotId: shotPath }];
  const out = await writeReport(run, { outPath: path.join(dir, 'r.html') });
  const html = fs.readFileSync(out, 'utf8');
  assert.ok(html.includes('data:image/jpeg;base64,'), 'FFD8 魔数应产出 image/jpeg');
  assert.ok(!html.includes('data:image/png;base64,'), '不应误判为 image/png');
});

// —— caseSnapshot 透传（可选字段，旧 run.json 缺省不落） ——

test('buildDump：caseSnapshot 有值则透传', () => {
  const snap = { source: 'cases/s1.yaml', sha: 'a1b2c3d4e5', stepCount: 1, steps: [{ type: 'aiTap', text: '热榜' }] };
  const dump = buildDump({ steps: [], caseSnapshot: snap });
  assert.deepEqual(dump.caseSnapshot, snap);
});

test('buildDump：caseSnapshot 缺省时不落键（旧 run.json 兼容）', () => {
  const dump = buildDump({ steps: [] });
  assert.equal('caseSnapshot' in dump, false);
  // 显式 null / undefined 同样不落键
  assert.equal('caseSnapshot' in buildDump({ steps: [], caseSnapshot: null }), false);
  assert.equal('caseSnapshot' in buildDump({ steps: [], caseSnapshot: undefined }), false);
});

// —— 模型往返耗时透传（可选字段，旧 run.json 缺省不落） ——

test('buildDump：steps[].modelMs → timing.modelMs，窗口外的部分 → timing.modelOutsideMs；modelStats 同名透传', () => {
  const stats = { turns: 4, totalMs: 9000, maxMs: 3000 };
  const dump = buildDump({ steps: [{ index: 0, type: 'tap', target: '热榜', startedAt: 10, durationMs: 400, result: 'ok', modelMs: 2200, modelOutsideMs: 2200 }], modelStats: stats });
  assert.deepEqual(dump.executions[0].tasks[0].timing, { start: 10, end: 410, durationMs: 400, modelMs: 2200, modelOutsideMs: 2200 });
  assert.deepEqual(dump.modelStats, stats);
});

test('buildDump：窗口内发生的模型耗时不带 modelOutsideMs 键', () => {
  const dump = buildDump({ steps: [{ index: 0, type: 'aiAssert', target: '已加载', startedAt: 10, durationMs: 3800, result: 'ok', modelMs: 3100 }] });
  assert.deepEqual(dump.executions[0].tasks[0].timing, { start: 10, end: 3810, durationMs: 3800, modelMs: 3100 });
});

test('buildDump：modelMs / modelStats 缺省时不落键（旧 run.json 兼容）', () => {
  const dump = buildDump({ steps: [{ index: 0, type: 'tap', target: '热榜', startedAt: 10, durationMs: 400, result: 'ok' }] });
  assert.deepEqual(dump.executions[0].tasks[0].timing, { start: 10, end: 410, durationMs: 400 });
  assert.equal('modelStats' in dump, false);
  assert.equal('modelStats' in buildDump({ steps: [], modelStats: null }), false);
});

// —— caseStepIndex 透传 + caseStepResults（报告契约 §2.1/§2.2 扩展） ——

test('buildDump：task 透传 caseStepIndex（无则缺省，旧形状不变）', () => {
  const dump = buildDump({
    steps: [
      { index: 0, type: 'tap', target: '热榜', startedAt: 0, durationMs: 10, result: 'ok', caseStepIndex: 2 },
      { index: 1, type: 'key', target: 'back', startedAt: 10, durationMs: 5, result: 'ok' },
    ],
  });
  const tasks = dump.executions[0].tasks;
  assert.equal(tasks[0].caseStepIndex, 2);
  assert.equal('caseStepIndex' in tasks[1], false);
});

test('buildDump：caseStepResults 透传；缺省时不落键（旧 run.json 兼容）', () => {
  const results = [
    { index: 0, status: 'finished', durationMs: 130, answer: null, error: null },
    { index: 1, status: 'failed', durationMs: 950, answer: '未看到详情', error: '未看到文章详情' },
  ];
  const dump = buildDump({ steps: [], caseStepResults: results });
  assert.deepEqual(dump.caseStepResults, results);
  assert.equal('caseStepResults' in buildDump({ steps: [] }), false);
  assert.equal('caseStepResults' in buildDump({ steps: [], caseStepResults: null }), false);
  assert.equal('caseStepResults' in buildDump({ steps: [], caseStepResults: 'bad' }), false);
});

test('redactDump：caseStepResults 的 answer/error 按值脱敏（保留解释上下文）', () => {
  const dump = buildDump({
    steps: [
      { index: 0, type: 'secret_get', target: 'demo', startedAt: 0, durationMs: 10, result: 'ok', thought: 'p@ssw0rd-very-long' },
    ],
    caseStepResults: [
      { index: 1, status: 'finished', durationMs: 10, answer: '已用密码 p@ssw0rd-very-long 登录成功', error: null },
      { index: 2, status: 'failed', durationMs: 10, answer: null, error: '凭据 p@ssw0rd-very-long 无效' },
    ],
  });
  redactDump(dump);
  assert.equal(dump.caseStepResults[0].answer, '已用密码 [REDACTED:secret_get:secret] 登录成功');
  assert.equal(dump.caseStepResults[1].error, '凭据 [REDACTED:secret_get:secret] 无效');
});

test('buildDump：caseStepResults 透传 datasets；缺省不落键', () => {
  const results = [
    { index: 0, status: 'finished', durationMs: 10, answer: '3 条', error: null, datasets: [{ name: 'hotlist', count: 3, total: 3, rows: [{ title: 'A' }] }] },
  ];
  const dump = buildDump({ steps: [], caseStepResults: results });
  assert.deepEqual(dump.caseStepResults, results);
});

test('redactDump：caseStepResults 的 datasets.rows 深遍历按值脱敏', () => {
  const dump = buildDump({
    steps: [
      { index: 0, type: 'secret_get', target: 'demo', startedAt: 0, durationMs: 10, result: 'ok', thought: 'S3cret-V4lue-Super' },
    ],
    caseStepResults: [
      { index: 1, status: 'finished', durationMs: 10, answer: null, error: null,
        datasets: [{ name: 'ds', count: 1, total: 1, rows: [{ title: 'A', note: '包含 S3cret-V4lue-Super', nested: { v: 'S3cret-V4lue-Super' } }] }] },
    ],
  });
  redactDump(dump);
  const row = dump.caseStepResults[0].datasets[0].rows[0];
  assert.equal(row.title, 'A');
  assert.equal(row.note, '包含 [REDACTED:secret_get:secret]');
  assert.equal(row.nested.v, '[REDACTED:secret_get:secret]');
});
