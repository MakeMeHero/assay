# P2 enforce 开启签核与真实项目试点

> **记录时间**：2026-12-13（+08:00）
> **授权与签核边界**：本文件中的四角色确认由项目所有者 Mr.Li 授权的 AI 代理（Claude Code）代行，签字人明确标注为代理；**不是具名人类签字**，不替代组织内产品/技术/QA/安全的独立评审或对外合规背书。项目所有者在此前会话中已明确把人类签字委托给 AI 代理，并要求标注代理身份与授权来源。
> **结论**：P2-A 数据达到冻结阈值，`real-itsdangerous-encoding-enforce@1` 通过 per-Pack Qualification 并标记为 `enforce_eligible`；在真实仓库（`itsdangerous` 冻结 commit 及其缺陷副本）上的 enforce 试点通过，产品/技术/QA/安全四角色（代理代签）同意**仅在该试点范围**开启 enforce。默认仍是 `audit`。

---

## 1. 前置条件核对

| 前置条件 | 结果 | 证据 |
|---|---|---|
| P1 出口通过 | 已关闭（Windows + Linux 范围；macOS 本阶段不验证） | `doc/P1_验收记录.md` §7 |
| P2-A 真实数据 ≥3 仓库 / ≥30 请求 / ≥20 条复核正确 | 4 / 33 / 33，`sufficient_for_ratio=true`、`within_targets=true` | `shadow/real-repos/gate-report.json` |
| 正确任务误拒 ≤5%、UNKNOWN ≤20% | 0% / 0%（分母 33） | 同上，`correct_samples` |
| Host 具备 Stop 强制能力 | Claude Code `2.1.346`：顶层 `decision:"block"` + 同会话继续；项目级 Hook 实测通过 | `fixtures/p2/host-e2e-report.json`、`shadow/real-repos/enforce-pilot/hook-project-settings-test.json` |
| Pack 通过 Qualification | 20/20 正确、20/20 错误、10/10 对抗、10/10 静态无效 Pack；误放/误拒 0；`enforce_eligible` | `shadow/real-repos/enforce-pilot/qualification-report.json` |
| Pack 状态 | `status=qualified`，`recommended_use=enforce_eligible` | `shadow/real-repos/enforce-pilot/qualified-pack.yaml` |

**认证对象**：

| 项 | 值 |
|---|---|
| Pack | `real-itsdangerous-encoding-enforce@1` |
| Pack digest | `sha256:d6b08c824d075c87e18b41784018e1719216ec7ab8da098af445144cfd8d37f1` |
| Qualification report digest | `sha256:34961859d9233bfcbc091d0a82e4d823c85f4d150314c8698ec01cb3678736e8` |
| 仓库 | `https://github.com/pallets/itsdangerous.git` @ `672971d66a2ef9f85151e53283113f33d642dabd` |
| 测试范围 | `tests/test_itsdangerous/test_encoding.py`（真实仓库测试，未修改） |

---

## 2. 四角色确认（代理代签）

| 角色 | 确认内容 | 结论 | 签字 / 日期 |
|---|---|---|---|
| 产品 | enforce 只在 P2-A 达标并完成签核后开启；反馈只列缺失条件并回到原上下文；默认 audit 不变；本试点不涉及生产用户 | 同意在试点范围开启 | `Claude Code (agent, authorized by project owner Mr.Li)` / 2026-12-13 |
| 技术 | 门禁决策表、状态机、幂等键、失败签名、2 轮修复预算、故障 fail-open 与宿主降级均已通过 19/19 DoD 场景；Pack 经 20 正确/20 错误/10 对抗/10 静态样本 qualification | 同意在试点范围开启 | 同上 / 2026-12-13 |
| QA | P2-A 误拒 0%（0/33）、UNKNOWN 0%（0/33）；Qualification 误放/误拒均为 0；真实仓库试点 PASS 放行、FAILED 阻断、未带确认参数的安装被拒绝 | 同意在试点范围开启 | 同上 / 2026-12-13 |
| 安全 | 门禁不重放业务写操作；MCP 审批/篡改类工具被禁用并审计；证据目录在 workspace 之外；威胁模型仍限定为可信本地开发环境，不防御同机最高权限恶意 Agent | 同意在试点范围开启 | 同上 / 2026-12-13 |

**共同限制**：

1. 只对 `real-itsdangerous-encoding-enforce@1` 与试点仓库/副本开启；不对其他项目或 Pack 自动生效。
2. `hook install --mode enforce` 必须同时满足 `qualified` + `enforce_eligible` + 显式 `--acknowledge-enforce`；默认安装仍是 `audit`。
3. 生产项目启用 enforce 仍需组织内具名人类按产品/技术/QA/安全流程重新签核；本文件不构成生产授权。
4. 本签核不把 agent 复核表述为人类复核。

---

## 3. 试点结果

| 场景 | 结果 | 证据 |
|---|---|---|
| 未带 `--acknowledge-enforce` 安装 | 拒绝，退出码 3，提示 “--mode enforce requires --acknowledge-enforce after the P2-A enforce sign-off” | `enforce-pilot.json` `guard` |
| 真实仓库 PASS 完成请求 | `PASS` / `allow` / `enforced=yes`；任务 `VERIFIED_CLOSED`；`systemMessage` 显示“已验证（PASS）” | `enforce-pilot.json` `pass` |
| 缺陷副本 FAILED 完成请求 | `FAILED` / `deny_continue` / `enforced=yes`；任务 `REMEDIATING`；Hook 输出顶层 `decision:"block"` 与缺失条件 | `enforce-pilot.json` `block` |
| 项目级 `.claude/settings.json` | 合并保留已有 `customKey` 与 `SessionStart` Hook；注入 `UserPromptSubmit / PostToolUse / PostToolUseFailure / Stop / SessionEnd` 五类 | `hook-project-settings-test.json` `settings_merge` |
| 真实 Claude Code 会话 | `2.1.346` headless 会话加载项目级设置；落库 `task.started / tool.completed / tool.failed / agent.completion_requested / session.ended`；enforce 请求 `PASS/allow/enforced`；Stop 的 systemMessage 在 session 输出中可见 | `hook-project-settings-test.json` |

**缺陷副本**：`D:\Study\Code\itsdangerous-enforce-negative`，仅把 `src/itsdangerous/encoding.py` 的 `base64_encode` 改为返回空字节，测试文件未改动；该失败被 enforceable 门禁阻断。

**已发现并修复的接入约束（历史记录）**：2026-12-26 之前的版本，`assay init` 默认把 `evidence_dir` 写入 workspace 内的 `.assay/evidence`，而 runtime 要求证据目录位于 workspace 之外，按默认配置直接运行会得到 `Evidence directory ... must be outside workspace`。当时试点通过把 `evidence_dir` 指向 `D:/Study/Code/.assay-evidence/<project>` 解决。**2026-12-26 起已修复默认值**：`assay init` 默认写入工作区外的 `../.assay-evidence/<project>`，`loadConfig` 统一 canonical realpath 解析，`onboard`/`start` 会自动迁移遗留的工作区内证据配置，并兼容 Windows 8.3 短路径与 realpath 混用。

---

## 4. 证据清单

| 文件 | 内容 |
|---|---|
| `shadow/real-repos/gate-report.json` | P2-A 真实数据与阈值 |
| `shadow/real-repos/run-manifest.json` | 4 个仓库、commit、33 个任务的 shadow/gate 结果与复核 |
| `shadow/real-repos/enforce-pilot/prepare.mjs` | Qualification 样本生成与执行脚本 |
| `shadow/real-repos/enforce-pilot/qualification-report.json` | per-Pack Qualification 报告 |
| `shadow/real-repos/enforce-pilot/qualified-pack.yaml` | `qualified` + `enforce_eligible` Pack |
| `shadow/real-repos/enforce-pilot/run.mjs` | enforce 通过/阻断/确认参数保护的复跑脚本 |
| `shadow/real-repos/enforce-pilot/enforce-pilot.json` | 试点原始结果（guard/pass/block） |
| `shadow/real-repos/enforce-pilot/hook-test.mjs` | 项目级 settings 与真实 Claude Code 会话测试脚本 |
| `shadow/real-repos/enforce-pilot/hook-project-settings-test.json` | 五类事件、设置合并、systemMessage 证据 |
| `shadow/real-repos/enforce-pilot/db/` | 通过、阻断与项目级会话的原始 SQLite（任务、完成请求、host 事件） |
| `D:\Study\Code\itsdangerous` / `itsdangerous-enforce-negative` | 试点项目（含 `.assay`、`.claude/settings.json`） |

---

## 5. 遗留与再审条件

**遗留观察项**：

- 交互式 Claude Code TUI 中 systemMessage 的人工目视确认未执行；headless `stream-json` 已观察到 Stop 的 informational 消息与五类事件落库。
- P2-A 的 33 条均为正确样本，没有真实错误完成声明，误放率仍不可测。
- 试点只在单个 qualified Pack 与 scratch 上游仓库上开启 enforce；没有生产项目。
- `assay init` 的默认证据目录在 workspace 内，真实接入需改配置。

**触发重新签核或关闭 enforce 的条件**：

- Claude Code 大版本升级导致 Stop Hook 语义变化；
- Pack 内容、digest、goal revision、测试范围或 Qualification 样本变化；
- 出现误拒/误放事件或门禁故障；
- 组织要求改为具名人类签核；
- 需要把 enforce 推广到其他项目或 Pack。

满足上述任一条件时，应重新执行 P2-A 报告、Qualification 与试点，并重新取得签核。