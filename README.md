# Assay（验成）

> **当前状态：Gate 0 已通过（有条件 Go）；P0 实现与方案 A 技术收口完成，Windows 与 Linux（Docker）均 70/70 测试通过、DoD 12/12 通过；macOS 经四位签字人确认豁免。P0 验收记录 §9 的 Job Object、人工覆盖/取消、空测试误放项已在 §11 修复并复验。P1 尚未启动。**
> 初始验收由授权 AI 代理签核，其后由小赵、小钱、小孙、小李确认范围；方案 A 修复证据见《P0 验收记录》§11。不得把 P1+ 规划能力表述为已实现。

## 威胁模型（先读）

Assay 的 MVP 是**可信本地开发环境中的防误判、防漏验工具**，不是抵抗同机最高权限恶意 Agent 的安全边界。

**“独立进程”≠“强隔离”。** 当 Agent 与 Assay 使用同一操作系统用户运行时，即使证据目录位于工作区之外，Agent 仍可能修改 Pack、测试、证据、进程或配置。目录约定和摘要校验只能帮助检测篡改，不能提供操作系统级防写或不可否认性；需要强隔离时必须使用独立用户、只读挂载、沙箱或独立 Runner。

P0 的证据新鲜度字段仅作预留，不能冒充 P1 的受控工作区指纹。任何 Provider 异常、超时、权限不足或证据缺失都不得产生 `PASS`。

## 文档入口

- [分阶段实施基线](doc/README.md)
- [Gate 0 评审冻结](gate0/评审冻结.md)
- [Gate 0 Gap 报告（有条件 Go 已签核）](gate0/Gap报告.md)
- [P0 — 本地验证内核](doc/P0_本地验证内核.md)
- [P0 验收记录](doc/P0_验收记录.md)
- [P0 → P1 迁移说明](doc/P0_迁移说明.md)
- [P0 fixtures](fixtures/p0/README.md)

## 当前工作范围

Gate 0 已完成五个 Coding 任务的竞品实测、Gap 报告及四角色签核，结论为有条件 Go。P0 已按 Gap 报告约束实现本地三态内核：手写 Pack、受控 Provider、证据摘要、SQLite 绑定、CLI 与异常注入 fixtures。Windows 与 Linux（Docker）均 70/70 测试通过、DoD 场景 12/12 通过；空测试套件与低于 `min_tests` 的报告判 `UNKNOWN`，且报告必需的 Profile 未声明 `min_tests` 会被语义校验拒绝。macOS 未执行，经四位签字人确认豁免。

方案 A 已收口：Windows Test Provider 使用 Job Object 约束测试进程树；新增 `assay verdict override` 记录 `HUMAN_OVERRIDDEN` 且不改机器判定；`pack run` 支持 SIGINT/SIGTERM 取消并按已完成检查聚合。P1 尚未启动，是否启动由项目负责人决定。

## 快速开始

```bash
npm ci
npm run build
npm test

# 本仓库已包含可移植的 assay.config.json；新项目先执行 npm run assay -- init
npm run assay -- doctor
npm run assay -- pack lint demo/coding-negative-discount/pack.yaml --workspace demo/coding-negative-discount
npm run assay -- pack run  --pack demo/coding-negative-discount/pack.yaml --workspace demo/coding-negative-discount

# 人工复核记录：保留机器 verdict，只追加 HUMAN_OVERRIDDEN 审计事实
npm run assay -- verdict override <run_id> --human <name> --reason "<text>"
```

`assay pack run` 退出码：`0=PASS`、`1=FAILED`、`2=UNKNOWN`、`3=工具自身错误`。

默认证据目录为 `<项目>/.assay/evidence`，必须位于被执行 `--workspace` 之外。上面的 demo 工作区是仓库子目录，因此满足该约束；若直接验证仓库根目录，需要把 `evidence_dir` 配到工作区之外。

## P0 已实现（不是规划）

- `packages/core`：Task / Contract / Pack / Check / Evidence / Verdict、三态与执行状态拆分、规范化 JSON 与摘要。
- `packages/schemas`：`spec_version 0.1.0` 的 Pack / Evidence / Verdict Schema，字段级错误定位。
- `packages/storage`：SQLite 外键、唯一约束、Pack 不可变、目标版本绑定、证据引用、审计与人工覆盖记录。
- `packages/runtime`：并发调度、超时/取消、证据落盘与摘要复核、三态聚合、自述/缺证据降级；`pack run` 可用 SIGINT/SIGTERM 取消。
- `packages/providers`：File / Git / Test / HTTP，能力声明、路径约束、凭据与网络边界；Windows Test 进程由 Job Object 约束，POSIX 使用独立进程组。
- `packages/cli`：`init / doctor / pack lint / pack run / verdict show / verdict override / report show / evidence show`。
- `fixtures/p0` + `demo/coding-negative-discount`：三态、异常注入、篡改、目标失效、空测试误放与进程树终止样本。
