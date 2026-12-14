# Assay Pack 规范 v1.0（Release Candidate 1）

> **规范状态：`1.0.0-rc.1` — 发布候选，不是最终 v1.0。**
> 按《P7 — 验证标准与生态》§9 的风险规则：未完成至少一轮外部团队仅凭规范实现的互操作验证，不升 v1.0。本文与 `packages/schemas/schemas/` 下的 JSON Schema 共同构成 RC.1 的规范文本；最终 v1.0 需要外部互操作证据与一次兼容性复核。
>
> 规范负责人：Assay 项目（代理签核见《P7 验收记录》）。规范文本不依赖 Assay 私有扩展；任何实现只要能校验下文列出的全部 Schema，即可声明符合 RC.1。

---

## 1. 范围

本规范定义：

1. Verification Pack（验证包）的 `spec_version`、字段语义与不变量；
2. Packet / Evidence / Verdict / Event / Credential 等跨阶段文档的 Schema 引用；
3. Provider SDK 契约与第三方 Provider 认证要求；
4. 兼容性、废弃与一致性（conformance）规则；
5. 对外能力与边界的强制表述。

本规范**不**定义：具体 UI、存储引擎、模型供应商、商业条款，以及任何“通用万能 Pack”。

### 1.1 规范性引用

| 文档 | 路径 | 版本 |
|---|---|---|
| Pack Schema | `packages/schemas/schemas/pack.schema.json` | `spec_version 0.1.0 / 0.2.0` |
| Evidence Schema | `packages/schemas/schemas/evidence.schema.json` | `0.1.0` |
| Verdict Schema | `packages/schemas/schemas/verdict.schema.json` | `0.1.0` |
| Event Schema | `packages/schemas/schemas/event.schema.json` | `spec_version 1.0.0` |
| Credential Schema | `packages/schemas/schemas/credential.schema.json` | `0.2` |
| Revocation Snapshot Schema | `packages/schemas/schemas/revocation-snapshot.schema.json` | `1.0.0` |
| Consumption Contract Schema | `packages/schemas/schemas/consumption-contract.schema.json` | `1.0.0` |
| Scenario / Sample / CI Policy | `packages/schemas/schemas/{scenario,sample,ci-policy}.schema.json` | P4 |

Schema 是规范的一部分；文字与 Schema 冲突时，以“全局红线更严格”的一方为准，并按 §8 变更流程修正。

---

## 2. `spec_version` 语义

Pack 的 `spec_version` 描述**Pack 文档结构**，不是产品版本，也不是 SDK 版本。

| 值 | 语义 | 状态 |
|---|---|---|
| `0.1.0` | P0 基线；`fingerprint` 可省略，不评估最终工作区指纹 | 兼容保留 |
| `0.2.0` | P1 起基线；必须显式声明 `fingerprint.include/exclude`；支持 `unverifiable` 与 `freshness` | **当前推荐** |

规则：

1. 新增**可选**字段不提升 `spec_version` 主版本；实现必须忽略未知的可选字段并在报告中保留原文。
2. 改变既有字段语义、必填性、默认安全行为（例如允许自述升级为证据）必须提升主版本。
3. 实现必须同时校验其声明支持的全部 Schema；不得把未知 `spec_version` 当作通过。
4. `0.2.0` Pack 缺少 `fingerprint`、`allow_self_reported_pass` 不为 `false`、或 `retention=digest_only`（当前保留给未来版本）时，必须拒绝。

---

## 3. Pack 不变量

任何符合规范的实现必须保证：

1. 基础设施异常（Provider 崩溃、超时、权限不足、证据缺失、摘要不一致）绝不产出 `PASS`，只能是 `UNKNOWN`。
2. `SELF_REPORTED` 或 `self_reported=true` 的观察不得升级为独立证据；只有自述时 Verdict 必须为 `UNKNOWN`。
3. 冻结（`frozen` / `qualified`）Pack 的 `digest` 必须与内容一致；`status`、`approved_by`、`approved_at`、`qualification` 不参与摘要。
4. `required` 检查必须全部 `PASS` 且具备独立证据，Verdict 才能为 `PASS`；`unverifiable` 条件必须出现在报告第 ③ 段。
5. 每条 Verdict 必须绑定 `pack_id + pack_revision + pack_digest + evidence_scope + created_at`，缺一无效。
6. 人工覆盖只追加 `HUMAN_OVERRIDDEN` 审计事实，不得改写原始机器 Verdict。
7. 修复只允许重新验证，不得重放历史写操作；自动修复轮数上限为 2（`DEFAULT_REMEDIATION_BUDGET`）。
8. 未验证（`UNKNOWN` / L1 未调用验证器）不得显示为 `PASS`。

---

## 4. Provider SDK 契约

Provider 由五部分组成。前四项是调用接口，第五项是元数据：

| 方法 | 语义 | 失败行为 |
|---|---|---|
| `capabilities()` | 可观察状态、操作、权限、只读/网络/副作用、超时与重试、证据来源、平台、限制 | 抛错即不合规 |
| `validate(check, ctx)` | 参数、权限、路径、安全约束校验；必须在采集前可判定 | 抛错表示拒绝，不得静默 |
| `collect(check, ctx)` | 采集 `CheckOutput`（result / execution_status / observations） | 抛错由运行时降级 `UNKNOWN` |
| `health()` | 可用性与依赖状态 | 抛错即不合规 |
| `metadata`（`ProviderManifest`） | `sdk_version`、`name`、`version`、`vendor`、`description`、只读/网络/副作用、权限、平台、`check_types`、`limitations` | 缺失即不合规 |

### 4.1 观察（observation）要求

- `independently_observed` 必须为 `true`，`self_reported` 必须为 `false`，`provenance` 不得为 `SELF_REPORTED`。
- `provenance` 必须已在该 Provider 的 `capabilities().evidence_provenance` 中声明。
- 非 `UNKNOWN` 结果至少包含一条 observation，且 `collection_error` 必须为 `null`。
- 证据中不得出现凭据、令牌、私钥或 canary secret；敏感值必须脱敏或只输出摘要。

### 4.2 一致性测试与认证

公开一致性套件：`@assay/sdk` 的 `runProviderConformance`（`CONFORMANCE_SUITE_VERSION=1.0.0-rc.1`）。任何实现必须通过：

1. 结构与元数据检查；
2. 非法 check 必须被 `validate` 拒绝；
3. 合法 check 必须被接受；
4. 已知正确 / 已知错误 / 异常样本的结果与 `expected_result`、`expected_execution_status` 一致；
5. 已知错误或异常样本不得产出 `PASS`（误放必须为 0）；
6. 观察完整性、canary 泄漏、重复运行确定性。

认证由 `certifyProvider` 生成 `ProviderCertification`，至少包含：样本集版本与摘要、环境、误放/误拒分子分母、限制、认证状态与 `recommended_use`。

认证接收方不得信任记录自报的状态：必须用 `verifyProviderCertification`（CLI：`assay provider verify-certification --require-certified`）独立重算认证摘要、样本集摘要、误放/误拒阈值与状态一致性；摘要不匹配、样本集不匹配或阈值不满足即为无效认证。

**认证门槛（RC.1）**：

- 误放（known_bad 或 exception 得到 `PASS`）必须为 **0**；
- 已知正确样本误拒率 ≤ 5%；
- 已知正确样本 `UNKNOWN` 率 ≤ 20%；
- Provider 错误数 = 0；
- canary secret 零泄漏；
- 未通过认证的 Provider 只能用于 `audit`，禁止进入 `enforce`。

### 4.3 Adapter SDK（复用 P3 契约底座）

宿主适配器的公开扩展面是 `packages/adapters/contract` 的 Adapter Contract Test：

- 输入：宿主适配器（声明版本范围、Hook/事件映射、降级能力）；
- 用例：9 个适配器场景 + 事件 Schema + “自述不升级为证据”；
- 输出：逐用例通过/失败、宿主能力矩阵与版本探测；
- 要求：未通过契约测试的适配器不得进入 `enforce`，只能在 `audit` 或降级路径运行。

Adapter SDK 与 Provider SDK 共享同一原则：能力必须声明、失败必须降级、自述不是证据。

### 4.4 第三方 Provider 的运行时边界（RC.1）

RC.1 的 `assay pack run` / `gate` 只加载 Assay 第一方 Provider 实现。第三方 Provider 目前只能通过 SDK 一致性/认证工具在独立进程中运行；因此：

- 未认证的第三方 Provider **不可能**进入 RC.1 的 enforce 路径（这是收紧，不是扩展）；
- 认证通过也不等于已接入 CLI/Gate；运行时加载、宿主注册与供应链签核是 v1.0 之前的后续工作；
- 认证记录中的 `attestation.external_party` 必须如实填写；Assay 自有参考实现必须为 `false`。

---

## 5. 向后兼容、兼容性与废弃

向后兼容策略如下：

1. **新增可选字段**：不升主版本；实现必须忽略未知字段但保留原文。
2. **语义变更**：必须升主版本，并提供迁移说明与受影响样本重跑结果。
3. **废弃流程**：先标记 `deprecated`（文档 + Schema 注释），至少保留两个主版本；期间必须继续接受旧字段并给出警告。
4. **移除**：只能在第三个主版本移除，并记录兼容性矩阵。
5. **Pack 摘要**：字段集合或语义变化导致 `digest` 变化时，不得用旧摘要复用历史 Verdict/凭证。
6. **事件 / 凭证 / 消费契约**：各自独立版本化；跨版本消费必须显式声明支持范围，不得“尽力解析”。

---

## 6. 一致性（conformance）要求

一个实现声明符合 RC.1，必须：

1. 能校验 §1.1 中全部 Schema，并对未知 `spec_version`、未知必填字段、非法枚举拒绝；
2. 对 §3 的 8 条不变量提供可执行回归（Assay 的回归见 `fixtures/p7/red-lines.mjs`）；
3. 对 Pack 摘要、证据摘要、Verdict 绑定执行不可变性校验；
4. 在公开基准上报告误放率、误拒率、`UNKNOWN` 率，并附样本集版本、环境与实现版本；
5. 不把 `aggregate`/`PASS` 建立在自述、缺失证据或基础设施异常之上；
6. 在对外材料中同时写出“能做的”和“不能做的”（§7）。

Assay 自身是参考实现，但参考实现不是“证明规范正确”的充分条件；外部互操作是 v1.0 的必要证据。

---

## 7. 对外能力与边界声明（强制）

任何实现、官网首屏、README 与凭证使用文档必须**同时**包含以下两组表述，不得只讲上半句。

**能做的**

- 判断“在指定时间、指定 Pack、指定证据范围内，任务是否满足验收条件”；
- 指出哪些条件已验证、哪些只有自述、哪些根本没有验证；
- 在 Agent 结束时提供可强制、可审计的门禁；
- 把可信结果以带覆盖范围的凭证形式输出。

**不能做的**

- 证明代码绝对无 Bug；
- 保证用户意图被正确理解（意图确认是另一件事）；
- 证明验证器本身绝对无缺陷；
- 抵抗拥有同机最高权限的恶意 Agent（本地模式）；
- 替代评测平台、记忆系统、Skill 平台。

禁止用语：`通用验证平台`、`万能 Pack`、`零误判`、`绝对正确`、`生产可用`（除非有独立第三方评审与生产部署证据，且逐项注明范围）。

---

## 8. 变更治理

1. 规范变更必须同时更新：本文、受影响 Schema、`packages/sdk` 版本常量、受影响样本与验收记录。
2. 任一语义变更必须重跑：全量测试、P0–P7 DoD、公开基准与 8 条红线回归。
3. 外部互操作完成前，版本号保持 `1.0.0-rc.x`；不得在材料中写成 “v1.0 已冻结”。
4. 规范冲突时按“保守解释”处理：宁可 `UNKNOWN`，不可 `PASS`。
5. 任何实现不得以私有扩展绕过 §3 的不变量；私有字段必须以 `x-` 前缀显式标注，并且不得影响互操作语义。

---

## 9. v1.0 升级条件（当前未满足）

- [ ] 至少一个外部团队仅凭本规范与公开 Schema 实现可互操作的 Pack，并通过公开一致性测试集；
- [ ] 至少一个非 Assay 团队开发的 Provider 通过认证，并在公开基准上给出误放/误拒数字；
- [ ] 外部实现提出的语义澄清或私有扩展需求完成一轮收敛；
- [ ] 公开基准在独立环境复跑一致（附环境、版本、样本集摘要）；
- [ ] 对外材料完成产品与安全复核，不把规划写成已实现。

在上述条件满足前，Assay 的准确身份是“**功能齐全的工具，具备公开规范候选与可复现基准**”，不是“完整项目”。

> **阶段状态（2026-12-14）**：P7 阶段出口由项目所有者按范围例外关闭（见《P7 阶段出口决定》）。范围例外只关闭阶段管理口径，不改变本节 v1.0 升级条件：规范仍是 `1.0.0-rc.1`，外部互操作、第三方 Provider 与真实用户留存仍未取得。