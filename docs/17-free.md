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

## Agnes

第二条为离线报告。[Agnes 主页](https://www.agnes-ai.com/)展示了免费入口与订阅选项，[Agnes Code 的供应商说明](https://agnescode.agnes-ai.com/docs/getting-started/providers/)也说明客户端免费不能证明底层供应商均免费。当前未确认能逐个验证输入、输出、缓存和超额收费的官方匿名目录。报告以 `status=unconfirmed` 和空候选返回。此时退出码 0 仅表示生成报告成功。

## 离线复验

```bash
uv run --no-sync pytest -q tests/test_free_models.py
```

测试注入合成目录字节，覆盖免费后缀误判、极低正价、缓存收费、价格缺失、重复字段、非聊天模型、重定向、失败后无候选及无凭据请求。
