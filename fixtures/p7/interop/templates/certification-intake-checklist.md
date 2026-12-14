# 第三方 Provider 认证接收清单（RC.1）

接收方在允许任何第三方 Provider 接近 `enforce` 前，必须逐项核对：

- [ ] `provider.mjs` 未修改 Assay 源码，只依赖公开 SDK/规范。
- [ ] `manifest.vendor` 是真实组织，不是 `Assay first-party`。
- [ ] `attestation.external_party === true`，且 `asserted_by` 是可追溯的提交人/组织。
- [ ] 验收样本至少 5 已知正确、5 已知错误、3 异常、4 非法参数，且 `origins` 与实际一致。
- [ ] `canary_secrets` 非空，且认证输出、日志、证据中均未出现。
- [ ] 一致性 100% 通过；误放必须为 0；已知正确误拒 ≤5%；已知正确 UNKNOWN ≤20%。
- [ ] `certification.json` 通过 `assay provider verify-certification --require-certified`。
- [ ] 样本集摘要与提交的 `acceptance-samples.json` 一致，认证摘要未过期或被篡改。
- [ ] 认证记录中的 `limitations` 已进入 Pack 的 `unverifiable`/盲区说明。
- [ ] 明确记录该 Provider 仍未完成运行时加载、供应链签核与独立安全评审。
- [ ] 在完成上述事项前，Provider 只能用于 `audit`，不得进入 `enforce`。

任何一项不满足，认证接收失败；不得用“功能看起来正确”替代证据。