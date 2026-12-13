# P4 回归资产 fixtures

本目录冻结 P4 DoD 的版本化输入与输出：

- `scenarios/`：从 P1 共享样本、P2 完成门禁与 P3 Hermes/Claude Code 宿主路径导出的独立回放场景。
  - `replay_mode=evidence`：只读取 `evidence-bundle.json` 重新聚合，不调用任何 Provider。
  - `replay_mode=environment`：额外使用 `workspace-bundle.json` 在一次性工作区重跑 Provider；缺失快照或 `unreproducible` 非空时必须返回 `REPLAY_LIMITED + UNKNOWN`。
- `samples/`：失败转数据集产物。每条样本包含 `sample.json`、冻结证据、工作区包与脱敏记录，分类为 `known_good` / `known_bad` / `adversarial`，来源单独标记为 `real` / `synthetic` / `injected`。
- `generate.mjs`：重新生成场景与样本；生成后必须重新冻结 `baseline-sha256.json` 并复核 manifest。
- `run-dod.mjs`：P4 DoD runner，输出 `dod-report.json` 与本地等价 PR 表格 `ci-pr-report.md`。
- `hash-fixtures.mjs`：`--check` 校验冻结内容；DoD 报告等动态产物不参与哈希。

## 已知边界

- 真实其dangerous 样本来自本机 `D:/Study/Code` 下的真实仓库运行；其 Pack 使用宿主机 Python 解释器绝对路径，因此环境复跑会显式降级为 `REPLAY_LIMITED`，不会伪报复现成功。证据回放与样本结构校验不受影响。
- 评测平台导出只验证到 LangSmith 兼容批量摄入契约与本地接收端；未使用供应商托管工作区，因为本机没有相应凭据。
- CI 的远端 PR 展示未创建；`ci-pr-report.md` 是与 PR 评论等价的本地表格，`dod-report.json` 中的 `external_verification_gaps` 显式记录该边界。两项外部证据已由项目所有者于 2026-12-13 批准为范围例外，保留为遗留观察项。