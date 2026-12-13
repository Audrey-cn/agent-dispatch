# 0025 · Mirage 原生客户端接入

2026-12-12 · 0.5.0 桌面试用

后续接管方式与验收条件见 [ADR 0028](0028-gateway-takeover.md)。下文保留 0.5.0 的设计背景。

## 决策

Mirage 直接维护受支持客户端的用户级连接设置。桌面端共用接管入口、路由槽位和网关。每个适配器只生成自己格式的变更。使用同一份文件的桌面端和 CLI 共用一行。Antigravity 继续使用桥接令牌、全槽位同步和单独的恢复确认。手动接入和 CC Switch 导入始终可用。

总开关默认选择已检测、当前未接管、具有接管能力的客户端。用户可先看写入范围、授权槽位和跳过原因。批量恢复只作用于已有管理记录、且未冲突的客户端。添加供应商保留默认选择，切换默认路由会更改下一次启动使用的模型。项目设置、组织策略、登录方式和环境变量可能具有更高优先级。

## 研究与复用

对照 [CC Switch 源码快照](https://github.com/farion1231/cc-switch/tree/72972818bf2567c6894a78ddfe64b6714ab1938d/src-tauri/src) 的设置、写入与恢复行为，结合客户端文档核对。感谢 Jason Young 和 CC Switch 贡献者。[致谢与许可](../../mirage/apps/desktop/branding/CLIENT-NOTICES.txt)随应用打包。

| 参考模块 | 采用的做法 | 本项目的取舍 |
| --- | --- | --- |
| `live/floor.rs`、`live/project/` | 将连接、认证、模型、协议与无关偏好分开 | 由 TS 适配器生成补丁。共用 Mirage 的供应商、路由、故障转移和计量，不启动第二层代理。 |
| `live/engine.rs`、`mode/operation.rs` | 首次备份、写前复核、持久化待处理状态 | 默认不自动覆写外部变动。写入失败尝试按原样撤回，检测到中断时让用户确认恢复。 |
| `codex_config`、`gemini_config.rs`、`claude_desktop_config.rs` | 分开管理原生客户端的配置格式和作用域 | 不读写 Codex 登录文件，不迁移账户。Claude Desktop 与 Claude Code 有独立配置、密钥和状态。 |
| `opencode_config.rs`、`pi_config`、`hermes_config.rs`、`grok_config.rs` | 注册服务商与改变默认选择分开 | 同名服务商、含义不明的认证组合和不兼容的格式都停止自动写入。 |
| `deeplink`、`proxy`、`database` | 保留可选导入入口 | 原生接管不依赖 CC Switch 启动、数据库或代理。导入链接仍使用占位符。 |

## 客户端矩阵

| 客户端 | 管理范围 | 注意事项 |
| --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/model-config) | `.claude/settings.json`，Messages | 保留原认证头类型，配置默认模型与上下文。部分已知模型会自行决定窗口。 |
| [Codex CLI / Desktop](https://developers.openai.com/codex/config-reference/) | `.codex/config.toml`，Responses | 新增独立的 mirage 服务商，可仅添加。保留登录文件。自定义 ID 可能触发模型元数据提示。 |
| [Gemini CLI](https://geminicli.com/docs/reference/configuration/) | `.gemini/.env` 和 `.gemini/settings.json`，原生 Gemini | 目录本身不作为安装依据。项目环境变量可能覆盖用户配置。 |
| [OpenCode](https://opencode.ai/docs/providers/) | `.config/opencode/opencode.json` 或 JSONC | 识别两种服务商字段格式。两份配置并存时拒绝猜测。 |
| [Pi / Pi Desktop](https://docs.pi.dev/latest/models-configuration) | `.pi/agent/models.json` 与 `settings.json` | 默认目录共享。仅添加时不更改设置。 |
| [Hermes](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/configuring-models.md) | 默认目录下的 `config.yaml` | 兼容两代服务商表。切换时暂时移除旧密钥变量引用，保留旧服务商。不读取变量内容。 |
| [Grok Build](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/11-custom-models.md) | `.grok/config.toml` | 注册 mirage 模型，检查允许列表。 |
| Claude Desktop | 用户应用数据目录中的 Claude、Claude-3p、configLibrary | 需退出客户端。仅接受兼容的 Claude 模型 ID。受管配置和已占用的档案不修改。 |

## 安全和恢复边界

- 只有本地桌面主窗口能通过 IPC 请求列举、预览、按计划执行、定位备份。托盘、开发服务器和网页不具备这些写权限。开发或带自定义数据目录、配置路径、端口的实例使用隔离客户端目录。
- 只接受注册表中的相对路径。限制文件类型、大小和编码，拒绝链接。预览不发密钥，最近一次预览有效 120 秒，使用一次后失效。确认时逐个核对路由、输入文件和计划。批量中某项失败不会撤销其他客户端已完成的操作。
- 每个客户端仅授权一个槽位，包括该槽位可发现的思考变体。配置文件存放可用的本机密钥，网关仅保存其摘要。用户应妥善保护客户端配置。上游密钥不写入客户端。每次重新接管签发新密钥，恢复或解除管理时撤销对应密钥。
- 首次原文及文件权限保存在设备本地的应用数据目录，可能包含此前的凭据。macOS 使用私有目录和 0600 文件。备份没有额外加密，不进入网关同步与研究导出。恢复会删除新建文件并还原旧文件，完成后删除对应快照。
- 写入逐文件采用同目录临时文件与发布前检查。外部客户端不参与 Mirage 的锁，最终检查与重命名之间仍有极短竞争窗口。建议修改前关闭客户端。若检测到外部变化，自动恢复停止。可先定位本机备份，核对后自行合并，或明确勾选解除管理。后者保留当前文件、删除备份并撤销密钥。
- 模型列表探测不会标为已验证。只有网关记录到该独立密钥的成功推理，才显示“请求已验证”。它不能证明所有工作区或所有会话都采用了这份配置。

## 复验

在 `mirage/` 下运行 `npm ci`、`npm run typecheck`、`npm test`、`npm run build`、`npm run build:dispatch` 和 `node scripts/smoke-desktop.cjs`。窗口测试使用临时网关、独立桌面资料目录和虚构客户端文件，不需要真实账户。

本轮 macOS arm64 与 x64 均验证了编译、测试、原生界面与解包启动。八种模板经合成文件批量接管、重启管理器和逐字节恢复验证。Claude Code 与 Codex CLI 另用真实程序、隔离用户目录、本机 Mirage 及模拟上游验证流式往返。Hermes 另验了供应商解析。其余客户端没有逐一启动真实应用完成请求。Windows 和 Linux 尚未实机验收。
