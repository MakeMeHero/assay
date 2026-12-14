# P7 fixtures — 标准、SDK 与公开基准

> **状态：本地交付完成，P7 阶段出口已按项目所有者批准的范围例外关闭。**
> 外部团队互操作、非 Assay 团队 Provider、5 名真实用户 4 周留存三项外部证据仍未取得，作为遗留观察项处理；范围例外不等于外部验证完成。参考与 clean-room Provider 都是 Assay 自写实现，不是外部团队证据。

## 目录

| 路径 | 内容 |
|---|---|
| `run-dod.mjs` | P7 本地 DoD（spec / sdk / provider / interop / benchmark / red-lines / users / pack-library / downstream / docs） |
| `benchmark/generate-samples.mjs` | 确定性生成 50 已知正确 + 50 已知错误 + 30 对抗样本 |
| `benchmark/samples.json` | 冻结公开样本集 `p7-public-benchmark-v1` |
| `benchmark/manifest.json` | 样本集摘要（运行时先校验再出数字） |
| `benchmark/run.mjs` | 用真实 `Verifier` 执行 130 条合成样本并产出 `report.json` |
| `benchmark/report.json` | 合成集：误放/误拒/UNKNOWN/阻断率/生成有效率/跨宿主一致性/耗时/Token |
| `benchmark/run-real-samples.mjs` | 用真实 `Verifier` + Test Provider 执行 P4 的 3 条真实 itsdangerous 样本，产出 `real-report.json` |
| `benchmark/real-report.json` | 真实样本：3/3 期望匹配、误放 0/1、误拒 0/2；依赖宿主机 Python venv |
| `red-lines.mjs` | 8 条全局红线的真实组件回归，产出 `red-lines-report.json` |
| `reference-provider/` | 仅依赖 `@assay/sdk` 的参考第三方 Provider、验收样本、认证证据 |
| `interop/` | 语言无关互操作套件：`spec-manifest.json`、20 Pack + 6 runtime 用例、clean-room 实现、提交模板 |
| `users/` | 留存计算工具与合成演示 cohort（明确 `real_cohort=false`） |
| `pack-library/index.json` | 受控 Pack 模板库：仅 `qualified` 可分发，未检定 Pack 列入 `withheld` |
| `dod-report.json` | P7 本地 DoD 结果；`stage_exit_ready=true`、`stage_exit_status=closed_with_scope_exceptions` 与 5 项残余观察项 |

## 复跑

```bash
npm run build
node fixtures/p7/run-dod.mjs
node fixtures/p7/benchmark/run.mjs
node fixtures/p7/benchmark/run-real-samples.mjs
node fixtures/p7/benchmark/verify-report.mjs
node fixtures/p7/red-lines.mjs
node fixtures/p7/interop/run-conformance.mjs
node fixtures/p7/interop/clean-room/run.mjs
node fixtures/p7/users/retention.mjs
node fixtures/p7/reference-provider/run-certification.mjs
npm run assay -- provider conformance --module fixtures/p7/reference-provider/provider.mjs \
  --samples fixtures/p7/reference-provider/acceptance-samples.json
npm run assay -- provider verify-certification fixtures/p7/reference-provider/certification.json \
  --samples fixtures/p7/reference-provider/acceptance-samples.json --require-certified
```

## 基准口径

- **公开合成划分，没有隐藏划分。** 不得针对该集调参后宣称泛化能力。
- 合成 130 条样本 `real=0`；另有 **3 条真实 itsdangerous 样本**单独报告（3/3 期望匹配，`real=3`），依赖宿主机 Python venv，仅覆盖 Windows 宿主，不是隐藏划分、跨 Provider 覆盖或独立复现。
- v1 覆盖 File Provider 判定链路与运行时保护（摘要、证据、指纹、自述、超时、篡改）；真实样本覆盖 Test Provider 的 pytest 执行；不含 Browser / Database / Enterprise API / Kubernetes。
- 误放率红线为 0；已知正确误拒率阈值 5%；已知正确 UNKNOWN 率阈值 20%。
- 样本集摘要不匹配时运行器直接失败，不产出任何数字。

## 认证与 enforce 边界

- 一致性套件：`@assay/sdk` `runProviderConformance`，版本 `1.0.0-rc.1`。
- 认证：`certifyProvider` 生成带样本摘要、环境、误放/误拒分子分母与 `attestation` 的 `ProviderCertification`。
- 参考 Provider：`x-example-inventory`，13/13 一致性通过，认证 `certified`，误放 0、误拒 0，`external_party=false`。
- RC.1 运行时只加载第一方 Provider；未认证 Provider 不可能进入 enforce。第三方 Provider 的运行时加载/供应链签核尚未实现，不能写成“已支持第三方 Provider 进入 enforce”。

## 范围例外与残余观察项

项目所有者于 2026-12-14 批准以下三项为范围例外并关闭 P7 阶段出口（`doc/P7_阶段出口决定.md`）：

1. 外部团队仅凭 `doc/P7_Pack规范_v1.0.md`（RC.1）实现互操作并通过公开用例；
2. 非 Assay 团队 Provider 通过认证并在基准上给出误放/误拒数字；
3. 5 名目标用户连续 4 周、第 5 周主动使用 ≥60% 的真实留存数据。

另有独立外部环境基准复现、独立安全/规范审计两项遗留观察项。范围例外不等于外部验证完成；不得宣称“完整项目”“外部互操作已验证”“规范 v1.0 已冻结”或“生产可用”。