// scripts/check-doc-drift.mjs
// 文档承诺 → 代码消费者对账（评审 I5/M1 修复守护）。
// 检查项：工具数/lint 规则数/底座版本/契约文件路径。漂移即 exit 1。
// 路径锚定项目根（脚本所在目录的上一级）：从任意 cwd 直跑本脚本不得 ENOENT
// （回归门实跑复现：父目录 cwd 下 readFileSync('README.md') 崩溃 exit 1，无对账输出）。
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { EXPECTED_TOOLS } from '../src/tools/index.js';
import { ruleIds } from '../src/lint/rules.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const rootPath = (p) => join(PROJECT_ROOT, p);

const errors = [];
const readme = readFileSync(rootPath('README.md'), 'utf8');
const arch = readFileSync(rootPath('docs/ARCHITECTURE.md'), 'utf8');
const contract = readFileSync(rootPath('docs/CONTRACT-CORE.md'), 'utf8');
const design = readFileSync(rootPath('docs/DESIGN.md'), 'utf8');
const pkg = JSON.parse(readFileSync(rootPath('package.json'), 'utf8'));

// 在指定后缀词前找最近的数字（容忍空格；工具数允许可选的 agent 中间词）
function findToolCount(text) {
  const source = String(text);
  let i = 0;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch < '0' || ch > '9') { i += 1; continue; }
    let j = i;
    while (j < source.length && source.charAt(j) >= '0' && source.charAt(j) <= '9') j += 1;
    const count = Number(source.slice(i, j));
    let k = j;
    while (k < source.length && (source.charAt(k) === ' ' || source.charAt(k) === '\t')) k += 1;
    if (source.charAt(k) !== '个') { i = j; continue; }
    k += 1;
    while (k < source.length && (source.charAt(k) === ' ' || source.charAt(k) === '\t')) k += 1;
    if (source.startsWith('agent', k)) {
      k += 'agent'.length;
      while (k < source.length && (source.charAt(k) === ' ' || source.charAt(k) === '\t')) k += 1;
    }
    if (source.startsWith('工具', k)) return count;
    i = j;
  }
  return null;
}

function findRuleCount(text) {
  const source = String(text);
  let i = 0;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch < '0' || ch > '9') { i += 1; continue; }
    let j = i;
    while (j < source.length && source.charAt(j) >= '0' && source.charAt(j) <= '9') j += 1;
    const count = Number(source.slice(i, j));
    let k = j;
    while (k < source.length && (source.charAt(k) === ' ' || source.charAt(k) === '\t')) k += 1;
    if (source.startsWith('条规则', k)) return count;
    i = j;
  }
  return null;
}

// 1. 工具数
for (const [name, text] of [['README.md', readme], ['docs/ARCHITECTURE.md', arch]]) {
  const toolCount = findToolCount(text);
  if (toolCount !== null && toolCount !== EXPECTED_TOOLS.length) {
    errors.push(`${name}: 工具数 ${toolCount} ≠ 实际 ${EXPECTED_TOOLS.length}`);
  }
}
// 2. lint 规则数
const lintCount = findRuleCount(contract);
if (contract.includes('八条规则') && ruleIds.length !== 8) errors.push(`CONTRACT-CORE: lint "八条规则" ≠ 实际 ${ruleIds.length}`);
if (lintCount !== null && lintCount !== ruleIds.length) errors.push(`CONTRACT-CORE: lint 规则数 ${lintCount} ≠ 实际 ${ruleIds.length}`);
// 3. 底座版本
const piVer = pkg.dependencies['@earendil-works/pi-coding-agent'].replace(/[\^~]/, '');
const designM = /v(\d+\.\d+\.\d+)/.exec(design);
if (designM && designM[1] !== piVer) errors.push(`DESIGN.md: 底座版本 v${designM[1]} ≠ package.json ${piVer}`);
// 4. 契约文件路径
for (const m of contract.matchAll(/`src\/[\w/.-]+\.js`/g)) {
  const p = m[0].slice(1, -1);
  if (!existsSync(rootPath(p))) errors.push(`CONTRACT-CORE: 文件路径不存在 ${p}`);
}

if (errors.length) {
  console.error('文档漂移：\n' + errors.map((e) => '  - ' + e).join('\n'));
  process.exit(1);
}
console.log(`文档对账通过（工具 ${EXPECTED_TOOLS.length}，lint 规则 ${ruleIds.length}，底座 ${piVer}）`);
