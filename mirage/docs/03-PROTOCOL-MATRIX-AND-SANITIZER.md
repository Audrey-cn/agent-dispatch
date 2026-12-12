# 03 · 三协议双向转换矩阵与「脏 API」清洗策略

## 1. 对 `sv9-mac` 已验证原型 (`genai-openai-bridge.mjs`) 的复盘与升级边界

通过逐行审阅 `sv9-mac` 上稳定运行的 342 行原型 `~/genai-openai-bridge.mjs`，确认已验证成功的核心机制与需要工业化补齐的边界如下：

| 能力模块 | 原型已验证现状 (`sv9-mac`) | 生产化升级需求 (`agy-bridge`) |
| :--- | :--- | :--- |
| **入站端点** | 支持 `GET /health` 与 `POST /v1beta/models/{model}:streamGenerateContent` / `:generateContent` | 补齐 `:countTokens` 本地估算兜底、`GET /v1beta/models` 模型自省、以及 SSE `?alt=sse` 与 JSON Chunked 流双模式容错 |
| **路由寻址** | 无状态读取每条请求的 `x-upstream-url` / `x-upstream-key` Header | **改为有状态槽位路由表**：由本地 `routes.json` 查表匹配 `Slot -> Primary / Fallback 上游`，同时保留 Header 透传覆盖模式供调试使用 |
| **出站协议** | 仅支持 OpenAI `/v1/chat/completions` | 扩展为 **三协议出站引擎**：OpenAI Chat Completions、Anthropic Messages (`/v1/messages`)、Google GenAI Native 净化直通 |
| **Schema 清洗** | `sanitizeSchema` 递归移除 `nullable`/`propertyOrdering`，并将 `type` 转小写 | 扩充至 **8 大脏 API 清洗管线**：`items`/嵌套 `$schema`/`required` 悬空引用清理、`OBJECT` 空属性补全、`max_tokens` 钳位等 |
| **Tool ID 匹配** | 单请求内 `pendingCallsByName` 内存队列按 FIFO 匹配 `functionCall` 与 `functionResponse` | 增加 **确定性签名回溯 + 同名多并发工具保序 + 孤儿响应容错**，并支持流式 `tool_calls` 无 `index` 或分片损坏修复 |
| **思考链处理** | 入站跳过 `p.thought`，出站读 `reasoning_content ?? reasoning` 映射为 `{ text, thought: true }` | 兼容 `<think>...</think>` 内联标签流式切分、Anthropic `thinking` block（含 `signature` 透传）、以及部分模型拒绝空 `assistant` 消息的修复 |
| **可靠性与 Abort** | 无连接中断传播、无 429/5xx 退避与 Failover、非 200 直接透传原文 | 绑定客户端 `req.on("close")` -> `AbortController` 立即掐断上游节省费用；支持首个有效 Chunk 前无感 Failover；统一错误信封翻译 |

---

## 2. 三协议双向转换核心矩阵

网关对外**唯一标准契约**为 Google GenAI `v1beta` 协议（确保 Antigravity Desktop 永久处于 `wireProtocol: "genai"` 模式，保留 `supportsImages: true`）。

### 2.1 入站请求转换矩阵（Google GenAI -> 三大目标上游）

| 语义要素 | 入站：Google GenAI (`v1beta`) | 出站 A：OpenAI Chat Completions | 出站 B：Anthropic Messages (`/v1/messages`) | 出站 C：Google GenAI Native |
| :--- | :--- | :--- | :--- | :--- |
| **鉴权头** | Antigravity 注入 `Authorization: Bearer` 或 `x-goog-api-key` | 替换为 `Authorization: Bearer <upstreamKey>` | 替换为 `x-api-key: <upstreamKey>` + `anthropic-version: 2023-06-01` | **强制剥离 `Authorization: Bearer`**，注入 `x-goog-api-key: <upstreamKey>`（解决 `#10365` 401） |
| **System Prompt** | `systemInstruction.parts[]` / `system_instruction.parts[]` | 提取纯文本合并为首条 `{ role: "system", content }` | 映射到顶层 `system: string` 或 `[{ type: "text", text }]` | 原样保留并按需清理冗余空白 |
| **对话角色** | `contents[].role` (`user` / `model`) | `user` -> `user`；`model` -> `assistant`；`functionResponse` -> `tool` | `user` -> `user`；`model` -> `assistant`；`tool_result` 归入 `user.content[]` | 原样透传（校验首轮必须为 `user`、无空 `parts`） |
| **多模态图片** | `part.inlineData { mimeType, data }` | `{ type: "image_url", image_url: { url: "data:<mime>;base64,<data>" } }` | `{ type: "image", source: { type: "base64", media_type, data } }` | 原样保留；对不支持视觉的目标上游按策略降级占位提示 |
| **文件 URI (`fileData`)** | `part.fileData { fileUri, mimeType }` | 视目标策略转 URL 引用或抓取/降级为文本提示 | 仅支持图片时按需本地拉取转 base64 或安全降级 | 原样透传 |
| **历史思考块** | `part.thought === true` | **默认聚合回传 `msg.reasoning_content`**（`sv9-mac` 实测坑 5：DeepSeek/Kimi/MiniMax 思考模式多轮 Tool Calling 必须回传，否则第二轮报 400；含 `tool_calls` 且无思考文本时按策略补 `""`；仅对不支持该字段的老旧 OpenAI 端点可选 `strip`） | 仅同源 Claude 且带 `signature` 时还原为 `thinking` block，否则安全降级/剥离 | 原样透传（无 `thoughtSignature` 脏数据时清理防止 400） |
| **模型发起工具调用** | `model` 轮中的 `part.functionCall { id?, name, args }` | `assistant.tool_calls[]` (`{ id, type: "function", function: { name, arguments } }`) | `assistant.content[]` 中 `{ type: "tool_use", id, name, input }` | 原样透传 |
| **工具执行结果** | `user` 轮中的 `part.functionResponse { id?, name, response, parts? }` | 拆分为独立 `{ role: "tool", tool_call_id, content }`（必须在同轮普通 user text 之前）；**若 `fr.parts[]` 携带 `inlineData` 图片（实测坑 6），提取并紧跟注入一条 `role: "user"` 多模态 `image_url` 消息** | 映射为 `user.content[]` 中 `{ type: "tool_result", tool_use_id, content }`（`fr.parts[].inlineData` 直接转为 `tool_result.content[]` 内的 `image` 块） | 原样透传 |
| **工具定义** | `tools[].functionDeclarations[]` | 映射为 `tools[].function`，经 `Schema Sanitizer` 净化 | 映射为 `tools[].input_schema`，经 `Schema Sanitizer` 净化 | 仅执行安全字段清洗（保留合法扩展） |
| **采样与长度参数** | `generationConfig.{ maxOutputTokens, temperature, topP, stopSequences }` | `max_tokens`（或 o-series/GPT-5+ 按 Profile 映射 `max_completion_tokens`）、`temperature`、`top_p`、`stop` | `max_tokens`（**必填**，缺省按 Profile 自动补默认值）、`temperature`、`top_p`、`stop_sequences` | 对 `maxOutputTokens` 按模型上限安全钳位 |
| **思考档位 (`@effort` / `thinkingConfig`)** | 路径后缀 `@low`/`@medium`/`@high`/`@xhigh`/`@max` + `generationConfig.thinkingConfig.{ thinkingLevel, thinkingBudget }` | 剥离后缀还原上游模型名，按档位映射为 `reasoning_effort`（`"low" \| "medium" \| "high"`，高档位可配置映射策略） | 剥离后缀并映射为 `thinking: { type: "enabled", budget_tokens }`（自动保证 `max_tokens > budget_tokens`） | 剥离虚拟后缀并原样透传/补全 `thinkingConfig` |

### 2.2 出站流式与非流式回传矩阵（上游 -> Google GenAI SSE）

| 语义要素 | OpenAI SSE / JSON | Anthropic SSE / JSON | 统一输出：Google GenAI SSE Frame |
| :--- | :--- | :--- | :--- |
| **思考流** | `delta.reasoning_content` / `delta.reasoning` / `<think>...</think>` | `content_block_delta` (`thinking_delta`) + `signature_delta` | `{ candidates: [{ content: { role: "model", parts: [{ text, thought: true }] }, index: 0 }] }` |
| **正文文本** | `delta.content` / `message.content` | `content_block_delta` (`text_delta`) | `{ candidates: [{ content: { role: "model", parts: [{ text }] }, index: 0 }] }` |
| **工具调用流** | `delta.tool_calls[i]` 分片累积，在 `finish_reason` / `[DONE]` / EOF 时 flush | `content_block_start` (`tool_use`) + `input_json_delta` 累积，在 `content_block_stop` 时立即 flush | `{ candidates: [{ content: { role: "model", parts: [{ functionCall: { id, name, args } }] }, index: 0 }] }` |
| **结束原因** | `stop` -> `STOP`; `length` -> `MAX_TOKENS`; `content_filter` -> `SAFETY`; `tool_calls` -> `STOP` | `end_turn` -> `STOP`; `max_tokens` -> `MAX_TOKENS`; `tool_use` -> `STOP`; `stop_sequence` -> `STOP` | `candidates[0].finishReason` |
| **Token 统计** | `usage.{ prompt_tokens, completion_tokens, total_tokens }`（流式强制注入 `stream_options: { include_usage: true }`，脏 API 拒绝时自动降级重试） | `message_start.usage.input_tokens` + `message_delta.usage.output_tokens` 合并计算 | `usageMetadata: { promptTokenCount, candidatesTokenCount, totalTokenCount }` |

---

## 3. 「脏 API」8 大清洗与自愈流水线

第三方中转站与小厂兼容接口普遍存在「文档说兼容 OpenAI/Anthropic，实际边界报错不断」的问题。`agy-bridge` 将清洗逻辑抽象为可独立开关、可观测打标的中间件流水线：

```mermaid
flowchart LR
    REQ["入站 GenAI 请求"] --> S1["1. Schema 递归清洗"]
    S1 --> S2["2. 上下文与 Role 规范化"]
    S2 --> S3["3. Tool ID 确定性对齐"]
    S3 --> S4["4. 长度与参数钳位"]
    S4 --> UP["发送上游请求"]
    UP --> R1["5. 非标 SSE 帧容错解析"]
    R1 --> R2["6. think 标签流式剥离"]
    R2 --> R3["7. 残缺 tool_calls JSON 挽救"]
    R3 --> R4["8. 错误信封翻译与 Abort 回收"]
```

### 规则 1：JSON Schema 深度净化（超越 `nullable`、大写与 Protobuf `int64` 字符串坑）
- **原型基础继承**：移除 `nullable`（若 `nullable: true`，视目标协议策略转为移除或降级）、移除 `propertyOrdering`、将 `type` 枚举统一小写（`OBJECT` -> `object`, `STRING` -> `string`, `INTEGER` -> `integer`, `BOOLEAN` -> `boolean`, `ARRAY` -> `array`）。
- **Protobuf `int64` 字符串强转（`sv9-mac` 实机重磅坑，见 [07-SV9-FIELD-HANDOFF.md](07-SV9-FIELD-HANDOFF.md)）**：
  - Antigravity 内部通过 `protojson` 序列化工具 Schema，会把 `int64` 字段输出为字符串（真实报错：`Invalid schema for function 'update_steps': at '/properties/steps/maxItems': "12" is not of type "integer"`）。
  - 清洗器**强制递归检查** `maxItems`、`minItems`、`maxLength`、`minLength`、`maxProperties`、`minProperties`，凡匹配 `/^\d+$/` 的字符串一律转为 `Number(v)` 整数。
- **深度补丁**：
  - 删除 `$schema`、`$id`、`examples`、`default`（部分中转遇到未知校验关键字直接报 400）。
  - 若 `type === "object"` 但缺失 `properties`，自动补 `"properties": {}`（否则 Anthropic 与部分 OpenAI 代理拒绝）。
  - 清洗 `required[]` 中的悬空字段名（确保 `required` 内每个 key 确实存在于 `properties`）。
  - 若 `type === "array"` 但缺失 `items`，自动补 `{ type: "string" }` 兜底；同时剔除 `additionalProperties: false` 与非标 `anyOf` 冲突组合。

### 规则 2：对话历史 Role 合法性修复（防止 400 Invalid Role Sequence）
- **合并连续同角色消息**：Anthropic 与部分严格网关禁止相邻两条 `user` 或相邻两条 `assistant`（尤其在剥离 `thought` 块后容易产生空 `assistant` 消息）。清洗器自动合并相邻同角色消息，并清除空 `content` 且无 `tool_calls` 的幽灵消息。
- **确保首轮为 `user`**：若裁剪后第一条为 `assistant`/`tool`，自动前置合成轻量占位消息或清理孤立头部工具响应。

### 规则 3：`tool_call_id` 确定性追踪与乱序保护
- Gemini 部分响应不带 `functionCall.id`，或部分中转会把 `call_xxx` 改写为超长字符串（OpenAI 限制 <= 40 字符）。
- 清洗器维护**单次请求的确定性映射器**：按 `functionCall` 出现顺序生成短 ID（如 `call_001_<hash8>`，严格 <= 36 字符），当遇到 `functionResponse` 时优先按 `fr.id` 匹配，其次按同名 FIFO 队列匹配；对于完全孤儿的 `functionResponse`（上游已截断历史），降级包装为普通文本 `[Tool Result: name] ...`，避免整条对话死在 400！

### 规则 4：`maxOutputTokens` 与超参安全钳位
- Antigravity 经常下发 `maxOutputTokens: 65536`（如 `gemini-3.8-flash` 配置）。而 DeepSeek 部分端点上限 `8192`、老版中转上限 `4096` 或 `16384`，直接透传必报 400。
- 每个上游模型 Profile 允许配置 `maxOutputTokensCap` 与 `omitUnsupportedParams`（如剔除 `top_p` / `stop` 对特定推理模型的冲突参数），清洗器在出站前自动 `Math.min(requested, cap)` 并打标通知 Live Inspector。

### 规则 5：`stream_options` 自适应降级
- 默认在 OpenAI 流式请求中附带 `stream_options: { include_usage: true }` 获取 Token 计数；若检测到上游返回 `400` 且报错文本包含 `stream_options` / `include_usage` / `Extra inputs are not permitted`，自动标记该上游 Profile 为「不支持 `stream_options`」并立即重试一次（用户零感知）。

### 规则 6：非标 SSE 帧解析器（防粘包、防换行差异、防 JSON 错误伪装成 200）
- 兼容 `\r\n`、`data:` 后无空格、`data:` 同一 chunk 粘连多条 JSON、以及某些网关返回 HTTP 200 但 Body 却是单行 `{"error": ...}` 的奇葩现象（立即解析为 Error 终止流而非静默吞掉）。

### 规则 7：内联 `<think>...</think>` 流式状态机拆包
- 许多廉价中转与开源模型（如 DeepSeek R1/QwQ 兼容代理）不返回 `reasoning_content` 字段，而是直接把 `<think>...</think>` 吐进 `delta.content` 正文里！
- 网关内建一个跨 chunk 的**流式标签状态机**（处理 `<thi` 与 `nk>` 被截断在两个 TCP 包里的边界情况），开启开关后自动将其实时拆分为 `{ text, thought: true }` 发给 Antigravity，保持对话界面清爽！

### 规则 8：流式残缺 `tool_calls` 拼装与客户端断流保护
- 兼容 `delta.tool_calls` 缺失 `index`（按出现顺序推算索引）、`id` 只在首帧出现或重复出现、甚至模型在参数末尾多吐一个 `}` 或 Markdown 围栏的容错修复（仅在严格 `JSON.parse` 失败时启动轻量补全修复，成功则正常还原，失败则保留原始文本并记录告警，绝不静默丢工具参数！）。
- **Client Abort 联动**：监听 Antigravity 侧请求连接 `close`/`aborted`，立即触发上游 `AbortController.abort()`，彻底避免用户点「停止生成」后网关还在后台空烧上游 Token。
