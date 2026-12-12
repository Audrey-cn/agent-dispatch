# 01 · 产品定位与需求规格说明书（PRD）

## 1. 背景与已验证技术基线

Antigravity Desktop（实测版本 `2.38.0`）与 Antigravity CLI（`~/.gemini/bin/agy`，实测版本 `1.5.13`）在 Computer Use / Browser 操控、Swarm 多 Agent 编排、长线任务与 Artifacts 体系上具有显著优势。然而在接入自定义模型与第三方 API 时，存在已被前序实测充分证实的协议与客户端约束：

| 序号 | 已验证技术事实 | 来源/证据 | 产品化含义 |
| :--- | :--- | :--- | :--- |
| **F1** | Antigravity 读取 `~/.gemini/config/config.json` 中的 `gateway`（`url`, `apiKey`, `wireProtocol`, `customHeaders`, `enabled`）与 `models.list`（`modelId`, `displayName`, `maxTokens`, `maxOutputTokens`, `supportsImages`） | `sv9-mac` 实机 `config.json` | 只需要管理有限的「标准模型槽位 + 网关入口」，无需侵入 Antigravity 客户端二进制 |
| **F2** | 当 `wireProtocol: "openai"` 时，Antigravity Desktop 会强制剥离 `supportsImages`，导致第三方视觉模型无法传图或截图看图 | 社区痛点 `farion1231/cc-switch#10219` | 不能让 Antigravity 直接以 OpenAI 协议连接第三方视觉模型 |
| **F3** | 当 `wireProtocol: "genai"` 且 `supportsImages: true` 时，Antigravity Desktop **完整放行**自定义 `url`、多模态图片（`inlineData`）、流式思考链（`thought: true`）与工具调用 | `sv9-mac` 实机验证通过 | 网关对外**必须**只暴露标准 Google GenAI 协议 |
| **F4** | Google 原生接口（`generativelanguage.googleapis.com`）要求请求头携带 `x-goog-api-key`，且 `gateway.apiKey` 必须置空，否则 Antigravity 自动发送 `Authorization: Bearer` 触发 401 | 社区 Issue `farion1231/cc-switch#10365` | 网关出站直连 Google 原生时，需主动剥离 Bearer 头并改注 `x-goog-api-key` |
| **F5** | `sv9-mac` 上 342 行零依赖原型 `~/genai-openai-bridge.mjs`（监听 `127.0.0.1:18765`）已实测跑通 **MiMo (`mimo-v2.6-pro`)** 与 **DeepSeek (`deepseek-flash`)** 的流式看图 + 思考 + 工具调用 | `sv9-mac` 实测 HTTP 200 | 证明协议翻译与流式拼接路径完全可行，可平滑演进为生产级本地网关 |

---

## 2. 产品定位与差异化边界

### 2.1 一句话定位
**专为 Antigravity Desktop / CLI 打造的本地多协议 GenAI 桥接网关与免重启热切换控制面板。**

### 2.2 与 CC Switch 的明确边界（互补而非替代）

| 维度 | CC Switch | AgyBridge (`agy-bridge`) |
| :--- | :--- | :--- |
| **覆盖范围** | 全家桶客户端配置管理（Claude Code / Codex / Gemini / Antigravity / Hermes 等近 20 款工具） | **垂直深耕 Antigravity (`agy`) 单一客户端生态** |
| **核心形态** | 配置切换器 + SQLite 供应商库 + 基础代理 | **全双工流式协议转译网关 + 脏 API 清洗器 + 槽位路由器 + 实时抓包台** |
| **切换是否需重启** | 修改 `config.json` 中上游 URL/模型后，Antigravity 往往需重载配置或重启生效 | **`config.json` 永久固定指向本地网关**，面板内切模型/上游/Failover **零重启即时生效** |
| **第三方看图与脏 API** | 原生透传 `wireProtocol: "openai"` 受限于 Antigravity 自身剥离逻辑 | **对外统一伪装/输出 GenAI 协议**，全系模型解锁视觉 + 8 重脏 API 清洗 |
| **共存关系** | 负责全局多工具（Claude/Codex 等）配置管理 | 检测并尊重 CC Switch 的写入；支持导入 CC Switch 中的 Antigravity 节点或一键夺回网关接管 |

---

## 3. 目标用户与核心应用场景

### 3.1 目标用户画像
1. **重度 Antigravity 开发者 / 自动化玩家**：希望用 Antigravity 的 Swarm 与 Browser 能力驱动 DeepSeek、MiMo、MiniMax、Qwen、Claude 等高性价比/特定强项模型。
2. **多源中转 / 混合 Key 用户**：同时持有 Google AI Studio 官方 Key、DeepSeek/火山 Token 包、Claude 中转站或自建 OneAPI/NewAPI，需要在一个统一界面按能力槽位（快模型 / 视觉模型 / 强推理 / 代码主力）路由并兜底。
3. **协议排障敏感型工程师**：需要一眼看清为什么某个中转报 400（Schema 字段不合法 / `tool_call_id` 乱序 / `max_tokens` 越界）以及网关做了什么清洗修复。

### 3.2 六大核心场景（User Stories）

1. **Scenario 1 — 第三方视觉模型驱动 Antigravity Browser / Computer Use**
   - 用户在 Antigravity 选择 `gemini-3.8-flash`（或已映射的视觉槽位）执行网页/截图识别任务。
   - 网关将其路由至 `mimo-v2.6-pro`（OpenAI 多模态格式）或 `MiniMax-M4` / `Claude Sonnet`（Anthropic 图片格式），并将流式思考过程与工具调用无损回传 Antigravity。
2. **Scenario 2 — Swarm 多 Agent 并发异构调度**
   - 主 Agent 与多个子 Agent（Coordinator + Workers）同时通过同一本地网关端口发起并发长 SSE 请求，不同槽位分别落盘到不同供应商（例如快思考走 DeepSeek Flash，复杂 UI/编码走 Claude/MiniMax，总控走高阶推理模型），互不阻塞且流控可控。
3. **Scenario 3 — 热切换上游而不中断当前 Antigravity 会话**
   - 某供应商突然限流或额度耗尽，用户无需关闭正在运行长任务的 Antigravity Desktop，只需点击菜单栏托盘切到备选上游，下一轮 API 调用即刻切流。
4. **Scenario 4 — Google 官方 Key 零 401 直通**
   - 用户填入 Google AI Studio Key，网关自动识别目标为 `Google Native`，清洗多余认证头并注入 `x-goog-api-key`，彻底消除 `Authorization: Bearer` 导致的 401 报错。
5. **Scenario 5 — 脏 API / 非标中转自愈与观测**
   - 面对会把 `<think>` 塞进正文、漏传 `tool_call.index`、拒绝 `nullable`、或 `maxOutputTokens: 65536` 直接拒单的中转站，网关自动清洗并在 **Live Inspector** 中标出已生效的修复标签。
6. **Scenario 6 — 一键安全接管与无损还原官方登录**
   - 首次点击「接管 Antigravity」前自动备份 `~/.gemini/config/config.json`（含 SHA-256 指纹）；当用户需要使用官方账号配额时，点击「一键还原」，毫秒级切回原始配置。

---

## 4. 功能范围与非目标（Scope & Non-Goals）

### 4.1 MVP 必须包含（In Scope）
- 本地高性能 HTTP/SSE 网关服务（默认 `127.0.0.1:18765`，端口可配）。
- 3 大出站协议适配器（OpenAI Chat Completions、Anthropic Messages、Google GenAI Native）+ 脏 API 清洗流水线。
- 虚拟模型槽位（Slot）路由表与运行时热更新（无需重启 Antigravity）。
- `~/.gemini/config/config.json` 安全接管、原子备份、Diff 预览与一键回滚（含 CLI 急救命令）。
- 轻量桌面控制面板（菜单栏托盘快速切换 + 4 页签 Control Deck + 实时清洗观测台 + 一键多模态/工具探测按钮）。

### 4.2 明确非目标（Out of Scope for v1）
- 不管理 Claude Code、Codex CLI、Cursor 等其他客户端配置（保持垂直聚焦，不重复造 CC Switch）。
- 不做公网暴露或云端多租户代理平台（严格绑定 `127.0.0.1` 回环地址，守护本地密钥安全）。
- 不做计费系统或 Token 充值交易，仅提供本地请求统计与估算 Token 计数器。
- 不修改 Antigravity 客户端二进制或注入 JS Hook（完全依赖官方公开支持的 `~/.gemini/config/config.json` `gateway` + `models.list` 机制）。

---

## 5. 商业化路径与长期演进（Oria 模式）

参考 Oria 的「零功能阻碍、核心免费、后期提供高阶增强」商业化理念：

1. **Free Core（全免费、零功能性阻碍）**：
   - 协议桥接、多模态视觉解锁、三协议双向转译、8 重脏 API 清洗、动态模型槽位热切换、`config.json` 安全接管/备份/还原、基础 Live Inspector 全部免费，绝不人为限制槽位数或限速。
2. **Paid Enhancements（后期高阶增强付费 — 本地能力拓扑 Local Capability Topology）**：
   - 针对 Antigravity 中各模型与服务商的能力不均衡，在网关层通过**本地拓扑编排**透明补全并放大能力：
     - **视觉旁路拓扑（Vision Sidecar Topology）**：自动将多模态图片先路由给轻量视觉模型抽取结构化信息，再无缝注入纯文本强推理模型（让纯文本模型也能在 Antigravity 中完成看图与 Browser 闭环）。
     - **混合角色拓扑（Hybrid Routing Topology）**：按请求特征（是否含图、上下文长度、工具密集度、首轮规划 vs 工具回填）在本地拓扑图上动态分流组合不同模型与供应商。
     - **高阶弹性与成本拓扑**：多 Key/多服务商健康度感知调度、智能降级熔断、多机端到端加密配置同步与团队预设模板。
   - **架构预留原则**：Phase 1 Core 设计即把「路由解析」抽象为可扩展的 `TopologyPipeline`（MVP 默认走 `DirectSlotNode`，后期无痛插入多节点拓扑引擎）。
