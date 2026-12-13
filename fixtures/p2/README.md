# P2 fixtures — 完成门禁（p2-a-v1）

本目录冻结 P2 的门禁、状态机、修复治理、Claude Code 适配器与 MCP 的验收样本。脚本运行时从 `fixtures/p1` 复制工作区、Pack、维护者测试与验收脚本，在临时目录生成合格的 `qualified` Pack，不修改仓库内样本。

## 覆盖的断言

| 场景 | 断言 |
|---|---|
| `p2-a1` | `audit` 下 `FAILED` 只记录、不阻断，显示“未通过强制验证”，任务状态不变 |
| `p2-a2` | `audit` 下 `UNKNOWN` 只记录、不阻断，显示“未验证” |
| `p2-a3` | 同一完成请求（task + goal revision + pack digest + request id + workspace fingerprint）只产生一个 run |
| `p2-a4` | 同一 request id 但工作区变化时必须重新验证，旧 PASS 不复用 |
| `p2-a5` | `gate review` 记录人工结论且不改 Verdict；`gate report` 按冻结口径汇总，3 仓库/30 请求/20 条正确未达标时 `sufficient_for_ratio=false` |
| `p2-b1` | `enforce` + `FAILED` 返回 `deny_continue`，反馈只含缺失条件、期望/实际、证据引用与“不重放写操作” |
| `p2-b2` | 相同失败签名连续出现时不消耗下一轮，转 `request_review` |
| `p2-b3` | 自动修复最多 2 轮；第 3 次完成请求转人工 |
| `p2-b4` | 人工覆盖后原始 Verdict 不变，任务进入 `HUMAN_OVERRIDDEN`，审计日志完整 |
| `p2-b5` | `enforce` + `PASS` 进入 `VERIFIED_CLOSED`；除测试报告外工作区无业务写入 |
| `p2-c1` | 宿主无 Hook/无法恢复上下文时 `enforced=false`，以“未强制/未验证”放行 |
| `p2-c2` | 非 `qualified` Pack 不得进入 `enforce`，自动降级 `audit` |
| `p2-c3` | 门禁自身故障落 `UNKNOWN`，绝不产生 `PASS` |
| `p2-c4` | Agent 声明只记录为 `SELF_REPORTED` |
| `p2-d1` | Claude Code `Stop` Hook 在 `enforce` 下输出顶层 `decision:"block"` 与缺失条件 |
| `p2-d2` | `audit` PASS 时 Hook 不阻断，只输出已验证提示 |
| `p2-d3` | 未配置 `assay.config.json` 时 Hook 退化提示“未验证”，不阻断宿主 |
| `p2-d4` | MCP 不暴露 `pack_approve` 等禁用工具；调用被判拒并写入审计 |
| `p2-d5` | 无项目配置时 MCP `initialize` 仍可用，工具返回 `ASSAY_NOT_INITIALIZED` |

## 运行

```bash
npm run build
node fixtures/p2/run-dod.mjs
```

结果写入 `fixtures/p2/dod-report.json`。脚本的全绿只代表**已执行的技术场景**通过；`p2_exit_ready` 由归档的真实数据计算：`shadow/real-repos/gate-report.json`（4 仓库/33 请求/33 复核正确、误拒 0%、UNKNOWN 0%）、`shadow/real-repos/enforce-pilot/enforce-pilot.json`（真实仓库 enforce 通过/阻断）与 `hook-project-settings-test.json`（项目级设置、五类事件）。

## 宿主实测

`host-e2e-report.json` 记录 2026-12-13 在 **Claude Code 2.1.346（Windows）** 上的 headless 实测：

- `claude -p` 会话通过 `--settings` 注入本仓库的 Stop Hook（`node packages/cli/dist/index.js hook claude`），`--setting-sources ""` 排除用户级 Hook/插件；
- 第一次 Stop 返回顶层 `{"decision":"block","reason":...}`，宿主未结束，模型在同一会话继续产生下一轮回复；
- 第二次 Stop 是新的完成请求，失败签名未变化，门禁按“相同失败不重复消耗修复轮次”转人工并以 `systemMessage` 放行，避免无限循环；
- 进程退出码 0，两次 Hook 退出码均为 0。

边界：这是 headless（`-p`）单会话实验，Hook 通过 `--settings` 注入。项目级 `.claude/settings.json` 的信任/合并与五类事件已在本文件之外的 `shadow/real-repos/enforce-pilot/hook-project-settings-test.json` 中实测（真实 Claude Code 2.1.346 会话直接加载项目级设置）；交互式 TUI 的人工目视确认仍未执行。实验使用显式确认的 `qualified` Pack，enforce 只在试点仓库开启，默认仍是 `audit`。

## 未覆盖 / 不构成出口证据

- P2-A 的 33 条复核样本全部为正确样本；没有真实错误完成声明，误放率仍不可测。误拒/UNKNOWN 已在 `shadow/real-repos/gate-report.json` 中按 4 仓库/33 请求/33 复核正确计算（均 0%），达到冻结阈值。
- 交互式 TUI 中 systemMessage 的人工目视确认未执行；headless 真实会话与输出流已观察到 Stop 的 informational 消息。
- `enforce` 仅在试点仓库与单个 `qualified` Pack 上开启；生产项目启用仍需具名人类按产品/技术/QA/安全流程重新签核。
- macOS 未验证；本阶段范围仍为 Windows + Linux。

## 组成

| 路径 | 作用 |
|---|---|
| `run-dod.mjs` | P2 DoD 场景执行器（临时项目，不写仓库样本） |
| `hooks/*.json` | Claude Code 五类 Hook 事件的契约样本 |
| `host-e2e-report.json` | Claude Code 2.1.346 headless Stop Hook 实测证据 |
| `dod-report.json` | 最近一次 Windows DoD 结果与出口就绪状态（由归档证据计算） |
| `dod-report-linux.json` | Linux（Docker `node:22`）DoD 结果（19/19） |
| `manifest.json` | fixture 版本与场景清单 |