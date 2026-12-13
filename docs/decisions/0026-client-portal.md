# 0026 · 客户端接入、任务书和验收

2026-12-12 · Mirage 0.5.1 本地预览。客户端矩阵更新至 0.5.11，其余历史设计见[后续交互审查](0027-workspace-review.md)。

## 入口

工作台负责开始任务和处理待验收任务。任务调度按新建、执行与验收、调度工具分组。模型路由集中路由、供应商和扩展能力。客户端接入负责应用配置、手动接入与密钥。请求与用量负责查询请求、成本和调度统计。设置固定在侧栏底部。搜索与跳转可直接打开二级页面。

客户端页和工作台共用仓库内的 Dispatch 肖像。切换客户端、应用或恢复批量计划都不改变顶栏。行内使用客户端标识和对应的波纹海报，选中后展开说明。Hermes 使用桌面应用图标，Pi 用 CC Switch 收录的三色像素标识。图标出处与开源许可随桌面包分发，详见 `branding/CLIENT-NOTICES.txt`。

## 对照范围

以 CC Switch [客户端注册表](https://github.com/farion1231/cc-switch/blob/72972818bf2567c6894a78ddfe64b6714ab1938d/src/config/appSpecs.ts) 和 [导入解析器](https://github.com/farion1231/cc-switch/blob/72972818bf2567c6894a78ddfe64b6714ab1938d/src-tauri/src/deeplink/parser.rs#L89-L111) 为基准。注册表有 19 类客户端，其中 6 类标记为 routeMode，5 类标记为 localProxy。两个标志描述的是 CC Switch 内部能力，不能拿它们和 Mirage 的可写配置数量直接比较。v1 导入的 17 个目标仅使用占位密钥，禁用自动切换，CodeBuddy 与 Qoder 不发导入链接。导入后仍应检查客户端选项和默认设置。

Mirage 将 Copilot 的 CLI 与 VS Code、WorkBuddy 的两个地区版、Qoder 桌面端和 CLI 的两个地区版分行，合计 24 个入口。每项操作都由适配器、检测结果和当前文件决定。下表列能力上限，实际适用性以本机预览为准。

| 方式 | 客户端 | 用户操作 |
| --- | --- | --- |
| 可接管默认路由，原有 8 项 | Claude Code、Claude Desktop、Codex CLI / Desktop、Gemini CLI、Grok Build、OpenCode、Hermes、Pi | 核对模型名、槽位和文件。Claude Desktop 对型号和部署模式有限制。详见[原接入矩阵](0025-client-takeover.md)。 |
| 可接管默认路由，另 5 项 | [OpenClaw](https://docs.openclaw.ai/gateway/config-tools/custom-providers)、[Kimi Code](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/configuration/config-files.md)、[Oh My Pi](https://github.com/can1357/oh-my-pi/blob/main/docs/models.md)、[Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference)、[CodeBuddy Code](https://www.codebuddy.ai/docs/cli/models) | 关闭目标客户端，选槽位并预览。仅支持默认配置。OpenClaw 的多文件配置、旧版 Kimi 与旧版 OMP 需先处理。 |
| 可接管默认路由，新增 2 项 | [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/blob/main/docs/examples.md)、[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md) | MiniMax Code 切换默认配置的主模型并保留轻量模型。DeepSeek Harness 通过用户级环境文件和配置补丁设置 Web、Desktop、Headless 和 ACP 的默认值。已有推理强度冲突时，先预览手动添加。 |
| 仅添加，4 项 | [Copilot VS Code](https://code.visualstudio.com/docs/agent-customization/model-providers)、[WorkBuddy 国区](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Model)、[WorkBuddy 国际版](https://www.workbuddy.ai/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Model-Configuration)、[ZCode](https://zcode.z.ai/en/docs/configuration) | 添加后在客户端选模型。恢复前先切回原模型。VS Code 只处理稳定版默认用户配置。 |
| 桌面原生向导，2 项 | [Qoder 国际版](https://docs.qoder.com/qoder/custom-models)、[Qoder 国区](https://docs.qoder.cn/qoder/custom-models) | 在自定义供应商中逐项填写 ID 和名称，手动移除。见 [ADR 0030](0030-native-catalog-sync.md)。 |
| CLI 原生向导，2 项 | [Qoder 国际版](https://docs.qoder.com/cli/custom-models)、[Qoder 国区](https://docs.qoder.cn/cli/custom-models) | 进入 /model 的 Custom 向导。受账号和目录限制，能否添加任意网关需现场确认。Mirage 不改它的文件，也不报告已接管。 |
| 单独桥接 1 项 | Antigravity | 全槽位同步和独立授权，始终排除在批量操作外。 |

搜索期间隐藏批量操作。仅添加和冲突项不参与批量恢复。接管前后校验文件状态，发现无法合并的第三方更新或锁文件时停止对应操作。每个适配器独立授权、独立回滚。批量操作可能部分成功，逐条展示结果。恢复时撤销专用密钥。备份可能包含已有凭据，仅保留在设备上。首次成功请求才会显示请求已验证，验证依据为独立密钥的网关活动。

## 桌面与独立派工的分界

| 需求 | 现在在哪里 | 限制 |
| --- | --- | --- |
| 写需求和附材料 | 任务调度 → 新建任务 → 自定义任务 → 编写任务书。也可展开编辑、追加 UTF-8 文本 | 填入正文后需确认发送。完整正文含材料和验收要点会交给执行方。 |
| 独立核对 | 验收方式 → 完整 JSON 或 SHA-256 | 参考值只在当前派工页内存中。切页后不会沿用，执行与验收页仍由人工裁决。 |
| 选路与回收 | 可用主路中选择一至三条，直连 API 或受管 Claude Code，查看并行结果并逐份验收 | 并行请求分别计费。切换页面后可从任务历史逐项回收。 |
| 故障演练 | 调度工具 → 离线演练 | 使用独立引擎的固定样例。可演示一次通过、重试恢复和重试耗尽，不触碰任务库。 |
| 高级派工 | 调度工具 → 独立命令行，按用途查找 68 条命令 | 复制帮助命令，不运行任意终端代码。MCP 服务、任务图、级联补救、代码补丁验证、额度池管理和研究对照等仍需独立 CLI。项目授权和队列分别管理。 |

## 复核意见

- 工程上优先保住客户原有配置。专用密钥、预览、文件检查和撤销可在同一网关内做完。新客户端应继续补真实程序与实际请求验证。不能从写入成功推导认证、流式回复和工具调用均有效。
- 项目上优先支持从任务书到逐条验收和统一用量的闭环。CC Switch 的账号、订阅、插件、提示词、MCP 和技能同步覆盖面更广。当前没有对等迁移这些功能，也没有性能对照实测。
- 使用上先让人看懂操作会改什么。查找客户端时只对单行操作，首次接入核对默认模型，恢复后核验原配置。后续优先把独立 CLI 的项目预算、批量任务和故障恢复做成有预览与授权的桌面操作。

## 验收

在仓库根目录运行 `uv run --no-sync pytest -q tests/test_mirage_worker.py tests/test_pack_release.py`，检查桌面命令目录与独立解析器一致、演练不建单。按[桌面构建说明](../58-mirage.md)构建，再运行 `node scripts/smoke-desktop.cjs`。在支持的 macOS 环境可设置 `MIRAGE_SMOKE_CLAUDE=1` 增加受管 CLI 检查。

窗口测试使用隔离的合成客户端文件和本机模拟上游，检查头像解码、每行海报、筛选、三路比选、仅添加、冲突保护、回滚与密钥撤销。正式接管还需逐个验证真实客户端的版本、账号和请求行为。
