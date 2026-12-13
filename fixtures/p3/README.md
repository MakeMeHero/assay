# P3 fixtures — 跨 Agent 协议

本目录是 P3 的可复跑验收数据与运行器。

> **本阶段范围（2026-12-13）**：P3 只验证 **Claude Code + Hermes**。DeepSeek Harness、WorkBuddy、pi 等其他 Agent 保留 MCP/CLI 兼容路径，但不验证、不计入 `stage_exit_ready`。

## 运行

```bash
npm run build
npm run test:dod:p3                         # 确定性 DoD：事件、Mock Host、契约、跨宿主、doctor
node fixtures/p3/hermes/run-host-e2e.mjs    # 真实 Hermes + 真实模型（需要已安装宿主）
```

输出 `fixtures/p3/dod-report.json`，真实宿主证据输出到 `fixtures/p3/hermes/host-e2e-report.json`。运行器退出码只反映“已实现范围是否通过”；报告中的 `summary.stage_exit_ready` 单独表示 P3 阶段出口是否关闭。

Linux（Docker `node:22`）复跑需要 Python 3：Hermes 适配器与跨宿主驱动都是 Python，`node:22` 镜像自带 Python 3.11。`verify:platform` 会归档为 `fixtures/p3/dod-report-linux.json`。

Windows 上的 P3 DoD 要求 Hermes 已安装：把 `HERMES_HOME` 指向安装目录（并把 `$HERMES_HOME/bin` 放入 `PATH`，或把 `hermes` 放入 `PATH`），否则 `doctor-hermes` 会失败。真实模型 e2e 还需要可用的 `ANTHROPIC_*` 环境与已启用的 `assay` 插件。

## 覆盖内容

| 场景 | 说明 |
|---|---|
| `p3-event-protocol` | 事件 Schema、幂等、冲突隔离、Agent 自述不升级为证据 |
| `p3-workspace-idempotency` | 同一 completion request 下工作区变化必须产生新 run，不能被旧幂等结果掩盖 |
| `p3-mock-host` | Mock Host 的生命周期回放、工具失败、不调用验证器、无 Hook 降级、重复完成、协议冲突、门禁异常 |
| `p3-claude-contract` | Claude Code L2 适配器的 11 项 Adapter Contract Test |
| `p3-hermes-contract` | Hermes L2 Python 插件的 12 项契约测试 |
| `p3-hermes-host-e2e` | 真实 Hermes 的 PASS / `deny_continue` 证据报告完整性 |
| `p3-cross-host-consistency` | `p1-shared-v1` 前 10 个任务族 × correct/wrong × 3 次 × 4 条已发布路径 |
| `p3-doctor` | `assay doctor --host` 的实机探测与能力矩阵诚实标记 |

## 跨宿主一致性口径

- 用例：`fixtures/p1/shared` 的 20 个样本（前 10 个任务族，每族 correct + wrong）。
- 路径：`claude-code`（L2，经 `handleClaudeHook`）、`hermes`（L2，经 Python 插件的真实 `_gate` 路径）、`mcp-only`（L1，经 `assay_verify`）、`cli`（L1，经 `runGate`）。
- 重复：每组 3 次，使用不同的 completion request id / session。
- 指标：
  - verdict 一致率：同一组用例三次运行中，四条路径 verdict 完全相同；
  - 失败条件集合一致率：按 `check_id | expected | actual | execution_status | reason_code` 归一化排序后比较；
  - 工作区指纹一致率：四条路径的 `evidence_scope.workspace_fingerprint` 相同，证明证据范围一致；
  - 期望匹配：每次运行与 fixture 的 `expected` 一致（correct → PASS，wrong → FAILED）。
- 当前结果：Windows 与 Linux（Docker `node:22`）均为 20 组 × 3 次 = 60 组，verdict 60/60、失败条件集合 60/60、工作区指纹 60/60、期望匹配 240/240（4 路径 × 60）。

## 真实 Hermes 宿主证据

`fixtures/p3/hermes/run-host-e2e.mjs` 在已安装的 Hermes `2026.9.24` 上实测：

- PASS：`pre_verify` 返回 PASS，Gate 放行，completion 记录为 `verified`；
- 阻断：不可满足的维护者验收条件使第一次 Gate 返回 FAILED → `deny_continue`，Hermes 在同一会话继续；相同失败再次出现时升级为 `request_review`，不会无限循环。

Hermes L2 证据记录于 Windows；Linux 运行确定性契约测试与跨宿主 Python 驱动，不调用模型（Linux `doctor` 在未安装宿主时按平台边界接受，报告写明 `platform_scope`）。详见 `fixtures/p3/hermes/README.md`。

## 未覆盖与范围外

- **DeepSeek Harness、WorkBuddy、pi 和其他 MCP/CLI Agent**：兼容 L1 主动验证，但不在 P3 验证范围；不实现适配器、不发布承诺、不计入出口。详见 `doc/P3_能力核实.md` 与 `doc/P3_验收记录.md` §5。
- Hermes 的 Linux 真实模型端到端未在本阶段执行；平台边界已在能力核实与验收记录中单列。

## 新增适配器时

1. 在 `packages/adapters/contract` 声明的契约场景上实现真实驱动；
2. `sampleEvents()` 必须返回该适配器真实产生的统一事件；
3. 在 `HOST_CATALOG` 中登记版本范围、核实日期与能力，未核实项写“待核实”；
4. 将该适配器加入本 runner 的契约与跨宿主路径后，重新生成报告；
5. 不得通过跳过用例或手写期望值来“通过”契约测试。