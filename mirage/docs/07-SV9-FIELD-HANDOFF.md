# 07 — SV9 实机联调与协议踩坑交接备忘录

> 来源：前序 `sv9-mac` 实机验证会话交接（2026-12-08）
> 参考原型：`sv9-mac:~/genai-openai-bridge.mjs`（监听 `http://127.0.0.1:18765`，零依赖 Node.js 单文件）

## 1. 实机端到端验证结论（均已 100% 实测通过）

1. **Antigravity Desktop 多模态放行条件**：
   - 必须走 `gateway.wireProtocol = "genai"` + `models.list[].supportsImages = true`。
   - 当 `wireProtocol = "openai"` 时，客户端会剥离/禁用图片上传与 `read_file` 看图能力（见 `farion1231/cc-switch#10219`）。
   - 已在 `sv9-mac` 通过本地 `127.0.0.1:18765` 无状态桥接服务实测：
     - **DeepSeek (`deepseek-flash`)**：在 Antigravity Desktop 界面直接拖图发送并成功看图回复。
     - **MiMo (`mimo-v2.6-pro`)**：流式 `:streamGenerateContent?alt=sse` 带 `inlineData` PNG + `tools` + 思考链 (`thought: true`) HTTP 200 精准识图。
2. **热切换免重启实证**：
   - 在 `sv9-mac` 上修改桥接逻辑并重启 `genai-openai-bridge.mjs` 后，**无需重启 Antigravity Desktop**，同一窗口下一轮发消息直接生效。
   - 证明「Antigravity `config.json` 固定指向本地网关端口 + 面板热切上游/降级路由」的免重启方案完全可行。

## 2. 必须在清洗层（Sanitizer）内置的真实协议坑

### 坑 1：Google 原生端点 `Authorization: Bearer` 触发 401
- **现象**：Antigravity 在 `gateway` 模式下，只要 `gateway.apiKey` 非空，就会在请求头发送 `Authorization: Bearer <key>`；Google 原生 `https://generativelanguage.googleapis.com/v1beta/models/...` 收到 `Bearer` 会按 OAuth 2 Access Token 校验并直接报 `401 UNAUTHENTICATED`。
- **解法**：
  - 直连 Google 原生端点时，必须将 `gateway.apiKey` 置空 `""`，并将 Key 放入 `gateway.customHeaders["x-goog-api-key"]`（已向上游提交 `farion1231/cc-switch#10365`）。
  - 经过我们的本地桥接服务时，桥接层主动剥离/忽略入站 `Authorization: Bearer`，按上游协议类型自动注入正确鉴权头（Google → `x-goog-api-key`，OpenAI → `Authorization: Bearer`，Anthropic → `x-api-key` + `anthropic-version`）。

### 坑 2：CC Switch 前端强校验限制（强化独立外挂桥接的刚需）
- CC Switch 前端在切换 `agy` 供应商时强制要求 `GEMINI_API_KEY` 非空，否则拒绝切换。
- 独立桥接服务允许 `gateway.apiKey` 填任意占位符（或本地 token），桥接端兼容并忽略它，彻底摆脱第三方配置器的表单限制。

### 坑 3：Gemini Protobuf `int64` 序列化为字符串导致 OpenAI / DeepSeek 400（**重磅实测坑**）
- **真实报错**：
  ```text
  HTTP 400 invalid_request_error:
  Invalid schema for function 'update_steps': at '/properties/steps/maxItems': "12" is not of type "integer"
  ```
- **根因**：Antigravity 内部使用 Protobuf 定义工具 Schema，`protojson` 序列化 `int64` 字段时会输出字符串（如 `"maxItems": "12"`），而 OpenAI / DeepSeek 严格校验 JSON Schema 要求其为 `integer`（数字 `12`）。
- **必须内置的 Schema 清洗规则**：
  1. 递归将 `maxItems`、`minItems`、`maxLength`、`minLength`、`maxProperties`、`minProperties` 中匹配 `/^\d+$/` 的字符串强转为 `Number(v)`；
  2. 递归将 Gemini 大写 `type`（`OBJECT` / `STRING` / `ARRAY` / `INTEGER` / `NUMBER` / `BOOLEAN`）转为小写；
  3. 剔除 OpenAI 不认的 Gemini 专有键（如 `nullable`、`propertyOrdering`）。

### 坑 4：Context Window 硬校验
- Antigravity `language_server` 强制校验：`maxTokens >= 2 * maxOutputTokens`，否则每轮对话直接失败。面板生成 `models.list[]` 时必须内置防呆校验与自动修正提示。

### 坑 5：思考模型多轮 Tool Calling 必须原样回传 `reasoning_content`（**重磅实测坑**）
- **真实报错（DeepSeek 工具调用第二轮）**：
  ```text
  HTTP 400 invalid_request_error:
  The `reasoning_content` in the thinking mode must be passed back to the API.
  ```
- **根因**：在 Thinking 模式下调用工具，第二轮把 `functionResponse` 回传给模型时，Antigravity 会把上一轮 `model` 的思考部分以 `{ text: "...", thought: true }` 传回。如果桥接层把 `thought: true` 直接丢弃，DeepSeek（以及 Kimi / MiniMax 等同类思考模型）会直接拒收报 400。
- **解法**：`geminiToOpenAI` 转换 `role: "model"` 消息时，必须把所有 `p.thought === true` 的文本聚合到 `msg.reasoning_content` 中原样传回上游（当该消息包含 `tool_calls` 且无思考文本时，至少补 `reasoning_content: ""` 或按上游厂商白名单策略控制）。

### 坑 6：多模态工具返回（`functionResponse.parts[].inlineData`）转 OpenAI `image_url`（**重磅实测坑**）
- **现象**：用户直接拖图进输入框能看图，但 Agent 调用 `read_file` 读取本地截图或 Computer Use 返回截图时，模型回复“看不到截图画面”。
- **根因**：Gemini 2.5+/3+ 允许工具结果 `functionResponse` 内部携带 `parts[].inlineData`（嵌套多模态二进制图片），而 OpenAI 的 `role: "tool"` 消息仅接受纯文本 `content`，不支持直接放 `image_url`。
- **解法**：桥接层在解析 `functionResponse` 时，必须检查 `fr.parts[]` 中的 `inlineData`，将其提取并注入为紧跟在 `role: "tool"` 之后的一条 `role: "user"` 多模态消息（`[{type: "text", text: "[Attached image from tool ...]"}, {type: "image_url", ...}]`），从而让第三方 OpenAI 视觉模型也能完整“看见” `read_file` 和 Computer Use 截的图！（Anthropic 侧则可直接嵌入 `tool_result.content[]` 的 `image` 块。）

## 3. 第三方模型思考档位（Low / Medium / High / Max）修复方案

已从 `sv9-mac` 的 `/Applications/Antigravity.app/Contents/Resources/bin/language_server` 核实 `models.list[]` 原生识别的全部 JSON 字段：
- `modelId`
- `displayName`
- `maxTokens`
- `maxOutputTokens`
- `supportsImages`
- `supportsThinking`
- `thinkingBudget`
- `thinkingLevel`

（注：`effortVariants` 不是 Antigravity 原生字段，而是 CC Switch 前端的展开语法糖。）

**推荐实现方案（虚拟档位展开 + 桥接层自动映射）**：
1. 面板为支持思考档位的第三方模型提供档位勾选（如 `low` / `medium` / `high` / `xhigh` / `max`），写入 `~/.gemini/config/config.json` 的 `models.list[]` 时自动展开为带后缀的虚拟模型条目，例如：
   - `deepseek-flash@low`（`displayName: "deepseek-flash (Low)"`, `supportsThinking: true`, `thinkingLevel: "low"`）
   - `deepseek-flash@high`（`displayName: "deepseek-flash (High)"`, `supportsThinking: true`, `thinkingLevel: "high"`）
   - `deepseek-flash@max`（`displayName: "deepseek-flash (Max)"`, `supportsThinking: true`, `thinkingLevel: "xhigh"`）
2. 桥接层收到请求后：
   - 解析并剥离 `modelId` 中的 `@<effort>` 后缀，还原真实上游模型名；
   - 结合后缀与请求体中的 `generationConfig.thinkingConfig.{thinkingLevel, thinkingBudget}`，自动映射为上游参数：
     - **OpenAI 上游**：`reasoning_effort`（`"low" | "medium" | "high"`）
     - **Anthropic 上游**：`thinking: { type: "enabled", budget_tokens: <mapped> }`
     - **Google GenAI 上游**：原样透传 `thinkingConfig`。
