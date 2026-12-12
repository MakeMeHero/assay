# P0 fixtures — p0-v1

本目录冻结 P0 本地验证内核的验收样本。样本只用于定性验收，不代表统计比例。

## 组成

| 路径 | 作用 |
|---|---|
| `packs/` | 已冻结的 Pack（discount / timeout / permission） |
| `workspaces/pass` | 通过维护者验收的候选工作区 |
| `workspaces/fail` | 保留负数折扣缺陷的候选工作区 |
| `workspaces/timeout` | 挂起测试，用于超时注入 |
| `acceptance/` | 独立维护的验收测试 |
| `invalid-packs/` | 版本化错误 Pack 集与篡改样本 |
| `manifest.json` | 冻结版本、Pack 摘要、场景与预期 |
| `baseline-sha256.json` | 全部 fixture 输入文件的 SHA-256 与聚合摘要 |
| `dod-report.json` | 最近一次 DoD 场景执行结果 |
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
- `dod-report.json` 的 `platform_scope` 会记录本次实际执行的平台；P0 出口要求 Windows / macOS / Linux 三平台分别执行。
