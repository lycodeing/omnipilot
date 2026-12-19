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
const pkg = JSON.parse(readFileSync(rootPath('package.json'), 'utf8'));

// docs/ 是本地知识库、不入 git（.gitignore: docs/）。新克隆没有 docs/ 时，跳过依赖它的检查
// 并以 0 退出；docs/ 齐全时行为与既有版本一致（含成功输出原文）。
const DOC_FILES = {
  arch: 'docs/ARCHITECTURE.md',
  contract: 'docs/CONTRACT-CORE.md',
  design: 'docs/DESIGN.md',
};
const missingDocs = Object.values(DOC_FILES).filter((p) => !existsSync(rootPath(p)));
const readDoc = (p) => (missingDocs.includes(p) ? null : readFileSync(rootPath(p), 'utf8'));
const arch = readDoc(DOC_FILES.arch);
const contract = readDoc(DOC_FILES.contract);
const design = readDoc(DOC_FILES.design);
const skipped = [];

// 在给定标记序列前的最近数字（容忍空格；agent 为可选中间词）。markers 按顺序匹配。
function findCountBefore(text, markers) {
  const source = String(text);
  let i = 0;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch < '0' || ch > '9') { i += 1; continue; }
    let j = i;
    while (j < source.length && source.charAt(j) >= '0' && source.charAt(j) <= '9') j += 1;
    const count = Number(source.slice(i, j));
    let k = j;
    const skipSpaces = () => {
      while (k < source.length && (source.charAt(k) === ' ' || source.charAt(k) === '\t')) k += 1;
    };
    skipSpaces();
    let matched = true;
    for (const marker of markers) {
      if (marker.optional) {
        if (source.startsWith(marker.text, k)) {
          k += marker.text.length;
          skipSpaces();
        }
        continue;
      }
      if (!source.startsWith(marker.text, k)) { matched = false; break; }
      k += marker.text.length;
      skipSpaces();
    }
    if (matched) return count;
    i = j;
  }
  return null;
}

// 1. 工具数（README 恒检查；ARCHITECTURE 依赖 docs/）
const toolTargets = [['README.md', readme]];
if (arch !== null) toolTargets.push([DOC_FILES.arch, arch]);
else skipped.push('ARCHITECTURE 工具数');
for (const [name, text] of toolTargets) {
  const toolCount = findCountBefore(text, [{ text: '个' }, { text: 'agent', optional: true }, { text: '工具' }]);
  if (toolCount !== null && toolCount !== EXPECTED_TOOLS.length) {
    errors.push(`${name}: 工具数 ${toolCount} ≠ 实际 ${EXPECTED_TOOLS.length}`);
  }
}
// 2. lint 规则数
if (contract !== null) {
  const lintCount = findCountBefore(contract, [{ text: '条规则' }]);
  if (contract.includes('八条规则') && ruleIds.length !== 8) errors.push(`CONTRACT-CORE: lint "八条规则" ≠ 实际 ${ruleIds.length}`);
  if (lintCount !== null && lintCount !== ruleIds.length) errors.push(`CONTRACT-CORE: lint 规则数 ${lintCount} ≠ 实际 ${ruleIds.length}`);
} else {
  skipped.push('lint 规则数');
}
// 3. 底座版本
const piVer = pkg.dependencies['@earendil-works/pi-coding-agent'].replace(/[\^~]/, '');
if (design !== null) {
  const designM = /v(\d+\.\d+\.\d+)/.exec(design);
  if (designM && designM[1] !== piVer) errors.push(`DESIGN.md: 底座版本 v${designM[1]} ≠ package.json ${piVer}`);
} else {
  skipped.push('底座版本');
}
// 4. 契约文件路径
if (contract !== null) {
  for (const m of contract.matchAll(/`src\/[\w/.-]+\.js`/g)) {
    const p = m[0].slice(1, -1);
    if (!existsSync(rootPath(p))) errors.push(`CONTRACT-CORE: 文件路径不存在 ${p}`);
  }
} else {
  skipped.push('契约文件路径');
}

if (missingDocs.length) {
  console.warn(`[warn] docs/ 未入库（缺失 ${missingDocs.join('、')}），跳过依赖它的 ${skipped.length} 项检查：${skipped.join('、')}`);
}

if (errors.length) {
  console.error('文档漂移：\n' + errors.map((e) => '  - ' + e).join('\n'));
  process.exit(1);
}
if (missingDocs.length) {
  console.log(`文档对账部分通过（README 工具 ${EXPECTED_TOOLS.length}；docs/ 缺失，已跳过 ${skipped.length} 项检查）`);
  process.exit(0);
}
console.log(`文档对账通过（工具 ${EXPECTED_TOOLS.length}，lint 规则 ${ruleIds.length}，底座 ${piVer}）`);
