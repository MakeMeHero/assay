# P0 fixtures — p0-v3

本目录冻结 P0 本地验证内核的验收样本。样本只用于定性验收，不代表统计比例。

`p0-v3` 基线复冻（2026-12-13，P1-A 期间）：Windows 默认 `core.autocrlf=true` 会把文本 fixture 检出为 CRLF，导致同一提交在不同平台得到不同哈希。`hash-fixtures.mjs` 现对 LF 归一化后的内容计算摘要，本文件与 `baseline-sha256.json` 的聚合摘要因此重新冻结；Pack、场景与预期结果未改动。

`p0-v3` 相对 `p0-v2` 的变化（2026-12-13）：报告必需的测试 Profile 现在必须在 Pack 中声明 `min_tests`，否则 `pack lint` / `pack run` 在语义校验阶段拒绝；`invalid-packs/tampered.yaml` 因此补了 `min_tests: 3`，以继续保持“除摘要外有效”的篡改样本。Provider capabilities 文档同步更新了 Windows Job Object、人工覆盖命令与取消语义。场景预期未改动。
`p0-v2` 相对 `p0-v1` 的变化（2026-12-13）：新增“空报告”对抗样本（`packs/vacuous.yaml` + `acceptance/vacuous.test.js`）；discount Pack 声明 `min_tests: 3`，因属于对已冻结 Pack 的修改，按“变更必须产生新 revision”发布为 `p0-discount@2`；全部摘要重新冻结。`p0-v1` 各场景的预期结果未改动。变更原因见 `manifest.json` 的 `revision_notes`。

## 组成

| 路径 | 作用 |
|---|---|
| `packs/` | 已冻结的 Pack（discount / timeout / permission / vacuous） |
| `workspaces/pass` | 通过维护者验收的候选工作区 |
| `workspaces/fail` | 保留负数折扣缺陷的候选工作区 |
| `workspaces/timeout` | 挂起测试，用于超时注入 |
| `acceptance/` | 独立维护的验收测试；`vacuous.test.js` 是全部被跳过的对抗版本 |
| `invalid-packs/` | 版本化错误 Pack 集与篡改样本 |
| `manifest.json` | 冻结版本、Pack 摘要、场景与预期 |
| `baseline-sha256.json` | 全部 fixture 输入文件的 SHA-256 与聚合摘要 |
| `dod-report.json` | 最近一次 DoD 场景执行结果（Windows） |
| `dod-report-linux.json` | Linux（Docker `node:22`）同一套 DoD 的执行结果；不参与哈希 |
| `provider-capabilities.json` | 四个 Provider 的 `capabilities()` 输出（P1 能力发现输入） |

## 使用

```bash
npm run build
node fixtures/p0/hash-fixtures.mjs --check
node fixtures/p0/run-dod.mjs
npm test
```

`run-dod.mjs` 在临时目录中复制样本并运行 CLI，不会改写本目录的 Pack 或 workspace。报告会写入 `dod-report.json`，且不包含凭据或环境变量值。

## 注意

- `workspace_fingerprint` 在 P0 固定为 `null`；mtime 只用于过期测试报告的粗判演示，不构成严格新鲜度。
- 篡改检测依赖摘要校验与审计；同权本地进程仍可从操作系统层改写文件，Assay 不宣称 OS 级防写。
- **空报告不会 PASS**：报告必需的测试 Profile 必须声明 `min_tests`，否则 Pack 在语义校验阶段被拒绝。报告里是 0 个测试、全部被跳过、或实际执行数低于 `min_tests` 时，判定为 `UNKNOWN + NOT_RUN`（`VACUOUS_TEST_REPORT`）。Node 会把空测试文件本身算作 1 个通过的测试，因此只靠报告计数无法识别空文件，必须由 `min_tests` 兜底。报告非必需的 Profile 只凭退出码判定，无法做测试数检查，P1 合同编译应避免这种形态。
- Windows 上 Test Provider 的进程通过 Job Object 约束（`KILL_ON_JOB_CLOSE`；超时/取消时由独立的命名 Job 终止器重复终止），POSIX 使用独立进程组。Git 等短命令仍走普通 `taskkill`/process group 兜底。
- `dod-report.json` 的 `platform_scope` 会记录本次实际执行的平台；P0 出口要求 Windows / macOS / Linux 三平台分别执行（macOS 现为豁免，见《P0 验收记录》）。
