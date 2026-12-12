# 06 · 分阶段 MVP 里程碑与 `sv9-mac` 实机联调测试计划

## 1. 分阶段演进里程碑（从核心跑通到高审美桌面交付）

### Phase 0：已验证原型基线（已完成）
- `sv9-mac`（x86_64 / macOS 15.6 / Antigravity `2.38.0` / Node `v26.14.0`）上的 `~/genai-openai-bridge.mjs`（342 行）已验证：
  - `wireProtocol: "genai"` + `supportsImages: true` 可完整解锁多模态图片上传与工具调用。
  - MiMo (`mimo-v2.6-pro`) 与 DeepSeek (`deepseek-flash`) 流式输出、思考链与 Tool Call 均已 HTTP 200 跑通。

---

### Phase 1：Gateway Core + CLI + 全覆盖协议单测（MVP 基石）
**交付目标**：构建不依赖桌面 GUI 即可独立运行、测试和部署到 `sv9-mac` 的核心网关引擎与 CLI 工具。

- **核心任务**：
  1. 初始化 Monorepo（`packages/core`、`packages/cli`、`fixtures/`），配置 TypeScript + Vitest。
  2. 将原型逻辑重构为模块化协议内核：
     - **Inbound**：GenAI `v1beta` (`streamGenerateContent` / `generateContent` / `countTokens` / `models`)。
     - **Outbound**：OpenAI Chat Completions、Anthropic Messages、Google Native（自动剥离 Bearer 并注 `x-goog-api-key`）。
     - **Sanitizer**：落地 8 大脏 API 清洗规则 + 规则命中打标审计（`SanitizerAuditEvent`）。
     - **Router & Vault**：本地 `routes.json` 热更新监听 + 内存槽位路由 + 客户端 `AbortController` 断流联动。
     - **Config Manager**：`~/.gemini/config/config.json` 安全接管、SHA-256 校验、原子备份与 `agy-bridge restore` CLI 急救命令。
     - **Admin API**：本地管理 REST + SSE 抓包推送端点（供 Phase 2 前端无耦合接入）。
  3. 构建基于脱敏 `fixtures/` 的全量单元测试与流式 SSE 契约回放测试。
- **阶段退出门槛**：
  - 单元测试 100% 通过；在 `sv9-mac` 上用 `agy-bridge` Core 替代旧脚本，驱动真实 Antigravity Desktop 完成看图 + 工具调用 + 热切换不重启验证。

---

### Phase 2：高审美桌面控制台与菜单栏托盘（Desktop App）
**交付目标**：落地完整的 **Control Deck + 托盘极速浮层**，做到「日常开箱可用、排障一目了然」。

- **核心任务**：
  1. `packages/ui`（React 19 + Vite + Tailwind）：
     - 精密信号台视觉系统（Light / Dark 双主题 CSS Token、`tabular-nums`、微动效）。
     - 实现 4 大视图：`Routing Matrix`、`Upstreams & Vault`、`Live Inspector`（含图片缩略图与清洗标签高亮）、`Takeover & Doctor`（含 JSON Diff 预览）。
     - 内置「多模态 + Tool Call 一键探针（1x1 PNG Test Probe）」。
  2. `apps/desktop`（按用户拍板的壳方案，默认轻量 Electron Tray + 独立 Core 子进程托管）：
     - 360px 菜单栏托盘 Popover 一键热切换。
     - 退出保护弹窗（若仍处于接管态退出，提示一键还原防止 Antigravity 断网）。
     - 密钥安全存储（macOS `safeStorage` / Keychain 封装，不落明文）。
- **阶段退出门槛**：
  - 托盘切模型到 Antigravity 下一轮请求生效延迟 `< 100ms`；关闭主窗口后网关持续稳定服务 Swarm 并发请求；通过前端视觉与交互审查。

---

### Phase 3：高可靠 Failover、CC Switch 协同与双架构打包分发
**交付目标**：达到面向开源发布与日常主力长期挂载的生产级稳定性。

- **核心任务**：
  1. **Failover 熔断与健康度评分**：429 / 5xx / 首字节超时（TTFB Timeout）自动在首个有效 Chunk 发送前切换备选上游。
  2. **CC Switch 协同与漂移检测**：实时 Watch `config.json` 与只读检查 `~/.cc-switch/live-state.json`，发生外部切换时温和告警并支持一键导入上游预设。
  3. **开机自启（LaunchAgent 可选）与双架构构建**：输出 macOS `arm64`（主力机）与 `x86_64`（`sv9-mac`）双端构建包（不含重原生 C++ 编译依赖），提供脱敏自检日志导出（Doctor Bundle）。

---

## 2. 建议的工程协同分工规划（进入开发阶段后）

> 遵循多引擎工池分工原则（待用户拍板技术栈后正式启动）：
- **总控与架构验收（Chief Engineer / Antigravity）**：Monorepo 骨架、`Admin API / 类型契约`、`git diff` 审查、安全边界与密钥防泄审计、`sv9-mac` 实机联调与截图验收。
- **后端协议内核与测试（Pool 2 / Pool 6：`Claude Code → Volcano DeepSeek` + `Codex → gpt-6.2-sol`）**：三协议转译适配器、8 大脏 API 清洗流水线、流式 SSE 状态机与全量 `vitest` 契约测试；核心并发与安全边界由 `gpt-6.2-astra` 审查。
- **高审美桌面前端（Pool 4：`Claude Code → MiniMax M4`）**：托盘 Popover + 4 页签 Control Deck UI、Light/Dark Token 精密打磨与 `Live Inspector` 交互组件。
- **文档与本地化文案（Pool 1：`Claude Code → MiMo`）**：用户使用指南、常见中转配置 FAQ 与中英文 i18n 文案。

---

## 3. `sv9-mac` 实机联调测试矩阵（10 项可量化验收用例）

为彻底保护主力机现有环境，所有真实 Antigravity Desktop 联调均优先在 **`sv9-mac` 测试机**（或隔离端口沙盒）上执行，验收用例清单如下：

| 编号 | 测试场景 | 操作步骤与输入 | 预期可验证结果（Pass 标准） |
| :--- | :--- | :--- | :--- |
| **TC-01** | **Config 安全接管与零字段丢失** | 在 `sv9-mac` 执行 `agy-mirage takeover` | 生成备份快照；`config.json` 权限保持 `0600`；原有 `plugins`、`sidecars`、`userSettings` 字节级保留；强制满足 `maxTokens >= 2 * maxOutputTokens`；`gateway.url` 指向 `127.0.0.1:18765` 且 `wireProtocol === "genai"` |
| **TC-02** | **OpenAI 协议看图 + 思考 + 工具链（含 `read_file` / 截图工具返图）** | 在 Antigravity Desktop 直接拖图并触发 `read_file` / Computer Use 返回含 `functionResponse.parts[].inlineData` 的截图，槽位路由到 **MiMo (`mimo-v2.6-pro`)** | `Live Inspector` 显示直接图片与工具嵌套图片均正确转译为 `image_url`（紧跟 `role: "tool"` 后注入）；模型精准识别 `read_file` 截图内容并继续工具调用（HTTP 200） |
| **TC-03** | **DeepSeek 多轮并发 Tool Call（含 `reasoning_content` 回传）** | 槽位路由到 **DeepSeek (`deepseek-flash`)**，开启思考模式触发连续 3 轮多工具并行调用 | `tool_call_id` 确定性对齐无 400 mismatch；第二轮起 `part.thought === true` 正确聚合为 `assistant.reasoning_content` 原样回传，不触发 `reasoning_content must be passed back` 400 报错 |
| **TC-04** | **Anthropic 协议双向转译与看图** | 将槽位热切换到 **MiniMax M4 / Claude (Anthropic `/v1/messages`)** 并上传图片 | 出站头含 `x-api-key` + `anthropic-version`，图片转为 `base64 source`，`tool_use`/`tool_result` 与 `thinking_delta` 流式回传正常 |
| **TC-05** | **Google 原生 Key 零 401 透传** | 槽位路由到 `Google Native`（配置 AI Studio Key） | 出站日志确认 `Authorization: Bearer` 已被完全剥离，仅携带 `x-goog-api-key`，连续对话与生图/看图 HTTP 200（复现并解决 `#10365`） |
| **TC-06** | **免重启热切换（关键体验测试）** | 保持 `sv9-mac` Antigravity Desktop 窗口打开不重启，在面板/CLI 将 `gemini-3.8-flash` 从 DeepSeek 热切到 MiMo | 不改 `config.json`、不重启 Antigravity，紧接着在同一会话发起第 2 条消息，立即由 MiMo 响应 |
| **TC-07** | **脏 API 清洗自愈测试（含 `int64` 字符串坑）** | 指向本地 Mock 脏服务端（校验拒绝 `nullable`/大写 `OBJECT`/字符串型 `"maxItems": "12"`/`max_tokens > 8192`/`stream_options`，并返回 `<think>` 混排正文 + 漏 `index` 的残缺 `tool_calls`） | 网关将 `"maxItems": "12"` 等 `int64` 字段强转为数字、清理 Schema 并自动降级 `stream_options` 重试成功；`Live Inspector` 清晰高亮命中清洗规则，Antigravity 正常收到分离后的思考与工具调用 |
| **TC-08** | **429/5xx 无感 Failover 降级** | 配置 `主上游 (Mock 429) -> 备上游 (DeepSeek 正常)` | 在首字输出前自动熔断切换备上游，Antigravity 客户端完全无感知成功拿到 HTTP 200 流 |
| **TC-09** | **Swarm 并发 + 客户端强行 Abort** | Antigravity Swarm 同时启动 4 个 Worker 并发请求，并在第 2 秒手动点击停止生成 | 4 条流互不串台；客户端断开后网关 100ms 内触发上游 `AbortController`，无句柄泄漏与僵尸流 |
| **TC-10** | **外部漂移检测与一键无损回滚** | 手工修改 `config.json` 模拟 CC Switch 切换后恢复，再执行 `agy-mirage restore` | 面板即时检测到 SHA-256 漂移告警；执行还原后 `config.json` 与接管前 `baseline-original.json` SHA-256 完全一致 |
| **TC-11** | **思考档位 `@effort` 虚拟展开与映射** | 在 `models.list[]` 展开 `<slot>@low` / `<slot>@high` / `<slot>@max`（含 `supportsThinking: true` / `thinkingLevel`）并分别切到 OpenAI / Anthropic / Google 上游 | 网关正确剥离 `@effort` 后缀还原上游模型名，并分别映射为 OpenAI `reasoning_effort`、Anthropic `thinking.budget_tokens`、Google Native `thinkingConfig` |
