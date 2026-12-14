# @assay/sdk — Provider SDK 1.0.0-rc.1

公开的 Provider 扩展套件。第三方实现只需依赖本包（以及 `@assay/core` 的数据类型），即可运行一致性测试、生成认证记录，并了解 enforce 边界。

> **RC.1 边界：** 认证通过不等于已接入 Assay 运行时。`pack run` / `gate` 目前只加载第一方 Provider；第三方 Provider 的运行时加载、宿主注册与供应链签核尚未实现。未通过认证的 Provider 只能用于 `audit`。

## 五部分契约

| 部分 | 形式 | 要求 |
|---|---|---|
| `capabilities()` | 方法 | 只读/网络/副作用、权限、平台、操作、限制 |
| `validate(check, ctx)` | 方法 | 参数/权限/安全校验，非法输入必须抛错 |
| `collect(check, ctx)` | 方法 | 返回 `CheckOutput`；非 `UNKNOWN` 必须有独立观察 |
| `health()` | 方法 | 返回 `{ available: boolean, details: string }` |
| `metadata` | `ProviderManifest` | `sdk_version`、名称、版本、vendor、描述、`check_types`、限制 |

## 最小示例

```js
import { PROVIDER_SDK_VERSION } from '@assay/sdk';

export const manifest = {
  sdk_version: PROVIDER_SDK_VERSION,
  name: 'x-example',
  version: '1.0.0',
  vendor: 'Example Inc.',
  description: 'read-only example provider',
  read_only: true,
  network_access: false,
  side_effects: ['NONE'],
  required_permissions: ['read access under allowed_roots'],
  supported_platforms: ['win32', 'linux', 'darwin'],
  check_types: ['example.exists'],
  limitations: ['no network', 'single file'],
};

export const provider = {
  name: manifest.name,
  version: manifest.version,
  capabilities() { /* ... */ },
  validate(check, ctx) { /* throw on invalid params */ },
  async collect(check, ctx) { /* return CheckOutput */ },
  async health() { return { available: true, details: 'ok' }; },
};
```

验收样本集（`AcceptanceSampleSet`）必须包含至少 5 个 `known_good`、5 个 `known_bad`、3 个 `exception`，以及 `invalid_checks` 与至少一个 `canary_secrets`。

## CLI

```bash
assay provider conformance --module ./provider.mjs --samples ./acceptance-samples.json --json
assay provider certify --module ./provider.mjs --samples ./acceptance-samples.json --out certification.json [--now <iso>]
assay provider verify-certification ./certification.json --samples ./acceptance-samples.json --require-certified
```

`verifyProviderCertification` 会独立重算认证摘要、样本集摘要、误放/误拒阈值与 `enforce` 边界，不信任认证记录自报的 `status`。

完整套件与认证门槛见 `doc/P7_Pack规范_v1.0.md` §4；参考实现见 `fixtures/p7/reference-provider/`。