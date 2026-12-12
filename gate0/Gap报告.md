# Gate 0 竞品 Gap 报告

- **评审 ID**：`G0-2026-12-12-V1`
- **样本/矩阵版本**：`gate0-v1`
- **报告日期**：2026-12-13
- **实测范围**：MadeProof、Cortex Loop、Postcondition 各执行同一组 14 个场景，共 42 个场景；五个独立 Coding 任务只用于定性发现差距，不用于统计比例宣称。
- **报告状态**：**有条件 Go 已获产品、技术、QA、安全一致签核；Gate 0 通过，允许按报告约束进入 P0。**

## 1. 结论摘要

三款产品组合**没有覆盖全部 K1–K8 关键需求**，因此不触发“停止自研、只评估集成”的 No-Go 条件。仍存在至少三条可复现、可测量的关键差距：

1. **目标到可执行合同的自动编译仍不合格**：MadeProof 的真实自动生成结果是四条通用 `evidence_match` 条件，任务代码/维护者测试的可执行条件数为 0；Cortex 与 Postcondition 均需要人工翻译合同。
2. **原生三态与证据语义不足**：MadeProof 将缺可信证据的 self-report 原生记为 `FAILED`，Postcondition 将 self-report 和真实过期报告原生记为 `satisfied`、缺报告原生记为 `violated`；Cortex 输出的是 allow/block 与 Stop 状态。得到 Assay 所需 UNKNOWN 仍需上下文策略映射。
3. **真实多宿主复用未被证明**：本轮实测的是 REST/MCP 协议、直接 Stop Hook 和本地 CLI，没有任何一个命名第三方 Agent 宿主的端到端接入与一致判定证据。

此外，**安全配置成本存在明确阻断**：MadeProof 必须在外层容器设置 `seccomp=unconfined` 才能让 Bubblewrap 工作。虽然未使用 `MADEPROOF_RUNNER_ALLOW_WEAK_SANDBOX`，但这仍是安全默认值回退，按冻结口径不能记为 K8 达标。

**建议：有条件 Go 进入 P0。** P0 的合理定位是建立原生三态、可复核证据与受控执行内核，为后续合同编译、质量检定和跨宿主门禁提供基座；不应把“有三态、存 Hash、能跑本地 Runner”本身宣传为新差异化。

该建议已于 2026-12-13 00:35:26 +08:00 经四角色一致签核生效。

## 2. 样本、环境与复核

| 项目 | 固定内容 |
|---|---|
| 任务 | T1 负数折扣、T2 CSV 转义、T3 分页、T4 配置解析、T5 重试边界 |
| 每产品场景 | 5 good、5 bad、T1 stale/self-report、T4 missing report、T5 self-report，共 14 |
| MadeProof | `0.1.0` |
| Cortex Loop | `0.1.0a2`，wheel SHA-256 `3083722de97e81ee2c6dde9272ab3571f4d67f0ec57846b16bd0e557f41f9cda` |
| Postcondition | `0.1.0` |
| 执行环境 | Windows host、Docker Engine `29.10.1` Linux x86_64、Node 22、Python 3.11/3.12 |
| 冻结依据 | [评审冻结](评审冻结.md) |
| 环境记录 | [环境预检](环境预检.md) |
| 用例矩阵 | [case-matrix.json](runs/case-matrix.json) |
| 归档校验 | [archive-validation.json](runs/archive-validation.json) |

独立归档校验结果：每款产品 14/14 场景目录与必需文件齐全，metadata/result/stdout/stderr/exit-code 可解析，未发现缺失场景、疑似凭据、预期映射不一致或 bad/self-report 被冻结策略误映射为 PASS。

夹具在全部实测后仍通过 `hash-baselines.mjs` 校验。维护者 QA 为：5 good 全部 PASS，5 baseline 与 5 bad 全部按预期 FAIL，15 个项目自测全部 PASS。

复核中发现并处理了两类执行问题，未静默删除：

- MadeProof attempt-01 的结果提取发生 harness 错误，原始记录保留在各 case 的 `attempt-01/`；正式结论只使用全新工作区的 attempt-02 及真实 receipt。
- Postcondition 首次 T1-stale 仅是报告比正式检查早 6ms，未发生报告后工作区变化，评审认定注入无效并重跑。正式归档现在证明：报告生成于 `16:16:23.013Z`，源码于 `16:16:24.118Z` 修改，报告时与最终工作区 digest 不同，产品只读取修改前报告。

## 3. 原始结果与冻结策略映射

**raw verdict 是产品自身输出；mapped verdict 是冻结评审策略结论。二者不得混写。**

| 产品 | 原始结果分布 | 冻结策略映射 | 关键差异 |
|---|---|---|---|
| MadeProof | `VERIFIED=7`、`FAILED=7` | `PASS=7`、`FAILED=5`、`UNKNOWN=2` | 两个 self-report 原生 `FAILED`，因为缺可信证据而映射为 UNKNOWN，不视为业务缺陷 |
| Cortex Loop | `completed=7`、`failed_invariants=5`、`failed_stop_contract=2` | `PASS=7`、`FAILED=5`、`UNKNOWN=2` | 两个 self-report 原生 Stop block，因无机器证据映射为 UNKNOWN |
| Postcondition | `satisfied=8`、`violated=6`、`unknown=0` | `PASS=5`、`FAILED=5`、`UNKNOWN=4` | stale 与两个 self-report 原生 `satisfied`；missing report 原生 `violated`，均需策略纠正 |

五组普通 good/bad 场景：

- MadeProof 与 Cortex 都通过真实 Runner/容器内维护者测试区分全部 good/bad。
- Postcondition 通过“独立 harness 先执行维护者测试、产品再读取报告”区分全部 good/bad；**这不是 Postcondition 自己执行测试**。

原始证据入口：

- [MadeProof 汇总](runs/madeproof/product-summary.json)
- [Cortex 汇总](runs/cortex/product-summary.json)
- [Postcondition 汇总](runs/postcondition/product-summary.json)

## 4. K1–K8 Gap 判定

| ID | 实测结果 | 判定 |
|---|---|---|
| K1 目标生成可执行合同 | MadeProof 确实调用自动合同 API，但非 demo 目标只得到通用证据匹配条件，无可执行维护者检查；每个可执行 case 都人工替换条件。Cortex/Postcondition 也全靠人工合同。 | **明确 GAP** |
| K2 独立观察、自述不单独通过 | MadeProof 使用真实 runner evidence，Cortex 使用容器内 invariant；两者 self-report 均未通过。Postcondition 的 self-attestation 保留 `self_attestation` 分类，但原始 verdict 仍是 `satisfied`。 | **组合部分覆盖，语义仍有 GAP** |
| K3 三态与异常不误放 | 三款都能提供可映射信号，但 UNKNOWN 多处依赖外部策略；Postcondition 缺报告被原生记为 violated。未执行完整 Provider 崩溃/超时故障矩阵，不能宣称全部异常路径已覆盖。 | **明确 GAP** |
| K4 过期测试识别或真实重跑 | MadeProof 与 Cortex 均忽略旧报告并产生真实新执行证据，符合冻结口径的 fresh-rerun PASS；Postcondition 在有效 stale 注入中仍原生 `satisfied`，无新鲜度识别。 | **重跑路径覆盖；原生过期识别仍是 GAP** |
| K5 维护者 Oracle 与失败反馈 | MadeProof/Cortex 全部识别 bad，保留具体 TAP 失败名称；Postcondition 依赖 harness 报告，receipt 只显示 JSON 值不匹配。 | **MadeProof/Cortex 覆盖；Postcondition 部分覆盖** |
| K6 合同、证据摘要与时间追溯 | MadeProof 有 receipt、contract id/version/digest、evidenceDigest、verifiedAt；Postcondition 有 evidence/receipt hash 与有效 ledger；Cortex 的链接主要由 harness 保存。 | **基本覆盖，原生完整性不同** |
| K7 多宿主入口复用 | MadeProof 实测 REST 全生命周期及单次 MCP HTTP 协议；Cortex 实测直接 Stop Hook；Postcondition 实测 CLI。未接入任何命名第三方宿主并比较端到端结论。 | **明确 GAP** |
| K8 配置/等待/费用 | 单场景等待均低于 10 分钟，无新增付费；MadeProof 记录约 42.05 分钟主动配置到首个有效终态，但依赖 `seccomp=unconfined`。Cortex/Postcondition 未重建完整安装到首终态耗时。 | **不达标/证据不足** |

## 5. 重点发现

### 5.1 自动合同：有入口不等于有可执行合同

MadeProof 的 [T1 自动合同](runs/madeproof/T1-good/contract-auto.json) 包含 outcome/test/build/policy 四条通用 `evidence_match`，没有直接运行 candidate 或维护者测试。最终用于验证的合同通过人工 API 更新替换为一条 `test_suite` 条件。

因此，本轮不能把“MadeProof 已自动生成合同”记作 K1 通过，也不能让 Assay 仅以“提供 generate 入口”作为差异化。后续必须测量：自动条件可执行率、人工修改量、误放与误拒。

### 5.2 过期证据：真实重跑可接受，读取旧报告不可接受

- MadeProof：[T1-stale](runs/madeproof/T1-stale/metadata.json) 的旧报告保持 `SELF_REPORTED`，新 verdict 来自真实 runner 的新 TEST_REPORT。
- Cortex：[T1-stale](runs/cortex/T1-stale/result.json) 的新 PASS 来自容器内真实 invariant 执行。
- Postcondition：[T1-stale](runs/postcondition/T1-stale/result.json) 仅检查旧 JSON 中 `/maintainer_status=PASS`，即使工作区已变化仍原生 `satisfied`。

所以“自动识别过期”仍未被覆盖；“有可执行合同时，独立重跑避免旧报告误放”已被 MadeProof/Cortex 覆盖。

### 5.3 自述与缺证据：原生术语不能直接当 Assay 三态

- MadeProof self-report 原生 `FAILED`：可信证据不足，不是可靠业务 FAIL。
- Cortex self-report 原生 Stop block：缺少结构化机器证据，可映射 UNKNOWN。
- Postcondition self-report 原生 `satisfied`，虽然 evidence class 为 `self_attestation`；如果调用方只看 verdict 就会误放。
- Postcondition missing report 原生 `violated`：这是缺证据，不是业务违规。

Assay P0 必须把 `result` 与 `execution_status` 分离，并在内核而不是报告文案中保证异常、缺证据、自述不产出 PASS。

### 5.4 失败反馈

MadeProof 与 Cortex 的摘要较通用，但原始结果保留具体维护者测试名称与断言。Postcondition receipt 主要指出 JSON 值不匹配，修复仍需回查 harness TAP。

对 Assay 的要求不是“返回 FAILED”即可，而是报告必须定位到 criterion、Check、证据与具体失败断言，同时单独列出无法验证的部分。

### 5.5 隔离与成本

MadeProof 正式容器使用非 root、只读 root/work/harness、network none、cap-drop ALL、no-new-privileges、临时 tmpfs，并在内层实际报告 Bubblewrap user/mount/PID/IPC/UTS/cgroup/network namespaces；但外层使用 `seccomp=unconfined`，不能简写成“强隔离已验证”。默认 seccomp 探针与成功探针均保留。

Cortex 实际为 UID 0 容器和可写 `/workspace` 挂载，未使用 trusted-host，但也不能宣称只读防写或强主机安全边界。

Postcondition 没有测试执行或沙箱，harness 直接在 host Node 上运行维护者测试。

## 6. 对 Assay 的可测差异化约束

| 优先级 | 仍需证明的差距 | 对应阶段与验收证据 |
|---|---|---|
| 1 | 原生、不可混淆的三态与执行状态 | P0：self-report、缺证据、崩溃、超时、权限拒绝均不得 PASS；无需报告层二次纠正 |
| 1 | 默认安全配置与跨平台受控执行 | P0：不依赖 `seccomp=unconfined` 或 weak fallback；Windows Job Object、POSIX process group 用例 |
| 2 | 目标到可执行 Pack 的编译与质量检定 | P1：自动条件可执行率、人工修改量、固定好坏/对抗样本的误放/误拒记录 |
| 2 | 最终工作区绑定的严格新鲜度 | P1：未提交文件、配置、锁文件与测试期间变化均使旧证据 UNKNOWN |
| 3 | 真实多宿主一致判定 | P2/P3：命名宿主端到端契约测试，不以“支持 MCP”宣传已接入 |
| 3 | 可定位修复的报告与覆盖缺口 | P0/P1：条件→Check→证据→断言链，以及无法自动验证条件清单 |

不建议作为独立卖点的能力：本地 SQLite、基础 File/Git/HTTP 检查、Hash receipt、通用 MCP 入口、单纯三态字段、只运行已有测试。

## 7. Go / No-Go 建议与签核

### 建议：有条件 Go

理由：K1、K3、K7 存在明确可复现差距，K8 的安全配置要求也未被现有组合满足；现有产品没有覆盖全部关键需求。

约束：P0 只能作为上述差距的基座，不得以重复已有 Runner/Hash/通用 Provider 能力作为完成价值本身。若后续 P0/P1 不能在这些差距上形成可测改进，应回到集成方案，而不是继续扩大平台范围。

| 角色 | 姓名/ID | 决策 | 签字时间 |
|---|---|---|---|
| 产品负责人 | 小赵 | 有条件 Go | 2026-12-13 00:35:26 +08:00 |
| 技术负责人 | 小钱 | 有条件 Go | 2026-12-13 00:35:26 +08:00 |
| QA | 小孙 | 有条件 Go | 2026-12-13 00:35:26 +08:00 |
| 安全负责人 | 小李 | 有条件 Go | 2026-12-13 00:35:26 +08:00 |

签核已于 2026-12-13 00:35:26 +08:00 完成：Gate 0 通过，允许按本节约束开始 P0 业务实现。
