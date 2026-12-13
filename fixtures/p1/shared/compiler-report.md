# P1 Compiler 验收报告

> 结论：**通过**。本报告只评估纯模板 Contract Compiler，不外推到外部模型草案。
> 样本：p1-shared-v1 / shared-families-v1；环境：win32/x64，Node v22.23.4。

## 指标

| 指标 | 分子 / 分母 | 实测 | 阈值 | 判定 |
|---|---:|---:|---:|---|
| 原始草案一次通过率 | 20/20 | 100.0% | ≥ 80.0% | 通过 |
| 有效性人工修改率 | 0/20 | 0.0% | 报告项 | 无需修改 |
| 合同有效覆盖率 | 20/20 | 100.0% | ≥ 70.0% | 通过 |
| 有效覆盖缺口率 | 0/20 | 0.0% | 报告项 | 无缺口 |

## 验收口径

1. **一次通过**：CLI 编译得到的原始 draft，未经 criteria/checks/Provider 内容修改，独立 `pack lint` 的 Schema、语义、Provider 参数与策略校验均通过。
2. **人工修改率**：为通过上述有效性校验而需要修改草案的任务占比。本轮没有实际人工修稿。
3. **有效覆盖**：目标映射到必需 Test Check；只补冻结元数据后，正确样本为 PASS、错误样本为 FAILED，验收 Check 分别为 PASS/FAIL，且正确样本实际通过全部预期用例、错误样本实际观察到全部预期用例。
4. **有效覆盖缺口率**：原始草案未达到上述有效覆盖口径的任务占比；它反映需要修改草案内容或修复 Compiler 的任务比例，不等同于有效性人工修改率。

## 逐任务结果

| 任务 | 一次通过 | 正确样本 | 错误样本 | 正确样本用例通过/预期 | 有效覆盖 | 未覆盖原因 | 模板命令中的测试文件数 |
|---|---|---|---|---:|---|---|---:|
| discount-negative | 是 | PASS | FAILED | 4/4 | 是 | 无 | 1 |
| discount-rounding | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| tax-inclusive | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| tax-exclusive | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| refund-partial | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| refund-full | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| coupon-cap | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| coupon-expiry | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| inventory-reserve | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| inventory-oversell | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| shipping-free | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| shipping-weight | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| currency-convert | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| currency-round | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| proration-split | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| proration-last | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| tiered-price | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| tiered-gap | 是 | PASS | FAILED | 2/2 | 是 | 无 | 1 |
| validate-nan | 是 | PASS | FAILED | 3/3 | 是 | 无 | 1 |
| validate-cents | 是 | PASS | FAILED | 3/3 | 是 | 无 | 1 |

## 未覆盖需求

无。

## 版本与治理

- Assay：0.1.0；Compiler：0.1.0；Schemas：0.1.0；Providers 包：0.1.0。
- Provider 实例版本：file=0.1.0、git=0.1.0、test=0.1.0、http=0.1.0。
- Pack spec_version：0.2.0；Compiler 调用：CLI assay pack compile (pure template)。
- 样本签字：Claude Code (agent, authorized by project owner Mr.Li) at 2026-12-13T05:21:42.139Z。该签字为项目所有者授权的 AI 代理签核，不是具名人类独立评审。
- 报告摘要：sha256:8f79ced27f4adc0978b398fe8c62e00c480294d1f249fda12b64068973fa686d。

本报告证明当前实现在这份冻结样本集上的结果，不代表现实项目中的普遍通过率。
