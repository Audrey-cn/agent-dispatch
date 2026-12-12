# 05 · 面板 UI 信息架构与交互设计规范

## 1. 设计理念与审美原则

AgyBridge 不是臃肿的后台配置表单，而是一台给重度 AI 工程师用的 **「精密信号路由器与协议示波器」（Precision Signal Deck）**。

- **风格定位**：参考 macOS 原生工具质感（Raycast / Linear / OrbStack 式克制精密），低视觉噪音、高信息信噪比、明确的状态色语义。
- **双主题 Token 体系（默认跟随系统，支持手动切换）**：
  - **Light Mode**：暖白微灰基底（`#F6F7F9`）、纯白浮层卡片（`#FFFFFF`）、极细 Hairline 边框（`rgba(15, 23, 42, 0.08)`），强调清晰可读与通透层次。
  - **Dark Mode**：深石板曜石基底（`#0D1017`）、微透明玻璃面板（`#141923`）、微弱内高光边框（`rgba(255, 255, 255, 0.08)`），夜间编码零刺眼对比。
- **色彩信号语义（严格克制，绝不滥用彩虹色）**：
  - 翡翠绿（`#10B981`）：网关健康、已接管、HTTP 200 流式畅通
  - 琥珀金（`#F59E0B`）：触发 Dirty-API 自动清洗、外部配置漂移提示、降级 Failover 切换中
  - 珊瑚红（`#EF4444`）：上游鉴权失败（401/403）、端口冲突、Schema 不可恢复错误
  - 协议徽章微色调：GenAI（电光蓝）、OpenAI（青绿）、Anthropic（暖陶橙）
- **物理动效与无障碍**：切页、Popover 展开、Failover 连线切换使用轻量 CSS Spring 过渡；严格尊重 `prefers-reduced-motion`；所有数值指标（延迟 `ms`、Token 数、端口）使用等宽数字字体（`tabular-nums`）。

---

## 2. 信息架构：托盘极速浮层 + 四页签主控制台

### 2.1 菜单栏托盘极速浮层（Tray Popover，`360px × 440px`）
用户 80% 的日常操作发生在菜单栏，无需每次打开完整大窗口：

```text
+--------------------------------------------------+
| ● AgyBridge 运行中  :18765       [已接管 AGY] ⚙  |
+--------------------------------------------------+
| 模型槽位热切换 (免重启 Antigravity 立即生效)      |
|                                                  |
| [视觉/快] gemini-3.8-flash                       |
|   └─▶ MiMo · mimo-v2.6-pro          [▼ 切换上游] |
|                                                  |
| [代码主力] gemini-4-carbon                       |
|   └─▶ Volcano · deepseek-v4-1-flash [▼ 切换上游] |
|                                                  |
| [深度推理] gemini-4-hydrogen                     |
|   └─▶ DeepSeek · deepseek-v4-pro    [▼ 切换上游] |
|                                                  |
| [高审美UI] gemini-4-neon                         |
|   └─▶ MiniMax · MiniMax-M4          [▼ 切换上游] |
+--------------------------------------------------+
| 近5分钟: 14 req · 平均TTFT 420ms · 清洗修复 6次   |
| [ 🛡 还原官方登录 ]           [ 打开控制台 ⌘⇧A ] |
+--------------------------------------------------+
```

### 2.2 Control Deck 主窗口（默认 `980px × 680px`，左侧 `208px` 极简导航栏）

主窗口仅设 **4 个高内聚一级视图**，拒绝层层嵌套菜单：

1. **`Routing Matrix`（槽位路由台 — 首页主视图）**
   - **左栏（Antigravity 虚拟槽位列表）**：展示全部暴露给 Antigravity 的 `models.list` 槽位。每张卡片显示：`modelId`、`supportsImages: ON` 视觉解锁徽标、当前主上游与备用 Failover 数量、实时 P50 TTFT。
   - **右栏（路由流向与策略编排区）**：
     - 上方为清晰的 **三段式信号管线卡片**：`Antigravity (GenAI)` ➔ `Sanitizer (清洗规则)` ➔ `Primary Upstream` ➔ `(Optional) Failover Chain`。
     - 支持直接下拉或拖拽调整 Failover 优先级（如：`MiMo Pro` 失败/429 时自动切 `Volcano DeepSeek`，再失败切 `Google Native`）。
     - **一键「多模态 + 工具链」真实探针按钮（Test Slot）**：向该槽位真实发送一条带 `1x1 PNG inlineData` + `functionDeclaration` 的 GenAI 请求，2 秒内分别点亮「视觉看图 ✓」「思考链 ✓」「工具调用 ✓」「延迟 ms」。

2. **`Upstreams & Vault`（上游供应商与密钥库）**
   - **左侧预设模板一键添加**：DeepSeek 官方、小米 MiMo、火山方舟 (Volcano)、MiniMax M4、Anthropic Claude、Google AI Studio (Native)、OpenRouter、Custom 脏 API。
   - **卡片内核心配置**：
     - 协议类型单选（`OpenAI Chat` / `Anthropic Messages` / `Google GenAI Native`）。
     - Base URL 自动补全预览（实时预览最终请求的完整路径，如 `/v1/chat/completions` 或 `/v1/messages`，消除用户“到底填不填 `/v1`”的焦虑）。
     - API Key 输入框默认掩码（`••••••••abcd`），落盘采用系统安全存储（macOS `safeStorage` / Keychain 加密或 `0600` 加密保险箱），日志与前端状态永不回传明文 Key。
   - **每上游独立的「脏 API 兼容开关组」**：
     - `[✓] 清洗 Schema (nullable / propertyOrdering / 小写 type)`
     - `[✓] 分离内联 <think> 标签为思考块`
     - `[✓] 钳位 maxOutputTokens 上限`（输入框默认 8192 / 16384 / 65536）
     - `[✓] 自适应降级 stream_options`
     - `[ ] 纯文本降级保护`（当该模型不支持图像时自动替换图片为占位符，避免 Swarm 报错中断）

3. **`Live Inspector`（实时协议抓包与清洗观测台）**
   - **为什么它是核心差异化卖点**：解决“网关黑盒”恐惧！让开发者 1 秒定位是客户端、网关清洗还是上游报错。
   - **分栏布局**：
     - 左表（实时流式列表）：时间、槽位、命中上游、状态码（200 / Failover 恢复 / 4xx）、TTFT、总耗时、**清洗徽章**（例如 `Schema×3` `Clamp` `ToolID`）。
     - 右侧详情抽屉（4 个 Tab）：
       1. `Sanitizer Report`：清晰列出本次触发了哪些清洗规则（如 `stripped nullable on 4 fields`, `clamped maxOutputTokens 65536 -> 8192`, `extracted <think> block (312 chars)`）。
       2. `Inbound (GenAI)`：Antigravity 发来的原始请求摘要（图片自动渲染为缩略图预览而非十万字符 Base64！）。
       3. `Outbound (Translated)`：转换后的 OpenAI / Anthropic 请求 JSON（**Headers 中的 Key 强制全脱敏**）。
       4. `Stream Frames`：上游返回帧与回传给 Antigravity 的 GenAI SSE 帧对比。
   - **内存边界**：仅保留最近 100 条环形缓冲记录在内存中（不落盘明文聊天内容，一键清空）。

4. **`Takeover & Doctor`（安全接管、备份与自检中心）**
   - **顶部状态横幅**：明确指示当前 `~/.gemini/config/config.json` 处于 `已由 AgyBridge 安全接管` / `未接管 (官方/CC Switch)` / `外部配置漂移`。
   - **Before / After Diff 预览区**：接管或还原前，以并排 JSON Diff 直观展示将改动哪几行（所有 Key 脱敏显示），证明绝不会破坏 `plugins` 与 `userSettings`。
   - **快照时间轴**：展示 `~/.agy-bridge/backups/` 下所有历史快照（含原始 Baseline），支持任意版本一键对比与一键还原。
   - **一键体检（Doctor）**：逐项检查 `127.0.0.1:18765` 端口可用性、Antigravity Desktop / `agy` CLI 版本与配置路径权限（`0600`）、CC Switch 共存状态、以及各槽位连通性。

---

## 3. 交互细节防坑指南

1. **禁止“弹窗地狱”**：热切换槽位绑定、开关清洗规则**即时生效且静默持久化**（左下角极轻 Toast 提示 `已热切换至 MiMo v2.6 Pro · 无需重启 Antigravity`），不阻塞弹出确认框。
2. **保护密钥不外泄**：界面上不提供“明文导出所有 Key”的危险按钮；复制诊断报告（Copy Doctor Bundle）自动执行全量正则与字段脱敏。
3. **关闭窗口行为可预测**：关闭 Control Deck 主窗口时默认收起到菜单栏托盘，网关持续服务 Antigravity；只有显式点击托盘「退出 AgyBridge」才询问是否先恢复官方配置（若当前仍处于接管态，提示用户「退出前是否还原 config.json，以免 Antigravity 断连？」——极度贴心且防误断！）。
