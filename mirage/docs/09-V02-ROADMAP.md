# 09 · Mirage v0.2 Roadmap — Data Plane Engine & Smart Resilience

> 战略定位：**CC Switch = 配置大管家（Control Plane）**，**Mirage = 协议与稳定性数据引擎（Data Plane）**。两者互补共生、实现 `1 + 1 > 2`。

## v0.2 推进总表（6 项已确认）

| 编号 | 模块 | 核心机制与交互原则 | 状态 |
|---|---|---|---|
| **V2-1** | 智能直连辅助（Auto Direct Detect） | 供应商高级兼容新增「网络模式：自动 / 直连 / 本机系统代理」；测速时自动对比直连与系统代理延迟，主动推荐并支持一键采纳（零代理地址输入框，不改软件性质） | ✅ 已完成（96 tests 绿） |
| **V2-2** | 同供应商多 Key 配额池（Key Pool） | 单 Key 用户零感知；支持多行填入同厂商多把 Key，429 临时冷却无感轮转，401/402/403 持久化脱敏告警直至用户替换 | ✅ 已完成（97 tests 绿） |
| **V2-3** | 历史旧图自动瘦身（Old-Turn Image Pruning） | 严格不改写历史纯文本（保护 Prompt Cache 前缀命中）；仅对超过最近 N 轮或超图数上限的历史 `inlineData` 截图做安全折叠，防 413/超图数报错并省 50%–80% 多模态 Token | ✅ 已完成（99 tests 绿） |
| **V2-4** | 单日 Token 警戒线提醒（Token Guard） | 坚持真实 Token / 缓存命中率 / 省流 Token 为唯一事实指标（不硬编包月价格）；新增可选「单日 Token 警戒线」轻量提醒 | ✅ 已完成 |
| **V2-5** | 爆窗无感抢救（Context Overflow Failover） | 零配置无感兜底：主节点返回 `context_length_exceeded`（400）时自动静默转给备援大窗口节点抢救，实时观测记入审计 | ✅ 已完成（99 tests 绿） |
| **V2-6** | 反向多协议数据平面出口（Reverse Export） | 开放薄入站口 `/v1/chat/completions` 与 `/v1/messages`，让 CC Switch / Claude Code / Codex / Cursor / Cline 直接接入 Mirage，全终端共享防断流、多 Key 池、视觉接力与 Prompt Caching | ✅ 已完成（100 tests 绿） |
| **V2-7** | 厂商预设与模型元数据库深度对齐（独立专项） | 深挖 CC Switch 完整厂商模板（区分普通 API / Token Plan / Coding Plan、上下文与输出默认值、多模态/思考能力矩阵、各厂商生态服务清单），全面升级 `presets.ts` 与 `model-defaults.ts` | ⏳ 独立排期 |
