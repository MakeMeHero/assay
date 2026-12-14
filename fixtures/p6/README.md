# P6 fixtures — 浏览器与企业场景

## 内容

| 路径 | 说明 |
|---|---|
| `samples/manifest.json` | 样本集冻结清单：文件 SHA-256、分类计数（20 正确 / 20 错误 / ≥10 对抗） |
| `samples/browser.json` | Browser Provider 样本：模拟页面 + 本地 HTTP 后端；覆盖 DOM、可见性、文本、截图遮罩、网络摘要与会话复用 |
| `samples/database.json` | Database Provider 样本：临时 SQLite；覆盖只读 SELECT、脱敏、状态对比、写语句/多语句/副作用函数拒绝、超时与行数上限 |
| `samples/enterprise-api.json` | Enterprise API Provider 样本：模拟审批 API；覆盖对象 ID、`submitted`/`effective` 业务时态与权威源交叉验证 |
| `samples/kubernetes.json` | Kubernetes Provider 样本：模拟 API + RBAC；覆盖版本、镜像 digest、副本、配置与迁移一致性 |
| `generate-samples.mjs` | 确定性样本生成器；修改后重新生成并提交 JSON 与 manifest |
| `run-dod.mjs` | P6 DoD runner；生成 `dod-report.json` |
| `browser-e2e.mjs` | 可选真实浏览器 E2E（CDP，本机 Chromium 家族）；结果写入 `browser-e2e-<platform>.json` |

## 复跑

```bash
npm run build
npm run fixtures:check:p6        # 只校验样本集冻结哈希与计数
npm run test:dod:p6              # 完整本地 DoD（模拟/只读环境）
npm run test:p6:browser-e2e      # 可选：需要本机 Chrome/Edge/Chromium
```

`test:dod:p6` 生成的 `dod-report.json` 由 `verify:platform` 归档为 `dod-report-<platform>.json`。

## 环境边界

- 全部 Provider 样本均为**模拟或本地只读**：不连接生产系统、真实数据库、真实 Kubernetes 集群或真实企业 API。
- Browser 样本使用 `MockBrowserDriver`（确定性模拟驱动）；真实浏览器证据只来自 `browser-e2e.mjs`，且仅针对本机 mock 应用。
- Database 样本使用临时 SQLite 文件；**没有**服务器数据库的账号/角色模型，真实 PostgreSQL/MySQL 只读角色仍未验证。
- Kubernetes 样本使用模拟 API，但 RBAC 探针（`SelfSubjectAccessReview`）与“只发 GET、不发写请求”由 provider 真实执行。
- Enterprise API 样本使用本地 mock HTTP 服务；权威源不可达时按 `UNKNOWN` 处理，不伪造 `PASS`。
- Secret Broker 的 canary 扫描覆盖控制面数据库、WAL、服务日志、审计导出、租约元数据与模拟崩溃转储；不覆盖外部 KMS/HSM。

## 阶段出口

`dod-report.json.summary.stage_exit_ready` 只有在本地 DoD 全部通过且无阻断外部缺口时为 `true`。当前阻断缺口见 `doc/P6_验收记录.md` §5；**不要把本地 DoD 通过表述为 P6 阶段出口已关闭**。