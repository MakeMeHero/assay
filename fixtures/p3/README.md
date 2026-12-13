# P3 fixtures — 跨 Agent 协议

本目录是 P3 的可复跑验收数据与运行器。

## 运行

```bash
npm run build
npm run test:dod:p3
```

输出 `fixtures/p3/dod-report.json`。在 Linux（Docker `node:22`）复跑时，`verify:platform` 会归档为 `fixtures/p3/dod-report-linux.json`。运行器退出码只反映“已实现范围是否通过”；报告中的 `summary.stage_exit_ready` 单独表示 P3 阶段出口是否关闭。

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
- 路径：`claude-code`（L2，经 `handleClaudeHook`）、`mcp-only`（L1，经 `assay_verify`）、`cli`（L1，经 `runGate`）。
- 重复：每组 3 次，使用不同的 completion request id / session。
- 指标：
  - verdict 一致率：同一组用例三次运行中，三条路径 verdict 完全相同；
  - 失败条件集合一致率：按 `check_id | expected | actual | execution_status | reason_code` 归一化排序后比较；
  - 工作区指纹一致率：三条路径的 `evidence_scope.workspace_fingerprint` 相同，证明证据范围一致；
  - 期望匹配：每次运行与 fixture 的 `expected` 一致（correct → PASS，wrong → FAILED）。
- 当前结果：20 组 × 3 次 = 60 组，verdict 60/60、失败条件集合 60/60、工作区指纹 60/60、期望匹配 180/180。

## 未覆盖

Hermes、DeepSeek Harness、WorkBuddy 未安装或指代未确认，不在本目录的已发布路径统计内。它们的能力核实状态见 `doc/P3_能力核实.md`，阶段出口阻断见 `doc/P3_验收记录.md` §5。

## 新增适配器时

1. 在 `packages/adapters/contract` 声明的 9 个场景上实现真实驱动；
2. `sampleEvents()` 必须返回该适配器真实产生的统一事件；
3. 在 `HOST_CATALOG` 中登记版本范围、核实日期与能力，未核实项写“待核实”；
4. 将该适配器加入本 runner 的契约与跨宿主路径后，重新生成报告；
5. 不得通过跳过用例或手写期望值来“通过”契约测试。