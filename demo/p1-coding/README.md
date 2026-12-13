# P1 Coding 演示

这个演示用脚本模拟 Agent 的 Coding 操作，展示 Assay 如何从“Agent 说完成了”走到可复核的三态判定。它不接 Claude Code Hook，也不会阻止 Agent 结束；这些属于 P2。

## 运行

```bash
npm run build
node demo/p1-coding/run.mjs
```

## 步骤与预期

1. Agent 修改代码并声称完成（只有 `SELF_REPORTED`，Assay 尚未观测）。
2. 测试报告早于最终工作区状态：`UNKNOWN + STALE_EVIDENCE`，报告 ④ 给出修复建议。
3. 维护者验收测试发现边界缺陷：`FAILED`，报告指出 `check-maintainer-test`。
4. 修复后重跑：全部必需条件通过 → `PASS`；报告 ③ 列出无法自动验证的主观条件。

演示只读取 `fixtures/p1` 的冻结样本，在临时目录中运行，不访问真实宿主或生产环境。