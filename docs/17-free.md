# 只考虑免费档时如何核对目录

两个入口都只返回报告。它们不读取凭据，不要求登录，不注册路线，不启动客户端，也不发起模型推理。报告中的 `enabled=false` 和 `direct_api=false` 表示当前没有通过此功能开启可执行路线。

```bash
uv run --no-sync agent-dispatch free-models opencode
uv run --no-sync agent-dispatch free-models agnes
```

## OpenCode

第一条会向 [OpenCode 官方模型目录](https://opencode.ai/inference/v1/models)匿名发起一次 HTTPS GET，超时 10 秒，响应上限 1 MiB，不跟随重定向。仅接受完整目录。网络异常、结构不明、重复 ID 或重复字段均会清空候选并返回错误。

根据[官方计价字段说明](https://opencode.ai/docs/console/api/models/)，只列出以下条件同时成立的条目。

1. 归属为 `opencode` 的聊天模型，类型为 `chat`。
2. 输入和输出的文本价格都显式为数值 0，已声明的缓存读写价格也都为 0。
3. 计价对象没有未知维度、乘数或格式错误。使用十进制解析，避免极低非零价格被舍入成零。

候选以精确 ID 返回，名称中的 Free 字样不能单独证明价格。2026-12-12 匿名读取返回 119 个条目，其中 11 个符合上述条件。另有一条零价决策模型，未作为聊天候选。目录会变化，以上数字只记录当时的观测。

**使用限制**　[官方推理文档](https://opencode.ai/docs/console/api/inference/)明确说明免费聊天模型只供 OpenCode 自身客户端使用，其他客户端即使提供密钥也会收到 403。本项目不会伪装客户端或自动换用付费模型。即使在官方客户端中[指定单次运行的主模型](https://opencode.ai/docs/models/)，辅助模型、区域限制和实际扣费仍需分别核实。因此成功结果使用 `status=catalog_only`，不能当成调用授权或零账单保证。

### 通过单独的官方 CLI 核验

在不含项目配置的临时目录中，分别设置独立的 HOME、XDG 和临时目录，清空无关环境。不导入现有账户和凭据。先核对上方目录、官方客户端的模型清单与 `run --help`。只在当次确认免费条件后，才可通过[官方 CLI](https://opencode.ai/docs/cli/commands/)显式选择对应的完整 `provider/model`，搭配 `--standalone --archived --format json`，限制时长，只提交无工具合成题。登录、价格缺失或指定模型不可用就停止。需另行核对客户端中的辅助路由和计量。

在 2.5.1 的临时环境中复验过一次短题，过程未使用自动授权。CLI 结果未提供可独立核对的模型名与账户扣额。该验证没有给调度器新增受管客户端，也没有放开直连限制。

## Agnes

[Agnes AI 控制台](https://platform.agnes-ai.com/)提供 API Key。2026-12-12 核对[国际站 API 价目表](https://agnes-ai.com/en/docs/pricing)时，默认用户（`default`）的 `agnes-3.0-flash` 试用价中，缓存输入、普通输入、输出三项均为 0 美元。Agent Plan 另行计费，其他型号、工具或云端沙箱也可能收费。[官方 FAQ](https://agnes-ai.com/en/docs/faqs)说明了免费 Key 的请求频率限制。活动、可用型号和价格会变化，先在控制台核对对应 Key、账户类型、当前试用价与账单。

第二条命令返回的 `trial_hint` 是上述公开价格在核对当天的记录，附带控制台和价目表链接。命令只读内置说明，不会查询你的账户、验证实际扣费或发起请求。未取得能把 Key 的档位、当前价格和超额计费一起核实的证据，仍返回 `status=unconfirmed` 和空的 `model_ids`，直连派工继续被阻止。退出码 0 只表示成功生成报告。

## 离线复验

```bash
uv run --no-sync pytest -q tests/test_free_models.py
```

测试注入合成目录字节，覆盖免费后缀误判、极低正价、缓存收费、价格缺失、重复字段、非聊天模型、重定向、失败后无候选及无凭据请求。
