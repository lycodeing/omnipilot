#!/usr/bin/env node
// CI 门禁：在必需状态检查「test」所在 job 的最前面执行。
//
// 1) 门禁文件完整性：仅 pull_request 事件生效。PR 修改了规则集 protect-repo-config 所保护的文件
//    （.github/**、scripts/ci-gate.mjs、test/approval-policy.test.js）时失败——GitHub 规则集的
//    路径/file 规则在当前计划不可用（path_restriction 被 API 拒绝），以此作为补充防线。
//    重命名按 filename 与 previous_filename 双向检查，防止「把受保护文件移到普通目录」绕过。
// 2) 审批条件：与 approval-policy job 同一判定——PR 由仓库所有者发起、仓库所有者批准、
//    或至少 2 名有写权限的仓库成员批准，任一满足即通过。
//
// 审批判定唯一实现位于 .github/scripts/approval-policy.mjs，本脚本导入并再导出；
// 工作流在 pull_request 时从 base commit 检出并运行这两个脚本，PR 自身改动无法影响门禁逻辑。

import { execFileSync } from 'node:child_process';
import {
  evaluateApprovalPolicy,
  latestReviewStates,
  evaluatePullRequest as evaluatePullRequestApproval,
} from '../.github/scripts/approval-policy.mjs';

export { evaluateApprovalPolicy, latestReviewStates };

export const PROTECTED_PATHS = ['.github/', 'scripts/ci-gate.mjs', 'test/approval-policy.test.js'];

function isProtectedPath(name) {
  // 目录项按前缀匹配；文件项精确匹配（ci-gate.mjs.bak 不是受保护文件）
  return PROTECTED_PATHS.some((p) => (p.endsWith('/') ? name.startsWith(p) : name === p));
}

// 支持两类入参：路径字符串，或 GitHub pulls/files 返回的文件对象
// （{ filename, previous_filename }——重命名时两处都必须检查）。
export function hasProtectedChanges(files) {
  const hits = [];
  for (const file of files ?? []) {
    const names = typeof file === 'string'
      ? [file]
      : [file?.filename, file?.previous_filename].filter(Boolean).map(String);
    for (const name of names) {
      if (isProtectedPath(name) && !hits.includes(name)) hits.push(name);
    }
  }
  return hits;
}

function apiPages(path) {
  const raw = JSON.parse(execFileSync('gh', ['api', '--paginate', '--slurp', path], { encoding: 'utf8' }) || '[]');
  return Array.isArray(raw[0]) ? raw.flat() : raw;
}

export function evaluatePullRequest({ repo, owner, number }) {
  const { author, approval } = evaluatePullRequestApproval({ repo, owner, number });
  // 保留文件对象整体传入，hasProtectedChanges 才能同时检查 previous_filename。
  const files = apiPages(`repos/${repo}/pulls/${number}/files?per_page=100`);
  const protectedHits = hasProtectedChanges(files);
  return { author, protectedHits, approval };
}

async function main() {
  const event = process.env.GITHUB_EVENT_NAME ?? '';
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const owner = process.env.GITHUB_REPOSITORY_OWNER ?? '';
  const number = process.env.PR_NUMBER ?? '';
  // 保守判定：除非明确是 push 事件（main 上的直接提交 / 合并后），都要求有 PR 编号并执行门禁——
  // 事件名未注入时不能静默跳过，否则门禁形同虚设。
  if (event === 'push') {
    console.log('门禁校验跳过：push 事件（main 上的提交与合并）');
    return 0;
  }
  if (!number) {
    console.log(`::error::门禁无法判定：事件「${event || '未知'}」缺少 PR 编号`);
    return 1;
  }
  const { author, protectedHits, approval } = evaluatePullRequest({ repo, owner, number });
  console.log(`PR #${number}（作者 ${author}）`);
  if (protectedHits.length) {
    console.log(`::error::PR 修改了受保护的门禁文件：${protectedHits.join('、')}；请由仓库所有者直接修改`);
    return 1;
  }
  if (!approval.pass) {
    console.log(`::error::PR 审批门禁未通过：${approval.reason}`);
    return 1;
  }
  console.log(`✓ ${approval.reason}`);
  return 0;
}

const invokedDirectly = process.argv[1] && process.argv[1].endsWith('ci-gate.mjs');
if (invokedDirectly) process.exit(await main());
