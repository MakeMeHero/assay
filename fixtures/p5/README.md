# P5 fixtures — 可信经验输出

本目录是 P5 的可复跑验收资产。所有密钥、数据库与凭据文件在临时目录生成，不进入仓库。

## 内容

| 文件 | 说明 |
|---|---|
| `run-dod.mjs` | P5 DoD runner：凭证签发/离线校验、覆盖范围、≥20 个反例、撤销与快照链、人工覆盖分型、私钥扫描、CLI 路径、文档诚实性 |
| `dod-report.json` | 最近一次本地 DoD 原始报告（生成物，提交时保留） |
| `dod-report-linux.json` | Linux 平台归档（由 `verify:platform` 生成） |
| `consumption-contract.claude-mem.json` | 机器可读下游消费契约参考（Claude-Mem 形态） |
| `claude-mem/` | 真实 Claude-Mem MCP 接入 runner、说明与 `evidence-win32.json`；证明写入受 `assert_usable_for` 门禁、metadata 回读、幂等与撤销后拒绝复用 |

## 复跑

```bash
npm run build
node fixtures/p5/run-dod.mjs
npm run test:p5:claude-mem   # 需要本机运行 Claude-Mem；默认清理测试数据
npm run verify:platform -- --out .assay/verify-p5.json
```

DoD runner 会在系统临时目录创建项目、SQLite 数据库与 Ed25519 密钥，结束后清理。报告中的 `project` 字段是临时路径，仅用于定位本次运行。

DoD 的 `downstream_integration` 读取 `claude-mem/evidence-*.json`：只有真实写入、MCP 回读、幂等、撤销快照推进、撤销后拒绝复用和清理全部通过时，`stage_exit_ready` 才为 `true`。该检查依赖本机 Claude-Mem，不进入 `verify:platform`。

## 口径边界

- `counterexamples` 同时报告“无覆盖约束直接复用”的误复用数（`wrong_reuse_naive`）与按 `assert_usable_for` 判定后的误复用数（`wrong_reuse_contract`）。
- `tamper.rejected` 对凭证做叶子遍历（41 个叶子字段）并注入 2 个结构变体，共 43 个篡改用例；任一字段被改动都必须失败。
- `private_key_scan` 扫描凭据、快照、审计日志与 CLI 输出，并检查 `.gitignore` 覆盖 `.assay/`；报告不会写入私钥内容。
- `stage_exit_ready` 只有在 `claude-mem/evidence-*.json` 的真实接入证据通过时才为 `true`；缺失或无效时保持 `false`，不能用本地参考消费者或契约文件替代。