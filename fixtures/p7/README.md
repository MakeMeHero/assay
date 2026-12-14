# P7 fixtures — 标准、SDK 与公开基准

> **状态：本地交付完成，P7 阶段出口未关闭。**
> 外部团队互操作、非 Assay 团队 Provider、5 名真实用户 4 周留存三项外部证据未取得；未授予范围例外。参考 Provider 是 Assay 自写实现，不是外部团队证据。

## 目录

| 路径 | 内容 |
|---|---|
| `run-dod.mjs` | P7 本地 DoD（spec / sdk / provider / benchmark / red-lines / pack-library / downstream / docs） |
| `benchmark/generate-samples.mjs` | 确定性生成 50 已知正确 + 50 已知错误 + 30 对抗样本 |
| `benchmark/samples.json` | 冻结公开样本集 `p7-public-benchmark-v1` |
| `benchmark/manifest.json` | 样本集摘要（运行时先校验再出数字） |
| `benchmark/run.mjs` | 用真实 `Verifier` 执行 130 条样本并产出 `report.json` |
| `benchmark/report.json` | 误放/误拒/UNKNOWN/阻断率/生成有效率/跨宿主一致性/耗时/Token |
| `red-lines.mjs` | 8 条全局红线的真实组件回归，产出 `red-lines-report.json` |
| `reference-provider/` | 仅依赖 `@assay/sdk` 的参考第三方 Provider、验收样本、认证证据 |
| `pack-library/index.json` | 受控 Pack 模板库：仅 `qualified` 可分发，未检定 Pack 列入 `withheld` |
| `dod-report.json` | P7 本地 DoD 结果；`stage_exit_ready=false` 与三项外部阻断缺口 |

## 复跑

```bash
npm run build
node fixtures/p7/run-dod.mjs
node fixtures/p7/benchmark/run.mjs
node fixtures/p7/red-lines.mjs
node fixtures/p7/reference-provider/run-certification.mjs
npm run assay -- provider conformance --module fixtures/p7/reference-provider/provider.mjs \
  --samples fixtures/p7/reference-provider/acceptance-samples.json
```

## 基准口径

- **公开合成划分，没有隐藏划分。** 不得针对该集调参后宣称泛化能力。
- `real=0`；P4 真实样本依赖外部 Python/uv 工具链，未纳入 v1。
- v1 覆盖 File Provider 判定链路与运行时保护（摘要、证据、指纹、自述、超时、篡改）；不含 Browser / Database / Enterprise API / Kubernetes。
- 误放率红line 为 0；已知正确误拒率阈值 5%；已知正确 UNKNOWN 率阈值 20%。
- 样本集摘要不匹配时运行器直接失败，不产出任何数字。

## 认证与 enforce 边界

- 一致性套件：`@assay/sdk` `runProviderConformance`，版本 `1.0.0-rc.1`。
- 认证：`certifyProvider` 生成带样本摘要、环境、误放/误拒分子分母与 `attestation` 的 `ProviderCertification`。
- 参考 Provider：`x-example-inventory`，13/13 一致性通过，认证 `certified`，误放 0、误拒 0，`external_party=false`。
- RC.1 运行时只加载第一方 Provider；未认证 Provider 不可能进入 enforce。第三方 Provider 的运行时加载/供应链签核尚未实现，不能写成“已支持第三方 Provider 进入 enforce”。

## 外部缺口

1. 外部团队仅凭 `doc/P7_Pack规范_v1.0.md`（RC.1）实现互操作并通过公开一致性测试集；
2. 非 Assay 团队 Provider 通过认证并在基准上给出误放/误拒数字；
3. 5 名目标用户连续 4 周、第 5 周主动使用 ≥60% 的真实留存数据。

在上述证据取得前，不得宣称“完整项目”“规范 v1.0 已冻结”或“生产可用”。