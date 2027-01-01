---
name: assay
description: 仅在 Assay 项目工作区（存在 assay.config.json）且宿主提供 Assay 验证工具时使用：当最终回复对本工作区的代码、文件、接口、配置或改动做出可核对的事实主张时，回答前调用 Assay 验证本轮回复并报告结果。普通问答、天气/检索、非 Assay 工作区不要使用本技能。
disable-model-invocation: false
---

# Assay 回复验证

Assay 验证 AI 的回复是否满足用户本轮问题，并给出有证据支撑的 verdict 与 run_id。你的自述不是证据。

## 适用范围（先判断，再行动）

- **仅适用于 Assay 项目工作区**：当前工作目录（或其父目录）存在 `assay.config.json`，并且宿主已接入 Assay 验证工具（MCP 工具 `assay_answer_verify`，或可执行的 Assay CLI）。
- **不适用时不要加载、不要调用本技能**：闲聊、常识问答、天气/网页检索、非 Assay 项目（没有 `assay.config.json`）等场景，直接正常回答，不要提及 Assay，也不要输出验证页脚。

## 何时验证（分级触发）

- **需要验证**：最终回复对本工作区做出可核对的具体主张——引用或描述工作区里的文件、接口、参数、配置、实现细节；报告测试、构建、命令或运行结果；声称已新增/修改/修复代码；准备 `git commit` 或 `git push`；用户明确要求提供完成证据。
- **不需要验证**：纯闲聊/问候/翻译、天气或网页检索、通用概念解释，以及不涉及本工作区事实主张的回复——直接正常回答，不提及 Assay，不输出验证页脚。
- 拿不准是否涉及本工作区事实时，只要回复会影响用户对本工作区状态的判断，就按需要验证处理。

## 第 0 步：可用性预检（最多一次，失败即跳过）

在调用任何验证之前，先做且只做一次预检：

1. 工具列表中存在 `assay_answer_verify`（MCP 工具）→ 直接进入“协议”第 2 步。
2. 否则，执行**唯一一次**预检命令（超时 20 秒；不要加 `npm view`、不要搜索、不要安装）：
   `assay answer verify --check --json`
   （若宿主明确给出 Assay CLI 路径则用该路径；否则用 PATH 中的 `assay`；不要引用其他项目的绝对路径，不要用 `npx` 拉取未安装的包。）
3. 只有预检返回 `"status":"READY"` 才继续执行验证。
4. 以下任一情况**立即跳过验证，直接正常回答**，不输出验证页脚，不提 Assay，不重试：
   - 预检返回 `"status":"SKIPPED"`（例如 `CONFIG_NOT_FOUND`、`WORKSPACE_OUTSIDE_ROOTS`）；
   - 命令不存在（`unknown command` / `not recognized` / `ENOENT`）、超时、权限/沙箱拒绝、非零退出；
   - 当前目录不是 Assay 项目（没有 `assay.config.json`）。

**禁止**：为了跑验证而重试第二次、执行 `npm view` / `npm install` / `npx -y`、翻 npx 缓存、读取插件或 CLI 源码、切换审批/沙箱模式（如 `danger-full-access`）、改用其他项目的绝对路径。

## 协议

1. 定位项目根目录与工作区绝对路径（通常为项目根 `.`）。
2. **回答验证（命中“何时验证”且预检 READY 后必做）**：在发送最终回复前，把用户本轮问题和准备发送的回复交给 Assay：
   - 优先调用 MCP 工具 `assay_answer_verify`，参数：
     `{ "question": "<用户本轮问题原文>", "answer": "<准备发送的最终回复>", "workspace": "<项目根绝对路径>" }`
   - 仅当问题离开上文无法理解时，额外传 `"context": "<最小必要上文，例如上一轮用户问题>"`；不要传完整对话历史或内部推理过程。
   - 仅当用户对这条回复明确提出过要求（本轮问题里写明的，或项目的长期规则，例如“必须给结论”“要引用到行号”“不超过三点”），把这些要求原样放进 `"criteria": ["...", "..."]` 一并传入；第二阶段带 `judgment` 再次调用时传同一份 `criteria`。不要替用户发明验收点，也不要把问题本身拆成验收点。
   - 如果 MCP 不可用，在项目根执行（stdin 传上述 JSON，`--json` 输出机器可读结果）：
     `assay answer verify --json`
   - 任何一步失败（命令不存在、超时、非零退出且无有效 JSON）→ 按“第 0 步”的规则立即跳过，直接回答，不重试。
3. **收到 `status: "JUDGE_REQUIRED"` 时（默认路径，无需任何 API Key）**：
   - 禁止在当前上下文里自己下判定。
   - 用宿主提供的子代理 / 子任务 / 新会话能力，**新开一次同模型、无本轮对话历史的对话**，只传入 `judge_request.system_prompt` 与 `judge_request.user_prompt`，要求它只返回 JSON：`{"result":"PASS"|"FAIL"|"UNKNOWN","reason":"...","evidence_refs":["E1"],"evidence_digest":"<原样复制 judge_request.evidence_digest>"}`。
   - 证据无法覆盖本轮关键事实（git 操作、命令输出、外部环境等）时，judge 应返回 `UNKNOWN`；`UNKNOWN` 是合法结果，可留空 `evidence_refs`，照实提交，不得强迫 judge 给 PASS/FAIL。
   - 解析该 JSON 后，带同样的 question / answer（以及 `criteria`，如果第一阶段传过）再调用一次 `assay_answer_verify`，追加 `"judgment": { "result": "...", "reason": "...", "evidence_refs": [...], "evidence_digest": "..." }`（CLI 则在 stdin JSON 中加 `judgment`）。证据摘要必须原样来自对应的 `JUDGE_REQUIRED` 请求。
   - 评审子代理最多启动 1 次；拿不到新对话、输出不是合法 JSON 或再次调用失败时，不得伪造 judgment，如实报告 UNKNOWN 及原因，并直接给出回答，不要继续尝试。
   - 若返回直接包含 `verdict`（服务端已配置 judge），跳过本步。
4. **代码改动验证（有文件改动时追加）**：若本轮修改了文件，还要运行项目冻结 Pack 的验证：
   - 优先调用 MCP 工具 `assay_verify`，参数 `{ "pack": "<pack 路径>", "workspace": "<项目根绝对路径>" }`；
   - 或运行 `assay pack run --pack <pack> --workspace <项目根>`。
   - 纯只读问答（无文件改动）**只需**执行第 2–3 步，不需要跑项目测试 Pack。
   - 该步骤失败/超时同样直接跳过并如实说明，不重试。
5. 只有 `PASS` 才能宣称已验证/完成。`FAILED` 必须按缺失条件修正回复；`UNKNOWN` 必须如实说明未验证及原因。`UNKNOWN` 的原因是“回复未引用可核对的工作区内容”时，如实说明这条回复没有可核对的工作区证据即可，不要为了拿到 `PASS` 补造引用。
6. **最终答复页脚（回复中唯一的验证表格）**：仅在预检 READY 并完成验证时，把结果里的 `footer_markdown` 原样粘贴在最终回复末尾，不得改写、不得用散文或行内代码重述。固定为 2 列表格，判定依据的每个序号点独占一行（续行首列留空），不使用任何 HTML 标签：

| Assay 回复验证 | 结果 |
| --- | --- |
| 验证结果 | PASS / FAILED / UNKNOWN |
| 条件验证 | 引用检查 PASS；语义检查 PASS |
| 判定依据 | 1. 问题：<用户问题摘要> |
|  | 2. 回复：<回复摘要> |
|  | 3. 引用：<引用检查结论> |
|  | 4. 语义：<语义检查结论> |
|  | 5. 结论：<判定结论> |

`判定依据` 为 1–5 个带序号的短点，每点必须完整成句、带序号、不带省略号；问题 / 回复 / 结论每点 10–40 字，引用 / 语义每点 10–60 字；超过上限时取完整摘要（不截断），每点独占一行。

最终回复中**只保留这一张验证表格**：不要再额外添加“验证 / 测试汇总”表（例如项目 Pack 验证表）；Pack、测试等其他验证结果用一句话或普通列表说明，不另建表格。

## 禁止

- 禁止编造 `run_id`、verdict 或 judgment；
- 禁止在当前上下文直接给出 judgment 或把同上下文自评当作评审；
- 禁止改写 `footer_markdown` 或省略其中的字段；
- 禁止在 `footer_markdown` 之外再加第二张验证表格（如 Pack 验证汇总表）；
- 禁止在回复对本工作区的代码、文件、接口、改动或运行结果做出主张时，以“只读代码检索 / 未改动任何文件”为由跳过 Assay（预检 READY 的前提下）；
- 禁止用“我运行了测试”替代 Assay 证据；
- 禁止把 `UNKNOWN` 说成“通过”；
- 禁止在预检失败后重试、排查或搜索替代路径。
