# 0029 · 客户端共享模型编排的公开目录

2026-12-13 · 本地验证 · 补充 [ADR 0028](0028-gateway-takeover.md)

## 使用约定

「模型编排」维护唯一的槽位目录。「客户端接入」负责连接、授权、同步与恢复。默认模型只影响初始选择。一次普通请求按一个公开 Model ID 路由，选择编排组时由组内规则分工。一个组只发布自己的公开 ID，不额外公开组内供应商、辅助模型或凭据。配置了多个思考档位的槽位可公开多个 ID。

每个新接入的受管客户端单独签发密钥，预览时说明包括以后新增的槽位。读取目录和处理请求都按当前配置解析，新增项立即生效，删除项不再可调用。手动接入可选择固定范围。保留旧密钥原有范围，即使某个授权恰好包含当时所有槽位。手动全量授权需显式使用 `POST /admin/client-keys/catalog` 并指定 `scope: "current-and-future"`。

接管前预览覆盖全部槽位和原文件。确认期间发生变更时重新核对。恢复使用接入时的配置快照，保留首次恢复点。旧版仅添加的连接可恢复到原有限定范围。缺少默认项时提示重新选择，仍可还原。查询目录不算成功推理。

## 网关与原生选择器

| 入口 | 目录与更新方式 |
| --- | --- |
| OpenAI 兼容接口 | `GET /v1/models` 返回授权 ID。直接使用响应中的 `id`。 |
| Anthropic Messages | 带 `anthropic-version` 的同一路径返回 Anthropic 列表和首尾 ID。Claude Code 同时使用网关发现和自定义选择器，保留用户已有选择器。 |
| Gemini / Antigravity | `GET /v1beta/models` 返回 `models/<id>`。Antigravity 保留独立的桥接和还原流程。 |
| Codex | 供应商配置中的 `model_catalog_url` 指向 `/v1/codex/models`。初选只影响优先级，重新取目录不要求重签。 |
| 保存本地列表的客户端 | 在支持的配置中写入公开 ID。客户端缓存有变化时按提示同步并重新打开。同步会重签并撤销旧密钥。 |
| 只接受特定 ID 或仅有向导的客户端 | Claude Desktop 只写入兼容项，缺少兼容项时停止。Qoder 两版由用户在原生向导操作。保留客户端本身的限制。 |

网关保证获准的 ID 可查询和选路。选择器是否显示、是否刷新及某个模型能否处理工具或图像请求，仍需逐客户端验证。参考 [Claude Code 网关发现](https://code.claude.com/docs/en/llm-gateway-protocol#model-discovery) 和 [选择器配置](https://code.claude.com/docs/en/settings-reference#modelpicker)。

## 验收

在完整仓库的 `mirage/` 目录执行。原生检查需要 macOS、两个本机 CLI、桌面构建和项目隔离环境。

```sh
npm run typecheck
npm run build
npm test
node scripts/smoke-codex-catalog.mjs --claude
MIRAGE_SMOKE_HEADLESS="$PWD/../.venv/bin/python" node scripts/smoke-desktop.cjs
MIRAGE_SMOKE_RESTORE=1 node scripts/smoke-desktop.cjs
```

- [密钥与协议](../../mirage/packages/core/test/client-keys.test.ts)核对 130 个 ID 的目录、最后一个档位的实际路由、权限隔离、删除、吊销与越权拒绝。
- [转发矩阵](../../mirage/packages/core/test/agent-forwarding.test.ts)使用真实适配器写入隔离配置。19 个可写适配器分别验证新编排组、已删除 ID 和还原后旧密钥失效。另测 Antigravity 桥接。上游为本机模拟服务。
- [原生目录](../../mirage/scripts/smoke-codex-catalog.mjs)在临时用户目录启动 Codex 和 Claude Code，限制网络至本机网关。核对普通槽位、编排组、思考档位及 130 项目录，最后还原配置。该检查仅查询目录，无需付费推理。
- 桌面窗口检查覆盖引导式新建、编辑、接入预览与无头权限。原生 CLI 查询、配置联测和真实供应商推理需分别报告。
