# Dispatch

**本地 AI 模型网关与协议兼容修复工具** · [下载桌面版](https://github.com/Audrey-cn/agent-dispatch/releases/latest) · [English](README_EN.md) · [升级与恢复](docs/upgrade.md) · [开发指南](CONTRIBUTING.md)

在常用客户端里选择模型，用同一个本机入口接入不同供应商。Dispatch 转换请求、修复不兼容的参数与工具回执，并在「请求与用量」中记录实际发生的转发、辅助调用及备援。

## [Dispatch v1.0.13](https://github.com/Audrey-cn/agent-dispatch/releases/tag/v1.0.13) · 更新与下载

- **安全维护**　升级 Electron 至 43.10.1，并更新打包与测试依赖。Windows 安装器使用上游安全路径复制实现。
- **社区与文档**　加入[兼容性共测规范](docs/provider-compatibility.md)、[离线预设贡献指南](docs/provider-preset-contributing.md)和[英文搜索、代理与用量预算指南](docs/search-proxy-budgets.md)。

**macOS 系统要求**　v1.0.13 需要 macOS 12 或更新版本。macOS 11 用户需先升级系统。

| 平台 | 安装包 | 其他格式 |
| --- | --- | --- |
| macOS · Apple 芯片 | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13-arm64.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13-arm64-mac.zip) |
| macOS · Intel | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13-mac.zip) |
| Windows x64 | [安装版](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch.Setup.1.0.13.exe) | [便携版](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch.1.0.13.exe) |
| Linux x64 | [DEB](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13-linux-amd64.deb) | [AppImage](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/Dispatch-1.0.13-linux-x86_64.AppImage) |

[SHA-256 校验清单](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.13/SHA256SUMS.txt) · [完整更新记录](CHANGELOG.md) · macOS 安装包未经 Apple 公证。

## 从旧版升级

**已安装 Dispatch**　打开「设置 → 通用 → 软件更新」，点击「检查更新」。若未自动下载，点击「立即下载」。校验完成后点击「立即安装并重启」。若有请求正在处理，可选「请求结束后安装并重启」。若按钮为「显示安装包」，请打开已校验的文件手动安装。应用重启期间网关会短暂离线。

**1.0.3 检查更新遇到 GitHub 403**　旧版获取本次更新时仍使用原有检查流程。可稍后重试，或从上表下载对应安装包并核对 SHA-256，待请求结束、退出旧版后手动安装。无需修改模型供应商密钥。

**仍在使用 Mirage 0.6.x**　先备份配置，等请求结束并退出 Mirage，再手动安装上表中的 Dispatch。旧版更新器无法跨品牌安装。首次启动会迁移默认目录中的供应商、模型槽位和接管恢复快照，归档能核实归属的旧接入。编辑过的说明和归属不明的配置保留待核对。自定义目录、旧应用和登录项请按[升级与恢复指南](docs/upgrade.md)处理。

**升级后核对**　回到「软件更新」确认版本为 v1.0.13，检查供应商、模型槽位和「客户端接入」开关。升级会保留已保存的供应商地址。曾使用火山方舟旧预设的用户，请核对地址和密钥是否属于预期的计费套餐。

此前已接管 Antigravity（反重力）的用户可按需运行「网关体检」，确认显示「Antigravity 接管状态正常」，并核对网关地址与快照数量。运行体检可能计费。若客户端原来使用原生连接，保持开关关闭即可。

## 先连接一个模型

1. 在「供应商 → 添加供应商」选择套餐，核对地址和协议后填写密钥。从候选项中选择模型，也可以拉取账户目录或手填模型 ID。候选项不代表账户已有权限。支持 OpenAI Chat Completions、Responses、Anthropic Messages 与 Google Gemini 原生接口。[查看预设规则](docs/model-presets.md)
2. 在「模型编排」添加单模型并查看测试结果。连通性与识图检测可能消耗真实额度。纯文本模型可使用「扩展能力」中的识图代读。
3. 在「客户端接入」选择目标客户端并打开网关接管。按提示重启或新建会话。支持手动接入的客户端可使用页面中的地址与专用密钥。
4. 发送一条短消息，在「请求与用量」核对客户端、上游、修复、耗时与已知用量。关闭接管开关可按记录还原连接。若提示外部改动，先核对差异。

开启接管时请保持网关运行。使用原生订阅的客户端可以保持关闭。桌面版和 CLI 若共用一份客户端配置，改动会同时生效。

## 管理模型

主供应商菜单只列出已启用的供应商。当前槽位已配置的备援可以切换为主供应商，原主模型会排在它后面。其他供应商只有在默认型号与当前型号一致时才会出现在菜单里。切换操作从下一次请求生效。

点击思考行配置客户端档位。显示名称默认跟随所选模型，手动命名后固定，清空可恢复。点击测试按钮复测，更多菜单里有测试详情。

在供应商列表中点击删除可查看引用。先解除引用再确认删除。旧备份和用量记录会保留。

### 配置单模型兜底

在「扩展能力 → 模型兜底」指定已验证的识图代读模型或故障备援模型。两项默认关闭。保存设置不会测试模型或发出推理请求。

- 原生识图优先。已知无法处理图片时直接代读。主模型首次明确拒收图片时，已配置的代读模型接收本轮图片和最多 600 字的问题片段，主模型再用代读结果回答。首次拒收可能涉及三次请求。图片损坏、链接失效和普通参数错误不会自动转交。手动禁图及图片占位设置仍有效。
- 主模型明确返回限流或服务不可用（例如 HTTP 429、503）时，全局备援可以接手一次。备援可能收到完整对话，调用前会重新检查授权和额度。鉴权失败不会触发全局备援。
- 单模型在「模型编排 → 编辑 → 高级设置」中分别选择跟随全局、单独指定或关闭。全局未配置时不生效，独立代读失败时不会再转到全局代读。编排组按自己的角色和备援设置执行。

## 联网搜索

默认跟随主模型。旧版的自动模式升级后同样生效，不再自动挑选 Gemini、环境密钥或公共搜索服务。兼容的原生搜索工具由当前模型接收。工具已传递只说明转发成功，上游可能忽略工具。客户端自己执行的 `search_web` 不由网关代办。

需要独立搜索时，在「扩展能力 → 联网搜索」选择并保存服务。专用搜索请求可能把对话交给指定的 Gemini 模型，或将查询交给明确选择的外部服务。服务可能收费。失败后不会自动换到其他搜索服务。工具限制无法保留时，明确的搜索请求会提示检查配置。

打开「请求与用量」中的请求详情可检查实际路径并跳转到相关配置。

## 直连与代理

两条线路都可用时，自动模式需要连续两次测速方向一致，较慢线路耗时达到较快线路的 1.6 倍且至少相差 200 毫秒，才会建议切换。手动指定的线路不会因速度波动收到切换建议。在体检中确认切换后，下一次请求使用新设置。

## 扩展能力的开关

浏览器子代理、代码调研和后台轻量任务默认使用主模型。要单独指定模型，在「扩展能力 → 子代理与后台任务」打开对应开关，选择供应商和模型，再保存本组。收起后仍显示「未保存」的设置不会生效。保存搜索、生图、模型兜底或辅助分流只提交当前分区。

新装默认关闭图片生成分流。已保存的自动模式或指定供应商继续生效。自动模式可能使用其他供应商的额度。关闭后网关不另选生图供应商，客户端缓存的生图工具也无法触发调用。识图代读另行配置。

## 故障恢复与备援

- **先等原模型。** 标准模型在 high、xhigh 或 max 档使用工具时，默认最多等 60 秒收到首包，之后允许流中连续 120 秒没有进展。手动超时、严格保护和测试探针保留原设置。延长等待不会发起新请求。
- **能在本地修复的工具参数就地修复。** 例如工具要求 `TypeName`，模型给出了唯一对应的 `type_name` 和有效值，网关可以更正字段名。真正缺参或字段冲突时拦截该调用，不再要求模型重新生成。其他有效调用仍可交付。
- **结果不明时停止。** 遇到 HTTP 408、500、502、504、连接中断或已开始返回内容后失败，网关不自动重发或切换备援。请在「请求与用量」核对调用和工具回执，再决定是否重试。上游可能已经计费。

如果安装前已经设定每日费用上限，无法估价的中断请求可能使受限调用暂停。可在「请求与用量」核对明细。[查看等待与恢复规则](docs/10-RESPONSE-POLICY.md)

## 控制额外请求

单模型使用你指定的目标。编排组按显式配置匹配职责。视觉代读、工具执行辅助、搜索、生图、续答和故障备援可能产生额外请求。多次切换上游也可能导致上下文重复计费。只在需要时开启，检查请求明细，未知用量不能按零计算。

网关监听本机回环地址。请求内容和选取的媒体会送到已配置的相关上游。密钥、配置快照和诊断记录请保存在受保护的个人目录中。

- [响应策略、限流与思考保护](docs/10-RESPONSE-POLICY.md)
- [账户、备份与恢复](docs/11-ACCOUNTS-AND-RECOVERY.md)
- [社区供应商与模型兼容性共测](docs/provider-compatibility.md) · [英文搜索、代理与预算指南](docs/search-proxy-budgets.md)
- [本地图片代读与备援示例](docs/examples/vision-fallback.mjs)
- [代码索引](INDEX.md) · [版本说明](CHANGELOG.md)

## 在本机运行

**第一次贡献** · [用模拟目录测试翻页](CONTRIBUTING.md#first-pr) · [入门任务](https://github.com/Audrey-cn/agent-dispatch/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) · [供应商与模型共测](https://github.com/Audrey-cn/agent-dispatch/issues/12) · [Windows 和 Linux 托盘反馈](https://github.com/Audrey-cn/agent-dispatch/issues/15)

使用 Node.js 22.13+（22.x）或 24+ 和 npm，在项目根目录执行。当前源码构建的桌面端需要 macOS 12 或更新版本（Electron 43）。

```sh
npm ci
npm run dev:sandbox
```

沙盒使用隔离目录和模拟服务。可用 `npm run start:desktop` 启动开发版，或在目标平台运行 `npm run dist:mac`、`npm run dist:win`、`npm run dist:linux` 构建安装包。正式客户端接管以安装版验证为准。

## 维护者立场 · 开放研究

我反对 [Anthropic 对语言模型预训练研究采取的内外差别政策](https://www.anthropic.com/news/expanding-safeguards-ai-research)。我请求 Anthropic 及代表其行事的组织和个人自愿停止将本项目用于模型训练、评测或改进 Claude 和 Claude Code。

这是我作为维护者的个人请求，不改变现有授权，不授予额外权利，也不限制独立开发者选择工具。
