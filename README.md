# Assay（符验）

> **第一次使用？** 直接在你的项目里运行 `npx -y @makemehero008/assay start`（首次会自动下载，无需克隆仓库），之后用 `npx -y @makemehero008/assay status` 查看状态。也可以打开 [HTML 使用手册](assay-manual.html)，或在 Assay 仓库内用 `npm run setup` 开发。

> **当前状态：Gate 0 已通过（有条件 Go）；P0 在 Windows + Linux 范围完成（P0 DoD 12/12，fixture 因 CRLF 归一化重新冻结）；P1-A 新鲜度、报告 v1、`protected_paths`、Compiler（纯模板 + 模型草案校验 + 锁文件策略）、Qualification（库 + per-Pack CLI + `qualified` 写回）、共享样本集（已签字为 approved）、CLI Shadow 工具与两个演示已实现并在 Windows + Linux 复验（全量 121 项测试：Windows 120 通过 + 1 平台跳过，Linux 121/121；P0 DoD 12/12、P1 DoD 16/16；Compiler 比例验收通过：一次通过率 20/20、合同有效覆盖率 20/20；共享集 20/20/10，误放/误拒 0，`recommended_use=enforce_eligible`）。真实仓库 Shadow 已在 4 个开源仓库完成 33 条请求并全部复核正确（误拒 0%、UNKNOWN 0%，达到 ≥3 仓库/≥30 请求/≥20 条复核正确的门槛），P1 出口在 Windows + Linux 范围内关闭；macOS 按项目所有者决定豁免，范围限定为 Windows + Linux，不表示 macOS 已通过验证。P2 的完成门禁代码能力已实现（`packages/gate`、Claude Code Stop 适配器、MCP v1、完整状态机、2 轮修复治理、人工覆盖、事件样本与 19 项 DoD 场景；Claude Code 2.1.346 headless 实测确认 Stop 阻断与同会话继续；Windows 与 Linux（Docker `node:22`）`verify:platform` 均 13/13，全量测试 161 项：Windows 160 通过 + 1 平台跳过、Linux 161/161）；P2-A 真实数据、enforce 四角色代理签核与真实仓库试点已完成，项目级 `.claude/settings.json` 在 Claude Code `2.1.346` 会话中实测加载并落库五类事件；**P2 出口已关闭（附条件）**：`enforce` 仅在试点仓库与单个 `qualified` Pack 上开启、默认仍为 `audit`，交互式 TUI 目视确认与真实误放样本仍为遗留观察项；P3 协议底座已实现并复验（统一事件规范 `1.0.0`、Mock Host、Adapter Contract Test、Claude Code L2 适配器迁移、Hermes L2 Python 插件、MCP/CLI L1 路径、`doctor --host`；跨宿主一致性在已发布路径上完成 20 组 × 3 次 × 4 路径：CLI、MCP-only、Claude Code、Hermes，verdict、失败条件集合与工作区指纹均 60/60 一致，期望匹配 240/240；契约测试 Claude Code 11/11、Hermes 12/12；真实 Hermes `2026.9.24` + 真实模型实测 PASS 放行与 FAILED → `deny_continue` 同会话继续；Windows 与 Linux（Docker `node:22`）`verify:platform` 均 14/14，Linux 全量测试 190/190、P3 跨宿主 240/240）。**P3 本阶段验证范围限定为 Claude Code + Hermes，两家必需宿主均已发布，阶段出口已关闭**；Hermes 的 L2 真实模型证据平台为 Windows，Linux 只验证确定性契约与跨宿主驱动，不得表述为“Linux 已实机验证 L2”；DeepSeek Harness、WorkBuddy、pi 等其他 Agent 仅保留 MCP/CLI 兼容路径，不验证、不计入出口。P4 回归资产已实现并完成本地 DoD 复验（证据回放 7/7 一致且 Provider 调用 0、环境复跑 1 个真实 FAILED 并显式降级不可复现项、样本 53 条含真实 3 条、CI 退出码 0/1/2/3 与 JUnit、Pack diff、LangSmith 兼容导出契约、零业务写；Windows 与 Linux `verify:platform` 均 16/16），远端 PR 展示与供应商托管评测平台实机接收两项外部证据未取得，已由项目所有者于 2026-12-13 批准为范围例外并据此关闭 P4 阶段出口；两项仍是遗留观察项，不得宣称已对接供应商评测平台或已在远端 PR 上展示。P5 可信经验输出已实现并完成本地 DoD（Ed25519 结果凭证与离线校验、覆盖范围四段语义、签名撤销快照与派生级联、机器可读下游消费契约；25/25 构造反例拦截、误复用 25 → 0、43/43 受签名字段/结构注入篡改拒绝、私钥扫描干净），本地 DoD 通过（Windows 与 Linux `verify:platform` 均 17/17），2026-12-14 通过 Claude-Mem `17.3.7` 真实 MCP 接入补验（`save_memory` 写入受 `assert_usable_for` 门禁、回读、幂等、撤销快照推进后拒绝复用、专用项目清理），P5 阶段出口已关闭；范围仅限该下游版本与 Windows 宿主，不扩展为 Zep 或其他平台已接入，不得宣称“可信经验层已全面生产可用”。P6 浏览器与企业场景已实现四类只读 Provider（Browser / Database / Enterprise API / Kubernetes）与企业控制面（租户隔离、Runner 授权、Secret Broker、审计导出、保留策略），在模拟/只读环境完成本地 DoD（204 条冻结样本全部符合预期，租户隔离 11/11 拒绝，Secret canary 6 类工件零泄漏），Windows 与 Linux `verify:platform` 均 19/19（Windows 测试 264 项：263 通过 + 1 平台跳过；Linux 264/264），真实浏览器 Edge/CDP E2E 3/3；真实 PostgreSQL 16.16 只读角色 RBAC 与 PostgreSQL 控制面运行时（租户隔离、Runner、Secret、审计链、保留策略、HTTP + Worker、非 owner RLS）已实测，AI 代理安全评审已签核（`APPROVED_WITH_CONDITIONS`，未关闭 High/阻断级 0）；**P6 阶段出口已关闭，五项阻断缺口全部关闭（无范围例外）**：真实 k3s v1.31.5 Kubernetes 集群与真实 Keycloak 26.0.8 企业权限/审批 API 已实测；AI 代理签核不等同于独立第三方评审/渗透测试/人类签字，**不得宣称生产可用**。详见《P6 验收记录》与《P6 安全评审记录》。P7 标准与生态已完成本地可实施交付：Pack 规范 `1.0.0-rc.1`、Provider SDK 与一致性/认证套件、50 已知正确 + 50 已知错误 + 30 对抗样本的公开基准（误放 0、误拒 0、UNKNOWN 0、期望匹配 130/130）、8/8 全局红线回归、受控 Pack 模板库与下游采信复核（Claude-Mem 17.3.7，Windows）；Windows 与 Linux（Docker `node:22`）`verify:platform` 均 20/20（Linux 全量测试 268/268）。**P7 阶段出口已按项目所有者批准的范围例外关闭**：外部团队仅凭规范互操作、非 Assay 团队 Provider 认证、5 名真实用户连续 4 周留存三项外部证据仍未取得，作为遗留观察项处理；已补交语言无关互操作套件、不导入 Assay 包的 clean-room 实现、认证接收校验与留存计算工具。范围例外不等于外部证据已取得，因此只能称为“功能齐全、具备公开规范候选与可复现基准的工具”，**不得宣称完整项目、规范 v1.0 已冻结、外部互操作已经完成或生产可用**。决定见《P7 阶段出口决定》，《P7 验收记录》与《P7 Pack 规范》同步记录。**
> 初始验收由授权 AI 代理签核，其后由小赵、小钱、小孙、小李确认范围；方案 A 修复证据见《P0 验收记录》§11，P1 证据见《P1 验收记录》，P2 证据见《P2 验收记录》，P3 证据见《P3 验收记录》与《P3 能力核实》，P4 证据见《P4 验收记录》与 `fixtures/p4/`。共享样本集签字、P2 宿主实测与 P2 出口签核、P3 协议底座验收同样由项目所有者授权的 AI 代理执行，不等同于具名人类签字。不得把 P1/P2/P3 剩余项及后续规划表述为已实现，不得宣称 macOS 支持或 `enforce` 已在生产项目启用，不得宣称 Hermes 在 Linux 已完成真实模型 L2 验证（其 Windows 实机证据与平台边界见《P3 验收记录》§3.8/§5），也不得把 DeepSeek Harness、WorkBuddy、pi 的 MCP/CLI 兼容写成“已支持/已强制”；`enforce` 目前仅在试点仓库与单个 `qualified` Pack 上开启，默认仍为 `audit`，P2 的遗留观察项见《P2 验收记录》§11，P3 的平台边界与观察项见《P3 验收记录》§5，P4 的外部证据缺口见《P4 验收记录》§5；不得把本地 LangSmith 兼容接收端写成供应商平台已接收，也不得把 `ci-pr-report.md` 写成远端 PR 已展示。

## 威胁模型（先读）

Assay 的 MVP 是**可信本地开发环境中的防误判、防漏验工具**，不是抵抗同机最高权限恶意 Agent 的安全边界。

**“独立进程”≠“强隔离”。** 当 Agent 与 Assay 使用同一操作系统用户运行时，即使证据目录位于工作区之外，Agent 仍可能修改 Pack、测试、证据、进程或配置。目录约定和摘要校验只能帮助检测篡改，不能提供操作系统级防写或不可否认性；需要强隔离时必须使用独立用户、只读挂载、沙箱或独立 Runner。

P0 Pack 的 `workspace_fingerprint` 仍为 `null`；只有显式声明 `fingerprint.include/exclude` 的 `spec_version 0.2.0` Pack 才计算工作区指纹并评估 `freshness`。任何 Provider 异常、超时、权限不足或证据缺失都不得产生 `PASS`。

## 文档入口

- [分阶段实施基线](doc/README.md)
- [Gate 0 评审冻结](gate0/评审冻结.md)
- [Gate 0 Gap 报告（有条件 Go 已签核）](gate0/Gap报告.md)
- [P0 — 本地验证内核](doc/P0_本地验证内核.md)
- [P0 验收记录](doc/P0_验收记录.md)
- [P0 → P1 迁移说明](doc/P0_迁移说明.md)
- [P1 — Coding 闭环](doc/P1_Coding闭环.md)
- [P1 验收记录（P1-A/P1-B）](doc/P1_验收记录.md)
- [P1-C CLI Shadow](doc/P1_CLI_Shadow.md)
- [P2 — 完成门禁](doc/P2_完成门禁.md)
- [P2 验收记录](doc/P2_验收记录.md)
- [P2 enforce 签核与试点](doc/P2_enforce_签核与试点.md)
- [P3 — 跨 Agent 协议](doc/P3_跨Agent协议.md)
- [P3 验收记录](doc/P3_验收记录.md)
- [P3 宿主能力核实](doc/P3_能力核实.md)
- [P0 fixtures](fixtures/p0/README.md)
- [P1 fixtures](fixtures/p1/README.md)
- [P2 fixtures](fixtures/p2/README.md)
- [P3 fixtures](fixtures/p3/README.md)
- [P4 — 回归资产](doc/P4_回归资产.md)
- [P4 验收记录](doc/P4_验收记录.md)
- [P4 fixtures](fixtures/p4/README.md)
- [P5 — 可信经验输出](doc/P5_可信经验输出.md)
- [P5 验收记录](doc/P5_验收记录.md)
- [P5 凭证使用说明（下游必读）](doc/P5_凭证使用说明.md)
- [P5 fixtures](fixtures/p5/README.md)
- [P6 — 浏览器与企业场景](doc/P6_浏览器与企业场景.md)
- [P6 验收记录](doc/P6_验收记录.md)
- [P6 安全评审记录](doc/P6_安全评审记录.md)
- [P6 fixtures](fixtures/p6/README.md)
- [P7 Pack 规范 v1.0（1.0.0-rc.1）](doc/P7_Pack规范_v1.0.md)
- [P7 验收记录](doc/P7_验收记录.md)
- [P7 阶段出口决定（范围例外）](doc/P7_阶段出口决定.md)
- [P7 fixtures](fixtures/p7/README.md)

## 当前工作范围

Gate 0 已完成五个 Coding 任务的竞品实测、Gap 报告及四角色签核，结论为有条件 Go。P0 已按 Gap 报告约束实现本地三态内核：手写 Pack、受控 Provider、证据摘要、SQLite 绑定、CLI 与异常注入 fixtures。P0 DoD 在 Windows 与 Linux（Docker）均 12/12；空测试套件与低于 `min_tests` 的报告判 `UNKNOWN`，且报告必需的 Profile 未声明 `min_tests` 会被语义校验拒绝。macOS 未执行，经四位签字人确认 P0 豁免。

方案 A 已收口：Windows Test Provider 使用 Job Object 约束测试进程树；新增 `assay verdict override` 记录 `HUMAN_OVERRIDDEN` 且不改机器判定；`pack run` 支持 SIGINT/SIGTERM 取消并按已完成检查聚合。

P1-A 已实现：声明 `fingerprint.include/exclude` 的 `spec_version 0.2.0` Pack 会在测试前后与全部检查结束后计算 `whf-1` 工作区指纹；测试期间修改工作区判 `WORKSPACE_CHANGED_DURING_TEST`，证据指纹与最终状态不一致判 `STALE_EVIDENCE`，Verdict 记录 `FRESH / STALE / NOT_EVALUATED`；指纹记录按 `evidence_id` 持久化到 SQLite。Windows 与 Linux 对同一 fixture 的指纹一致。

报告 v1 与保护不变量已实现：`assay report show` 输出四段式报告，③ 段始终存在并写入 `unverifiable` 与指纹覆盖缺口，④ 段带修复建议；`protected_paths` 以 Git HEAD 为基线，修改 `maintainer-tests/**` 判 `FAILED` 并携带具体文件与 diff，无基线判 `UNKNOWN`。

Contract Compiler 的纯模板路径已实现：`assay pack compile` 能生成 `spec_version 0.2.0` 的 draft Pack，包含测试 Profile、指纹范围、锁文件、维护者测试保护与 `unverifiable` 声明；锁文件默认只报告，`--forbid-lockfile-changes` 可提升为强制保护；`--draft` 接受外部模型草案，必须通过 Schema 与 Provider 参数校验，且不会自动冻结。共享样本集 `p1-shared-v1` 已由项目所有者授权的 AI 代理签字为 approved：20 个独立任务族的正确/错误实现 + 10 个对抗样本；Qualification 库与 `qualify:p1:shared` 得到 20/20/10、误放/误拒 0、静态反例 10/10 拒绝，`recommended_use=enforce_eligible`。签字不等同于具名人类签字，不替代组织内独立评审。`assay pack qualify` 支持 per-Pack manifest、误拒/误放报告、`--out-qualified` 与 `--register` 写回 `qualified` Pack。`assay shadow record/review/report` 已提供 P1-C 的非阻断记录工具；真实仓库比例验收已在 4 个开源仓库完成（`shadow/real-repos`：33 条请求、33 条复核正确、误拒 0%、UNKNOWN 0%，达到 ≥3 仓库/≥30 请求/≥20 条复核正确门槛）；早先的 `D:\Study\buy-der` 单仓库 6 条试点保留为工具可用性证据，未并入比例验收。两个演示 `demo/p1-coding` 与 `demo/p1-devops` 已可一键运行，不接真实宿主或生产环境。

P4 回归资产已实现并完成本地复验：历史版本化 run 可导出为自包含场景；证据回放离线重聚合 7/7 与原始 verdict、失败条件集合、逐检查结果一致且 Provider 调用为 0；环境复跑在一次性工作区复现 1 个真实 FAILED，缺失快照或存在不可复现维度时返回 `REPLAY_LIMITED + UNKNOWN`；失败转数据集产出 53 条已脱敏、已审批样本（`known_good 23 / known_bad 23 / adversarial 7`，真实样本 3 条单独报告）；`assay pack diff` 识别破坏性变更并给出历史影响；`assay ci` 固定退出码 0/1/2/3，输出 JUnit XML，策略只决定流水线阻断而不得改写 verdict，默认在一次性工作区运行；LangSmith 兼容导出被本地接收端接收并正确显示 verdict/coverage。Windows 与 Linux `verify:platform` 均 16/16。远端 PR 展示与供应商托管评测平台实机接收两项外部证据未取得，已由项目所有者于 2026-12-13 批准为范围例外并据此关闭 P4 阶段出口；两项保留为遗留观察项。

P5 可信经验输出已实现并完成本地 DoD：`MACHINE_PASS` 仅在原始 `PASS` 且全部 required check 具备独立证据时签发；人工覆盖只能签 `HUMAN_ATTESTATION`，原始机器 Verdict 保留；`coverage` 的 `verified / self_reported / unverified / excluded` 四段与 `context_requirements` 参与 `assert_usable_for` 判定；Ed25519 签名、可选口令加密、密钥轮换与签名撤销快照已落地，本地快照窗口 300 秒；25 个构造反例全部拦截、误复用从 25 降至 0，43/43 受签名字段/结构注入篡改被拒绝，私钥扫描干净。Windows 与 Linux `verify:platform` 均 17/17（Linux 最终测试 227/227）。2026-12-14 通过 Claude-Mem `17.3.7` 真实 MCP 接入补验：`save_memory` 写入前受 `assert_usable_for` 门禁（4 个反例 0 写入），`dumb_search` / `get_observations` 回读 11/11 字段，`credential_id + dimension` 幂等，撤销后快照推进至 sequence 2 且 recall 返回 `CREDENTIAL_REVOKED`，专用项目清理后 MCP 搜索/读取与 SQLite 计数均为空；P5 阶段出口已关闭。范围仅限该下游版本与 Windows 宿主，不扩展为 Zep 或其他平台已接入，也不得宣称“可信经验层已全面生产可用”。详见《P5 验收记录》与《P5 凭证使用说明》。

P6 浏览器与企业场景已实现并在模拟/只读环境完成本地 DoD：Browser Provider 支持 DOM/可见性/文本断言、截图遮罩、网络摘要与页面-后端交叉验证，7/7 “页面成功但后端无记录/状态矛盾”对抗用例判 `FAILED`，50 用例 × 10 次重复运行稳定摘要一致；Database Provider 以只读连接、`query_only`、`statement.readonly` 与写探针联合控制，12/12 写语句/多语句/副作用函数/存储过程调用被拒，超时与行数上限降级 `UNKNOWN`；Enterprise API Provider 区分 `submitted`/`effective` 并交叉验证权威源（误放 0、误拒 0%、`UNKNOWN` 18%）；Kubernetes Provider 以 `SelfSubjectAccessReview` 实测 RBAC 只读，不发出任何写请求，并要求版本/配置/迁移同时一致。企业控制面包含租户隔离（五类 11/11 拒绝并留审计）、Runner 注册/心跳/吊销、Secret Broker（canary 6 类工件零泄漏）、租户审计哈希链导出与保留策略；模拟环境端到端任务完成 `PASS`，零生产访问。Windows 与 Linux `verify:platform` 均 19/19（Windows 全量测试 264 项：263 通过 + 1 平台跳过；Linux 264/264；真实浏览器 E2E 在 Windows 11 + Microsoft Edge/CDP 上 3/3）。真实 PostgreSQL 16.16 只读角色（角色属性、库/schema 权限、会话只读、写探针、副作用函数、超时、行数上限、敏感列）与 PostgreSQL 控制面运行时（租户隔离、Runner、Secret 并发单次兑换、审计链、保留策略、HTTP + Worker、非 owner RLS）已实测；AI 代理安全评审签核 `APPROVED_WITH_CONDITIONS`，未关闭 High/阻断级发现 0。**P6 阶段出口已关闭，五项阻断缺口全部关闭（无范围例外）**：真实 k3s v1.31.5 与真实 Keycloak 26.0.8 已实测；AI 代理签核不是独立第三方评审/渗透测试/人类签字，且**不得宣称生产可用**（RLS owner 绕过、审计无外部锚定、KMS/HSM/TLS/HA 未实现）。详见《P6 验收记录》《P6 安全评审记录》与 `fixtures/p6/README.md`。

P1 的版本化报告、共享样本集和修复建议现可被 P2 门禁直接消费。P2 代码能力已实现：`packages/gate` 提供统一 `decide(request) → { action, mode, enforced, verdict, feedback, coverage, remediation_round, idempotency_key }`；完整任务状态机（含 `HUMAN_OVERRIDDEN`）；每任务最多 2 轮自动修复、失败签名去重、时间/Token/轮数超限转 `request_review`；完成请求幂等（task + goal revision + pack digest + request id + 工作区指纹）；人工覆盖保留原 Verdict 并写审计。`packages/adapters/claude-code` 映射五类 Claude Hook，Stop 输出顶层 `decision:"block"` 或 `systemMessage`；`packages/mcp` 暴露 7 个 Agent 工具并拒绝 `pack_approve` 等 4 个禁用工具；CLI 增加 `gate run/show/review/report`、`hook install/claude`、`task show`、`mcp serve`。`fixtures/p2/run-dod.mjs` 的 19 个场景全部通过；Claude Code 2.1.346 headless 实测确认 Stop 阻断、同会话继续与重复失败转人工（证据见 `fixtures/p2/host-e2e-report.json`）。默认 `audit`，`enforce` 仅对 `qualified` Pack 开放且安装时需 `--acknowledge-enforce`；enforce 已在真实 `itsdangerous` 试点仓库与单个 qualified Pack 上开启（见《P2 enforce 签核与试点》），默认仍为 `audit`，P2 出口已关闭（附条件，遗留观察项见《P2 验收记录》§11）。

## 第一次使用 / 另一台电脑：三步接入

> 完整图文手册：[assay-manual.html](assay-manual.html)。命令行里随时 `assay manual` 打开。

需要 Node >= 22.16。以下示例中的 `assay` 若未全局安装，等价于 `npx -y @makemehero008/assay`。

### 方式 A：从 npm 一条命令接入（推荐，无需克隆仓库）

```bash
cd <目标项目>
npx -y @makemehero008/assay start
```

之后可用 `npx -y @makemehero008/assay status` 查看状态。如果会在多个项目反复使用，建议全局安装一次：

```bash
npm i -g @makemehero008/assay
assay start
assay status
```

中国网络首次安装 `better-sqlite3` 前，建议先执行一次二进制镜像配置：

```bash
npm config set better_sqlite3_binary_host_mirror https://npmmirror.com/mirrors/better-sqlite3
```

### 方式 B：在 Assay 仓库内使用（开发/贡献）

**准备一次（在 Assay 仓库）**：

```bash
npm run setup     # npm ci + npm run build + npm link
```

`npm link` 会把 `assay` 链接到 npm 全局前缀，之后在任何项目目录都能直接运行。若链接失败，仍可使用完整路径 `node <assay目录>/packages/cli/dist/index.js <命令>`。

**接入一个项目**：

```bash
cd <目标项目>
assay start       # 交互询问验收目标；直接回车使用默认目标
```

脚本/非交互场景：

```bash
assay start --goal "<本任务的验收目标>" --yes

# 或在 Assay 仓库里指定其他项目目录（等价入口）
npm run onboard -- --project <目标项目目录> --goal "<本任务的验收目标>"
```

`assay start` 是 `onboard` 的友好入口，完成 `init → 编译 Pack → 冻结（自动写 digest/签字）→ lint → 试跑一次 → 安装 Claude Code Hook`，并写出：

- `<项目>/assay.config.json` 与 `.assay/assay.db`
- `<项目>/pack.yaml`：冻结的 Pack（自动写入 `digest` / `status: frozen` / `approved_by` / `approved_at`）
- `<项目>/.assay/claude-code.json` 与 `<项目>/.claude/settings.json`：Claude Code hooks，默认 `audit`（不阻断结束）

**确认状态**：

```bash
assay status      # config / database / Pack / Hook / 最近 verdict / 下一步
assay manual      # 打开 HTML 手册
```

常用选项：

- `--approved-by <name>`：指定签字人；默认取 `git config user.name`，取不到时用系统用户名，命令会打印实际签字人。
- `--skip-run`：跳过安装后的试跑；`--force`：重新编译并冻结；`--pack <file>`：直接使用已有 Pack；`--workspace <dir>`：验证项目子目录。
- 若被验证工作区就是项目根目录，命令会自动把 `evidence_dir` 移到项目同级的 `.assay-evidence/<项目名>`（runtime 要求证据目录位于工作区之外，`assay init` 的默认值在单项目布局下会被拒绝）。
- 模板 Pack 要求目标项目有 `package.json` 和可被 `node --test` 发现的测试；没有测试时仍会完成安装，但试跑结果会反映“无法给出有意义的 PASS”。自定义验收可用 `--pack` 指定手写 Pack。
- 完成后在目标项目中重启 Claude Code 会话以加载 hooks；`assay doctor --host claude-code` 可检查宿主状态。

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

# P1-A 新鲜度 DoD 与冻结样本校验
node fixtures/p1/run-dod.mjs
node fixtures/p1/hash-fixtures.mjs --check

# P2 完成门禁：默认 audit，不阻断；enforce 仅用于已签核的 qualified Pack
npm run assay -- gate run --pack demo/coding-negative-discount/pack.yaml --workspace demo/coding-negative-discount --mode audit --host cli
npm run assay -- gate review <completion_request_id> --result correct|incorrect|unknown --reviewer <name>
npm run assay -- gate report --out .assay/gate-report.json
node fixtures/p2/run-dod.mjs

# P3 跨 Agent 协议：统一事件、Mock Host、契约测试与跨宿主一致性
npm run assay -- doctor --host claude-code
node fixtures/p3/run-dod.mjs

# P4 回归资产：场景导出/回放、样本库、CI、Pack diff 与导出
npm run assay -- scenario export --run <run_id> --out .assay/scenario --mode evidence
npm run assay -- scenario replay .assay/scenario --json
npm run assay -- sample list --dir fixtures/p4/samples
npm run assay -- pack diff <rev_a> <rev_b> --pack-id <pack_id> --json
npm run assay -- ci --pack fixtures/p1/packs/clean.yaml --workspace fixtures/p1/workspaces/base --policy fixtures/p4/ci-policy.json --report junit.xml
npm run assay -- export run <run_id> --target langsmith --out .assay/export.json
node fixtures/p4/run-dod.mjs
node fixtures/p4/hash-fixtures.mjs --check

# P5 可信经验输出：结果凭证、覆盖范围、离线校验与撤销快照
npm run assay -- credential key generate
npm run assay -- credential issue --run <run_id> --usage-scope EXPERIENCE_SOURCE --out .assay/credentials/cred.json
npm run assay -- credential snapshot --out .assay/revocations
npm run assay -- credential verify .assay/credentials/cred.json --keys .assay/keys --snapshot .assay/revocations/latest.json --json
npm run assay -- credential assert .assay/credentials/cred.json --dimension <dimension> --context '{"workspace-fingerprint":"whf-1:..."}' --keys .assay/keys --snapshot .assay/revocations/latest.json --json
npm run assay -- credential revoke <credential_id> --reason "<text>" --by <name>
npm run assay -- credential contract validate fixtures/p5/consumption-contract.claude-mem.json
node fixtures/p5/run-dod.mjs

# P6 浏览器与企业场景：四类只读 Provider、企业控制面与 DoD
npm run fixtures:check:p6
npm run test:dod:p6
npm run test:p6:browser-e2e   # 可选；需要本机 Chromium 家族浏览器
# 真实 PostgreSQL 验证（本地一次性容器；不得使用生产凭据）
ASSAY_PG_ADMIN_PASSWORD=<local-admin-pw> ASSAY_PG_READONLY_PASSWORD=<local-readonly-pw> npm run test:p6:postgres-rbac
ASSAY_PG_ADMIN_PASSWORD=<local-admin-pw> ASSAY_PG_CONTROL_PASSWORD=<local-control-pw> ASSAY_PG_RLS_PASSWORD=<local-rls-pw> npm run test:p6:postgres-control-plane
npm run assay -- enterprise bootstrap --name <tenant>
npm run assay -- enterprise serve --port 8787

# P7 标准与生态：规范一致性、Provider SDK、基准与红线
node fixtures/p7/run-dod.mjs
node fixtures/p7/benchmark/run.mjs
node fixtures/p7/benchmark/verify-report.mjs
node fixtures/p7/red-lines.mjs
node fixtures/p7/interop/run-conformance.mjs
node fixtures/p7/interop/clean-room/run.mjs
node fixtures/p7/users/retention.mjs
npm run assay -- provider conformance --module fixtures/p7/reference-provider/provider.mjs --samples fixtures/p7/reference-provider/acceptance-samples.json
npm run assay -- provider certify --module fixtures/p7/reference-provider/provider.mjs --samples fixtures/p7/reference-provider/acceptance-samples.json --out .assay/provider-certification.json
npm run assay -- provider verify-certification fixtures/p7/reference-provider/certification.json --samples fixtures/p7/reference-provider/acceptance-samples.json --require-certified

# 安装 Claude Code Hook 到项目级 .claude/settings.json（--write 才会写文件）
npm run assay -- hook install --pack <pack.yaml> --workspace <dir> --mode audit --write

# MCP v1（stdio）：Agent 主动验证；审批/篡改工具不暴露
npm run assay -- mcp serve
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

## P1 已实现（出口已关闭，Windows + Linux 范围）

- `packages/runtime`：`whf-1` 工作区指纹（相对路径、内容、文件类型、符号链接目标；内置忽略目录；同大小且恢复 mtime 的修改仍可检测）；最终指纹比对与 `STALE_EVIDENCE` 降级。
- `packages/providers`：TestProvider 运行前后指纹、`WORKSPACE_CHANGED_DURING_TEST`、结构化 junit-xml/json/tap 用例映射、`RUNNER_EXIT_MISMATCH` 安全失败；GitProvider `protected_paths` 带 HEAD 基线、具体违规文件与 diff，无基线/无 diff 安全失败为 `UNKNOWN`。
- `packages/schemas`：接受 `spec_version 0.2.0`，要求显式 `fingerprint.include/exclude`；支持 Pack `unverifiable` 声明；Verdict `freshness` 支持 `FRESH / STALE / NOT_EVALUATED`。
- `packages/storage`：migration 2 新增 `fingerprints` 表，按 `run_id` / `evidence_id` 绑定算法版本、范围摘要、文件数与覆盖缺口。
- `packages/cli`：`report show` 输出四段式报告 v1；③ 段始终存在，④ 段带修复建议与人工覆盖记录；`pack compile` 生成 draft Pack。
- `packages/compiler`：Node 纯模板 Contract Compiler v1（测试 Profile、指纹、锁文件、`protected_paths`、`unverifiable`）；支持锁文件 report-only/强制保护与外部模型草案的 Schema/Provider 校验。
- `packages/qualification`：四类 Qualification、静态反例、误拒/误放统计、`qualified` Pack 生成；`assay pack qualify` 支持 per-Pack manifest、`--out-qualified` 与 `--register` 写回。
- `assay shadow record/review/report`：非阻断记录假设门禁动作、人工复核与误拒/UNKNOWN 基线报告。
- `fixtures/p1/shared`：`p1-shared-v1` 共享样本集（20 正确 + 20 错误 + 10 对抗，已签字 approved）与 Qualification 报告。
- `shadow/real-repos`：4 个真实开源仓库（`python-markdown`、`pluggy`、`itsdangerous`、`more-itertools`）的 P1-C/P2-A 比例验收数据：33 条请求、33 条复核正确、误拒 0%、UNKNOWN 0%，含可复跑脚本、Pack、原始 JSONL/DB 与证据。
- `shadow/buy-der`：早先的 `D:\Study\buy-der` 单仓库 Shadow 试点（1 仓库 / 6 请求 / 6 条复核正确），保留为工具可用性证据，未并入比例验收。
- `demo/p1-coding`、`demo/p1-devops`：Coding 与本地模拟 DevOps 演示，Windows/Linux 一键跑通。
- `scripts/verify-platform.mjs`：一键复验 build/tests/P0/P1/共享集/演示，并归档当前平台证据。
- `fixtures/p1`：干净 PASS、真实 FAILED、测试期间修改、跨检查过期证据、同大小回填 mtime、`protected_paths` 修改/无基线样本；Windows 与 Linux 指纹一致。
- `.gitattributes`：文本文件统一 LF，避免 Windows CRLF 检出改变内容指纹。

## P2 已实现（出口已关闭，附条件）

- `packages/gate`：纯函数 `decide` 决策表（PASS/audit/enforce/宿主降级/修复预算/重复签名）、`decideSafe` 故障安全、`runGate` 端到端验证服务、失败签名与幂等键、修复状态持久化、P2-A Shadow 汇总（3 仓库/30 请求/20 条正确口径）。
- `packages/storage`：migration 3 新增 `HUMAN_OVERRIDDEN`、`completion_requests`、`remediation_state`、`host_events`、`claims`；完成请求按 request id + 工作区指纹幂等；人工覆盖任务状态。
- `packages/adapters/claude-code`：五类 Hook 事件标准化；`Stop` 输出 `decision:"block"` + 仅缺失条件反馈；`systemMessage` 显示 audit/未强制/未验证；Hook 故障 fail-open 且落审计；项目级 settings 合并写入（不改用户级设置）。
- `packages/mcp`：stdio JSON-RPC 服务，7 个 Agent 工具（`assay_task_start`、`assay_pack_propose`、`assay_pack_get`、`assay_claim_submit`、`assay_verify`、`assay_verdict_get`、`assay_report_get`）；4 个禁用工具判拒并审计；`assay_verify` 固定 audit；无项目配置时仍可 initialize。
- `packages/cli`：`gate run/show/review/report`、`hook install/claude`、`task show`、`mcp serve`；`verdict override` 在 `NEEDS_REVIEW`/`UNVERIFIED_CLOSED` 下把任务推进到 `HUMAN_OVERRIDDEN`。
- `packages/runtime`：报告 v1 移入 runtime，CLI 与 MCP 共用同一四段式报告实现。
- `fixtures/p2`：19 个 DoD 场景、五类 Hook 事件样本、Claude Code 2.1.346 headless 宿主实测报告。
- `shadow/real-repos/enforce-pilot`：真实仓库 per-Pack Qualification（20 正确/20 错误/10 对抗/10 静态无效 Pack）、`qualified` + `enforce_eligible` Pack、enforce 通过/阻断/确认参数保护试点，以及项目级 `.claude/settings.json` 五类事件与 systemMessage 实测。
- `doc/P2_验收记录.md`：逐项 DoD、宿主实测、P2-A 数据、enforce 试点、边界与遗留观察项。
- `doc/P2_enforce_签核与试点.md`：产品/技术/QA/安全四角色代理代签、试点范围限制与再审条件。

## P3 已实现（协议底座 + Claude Code / Hermes；阶段出口已关闭）

- `packages/core`：统一事件模型 `AssayEvent`（`event_id`、`idempotency_key`、`host`、`host_version`、`adapter_version`、`occurred_at`、`trust=HOST_OBSERVED`、Pack 绑定字段）、事件摘要、宿主适配器描述与版本范围比较。
- `packages/schemas`：独立版本化的 `event` JSON Schema（`spec_version 1.0.0`），与 Pack `spec_version` 解耦；`validateEventDocument` 同时校验 payload 摘要与 completion 事件必填字段。
- `packages/storage`：migration 5 新增 `protocol_events` 与 `protocol_event_conflicts`；同一 `event_id + idempotency_key` 只处理一次，同键不同负载摘要进入冲突表，原事件不被覆盖。
- `packages/gate`：`ingestProtocolEvent` 统一事件摄入；冲突写审计 `PROTOCOL_EVENT_CONFLICT`。
- `packages/adapters/mock-host`：可编程宿主模拟器（生命周期回放、工具失败注入、不调用验证器、无 Hook 降级、重复完成、协议冲突、门禁异常、六类事件样本），作为 CI 契约测试基座。
- `packages/adapters/contract`：Adapter Contract Test 运行器（9 个适配器场景 + 事件 Schema + 自述不升级为证据）、能力矩阵 catalog 与宿主版本探测；`assay doctor --host` 使用同一 catalog。
- `packages/adapters/claude-code`：迁移到统一事件层；声明 `>=2.1.0 <3.0.0` 版本范围与 `2.1.346` 已验证版本；版本越界拒绝加载；冲突事件不调用门禁；无 Hook 能力时标记降级。
- `packages/adapters/hermes`：Hermes L2 Python 薄插件（`on_session_start` / `post_tool_call` / `pre_verify` / `on_session_end`）；`pre_verify` 调用 Assay Gate，FAILED → `{"decision":"block"}` 同会话继续；声明 `>=2026.9.24 <2027.0.0`；12 项 Python 契约测试。
- `packages/cli`：`doctor --host <name>` 输出实测能力矩阵；`hook install` 通过 `claude --version` 探测并写入宿主版本。
- `fixtures/p3`：统一事件/幂等/冲突校验、工作区变化幂等、Mock Host 8 场景、Claude Code 契约 11/11、Hermes 契约 12/12、跨宿主一致性 20 组 × 3 次 × 4 路径（verdict 60/60、失败条件集合 60/60、工作区指纹 60/60、期望匹配 240/240）、`doctor` 诚实性检查。
- `fixtures/p3/hermes`：真实 Hermes `2026.9.24` + 真实模型 e2e；PASS 放行并 `verified`，FAILED → `deny_continue` 同会话继续，重复失败升级 `request_review`。
- `doc/P3_验收记录.md`：DoD 对照、Claude Code + Hermes 均发布、阶段出口已关闭、平台边界与观察项。
- `doc/P3_能力核实.md`：Claude Code / Hermes / Mock Host / MCP / CLI 的已核实能力；DSH/WorkBuddy/pi 兼容但不验证。
- **本阶段范围**：P3 只验证 Claude Code + Hermes；两家必需宿主均已发布，阶段出口已关闭。
- **平台边界**：Hermes 的 L2 真实模型证据记录于 Windows；Linux 验证确定性契约与跨宿主驱动，不调用模型。
- **兼容但不验证（不阻断）**：DeepSeek Harness、WorkBuddy、pi 及其他 MCP/CLI Agent。只保留 L1 主动验证路径，不实现适配器、不发布承诺、不计入 P3 出口；不得写成“已支持/已强制”。

## P4 已实现（回归资产；本地 DoD 通过，阶段出口按范围例外关闭）

- `packages/core`：场景、样本、CI policy、工作区包的类型与版本常量。
- `packages/schemas`：`scenario.schema.json`、`sample.schema.json`、`ci-policy.schema.json`；场景语义校验要求 Pack 快照摘要一致、失败条件集合与逐检查期望一致。
- `packages/regression`：证据回放（不调用 Provider）、环境复跑（一次性工作区、`REPLAY_LIMITED` 降级）、工作区包与脱敏、失败转样本候选与人工审批入库、Pack diff 与历史影响、CI（JUnit/策略/隔离）、LangSmith 兼容导出。
- `packages/cli`：`scenario export/replay`、`sample candidates/approve/list`、`pack diff`、`ci`、`export run`。
- `fixtures/p4`：8 个冻结场景（7 evidence + 1 environment）、53 条样本、DoD runner、fixture hash、本地等价 PR 表格与导出证据。
- **取证口径**：证据回放 7/7 一致、Provider 调用 0；环境复跑 1 个真实 FAILED；样本 53 条（真实 3 条）；CI 退出码 0/1/2/3、策略不改写 verdict、JUnit 带失败条件与流水线决定；Pack diff 不改写历史 verdict；replay/CI 业务写 0。Windows 与 Linux `verify:platform` 均 16/16。
- **外部证据范围例外**：远端 PR 展示未创建；供应商托管 LangSmith/Braintrust/Kitaru 未实机接收。项目所有者于 2026-12-13 批准将两项降级为遗留观察项并关闭 P4 阶段出口；本地接收端结果与等价表格不替代外部证据，不得写成已对接/已展示。详见《P4 验收记录》§5。

## P5 已实现（可信经验输出；真实 Claude-Mem 接入补验，阶段出口已关闭）

- `packages/core`：结果凭证、覆盖描述符、上下文要求、撤销快照、消费契约类型；规范化摘要与 `dimension=` 条目解析。
- `packages/schemas`：`credential.schema.json`、`revocation-snapshot.schema.json`、`consumption-contract.schema.json` 与语义校验（MACHINE_PASS/HUMAN_ATTESTATION 分型、用途/上下文约束、快照间隔与链元数据）。
- `packages/storage`：migration 6 新增 `credential_registry`、`credential_revocations`、`credential_derived`、`revocation_snapshots`；提供结果/证据链接读取，撤销追加不改写原凭证。
- `packages/credential`：Ed25519 密钥生成/轮换/可选口令加密；从 run 派生覆盖范围并签发凭证；离线校验摘要/签名/用途/过期/撤销；`assert_usable_for` 统一判定；撤销级联、签名快照与序列连续性检查。
- `packages/cli`：`credential key generate/rotate/list/export`、`credential issue/verify/assert/revoke/snapshot/derived/show`、`credential contract validate`。
- `fixtures/p5`：DoD runner、机器可读消费契约参考、DoD 报告与口径说明。
- `fixtures/p5/claude-mem`：真实 Claude-Mem `17.3.7` MCP 接入 runner（`mcp-client.mjs`、`consumer.mjs`）、证据 `evidence-win32.json` 与接入边界说明；`npm run test:p5:claude-mem` 复跑，默认清理专用项目测试数据。
- **取证口径**：25/25 构造反例拦截并给出原因；朴素复用误用 25 次，契约判定 0 次；43/43 受签名字段/结构注入篡改失败；本地撤销快照 300 秒；派生 Skill/记忆条目可追溯；私钥扫描干净；`HUMAN_ATTESTATION` 与 `MACHINE_PASS` 在 Schema、签名用途、下游消费三处分离。Windows 与 Linux `verify:platform` 均 17/17；最终测试 Windows 226 通过 + 1 平台跳过、Linux 227/227。
- **真实下游接入与阶段出口**：2026-12-14 通过 Claude-Mem `17.3.7` 的 MCP `save_memory` / `dumb_search` / `get_observations` 完成真实写入、回读、`credential_id + dimension` 幂等、撤销快照推进与撤销后拒绝复用；专用项目清理后搜索/读取/DB 均为空。P5 阶段出口据此关闭。范围仅限该下游版本与 Windows 宿主；Claude-Mem 记忆为追加写，撤销由新鲜快照 + recall 门禁传播，不代表旧文本自动消失；smart search 的 Chroma 依赖不构成核心证据前提。详见《P5 验收记录》§3.7、§5 与 `fixtures/p5/claude-mem/README.md`。

## P6 已实现（浏览器与企业场景；阶段出口已关闭）

- `packages/core` / `packages/schemas`：四类新 Provider 名称与配置类型；Pack Schema 增加 Browser / Database / Enterprise API / Kubernetes 配置与语义校验。
- `packages/providers`：`BrowserProvider`（Mock 驱动 + CDP 真实驱动、截图遮罩、网络摘要、页面-后端交叉验证、会话复用声明）、`DatabaseProvider`（SQLite 与 PostgreSQL 只读、PostgreSQL 角色审计/会话只读/写探针、SQL 守卫、超时/行数上限、敏感列拒绝）、`EnterpriseApiProvider`（对象 ID、`submitted`/`effective`、权威源交叉验证）、`KubernetesProvider`（只读 RBAC 探针、版本/配置/迁移一致性）。
- `packages/storage`：migration 7 新增租户、主体、Runner、任务、工件、Secret 租约、保留策略与租户审计链表。
- `packages/enterprise`：控制面存储与认证、租户隔离、Runner 注册/心跳/吊销、Secret Broker（AES-256-GCM、单次使用、并发条件更新、租户+Runner 绑定）、审计 NDJSON 哈希链（PostgreSQL 租户级 advisory lock）、保留策略、HTTP 控制面与 Worker；`database.ts` 提供 SQLite/PostgreSQL 适配层；`sql/postgres.sql` 的运行时与非 owner RLS 已实测。
- `packages/cli`：`enterprise bootstrap`、`enterprise serve`、`enterprise audit export`。
- `fixtures/p6`：204 条冻结样本（Browser 20/20/10、Database 20/20/14、Enterprise API 20/20/10、Kubernetes 20/20/10）、DoD runner、真实浏览器 E2E、真实 PostgreSQL RBAC/控制面、真实 k3s、真实 Keycloak 脚本与证据、AI 安全评审记录与说明。
- **取证口径**：本地 DoD `local_dod_ok=true`；Browser 50/50、Database 54/54、Enterprise API 50/50、Kubernetes 50/50；租户隔离 11/11；Secret canary 6 类工件零泄漏；企业演示任务 `PASS`、吊销 Runner 401、审计链有效、全部 loopback；Windows 与 Linux `verify:platform` 均 19/19；Windows 全量测试 264 项（263 通过 + 1 平台跳过），Linux 264/264。真实 PostgreSQL 16.16 只读 RBAC/控制面、真实 k3s v1.31.5、真实 Keycloak 26.0.8 证据通过；AI 代理安全签核 `APPROVED_WITH_CONDITIONS`。**`stage_exit_ready=true`（五项阻断缺口全部关闭，无范围例外）**。
- **真实系统边界**：k3s 为单节点 Docker 集群，Keycloak 为 dev mode + H2；二者是真实开源系统与真实 API，但不是生产部署，不得写成多节点/HA/生产身份系统。AI 代理签核不是独立第三方评审/渗透测试/人类签字；RLS owner 绕过、审计无外部锚定、主密钥进程内存、TLS/限流/KMS/HSM/HA 未实现，**不得宣称生产可用**。详见《P6 验收记录》§7 与《P6 安全评审记录》。

## P7 已实现（标准与生态本地交付；阶段出口按范围例外关闭）

- `packages/sdk`：公开 Provider SDK（`capabilities / validate / collect / health / metadata` 五部分）、一致性套件 `runProviderConformance`、认证 `certifyProvider`、`providerUsageDecision`（未认证 Provider 禁止进入 enforce）；`PROVIDER_SDK_VERSION=1.0.0-rc.1`。
- `packages/cli`：`assay provider conformance/certify/verify-certification`，第三方 Provider 可在不修改 Assay 源码的情况下运行一致性测试、生成认证记录并独立校验认证接收。
- `doc/P7_Pack规范_v1.0.md`：RC.1 规范文本（`spec_version` 语义、向后兼容/废弃策略、Pack 不变量、Provider SDK 契约、一致性要求、能力与边界声明、v1.0 升级条件）。
- `fixtures/p7`：DoD runner、50 已知正确 + 50 已知错误 + 30 对抗样本的冻结公开基准、3 条真实 itsdangerous 样本补充基准（Windows 宿主，3/3 期望匹配）、8 条全局红线回归、参考第三方 Provider（Assay 自写参考实现，非外部团队）、受控 Pack 模板库与下游采信复核。
- **取证口径**：合成基准误放率 0（0/80）、已知正确误拒率 0（0/50）、已知正确 UNKNOWN 率 0（0/50）、对抗样本阻断率 100%（30/30）、期望匹配 130/130；真实样本补充 3/3 期望匹配（误放 0/1、误拒 0/2，依赖宿主机 Python venv，仅 Windows）；Pack 生成有效率 20/20，合同覆盖率 20/20；跨宿主一致性引用 P3 证据 240/240；额外 Token 0。8 条红线回归 8/8。参考 Provider 通过 13/13 一致性检查并认证通过（误放 0、误拒 0，`attestation.external_party=false`）。
- **互操作与认证接收**：`fixtures/p7/interop/` 提供不可变 `spec-manifest.json`、20 个 Pack 用例、6 个三态场景、参考检查器与不导入 Assay 包的 clean-room 实现（20/20 + 6/6；Provider 13/13 认证）；`assay provider verify-certification` 独立重算认证摘要与样本摘要。
- **真实用户留存工具**：`fixtures/p7/users/retention.mjs` 实现冻结口径（4 周连续 + 第 5 周活跃 + ≥60%）；内置 cohort 是合成演示（4/5，`real_cohort=false`），不冒充真实证据。
- **范围例外（阶段出口已关闭）**：外部团队互操作、非 Assay 团队 Provider、5 名真实用户 4 周留存三项 external 证据未取得，由项目所有者于 2026-12-14 批准为范围例外；另有独立外部环境复现与独立安全/规范审计两项遗留观察项。合成基准为公开划分，没有隐藏划分，不得据此宣称泛化能力；P4 的 3 条真实样本已单独纳入 `real-report.json`（3/3，Windows 宿主、依赖本机 Python venv），不是隐藏划分、跨 Provider 覆盖或独立复现。
- **下游采信**：P7 复核 P5 Claude-Mem 17.3.7 证据（`unverified` 写入拦截、撤销后拒绝复用、快照 stale 拒绝），范围仅限该版本与 Windows。详见《P7 验收记录》与《P7 阶段出口决定》。

## 边界声明（对外必须同时出现）

**Assay 能做的**

- 判断“在指定时间、指定 Pack、指定证据范围内，任务是否满足验收条件”；
- 指出哪些条件已验证、哪些只有自述、哪些根本没有验证；
- 在 Agent 结束时提供可强制、可审计的门禁；
- 把可信结果以带覆盖范围的凭证形式输出。

**Assay 不能做的**

- 证明代码绝对无 Bug；
- 保证用户意图被正确理解（意图确认是另一件事）；
- 证明验证器本身绝对无缺陷；
- 抵抗拥有同机最高权限的恶意 Agent（本地模式）；
- 替代评测平台、记忆系统、Skill 平台。

上述两组表述必须同时出现在 README、官网首屏与凭证使用文档中；只讲“能做的”或把规划写成已实现，均视为对外表述违规。
