# 在派工前验证验收规则

先独立准备一份应通过的答案和一份容易误收的答案。用 `check-acceptance` 调用派工时同一套比较器，确认规则确实能区分两者。此命令不建立队列、提交任务、执行样本内容或访问模型。

## 复核内置示例

```bash
uv run --no-sync agent-dispatch check-acceptance --suite examples/contract-cases.json
```

[20 组一致性用例](../examples/contract-cases.json)包含布尔值与整数、空值与字段缺失、带点的字面键、字符串键与数组下标、转义、顺序、嵌套及重叠断言。固定样本来源是派工前的参考答案。复算应得 `passed_cases=20`，其中 `review_only_cases=15`。这些规则只要求局部字段，候选即使全都匹配也留给宿主复核。

## 检查一份自己的规则

```bash
D=.venv/bin/agent-dispatch
W=$(mktemp -d)
printf '%s' '{"schema":"agent-dispatch.acceptance/v1","checks":[{"path":[],"equals":{"ok":true}}]}' > "$W/rule.json"
printf '%s' '{"ok":true}' > "$W/good.json"
printf '%s' '{"ok":1}' > "$W/type.json"
printf '%s' '{"ok":true,"extra":1}' > "$W/extra.json"
"$D" check-acceptance --contract "$W/rule.json" --positive "$W/good.json" \
  --negative "$W/type.json" --negative "$W/extra.json"
```

若把路径改成 `["ok"]`、期望改成 `true`，则第二份反例也会通过。命令返回 1，指出 `false_positive` 和反例序号 2。`false_negative` 表示错误拒收正例，附带原比较器的检查编号和原因。修正规则后应重新复核，在实际派工前固定新摘要，已派发的任务沿用原条件。

## 文件和结果

```json
{
  "schema": "agent-dispatch.contract-suite/v1",
  "cases": [
    {
      "id": "typed",
      "checks": [{"path": [], "equals": true}],
      "positive": [true],
      "negative": [1, false]
    }
  ]
}
```

- 每套 1 至 64 个唯一标识，按文件顺序从 1 编号。每条规则使用 [JSON 验收](11-supervision.md) 的 `checks`。正反例各 1 至 16 个，数组里的每项代表一份完整 JSON 值。单文件模式用多个独立文件，各文件恰好一份 JSON 值。
- 整套不超过 1 MiB，含外层结构的数组与对象最多嵌套 128 层，单个规则和样本各不超过 64 KiB。只接受常规文件。重复键、浮点、非有限数、非法编码、同一条规则下重复或相互矛盾的样本均无效。无效 JSON 不能当作成功拦截的反例。
- 返回 `agent-dispatch.contract-test-report/v1`。`suite_sha256` 对整套规范 JSON 计算，`contract_sha256` 与同一规则在工单中的摘要一致。单文件模式使用合成标识 `single`。输出省略样本和自定义标识。摘要应作为私有数据保存。
- 退出码 0 表示所有正例通过、所有反例被拒绝。1 表示至少一项预期相反。2 表示输入或参数无效。`complete=true` 仅表示含根值断言，有限样本不能证明业务条件充分，也不会自动改写任务或授权。

[本轮试点](35-pilot-diagnostics.md)检验模型能否写出正确的断言数组，与此处测试规则本身的结果分开。
