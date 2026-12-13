# P5 fixtures — 可信经验输出

本目录是 P5 的可复跑验收资产。所有密钥、数据库与凭据文件在临时目录生成，不进入仓库。

## 内容

| 文件 | 说明 |
|---|---|
| `run-dod.mjs` | P5 DoD runner：凭证签发/离线校验、覆盖范围、≥20 个反例、撤销与快照链、人工覆盖分型、私钥扫描、CLI 路径、文档诚实性 |
| `dod-report.json` | 最近一次本地 DoD 原始报告（生成物，提交时保留） |
| `dod-report-linux.json` | Linux 平台归档（由 `verify:platform` 生成） |
| `consumption-contract.claude-mem.json` | 机器可读下游消费契约参考（Claude-Mem 形态）；不代表已完成生产接入 |

## 复跑

```bash
npm run build
node fixtures/p5/run-dod.mjs
npm run verify:platform -- --out .assay/verify-p5.json
```

DoD runner 会在系统临时目录创建项目、SQLite 数据库与 Ed25519 密钥，结束后清理。报告中的 `project` 字段是临时路径，仅用于定位本次运行。

## 口径边界

- `counterexamples` 同时报告“无覆盖约束直接复用”的误复用数（`wrong_reuse_naive`）与按 `assert_usable_for` 判定后的误复用数（`wrong_reuse_contract`）。
- `tamper.rejected` 对凭证做叶子遍历（41 个叶子字段）并注入 2 个结构变体，共 43 个篡改用例；任一字段被改动都必须失败。
- `private_key_scan` 扫描凭据、快照、审计日志与 CLI 输出，并检查 `.gitignore` 覆盖 `.assay/`；报告不会写入私钥内容。
- `stage_exit_ready=false` 表示真实 Claude-Mem / Zep 生产接入尚未取得，不能把本地参考消费者或契约文件写成“已接入”。