#!/usr/bin/env node
// PR 审批门禁（规则集必需状态检查 approval-policy）。
//
// 通过条件（任一满足）：
//   1. PR 由仓库所有者（作者）发起 —— 视为作者同意；
//   2. 仓库所有者批准了该 PR；
//   3. 至少 2 名有写权限的仓库成员批准了该 PR。
//
// 评审状态取每位评审人的最新一次有效评审（APPROVED / CHANGES_REQUESTED / DISMISSED），
// 评论不计数；PR 作者不计入批准。
// 成员列表（collaborators 接口）不可用时 fail-closed：不凭 author_association 放宽
// 「有写权限成员」口径（MEMBER / COLLABORATOR 都可能只有只读权限），仅仓库所有者批准生效。
// 本文件是审批判定的唯一实现：scripts/ci-gate.mjs 直接导入复用，工作流也直接运行本脚本。
// 本文件与工作流受规则集 file_path_restriction 保护：非绕过用户不能修改它们。

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const EFFECTIVE_STATES = ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'];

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
    // fail-closed：成员列表不可用时不接受任何非所有者批准，避免 author_association 误判写权限。
    return memberSet ? memberSet.has(entry.login.toLowerCase()) : false;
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
  const reviews = apiPages(`repos/${repo}/pulls/${number}/reviews`);
  let members = null;
  try {
    members = apiPages(`repos/${repo}/collaborators?per_page=100&affiliation=all`)
      .filter((user) => user?.permissions && (user.permissions.admin || user.permissions.maintain || user.permissions.push))
      .map((user) => user.login);
  } catch { /* 成员列表不可用：evaluateApprovalPolicy 走 fail-closed */ }
  return { author, approval: evaluateApprovalPolicy({ owner, prAuthor: author, reviews, members }) };
}

function runCli() {
  const repo = process.env.REPO ?? process.env.GITHUB_REPOSITORY ?? '';
  const owner = process.env.OWNER ?? process.env.GITHUB_REPOSITORY_OWNER ?? '';
  const number = process.env.NUMBER ?? process.env.PR_NUMBER ?? '';
  if (!number) {
    console.log(`::error::PR 审批门禁无法判定：缺少 PR 编号（事件「${process.env.GITHUB_EVENT_NAME || '未知'}」）`);
    return 1;
  }
  const { author, approval } = evaluatePullRequest({ repo, owner, number });
  console.log(`PR #${number}（作者 ${author}）`);
  if (approval.pass) {
    console.log(`✓ ${approval.reason}`);
    return 0;
  }
  console.log(`::error::PR 审批门禁未通过：${approval.reason}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(runCli());
}
