// 问卷示例页本地服务：伺服 test/fixtures/web-survey.html，供 web-s3-survey 用例 launch。
// 用法：node scripts/serve-survey.mjs [port]
//   缺省端口 0（随机空闲端口），启动后打印 origin URL；Ctrl+C 退出。
// 仿 test/integration-web.test.js 的 startFixtureServer：本地 http server + 静态页，不污染项目树。
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const htmlPath = join(here, '..', 'test', 'fixtures', 'web-survey.html');
const html = readFileSync(htmlPath);
const port = Number(process.argv[2] ?? 0);

const server = createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/' || path === '/index.html' || path === '/survey') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  } else {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
});

server.listen(port, '127.0.0.1', () => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  console.log(origin);
  console.error(`问卷示例页已就绪：${origin}（Ctrl+C 退出）`);
});
