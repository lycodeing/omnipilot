// 校验 docs/DESIGN.md 中所有 mermaid 代码块能否被 mermaid 官方解析器解析
// docs/ 是本地知识库、不入 git（.gitignore: docs/）：缺失时跳过校验并以 0 退出，
// 避免新克隆跑 `npm run docs:check` 直接 ENOENT；docs/ 齐全时行为不变。
// 路径锚定项目根（脚本所在目录的上一级），从任意 cwd 直跑不因相对路径崩溃。
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DESIGN_PATH = join(PROJECT_ROOT, 'docs/DESIGN.md');

if (!existsSync(DESIGN_PATH)) {
  console.warn('[warn] docs/ 未入库（docs/DESIGN.md 不存在），跳过依赖它的 1 项检查：mermaid 图表解析');
  process.exit(0);
}

const { JSDOM } = await import('jsdom');

const dom = new JSDOM('<!DOCTYPE html><body></body>', { pretendToBeVisual: true });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
});
globalThis.DOMParser = dom.window.DOMParser;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.SVGElement = dom.window.SVGElement;

const mermaid = (await import('mermaid')).default;
mermaid.initialize({ startOnLoad: false, securityLevel: 'loose' });

const md = readFileSync(DESIGN_PATH, 'utf8');
const blocks = [...md.matchAll(/```mermaid\r?\n([\s\S]*?)```/g)].map((m) => m[1]);

let bad = 0;
for (const [i, code] of blocks.entries()) {
  const head = code.trim().split('\n')[0].slice(0, 40);
  try {
    await mermaid.parse(code);
    console.log(`  OK   #${i + 1}  ${head}`);
  } catch (e) {
    bad++;
    console.log(`  FAIL #${i + 1}  ${head}`);
    console.log(`       ${String(e.message || e).split('\n').slice(0, 6).join('\n       ')}`);
  }
}
console.log(`\n共 ${blocks.length} 个图，失败 ${bad} 个`);
process.exit(bad ? 1 : 0);
