# 上游调查与采纳建议

2026-12-12 · 以本仓 `c216c25` 为对照，核对公开源码和项目文档。下文的实验是待做的验收设计。未安装这些上游，也未使用个人账户验证其订阅、额度或节省声明。

**最接近本项目的两款工具是 [AgentBridge](https://github.com/rodolfonobrega/agentbridge/blob/2a9b15e3cbdfcb560fba9cc3761cb09a51c0f976/README.md) 和 [CLI Subagents](https://github.com/lunati228/CLI-Subagents/blob/a28b6e09daa58dd615ac332bc9b1ee60157c5f6d/README.md)。** 两者都让一个 Agent 向其他 CLI 委派工作。前者更适合研究如何根据额度决定等待，后者适合研究账户、任务与尝试如何关联。建议把本项目的评估重点放在一个问题上，同一份工作达到相同验收标准后，主模型、执行器和人工各花了多少。

## 先解决供应商、账户和额度的识别

### CC Switch · 区分接入协议与计量方式

[Claude 预设](https://github.com/farion1231/cc-switch/blob/80ffe91ae0a0d3c9a61dc60fcb34fcdf2c4e0f3e/src/config/claudeProviderPresets.ts#L26-L60)区分上游协议、认证字段与可选地址。[Codex 预设](https://github.com/farion1231/cc-switch/blob/80ffe91ae0a0d3c9a61dc60fcb34fcdf2c4e0f3e/src/config/codexProviderPresets.ts#L19-L50)单列认证、配置和模型目录。[余额表](https://github.com/farion1231/cc-switch/blob/80ffe91ae0a0d3c9a61dc60fcb34fcdf2c4e0f3e/src/config/balanceProviders.ts)与 [Coding Plan 表](https://github.com/farion1231/cc-switch/blob/80ffe91ae0a0d3c9a61dc60fcb34fcdf2c4e0f3e/src/config/codingPlanProviders.ts)分别判断支持的查询方式，后者对部分服务还核对路径。另有[脚本式用量查询](https://github.com/farion1231/cc-switch/blob/80ffe91ae0a0d3c9a61dc60fcb34fcdf2c4e0f3e/src-tauri/src/usage_script.rs)。

**优先采纳**　预设注明地区、服务类型、协议、密钥环境变量名、目录查询能力和官方来源。按协议明确区分完整请求地址和 CLI 基址，参见本仓 [sessions.py](../src/agent_dispatch/sessions.py)。模型名相同，未必能共用协议或额度池。仅从上游收集字段线索，地址和认证回到官方文档核对。拒绝把第三方脚本、可执行配置和个人凭据随模板带入本机。

**验收**　用同名模型构造两个地区、两类套餐。替换域名后缀、增加错误路径或把余额接口指向另一来源，均不得发送凭据。刷新模板时，已登记路线的目的地址、用户手填模型和池名保持不变。

### models.dev · 把模型通用能力与供应商实际提供的能力分开

[数据结构与接口](https://github.com/anomalyco/models.dev/blob/fb49b6429f3f1fbf2dd4945c589d73752f1f310c/README.md)把基础模型与具体供应商的覆盖项分开，后者可以改变上下文限制、推理参数、缓存和费率。公开目录和源文件各有版本约定。

**优先采纳**　在[模型发现](../src/agent_dispatch/discovery.py)之外增加可选的离线资料补充。按供应商、具体服务及精确模型 ID 匹配，字段带来源和核对日期。公开目录只作推荐线索，账户返回的目录说明可见性，实际接通和独立验收另记。未知费率留空。暂不让远端目录覆盖本机绑定、声明用户授权或生成可执行命令。

**验收**　同一基础模型在甲端支持图像，在乙端只支持文本。乙端的模型名即便相同也不能接收图片。人工填写的私有模型 ID 在目录缺失或服务分页不完整时仍能保留。

### AgentBridge · 给等待设置边界

[支持矩阵](https://github.com/rodolfonobrega/agentbridge/blob/2a9b15e3cbdfcb560fba9cc3761cb09a51c0f976/docs/PROVIDER_QUOTA_SUPPORT.md)区分订阅窗口、计费余额和发生错误后的切换。[路由实现](https://github.com/rodolfonobrega/agentbridge/blob/2a9b15e3cbdfcb560fba9cc3761cb09a51c0f976/src/quota/routing.ts#L99-L189)检查剩余比例、次级窗口、冷却和最大等待时间。源码允许部分无法计量的末位候选兜底。

**优先采纳**　为每个观测标明账户别名、窗口、单位、来源、观测时间、失效时间和下次可核对时间。一条路线可能同时受短窗口和周窗口限制。向宿主返回阻断原因和建议复查时间，等待有上限、可取消。已要求计量的路线遇到未知值时暂停，不自动转至未计量的账户。不得把金额、百分比和本仓 [quota.py](../src/agent_dispatch/quota.py) 的尝试次数相加或互相补充。

**验收**　短窗口还有余量但周窗口耗尽，应停止派工。到重置时刻仅提示刷新。刷新失败、来源不可信或等待被取消时，执行次数仍为零。若服务未公开可靠查询方式，保留手工录入。

### CLI Subagents · 区分用户意图、任务和执行尝试

[账户与任务说明](https://github.com/lunati228/CLI-Subagents/blob/a28b6e09daa58dd615ac332bc9b1ee60157c5f6d/README.md)公开了多 CLI 调用、共享设置、按账户限额与中途交接。[池统计源码](https://github.com/lunati228/CLI-Subagents/blob/a28b6e09daa58dd615ac332bc9b1ee60157c5f6d/src/cli_subagents/quota.py#L87-L135)将同一任务在同一账户和池的周启动数去重，并单列在途预留。[退出码研究](https://github.com/lunati228/CLI-Subagents/blob/a28b6e09daa58dd615ac332bc9b1ee60157c5f6d/docs/research/exit-codes.md)按客户端核对终止事件和进程退出。

**优先采纳**　保留[队列](../src/agent_dispatch/queue.py)逐次认领的语义。若供应商确实按任务计量，可另记任务口径。新加的账户别名只供对账，多个账号或密钥是否属于同一实际池仍由操作者明确。不要自动共享插件、切用户、复制登录或恢复外部会话。已有动作但回执丢失时先核销。

**验收**　一单首次失败、第二次成功，统计应为一次合格交付、一次返工、两次尝试。两把密钥共用同一池时争抢最后一份预算，只允许一份认领成功。进程退出成功但没有交付物时不得通过。

## 随后扩展执行器监督和失败处理

| 参考项目与真实机制 | 建议采纳及边界 | 最小验证 |
| --- | --- | --- |
| [acpx](https://github.com/openclaw/acpx/blob/a58790ff3c3faa2a40092827f7073dffe6b27c5d/README.md#L87-L109) 提供一次性执行、持久会话及结构化 ACP 事件。[权限策略](https://github.com/openclaw/acpx/blob/a58790ff3c3faa2a40092827f7073dffe6b27c5d/docs/permissions.md)可按工具处理授权请求 | 优先在[进程回收](../src/agent_dispatch/process.py)旁试验独立的事件适配器。只记事件类别、时点与计数，区分请求已接收、工具回执、首份有效产物和终止。保持隔离目录和受限权限，一次性调用仍须另测原生历史 | 连续发思考事件却无最终文本，达到预算后停止。权限请求无人响应时明确退回宿主。工具回执不得替代产物验收 |
| [PAL MCP clink](https://github.com/BeehiveInnovations/pal-mcp-server/blob/7afc7c1cc96e23992c8f105f960132c657883bb1/docs/tools/clink.md) 允许选择 CLI、角色及连续对话。[实现](https://github.com/BeehiveInnovations/pal-mcp-server/blob/7afc7c1cc96e23992c8f105f960132c657883bb1/tools/clink.py#L100-L128)向宿主描述可用组合，文档明确提示部分默认客户端权限宽松 | 将可选角色做成受审查的任务模板，按[当前 MCP 授权范围](../src/agent_dispatch/bridge.py)展示可用项。角色只影响任务说明和验收要求，不得改变命令、权限、额度池或继承范围 | 相同评审角色在空状态下收到续聊标识必须拒绝。换角色后不能读取原本无权访问的文件或任务 |
| [LiteLLM Router](https://docs.litellm.ai/docs/routing#cooldowns) 支持部署级并发、失败冷却和回退 | 在[建单筛选](../src/agent_dispatch/selection.py)阶段加入短期健康状态，区分单个端点故障与整池限流。仅凭一次 429 无法判断额度归零。网关内部重试次数不明时标为未知，避免与本地自动重试叠加 | A 地址故障时只影响后续新单。已绑定 A 的任务不得改派 B。若确认共享池耗尽，A 和 B 均应被拦截 |

## 最后验证能否真正降低成本

- [Promptfoo 的确定性断言](https://www.promptfoo.dev/docs/configuration/expected-outputs/deterministic/#cost)能把费用作为独立观测，也能检查费用上限。缺失费用无法通过该检查。建议先建立固定输入、参考断言和失败样例，分别报告交付合格率、耗时及费用覆盖率。若一次结果正确但缺少用量，保留质量结论，费用判定留空。不要从任务产物加载脚本式断言。
- [RouteLLM 的阈值校准](https://github.com/lm-sys/RouteLLM/blob/0b64fdafe049e596a3f5657c219329f24af24198/README.md#threshold-calibration)按查询分布控制强模型调用比例。其部分路由器需要额外的嵌入调用。建议先将[现有调序](../src/agent_dispatch/evidence.py)作为可解释基线，按任务类型分组，分离校准样本和留出样本。仅对已获授权的任务做配对回放。没有配对结果时，旁路推荐只能证明选择会变化，不能证明质量与成本会改善。不得将私有任务书默认发送给额外路由模型。

延续[试点评估](02-acceptance.md)的三组方案。事先固定验收条件，按任务保留所有失败、返工、宿主复核和接管。先看严重遗漏与最终通过率，再看每份合格交付的主模型用量、各币种现金、分池消耗和人工时间。分母为实际合格交付数，分子包含该组失败成本。无合格交付或计量不完整时，不输出该项节省率。现有 [compare](../src/agent_dispatch/comparison.py) 对同模型配对的 Token 降幅有严格前提。跨模型需另核对费率和实际账单。

## 许可与证据范围

本轮只提取设计思路，未复制上游代码、配置库或模型数据。以下记录所查仓库根许可，具体文件、依赖、权重、数据集和供应商账户条款需分别核对。

- MIT 或 MIT 文本见 [CC Switch](https://github.com/farion1231/cc-switch/blob/80ffe91ae0a0d3c9a61dc60fcb34fcdf2c4e0f3e/LICENSE)、[models.dev](https://github.com/anomalyco/models.dev/blob/fb49b6429f3f1fbf2dd4945c589d73752f1f310c/LICENSE)、[AgentBridge](https://github.com/rodolfonobrega/agentbridge/blob/2a9b15e3cbdfcb560fba9cc3761cb09a51c0f976/LICENSE)、[acpx](https://github.com/openclaw/acpx/blob/a58790ff3c3faa2a40092827f7073dffe6b27c5d/LICENSE) 和 [Promptfoo](https://github.com/promptfoo/promptfoo/blob/9d994e6532876b42343fe778444d183e983cb7d3/LICENSE)。
- Apache-2.0 见 [CLI Subagents](https://github.com/lunati228/CLI-Subagents/blob/a28b6e09daa58dd615ac332bc9b1ee60157c5f6d/LICENSE) 及其 [NOTICE](https://github.com/lunati228/CLI-Subagents/blob/a28b6e09daa58dd615ac332bc9b1ee60157c5f6d/NOTICE)、[PAL MCP](https://github.com/BeehiveInnovations/pal-mcp-server/blob/7afc7c1cc96e23992c8f105f960132c657883bb1/LICENSE) 和 [RouteLLM](https://github.com/lm-sys/RouteLLM/blob/0b64fdafe049e596a3f5657c219329f24af24198/LICENSE)。
- [LiteLLM 根许可](https://github.com/BerriAI/litellm/blob/ba48507f22542ea57fb01269bb8b983bfea66714/LICENSE)明确将企业目录另列。若考虑引入相关模块，先核对目标版本与具体目录许可。
