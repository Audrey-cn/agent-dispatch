<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="./docs/assets/mirage/hero-mobile.png">
    <img src="./docs/assets/mirage/hero.png" width="100%" alt="Mirage · 一段对话，多个模型接力。支持 macOS、Windows 和 Linux。">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/Audrey-cn/agent-dispatch/releases/latest"><img src="./docs/assets/mirage/cta-download.svg" width="150" align="middle" alt="下载 Mirage 桌面版"></a><br>
  <sub><a href="#快速开始">快速开始</a>&ensp;·&ensp;<a href="#实录演示">实录演示</a>&ensp;·&ensp;<a href="#接入其他客户端">客户端</a>&ensp;·&ensp;<a href="../README.md">Agent Dispatch</a>&ensp;·&ensp;<a href="./README_EN.md">English</a></sub>
</p>

**Mirage 是开源的本地多模型网关与 Agent 调度控制台。** 一套供应商库同时驱动两大独立核心：**模型编排与多客户端网关**（接入 OpenAI、Anthropic、Google Gemini 及兼容服务，把单模型或协同编排槽位接入 Antigravity / Claude / Codex 等客户端）与 **Agent 调度中心**（3 Tab 极简工作区、5 大工程岗位专长自动分工，一句话让任意 Agent 无感调用本机 Agent 与 API 池）。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/mirage/roles.png">
    <img src="./docs/assets/mirage/roles-light.png" width="100%" alt="Mirage 模型路由，选中自定义槽位「北极星」，右侧展示主模型、视觉辅助、执行辅助和自动备援">
  </picture>
  <br><sub>示例配置 · 模型使用别名　<a href="./docs/assets/mirage/roles.png">深色大图</a>　/　<a href="./docs/assets/mirage/roles-light.png">浅色大图</a></sub>
</p>

## 一个槽位，随你定义

**槽位就是你在 Antigravity 模型菜单里看到的入口。** 图里的「北极星」是我们随手取的名字。你可以用项目名、团队代号或昵称，随时改名。槽位叫什么、用哪些模型、怎么分工，都由你决定。

### 让 Mirage 接手多模型编排

Mirage 的「协同编排」可以替代 Antigravity 内置的 [Orchestrator](https://antigravity.google/docs/models/#orchestrator) 来安排模型分工。在客户端选中「北极星」，继续在原对话里工作。Mirage 在本机按你设置的规则分配每一轮请求。

- **讨论方案时**，主模型负责规划和审阅。
- **贴上截图时**，视觉模型可以直接回答，也可以把图片描述交回主模型。
- **工具返回结果时**，执行辅助模型可以接手后续步骤。你还可以按关键词或文件扩展名添加自定义角色。

换供应商也能保留同一个入口。在 Mirage 里切换主供应商，**下一次请求生效**。打开「请求记录」就能看到这次由谁回答、等了多久、有没有启用备援。

## 工作原理

### 主模型被限流，刚发的图怎么办？

试着让「北极星」给应用图标写一行说明。视觉模型先读图，主模型在输出前遇到限流，Mirage 就把同一份描述交给备用模型。**客户端只发了一次请求。**

这个本地演示使用真实的 Mirage 网关，依次模拟 Gemini、Anthropic Messages 和 OpenAI Chat Completions 三种接口的响应。

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="./docs/assets/mirage/relay-mobile.svg">
    <img src="./docs/assets/mirage/relay.svg" width="100%" alt="本地示例。视觉端收到 PNG，主模型收到文字后返回 HTTP 429，备用模型收到同一份文字后返回 HTTP 200。">
  </picture>
</p>

<details>
<summary><strong>在本机复现这次切换</strong> · 无需 API 密钥</summary>

在仓库根目录使用 Node.js 22 或更高版本运行以下命令。已有依赖和构建产物时，可直接运行最后一行。

```bash
npm ci
npm run build:core
node docs/examples/vision-fallback.mjs
```

[示例脚本](./docs/examples/vision-fallback.mjs) 启动真实 Mirage 网关和本地模拟上游，使用临时目录和端口，模型回答与限流均为预设。它检查了图片和文字分别发给谁、切换顺序、最终回答和请求记录。示例只验证路由行为，未评估模型的识图质量。

自动备援需要提前配置。流式内容已经发出后，Mirage 不会从头重放请求。视觉描述可能遗漏细节。详见[响应策略与限流处理](./docs/10-RESPONSE-POLICY.md)。

</details>

<details>
<summary><strong>查看架构图</strong> · 客户端、本机网关与上游模型</summary>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/mirage/architecture-dark.svg"><img src="./docs/assets/mirage/architecture-light.svg" alt="Mirage 架构：客户端、本机网关、上游模型" width="100%"></picture></p>

</details>

### 还有哪些事可以交给网关？

| 场景 | Mirage 怎么处理 |
| --- | --- |
| 工具调用格式不兼容 | 按上游协议清理工具定义，修正字段类型。在请求详情里能看到改了什么。 |
| 推理迟迟没有正文 | 按任务调整思考预算。规则允许时，思考守护可追加一次请求，尝试让模型给出答案。 |
| 主模型缺少搜索或生图能力 | 接入搜索服务并返回来源，或通过本机 MCP 调用已配置的生图服务。 |
| 不确定时间花在哪里 | 分开查看首次有效输出和总耗时，追踪工具回执、续答、限流和备援记录。 |
| 想换回原来的配置 | 开启接管前先备份。需要时可恢复接管前的配置，或切回官方直连。 |

**数据与费用**　网关在本机运行，推理内容会发给你选择的服务。辅助模型、备援、搜索和生图可能产生额外费用。切换前请确认对话内容可以交给相应服务。

## 实录演示

两段录屏使用早期桌面界面和本地模拟供应商。当前界面见[工作台](#工作台)，示例耗时和用量仅供演示。

<details>
<summary><strong>在同一段对话里切换模型</strong> · 约 17 秒</summary>

录屏里，我们给槽位取名「开发」，再把它的供应商从 Vector 切到 Relay。下一条消息就会走新线路，客户端依然显示同一个名字。可以在「请求记录」里核对实际响应的模型。

<p align="center">
  <img src="./docs/assets/mirage-walkthrough.gif" width="960" alt="选中 Development，将主供应商从 Vector 切到 Relay，查看新请求，再切换深浅外观" /><br/>
  <sub><a href="./docs/assets/preview-routing-dark.png">查看静态大图</a> · <a href="./docs/assets/preview-slots-light.png">浅色外观</a></sub>
</p>

</details>

<details>
<summary><strong>一次工具请求，五处修正</strong> · 联网搜索、生图与请求详情</summary>

<p align="center">
  <img src="./docs/assets/capabilities-repair.gif" width="920" alt="展开联网搜索和生图设置，进入请求记录，查看工具定义的五项修正" /><br/>
  <sub>扩展能力与请求修复 · 桌面端实录，使用本地模拟上游。<a href="./docs/assets/repair-detail.png">查看修复详情大图</a></sub>
</p>

### 能力增强

| 你想做什么 | Mirage 如何处理 | 在哪里配置 |
| --- | --- | --- |
| 让文本模型看截图 | 视觉接力先由视觉模型读取图片，再把描述交回主模型。描述可能遗漏细节。 | 模型路由 → 协同编排，指定视觉模型 |
| 为浏览器和研究任务选不同模型 | 根据工具特征识别子任务，将浏览器、研究和后台轻量请求分给不同模型，保留 Antigravity 的操作界面。 | 扩展能力 → 子代理与后台大脑分流 |
| 避免推理耗尽输出预算 | 思考守护检测重复推理或只有思考、没有正文的情况，在规则允许时发起一次收敛请求。 | 扩展能力 → 思考防空转 & 断流守护 |

### 模型请求清洗

录屏中的工具叫 `lookup`。客户端把长度上限写成字符串，还要求填写一个并不存在的字段。下面是这次请求在网关两侧的实际差异。

| 字段 | 客户端传入 | 模拟 OpenAI 兼容服务收到 |
| --- | --- | --- |
| 对象与字符串类型 | `OBJECT`、`STRING` | `object`、`string` |
| 长度上限 | `"maxLength": "50"` | `"maxLength": 50` |
| 必填字段 | `["query", "stale"]` | `["query"]` |
| 专有排序字段 | `propertyOrdering` | 已移除 |

这次请求返回 HTTP 200，详情中记录了 **1 次整数修正和 4 次定义清理**。模型返回工具参数时，Mirage 也会按声明尝试把字符串还原为对象、数组或数值。清洗针对协议和参数格式，不能代替敏感信息脱敏。

### 原生功能修补

- **联网搜索**　当主模型无法直接处理 Antigravity 的搜索请求时，可借助 Gemini 或外部搜索服务，向对话返回结果与来源。可用性取决于服务、密钥与网络。
- **生成图片**　在「扩展能力」绑定生图服务，通过本机 MCP 向 Antigravity 提供生图工具。缺少配置时可从提醒进入设置。接入 MCP 后按提示重启。
- **中断后续聊**　如果停止操作留下了缺少结果的工具调用，OpenAI 和 Anthropic 适配器会补上中断占位，避免下一轮因历史不完整被拒绝。占位不代表工具执行成功。
- **附件兼容**　支持的 Anthropic 请求可把 PDF 转成原生文档块。上游无法处理的附件可能降级为文本提示，详情可查处理记录。

</details>

## 快速开始

从 [GitHub Releases](https://github.com/Audrey-cn/agent-dispatch/releases/latest) 下载对应文件。下表中的 `*` 代表版本号。

| 平台 | 安装包 |
| --- | --- |
| macOS · Apple 芯片 | `Mirage-*-arm64.dmg` |
| macOS · Intel | `Mirage-*.dmg`，选择不含 `arm64` 的文件 |
| Windows · x64 | `Mirage.Setup.*.exe` 安装版或 `Mirage.*.exe` 便携版 |
| Linux · x64 | `Mirage-*-linux-x86_64.AppImage` 或 `Mirage-*-linux-amd64.deb` |

macOS 构建未经 Apple 公证。请核对发布来源及 `SHA256SUMS.txt`，并留意系统安全提示。

1. **添加供应商。** 在「供应商」填写服务地址和 API 密钥，选择模型及对应协议。支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Google Gemini 原生 API。其他服务可按兼容协议接入，支持的能力取决于服务和模型。
2. **给槽位起名。** 在「模型路由」新建路由，填写要在 Antigravity 中显示的名称。可以选一个主模型，也可以在「协同编排」中组合多个模型，再按需设置备援。「测试路由」和「测试编排」都会向上游发送真实请求，可能产生费用。
3. **接管 Antigravity。** 保存正在进行的工作，点击「开启接管 → 备份并写入」。重启 Antigravity，在新对话的模型菜单里选择刚创建的槽位。
4. **验证。** 发送一条短消息，回到 Mirage 查看「请求记录」，按时间核对槽位、供应商和响应状态。

**还原时**，在「模型路由 → 恢复配置」选择「接管前配置」，再重启 Antigravity。如果接管前使用第三方网关，这一选项会恢复该网关。要移除网关和自定义模型，请明确选择「官方直连」。历史快照在「设置 → 配置与备份」中。

> 接管期间请保持 Mirage 在后台运行。切换现有槽位的主供应商通常在下一次请求生效。接管、还原或变更客户端模型列表后，请按界面提示重启。

**在 Mac 上**，关闭主窗口会隐藏 Dock 图标，网关仍在后台运行。点击菜单栏的 V 图标可打开快捷面板，从面板打开控制台时 Dock 图标会恢复。最小化保留 Dock 图标。

### 还没有 API Key？先试一条免费路线

可以从 [Agnes AI 控制台](https://platform.agnes-ai.com/) 开始。2026-12-12 核对[国际站 API 价目表](https://agnes-ai.com/en/docs/pricing)时，默认用户（`default`）试用 `agnes-3.0-flash` 的输入、缓存输入和输出都标为 **$0**。Agent Plan 另计。试用价和限流可能变化，请先核对自己的 Key 适用哪一档。

1. 在「供应商」选择 **OpenAI Chat Completions**，按[官方示例](https://agnes-ai.com/en/docs/quickstart)填写服务地址 `https://apihub.agnes-ai.com/v1` 和自己的 API Key，选择 `agnes-3.0-flash`。
2. 单独新建一个槽位，先不加备援。点击「测试路由」，对照「请求记录」和上游账单。测试会发送真实请求，编排中的其他模型各自计费。

## 工作台

桌面端打开后先显示「客户端接入」。需要调整模型时，点客户端列表上方的「模型路由」。在侧栏左下角打开「体检」。如果 Antigravity 配置在外部被修改，点「核对变更」比较当前配置，再决定保留还是备份并重新接管。

在侧栏打开「Agent 调度」可进入与「模型编排 / 客户端接入」完全解耦的 3 Tab 调度工作区：**调度中心**（开启全局总开关并复制一句提示词，通过 CLI + Skill 让任意桌面端或终端 Agent 无感接入）、**调度资源池**（自动扫描本机 Claude Code / Codex CLI、按需勾选共享供应商模型，并按 **文档与文本 / 前端与视觉 UI / 工程与修复 / 架构与审阅 / 视觉读图** 5 大工程岗位自动分配主力与备援）、**任务日志**（统一查看任务回执、产物验收、报错恢复建议与路线优化明细）。[接入与架构说明](../docs/58-mirage.md)

以下截图来自早期界面，使用示例数据。用量和延迟仅用于演示。

<table>
<tr><td align="center" width="50%"><img width="100%" src="./docs/assets/preview-routing-dark.png" alt="模型路由"/><br/><b>模型路由</b> · 槽位、备援、一键测试</td><td align="center" width="50%"><img width="100%" src="./docs/assets/preview-capabilities-dark.png" alt="扩展能力"/><br/><b>扩展能力</b> · 搜索、生图、思考守护</td></tr>
<tr><td align="center" width="50%"><img width="100%" src="./docs/assets/preview-inspector.png" alt="请求记录"/><br/><b>请求记录</b> · 用量、错误建议、脱敏诊断</td><td align="center" width="50%"><img width="100%" src="./docs/assets/preview-slots-light.png" alt="浅色外观"/><br/><b>浅色外观</b> · 模型槽位</td></tr>
</table>

- **路由与协同**　可以调整槽位在 Antigravity 中的显示顺序、设置默认槽位，也可以为同一槽位配置多个思考档位。
- **通知与恢复**　有多个待办时可逐条查看。点击后台请求异常通知可回到对应详情。系统通知受系统权限与偏好设置影响。
- **语言与外观**　在「设置」中切换简体中文、English、浅色和深色模式。
- **账号和预算**　在「请求记录」按供应商、角色和独立客户端密钥核对用量，设置模型单价、槽位预算和备援名单。费用是本地估算。
- **配置与恢复**　可先比较本机版本再恢复，或用加密文件和 WebDAV 在设备之间手动同步。跨机时需补齐凭据。[查看账号、预算与恢复指南](./docs/11-ACCOUNTS-AND-RECOVERY.md)

## 接入其他客户端

Mirage 可直接接入多种客户端，无需安装 CC Switch。关闭目标客户端，在「客户端接入」打开对应客户端的开关，选择槽位，预览并确认文件范围。重新打开客户端后发送一次请求，再刷新状态。再次点击开关可恢复。批量操作在列表末尾，Antigravity 单独确认。[兼容性和恢复说明](../docs/decisions/0025-client-takeover.md)

Claude Code 与 Gemini CLI 还可在详情中「临时启动」：选择模型后在独立终端中通过环境变量接入本机网关，不修改配置文件，临时密钥随进程或 Mirage 退出撤销。详见[临时启动决策](../docs/decisions/0034-mirage-client-launch.md)。

只需要本机 API 时，可跳过 Antigravity 接管。在「客户端接入 → 手动接入与密钥」为每个客户端选择可用槽位。创建后立即复制密钥，连同协议地址和槽位 ID 填入客户端。发送一条消息，回到 Mirage 核对首次成功请求。默认监听 `127.0.0.1:18765`，以实际界面为准。

**一套路由，多个客户端。** 例如，Antigravity 里显示「北极星」，其他客户端通过模型 ID `polaris` 使用同一套路由。开启多个思考档位时，一个槽位可以对应多个 ID。请从「客户端接入」复制实际 ID。

如需配合 CC Switch 使用，接管总览下方仍提供 8 个可选导入入口。请关闭「导入后立即切换」或「添加到应用配置」，再导入。编辑 `Mirage Local`，用独立密钥替换占位符，保存后再启用。

<details>
<summary><strong>查看 8 个导入入口、协议地址与密钥说明</strong></summary>

可选入口包括 Claude Code、Claude Desktop、Codex、Gemini CLI、OpenCode、Pi、Grok Build 和 Hermes。[查看 v0.4.0 接入验证范围](./docs/reviews/2026-12-12-cc-switch/acceptance.md)

![Mirage 客户端接入页，展示独立密钥和接入验证入口](./docs/assets/mirage/clients-light.png)

图中 `18768` 是演示端口，请从自己的「客户端接入」页复制地址。 [查看 CC Switch 八个导入入口](./docs/assets/mirage/cc-switch-light.png)

| 客户端协议 | 常用入口 |
| --- | --- |
| Google GenAI | `/v1beta/models`、`:generateContent`、`:streamGenerateContent` |
| OpenAI 兼容 | `/v1/models`、`/v1/chat/completions`、`/v1/responses` |
| Anthropic 兼容 | `/v1/messages`、`/v1/messages/count_tokens` |
| 生图 MCP | `/mcp`，使用独立授权头 |

**旧版迁移**　如果收到 401，请用「客户端接入」中的密钥替换旧占位符 `mirage-local`。管理、模型请求、Antigravity 桥接和生图 MCP 分别鉴权。请勿把上游密钥或管理令牌填到普通客户端。

**数据去向**　配置与凭据默认保存在 `~/.agy-mirage/`。推理请求会发送给你选择的上游。启用搜索、视觉接力或生图时，相关内容还会发送给对应服务。切换供应商前请确认对话上下文可以交给新的服务。不要公开本机配置、备份或密钥。

</details>

<details>
<summary><strong>应用内更新</strong></summary>

Mirage 默认检查 GitHub 正式版。网关连续空闲 3 分钟后，后台以最高 2 MiB/s 下载安装包，遇到新请求会暂停，空闲后续传。校验大小和 SHA-256 后会提示安装。只有点击确认才会安装并重启，网关会短暂离线。请求仍在进行时可预约在结束后安装，也可取消等待。「稍后提醒」会在本次运行中推迟 2 小时。

在「设置 → 通用」底部的「软件更新」可以手动检查、下载或忽略某个版本，自动检查默认开启并提醒，关闭闲时下载后仅提醒。安装仍需手动确认。升级后首次打开主窗口会展示本次更新亮点。

默认启动配置下，可写的 `/Applications` 或 `~/Applications` 中的 macOS 安装版，以及 Windows x64 默认用户目录中的安装版支持一键安装。macOS 新版启动失败并退出时会尝试恢复旧版。Linux、Windows 便携版和不支持替换的位置会打开安装包目录，需手动完成安装。

如果检查时连接中断、超时或 GitHub 暂时不可用，Mirage 会自动重试最多两次。遇到限流、证书错误或缺失的发布文件时，请按界面提示处理。最近一次检查异常的时间、版本、错误码和重试恢复情况保存在本机数据目录的 `last-update-issue.json`。

没有更新按钮的旧版本请从 [最新发布页](https://github.com/Audrey-cn/agent-dispatch/releases/latest) 安装。校验清单和安装包来自同一发布渠道，仍需留意操作系统的签名提示。

</details>

<details>
<summary><strong>可选的本机模板研究</strong></summary>

默认关闭。在「设置 → 隐私」开启后，可查看新流式请求的一次完成率分档。研究不记录对话内容、身份、模型名或密钥。默认由你预览并手动另存周报。

已配对的 Mac 可单独开启「周报自动回流」。指定的 Mac 自动收取授权后完整统计周的合格周报，按统计周结束时间保留 28 天。可随时停止回流，在收件端提前清空。关闭本机研究还会清除本机样本和待交付周报。[查看统计口径、配对和撤回方式](./docs/12-TEMPLATE-RESEARCH.md)

</details>

## 本地开发

<details>
<summary><strong>从源码启动、测试和打包</strong></summary>

需要 Node.js 22 或更高版本。沙盒使用临时配置和模拟供应商，终端打印的预览地址包含临时管理令牌，请勿分享。

```bash
git clone https://github.com/Audrey-cn/agent-dispatch.git
cd agent-dispatch/mirage
npm ci
npm run dev:sandbox
```

退出沙盒后，可按需运行以下命令。

| 任务 | 命令 |
| --- | --- |
| 启动桌面版 | `npm run start:desktop` |
| 启动无界面网关 | `npm run build:core`，然后 `npm run cli -- start --port 18765` |
| 检查并测试 | `npm run lint && npm run typecheck && npm run build && npm test` |
| 在对应平台打包 | `npm run dist:mac`、`npm run dist:win`、`npm run dist:linux` |

桌面版与 CLI 默认使用相同端口，请选择其一。开发入口包括[协议适配](./packages/core/src/adapters)、[工具参数与流式处理](./packages/core/src/sanitizer)、[路由与熔断](./packages/core/src/router)、[配置接管与还原](./packages/core/src/config/takeover.ts)和[更新校验](./apps/desktop/src/updates.ts)。

</details>

<p align="center">
  <a href="./CONTRIBUTING.md">贡献指南</a> · <a href="https://github.com/Audrey-cn/agent-dispatch/issues">反馈问题</a> · <a href="./LICENSE">MIT 许可证</a> · <a href="https://github.com/Audrey-cn/agent-dispatch/actions/workflows/mirage.yml">CI</a> · <a href="https://github.com/Audrey-cn/agent-dispatch/releases/latest">最新版本</a>
</p>

## 0.6.4 补丁版本与验证

Mirage 0.6.4 / Dispatch 0.10.0rc10 包含 macOS 内置 CLI 证书修复。见[补丁收版检查与滚动更新](../docs/decisions/0038-release-0.6.4.md)、[证书修复决策](../docs/decisions/0037-macos-cli-certificates.md)及[历史预发布验收](../docs/decisions/0033-mirage-preflight.md)。Windows 复制出的接入命令适用于 PowerShell；路径含空格时保留引号和 `&`。
