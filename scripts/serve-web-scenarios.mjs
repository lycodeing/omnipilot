// Web 场景 fixture 统一伺服：按路径名伺服 test/fixtures/web-<场景>.html。
// 用法：node scripts/serve-web-scenarios.mjs [port]
//   缺省端口 0（随机空闲端口），启动后打印 origin URL；Ctrl+C 退出。
//   场景名即 URL 路径：/admin-crud、/shop-checkout、/auth-session、/rich-editor、/dashboard、/survey
//   根路径 / 列出全部场景入口链接。
// 仿 scripts/serve-survey.mjs：本地 http server + 静态页，不污染项目树。
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(here, '..', 'test', 'fixtures');

const SCENARIOS = {
  'admin-crud': 'web-admin-crud.html',
  'shop-checkout': 'web-shop-checkout.html',
  'auth-session': 'web-auth-session.html',
  'rich-editor': 'web-rich-editor.html',
  'dashboard': 'web-dashboard.html',
  'survey': 'web-survey.html',
  // Web 能力补齐（2026-12-31）
  'dialog': 'web-dialog.html',
  'hover': 'web-hover.html',
  'tabs': 'web-tabs.html',
  'upload': 'web-upload.html',
  'download': 'web-download.html',
  'keycombo': 'web-keycombo.html',
  'iframe': 'web-iframe.html',
  'viewport': 'web-viewport.html',
  'mock': 'web-mock.html',
  'storage': 'web-storage.html',
};

// 子页面（iframe 内嵌、下载文件等）：按路径名伺服，供 iframe fixture / 下载 fixture 使用
const SUBPAGES = {
  'inner-frame': 'web-iframe-inner.html',
  'order-detail': 'web-tabs-detail.html',
};

const port = Number(process.argv[2] ?? 0);
const pages = new Map(Object.entries(SCENARIOS).map(([name, file]) => [name, readFileSync(join(fixtureDir, file))]));
const subPages = new Map(Object.entries(SUBPAGES).map(([name, file]) => [name, readFileSync(join(fixtureDir, file))]));

const indexHtml = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>Web 场景 fixture 索引</title>
<style>body{font-family:sans-serif;max-width:640px;margin:40px auto;line-height:2}</style></head><body>
<h1>Web 场景 fixture 索引</h1><ul>
${Object.keys(SCENARIOS).map((name) => `<li><a href="/${name}">/${name}</a> — ${SCENARIOS[name]}</li>`).join('\n')}
</ul></body></html>`;

const server = createServer((req, res) => {
  const path = req.url.split('?')[0].replace(/^\/+|\/+$/g, '');
  if (!path || path === 'index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(indexHtml);
    return;
  }
  // 下载文件：report.csv（下载 fixture 的 /report.csv）
  if (path === 'report.csv') {
    res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="report.csv"' });
    res.end('日期,金额\n2026-12-25,128.5\n2026-12-26,96.2');
    return;
  }
  // mock fixture 的默认接口：未 mock 时返回 2 条订单（mock 后由 route 拦截覆盖）
  if (path === 'api/orders') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ id: 'ORD2026001', amount: 299 }, { id: 'ORD2026002', amount: 459 }]));
    return;
  }
  const html = pages.get(path) ?? subPages.get(path);
  if (!html) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`not found: ${path}\navailable: ${Object.keys(SCENARIOS).concat(Object.keys(SUBPAGES)).join(', ')}`);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});

server.listen(port, '127.0.0.1', () => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  console.log(origin);
  console.error(`Web 场景 fixture 已就绪：${origin}（Ctrl+C 退出）`);
});
