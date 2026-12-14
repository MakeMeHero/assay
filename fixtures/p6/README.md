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
| `postgres-fixture.sql` | 真实 PostgreSQL 一次性夹具：`accounts`、`audit_log`、副作用函数与 SELECT-only 角色 |
| `postgres-rbac.mjs` | 真实 PostgreSQL 只读角色/写探针/副作用/超时/行数/敏感列/负向管理员验证；结果写入 `postgres-rbac-<platform>.json` |
| `postgres-control-plane.mjs` | 真实 PostgreSQL 控制面运行时验证：租户隔离、Runner、Secret（含并发）、审计链、保留、HTTP + Worker、非 owner RLS；结果写入 `postgres-control-plane-<platform>.json` |
| `kubernetes-real.mjs` / `kubernetes-real-manifest.yaml` | 真实 k3s 集群验证：只读 RBAC、Deployment/ConfigMap/Job 一致性、loopback 日志代理 0 资源写请求、写权限负向对照；结果写入 `kubernetes-real-<platform>.json` |
| `keycloak-enterprise-api.mjs` | 真实 Keycloak 26.0.8 企业权限/审批 API 验证：用户属性状态、组权限权威源、effective/submitted 正向与矛盾/时序/对象 ID 负向；结果写入 `keycloak-enterprise-api-<platform>.json` |
| `security-review.mjs` | 生成 AI 代理安全评审机器可读签核 `security-review.json`，并校验未关闭 High/阻断级发现为 0 |

## 复跑

```bash
npm run build
npm run fixtures:check:p6        # 只校验样本集冻结哈希与计数
npm run test:dod:p6              # 完整本地 DoD（模拟/只读环境）
npm run test:p6:browser-e2e      # 可选：需要本机 Chrome/Edge/Chromium

# 真实 PostgreSQL（本地一次性容器；口令仅用于测试，不得使用生产凭据）
docker run -d --name assay-pg -e POSTGRES_PASSWORD=<local-admin-pw> -e POSTGRES_DB=assay -p 55432:5432 postgres:16-alpine
ASSAY_PG_ADMIN_PASSWORD=<local-admin-pw> ASSAY_PG_READONLY_PASSWORD=<local-readonly-pw> \
  npm run test:p6:postgres-rbac
ASSAY_PG_ADMIN_PASSWORD=<local-admin-pw> ASSAY_PG_CONTROL_PASSWORD=<local-control-pw> \
  ASSAY_PG_RLS_PASSWORD=<local-rls-pw> npm run test:p6:postgres-control-plane

# 真实 k3s v1.31.5（本地一次性容器；需要 Docker Desktop 的 Linux 引擎）
docker run -d --name assay-k3s --privileged -p 127.0.0.1:6443:6443 \
  docker.m.daocloud.io/rancher/k3s:v1.31.5-k3s1 server \
  --disable traefik --disable servicelb --disable metrics-server --tls-san 127.0.0.1
docker pull -q docker.m.daocloud.io/rancher/mirrored-pause:3.6
docker tag docker.m.daocloud.io/rancher/mirrored-pause:3.6 rancher/mirrored-pause:3.6
docker save rancher/mirrored-pause:3.6 | docker exec -i assay-k3s ctr -n k8s.io images import -
docker exec assay-k3s crictl pull docker.m.daocloud.io/library/nginx:alpine
docker exec assay-k3s crictl pull docker.m.daocloud.io/library/busybox:1.36
docker exec -i assay-k3s kubectl apply -f - < fixtures/p6/kubernetes-real-manifest.yaml
docker exec assay-k3s kubectl -n assay-demo rollout status deployment/assay-demo --timeout=180s
docker exec assay-k3s kubectl -n assay-demo wait --for=condition=complete job/assay-demo-migrate --timeout=180s
mkdir -p .assay/k8s
MSYS_NO_PATHCONV=1 docker exec assay-k3s cat /var/lib/rancher/k3s/server/tls/server-ca.crt > .assay/k8s/ca.crt
docker exec assay-k3s kubectl -n assay-demo create token assay-readonly --duration=2h > .assay/k8s/ro.token
docker exec assay-k3s kubectl -n assay-demo create token assay-writer --duration=2h > .assay/k8s/rw.token
node fixtures/p6/kubernetes-real.mjs

# 真实 Keycloak 26.0.8（开源企业身份/权限系统）
docker run -d --name assay-keycloak -p 127.0.0.1:8081:8080 \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=<local-kc-admin-pw> \
  docker.m.daocloud.io/keycloak/keycloak:26.0 start-dev --http-enabled=true --hostname-strict=false
ASSAY_KC_ADMIN_PASSWORD=<local-kc-admin-pw> node fixtures/p6/keycloak-enterprise-api.mjs

node fixtures/p6/security-review.mjs
npm run test:dod:p6              # 重新汇总，读取全部真实外部证据决定阶段出口
```

`test:dod:p6` 生成的 `dod-report.json` 由 `verify:platform` 归档为 `dod-report-<platform>.json`。

## 环境边界

- 全部 Provider 样本均为**模拟或本地只读**：不连接生产系统；真实系统验证只使用本机一次性 PostgreSQL、k3s 与 Keycloak 容器。
- Browser 样本使用 `MockBrowserDriver`（确定性模拟驱动）；真实浏览器证据只来自 `browser-e2e.mjs`，且仅针对本机 mock 应用。
- Database 样本使用临时 SQLite 文件；真实 PostgreSQL 16.16 只读角色由 `postgres-rbac.mjs` 单独验证（角色属性、GRANT、会话只读、写探针、副作用函数、超时、行数上限、敏感列）。MySQL 未实现/未验证。
- Kubernetes 样本使用模拟 API；真实 k3s v1.31.5 由 `kubernetes-real.mjs` 单独验证（只读 RBAC、工作负载一致性、日志代理 0 资源写请求、写权限负向对照）。k3s 为单节点 Docker 集群，不是多节点/HA/云托管集群。
- Enterprise API 样本使用本地 mock HTTP 服务；真实 Keycloak 26.0.8 由 `keycloak-enterprise-api.mjs` 单独验证（用户属性状态 + 组权限权威源、正向/负向检查、GET-only 代理）。Keycloak 为 dev mode + H2，不是生产身份系统，也不是完整 BPM/CRM 审批引擎。
- Secret Broker 的 canary 扫描覆盖控制面数据库、WAL、服务日志、审计导出、租约元数据与模拟崩溃转储；不覆盖外部 KMS/HSM。

## 阶段出口

`dod-report.json.summary.stage_exit_ready` 只有在本地 DoD 全部通过、真实 PostgreSQL RBAC/控制面、真实 k3s、真实 Keycloak 与 AI 代理安全签核证据均有效且无阻断缺口时为 `true`。当前结论见 `doc/P6_验收记录.md` §7：阶段出口已关闭，五项阻断缺口全部关闭（无范围例外）；但 k3s 单节点、Keycloak dev mode 等边界仍意味着**不得宣称生产可用**。