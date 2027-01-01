// Web 真浏览器集成测试（设计 §6 ②层）：无模型，只依赖本机 Chrome/chromium。
// 门控：默认整体 skip；ASK_TEST_WEB=1 才真跑（仿照 integration-device.test.js 的 ASK_TEST_DEVICE 模式）。
// fixture：本地 http server + mkdtemp 静态页（不污染项目树），覆盖
// 静态文本/按钮/输入框、SPA 式 DOM 重渲染（验 identity 锚）、canvas（验 a11y 缺失）、慢加载元素（验 waitForElement）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createDevice } from '../src/device/index.js';
import { cleanupDirAsync } from './helpers/cleanup.js';

const ENABLED = process.env.ASK_TEST_WEB === '1';

// —— fixture 页：静态区 + SPA 重渲染区 + canvas + 慢加载元素 + 长页面滚动区 ——
const FIXTURE_HTML = `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>Web 集成 fixture</title>
<style>
  body { font-family: sans-serif; margin: 16px; }
  #spa-count { font-size: 20px; }
  .row { padding: 8px; border-bottom: 1px solid #ccc; }
</style>
</head>
<body>
  <h1 id="page-title">集成测试页</h1>
  <button id="btn-ok" data-testid="ok-btn">确定按钮</button>
  <button id="btn-spa" data-testid="spa-btn">重渲染</button>
  <div id="spa-zone"><span id="spa-count">计数 0</span></div>
  <input id="kw" data-testid="kw-input" type="text" placeholder="关键词" aria-label="搜索输入框">
  <input id="pwd" type="password" aria-label="密码输入框">
  <input id="steal-focus" type="text" aria-label="抢焦点框">
  <button id="btn-steal">抢焦点</button>
  <div id="tap-feedback"></div>
  <div id="hold-feedback"></div>
  <div id="drag-feedback"></div>
  <canvas id="cv" width="300" height="120"></canvas>
  <div id="slow-slot"></div>
  <button id="btn-slow-inject">注入慢元素</button>
  <div id="slow-slot-2"></div>
  <div style="height:2400px" id="spacer">
    <div class="row">中部行一</div>
    <div class="row">中部行二</div>
  </div>
  <button id="far-below" data-testid="far-btn">底部目标按钮</button>
  <script>
    // 点击反馈：改文本（树 hash 变化 → 延迟确认时下次读树可证）
    document.getElementById('btn-ok').addEventListener('click', () => {
      document.getElementById('tap-feedback').textContent = '已点击确定';
    });
    // 抢焦点：mousedown 阶段把目标框设为 readonly、另一框写入与期望相同的值并聚焦。
    // 时序抖动防护（评审实跑复现两次）：浏览器默认聚焦动作与 setTimeout(0) 抢回存在竞态，
    // 改用 focusin 同步抢回（无定时器）+ mouseup 后再抢一次，保证 inputText 的
    // click 返回后 activeElement 确定是 B 框。readonly 框不接收 insertText。
    // （验 inputText 回读校验目标位置——B 框值恰等于期望也不得误判 ok:true）
    const stealFocus = () => {
      document.getElementById('kw').readOnly = true;
      const steal = document.getElementById('steal-focus');
      steal.value = '中文输入测试';
      steal.focus();
    };
    document.getElementById('btn-steal').addEventListener('mousedown', stealFocus);
    document.getElementById('btn-steal').addEventListener('mouseup', stealFocus);
    document.getElementById('kw').addEventListener('focusin', () => {
      if (document.getElementById('kw').readOnly) stealFocus();
    });
    // 长按计时：mousedown→mouseup 间隔写入页面（验 longPress 按住时长）
    let holdStart = 0;
    document.getElementById('btn-ok').addEventListener('mousedown', () => { holdStart = performance.now(); });
    document.getElementById('btn-ok').addEventListener('mouseup', () => {
      if (holdStart) document.getElementById('hold-feedback').textContent = '按住 ' + Math.round(performance.now() - holdStart) + 'ms';
    });
    // 拖拽计时：document 级 mousedown→mouseup 间隔（验 swipe 整段手势时长，
    // 页面侧时钟不受 CDP RPC 负载影响——墙钟在整套装负载下会抬高数倍）
    let dragStart = 0;
    document.addEventListener('mousedown', () => { dragStart = performance.now(); });
    document.addEventListener('mouseup', () => {
      if (dragStart) {
        document.getElementById('drag-feedback').textContent = '拖拽 ' + Math.round(performance.now() - dragStart) + 'ms';
        dragStart = 0;
      }
    });
    // SPA 式重渲染：整块 innerHTML 重建（节点 y 微移），但 data-testid 锚不变。
    // 用 margin-top 而非 margin-left：a11y 折叠 generic 的 box 取容器 rect（全宽），
    // 行内水平位移不改容器 box；垂直位移才会推动后续布局 → bounds 硬变可断言。
    let count = 0;
    document.getElementById('btn-spa').addEventListener('click', () => {
      count++;
      const zone = document.getElementById('spa-zone');
      zone.innerHTML = '<span id="spa-count" data-testid="spa-count" style="display:inline-block;margin-top:' + (count * 4) + 'px">计数 ' + count + '</span>';
    });
    // 慢加载元素：1.2s 后插入（验 waitForElement 确定性轮询）
    setTimeout(() => {
      const el = document.createElement('div');
      el.id = 'slow-el';
      el.setAttribute('data-testid', 'slow-target');
      el.textContent = '慢加载完成';
      document.getElementById('slow-slot').appendChild(el);
    }, 1200);
    // 二次慢加载：点击按钮后 2s 注入（launch 观察窗 1.8s 不影响此计时器，墙钟下限可断言）
    document.getElementById('btn-slow-inject').addEventListener('click', () => {
      setTimeout(() => {
        const el = document.createElement('div');
        el.id = 'slow-el-2';
        el.textContent = '二次慢加载完成';
        document.getElementById('slow-slot-2').appendChild(el);
      }, 2000);
    });
    // canvas 画点东西（a11y 树里不应出现 canvas 内容节点）
    const ctx = document.getElementById('cv').getContext('2d');
    ctx.fillStyle = '#36c';
    ctx.fillRect(10, 10, 120, 60);
  </script>
</body>
</html>`;

async function startFixtureServer() {
  const dir = mkdtempSync(join(tmpdir(), 'ask-web-it-'));
  writeFileSync(join(dir, 'index.html'), FIXTURE_HTML, 'utf8');
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/' || path === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(readFileSync(join(dir, 'index.html')));
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { dir, origin, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function withWeb(t, fn) {
  const fixture = await startFixtureServer();
  t.after(() => cleanupDirAsync(fixture.dir));
  const device = await createDevice({ platform: 'web' });
  try {
    const launched = await device.launch(fixture.origin);
    assert.equal(launched.ok, true, `launch fixture 失败: ${launched.error ?? ''}`);
    return await fn(device, fixture);
  } finally {
    await device.close();
    await fixture.close();
  }
}

// —— Web 能力补齐（2026-12-31）集成 fixture：dialog/hover/iframe/下载/多标签/上传/组合键 ——
// 与主 fixture 分离，避免污染既有断言；由 startCapabilitiesServer 独立伺服。
const CAP_FIXTURE_HTML = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>能力集成页</title>
<style>body{margin:0;font-family:sans-serif} #hover-menu{display:none}</style></head>
<body>
  <h1>能力集成页</h1>
  <button id="confirm-btn" onclick="document.getElementById('out').textContent='confirm='+confirm('确定删除？')">弹 confirm</button>
  <button id="prompt-btn" onclick="document.getElementById('out').textContent='prompt='+prompt('请输入名称：','默认名')">弹 prompt</button>
  <div id="out">未操作</div>
  <div id="hover-host"><button id="hover-btn">悬停我</button><div id="hover-menu"><button>编辑</button><button>删除</button></div></div>
  <a id="dl-link" href="/download.txt" download>下载报表</a>
  <a id="newtab-link" href="/newtab" target="_blank">新标签页</a>
  <input id="combo-input" value="hello world" aria-label="组合键输入框">
  <input type="file" id="file-input" aria-label="选择附件" multiple>
  <div id="file-list">未选择文件</div>
  <iframe id="inner-frame" src="/inner" style="position:absolute;left:700px;top:400px;width:400px;height:200px;border:0" title="内嵌表单"></iframe>
  <script>
    document.getElementById('hover-btn').addEventListener('mouseenter', () => { document.getElementById('hover-menu').style.display = 'block'; });
    document.getElementById('hover-btn').addEventListener('mouseleave', () => { document.getElementById('hover-menu').style.display = 'none'; });
    document.getElementById('file-input').addEventListener('change', (e) => {
      document.getElementById('file-list').textContent = '已选择：' + Array.from(e.target.files).map((f) => f.name).join(',');
    });
  </script>
</body></html>`;

const CAP_INNER_HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>内嵌表单</title></head>
<body style="margin:0;padding:10px">
  <h2>内嵌表单</h2>
  <input id="inner-input" placeholder="内嵌输入框" aria-label="内嵌输入框" style="width:200px;height:32px">
  <button id="inner-btn" style="width:100px;height:32px" onclick="this.textContent='已点内嵌'">内嵌按钮</button>
</body></html>`;

const CAP_NEWTAB_HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>新标签页</title></head>
<body><h1>新标签页</h1><button>新页按钮</button></body></html>`;

async function startCapabilitiesServer() {
  const dir = mkdtempSync(join(tmpdir(), 'ask-web-cap-'));
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/download.txt') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="export.txt"' });
      res.end('导出内容');
      return;
    }
    if (path === '/newtab') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(CAP_NEWTAB_HTML);
      return;
    }
    if (path === '/inner') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(CAP_INNER_HTML);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(CAP_FIXTURE_HTML);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { dir, origin, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function withCapWeb(t, fn) {
  const fixture = await startCapabilitiesServer();
  t.after(() => cleanupDirAsync(fixture.dir));
  const device = await createDevice({ platform: 'web' });
  try {
    const launched = await device.launch(fixture.origin + '/');
    assert.equal(launched.ok, true, `launch cap fixture 失败: ${launched.error ?? ''}`);
    return await fn(device, fixture);
  } finally {
    await device.close();
    await fixture.close();
  }
}

test('web 能力：dialog 策略 accept/dismiss/promptText（策略窗口，先设后触发）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withCapWeb(t, async (d) => {
    const confirmBtn = await d.locate('弹 confirm');
    assert.equal(confirmBtn.ok, true);
    // accept
    assert.deepEqual(await d.dialogPolicy({ action: 'accept' }), { ok: true, policy: { action: 'accept', promptText: null } });
    await d.tap(confirmBtn.bounds);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await d.getPage().evaluate(() => document.getElementById('out').textContent), 'confirm=true');
    // dismiss
    await d.dialogPolicy({ action: 'dismiss' });
    await d.tap(confirmBtn.bounds);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await d.getPage().evaluate(() => document.getElementById('out').textContent), 'confirm=false');
    // prompt accept with text
    await d.dialogPolicy({ action: 'accept', promptText: '新名字' });
    const promptBtn = await d.locate('弹 prompt');
    await d.tap(promptBtn.bounds);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await d.getPage().evaluate(() => document.getElementById('out').textContent), 'prompt=新名字');
    const records = await d.listDialogs();
    assert.ok(records.dialogs.some((x) => x.type === 'confirm' && x.handled === 'accept'));
    assert.ok(records.dialogs.some((x) => x.type === 'prompt' && x.handled === 'accept'));
  });
});

test('web 能力：hover 悬停后菜单进树（隐藏子树不计入容器文本）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withCapWeb(t, async (d) => {
    const before = JSON.stringify((await d.dumpTree({ fresh: true })).nodes);
    assert.ok(!before.includes('删除'), 'hover 前隐藏菜单不应出现在树里');
    const host = await d.locate('悬停我');
    assert.equal(host.ok, true);
    const hovered = await d.hover(host.bounds);
    assert.equal(hovered.ok, true);
    const after = JSON.stringify((await d.dumpTree({ fresh: true })).nodes);
    assert.ok(after.includes('删除'), 'hover 后菜单应进树');
    const del = await d.locate('删除');
    assert.equal(del.ok, true);
  });
});

test('web 能力：组合键 ctrl+a 全选 + insertText 替换', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withCapWeb(t, async (d) => {
    const input = await d.locate('组合键输入框');
    assert.equal(input.ok, true);
    await d.tap(input.bounds);
    const r = await d.key('a', { modifiers: ['ctrl'] });
    assert.equal(r.ok, true);
    await d.getPage().keyboard.insertText('替换文本');
    assert.equal(await d.getPage().evaluate(() => document.getElementById('combo-input').value), '替换文本');
  });
});

test('web 能力：iframe 内节点 bounds 换算主文档坐标并可点击', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withCapWeb(t, async (d) => {
    const innerBtn = await d.locate('内嵌按钮');
    assert.equal(innerBtn.ok, true, `iframe 内按钮定位失败: ${innerBtn.error}`);
    // iframe 在 (700,400)，按钮相对 iframe 约 (10,~80) → 主文档坐标 x>700
    assert.ok(innerBtn.bounds[0] >= 700, `bounds 应为换算后的主文档坐标（实际 ${innerBtn.bounds}）`);
    await d.tap(innerBtn.bounds);
    await new Promise((r) => setTimeout(r, 200));
    const frame = d.getPage().frames().find((f) => f.url().endsWith('/inner'));
    assert.equal(await frame.evaluate(() => document.getElementById('inner-btn').textContent), '已点内嵌');
    const frames = await d.listFrames();
    assert.ok(frames.ok && frames.frames.length >= 2, 'listFrames 应列出主文档 + iframe');
  });
});

test('web 能力：下载 wait/list/save（acceptDownloads）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withCapWeb(t, async (d, fixture) => {
    const link = await d.locate('下载报表');
    assert.equal(link.ok, true);
    await d.tap(link.bounds);
    const wd = await d.waitForDownload({ timeoutMs: 5000 });
    assert.equal(wd.ok, true, `等待下载失败: ${wd.error}`);
    assert.equal(wd.fileName, 'export.txt');
    assert.ok(wd.size > 0);
    const dest = join(fixture.dir, 'saved.txt');
    const saved = await d.saveDownload(dest);
    assert.equal(saved.ok, true);
    assert.equal(readFileSync(dest, 'utf8'), '导出内容');
    const listed = await d.listDownloads();
    assert.ok(listed.downloads.length >= 1);
  });
});

test('web 能力：多标签 list/activate/close', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withCapWeb(t, async (d) => {
    const before = await d.listPages();
    assert.equal(before.pages.length, 1);
    const link = await d.locate('新标签页');
    await d.tap(link.bounds);
    await new Promise((r) => setTimeout(r, 800));
    const after = await d.listPages();
    assert.equal(after.pages.length, 2, `应出现两个标签: ${JSON.stringify(after.pages)}`);
    assert.ok(after.pages[1].url.endsWith('/newtab'));
    const act = await d.activatePage(1);
    assert.equal(act.ok, true);
    assert.equal((await d.listPages()).pages.find((p) => p.active).index, 1);
    const closed = await d.closePage(1);
    assert.equal(closed.ok, true);
    assert.equal((await d.listPages()).pages.length, 1);
  });
});

test('web 能力：upload 设置文件（路径约束 + 页面反馈）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withCapWeb(t, async (d, fixture) => {
    const filePath = join(fixture.dir, 'upload.txt');
    writeFileSync(filePath, '上传内容', 'utf8');
    // 门面直接调用（工具层路径约束在 tools 单测覆盖）：fixture 目录作为 allowRoots 需显式传
    const toolDevice = await createDevice({ platform: 'web', uploadAllowRoots: [fixture.dir] });
    try {
      await toolDevice.launch(fixture.origin + '/');
      const r = await toolDevice.uploadFile('id=file-input', filePath);
      assert.equal(r.ok, true, `上传失败: ${r.error}`);
      await new Promise((res) => setTimeout(res, 200));
      const text = await toolDevice.getPage().evaluate(() => document.getElementById('file-list').textContent);
      assert.match(text, /upload\.txt/);
    } finally { await toolDevice.close(); }
  });
});

test('web：launch/foreground/screenSize（viewport 1280×800）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d, fixture) => {
    assert.deepEqual(await d.screenSize(), { w: 1280, h: 800 });
    const fg = await d.foreground();
    assert.equal(fg.package, fixture.origin);
    assert.equal(fg.activity, '/');
    assert.equal(fg.resumedActivity, `${fixture.origin}/`);
    assert.equal(await d.processAlive(), true);
    const crash = await d.assertNoCrash(fixture.origin);
    assert.equal(crash.ok, true);
  });
});

test('web：screencap 返回 PNG 且 size=viewport', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const { buffer, size } = await d.screencap();
    assert.equal(buffer.subarray(1, 4).toString('latin1'), 'PNG');
    assert.ok(buffer.length > 1000);
    assert.deepEqual(size, { w: 1280, h: 800 });
  });
});

test('web：同页面重复 dump 三次 hash 一致（§16.2 回归点）+ 缓存命中/置脏', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const h1 = (await d.dumpTree({ fresh: true })).hash;
    const h2 = (await d.dumpTree({ fresh: true })).hash;
    const h3 = (await d.dumpTree({ fresh: true })).hash;
    assert.equal(h1, h2);
    assert.equal(h2, h3);
    const hit = await d.dumpTree();
    assert.equal(hit.fromCache, true);
    d.markDirty();
    assert.equal((await d.dumpTree()).fromCache, false);
    const stats = d.cacheStats();
    assert.ok(stats.hits >= 1 && stats.dumps >= 3);
  });
});

test('web：dumpTree P95 < 500ms（设计 §3.2 性能预算，预热后 10 次采样）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    // 预热：首次 ariaSnapshotJSON 含 injected script 冷启动（实测 ~120ms），
    // 偶发 GC/合成器停顿会打高个别样本；P95 口径按稳态采样（先跑 3 次不计入）
    for (let i = 0; i < 3; i++) await d.dumpTree({ fresh: true });
    const samples = [];
    for (let i = 0; i < 10; i++) {
      const startedAt = Date.now();
      await d.dumpTree({ fresh: true });
      samples.push(Date.now() - startedAt);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
    assert.ok(p95 < 500, `dumpTree P95=${p95}ms 超 500ms 预算（样本: ${samples.join(',')}）`);
  });
});

test('web：locate 策略链（exact_text/resourceId/class+index）与 readText', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const byText = await d.locate('确定按钮');
    assert.equal(byText.ok, true);
    assert.equal(byText.strategy, 'exact_text');
    assert.ok(byText.bounds[2] > byText.bounds[0]);
    const byId = await d.locate('id=btn-ok');
    assert.equal(byId.ok, true);
    assert.equal(byId.strategy, 'resource_id');
    assert.deepEqual(byId.bounds, byText.bounds);
    const byClass = await d.locate('class=web.button#index=0');
    assert.equal(byClass.ok, true);
    assert.equal(byClass.strategy, 'class_index');
    // 评审修复回归：resourceId=（工具层向模型承诺的前缀）与 id= 全链一致命中
    const byCamel = await d.locate('resourceId=btn-ok');
    assert.equal(byCamel.ok, true);
    assert.equal(byCamel.strategy, 'resource_id');
    assert.deepEqual(byCamel.bounds, byText.bounds);
    const readCamel = await d.readText('resourceId=page-title');
    assert.equal(readCamel.ok, true);
    // 共享 matchSelector 对 resource_id 命中返回 value=resourceId（locate.js:475 Android 同口径）
    assert.equal(readCamel.value, 'page-title');
    const waitCamel = await d.waitForElement('resourceId=btn-ok', { timeoutMs: 2000 });
    assert.equal(waitCamel.appeared, true);
    const waitAnyCamel = await d.waitForAnyElement(['resourceId=不存在', 'resourceId=btn-ok'], { timeoutMs: 2000 });
    assert.equal(waitAnyCamel.appeared, true);
    const read = await d.readText('text=集成测试页');
    assert.deepEqual(read, { ok: true, value: '集成测试页', error: null });
    // hint 复用（§5.0.5 R2）：bounds+identity 命中走 cache 策略
    const hinted = await d.locate('确定按钮', { hintBounds: byText.bounds, hintIdentity: byText.identity });
    assert.equal(hinted.ok, true);
    assert.equal(hinted.strategy, 'cache');
  });
});

test('web：tap 点击按钮触发页面反馈（延迟确认：下次读树比对 hash，§5.4.3）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const located = await d.locate('确定按钮');
    assert.equal(located.ok, true);
    const beforeHash = await d.screenDiffHash();
    const tapped = await d.tap(located.bounds);
    assert.equal(tapped.ok, true);
    assert.equal(tapped.changed, undefined, 'tap 不做即时验证（延迟确认）');
    // 下一次读树同时完成「确认上一步」与读取反馈
    const afterHash = await d.screenDiffHash();
    assert.notEqual(afterHash, beforeHash);
    const feedback = await d.readText('text=已点击确定');
    assert.equal(feedback.ok, true);
  });
});

test('web：longPress 按住时长生效（页面计时 ≥ durationMs）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const located = await d.locate('id=btn-ok');
    assert.equal(located.ok, true);
    const startedAt = Date.now();
    const result = await d.longPress(located.bounds, 600);
    const elapsed = Date.now() - startedAt;
    assert.equal(result.ok, true);
    assert.ok(elapsed >= 550, `长按实际耗时 ${elapsed}ms 应 ≥600ms 量级`);
    // 页面侧 mousedown→mouseup 间隔验证（fixture 记录按住时长）
    const held = await d.readText('text*=按住');
    assert.equal(held.ok, true);
    const ms = Number(/按住 (\d+)ms/.exec(held.value)?.[1] ?? 0);
    assert.ok(ms >= 550, `页面记录按住时长 ${ms}ms 应 ≥550ms`);
  });
});

test('web：swipe 拖拽整段手势时长 ≈ durationMs（页面侧计时，抗 RPC 负载）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const result = await d.swipe('bottom', 'top', { durationMs: 400 });
    assert.equal(result.ok, true);
    // 页面侧 mousedown→mouseup 间隔（performance.now，浏览器内时钟）：
    // 分步延时凑足整段时长语义。不用墙钟上界——每步 move+waitForTimeout 各一次
    // CDP 串行往返（~26 次 RPC），整套装负载下 RPC 延迟抬高会使墙钟穿透数倍余量
    // （评审实跑 2133ms），页面侧计时只反映真实按住时长，不受 driver 往返负载影响。
    const drag = await d.readText('text*=拖拽');
    assert.equal(drag.ok, true, '页面应记录拖拽时长');
    const ms = Number(/拖拽 (\d+)ms/.exec(drag.value)?.[1] ?? 0);
    assert.ok(ms >= 380, `页面记录手势时长 ${ms}ms 应 ≈400ms（整段时长语义）`);
    assert.ok(ms < 1200, `页面记录手势时长 ${ms}ms 不应远超 durationMs（分步延时总和=400ms）`);
  });
});

test('web：inputText 中文输入回读一致（DOM value 口径）+ 输入后树 hash 必变', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const located = await d.locate('id=kw');
    assert.equal(located.ok, true);
    // 评审修复回归：aria-label 输入框（name 恒为标签）输入前后 screenDiffHash 必须变化
    // ——text=DOM value 参与映射，否则 screen_diff 报 changed:false、waitIdle 立即判稳
    const beforeHash = await d.screenDiffHash();
    const result = await d.inputText(located.bounds, '中文输入测试');
    assert.deepEqual({ ok: result.ok, readBack: result.readBack }, { ok: true, readBack: '中文输入测试' });
    const afterHash = await d.screenDiffHash();
    assert.notEqual(afterHash, beforeHash, '输入后树 hash 必变（value 进映射）');
    // 树中可直接读到输入值（text=value 语义）
    const read = await d.readText('text=中文输入测试');
    assert.equal(read.ok, true);
    // 二次输入默认清空（clear=true）：全选清空后 insertText
    const second = await d.inputText(located.bounds, '第二次');
    assert.deepEqual({ ok: second.ok, readBack: second.readBack }, { ok: true, readBack: '第二次' });
    const thirdHash = await d.screenDiffHash();
    assert.notEqual(thirdHash, afterHash, '二次输入后 hash 再变');
  });
});

test('web：inputText 焦点被抢（B 框值恰等于期望）不得误判 ok:true，且已置脏', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    // 先触发抢焦点脚本：kw 设 readonly + steal-focus 聚焦并写入『中文输入测试』
    const stealBtn = await d.locate('id=btn-steal');
    assert.equal(stealBtn.ok, true);
    await d.tap(stealBtn.bounds);
    await d.dumpTree({ fresh: true }); // 确认页面状态后再取基线
    const beforePeek = d.cachePeek();
    assert.ok(beforePeek, '前置：缓存 fresh');
    // 对 kw 输入相同期望文本：click 落在 readonly 框不转移焦点，activeElement 仍是 B 框
    const kw = await d.locate('id=kw');
    assert.equal(kw.ok, true);
    const result = await d.inputText(kw.bounds, '中文输入测试');
    assert.equal(result.ok, false, 'B 框值恰等于期望也不得误判成功');
    assert.match(result.error, /焦点已不在目标输入框|回读失败/);
    // R1：动作已发出 → 即使 ok:false 也置脏
    assert.equal(d.cachePeek(), null, 'ok:false 仍须置脏（click 已发出）');
  });
});

test('web：inputText 密码框回读脱敏（掩码等长，不落明文）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const located = await d.locate('id=pwd');
    assert.equal(located.ok, true);
    const result = await d.inputText(located.bounds, '秘密123');
    assert.equal(result.ok, true);
    assert.equal(result.readBack, '•••••'); // 等长掩码
    assert.ok(!result.readBack.includes('秘密'));
  });
});

test('web：scroll 内容语义（down=前进）+ scrollUntil 找到屏外元素', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const scrolled = await d.scroll('down', { max: 3 });
    assert.ok(scrolled.scrolls >= 1);
    assert.equal(scrolled.changed, true);
    // scrollUntil：底部目标按钮初始在屏外（y≈2500 > 800）
    const until = await d.scrollUntil('text=底部目标按钮', { direction: 'down', max: 12, distancePct: 30 });
    assert.equal(until.found, true, `scrollUntil 未找到: ${JSON.stringify(until)}`);
    assert.ok(until.scrolls >= 1);
    const located = await d.locate('text=底部目标按钮');
    assert.equal(located.ok, true);
    assert.ok(located.center[1] <= 800, '找到后目标应在屏内');
    // up 回滚
    const up = await d.scroll('up', { max: 3 });
    assert.equal(up.changed, true);
    // 评审修复回归：scrollUntil 也认 resourceId=（与 locate/waitFor 同一 DSL 口径）
    const untilCamel = await d.scrollUntil('resourceId=far-below', { direction: 'down', max: 12, distancePct: 30 });
    assert.equal(untilCamel.found, true, `scrollUntil resourceId= 未找到: ${JSON.stringify(untilCamel)}`);
  });
});

test('web：waitForElement 慢加载元素（确定性树轮询，非即时命中）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    // launch 含 1.8s 重定向观察窗（S1 复盘新增），慢加载元素（1.2s）可能已出现——
    // 不再断言墙钟下限（那是 fixture 时序巧合，非 waitFor 语义）；
    // 语义断言：appeared=true + 一个确定不存在的目标必须等满预算才返回。
    const result = await d.waitForElement('text=慢加载完成', { timeoutMs: 8000, intervalMs: 100 });
    assert.equal(result.appeared, true);
    assert.equal(result.inWebView, false);
    // 多 selector 任一命中
    const any = await d.waitForAnyElement(['text=不存在甲', 'text=慢加载完成'], { timeoutMs: 2000 });
    assert.equal(any.appeared, true);
    // 超时不抛错，且确实等满预算（轮询语义，非即时返回）
    const missStartedAt = Date.now();
    const miss = await d.waitForElement('text=永远不出现', { timeoutMs: 500, intervalMs: 100 });
    assert.equal(miss.appeared, false);
    assert.ok(Date.now() - missStartedAt >= 450, '未命中须等满 timeoutMs 量级');
  });
});

test('web：waitForElement 真慢加载（页面内注入 2s 延迟元素，墙钟下限可断言）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d, fixture) => {
    // 已加载页面上二次导航同 URL 会重置 fixture 计时器，但 launch 观察窗（1.8s）
    // 长于原 1.2s 慢加载——改由页面内按钮触发新的 2s 延迟注入（不经过 launch）。
    const injectBtn = await d.locate('id=btn-slow-inject');
    assert.equal(injectBtn.ok, true);
    await d.tap(injectBtn.bounds);
    const startedAt = Date.now();
    const result = await d.waitForElement('text=二次慢加载完成', { timeoutMs: 9000, intervalMs: 100 });
    assert.equal(result.appeared, true);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 1500, `应真实等待 2s 延迟注入（实际 ${elapsed}ms）`);
    assert.ok(elapsed < 9000);
    void fixture;
  });
});

test('web：waitIdle 静态页稳定判定', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const result = await d.waitIdle({ quiet: 2, intervalMs: 50, timeoutMs: 5000 });
    assert.equal(result.stable, true);
    assert.ok(result.dumps >= 2);
  });
});

test('web：SPA 重渲染 identity 锚（bounds 硬变 resourceId 不变，hint miss 后策略链命中）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    // 先点一次重渲染，让 spa-count 带上 data-testid 锚
    const btn = await d.locate('id=btn-spa');
    assert.equal(btn.ok, true);
    await d.tap(btn.bounds);
    const first = await d.locate('id=spa-count');
    assert.equal(first.ok, true);
    assert.equal(first.strategy, 'resource_id');
    // 再点两次：innerHTML 重建 + margin-top 垂直位移（count*4 → 4,8,12px）推动容器 box 变化 → bounds 必变
    await d.tap(btn.bounds);
    await d.tap(btn.bounds);
    const second = await d.locate('id=spa-count');
    assert.equal(second.ok, true);
    assert.equal(second.identity.resourceId, 'spa-count'); // identity 锚稳定（§4.2）
    // 硬断言：重渲染确实移动了 bounds（否则本用例证明不了 hint miss 路径）
    assert.notDeepEqual(second.bounds, first.bounds, 'SPA 重渲染后 bounds 应变化（margin-top 垂直位移）');
    // hint 用旧 bounds：bounds 全等约束必 miss → 走正常策略链 resource_id 命中（已知局限如实测）
    const hinted = await d.locate('id=spa-count', { hintBounds: first.bounds, hintIdentity: first.identity });
    assert.equal(hinted.ok, true);
    assert.equal(hinted.strategy, 'resource_id', 'bounds 已变，hint 不得走 cache，须策略链命中');
    // 文本随重渲染更新
    const read = await d.readText('text*=计数');
    assert.equal(read.ok, true);
    assert.match(read.value, /计数 \d+/);
  });
});

test('web：canvas 无 a11y 节点（树里没有就是没有，VLM 兜底前提）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const { nodes } = await d.dumpTree({ fresh: true });
    const flat = (function walk(list, out = []) {
      for (const n of list ?? []) { out.push(n); walk(n.children, out); }
      return out;
    })(nodes);
    assert.ok(!flat.some((n) => /canvas/i.test(n.cls)), 'canvas 不应出现在 a11y 树');
    // 无 vlm 注入时 locate canvas 区域描述 → MISS 带候选（不抛错）
    const miss = await d.locate('蓝色画布方块');
    assert.equal(miss.ok, false);
    assert.ok(Array.isArray(miss.candidates));
  });
});

test('web：key enter/back 与 terminate→launch 复用句柄', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d, fixture) => {
    assert.equal((await d.key('enter')).ok, true);
    assert.equal((await d.key('home')).ok, false);
    assert.equal((await d.key('recent')).ok, false);
    // 导航到第二页再 back
    assert.equal((await d.launch(`${fixture.origin}/index.html`)).ok, true);
    assert.equal((await d.key('back')).ok, true);
    // terminate → about:blank，句柄仍有效
    assert.equal((await d.terminate()).ok, true);
    const fg = await d.foreground();
    assert.equal(fg.package, null);
    assert.equal(await d.processAlive(), true);
    assert.equal((await d.launch(fixture.origin)).ok, true);
    assert.equal((await d.foreground()).package, fixture.origin);
  });
});

test('web：dumpToFile 落 UiNode[] JSON 取证', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const dir = mkdtempSync(join(tmpdir(), 'ask-web-dump-'));
    t.after(() => cleanupDirAsync(dir));
    const p = join(dir, 'ui_dump.json');
    const returned = await d.dumpToFile(p);
    assert.equal(returned, p);
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    assert.match(parsed.hash, /^[0-9a-f]{16}$/);
    assert.ok(Array.isArray(parsed.nodes) && parsed.nodes.length > 0);
    assert.ok(parsed.nodes.some((n) => String(n.cls).startsWith('web.')));
  });
});

test('web：降级口径（netSetProfile ok:false / netStatus {profile:"unknown"} / tapEachRow 响亮报错）', async (t) => {
  if (!ENABLED) return t.skip('需要浏览器：设置 ASK_TEST_WEB=1');
  await withWeb(t, async (d) => {
    const net = await d.netSetProfile('weak-2g');
    assert.equal(net.ok, false);
    assert.match(net.error, /暂不支持弱网档位/);
    assert.deepEqual(await d.netStatus(), { profile: 'unknown' }); // 守契约形状，与 Android 无 net 设备同口径
    await assert.rejects(() => d.tapEachRow({}), /暂不支持 tapEachRow/);
  });
});