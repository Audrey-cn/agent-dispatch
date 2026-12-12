# 08 · Engineering Todo List & Vertical Differentiation Roadmap

> 原则：每一项在开工前均做**具体方案拆解 + 必要的协议/真机采样**，逐项验证闭环（`typecheck + build + vitest` + 实测）后再进入下一项。

## 推进总表

| 阶段 | 模块 | 核心目标 | 状态 |
|---|---|---|---|
| **M1** | 防断流守护引擎 | 单节点/多节点 `429/502/503/529` 首包前指数退避+抖动重试（尊重 `Retry-After`）+ 上游熔断器（Circuit Breaker）+ 观测表计数 | ✅ 已完成（87 tests 绿） |
| **M2** | 供应商与槽位联动 + 质量清理 | 编辑供应商取消勾选解绑槽位、删除供应商二次确认与孤儿槽位处理、清理死代码 `TakeoverDoctor.tsx`、补全 `LiveInspector` / `UpstreamsVault` 英文 i18n | ✅ 已完成 |
| **M3** | 托盘浮层与 Electron 桌面壳对齐 | `TrayPopover` 升级 Zero-G Horizon Logo + 双向 `接管 ↔ 还原` 开关 + 切上游不清空模型；Electron 加单实例锁 + 76px 顶栏交通灯居中（`y: 30`） | ✅ 已完成 |
| **M4** | Anthropic 自动 Prompt Caching + 省钱看板 | 先采样实测 Anthropic / MiniMax / DeepSeek Anthropic 兼容端对 `cache_control` 的支持边界，再安全注入缓存断点并统计缓存命中率与节省 Token | ✅ 已完成（90 tests 绿） |
| **M5** | 真·视觉接力（Vision Sidecar Relay） | 协同编排视觉辅助位支持「直接分流」与「两段式视觉接力（图转结构化文本 → 回灌纯文本主脑）」双模式 | ✅ 已完成（92 tests 绿） |
| **M6** | 零门槛迁移：CC Switch 只读导入 + 脱敏快照 | 严格只读扫描本机 `~/.cc-switch/cc-switch.db` 导入供应商（不改动原库）+ 跨机脱敏 JSON 导入导出 | ✅ 已完成（93 tests 绿） |
| **M7** | 真机联调与桌面端实测 | 同步最新 `packages/core` 到 `sv9-mac`、安装 Electron 二进制验证 `.app` 窗口/托盘/热切换、在 `sv9-mac` 跑通真实 Antigravity Desktop 接管 ↔ 还原端到端测试 | ✅ 已完成（94 tests 绿 + Electron 实测通过） |
| **M8** | 首次使用引导（Onboarding）+ 二轮总审收口 | 3 步轻量首启引导、已接管 `PUT /admin/routes` 自动热同步 `config.json`、`thinkingLevel/Budget` 防冲突、熔断状态 UI 可视与一键复位、Electron 打包版默认路径 | ✅ 已完成（95 tests 绿） |
