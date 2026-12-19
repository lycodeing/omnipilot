#!/usr/bin/env node
// CI 门禁：在必需状态检查「test」所在 job 的最前面执行。
//
// 1) 门禁文件完整性：仅 pull_request 事件生效。PR 修改了规则集 protect-repo-config 所保护的文件
//    （.github/**、scripts/ci-gate.mjs、test/approval-policy.test.js）时失败——GitHub 规则集的
//    路径/file 规则在当前计划不可用（path_restriction 被 API 拒绝），以此作为补充防线。
// 2) 审批条件：与 approval-policy job 同一判定——PR 由仓库所有者发起、仓库所有者批准、
//    或至少 2 名有写权限的仓库成员批准，任一满足即通过。
//
// 判定逻辑与 .github/scripts/approval-policy.mjs 保持一致（后者保留为单元测试对象）。

import { execFileSync } from 'node:child_process';

export const PROTECTED_PATHS = ['.github/', 'scripts/ci-gate.mjs', 'test/approval-policy.test.js'];
const EFFECTIVE_STATES = ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'];

export function hasProtectedChanges(files) {
  return (files ?? []).filter((file) => {
    const name = String(file);
    // 目录项按前缀匹配；文件项精确匹配（ci-gate.mjs.bak 不是受保护文件）
    return PROTECTED_PATHS.some((p) => (p.endsWith('/') ? name.startsWith(p) : name === p));
  });
}

export function latestReviewStates(reviews) {
  const sorted = [...(reviews ?? [])].sort((a, b) =>
    String(a?.submitted_at ?? '').localeCompare(String(b?.submitted_at ?? '')));
  const latest = new Map();
  for (const review of sorted) {
    const login = review?.user?.login;
    if (!login || !EFFECTIVE_STATES.includes(review.state)) continue;
    latest.set(login.toLowerCase(), {
      login,
      state: review.state,
      association: String(review.author_association ?? '').toUpperCase(),
    });
  }
  return latest;
}

export function evaluateApprovalPolicy({ owner, prAuthor, reviews = [], members = null }) {
  const ownerLogin = String(owner ?? '').toLowerCase();
  const authorLogin = String(prAuthor ?? '').toLowerCase();
  if (authorLogin && authorLogin === ownerLogin) {
    return { pass: true, reason: `PR 由仓库所有者（${owner}）发起，视为作者同意` };
  }
  const latest = latestReviewStates(reviews);
  const memberSet = Array.isArray(members) ? new Set(members.map((login) => String(login).toLowerCase())) : null;
  const isMember = (entry) => {
    if (entry.login.toLowerCase() === ownerLogin) return true;
    return memberSet
      ? memberSet.has(entry.login.toLowerCase())
      : ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(entry.association);
  };
  const approved = [...latest.values()].filter((entry) =>
    entry.state === 'APPROVED' && entry.login.toLowerCase() !== authorLogin && isMember(entry));
  const approvedNames = approved.map((entry) => entry.login);
  if (approvedNames.some((login) => login.toLowerCase() === ownerLogin)) {
    return { pass: true, reason: `仓库所有者（${owner}）已批准` };
  }
  const memberApprovals = approvedNames.filter((login) => login.toLowerCase() !== ownerLogin);
  if (memberApprovals.length >= 2) {
    return { pass: true, reason: `已有 ${memberApprovals.length} 名有写权限的仓库成员批准（${memberApprovals.join('、')}）` };
  }
  const detail = memberApprovals.length
    ? `当前有效批准：${memberApprovals.join('、')}（还需 1 名成员，或仓库所有者批准）`
    : '当前无有效批准';
  return {
    pass: false,
    reason: `需要仓库所有者（${owner}）批准，或至少 2 名有写权限的仓库成员批准；${detail}`,
  };
}

function ghJson(args) {
  return JSON.parse(execFileSync('gh', args, { encoding: 'utf8' }) || '[]');
}

function apiPages(path) {
  const raw = ghJson(['api', '--paginate', '--slurp', path]);
  return Array.isArray(raw[0]) ? raw.flat() : raw;
}

export function evaluatePullRequest({ repo, owner, number }) {
  const author = execFileSync('gh', ['api', `repos/${repo}/pulls/${number}`, '--jq', '.user.login'], { encoding: 'utf8' }).trim();
  const changed = apiPages(`repos/${repo}/pulls/${number}/files?per_page=100`).map((file) => file?.filename);
  const protectedHits = hasProtectedChanges(changed);
  const reviews = apiPages(`repos/${repo}/pulls/${number}/reviews`);
  let members = null;
  try {
    members = apiPages(`repos/${repo}/collaborators?per_page=100&affiliation=all`)
      .filter((user) => user?.permissions && (user.permissions.admin || user.permissions.maintain || user.permissions.push))
      .map((user) => user.login);
  } catch { /* 回退 author_association 判定 */ }
  return { author, protectedHits, approval: evaluateApprovalPolicy({ owner, prAuthor: author, reviews, members }) };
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
