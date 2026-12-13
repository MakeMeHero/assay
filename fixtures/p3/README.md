# P3 fixtures — 跨 Agent 协议

本目录是 P3 的可复跑验收数据与运行器。

> **本阶段范围（2026-12-13）**：P3 只验证 **Claude Code + Hermes**。DeepSeek Harness、WorkBuddy、pi 等其他 Agent 保留 MCP/CLI 兼容路径，但不验证、不计入 `stage_exit_ready`。

## 运行

```bash
npm run build
npm run test:dod:p3
```

输出 `fixtures/p3/dod-report.json`。在 Linux（Docker `node:22`）复跑时，`verify:platform` 会归档为 `fixtures/p3/dod-report-linux.json`。运行器退出码只反映“已实现范围是否通过”；报告中的 `summary.stage_exit_ready` 单独表示 P3 阶段出口是否关闭。Linux 归档生成于 2026-12-13 范围调整前，基础结果仍为 14/14；新的 `p3_required_hosts` / `p3_out_of_scope_hosts` 字段以 Windows 报告为准。

## 覆盖内容

| 场景 | 说明 |
|---|---|
| `p3-event-protocol` | 事件 Schema、幂等、冲突隔离、Agent 自述不升级为证据 |
| `p3-workspace-idempotency` | 同一 completion request 下工作区变化必须产生新 run，不能被旧幂等结果掩盖 |
| `p3-mock-host` | Mock Host 的生命周期回放、工具失败、不调用验证器、无 Hook 降级、重复完成、协议冲突、门禁异常 |
| `p3-claude-contract` | Claude Code L2 适配器的 11 项 Adapter Contract Test |
| `p3-cross-host-consistency` | `p1-shared-v1` 前 10 个任务族 × correct/wrong × 3 次 × 3 条已发布路径 |
| `p3-doctor` | `assay doctor --host` 的实机探测与“未发布/待核实”诚实标记 |

## 跨宿主一致性口径

- 用例：`fixtures/p1/shared` 的 20 个样本（前 10 个任务族，每族 correct + wrong）。
- 路径：当前基础集合为 `claude-code`（L2，经 `handleClaudeHook`）、`mcp-only`（L1，经 `assay_verify`）、`cli`（L1，经 `runGate`）。**P3 出口要求 Claude Code + Hermes 两条必需宿主路径；Hermes 接入后必须加入本分母并重跑。**
- 重复：每组 3 次，使用不同的 completion request id / session。
- 指标：
  - verdict 一致率：同一组用例三次运行中，三条路径 verdict 完全相同；
  - 失败条件集合一致率：按 `check_id | expected | actual | execution_status | reason_code` 归一化排序后比较；
  - 工作区指纹一致率：三条路径的 `evidence_scope.workspace_fingerprint` 相同，证明证据范围一致；
  - 期望匹配：每次运行与 fixture 的 `expected` 一致（correct → PASS，wrong → FAILED）。
- 当前结果：20 组 × 3 次 = 60 组，verdict 60/60、失败条件集合 60/60、工作区指纹 60/60、期望匹配 180/180。

## 未覆盖与范围外

- **Hermes**：本阶段必需的待接入宿主；未安装、`pre_verify` 三问未实机核实、适配器未实现。它是 `stage_exit_ready=false` 的唯一必需宿主缺口。
- **DeepSeek Harness、WorkBuddy、pi 和其他 MCP/CLI Agent**：兼容 L1 主动验证，但不在 P3 验证范围；不实现适配器、不发布承诺、不计入出口。详见 `doc/P3_能力核实.md` 与 `doc/P3_验收记录.md` §5。

## 新增适配器时

1. 在 `packages/adapters/contract` 声明的 9 个场景上实现真实驱动；
2. `sampleEvents()` 必须返回该适配器真实产生的统一事件；
3. 在 `HOST_CATALOG` 中登记版本范围、核实日期与能力，未核实项写“待核实”；
4. 将该适配器加入本 runner 的契约与跨宿主路径后，重新生成报告；
5. 不得通过跳过用例或手写期望值来“通过”契约测试。