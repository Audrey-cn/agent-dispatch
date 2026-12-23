<div align="center">
  <img src="apps/desktop/branding/DispatchDock.png" alt="Dispatch" width="88" />
  <h1>Dispatch</h1>
  <p><strong>本地优先的 AI 模型网关与协议兼容修复层，专为编程 Agent 打造。</strong></p>
  <p>
    <a href="https://github.com/Audrey-cn/agent-dispatch/releases/latest"><img src="https://img.shields.io/github/v/release/Audrey-cn/agent-dispatch?style=flat-square&color=2563eb" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-10b981?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-64748b?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/node-%3E%3D22.13-339933?style=flat-square" alt="Node 22+" />
  </p>
  <p>
    <a href="#下载安装">下载安装</a> ·
    <a href="#为什么需要-dispatch">核心能力</a> ·
    <a href="#工作原理">工作原理</a> ·
    <a href="#快速上手">快速上手</a> ·
    <a href="#本地开发与贡献">开发指南</a> ·
    <a href="README.md">English</a>
  </p>
</div>

---

**Dispatch** 在你的本机（`127.0.0.1`）运行桌面工作台与 CLI 网关：用同一个入口接入 **OpenAI Chat Completions**、**OpenAI Responses**、**Anthropic Messages** 与 **Google Gemini** 原生接口，在转发链路中实时修复不兼容的工具参数与 SSE 流，并完整记录每一次调用、识图代读、备援与费用。

> **多语言支持**：Dispatch 启动时自动检测系统语言环境（`LC_ALL`、`LC_MESSAGES`、`LANG`、`LANGUAGE` 及系统/浏览器 locale）——中文环境默认显示中文，非中文环境默认显示英文，设置页随时一键切换。

---

## 为什么需要 Dispatch？

| 常见痛点 | Dispatch 的解法 |
| --- | --- |
| **多协议与中转接口割裂** | 一次配置 OpenAI / Anthropic / Gemini / 兼容中转供应商，统一向 Claude Code、Codex、Cursor、Antigravity 等客户端提供清晰模型槽位。 |
| **工具参数报错与 SSE 断流** | 自动剥离跨协议私有 Schema 字段、就地修正唯一对应的参数大小写（如 `type_name` → `TypeName`）、限制超长异常 SSE 原始行，且**遇到状态不明的中途失败（408/500/502/504）绝不盲目重放**。 |
| **纯文本模型遇到发图请求** | 可选开启已验证的**识图代读**，原生识图优先，仅在主模型明确不支持图片时接手代读。 |
| **改坏客户端配置难还原** | 一键接管客户端并保留恢复快照，关闭开关即按字节还原原有配置。 |
| **黑盒计费与隐性慢节点** | **请求与用量**本地记录每次转发路径、修复记录、耗时、直连/代理测速与每日费用上限。 |

---

## 工作原理

```mermaid
flowchart LR
    C["编程 Agent 与客户端\n(Claude Code · Codex · Cursor · Antigravity · CLI)"] --> G["Dispatch 本机网关\n127.0.0.1"]
    subgraph G["Dispatch 本地网关（桌面端 + CLI）"]
      direction TB
      R["多协议转换\n与模型编排路由"]
      S["工具 Schema 修复\n与有界 SSE 流保护"]
      V["识图代读 · 故障备援\n与直连/代理测速"]
      L["实时请求审计\n耗时 · 用量 · 预算上限"]
    end
    G --> U["上游模型供应商\nOpenAI · Anthropic · Gemini · 自定义中转"]
```

---

## 下载安装

最新稳定版：**[Dispatch v1.0.14](https://github.com/Audrey-cn/agent-dispatch/releases/tag/v1.0.14)**（[全部版本](https://github.com/Audrey-cn/agent-dispatch/releases) · [完整更新记录](CHANGELOG.md) · [SHA-256 校验清单](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/SHA256SUMS.txt)）

| 平台 | 推荐安装包 | 其他格式 |
| --- | --- | --- |
| **macOS · Apple 芯片** | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14-arm64.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14-arm64-mac.zip) |
| **macOS · Intel** | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14-mac.zip) |
| **Windows x64** | [安装版 (.exe)](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch.Setup.1.0.14.exe) | [便携版 (.exe)](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch.1.0.14.exe) |
| **Linux x64** | [AppImage](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14-linux-x86_64.AppImage) | [DEB](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.14/Dispatch-1.0.14-linux-amd64.deb) |

> **系统说明**：macOS 版本需要 **macOS 12+**，当前未经过 Apple 公证。

<details>
<summary><strong>从旧版 Dispatch 或早期 Mirage 0.6.x 升级迁移</strong></summary>

- **已安装 Dispatch**：打开「设置 → 通用 → 软件更新 → 检查更新」，下载校验后安装重启即可。
- **仍在使用早期 Mirage 0.6.x**：先备份配置并等待请求结束退出旧版，手动安装 Dispatch 后首次启动会自动迁移默认目录中的供应商、模型槽位与恢复快照。完整步骤见[升级与恢复指南](docs/upgrade.md)。

</details>

---

## 快速上手

1. **添加供应商**：在「供应商 → 添加供应商」选择套餐，核对地址和协议后填写密钥，可从预设或账户目录选择模型（[查看预设规则](docs/model-presets.md)）。
2. **编排模型槽位**：在「模型编排」添加单模型或协同编排组，可按需运行连通性与识图测试（*注意：测试可能消耗真实额度*）。
3. **接入客户端**：在「客户端接入」打开目标客户端网关接管，或使用页面内的本机地址与专用密钥手动接入。
4. **实时审计**：发一条短消息，在「请求与用量」核对上游、修复记录、耗时与用量；随时可关闭接管还原原配置。

---

## 核心防护与文档索引

- **结果不明时绝不盲目重放**：遇到明确限流/不可用（HTTP 429 / 503）可触发已授权备援；遇到 HTTP 408 / 500 / 502 / 504、连接中断或已开始输出后的失败，停止自动重发并在「请求与用量」展示工具回执，避免重复计费或副作用重放。
- **高思考档位自适应等待**：标准模型在 `high` / `xhigh` / `max` 档带工具运行时，默认最多等 60 秒首包、120 秒流间隔。
- **额外请求显式可控**：识图代读、独立联网搜索、生图分流与全局备援默认关闭，仅在显式配置保存后触发。

### 详细文档
- [响应策略、限流与思考保护](docs/10-RESPONSE-POLICY.md)
- [账户、备份与恢复](docs/11-ACCOUNTS-AND-RECOVERY.md)
- [社区供应商与模型兼容性共测](docs/provider-compatibility.md) · [英文搜索、代理与预算指南](docs/search-proxy-budgets.md)
- [项目全景架构](PROJECT_PANORAMA.md) · [代码索引](INDEX.md) · [本地图片代读与备援示例](docs/examples/vision-fallback.mjs)

---

## 本地开发与贡献

使用 **Node.js 22.13+（22.x）或 24+** 与 `npm`：

```bash
npm ci
npm run dev:sandbox       # 隔离沙盒与模拟服务，安全开发
npm test                  # 运行全量 Vitest 测试套件
npm run start:desktop     # 启动桌面开发版
```

安装包构建：`npm run dist:mac`、`npm run dist:win`、`npm run dist:linux`。

**第一次贡献**：[用模拟目录测试翻页](CONTRIBUTING.md#first-pr) · [入门任务](https://github.com/Audrey-cn/agent-dispatch/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) · [供应商共测 (#12)](https://github.com/Audrey-cn/agent-dispatch/issues/12) · [托盘反馈 (#15)](https://github.com/Audrey-cn/agent-dispatch/issues/15)

---

## 维护者立场 · 开放研究

我反对 [Anthropic 对语言模型预训练研究采取的内外差别政策](https://www.anthropic.com/news/expanding-safeguards-ai-research)。我请求 Anthropic 及代表其行事的组织和个人自愿停止将本项目用于模型训练、评测或改进 Claude 和 Claude Code。

这是我作为维护者的个人请求，不改变现有授权，不授予额外权利，也不限制独立开发者选择工具。
