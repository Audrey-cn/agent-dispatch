# 用本机工单判断同池模型适合做什么

已有派工历史时，先用 `profiles` 看同一任务类型的实际交付记录。它能解释某条路线为什么排在前面、还有几张工单可作质量判断、是否因为待核实或预算问题暂停。默认保留项目的静态顺序，显式启用后才把建议用于新单。照片理解、抽取和写作等任务分别统计。

## 预览、启用和恢复

下面用虚构配置演示。新项目的样本数为零。沿用已有项目时，跳过初始化，让 `P` 指向该项目，按原设置指定同一个 `--db`。

```bash
D=.venv/bin/agent-dispatch
P=$(mktemp -d)
"$D" --project "$P" init --provider deepseek --pool demo --prefix sample \
  --type extract --model model-a --model model-b --key-env EXAMPLE_KEY
"$D" --project "$P" profiles --type extract
"$D" --project "$P" profiles --type extract --adaptive
"$D" --project "$P" profiles --type extract --route sample-02 --no-adaptive
"$D" --project "$P" profiles --type count
```

`profiles` 不启动模型、联网、创建工单、消耗尝试数或改变项目偏好。与 `status` 一样，打开队列可能初始化数据库、升级旧库或记录过期窗口已关闭。示例未配置真实凭据时，外部候选会显示 `blocked_by=missing_credential`。预览成功的退出码为 0。没有可用候选时 `selected=null`，历史仍可查看。未授权的类型、与已固定路线冲突等请求返回 2。

项目级开关对后续选路生效。第一条启用，第二条恢复静态顺序。已有任务、重试和同一幂等键继续使用建单时的路线。固定路线永远不参与与其他路线的竞争。

```bash
"$D" --project "$P" init --add --adaptive
"$D" --project "$P" init --add --no-adaptive
```

## 读懂选择结果

`agent-dispatch.profiles/v1` 中的 `configured_adaptive` 是项目设置，`adaptive` 是本次预览的实际开关。只在 `profiles` 后加 `--adaptive` 或 `--no-adaptive` 可以先模拟两种情况。`default` 是静态首选，`suggested` 是应用建议后的首选，`selected` 是本次预览实际会选的路线。选择前先核对授权范围、能力、绑定、凭据、额度池、预算、并发和冷却。执行时重新检查。任何建议都不能放宽这些条件。

`profiles` 数组先列可用路线，后列同一授权范围内暂不可用的路线。每行有登记的模型 ID、原优先级 `priority`、建议优先级 `suggested_priority`、中文 `explanation` 和稳定的 `advice.reason`。阅读历史时先看 `blocked_by`。即使历史很好，当前被挡住的路线仍不会入选。`diagnostics` 给出已知故障次数和静态排查建议。

| 证据 | 读取方式 |
| --- | --- |
| `tasks`、`attempts`、`unresolved` | 工单数、含返工的尝试数、仍在运行或等待复核和核销的工单数 |
| `identity` | 上游回报模型的尝试数及与请求不符的次数。只展示本机登记的模型名，不复述上游原始字符串 |
| `quality.samples` | 已结且未取消，最终自动验收通过或首轮有明确验收失败的工单。首轮内容错误、空交付、结构检查失败或截断等都可能形成负样本 |
| `quality.first_verified_bps` | 首轮自动验收通过数除以上述样本数，以万分数向下取整。没有可判定样本时为 `null` |
| `quality.verified_after_retry` | 返工后自动验收通过的工单数。返工成功仍保留首轮失误 |
| `quality.manual_approved`、`manual_rejected`、`technical_failures`、`cancelled` | 分开记录人工通过、人工拒收、技术失败和取消。人工确认不会增加自动通过数。技术故障仍保留实际消耗 |
| `cost.elapsed_samples`、`elapsed_ns`、`task_execution_p95_ns` | 已测耗时的尝试数、累计执行耗时和工单执行耗时的第 95 百分位。每单先把各次执行耗时相加，再按升序取第 `ceil(0.95 × 工单数)` 项。缺测或仍有未结工单时百分位为 `null`。不含排队和人工复核 |
| `cost.total_token_samples`、`observed_total_tokens`、`total_tokens` | 有有效总用量的尝试数、已知小计和全量。缺项时不补零。CLI 内部实际调用量未知，只有本机确定性工具可直接按零计 |
| `cost.tokens_per_accepted`、`measured_cost` | 全部已知尝试总量除以最终已接受的工单数，含人工通过。无接受、尚未结清或缺测时为 `null`。实际金额始终未知 |

## 排序和证据边界

每次读取同库最近 200 张有尝试的非探测工单，保留每张工单的全部尝试。按任务类型、池、路线、执行器种类和完整绑定摘要匹配，再核对请求模型。绑定变化后重新积累。相同绑定混入不同请求模型时冻结归因。更换同名模型背后的服务版本、任务难度变化等不会自动识别。多次提交相同内容也不能证明模型在其他任务上的水平。

- 至少 5 张可判定工单，全部首轮自动通过才建议优先一档。首轮自动通过率低于 80% 时建议后移一档。介于两者之间或样本不足时保持原优先级。每次以静态值重算，同分按原优先级和路线 ID 排序。
- 有未结工单、回报模型不符或 API 未回报模型时暂停调序。CLI 未报告实际模型时只能依据当前执行器绑定的独立验收结果判断交付能力。发生技术失败、人工拒收或耗时缺测时不建议优先。取消不作成功样本。
- 例如原优先级为 1 和 2，前者五单都经返工通过，后者五单均首轮通过，则建议值分别为 2 和 1。静态模式仍选前者，开启调序后新单才优先后者。仅后者达标而前者没有历史时，两者建议值都是 1，原先优先的路线仍排在前面。
- [历史报告](06-routing.md#4-理解额度和统计)中的 `advice` 延续包含人工验收的旧统计口径。`verification` 单列自动核验信号。`profiles` 和实际调序只使用更严格的自动核验依据。[委派判断](23-delegation.md)也要求足够样本及至少一次自动通过，并单独核对外部预算和预计主模型消耗。质量调序不会把低价当作质量证据。
- 画像在本机按需计算，不生成可执行规则。输出含路线别名、模型名和用量，按私有资料保管。没有上传、跨机汇总、自动补测或探测。收益仍需[配对评估](15-trials.md)。

用 `uv run --no-sync pytest -q tests/test_model_profiles.py tests/test_delegation.py tests/test_batch_policy.py` 复核。测试使用隔离队列与虚构回执，无需真实凭据。
