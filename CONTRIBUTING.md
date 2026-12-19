# 贡献指南

## 提交 Pull Request

1. 从 `main` 创建分支进行修改，保持改动范围清晰。
2. 确保 `npm test` 通过；新增行为请附带对应测试。
3. 提交 PR 后，CI 的 `test` 与 `approval-policy` 检查必须全部通过。

## 分支保护与审批

`main` 分支受仓库规则集保护（`.github/**` 修改需由仓库所有者提交）：

- 只能通过 Pull Request 合并；禁止直接推送、强制推送与删除。
- 合并前必须满足以下任一条件（由 `approval-policy` 检查判定）：
  - PR 由仓库所有者发起；
  - 仓库所有者批准了该 PR；
  - 至少 2 名有写权限的仓库成员批准了该 PR。
- 所有评审对话须解决；推送新提交会使已有批准失效；最新推送须经他人批准。
- PR 不得修改 `.github/**`、`scripts/ci-gate.mjs`、`test/approval-policy.test.js`
  （CI 门禁会拒绝，需由仓库所有者直接提交）。

## 提交信息

使用简洁的中文描述变更内容，例如 `feat(session): …`、`fix(device): …`、`docs: …`、`chore: …`。
