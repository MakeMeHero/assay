---
name: assay
description: 每次回答用户请求前使用（包括只读代码检索、接口/参数查询、解释等未改动文件的问答）；调用 Assay 验证本轮回复是否满足用户需求并报告 verdict 与 run_id。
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
3. **代码改动验证（有文件改动时追加）**：若本轮修改了文件，还要运行项目冻结 Pack 的验证：
   - 优先调用 MCP 工具 `assay_verify`，参数 `{ "pack": "<pack 路径>", "workspace": "<项目根绝对路径>" }`；
   - 或运行 `npx -y @makemehero008/assay pack run --pack <pack> --workspace <项目根>`。
   - 纯只读问答（无文件改动）**只需**执行第 2 步，不需要跑项目测试 Pack。
4. 只有 `PASS` 才能宣称已验证/完成。`FAILED` 必须按缺失条件修正回复；`UNKNOWN`（例如未配置判断模型、证据不足）必须如实说明未验证及原因。
5. 最终答复必须包含：`verdict`、`run_id`；若同时做了代码改动验证，一并给出项目 Pack 的 `verdict`、`run_id`。失败时附缺失条件（check_id 与 expected/actual）。

## 禁止

- 禁止编造 `run_id` 或 verdict；
- 禁止以“只读代码检索 / 未改动任何文件”为由不调用 Assay；
- 禁止用“我运行了测试”替代 Assay 证据；
- 禁止把 `UNKNOWN` 说成“通过”。
