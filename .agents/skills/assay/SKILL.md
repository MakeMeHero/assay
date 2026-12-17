---
name: assay
description: 每次回答用户请求前使用（包括只读代码检索、接口/参数查询、解释等未改动文件的问答）；调用 Assay 验证本轮回复是否满足用户需求并报告验证结果。
---

# Assay 回复验证

Assay 验证 AI 的回复是否满足用户本轮问题，并给出有证据支撑的 verdict 与 run_id。你的自述不是证据。

## 何时使用

- **任何用户请求的最终答复前**，无论是否改动文件：代码检索、接口/参数查询、解释说明、写代码、修复问题都算；
- 准备 `git commit` 或 `git push` 之前；
- 用户要求提供完成证据时。

**禁止以“只读代码检索”“未改动任何文件”为由跳过 Assay 验证。**

## 协议

1. 定位项目根目录与工作区绝对路径（通常为项目根 `.`）。
2. **回答验证（每轮必做）**：在发送最终回复前，把用户本轮问题和准备发送的回复交给 Assay：
   - 优先调用 MCP 工具 `assay_answer_verify`，参数：
     `{ "question": "<用户本轮问题原文>", "answer": "<准备发送的最终回复>", "workspace": "<项目根绝对路径>" }`
   - 仅当问题离开上文无法理解时，额外传 `"context": "<最小必要上文，例如上一轮用户问题>"`；不要传完整对话历史或内部推理过程。
   - 如果 MCP 不可用，在项目根执行（stdin 传上述 JSON，`--json` 输出机器可读结果）：
     `npx -y @makemehero008/assay answer verify --json`
3. **收到 `status: "JUDGE_REQUIRED"` 时（默认路径，无需任何 API Key）**：
   - 禁止在当前上下文里自己下判定。
   - 用宿主提供的子代理 / 子任务 / 新会话能力，**新开一次同模型、无本轮对话历史的对话**，只传入 `judge_request.system_prompt` 与 `judge_request.user_prompt`，要求它只返回 JSON：`{"result":"PASS"|"FAIL"|"UNKNOWN","reason":"...","evidence_refs":["E1"],"evidence_digest":"<原样复制 judge_request.evidence_digest>"}`。
   - 证据无法覆盖本轮关键事实（git 操作、命令输出、外部环境等）时，judge 应返回 `UNKNOWN`；`UNKNOWN` 是合法结果，可留空 `evidence_refs`，照实提交，不得强迫 judge 给 PASS/FAIL。
   - 解析该 JSON 后，带同样的 question / answer 再调用一次 `assay_answer_verify`，追加 `"judgment": { "result": "...", "reason": "...", "evidence_refs": [...], "evidence_digest": "..." }`（CLI 则在 stdin JSON 中加 `judgment`）。证据摘要必须原样来自对应的 `JUDGE_REQUIRED` 请求。
   - 拿不到新对话或输出不是合法 JSON 时，不得伪造 judgment，如实报告 UNKNOWN 及原因。
   - 若返回直接包含 `verdict`（服务端已配置 judge），跳过本步。
4. **代码改动验证（有文件改动时追加）**：若本轮修改了文件，还要运行项目冻结 Pack 的验证：
   - 优先调用 MCP 工具 `assay_verify`，参数 `{ "pack": "<pack 路径>", "workspace": "<项目根绝对路径>" }`；
   - 或运行 `npx -y @makemehero008/assay pack run --pack <pack> --workspace <项目根>`。
   - 纯只读问答（无文件改动）**只需**执行第 2–3 步，不需要跑项目测试 Pack。
5. 只有 `PASS` 才能宣称已验证/完成。`FAILED` 必须按缺失条件修正回复；`UNKNOWN` 必须如实说明未验证及原因。
6. **最终答复页脚（回复中唯一的验证表格）**：把结果里的 `footer_markdown` 原样粘贴在最终回复末尾，不得改写、不得用散文或行内代码重述。固定为 2 列 3 行表格：

| Assay 回复验证 | 结果 |
| --- | --- |
| 验证结果 | PASS / FAILED / UNKNOWN |
| 条件验证 | 引用检查 PASS；语义检查 PASS |
| 判定依据 | 1. 问题：<用户问题摘要><br>2. 回复：<回复摘要><br>3. 引用：<引用检查结论><br>4. 语义：<语义检查结论><br>5. 结论：<判定结论> |

`判定依据` 为 1–5 个带序号的短点，每点必须完整成句、带序号、不带省略号；问题 / 回复 / 结论每点 10–40 字，引用 / 语义每点 10–60 字；超过上限时取完整摘要（不截断），使用 `<br>` 换行。

最终回复中**只保留这一张验证表格**：不要再额外添加“验证 / 测试汇总”表（例如项目 Pack 验证表）；Pack、测试等其他验证结果用一句话或普通列表说明，不另建表格。

## 禁止

- 禁止编造 `run_id`、verdict 或 judgment；
- 禁止在当前上下文直接给出 judgment 或把同上下文自评当作评审；
- 禁止改写 `footer_markdown` 或省略其中的字段；
- 禁止在 `footer_markdown` 之外再加第二张验证表格（如 Pack 验证汇总表）；
- 禁止以“只读代码检索 / 未改动任何文件”为由不调用 Assay；
- 禁止用“我运行了测试”替代 Assay 证据；
- 禁止把 `UNKNOWN` 说成“通过”。
