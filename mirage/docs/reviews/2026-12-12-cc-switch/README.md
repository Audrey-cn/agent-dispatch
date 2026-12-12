# Mirage 与 CC Switch 的基础功能对照

> **历史评审**　下文保留 v0.4.0 开发前的实测结果和当时的建议。要核对当前行为，请看 [v0.4.0 验收记录](acceptance.md) 和 [账号与恢复指南](../../11-ACCOUNTS-AND-RECOVERY.md)。

2026-12-12 · Mirage 桌面开发版，基于 [v0.3.14](https://github.com/Audrey-cn/agy-mirage/tree/v0.3.14) · macOS arm64 · [CC Switch v4.0.52](https://github.com/farion1231/cc-switch/releases/tag/v4.0.52)

**建议先把迁移、密钥状态、接入验证做完整，再扩展客户端数量。** 同一个服务地址可以有多份独立套餐。同一个模型也可能来自不同供应商。Mirage 需要一路保留这些区别，用户才能确认配置有没有生效、正在消耗哪份额度、出错后怎么恢复。

本机 CC Switch 版本与上方标签一致。对照依据为该标签的手册和源码。Mirage 侧使用临时数据目录、临时 SQLite 表、回环网关和模拟上游。复现脚本没有读取用户的 CC Switch 供应商数据库，没有写入真实客户端，推理请求全部发往本地模拟服务。P0、P1、P2 表示当时的建议优先级。

## 01　先处理三个已复现的问题

| 优先级 | 用户操作 | 实际结果 | 验收标准 |
|---|---|---|---|
| P0 | 在空白设备导入脱敏配置 | 返回 200。槽位已出现，供应商保持启用，密钥为空，自定义请求头和地址查询串仍有星号占位值 | 导入前列出新增、替换、删除和待补项。未补齐的外部服务暂停参与路由。补齐后验证再启用。明确允许免密的本地服务例外 |
| P0 | 从 CC Switch 选中同地址、同协议的两个账号，密钥和默认模型各异 | 预览两条，标重零条。实际导入一条、跳过一条，最终仅一把密钥。原库未被删除或修改 | 预览和执行共用同一份计划。默认保留不同账号，合入同一密钥池需主动确认。再次导入同一来源不重复，跳过时逐条给出原因 |
| P1 | A 的首把密钥返回 401，第二把成功。随后仅将 B 改名 | 请求返回 200，A 留下一条 401 告警。保存 B 后，A 的告警消失 | 修改 B 或仅改显示名均保留 A 的告警与冷却。更换密钥只清理对应项。测试 401、429、密钥换序和手动重置 |

**已验证有效的保护。** 导出样本中没有原始密钥、请求头私有值或查询串私有值。在同一台设备以同 ID、同源地址回导，两把密钥和两处私有值均保留。导入引用不存在的供应商时返回 400，原有目标和密钥仍在。应保留这些行为，并回归测试跨来源地址不得继承原凭据。

**定位。** [配置导入与供应商保存](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/core/src/server.ts#L664) · [脱敏值处理与事务日志](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/core/src/router/store.ts#L116) · [只读预览及去重](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/core/src/router/cc-switch-import.ts#L164) · [本机导入复用点](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/core/src/router/smart-import.ts#L315) · [密钥告警与冷却](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/core/src/router/key-pool.ts#L171)。旧版整表保存无参数调用 `clearUpstream()`，会清理全局状态。实测直接覆盖告警，冷却的影响由源码确认。

## 02　把「已保存」和「正在使用」分清楚

### 接入 CC Switch 后，如何知道已经能用

Mirage 从 CC Switch 数据库读取 Claude、Codex、Gemini 和 Antigravity 四类记录。反向导出有八个客户端入口。两个方向覆盖不同，本机直读其他客户端的能力另算。对照 [CC Switch 深度链接手册](https://github.com/farion1231/cc-switch/blob/v4.0.52/docs/user-manual/zh/5-faq/5.3-deeplink.md)，优先按用户实际使用的客户端逐项适配和验证。

- **评审期间已调整。** 八个入口都显式传入 `enabled=false`，继续只带占位密钥。按 [接收端实现](https://github.com/farion1231/cc-switch/blob/v4.0.52/src-tauri/src/deeplink/provider.rs#L148-L158)，OpenCode、Hermes、Pi 等累加式应用省略该值时默认写入配置。参数仅预设确认框，用户可改变。界面也将状态文件的存在与应用运行状态分开。[入口实现](https://github.com/Audrey-cn/agy-mirage/blob/v0.4.0/packages/core/src/config/cc-switch-link.ts#L42-L61) · [八个链接的参数测试](https://github.com/Audrey-cn/agy-mirage/blob/v0.4.0/packages/ui/test/client-access.test.ts#L88-L104)
- **当时的改进建议，P1。** 对临时网关请求 `/v1/models`，占位密钥为 401，本机接入密钥为 200。增加三步反馈，先显示是否成功打开导入，再验证密钥和槽位列表，最后显示来自目标客户端的首个有效请求。未收到可归属的请求时显示「等待验证」。打开失败提供手动复制。链接和日志始终不含真实密钥。
- **验收。** 先用独立配置验证 Claude Code、Codex、Gemini CLI，再覆盖余下五项。分别测未安装、取消、密钥错误、模型不存在、导入后未启用和成功请求。评审时只验证了链接参数与网关鉴权。后续实测范围见[验收记录](acceptance.md)。

### 其他软件改了 Antigravity 配置，谁的修改会生效

**已复现，P1。** 在临时配置里接管后，从外部修改网关地址，状态从 `bridged` 变成 `external_drift`。此时保存槽位返回 200，Mirage 内的名字变了，外部文件逐字节保持原样。恢复上一个 Antigravity 快照后，Mirage 的槽位仍保留新名字。保留这项防覆盖保护。

[接管逻辑](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/core/src/config/takeover.ts#L166) 和 [体检](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/core/src/inspector/diagnostics.ts#L90) 已有冲突判断。[主窗口](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/ui/src/App.tsx#L223) 回到前台时只主动拉取路由，保存反馈还依赖已有接管状态。建议返回当前同步结果，显示「已保存到 Mirage，尚未同步至 Antigravity」。让用户选择查看差异、保留外部配置或确认重新接管。可借鉴 [CC Switch 的环境变量冲突提示](https://github.com/farion1231/cc-switch/blob/v4.0.52/docs/user-manual/zh/5-faq/5.4-env-conflict.md)，先只读展示影响，不自动清除环境变量。

**验收。** 从外部修改后切回窗口即可看到差异。单纯保存不会覆盖对方修改。用户能分辨「本机网关在线」「配置指向 Mirage」「客户端已发来请求」三种状态。没有证据时不推断是哪一个软件改写了文件。

## 03　缺少哪些值得补的能力

| 顺序 | CC Switch 参照与 Mirage 当时的表现 | 建议的最小可用版本 |
|---|---|---|
| P1　用量归属与预算 | CC Switch 有[按供应商查询余额或套餐](https://github.com/farion1231/cc-switch/blob/v4.0.52/docs/user-manual/zh/2-providers/2.5-usage-query.md)和[定价估算](https://github.com/farion1231/cc-switch/blob/v4.0.52/docs/user-manual/zh/4-proxy/4.4-usage.md)。Mirage 有日用量、缓存、告警和延迟，[日聚合](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/core/src/inspector/usage-stats.ts#L218)按目标模型分组，会合并同名模型 | 同名模型走两个账号能分账。按槽位、供应商、密钥别名和角色记录实际调用，拆出辅助调用及备援。上游实报余额、本地估算和未知分开显示。无数据不显示为零费用 |
| P1　控制高价备援 | CC Switch 有[故障转移队列和熔断参数](https://github.com/farion1231/cc-switch/blob/v4.0.52/docs/user-manual/zh/4-proxy/4.3-failover.md)。Mirage 有备援、轮换和错误详情，仍欠按额度池控制费用的入口 | 每个槽位可选允许的付费池及超限策略。模拟套餐耗尽，确认未经授权不会进入昂贵的按量线路。请求详情解释跳过原因、最终线路与恢复条件。预算未知时明确提示 |
| P1　本机版本与恢复 | CC Switch 支持[定时备份和保留数量](https://github.com/farion1231/cc-switch/blob/v4.0.52/docs/user-manual/zh/1-getting-started/1.5-settings.md)。Mirage 已有 Antigravity 快照、写入失败保护和脱敏导出 | 导入、批量编辑和删除前保存可选回退版本。恢复前展示供应商、槽位、编排、扩展与偏好的覆盖范围。可单独恢复 Mirage，不改 Antigravity。跨机包默认不带凭据 |
| P1　客户端独立密钥 | 这是 Mirage 作为本机网关的需求。此前普通客户端共用[本机接入密钥](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/core/src/server.ts#L627)，管理和桥接令牌已有隔离 | 按客户端命名、限定槽位、显示最近活动并可单独吊销。撤销 A 后 A 返回 401，B 仍可用。保留旧接入方式的迁移期 |
| P2　批量维护与排错 | CC Switch 有[供应商复制和排序](https://github.com/farion1231/cc-switch/blob/v4.0.52/docs/user-manual/zh/2-providers/2.4-sort-duplicate.md)。Mirage 有单项测试、用量统计和脱敏诊断，[实时明细](https://github.com/Audrey-cn/agy-mirage/blob/v0.3.14/packages/core/src/inspector/ring-buffer.ts#L8)最多 100 条 | 支持复制为新账号、批量连通检查、只重试失败项。按供应商和槽位保存可选的短期脱敏历史，明确保留周期。批量真实推理需单独确认 |
| P2　多机同步 | CC Switch 可使用 [WebDAV 或 S3 兼容存储](https://github.com/farion1231/cc-switch/blob/v4.0.52/docs/user-manual/zh/1-getting-started/1.5-settings.md)。Mirage 当前可手动传递脱敏配置 | 先在两台隔离设备上完成导出、冲突预览、补密钥、验证、回退，再考虑自动同步。保留各机路径、代理、端口与密钥，双端同时修改时不得静默覆盖 |

## 04　值得保留的差异

- **同一槽位可以自由命名、更换上游和组合角色。** 保持路由和编排两种测试，单次调用结果不能说明每个辅助位都可用。参考 [CC Switch 连通检测的边界](https://github.com/farion1231/cc-switch/blob/v4.0.52/docs/user-manual/zh/4-proxy/4.5-model-test.md)，把「地址可达」「获取模型成功」「推理成功」「编排各角色通过」分别展示。
- **跨协议视觉接力与故障转移。** CC Switch 的 [Antigravity 队列](https://github.com/farion1231/cc-switch/blob/v4.0.52/docs/user-manual/zh/4-proxy/4.3-failover.md)有同协议限制。本轮运行 [Mirage 的本地示例](../../examples/vision-fallback.mjs)，模拟 Gemini 处理图片、Anthropic 返回 429、OpenAI 备援返回 200。下一步应在一次请求中展示这些调用各自的耗时、费用来源和最终结果。
- **暂缓扩张。** 会话管理、通用 MCP 市场、提示词库、Skills 管理、第三方登录中心可继续与其他工具配合。优先打通「导入两个账号 → 选槽位 → 用客户端发请求 → 看实际消耗 → 失效后恢复」这条流程。

## 05　验证与复跑

[逐项结果](./evidence.json) · [可重放脚本](./replay.mjs) · [历史迁移目标 M6](../../08-ENGINEERING-TODO-AND-DIFFERENTIATION.md) · [既有产品定位](../../09-V02-ROADMAP.md)

在仓库根目录使用 Node.js 22.13 或更高版本运行。复跑脚本使用内置 SQLite、临时配置与回环模拟服务，结束时清理临时目录。脚本输出的是当前检出版本的实测结果。对照[修复前样本](evidence.json)和 [v0.4.0 样本](after.json)可查看变化。

```sh
npm ci
npm run build:core
node docs/reviews/2026-12-12-cc-switch/replay.mjs
node docs/examples/vision-fallback.mjs
```
