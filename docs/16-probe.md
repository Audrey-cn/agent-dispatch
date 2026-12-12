# 在登记库里单独核验一条文本 API 路线

`probe` 适合确认一条已登记、已启用且资料范围为 `brief` 的文本 API 能否在本次请求中返回正确的短答案。它不会发送真实工单、图片、个人偏好或历史对话。CLI 和仅支持视觉的登记项无法使用此命令。模型目录、凭据就绪和实际推理分别核对。

## 先预览

```bash
D=.venv/bin/agent-dispatch
R=profiles/resources.local.json
DB=profiles/practice.sqlite3
"$D" --db "$DB" probe "$R" --route sample-01
"$D" --db "$DB" probe "$R" --route sample-01 --parallel 2
```

默认仅在本机核对登记、绑定与探测策略。预览不打开任务库，不查询余额，不发送推理请求。请核对回执中的 `requested_model`、`pool`、`provider`、`max_requests`、`max_output_tokens_each` 和 `timeout_each`。预览上限只表示本次允许尝试的最大范围。凭据、窗口、余额及其他任务占位在正式运行时重新检查。

## 显式执行

每次调用都会新建独立的合成工单，可能消耗真实账户额度。请先确认具体模型、池和消费上限。实际执行时使用对应的同一份任务库和同一条路线。下面两种方式选其一。

```bash
"$D" --db "$DB" probe "$R" --route sample-01 --execute
"$D" --db "$DB" probe "$R" --route sample-01 --parallel 2 --execute
```

默认一题，仅要求整数答案。`--parallel 2` 最多三题。先单发一题，通过精确 JSON 整数验收且未发现模型不符后，确认池中仍能安排两次并发尝试，再同时发两道不同的题。绑定本身的并发上限不足 2 或累计上限不足 3 时直接拒绝并发方案。时效额度、累计支出或其他在途任务也可能让第二阶段暂停。每道题使用独立的队列认领和记录，不重试、不跨池。每次请求输出限制取注册值与 128 中的较小值，超时取注册值与 30 秒中的较小值，已有监督不会被放宽。供应商侧计费和停止时刻仍须另行核实。

只允许受支持的内置 API 地址、MiMo Token Plan 中国指定地址和显式配置的标准 HTTP 回环地址。OpenRouter 仅允许严格的 `组织/模型:free` 格式。OpenCode 和 Agnes 的直连地址、其他未核准远程地址及非免费 OpenRouter 路线拒绝探测。命名后缀无法保证账户零扣费。回环网关也可能转发到收费服务，使用前请独立核对转发配置。

## 解释结果

- `samples` 按单发和并发阶段列出任务 ID、独立验收、耗时、用量与 `model_matches`。后者为 `null` 表示未拿到可核对的上游模型名。单笔输出通过但模型名不同会报告 `model_mismatch`，停止并发试验。回执不会复制上游原文、实际返回的模型标识或密钥。
- `observed_parallel=2` 仅表示两个本地认领区间重叠且两份答案均通过。没有观测到重叠时为 `overlap_not_observed`。观察区间不能证明上游同时执行，也无法测出账户最大并发，`account_parallel_limit` 保持未知。
- `elapsed_ns` 为本次调用总耗时，单题耗时分别保留。缺少任一实际尝试的总 Token 读数时，`total_tokens` 为 `null`。`measured_cost` 也保持未知。
- 上游明确返回错误状态时保留 `http_status`。连续两次 5xx 可触发原绑定的[短时暂停](06-routing.md)，不改变同池其他绑定的服务健康。
- `reason` 区分限流、认证、权限、窗口、预算、输出、模型不符和答案错误。`uncertain` 必须核对上游效果后再[核销](03-operations.md)。客户端断开无法证明对端已经停止。
- 探测工单保留在真实账户池和队列中，计入并发、累计预留及同池冷却。`decision.probe=true` 的样本在 `report`、有限调序、本地研究预览和节省比较中排除。原始请求只使用合成数据，禁止把它列入真实工程试点。

退出码 0 表示本次预览可用或要求的探测阶段通过。1 表示受阻、失败或未充分观测。2 表示登记、参数、资料范围或存储错误。

## 隔离复验

```bash
uv run --no-sync pytest -q tests/test_probe.py tests/test_evidence.py tests/test_feedback.py
```

测试使用模拟传输、临时数据库与本机回环 HTTP 服务，覆盖单发后并发、预算争抢、注册撤销、冷却、迟到回执、旧库兼容和统计隔离。没有执行真实供应商请求。
