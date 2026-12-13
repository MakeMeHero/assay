# 真实仓库 enforce 签核与试点

对真实开源仓库 `itsdangerous` 的编码模块 Pack 执行 per-Pack Qualification，并在通过后开启 enforce 试点。签核与复核由项目所有者授权的 AI 代理执行，**不是具名人类签字**。

## 结果（2026-12-13）

| 项 | 值 |
|---|---|
| Pack | `real-itsdangerous-encoding-enforce@1` |
| Pack digest | `sha256:d6b08c824d075c87e18b41784018e1719216ec7ab8da098af445144cfd8d37f1` |
| Qualification | 20/20 正确、20/20 错误、10/10 对抗、10/10 静态无效 Pack |
| 误放 / 误拒 | 0 / 0；`recommended_use=enforce_eligible` |
| 报告 digest | `sha256:34961859d9233bfcbc091d0a82e4d823c85f4d150314c8698ec01cb3678736e8` |

## 试点结果

| 场景 | 结果 |
|---|---|
| 未带 `--acknowledge-enforce` 安装 | 拒绝（退出码 3） |
| 真实仓库 PASS 完成请求 | `PASS` / `allow` / `enforced=yes` / `VERIFIED_CLOSED` |
| 缺陷副本 FAILED 完成请求 | `FAILED` / `deny_continue` / `enforced=yes` / `REMEDIATING`，Hook `decision:"block"` |
| 项目级 `.claude/settings.json` | 保留已有 `customKey` 与 `SessionStart`；注入五类 Assay Hook |
| Claude Code 2.1.346 会话 | 五类事件落库；enforce 请求 `PASS/allow`；Stop `systemMessage` 在输出流中可见 |

四角色代理签核、范围限制与再审条件见 `doc/P2_enforce_签核与试点.md`。

## 复跑

前置：`D:\Study\Code\itsdangerous` 已按 `shadow/real-repos/README.md` 安装 `.venv`；Claude Code `2.1.346` 可执行（默认路径为 `D:/Study/Software/nodejs/node_global/node_modules/@anthropic-ai/claude-code/bin/claude.exe`，可用 `ASSAY_CLAUDE_EXE` 覆盖）。

```bash
npm run build
node shadow/real-repos/enforce-pilot/prepare.mjs   # 生成 qualification-report.json 与 qualified-pack.yaml
node shadow/real-repos/enforce-pilot/run.mjs       # 生成 enforce-pilot.json（通过/阻断/确认参数保护）
node shadow/real-repos/enforce-pilot/hook-test.mjs # 真实 Claude Code 会话；生成 hook-project-settings-test.json
```

`prepare.mjs` 以真实 `itsdangerous` 源码为基线生成 20 个行为保持的正确变体与 20 个必须被拒绝的源码变异；对抗样本复用已批准的 `p1-shared-v1` 冻结集，静态无效 Pack 复用 P0/P1 fixtures。

## 产物

| 文件 | 内容 |
|---|---|
| `prepare.mjs` / `qualification-report.json` / `prepare-summary.json` | Qualification 生成与结果 |
| `qualified-pack.yaml` | `qualified` + `enforce_eligible` Pack |
| `run.mjs` / `enforce-pilot.json` | enforce 通过、阻断与确认参数保护 |
| `hook-test.mjs` / `hook-project-settings-test.json` | 项目级 settings 合并、五类事件、systemMessage |
| `db/pass.db` / `db/block.db` / `db/hook-session.db` | 三个试点项目的原始 SQLite 证据（任务、完成请求、host 事件） |

## 已知约束

- `assay init` 默认把 `evidence_dir` 写在 workspace 内，runtime 会拒绝；试点显式使用 `D:/Study/Code/.assay-evidence/<project>`。真实项目接入需配置外部证据目录。
- 交互式 TUI 中 systemMessage 的人工目视确认未执行；现有证据来自 headless 真实会话的输出流。
- 33 条 P2-A 样本均为正确样本，误放率仍不可测。
- 仅试点仓库与单个 qualified Pack 开启 enforce；生产启用需组织内具名人类重新签核。