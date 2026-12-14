# P5 真实下游接入 — Claude-Mem

本目录是 P5 “至少一个真实下游按契约接入”的可复跑证据。它通过 Claude-Mem 自己暴露的 MCP stdio server 写入与回读，不使用本地参考消费者替代真实 API。

## 跑什么

`run-integration.mjs` 在系统临时目录生成一个 Assay 项目，然后：

1. 冻结一个 Pack，种入一条带独立证据的 `PASS` run；
2. 签发 `EXPERIENCE_SOURCE` 的 `MACHINE_PASS` 凭证和签名撤销快照（300 秒窗口）；
3. 用四个反例证明写入前必须通过 `assert_usable_for`：
   - 缺撤销快照 → `MISSING_INPUT`
   - 缺可信公钥 → `TRUST_MATERIAL_MISSING`
   - 维度在 `unverified` 中 → `DIMENSION_UNVERIFIED`
   - 上下文不匹配 → `CONTEXT_MISMATCH`
   四个反例均不得在 Claude-Mem 留下记录；
4. 通过真实 MCP `save_memory` 写入经验记录，`metadata` 携带
   `credential_id / dimension / coverage / context_requirements / expires_at /
   snapshot.sequence / snapshot.issued_at / key_id` 等字段；
5. 用 `dumb_search` + `get_observations` 回读，并用 SQLite `observations.metadata`
   校验字段；第二次同 `credential_id + dimension` 写入必须命中同一条记录；
6. 撤销凭证并自动签发 sequence + 1 的签名快照，追加一条撤销 tombstone；
7. 重新走消费门禁：撤销前 `usable=true`，撤销后 `usable=false` 且
   `reason=CREDENTIAL_REVOKED`；旧经验记录仍在，但不再被契约消费者复用；
8. 只删除专用项目 `assay-p5-integration` 中本次创建的记录与合成 session，
   再用 MCP 搜索/读取和 SQLite 计数证明为空。

## 复跑

前置条件：

- Node.js ≥ 22.16（仓库要求）；
- 本机安装并运行 Claude-Mem（本次证据为 `17.3.7`；worker 由 Claude-Mem 管理，接入不依赖固定端口）；
- 已执行 `npm run build`。

```bash
npm run test:p5:claude-mem
```

默认会清理测试数据。需要保留记录人工检查时：

```bash
node fixtures/p5/claude-mem/run-integration.mjs --keep
```

如果 Claude-Mem 不在默认插件缓存位置，用环境变量指定：

```bash
CLAUDE_MEM_MCP_SERVER="/path/to/scripts/mcp-server.cjs" npm run test:p5:claude-mem
```

退出码：`0` 全部检查通过；`1` 有检查失败；`2` Claude-Mem MCP server 不可用。

## 证据

`evidence-win32.json` 是 2026-12-14 在 Windows 11 / Node v22.22.1 上的真实运行结果，包含：

- Claude-Mem MCP server 名称、版本、协议版本；
- 写入凭证与撤销前后快照（公开签名材料，不含私钥）；
- 四个写入前反例及其返回原因；
- 首次写入/幂等写入的 observation ID、MCP 回读文本、SQLite metadata 字段校验；
- 撤销后的 tombstone、消费门禁结果，以及“朴素复用仍为 true / 契约复用为 false”的对照；
- 清理结果（observation、session、MCP 搜索/读取、SQLite 计数）。

## 口径边界

- **一个下游、一个宿主**：本证据只证明 Claude-Mem `17.3.7` 在 Windows 上的本地 worker 按契约接入；不等于 Zep、其他 Claude-Mem 版本或其他平台已验证，也不等于“可信经验层已全面生产可用”。
- **记忆是缓存，不是权威**：Claude-Mem 的 `save_memory` 是追加写，没有 update/delete MCP 工具。撤销不改写旧经验记录；权威来自新鲜签名快照，消费门禁在每次 recall 时重新调用 `assert_usable_for`。旧记录仍可被“只看文本”的朴素消费者读到，这正是必须使用契约消费者的原因。
- **读回路径**：核心证据使用 `dumb_search`、`get_observations` 与 SQLite `metadata`。Claude-Mem 的默认 smart search 依赖 Chroma，可能出现后退/不可用；本次运行 smart search 可用，但接入不把它作为必要条件。失败时会记录为补充检查而不是伪造通过。
- **SQLite 的用途**：只用于确定性的 metadata 断言、幂等查找和按 ID 精确清理；写入与 agent 侧读回都走 MCP。清理前会检查专用项目内的记录是否都带本接入的 `assay_kind`，发现未知记录则拒绝删除。
- **非 CI 项**：本检查依赖本机运行中的 Claude-Mem，不进入 `verify:platform`。P5 DoD 只读取归档的 `evidence-*.json` 来关闭外部接入缺口。