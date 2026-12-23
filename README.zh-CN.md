<div align="center">

<img src="docs/assets/hero-dispatch.webp" alt="Agent Dispatch — 本地 AI 模型网关" width="100%" />

# ⚡ Agent Dispatch

**本地优先的 AI 模型网关与协议兼容修复层，专为编程 Agent 打造。<br />从本机 `127.0.0.1` 统一调度 OpenAI / Anthropic / Gemini，实时修复坏掉的工具调用与 SSE 流。**

[**English**](README.md) · **简体中文**

<br />

[![下载最新版](https://img.shields.io/github/v/release/Audrey-cn/agent-dispatch?label=Download&style=for-the-badge&color=2563EB&logo=github)](https://github.com/Audrey-cn/agent-dispatch/releases/latest)
[![四协议互通](https://img.shields.io/badge/Protocols-OpenAI%20%7C%20Anthropic%20%7C%20Gemini-6366F1?style=for-the-badge)](#-为什么需要-dispatch)
[![绝不盲目重放](https://img.shields.io/badge/Guard-Zero_Blind_Replay-10B981?style=for-the-badge)](#-安全防护与详细文档)
[![三端桌面+CLI](https://img.shields.io/badge/Desktop_%2B_CLI-macOS_%7C_Win_%7C_Linux-0EA5E9?style=for-the-badge)](#-下载安装)
[![MIT 许可](https://img.shields.io/badge/License-MIT-F59E0B?style=for-the-badge)](LICENSE)

</div>

---

```yaml
# $ dispatch --manifest
gateway:    127.0.0.1:18765（桌面工作台 + CLI · 纯本机回环）
protocols:  OpenAI Chat · OpenAI Responses · Anthropic Messages · Google Gemini
clients:    Claude Code · Codex · Cursor · Antigravity · 任意兼容客户端
locale:     自动识别 LC_ALL / LC_MESSAGES / LANG（中文环境默认中文，非中文默认英文）
guarantees:
  - 本地实时修复跨协议工具 Schema 报错与参数大小写
  - 有界 SSE 流保护；遇到中途失败绝不盲目重放造成重复扣费
  - 一键接管客户端配置，关闭即按字节还原快照
```

<div align="center">

| 🔌 **四协议互通** | 🛡️ **绝不盲目重放** | 👁️ **识图代读兜底** | 📸 **可逆一键接管** |
| :---: | :---: | :---: | :---: |
| **统一本机入口**<br /><sub>OpenAI · Responses · Anthropic · Gemini</sub> | **告别重复扣费陷阱**<br /><sub>遇到 408/5xx 中断停止并展示回执</sub> | **纯文本模型也能看图**<br /><sub>原生识图优先 · 按需显式开启代读</sub> | **按字节无损回滚**<br /><sub>关掉开关立即恢复原有客户端配置</sub> |

</div>

---

## 🖥️ 桌面工作台实机界面

<table>
  <tr>
    <td align="center" width="33.3%">
      <a href="docs/assets/ui-orchestration.png"><img src="docs/assets/ui-orchestration.png" alt="模型编排工作台" width="100%" /></a><br />
      <strong>模型编排工作台</strong><br />
      <sub>单模型与协同编排组 · 一键连通性测试</sub>
    </td>
    <td align="center" width="33.3%">
      <a href="docs/assets/ui-inspector.png"><img src="docs/assets/ui-inspector.png" alt="实时请求审计与备援链路" width="100%" /></a><br />
      <strong>实时请求审计</strong><br />
      <sub>503 显式备援轨迹 · 耗时与用量明细</sub>
    </td>
    <td align="center" width="33.3%">
      <a href="docs/assets/ui-takeover.png"><img src="docs/assets/ui-takeover.png" alt="一键可逆客户端接管" width="100%" /></a><br />
      <strong>一键可逆接管</strong><br />
      <sub>Claude Code / Codex 接入 · 随时快照还原</sub>
    </td>
  </tr>
</table>

---

## ⚡ 为什么需要 Dispatch

| 编程 Agent 常见翻车现场 | Dispatch 本地帮你兜住 |
| --- | --- |
| **上游报 `HTTP 400` 拒收工具 Schema** | 自动剥离跨协议私有键、清理非法联合/空枚举 Schema，并就地修正唯一对应的参数大小写（`type_name` → `TypeName`）。 |
| **SSE 流卡死、乱帧或中途断连** | 限制异常超长原始 SSE 行，为高思考档位自动延长等待（`60s` / `120s`），输出开始后失败绝不盲目重放。 |
| **纯文本强模型突然收到图片** | 仅把含图轮次交给已验证的识图模型代读，再将描述交回主模型继续推理。 |
| **黑盒计费与慢线路卡顿** | **请求与用量**本地审计每次转发、修复、耗时与每日费用上限；直连/代理连续两次测速一致才建议切换。 |

---

## 🧭 工作原理

```mermaid
flowchart LR
    C["编程 Agent 与客户端\nClaude Code · Codex · Cursor · Antigravity"] --> G["Dispatch 本机网关 · 127.0.0.1"]
    subgraph G["Agent Dispatch（桌面端 + CLI）"]
      direction TB
      R["多协议转换与模型编排路由"]
      S["工具 Schema 修复与有界 SSE 保护"]
      V["识图代读 · 故障备援 · 直连/代理测速"]
      L["实时请求审计 · 耗时与每日预算守护"]
    end
    G --> U["上游模型供应商\nOpenAI · Anthropic · Gemini · 自定义中转"]
```

---

## 📦 下载安装

最新稳定版：**[Dispatch v1.0.15](https://github.com/Audrey-cn/agent-dispatch/releases/tag/v1.0.15)** · [全部版本](https://github.com/Audrey-cn/agent-dispatch/releases) · [完整更新记录](CHANGELOG.md) · [SHA-256 校验](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/SHA256SUMS.txt)

| 平台 | 推荐安装包 | 其他格式 |
| --- | --- | --- |
| **macOS · Apple 芯片** | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15-arm64.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15-arm64-mac.zip) |
| **macOS · Intel** | [DMG](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15.dmg) | [ZIP](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15-mac.zip) |
| **Windows x64** | [安装版 (.exe)](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch.Setup.1.0.15.exe) | [便携版 (.exe)](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch.1.0.15.exe) |
| **Linux x64** | [AppImage](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15-linux-x86_64.AppImage) | [DEB](https://github.com/Audrey-cn/agent-dispatch/releases/download/v1.0.15/Dispatch-1.0.15-linux-amd64.deb) |

> macOS 版本需要 **macOS 12+**，当前未经 Apple 公证。

<details>
<summary><strong>从旧版 Dispatch 或早期 Mirage 0.6.x 升级迁移</strong></summary>

- **已安装 Dispatch**：打开「设置 → 通用 → 软件更新 → 检查更新」，下载校验后安装重启即可。
- **早期 Mirage 0.6.x 用户**：先备份配置并退出旧版，手动安装 Dispatch 后首次启动会自动迁移默认目录中的供应商、槽位与恢复快照。完整说明见[升级与恢复指南](docs/upgrade.md)。

</details>

---

## 🚀 60 秒快速上手

1. **添加供应商** — 打开「供应商 → 添加供应商」，选定协议（OpenAI / Responses / Anthropic / Gemini）并填入密钥。
2. **创建模型槽位** — 在「模型编排」绑定单模型或协同编排组（*注：连通性/识图实测可能消耗额度*）。
3. **接入客户端** — 在「客户端接入」开启接管，或把任意 CLI 指向 `127.0.0.1:18765` 与本机密钥。
4. **实时审计** — 发一条测试消息，在「请求与用量」直观查看上游路径、修复明细与用量。

---

## 🛡️ 安全防护与详细文档

- **额外请求全部显式可控**：识图代读、独立联网搜索、生图分流与全局备援默认关闭。
- **故障策略透明**：明确限流（HTTP `429`/`503`）可切已授权备援；状态不明的中断（`408`/`500`/`502`/`504`）停止重放并展示工具回执。
- **深入文档**：[响应策略与思考保护](docs/10-RESPONSE-POLICY.md) · [账户备份与恢复](docs/11-ACCOUNTS-AND-RECOVERY.md) · [社区供应商共测](docs/provider-compatibility.md) · [架构全景](PROJECT_PANORAMA.md) · [代码索引](INDEX.md)

---

## 🛠️ 本地开发与贡献

需要 **Node.js 22.13+（22.x）或 24+** 与 `npm`：

```bash
npm ci
npm run dev:sandbox       # 隔离沙盒与模拟服务
npm test                  # 运行全量 Vitest 测试（100+ 测试文件）
npm run start:desktop     # 启动 Electron 桌面端
```

**欢迎参与**：[首个 PR 指南](CONTRIBUTING.md#first-pr) · [入门任务](https://github.com/Audrey-cn/agent-dispatch/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) · [供应商共测 (#12)](https://github.com/Audrey-cn/agent-dispatch/issues/12) · [托盘反馈 (#15)](https://github.com/Audrey-cn/agent-dispatch/issues/15)

---

## 维护者立场 · 开放研究

我反对 [Anthropic 对语言模型预训练研究采取的内外差别政策](https://www.anthropic.com/news/expanding-safeguards-ai-research)。我请求 Anthropic 及代表其行事的组织和个人自愿停止将本项目用于模型训练、评测或改进 Claude 和 Claude Code。

这是我作为维护者的个人请求，不改变现有授权，不授予额外权利，也不限制独立开发者选择工具。
