# Dispatch 代码索引

| 范围 | 入口 |
| --- | --- |
| 工作台外观与信号 | [统一 Token](packages/ui/src/tokens.css) · [主题与动效控制](packages/ui/src/useThemeLang.ts) · [生效信号流](packages/ui/src/components/EffectiveSignalFlow.tsx) · [回归](packages/ui/test/effective-signal-flow.test.ts) |
| 用量与请求指标 | [参考单价](packages/core/src/inspector/builtin-pricing.ts) · [预算](packages/core/src/inspector/usage-budget.ts) · [请求指标](packages/ui/src/components/inspector/analyze.ts) · [回归](packages/ui/test/inspector-metrics.test.ts) |
| 客户端与编排 | [接管与档位](packages/core/src/config/agent-manager.ts) · [重启接口](packages/core/src/routes/admin.ts) · [客户端设置](packages/ui/src/components/AgentAccess.tsx) · [令牌输入](packages/ui/src/components/TokenInput.tsx) |
| 首次配置与模板 | [来源与验收](docs/model-presets.md) · [供应商和套餐](packages/core/src/router/provider-presets.ts) · [模型参数](packages/core/src/router/model-defaults.ts) · [入库](packages/ui/src/provider-catalog.ts) |
| 导入与模型目录 | [CC Switch](packages/core/src/router/cc-switch-import.ts) · [粘贴导入](packages/core/src/router/smart-import.ts) · [目录查询](packages/core/src/router/models-discovery.ts) · [导入回归](packages/core/test/cc-switch-import.test.ts) |
| 供应商与编排图标 | [品牌匹配](packages/ui/src/components/ProviderIcon.tsx) · [供应商](packages/ui/src/components/UpstreamsVault.tsx) · [模型编排](packages/ui/src/components/RouteWorkbench.tsx) |
| 主供应商切换 | [共享控件](packages/ui/src/components/PrimaryProvider.tsx) · [模型编排](packages/ui/src/components/RouteWorkbench.tsx) · [托盘](packages/ui/src/components/TrayPopover.tsx) · [切换接口](packages/core/src/routes/admin.ts) |
| 网关体检与网络建议 | [体检记录](packages/ui/src/diagnostic-history.ts) · [网络判定](packages/core/src/adapters/transport.ts) · [体检回归](packages/core/test/diagnostic-probes.test.ts) |
| 本地网关与路由 | [server](packages/core/src/server.ts) · [routes](packages/core/src/routes) · [router](packages/core/src/router) |
| 协议与修复 | [adapters](packages/core/src/adapters) · [sanitizer](packages/core/src/sanitizer) |
| 等待、恢复与备援 | [策略说明](docs/10-RESPONSE-POLICY.md) · [上游计时](packages/core/src/router/upstream-wait.ts) · [请求状态](packages/core/src/adapters/shared.ts) · [恢复与备援](packages/core/src/router/topology.ts) · [授权复核](packages/core/src/routes/gateway.ts) · [桌面操作保护](packages/core/src/router/continuity.ts) · [预算回归](packages/core/test/usage-budget.test.ts) · [等待回归](packages/core/test/upstream-wait.test.ts) · [中断回归](packages/core/test/ambiguous-post.test.ts) |
| 工具参数与流式交付 | [调用与计量](packages/core/src/adapters/guarded.ts) · [字段与调用 ID 检查](packages/core/src/sanitizer/response-guard.ts) · [工具回归](packages/core/test/response-guard.test.ts) · [流式回归](packages/core/test/streamed-tool-commit.test.ts) · [SSE 原始行上限](packages/core/test/sse-raw-buffer-limit.test.ts) |
| 扩展、媒体与代读 | [capabilities](packages/core/src/capabilities) · [media](packages/core/src/media.ts) · [vision relay](packages/core/src/router/vision-relay.ts) |
| 全局兜底 | [继承规则](packages/core/src/router/fallbacks.ts) · [网关解析](packages/core/src/router/effective-slot.ts) · [设置](packages/ui/src/components/capabilities/FallbackSection.tsx) |
| 扩展分区与开关 | [草稿和保存](packages/ui/src/components/CapabilitiesDeck.tsx) · [分流开关](packages/ui/src/components/capabilities/RoutingSection.tsx) · [测试](packages/ui/test/capabilities-deck.test.ts) |
| 生图与用量 | [生图协议](packages/core/src/capabilities/image-sidecar.ts) · [MCP](packages/core/src/routes/mcp.ts) · [网关体检](packages/core/src/inspector/diagnostics.ts) |
| 单模型例外与日志跳转 | [高级设置](packages/ui/src/components/SlotFallbackMode.tsx) · [异常识别](packages/ui/src/components/inspector/analyze.ts) · [请求详情](packages/ui/src/components/inspector/RequestDetails.tsx) |
| Monid（EveryInfra） | [外部搜索](packages/core/src/capabilities/web-search.ts) · [模拟测试](packages/core/test/monid-search.test.ts) |
| 联网搜索 | [工具选择与参数](packages/core/src/adapters/search-tools.ts) · [授权和路由](packages/core/src/capabilities/search-policy.ts) · [搜索设置](packages/ui/src/components/capabilities/SearchSection.tsx) |
| 供应商网络 | [体检](packages/ui/src/components/DiagnosticsModal.tsx) · [管理接口](packages/core/src/routes/admin.ts) · [网络设置测试](packages/core/test/network-mode.test.ts) |
| Windows 安装与回滚 | [安装路径检查](scripts/nsis-path-check.mjs) · [更新助手](apps/desktop/src/windows-update.ts) · [真实安装验证](scripts/smoke-windows-installer.mjs) · [回滚测试](packages/ui/test/windows-update.test.ts) |
| 桌面更新 | [发布源与限流](apps/desktop/src/update-source.ts) · [版本发现](apps/desktop/src/update-discovery.ts) · [下载与校验](apps/desktop/src/updates.ts) · [检查节流](apps/desktop/src/update-retry.ts) · [更新控制器](apps/desktop/src/update-controller.ts) |
| 安装与验收 | [安装助手](apps/desktop/src/update-handoff.ts) · [macOS](apps/desktop/src/mac-update.ts) · [Windows](apps/desktop/src/windows-update.ts) · [更新检查测试](packages/ui/test/update-network.test.ts) · [实包核验](scripts/smoke-installed.mjs) |
| 升级与旧接入清理 | [入口](apps/desktop/src/gateway-migration.ts) · [受管集成](apps/desktop/src/legacy-integrations.ts) · [早期模板](apps/desktop/src/legacy-guide.ts) · [迁移测试](packages/cli/test/upgrade.test.ts) |
| 供应商与槽位 | [引用检查](packages/core/src/router/provider-references.ts) · [名称](packages/core/src/router/slot-name.ts) · [思考档位](packages/ui/src/components/SlotThinking.tsx) |
| 接管、恢复与客户端密钥 | [config](packages/core/src/config) · [升级](apps/desktop/src/gateway-migration.ts) |
| 请求记录与预算 | [inspector](packages/core/src/inspector) |
| 桌面与本地 IPC | [main](apps/desktop/src/main.ts) · [preload](apps/desktop/src/preload.cts) |
| 界面 | [工作区](packages/ui/src/components/Workspace.tsx) · [应用](packages/ui/src/App.tsx) |
| 网关 CLI | [入口](packages/cli/src/index.ts) |
| 验证与交付 | [scripts](scripts) · [CI](.github/workflows/ci.yml) · [版本打包](.github/workflows/release.yml) |
