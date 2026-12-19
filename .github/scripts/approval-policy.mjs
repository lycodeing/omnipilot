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
// 本文件与工作流受规则集 file_path_restriction 保护：非绕过用户不能修改它们。

import fs from 'node:fs';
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

function readPages(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(raw) && raw.length > 0 && Array.isArray(raw[0])) return raw.flat();
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function runCli() {
  const { OWNER, PR_AUTHOR, REVIEWS_FILE, COLLABORATORS_FILE, COLLABORATORS_OK } = process.env;
  const reviews = readPages(REVIEWS_FILE);
  const collaboratorsAvailable = COLLABORATORS_OK === '1';
  const collaborators = collaboratorsAvailable ? readPages(COLLABORATORS_FILE) : [];
  const members = collaboratorsAvailable
    ? collaborators
      .filter((user) => {
        const permissions = user?.permissions ?? {};
        return permissions.admin || permissions.maintain || permissions.push;
      })
      .map((user) => user.login)
    : null;
  const result = evaluateApprovalPolicy({ owner: OWNER, prAuthor: PR_AUTHOR, reviews, members });
  if (result.pass) {
    console.log(`✓ ${result.reason}`);
    return 0;
  }
  console.log(`::error::PR 审批门禁未通过：${result.reason}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(runCli());
}
