# P7 互操作套件（RC.1）

> **性质：** 这是给外部实现者的公开测试套件，用于让“仅读规范 + Schema + 用例”的实现可以自测。本仓库内的 clean-room 实现由 Assay 编写，**不是外部团队证据**。

## 内容

| 路径 | 用途 |
|---|---|
| `spec-manifest.json` | 规范文档与 10 份 Schema 的 SHA-256；先核对字节再实现 |
| `cases/pack-cases.json` | 20 个 Pack 用例：10 合法 + 10 非法，附期望错误路径/关键字 |
| `cases/runtime-cases.json` | 6 个三态判定场景（PASS / FAILED / UNKNOWN / 自述 / 可选检查） |
| `run-conformance.mjs` | Assay 参考实现跑 20 个 Pack 用例 |
| `clean-room/` | 不导入任何 Assay 包的独立实现（Pack 校验 + Provider + 三态聚合） |
| `templates/` | 第三方 Provider 提交模板与认证接收清单 |

## 外部实现者怎么用

1. 读取 `doc/P7_Pack规范_v1.0.md`、`spec-manifest.json` 与 Schema；核对摘要。
2. 用你自己的语言实现 `cases/pack-cases.json` 的校验，期望 `kind` 与 `expected` 一致；非法用例只需给出与期望相同的 `path`（可选 `keyword`）。
3. 实现 `cases/runtime-cases.json` 的三态判定：基础设施异常与自述只能 `UNKNOWN`，`FAILED` 支配，`UNKNOWN` 阻断 `PASS`，可选检查不决定 verdict。
4. 用 `run-conformance.mjs` 的输出作为对照；把你的结果与实现信息提交给 Assay 维护方。
5. 通过后仍只能声明“通过 RC.1 互操作用例”，不能声明“成为官方实现”或“生产可用”。

## clean-room 实现的边界

已实现：

- Pack JSON Schema 校验与已发布用例的 RC.1 不变量；
- Pack 摘要重算；
- Provider 五部分契约（capabilities/validate/collect/health/metadata）；
- 三态聚合（required criteria）。

未实现（因此不能宣称完整 RC.1 一致）：

- 工作区指纹与新鲜度；
- 证据持久化与摘要校验；
- 凭证、撤销快照、消费契约；
- Provider 沙箱与操作系统级隔离。

`clean-room-report.json` 明确记录上述 `not_implemented`，并标注 `authorship` 为 Assay clean-room 参考实现。

## 认证接收

第三方 Provider 按 `templates/` 提交；接收方使用：

```bash
assay provider verify-certification ./certification.json \
  --samples ./acceptance-samples.json --require-certified
```

即使认证通过，RC.1 运行时仍只加载第一方 Provider；第三方 Provider 的运行时加载、供应链签核与独立安全评审尚未完成，因此**不得**写成“已支持第三方 Provider 进入 enforce”。