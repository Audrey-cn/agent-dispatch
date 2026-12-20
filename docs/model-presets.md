# 首次配置与模型默认值

添加供应商时先选品牌和套餐，检查地址与协议，再填密钥。新模板可以预选一个推荐模型。有模型目录的服务可以拉取目录，其他服务可以手填模型 ID。推荐列表只帮助填写，账户能否调用由实际请求验证。

## 取值顺序

1. 保留已有的手动设置。新槽位或改选主模型时，优先采用当前供应商下该模型已入库的有效参数。目录刷新只收紧已保存的上下文及输出上限。取消入库也会移除相应的提示数据。
2. 缺失字段由[模型默认值表](../packages/core/src/router/model-defaults.ts)补全。自动编排组以参与模型中较小的上下文为准。输出建议至多为上下文的一半，避免反向抬高上下文。
3. 思考开关与档位决定向客户端提供什么选项。不同上游协议可能合并档位，关闭选项也无法保证供应商停止内置推理。模板中的图像能力不算识图实测，不自动启用其他模型代读。
4. 切换地址或套餐后丢弃旧目录和迟到的查询结果。更换来源或切换已知计费套餐时重新填写密钥。旧配置不批量替换地址、密钥或套餐。

## 如何核对模板

| 项目 | 依据与取舍 |
| --- | --- |
| 品牌和套餐 | 参考 CC Switch 的[预设分组](https://github.com/farion1231/cc-switch/blob/5f62d5ee4eb61a8256e29362023ff88095b996b6/src/config/presetFamilies.ts)和[客户端模型目录](https://github.com/farion1231/cc-switch/blob/5f62d5ee4eb61a8256e29362023ff88095b996b6/src/config/agyPresetModels.ts)。在[同一张表](../packages/core/src/router/provider-presets.ts)维护协议、地址、候选与目录路径。按完整地址和协议匹配，不按域名猜套餐。 |
| 不同计费入口 | 按[方舟 Coding Plan](https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-other-tools?lang=zh)区分 Anthropic 的 `/api/coding` 和 OpenAI 的 `/api/coding/v3`。旧配置若使用 `/api/compatible`，先核对实际计费方式和密钥。[Kimi Code](https://www.kimi.com/en/help/kimi-code/membership-guide)、[OpenCode Go](https://opencode.ai/docs/console/go/) 和 [OpenCode 按量服务](https://opencode.ai/docs/console/models/)分别核对。 |
| 模型目录 | [Gemini](https://ai.google.dev/api/models)、[OpenRouter](https://openrouter.ai/docs/api/api-reference/models/get-models)、[Claude](https://platform.claude.com/docs/en/api/models/list)的目录字段不同。只解析已知且在有效范围内的限额，保留原始错误。请求失败时不再尝试其他套餐路径。 |
| 上下文和输出 | 参考 [DeepSeek](https://api-docs.deepseek.com/quick_start/pricing/)、[Claude](https://platform.claude.com/docs/en/about-claude/models/overview) 和 [OpenAI](https://developers.openai.com/api/docs/models/gpt-6.2-sol) 的具体型号。以 GPT-6.2 Sol 为例，[CC Switch 的 Pi 目录](https://github.com/farion1231/cc-switch/blob/5f62d5ee4eb61a8256e29362023ff88095b996b6/src/config/piModelCatalog.ts)采用 272,000。官方总窗口为 1,050,000，最大输出为 128,000。两种数值用途不同，导入的较低上限保留。 |
| 思考档位 | 参考 [Gemini 思考说明](https://ai.google.dev/gemini-api/docs/thinking)区分支持三档和四档的型号。导入时只保留允许的档位与有效默认档。客户端模型 ID 携带的档位应传到原生请求，并消除冲突的预算参数。 |
| 导入与图标 | 只读解析 CC Switch 的本地配置，按所选供应商和已入库模型过滤参数。图标本地加载，来源包括 [Lobe Icons](https://github.com/lobehub/lobe-icons)。未知域名回退到首字母。 |

[英文预设贡献实操指南](provider-preset-contributing.md) · [社区兼容性共测](provider-compatibility.md)

## 维护与验收

新增套餐时先确认计费入口、协议和目录地址，再更新共享表。新增型号时先核对具体型号的公开参数，将具体型号排在系列规则之前。缺乏依据的字段保留未知，避免把客户端建议写成实测结果。正常启动无需同步外部模板。

- 运行 `npm run lint`、`npm run typecheck`、`npm test`。覆盖地址往返、不同套餐的密钥隔离、目录拒绝访问、导入限额、编排组与思考参数转换。
- 运行 `npm run build` 和 `npm run smoke`。在隔离桌面环境检查模板切换、供应商列表、体检首次提醒、关闭重开与网络切换。
- 运行 `npm run check:vision` 和 `node docs/examples/vision-fallback.mjs` 检查图像转发。以上使用测试夹具，不能证明真实订阅的权限、延迟或扣费。
