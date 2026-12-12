# 04 · 模型槽位热切换机制与 `config.json` 安全接管/回滚方案

## 1. 免重启热切换的核心原理

### 1.1 Antigravity 配置读取特征（实测锚定）
根据 `sv9-mac` 实机 `~/.gemini/config/config.json` 与社区验证事实：
- Antigravity 启动并加载工作区后，会缓存 `~/.gemini/config/config.json` 中的 `gateway` 地址与 `models.list` 下拉列表。如果直接修改其中的上游 URL 或切换供应商，Antigravity 往往需要重启或重新初始化才会重读外部供应商地址。
- **热切换破解思路（静态入口 + 动态路由）**：
  - `~/.gemini/config/config.json` 只在**初次接管**时写入一次固定本地入口（`http://127.0.0.1:18765`）与一组稳定的**虚拟模型槽位（Model Slots）**。
  - 以后无论用户在 AgyBridge 面板把某槽位切到哪个上游供应商、哪个模型 ID、甚至开启哪条 Failover 备援链，**完全不需要修改 `~/.gemini/config/config.json`，更不需要重启 Antigravity Desktop**！

```mermaid
sequenceDiagram
    participant User as 用户 (不重启 Antigravity)
    participant Panel as AgyBridge 控制面板
    participant Core as AgyBridge 网关内存路由表
    participant AGY as Antigravity Desktop (已打开)

    Note over AGY,Core: config.json 静态固定指向 http://127.0.0.1:18765
    AGY->>Core: Turn 1: POST /v1beta/models/gemini-3.8-flash:streamGenerateContent
    Core->>Core: 查槽位表 -> Volcano DeepSeek Flash
    Core-->>AGY: 流式返回 (GenAI SSE)

    User->>Panel: 一键热切换 gemini-3.8-flash -> MiMo v2.6 Pro
    Panel->>Core: PUT /admin/routes (毫秒级原子更新内存表 + routes.json)
    Core-->>Panel: 200 OK (无需改 config.json)

    AGY->>Core: Turn 2: POST /v1beta/models/gemini-3.8-flash:streamGenerateContent
    Core->>Core: 查槽位表 -> MiMo v2.6 Pro (即时生效!)
    Core-->>AGY: 流式返回 (支持看图 + thought + tools)
```

---

## 2. 虚拟模型槽位（Model Slots）设计

### 2.1 槽位设计原则（动态化 + 思考档位展开 + `language_server` 硬校验）
不在架构阶段硬编码固定模型槽位清单，而是将槽位抽象为完全动态的 `Slot[]` 配置结构。根据 `sv9-mac` 对 `Antigravity.app` 内置 `language_server` 的核实（见 [07-SV9-FIELD-HANDOFF.md](07-SV9-FIELD-HANDOFF.md)），`models.list[]` 原生识别的全部 8 个字段为：
`modelId`、`displayName`、`maxTokens`、`maxOutputTokens`、`supportsImages`、`supportsThinking`、`thinkingBudget`、`thinkingLevel`。

写入 `models.list[]` 时必须遵守两条硬规则：
1. **Context Window 硬约束**：`language_server` 强制要求 **`maxTokens >= 2 * maxOutputTokens`**，否则每轮对话必败。接管管理器与面板表单内置防呆校验与自动修正（`Math.max(maxTokens, maxOutputTokens * 2)`）。
2. **第三方模型思考档位虚拟展开（`@effort`）**：
   - 支持按需为任意槽位勾选思考档位（`low` / `medium` / `high` / `xhigh` / `max`），展开写入 `models.list[]` 为 `<slotId>@<effort>`（携带 `supportsThinking: true` 与对应 `thinkingLevel` / `thinkingBudget`）。
   - 网关入站自动解析并剥离 `@<effort>` 后缀还原真实槽位与上游模型，并结合 `generationConfig.thinkingConfig` 自动映射为 OpenAI `reasoning_effort`、Anthropic `thinking.budget_tokens` 或 Google Native `thinkingConfig`。
3. **保底兼容与渐进验证**：`sv9-mac` 当前已实测识别的 `gemini-*` / `gemma-*` 槽位命名可作为初始样例，具体默认槽位组合在开发与 `sv9-mac` 实测过程中逐步定型。

### 2.2 `config.json` 接管态写入模板（脱敏示意）

接管时**只精确更新 `gateway` 节点与 `models` 节点**，绝对保留用户原有 `plugins`（如 `swarm`、`tavily`）、`sidecars`、`userSettings`（如 `globalPermissionGrants`、`autoExecutionPolicy`）等所有无关字段：

```json
{
  "gateway": {
    "apiKey": "",
    "customHeaders": {
      "x-agy-bridge-token": "<LOCAL_SESSION_NONCE>"
    },
    "enabled": true,
    "url": "http://127.0.0.1:18765",
    "wireProtocol": "genai"
  },
  "models": {
    "defaultModelId": "gemini-3.8-flash",
    "list": [
      {
        "modelId": "gemini-3.8-flash",
        "displayName": "gemini-3.8-flash",
        "maxTokens": 1048576,
        "maxOutputTokens": 65536,
        "supportsImages": true
      }
    ]
  }
}
```
> **细节设计**：`gateway.apiKey` 置空或填入本地占位符均可（同时在 `customHeaders` 注入本地随机防误连 Token `x-agy-bridge-token`）；网关层主动忽略入站 `Authorization: Bearer`，按目标上游协议重新签发合法鉴权头，既彻底规避 Google 原生 401（`#10365`），也兼容第三方配置工具对 `apiKey` 非空的表单强校验。

---

## 3. `~/.gemini/config/config.json` 安全接管、备份与回滚状态机

### 3.1 不可逾越的安全红线
1. **原子写入**：任何时候不得原地截断覆盖 `config.json`！必须先写入同目录临时文件 `.config.json.tmp.<pid>`（权限严格设为 `0600`），JSON 语法与 Schema 校验通过后再 `fs.rename()` 原子替换。
2. **强制先备份再接管**：在 `~/.agy-bridge/backups/` 下保存不可变快照（文件名含 ISO 时间戳 + SHA-256 前 8 位，权限 `0600`），并记录一份 `baseline-original.json`（首次接管前的原始干净状态，永不自动删除）。
3. **绝对无损保留非网关字段**：采用 AST/JSON 深合并而非整文件覆盖，严禁丢弃用户的 `plugins`、`sidecars`、`userSettings`。
4. **CLI 独立急救通道**：即便桌面 UI 崩溃或网关端口被占，终端运行 `npx agy-bridge restore` 或 `~/.agy-bridge/bin/agy-bridge restore` 能在 50ms 内把 `~/.gemini/config/config.json` 还原到接管前快照或干净官方态。

### 3.2 接管生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> UNMANAGED: 首次检测 (直连官方或由 CC Switch/手工配置)
    UNMANAGED --> BRIDGED: 点击"安全接管" -> 校验JSON -> 备份原始快照 -> 原子写入本地网关
    BRIDGED --> BRIDGED: 热切换槽位/模型/Failover (仅改 routes.json，不碰 config.json)
    BRIDGED --> EXTERNAL_DRIFT: 文件监听发现 config.json 被 CC Switch 或外部工具改写
    EXTERNAL_DRIFT --> BRIDGED: 用户选择"一键重新接管"或"导入外部配置后再接管"
    EXTERNAL_DRIFT --> UNMANAGED: 用户确认交由外部工具管理
    BRIDGED --> RESTORED: 点击"一键还原" -> 恢复 baseline 或删除 gateway 切回官方登录
    RESTORED --> BRIDGED: 再次接管
```

---

## 4. 与 CC Switch 的友好共存策略

本机与实测机均有安装 **CC Switch**（管理 `~/.cc-switch/cc-switch.db` 与 `~/.cc-switch/live-state.json`）。两者必须「井水不犯河水、异常互相提示」：

1. **只读侦测，绝不写 CC Switch 数据库**：`agy-bridge` 仅在 UI 诊断页以只读方式检测 `~/.cc-switch/live-state.json`（如 `apps.agy.mode` 是否为 `"direct"`），绝不修改或锁死 `cc-switch.db`。
2. **外部变更漂移告警（Drift Detection）**：实时 Watch `~/.gemini/config/config.json` 的 SHA-256。如果用户恰好打开 CC Switch 把 `agy` 切到了某个供应商，导致 `gateway.url` 不再指向 `127.0.0.1:18765`，面板与托盘立刻变成温和琥珀色状态 **`外部已接管 (CC Switch / 手动修改)`**，提供两个清晰按钮：
   - **「保持现状」**：暂停本地网关接管状态，不覆盖用户刚在 CC Switch 做的选择。
   - **「一键导入并重新桥接」**：读取当前 `config.json` 里的供应商 URL（密钥脱敏展示确认），直接一键导入为 AgyBridge 的上游节点并恢复本地网关接管，让用户同时享受 CC Switch 存量配置与 AgyBridge 的看图/清洗/热切能力。
3. **一键还原模式选择**：还原时提供两档选项：
   - **还原到接管前快照**（例如之前是 CC Switch 托管的某个配置，原封不动还回去）。
   - **还原为 Antigravity 官方纯净态**（移除 `gateway` 接管配置与自定义覆盖列表，直接恢复 Google 官方账号登录体验）。
