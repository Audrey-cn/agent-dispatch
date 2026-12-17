# Dispatch 代码索引

| 范围 | 入口 |
| --- | --- |
| 本地网关与路由 | [server](packages/core/src/server.ts) · [routes](packages/core/src/routes) · [router](packages/core/src/router) |
| 协议与修复 | [adapters](packages/core/src/adapters) · [sanitizer](packages/core/src/sanitizer) |
| 扩展、媒体与代读 | [capabilities](packages/core/src/capabilities) · [media](packages/core/src/media.ts) · [vision relay](packages/core/src/router/vision-relay.ts) |
| 全局兜底 | [继承规则](packages/core/src/router/fallbacks.ts) · [网关解析](packages/core/src/router/effective-slot.ts) · [设置](packages/ui/src/components/capabilities/FallbackSection.tsx) |
| 扩展分区与开关 | [草稿和保存](packages/ui/src/components/CapabilitiesDeck.tsx) · [分流开关](packages/ui/src/components/capabilities/RoutingSection.tsx) · [测试](packages/ui/test/capabilities-deck.test.ts) |
| 生图与用量 | [生图协议](packages/core/src/capabilities/image-sidecar.ts) · [MCP](packages/core/src/routes/mcp.ts) · [网关体检](packages/core/src/inspector/diagnostics.ts) |
| 单模型例外与日志跳转 | [高级设置](packages/ui/src/components/SlotFallbackMode.tsx) · [异常识别](packages/ui/src/components/inspector/analyze.ts) · [请求详情](packages/ui/src/components/inspector/RequestDetails.tsx) |
| 联网搜索 | [工具选择与参数](packages/core/src/adapters/search-tools.ts) · [授权和路由](packages/core/src/capabilities/search-policy.ts) · [搜索设置](packages/ui/src/components/capabilities/SearchSection.tsx) |
| 供应商网络 | [体检](packages/ui/src/components/DiagnosticsModal.tsx) · [管理接口](packages/core/src/routes/admin.ts) · [网络设置测试](packages/core/test/network-mode.test.ts) |
| 升级与旧接入清理 | [入口](apps/desktop/src/gateway-migration.ts) · [受管集成](apps/desktop/src/legacy-integrations.ts) · [早期模板](apps/desktop/src/legacy-guide.ts) · [迁移测试](packages/cli/test/upgrade.test.ts) |
| 供应商与槽位 | [引用检查](packages/core/src/router/provider-references.ts) · [名称](packages/core/src/router/slot-name.ts) · [思考档位](packages/ui/src/components/SlotThinking.tsx) |
| 接管、恢复与客户端密钥 | [config](packages/core/src/config) · [升级](apps/desktop/src/gateway-migration.ts) |
| 请求记录与预算 | [inspector](packages/core/src/inspector) |
| 桌面与本地 IPC | [main](apps/desktop/src/main.ts) · [preload](apps/desktop/src/preload.cts) |
| 界面 | [工作区](packages/ui/src/components/Workspace.tsx) · [应用](packages/ui/src/App.tsx) |
| 网关 CLI | [入口](packages/cli/src/index.ts) |
| 验证与交付 | [scripts](scripts) · [CI](.github/workflows/ci.yml) · [版本打包](.github/workflows/release.yml) |
