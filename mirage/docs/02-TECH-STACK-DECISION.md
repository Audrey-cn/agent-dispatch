# 02 · 技术栈选型对比与架构推荐

## 1. 架构本质：为什么必须「网关核心」与「桌面 UI」解耦？

在 Antigravity 使用场景下，网关服务与面板 UI 的生命周期**天然不同步**：
- **Antigravity Swarm** 会同时打开多个 Worker 并行执行长连接 SSE 请求，任何 UI 窗口刷新、最小化、关闭或热更新都**绝不能断开正在进行的协议流**。
- **Antigravity CLI (`agy`)** 在无 GUI 终端或自动化脚本中也会调用 `~/.gemini/config/config.json` 指向的本地网关。
- 因此，无论桌面壳选用哪种框架，整体工程必须采用 **「常驻轻量本地网关引擎 (Core Daemon) + 控制面板前端 (UI)」的双层解耦架构**：

```mermaid
flowchart TB
    subgraph Client["客户端进程 (独立运行)"]
        AGY_APP["Antigravity Desktop 2.38+"]
        AGY_CLI["agy CLI 1.5+"]
    end

    subgraph Core["本地网关守护进程 (agy-bridge-core, 127.0.0.1:18765)"]
        PROXY["GenAI 入站网关 + 三协议出站引擎"]
        ROUTER["内存热路由表 (fs.watch + Admin API)"]
        CFG["Config.json 安全接管器"]
        INSPECT["环形缓冲抓包流 (SSE / WebSocket 推给面板)"]
    end

    subgraph UI["控制面板层 (关闭窗口不杀 Core)"]
        TRAY["macOS 菜单栏托盘 Popover"]
        DECK["Control Deck 主控制台 (React + TypeScript)"]
    end

    AGY_APP & AGY_CLI -->|"HTTP/SSE :18765"| PROXY
    DECK & TRAY <-->|"Local Admin API (Unix Socket / Loopback + Bearer Token)"| ROUTER
    INSPECT -.->|"实时事件流"| DECK
```

---

## 2. 三大技术栈路线横评

结合本机已确认环境（主力机：`arm64` macOS，Node `v26.12.1`，**未安装 `rustc`/`cargo`/`tauri-cli`**，且已有成熟 Electron+Vite 工程经验如 `Oria`；实测机 `sv9-mac`：`x86_64` macOS 15.6，Node `v26.14.0`），对三条主流技术路线进行客观对比：

| 评估维度 | 方案 A：Node.js/TS 网关内核 + 轻量 Electron 托盘壳 | 方案 B：Tauri v2 (Rust Axum 网关 + React WebView) | 方案 C：Node.js/TS 独立 Daemon + 极简菜单栏壳 / Web UI |
| :--- | :--- | :--- | :--- |
| **原型复用度** | **极高**：可直接将 `sv9-mac` 已跑通的 `genai-openai-bridge.mjs`（Node ESM）模块化重构为严格 TypeScript 引擎 | **低**：需用 Rust `serde_json` + `reqwest` + `tokio-stream` 完全重写已验证的流式状态机与脏 JSON 清洗 | **极高**：同样直接复用 TS 协议引擎，几乎零返工 |
| **前端开发体验与审美上限** | **极高**：React 19 + Vite + Tailwind + Framer Motion / CSS Tokens，无系统 WebKit 差异 | **高**：React 前端一致，但 macOS WKWebView 与 Chromium 在毛玻璃/字体渲染/调试工具链上偶有细微差异 | **高**：Web UI 用现代浏览器/独立 PWA；或搭配极小 Swift/Electron Popover |
| **SSE 流式并发与背压处理** | **优秀**：Node 22/26 原生 Web Streams / `undici` 对 JSON 与动态异构 Schema 处理极快，单机本地网关吞吐（几十并发 Swarm）CPU 占用 < 2% | **顶尖**：Rust Tokio 零成本抽象，内存最低；但动态脏 JSON 清洗写起来比 TS 繁琐 3~4 倍 | **优秀**：同方案 A |
| **常驻内存与包体积** | 网关 Core 常驻 ~35–55 MB；Electron UI 打开时 ~140–180 MB（关闭主窗仅留 Tray 或托管 Core 时可控）；安装包 ~95–120 MB | 整体常驻 ~25–45 MB；安装包 **~10–15 MB**（极具极致感） | Core 常驻 **~35–45 MB**；无大包袱，Browser 打开零额外壳体积；若包极简 Swift 菜单栏壳仅 **~3 MB** |
| **当前环境冷启动阻力** | **零阻力**：本机与 `sv9-mac` 均已就绪 Node 26 + npm；与 `Oria` 同构工具链 | **中阻力**：本机目前无 Rust 工具链（`cargo`/`rustc` 均未装），且需同时配置 `aarch64` + `x86_64` 交叉编译环境才能发包给 `sv9-mac` | **零阻力**：Node 单体 / npm 包或 `launchctl` 服务即可立跑 |
| **桌面原生能力（托盘/开机自启/Keychain）** | **原生完备**：`Tray`、`BrowserWindow`、`vibrancy`、macOS Keychain (`safeStorage` / `security` CLI)、`electron-builder` 双架构打包 | **原生完备**：`tauri-plugin-tray`、`keyring` crate、体积小 | 需额外写几十行 Swift `NSStatusItem` 壳或 `launchd` plist，多平台扩展弱于 Electron/Tauri |
| **Swarm 并发安全性（关闭 UI 不掉线）** | 若把 Core 作为脱离 Electron 主窗口生命周期的 **独立 Node 子进程 / LaunchAgent**，即使关闭主窗口或退出托盘（可选保持后台网关），流也不会中断 | Rust 网关可直接嵌入后端或拆 LaunchAgent，关闭窗口保留托盘不中断 | **天然最强**：Core 本身就是 LaunchAgent 后台服务，UI 随时打开即连、关闭即走 |

---

## 3. 推荐选型与落地架构（待用户拍板）

### 3.1 网关核心（Core）确定推荐：**TypeScript + Node.js (v22+/v26 ESM)**
无论前端壳怎么选，**强烈建议网关核心采用 TypeScript + Node.js**：
1. **协议与脏数据处理的“甜点语言”**：`agy-bridge` 90% 的核心复杂度在于动态非标 JSON Schema 递归清洗、各种奇葩中转 SSE 帧容错、Anthropic/OpenAI/GenAI 三向 AST/JSON 映射。TypeScript 的结构化类型 + `vitest` 契约回放测试，开发迭代速度比 Rust 快 **3 倍以上**，且能 100% 继承 `sv9-mac` 已跑通原型逻辑，不引入重写回归风险。
2. **零外部重依赖性能**：Node 26 内置原生 `fetch` (`undici`)、`http`、`crypto`、`fs/promises` 与 Web `TransformStream`，仅需极轻路由/校验库（如 `hono` 或原生 `node:http` + `zod`），启动耗时 `< 80ms`，内存 `< 45MB`。
3. **跨架构无痛分发**：纯 JS/TS Core 在主力机（`arm64`）与 `sv9-mac`（`x86_64`）上共用一套源码与测试，零 ABI 坑（避免使用 `better-sqlite3` 等原生 C++ 插件，配置与状态采用原子 JSON 文件 + 环形日志，确保零 `node-gyp` 重建烦恼！）。

### 3.2 桌面壳（Shell）最终拍板：**轻量 Electron 托盘单窗 + 独立 Node/TS Core 守护进程**

> **已确认决策（2026-12-08）**：采用 **全栈 TypeScript（轻量 Electron 壳 + 独立 Node/TS Core 守护进程 + React 19 + Tailwind）**，理由如下：
> 1. **最快落地 MVP 与高审美前端**：与 `Oria` 工具链同构，零 Rust 工具链搭建阻塞，直接继承 `sv9-mac` 已验证的 Node ESM 协议状态机。
> 2. **零重原生 C++ 依赖原则**：严禁引入 `better-sqlite3`、`node-pty` 等需要 `node-gyp` 重建的原生插件，使用原子 JSON 文件 + 内存环形缓冲，确保 `arm64`（主力机）与 `x86_64`（`sv9-mac`）双架构打包顺滑。
> 3. **核心与 UI 彻底解耦**：`packages/core` 作为独立常驻进程/CLI 运行，关闭 Electron 主窗仅收起托盘不中断 Antigravity Swarm 长流；同时为后续 **Local Capability Topology（本地能力拓扑引擎）** 预留插件化 `TopologyPipeline` 扩展接口。

---

## 4. 拟定 Monorepo 目录拓扑

```text
agy-bridge/
├── packages/
│   ├── core/                  # 纯 TS 协议转换内核、脏 API 清洗器、Failover 路由、config.json 安全管理器
│   ├── cli/                   # agy-bridge CLI (start / status / takeover / restore / probe)
│   └── ui/                    # React + Vite + Tailwind 控制面板前端 (可独立跑在浏览器或嵌入桌面壳)
├── apps/
│   └── desktop/               # 轻量 Electron 主进程 + macOS Tray Popover + LaunchAgent 托管
├── fixtures/                  # 脱敏的真实三协议请求/响应/脏 SSE 回放样本（用于单元测试回归）
└── docs/                      # 立项与架构文档
```
