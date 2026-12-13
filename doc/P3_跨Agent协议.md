# P3 — 跨 Agent 协议

> **实施状态（2026-12-13，范围调整）**：协议底座、Mock Host、Adapter Contract Test、Claude Code L2 参考适配器、Hermes L2 Python 插件、MCP/CLI L1 路径与 `assay doctor --host` 已完成并通过 `fixtures/p3/run-dod.mjs`。**本阶段验证范围限定为 Claude Code + Hermes**：两家必需宿主均已发布；跨宿主一致性为 20 组 × 3 次 × 4 条路径（CLI、MCP-only、Claude Code、Hermes），verdict、失败条件集合与工作区指纹均 60/60 一致，期望匹配 240/240；契约测试 Claude Code 11/11、Hermes 12/12。Hermes 在真实宿主 + 真实模型上验证了 PASS 放行与 FAILED → `deny_continue` 同会话继续（Windows 实机；Linux 走确定性契约与跨宿主驱动）。Windows 与 Linux（Docker `node:22`）的 `verify:platform` 均 14/14。**P3 阶段出口已关闭**。DeepSeek Harness、WorkBuddy、pi 等其他 Agent 只保留 MCP/CLI 兼容路径，不在本阶段验证、不计入出口统计。证据见《P3_验收记录》《P3_能力核实》与 `fixtures/p3/hermes/host-e2e-report.json`。

> **阶段定位**：不是"支持更多 Agent"，而是**"同一环境、同一 Pack，在不同宿主上判定一致"**。适配器数量是廉价指标，一致性才是产品指标。
> **阶段终态**：Claude Code 与 Hermes 完成适用能力接入与降级验证；Mock Host 作为契约基座；其他 Agent（DeepSeek Harness、WorkBuddy、pi 等）保持 MCP/CLI 兼容，不在本阶段验证。同一受控 fixture 上已发布宿主路径的 verdict 完全一致。L1 宿主只承诺主动验证，不被包装成强制门禁。
> **对应原文档**：§10.2–10.4 接入方式与能力矩阵、§14.1 跨宿主一致性指标、§15 P3 行

---

## 1. 阶段目标

1. **事件模型稳定**：宿主差异被收敛到一层薄适配器，验证核心零感知。
2. **Mock Host 成为契约测试基座**：可脚本化模拟任意生命周期能力（含"不调用验证器"）。
3. **每家适配器声明版本范围与降级路径**，接口变更不会击穿核心。
4. **能力矩阵可自动探测**：`assay doctor --host` 输出真实能力，而非文档承诺。

---

## 2. 进入前提

- [x] P2 出口通过，Gate 接口、模式、修复预算与幂等语义稳定
- [x] Claude Code 与 Hermes 的生命周期能力已**实机核实**（尤其“能否阻止结束并恢复同一任务”）；其他 Agent 不作核实要求
- [x] 已冻结 Claude Code 与 Hermes 的支持版本、能力矩阵和适用契约用例；其他 Agent 只保留兼容性观察，不进入发布承诺
- [x] 无法核实的必需宿主不进入发布承诺；兼容 Agent 不得被写成“已支持/已强制”

### 实施卡

- **建议时间盒**：4–6 周；角色容量与签核责任见 README §八。
- **实施顺序**：统一事件 Schema → Mock Host 与契约基座 → Claude 参考实现回归 → Hermes 适配器验收；其他 Agent 不在本阶段适配器验收范围。
- **出口条件**：§5 DoD、README 阶段出口规则及 §8 交接物同时通过；**Claude Code 与 Hermes 任一必需宿主未通过，阶段出口不关闭**；不得修改核心判定来迁就。

---

## 3. 交付物

### 3.1 统一事件模型

```text
task.started
tool.completed
tool.failed
agent.completion_requested
session.ended
human.override
```

要求：
- 事件带 `event_id`、`host`、`host_version`、`adapter_version`、`occurred_at`、`idempotency_key`；适用时还必须带 `task_id`、`goal_revision`、`run_id`、`pack_id/pack_revision/pack_digest`。
- 重复 `event_id + idempotency_key` 只处理一次；若同键事件负载摘要不一致，记录协议冲突并落 UNKNOWN/拒绝处理，不能以后到事件覆盖先到事件。
- **事件只是信号，不是证据**。`tool.completed` 里 Agent 看到的输出记为 `HOST_OBSERVED`，不得当作独立证据。
- 事件 Schema 独立版本化，与 Pack `spec_version` 解耦。

### 3.2 Mock Host

一个可编程的宿主模拟器，至少支持：

| 能力 | 用途 |
|---|---|
| 完整生命周期回放 | 复刻 Claude Code 的事件序列 |
| 注入失败 | 工具失败、超时、Hook 异常 |
| 模拟"不调用验证器" | 验证"未验证 ≠ PASS"红线 |
| 模拟"无 Hook 能力" | 验证降级路径 |
| 模拟重复结束请求 | 验证修复轮数与幂等 |

定位：**Mock Host 是 CI 的契约测试基座**，不是玩具 demo。

### 3.3 Adapter Contract Test

一组固定用例 × 每个适配器，按声明能力执行“正向能力断言”或“不支持时的降级断言”；不适用项必须有对应降级用例，禁止直接 skip 后计入通过率：

| 用例 | L1/无强制能力断言 | L2/L3 正向断言 |
|---|---|---|
| 正常 PASS 流程 | 可主动验证并取得 PASS，明确非强制 | verdict = PASS，允许结束 |
| FAILED 退回 | 可读取失败反馈；不阻断且显示“未强制/验证失败” | 在预算内回到原任务上下文，反馈只含缺失条件；超限转人工 |
| UNKNOWN 升人工 | 显示 UNKNOWN/未验证，不得自动标为已验证 | 请求人工确认，不自动放行 |
| Hook 缺失/宿主不支持结束拦截 | 降级为 L1，能力矩阵显示“否” | 强制能力丢失时立即撤销对应声明并降级 |
| 重复 completion 请求 | 同一幂等键不重复 run；负载冲突被拒绝 | 同左；新工作区或新完成请求必须新 run |
| 宿主版本超出声明范围 | 拒绝加载并给出明确提示，MCP/CLI 核心仍可用 | 同左 |

所有适配器还须通过统一事件 Schema、Agent 自述不升级为证据、Gate 故障不产 PASS 的公共用例。

### 3.4 必需适配器：Claude Code + Hermes

本阶段只要求两家适配器：

**① Claude Code（参考实现，已发布，L2）**
- 项目级 Hook、Stop 阻断与同会话继续已在 `2.1.346` 实测；P2 已交付。
- P3 完成统一事件迁移、Adapter Contract Test 与版本防护。
- 适配器只做事件映射与返回值翻译，不复制验证逻辑。

**② Hermes（已发布，L2）**
- Python 薄插件（`packages/adapters/hermes`），调用 Assay CLI，不复制验证逻辑。
- 已产出《`pre_verify` 能力核实报告》，回答三问：
  1. 调用时机：agent 编辑代码后、准备结束前，位于内置 verify-on-stop 之后；
  2. 返回结构：`{"decision":"block","reason":...}` 或 `{"action":"continue","message":...}` 可阻止结束；
  3. 同一上下文：合成用户消息回灌，同一 session 继续；受 `agent.max_verify_nudges` 与 Assay 修复预算双重约束。
- 真实宿主 e2e：PASS 放行并记录 `verified`；FAILED → `deny_continue`；重复失败 → `request_review`。
- `agent_loop_stopped` 仍是 observer-only，**不用于**阻断结束。
- 版本范围 `>=2026.9.24 <2027.0.0`，已验证 `2026.9.24`；插件支持可选 `hermes_version_range`。

### 3.4.1 兼容但不验证的 Agent

以下 Agent 可以走 MCP/CLI 的 L1 兼容路径，但**不在本阶段验证**，不实现适配器、不发布承诺、不计入 P3 出口：

- **DeepSeek Harness**：MCP/CLI 主动验证；`agent/turn-stopping` 未核实。
- **WorkBuddy**：公开 SDK / 内部自研指代未确认；MCP/CLI 主动验证。
- **pi 及其他支持 MCP/CLI 的 Agent**：主动调用 `assay_verify` 或 CLI；不承诺自动拦截。

“兼容”只表示可以接入现有的 L1 路径，不表示已验证、已支持或已强制。后续如需正式支持，应在 P4+ 或单独范围变更中完成能力核实、适配器、契约测试与一致性复跑。

### 3.5 能力矩阵自动探测

`assay doctor --host <name>` 输出实测结果，格式固定：

| 平台 | P3 范围 | 推荐等级 | 改源码 | 自动事件采集 | 强制阻止结束 | 失败后继续 | 降级方式 | 维护成本 |
|---|---|---|---:|---:|---:|---:|---:|---|---:|
| Claude Code | **必需（已发布）** | L2 | 否 | 是 | 是 | 是 | L1 MCP | 中 |
| Hermes | **必需（已发布）** | L2 | 否 | 是（插件钩子） | 是 | 是 | L1 MCP/CLI | 中 |
| DeepSeek Harness | 兼容（不验证） | L1 兼容 | 否 | 待核实 | 待核实 | 待核实 | L1 MCP | 高（预览期） |
| WorkBuddy | 兼容（不验证） | L1 兼容 | 需接线 | 待核实 | 待核实 | 待核实 | L1 / 审计 | 中 |
| 仅支持 MCP / CLI | 兼容基座 | L1 | 否 | 否/有限 | 否 | 否 | 仅主动验证 | 低 |

**P3 必需验证集 = Claude Code + Hermes。** 其他行只记录兼容路径，不是发布承诺，也不计入 P3 出口。矩阵中的“待核实”是诚实标记，不得为了好看改成“是”。

---

## 4. 关键设计约束

1. **适配器薄**：只做事件映射与返回值翻译；出现任何验证判定逻辑即视为越界。
2. **能力不夸大**：无 Hook 就不能说"强制门禁"；L1 必须显示"未验证"。
3. **版本矩阵强制**：每个适配器声明 `supported_host_versions`，越界拒绝加载。
4. **契约测试优先于功能**：新宿主接入先跑通 Contract Test，再谈场景覆盖。
5. **无法核实的平台先不做**，不允许"代码写了但没验证"的适配器进入发布。

---

## 5. 验收标准（DoD）

| 验收项 | 通过口径 |
|---|---|
| 跨宿主核心一致性 | 同一版本化 fixture、Pack、Provider 配置与证据快照，在 **Claude Code 与 Hermes** 两条必需宿主路径上各运行至少 3 次；不少于 20 组用例的 verdict 与失败条件集合一致率均为 100%。Mock Host / MCP / CLI 作为基座或兼容路径按适用能力参与；其他 Agent 不计入分母 |
| 真实环境差异隔离 | 环境或 Provider 不同的端到端结果单独报告，不纳入核心一致性分母；所有差异均有原因分类，不得靠调宽聚合规则消除 |
| 契约测试 | Claude Code 与 Hermes 两个必需适配器的全部适用正向/降级断言 100% 通过；无强制能力项必须执行降级断言，不能用 skip 充数。其他 Agent 无适配器，不计入 |
| 能力矩阵真实 | `doctor --host` 输出与当前版本实机报告一致，无“待核实”被写成“是”；报告附核实日期与版本。Claude Code 与 Hermes 为必需验证项；其他 Agent 明确标注“兼容、未在本阶段验证” |
| 范围外 Agent 不阻断 | DeepSeek Harness、WorkBuddy、pi 等兼容 Agent 不参与出口统计；不得把“兼容”写成“已支持/已强制” |
| 降级可用 | 任一宿主 Hook 失效后，L1 路径可用且明确标注“未强制/未验证” |
| 版本防护 | 宿主版本超出声明范围时拒绝加载并给出升级指引，核心 CLI/MCP 不受连带影响 |
| 事件幂等 | 重复 completion 事件不产生重复 run；同键不同负载被识别为协议冲突；工作区变化不会被旧幂等结果掩盖 |

---

## 6. 明确不做

- ❌ 为凑数量接入低价值宿主
- ❌ 复制验证逻辑到适配器
- ❌ 修改宿主核心源码（L3 仅限内部 Workbuddy，且需单独评审）
- ❌ 本阶段不验证 DeepSeek Harness、WorkBuddy、pi 或其他第三方 Agent；它们只保留 MCP/CLI 兼容路径，不实现适配器、不发布承诺、不计入出口
- ❌ 把“兼容”写成“已支持/已强制”
- ❌ 浏览器/企业 Provider（P6）
- ❌ 回放与评测对接（P4）

---

## 7. 风险与退出条件

| 风险 | 早期信号 | 应对 / 退出条件 |
|---|---|---|
| 适配器接口持续变化 | 每次宿主升级都坏 | 薄适配器 + 版本矩阵 + Contract Test + MCP 降级；若维护成本超阈值，砍掉该宿主 |
| 未来接入预览期平台 | 若后续把 DSH 等预览期平台纳入正式支持，接口频繁改 | 届时只承诺“跟随最近两个预览版本”，不做无限追随；本阶段不验证 |
| 跨宿主判定不一致 | 同一 fixture 在 Claude Code / Hermes 结果不同 | 先查 Provider 环境差异，再查事件时序；不一致未解决前不发布该适配器 |
| 能力夸大引发信任危机 | 用户发现“兼容”被写成“已支持”，或“强制”其实不强制 | 能力矩阵与 UI 双重标注；兼容 Agent 一律写“未验证/未强制” |

---

## 8. 到 P4 的衔接

P3 之后，"验证"这件事已经跨宿主稳定发生。P4 要回答：**这些判定结果能不能沉淀成资产**（而不是每次重新烧钱）。

交接物：
- 统一事件模型与 Mock Host（P4 回放的基础）
- 版本化真实 run 记录及宿主/适配器/Provider 版本矩阵（P4 的数据源）
- 稳定的 Pack revision 体系（P4 导出的前提）
- 每个已发布适配器（本阶段为 Claude Code 与 Hermes）的契约测试、降级证据和能力核实报告；其他 Agent 单列兼容说明，不混入完成统计

---

## 9. 范围变更记录（2026-12-13）

- **决定**：P3 本阶段只需验证 **Claude Code + Hermes**。DeepSeek Harness、WorkBuddy、pi 等其他 Agent 保留 MCP/CLI 兼容路径，但**不要求验证**、不纳入发布承诺与出口统计。
- **影响**：必需适配器从 3 家收窄为 2 家；DSH/WorkBuddy 不再是 P3 阻断项；Hermes 已完成 L2 适配器、真实宿主实测与契约测试，阶段出口已关闭。
- **口径**：兼容 ≠ 已验证，兼容 ≠ 强制门禁。未验证 Agent 不得写成“已支持”或“已接入宿主”。Hermes 的 L2 真实模型证据平台为 Windows；Linux 只验证确定性协议、契约与跨宿主驱动，不表述为“Linux 已实机验证 L2”。
- **机器可读口径**：`fixtures/p3/run-dod.mjs` 的 `summary.p3_required_hosts = ["claude-code", "hermes"]`；DSH/WorkBuddy/pi 列入 `p3_out_of_scope_hosts`，不参与 `stage_exit_ready`。
- **授权**：本范围调整由项目所有者决定；验收记录中的代理签字仍标注为 AI 代理，不是具名人类签字。
