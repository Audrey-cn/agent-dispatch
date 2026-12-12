# 供应商接入与模型资料

2026-12-12 核对。CLI 提供 22 个供应商、地区或本机服务预设。预设负责请求地址、协议、环境变量名和查询方法。模型 ID、账户、额度池和允许的任务类型由操作者选择。当前推理只发送单轮文本，统一使用 Chat Completions 兼容接口。

## 用一份预设生成多条路线

以下演练全部离线。模型、池名与环境变量均为虚构标识。第一次运行前执行 `uv sync --locked`。已有队列先看[升级与额度说明](06-routing.md)。

```bash
D=.venv/bin/agent-dispatch
"$D" providers
"$D" providers deepseek
mkdir -p profiles
"$D" init-provider deepseek --key-env EXAMPLE_DISPATCH_TOKEN \
  --pool sample-budget --capability summarize \
  --model sample-first --model sample-second --output profiles/trial
"$D" --db profiles/practice.sqlite3 resources profiles/trial/resources.local.json
```

省略 `--output` 可先预览。指定后只写新目录，拒绝覆盖。内含 `profile.json`、每个模型一份 `model-NN.binding.json` 和可直接用于 `recommend`、`submit`、`run`、`mcp` 的 `resources.local.json`。示例未设置环境变量时应显示 `missing_credential`。请勿给虚构模型配置真实密钥。

若服务支持单选 SSE、结束标志和流式用量请求，可以同时传入 `--progress-timeout 10 --reasoning-limit 5000`。要把余额或订阅观测接到同池选择与认领，另行配置 `windows bind` 和显式 `windows refresh`。详见[派工监督](11-supervision.md)。

一次最多提交 32 个不同的 `--model`，按输入次序设置优先级。`--capability` 可重复，组内模型共享这份能力声明。能力不同时分开配置。`--route-prefix` 可区分同一供应商的多个账户。一个真实预算池应在所有宿主中使用同一私有数据库和同一个 `--pool`，不要根据供应商品牌或密钥数量自动判断池数。

默认并发 1、累计尝试上限 5、单次超时 60 秒，输出上限参数为 4096。按需设置 `--max-parallel`、`--max-attempts`、`--timeout` 和 `--max-tokens`。同一池的累计上限自首次认领起固定，**首次正式运行前务必核对**。与所有本地任务一样，建单只保存输入，执行才调用模型。

## 内置预设和官方核对入口

`providers ID` 显示完整地址、建议环境变量名、模型目录方式、输出上限字段、支持的余额查询和官方说明。表中的“手填”表示调度器暂未启用该接口的目录读取。所有预设均可手填。兼容预设仍需验证具体模型，尤其是推理模型的思考上限和输出格式。

| 预设 ID | 服务和官方资料 | 模型发现 | 计量支持 |
| --- | --- | --- | --- |
| `openai` | [OpenAI Chat](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) · [模型目录](https://developers.openai.com/api/reference/resources/models/methods/list) | 兼容目录 | 未接入 |
| `anthropic-compat` | [Anthropic 兼容层](https://platform.claude.com/docs/en/api/openai-sdk)，仅建议用于测试和比较 | 手填 | 未接入 |
| `gemini` | [Gemini OpenAI 兼容层](https://ai.google.dev/gemini-api/docs/openai) | 兼容目录 | 未接入 |
| `deepseek` | [DeepSeek](https://api-docs.deepseek.com/) · [模型目录](https://api-docs.deepseek.com/api/list-models/) | 兼容目录 | [账户余额](https://api-docs.deepseek.com/api/get-user-balance/) |
| `moonshot-cn` | [Kimi 国内](https://platform.kimi.com/docs/api/chat) · [模型目录](https://platform.kimi.com/docs/api/list-models) | 兼容目录 | [人民币余额](https://platform.kimi.com/docs/api/balance) |
| `moonshot-intl` | [Kimi 国际](https://platform.kimi.ai/docs/api/chat) · [模型目录](https://platform.kimi.ai/docs/api/list-models) | 兼容目录 | [美元余额](https://platform.kimi.ai/docs/api/balance) |
| `dashscope-beijing`、`dashscope-singapore` | [百炼北京与新加坡](https://help.aliyun.com/zh/model-studio/regions/) · [模型目录](https://help.aliyun.com/zh/model-studio/list-models) | 按工作空间分页 | 未接入 |
| `zhipu` | [智谱通用 API](https://docs.bigmodel.cn/api-reference/模型-api/对话补全) · [Coding Plan 适用范围](https://docs.bigmodel.cn/cn/coding-plan/faq) | 手填 | 未接入 |
| `zai` | [Z.ai 通用 API](https://docs.z.ai/api-reference/llm/chat-completion) | 手填 | 未接入 |
| `minimax-cn` | [MiniMax 中国按量 API](https://platform.minimax.cn/docs/api-reference/text-chat-openai) | 手填 | [另查订阅窗口](https://platform.minimax.cn/docs/m-plan/usage-rules) |
| `siliconflow-cn` | [硅基流动](https://docs.siliconflow.cn/docs/api/chat-completions-post) · [对话模型目录](https://docs.siliconflow.cn/docs/api/models-get) | 仅查 chat | [旧接口已停用](https://docs.siliconflow.cn/docs/release-notes/overview?release=api-service-adjustment-userinfo-endpoint-deprecation) |
| `volcengine` | [火山方舟北京](https://docs.volcengine.com/docs/82379/1494384?lang=en) · [模型目录](https://docs.volcengine.com/docs/ark/models-api?lang=zh) | 兼容目录，也可填接入点 | 未接入 |
| `qianfan` | [百度千帆](https://cloud.baidu.com/doc/qianfan-api/s/wmwbl48n4) · [模型目录](https://cloud.baidu.com/doc/qianfan-api/s/Amwbl43sp) | 兼容目录 | 未接入 |
| `tokenhub-guangzhou`、`tokenhub-singapore` | [腾讯 TokenHub 广州与新加坡](https://cloud.tencent.com/document/product/1823/130078) · [对话](https://cloud.tencent.com/document/product/1823/132252) | 兼容目录 | 未接入 |
| `openrouter` | [OpenRouter 对话](https://learn.openrouter.ai/courses/first-request/make-a-request) · [公共目录](https://openrouter.ai/docs/guides/overview/models) | 匿名公共目录 | [单 Key 限额](https://openrouter.ai/docs/api/reference/limits) |
| `mistral` | [Mistral](https://docs.mistral.ai/api/endpoint/chat) · [模型目录](https://docs.mistral.ai/api/endpoint/models) | 兼容目录 | 未接入 |
| `groq` | [Groq](https://console.groq.com/docs/api-reference) | 兼容目录 | 未接入 |
| `xai` | [xAI](https://docs.grok.com/developers/rest-api-reference/inference/chat-completions) · [模型目录](https://docs.grok.com/developers/rest-api-reference/inference/models) | 兼容目录 | 未接入 |
| `ollama`、`lmstudio` | [Ollama](https://docs.ollama.com/api/openai-compatibility) · [LM Studio](https://lmstudio.ai/docs/developer/openai-compat) | 本地兼容目录 | 未接入 |

### 需要单独核对的地方

- 区域使用独立的环境变量名。凭据由操作者在私有环境中设置。`--key-env` 只填变量名。百炼还需 `--workspace-id`，只接受一个小写域名标签。自建网关使用[手工绑定](03-operations.md)，不要将原厂密钥复用到未知地址。
- 输出上限保存为 `max_tokens` 数值，实际发送的键由绑定的 `limit_field` 决定。老配置默认 `max_tokens`。新配置只允许它或 `max_completion_tokens`，具体兼容性请对照[OpenAI](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)和[百炼](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions/)等文档。显式覆盖用 `--limit-field`。服务拒绝后不会自动改参数再次请求。
- 本机回环地址仍要求专用环境变量，无认证的本地服务可使用测试占位值。本地进程可能代理远端，上游数据边界需另行确认。订阅专用接口、CLI 授权、按量 API 要分别核对，不能用同一模型名推断可以互换。

## 从目录选模型

下列命令会访问外部服务。先看 `providers ID` 中的 `endpoint` 和 `key_env`。模型目录不启动推理，也不会自动登记。缺密钥、返回空清单、分页不完整和仅能手填都有明确结果。

```bash
"$D" discover --provider openrouter
"$D" discover --provider deepseek --key-env EXAMPLE_DISPATCH_TOKEN
"$D" discover --provider dashscope-beijing --workspace-id llm-example
"$D" discover --binding profiles/trial/model-01.binding.json
```

OpenRouter 公开目录不携带密钥，上限 4 MiB。标准目录从同源的 `/models` 读取，单页上限 1 MiB、4096 项。硅基流动带固定的对话筛选条件。百炼从同一工作空间主机的 `/api/v1/models` 读取，每页 100 条，最多 10 页，逐页检查页号、总数和重复项。所有发现请求共享本次最多 10 秒的期限。拒绝跳转、外部翻页地址及不完整清单。手填模型仍保留在原绑定中。

### 可选的模型资料

`model-info` 按服务和精确模型 ID 读取 [models.dev 的 v1 目录](https://github.com/anomalyco/models.dev#api)。省略模型时只列出 ID。`--fetch` 匿名取得整份公共文件，不发送用户所选的供应商、模型 ID、任务或密钥。需要重复核对时可用 `--catalog` 指定独立取得的本地 `api.json`。

```bash
"$D" model-info deepseek --fetch
"$D" model-info deepseek --catalog profiles/api.json --model sample-first
```

记录包含 SHA-256、输入输出模态、上下文与输出上限、推理和工具能力标志，以及基础参考价。价格单位为美元每百万 Token，分段价格、多模态费率、合同折扣和网关收费均需另核。缺失值保留 null。以 `~` 开头的别名按原文查找，实际后端可能变化。公开目录不改变绑定、评分、权限、验收条件和计费记录。`--catalog` 只校验结构，文件摘要不能证明发布者。每份文件最多 24 MiB。

## 分开查看余额、订阅和本地上限

```bash
"$D" balance --binding profiles/trial/model-01.binding.json
"$D" plan-usage minimax-cn --key-env EXAMPLE_PLAN_KEY
"$D" --db profiles/practice.sqlite3 quota sample-budget
```

| 查询 | 结果 | 不能推断 |
| --- | --- | --- |
| `balance` | DeepSeek 逐币种余额、Kimi 对应区域可用余额，或 OpenRouter 当前 Key 的限额和剩余值 | 一次任务消耗多少，其他账户能否共享。Key 无上限也无法证明账户有钱 |
| `plan-usage` | MiniMax 中国订阅的 5 小时窗口和周窗口，按窗口显示状态、已用百分比和重置 Unix 秒 | 模型对应的实际次数、订阅是否可用于通用 API |
| `quota` | 本机同库同池的可用尝试快照 | 供应商余额或真实付费消耗 |

前两条各至多一次 GET，10 秒上限，固定到对应官方地址。MiniMax 默认订阅变量为 `MINIMAX_PLAN_KEY`，与按量 API 分开。未知接口不会请求。失败保留错误码，拒绝响应中的可执行内容。第三条只访问本地任务库，可标记已过期窗口。三种单位不相加，查询不会放宽尝试限制，也不会自动等待、跨池转发或扣费重试。
