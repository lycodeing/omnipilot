// 门禁逻辑测试：审批判定唯一实现在 .github/scripts/approval-policy.mjs，
// scripts/ci-gate.mjs 直接导入复用（不得维护第二份实现）。
// 通过条件为「PR 作者（仓库所有者）发起 / 仓库所有者批准 / 2 名有写权限成员批准」任一满足。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateApprovalPolicy, latestReviewStates, hasProtectedChanges, PROTECTED_PATHS } from '../scripts/ci-gate.mjs';
import { evaluateApprovalPolicy as evaluateLegacy } from '../.github/scripts/approval-policy.mjs';

const review = (login, state, { at = '2026-12-20T00:00:00Z', association = 'COLLABORATOR' } = {}) => ({
  user: { login }, state, submitted_at: at, author_association: association,
});
const evaluate = (over = {}) => evaluateApprovalPolicy({
  owner: 'lycodeing', prAuthor: 'alice', members: ['alice', 'bob', 'carol'], reviews: [], ...over,
});

test('门禁：仓库所有者发起的 PR 直接通过（视为作者同意）', () => {
  const r = evaluateApprovalPolicy({ owner: 'lycodeing', prAuthor: 'Lycodeing', reviews: [], members: ['lycodeing'] });
  assert.equal(r.pass, true);
});

test('门禁：仓库所有者批准 → 通过（一人即可）', () => {
  const r = evaluate({ reviews: [review('lycodeing', 'APPROVED', { association: 'OWNER' })] });
  assert.equal(r.pass, true);
  assert.match(r.reason, /所有者/);
});

test('门禁：两名有写权限成员批准 → 通过；一人批准 → 不通过', () => {
  assert.equal(evaluate({ reviews: [review('bob', 'APPROVED'), review('carol', 'APPROVED')] }).pass, true);
  assert.equal(evaluate({ reviews: [review('bob', 'APPROVED')] }).pass, false);
});

test('门禁：同一成员重复批准、评论、无写权限用户均不计数', () => {
  assert.equal(evaluate({ reviews: [
    review('bob', 'APPROVED', { at: '2026-12-20T00:00:00Z' }),
    review('bob', 'APPROVED', { at: '2026-12-20T01:00:00Z' }),
  ] }).pass, false, '同一人两次批准只算一人');
  assert.equal(evaluate({ reviews: [review('bob', 'APPROVED'), review('dave', 'APPROVED')] }).pass, false, '不在 members 的用户不计数');
  assert.equal(evaluate({ reviews: [review('bob', 'COMMENTED'), review('carol', 'COMMENTED')] }).pass, false);
});

test('门禁：以每人最新有效状态为准（CHANGES_REQUESTED / DISMISSED 覆盖先前批准）', () => {
  assert.equal(evaluate({ reviews: [
    review('bob', 'APPROVED', { at: '2026-12-20T00:00:00Z' }),
    review('bob', 'CHANGES_REQUESTED', { at: '2026-12-20T01:00:00Z' }),
    review('carol', 'APPROVED'),
  ] }).pass, false);
  assert.equal(evaluate({ reviews: [
    review('bob', 'APPROVED', { at: '2026-12-20T00:00:00Z' }),
    review('bob', 'DISMISSED', { at: '2026-12-20T01:00:00Z' }),
    review('bob', 'APPROVED', { at: '2026-12-20T02:00:00Z' }),
    review('carol', 'APPROVED'),
  ] }).pass, true, '被撤销后重新批准仍有效');
});

test('门禁：PR 作者本人的批准不计入', () => {
  assert.equal(evaluate({ reviews: [review('alice', 'APPROVED'), review('bob', 'APPROVED')] }).pass, false, '作者 + 1 人不足以凑 2 名成员');
});

test('门禁：collaborators 接口不可用时 fail-closed，仅仓库所有者批准生效', () => {
  assert.equal(evaluateApprovalPolicy({
    owner: 'lycodeing', prAuthor: 'alice', members: null,
    reviews: [review('bob', 'APPROVED', { association: 'MEMBER' }), review('carol', 'APPROVED', { association: 'COLLABORATOR' })],
  }).pass, false, '成员列表不可用时不得凭 author_association 放宽两人批准（可能只是只读成员）');
  assert.equal(evaluateApprovalPolicy({
    owner: 'lycodeing', prAuthor: 'alice', members: [],
    reviews: [review('bob', 'APPROVED')],
  }).pass, false, '空成员列表同样不放宽');
  assert.equal(evaluateApprovalPolicy({
    owner: 'lycodeing', prAuthor: 'alice', members: null,
    reviews: [review('lycodeing', 'APPROVED', { association: 'OWNER' })],
  }).pass, true, '仓库所有者批准仍可单人通过');
});

test('latestReviewStates：按提交时间取每人最新有效状态', () => {
  const latest = latestReviewStates([
    review('bob', 'APPROVED', { at: '2026-12-20T02:00:00Z' }),
    review('bob', 'CHANGES_REQUESTED', { at: '2026-12-20T01:00:00Z' }),
  ]);
  assert.equal(latest.get('bob').state, 'APPROVED');
});

test('门禁：CI 实现与保留的脚本实现判定一致', () => {
  assert.equal(evaluateApprovalPolicy, evaluateLegacy, 'ci-gate 必须直接复用 approval-policy 的审批实现');
  const cases = [
    { reviews: [] },
    { reviews: [review('lycodeing', 'APPROVED')] },
    { reviews: [review('bob', 'APPROVED'), review('carol', 'APPROVED')] },
    { reviews: [review('bob', 'APPROVED'), review('bob', 'CHANGES_REQUESTED', { at: '2026-12-20T03:00:00Z' })] },
    { reviews: [review('alice', 'APPROVED')], members: null },
    { reviews: [review('bob', 'APPROVED'), review('carol', 'APPROVED')], members: null },
  ];
  for (const c of cases) {
    const a = evaluate(c).pass;
    const b = evaluateLegacy({ owner: 'lycodeing', prAuthor: 'alice', members: ['alice', 'bob', 'carol'], ...c }).pass;
    assert.equal(a, b, `判定不一致：${JSON.stringify(c)}`);
  }
});

test('受保护文件识别：.github/**、门禁脚本与门禁测试', () => {
  assert.deepEqual(hasProtectedChanges(['README.md', 'src/a.js']), []);
  assert.deepEqual(hasProtectedChanges(['.github/workflows/ci.yml']), ['.github/workflows/ci.yml']);
  assert.deepEqual(hasProtectedChanges(['scripts/ci-gate.mjs']), ['scripts/ci-gate.mjs']);
  assert.deepEqual(hasProtectedChanges(['test/approval-policy.test.js']), ['test/approval-policy.test.js']);
  assert.deepEqual(hasProtectedChanges(['scripts/ci-gate.mjs.bak']), [], '只精确匹配门禁脚本本身');
  assert.ok(PROTECTED_PATHS.includes('.github/'));
});

test('受保护文件识别：重命名同时检查 filename 与 previous_filename', () => {
  assert.deepEqual(
    hasProtectedChanges([{ filename: 'src/ci-gate.mjs', previous_filename: 'scripts/ci-gate.mjs' }]),
    ['scripts/ci-gate.mjs'],
    '把受保护文件改名移出原路径也必须命中',
  );
  assert.deepEqual(
    hasProtectedChanges([{ filename: 'docs/ci.yml', previous_filename: '.github/workflows/ci.yml' }]),
    ['.github/workflows/ci.yml'],
    '把受保护文件重命名为普通目录路径也必须命中',
  );
  assert.deepEqual(
    hasProtectedChanges([{ filename: '.github/a.yml', previous_filename: 'src/a.js' }]),
    ['.github/a.yml'],
    '改名移入受保护目录必须命中',
  );
  assert.deepEqual(
    hasProtectedChanges([{ filename: 'src/b.js', previous_filename: 'src/a.js' }]),
    [],
    '普通文件间重命名不误报',
  );
});
