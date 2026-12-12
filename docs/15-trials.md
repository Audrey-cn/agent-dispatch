# 按每份合格交付比较三种工作方式

`trial` 用于预先登记条件、逐条录入与复算。它不会启动模型、执行工单、改变路由或上传统计。

- A 由主模型独做。
- B 由宿主按旧流程逐项指定执行器。连续试点记为 `host_directed`，未测的人工时间保留 `null`。
- C 交给 Agent Dispatch，主模型承担协调和独立验收。

每批只比较一种来源。`real` 记录前瞻性的真实任务，`replay` 记录历史回放，`synthetic` 记录合成样例。标签由操作者声明。报告始终设置 `savings_verified=false`。即使满足挑战目标，20 组也只提供复盘线索，无法证明质量等价或真实订阅节省。

## 先跑一次样例

```bash
uv sync --locked
D=.venv/bin/agent-dispatch
"$D" trial plan examples/trial.json
"$D" trial report examples/trial.json
```

[样例](../examples/trial.json)排除了一个不可重放的任务，保留一组三方均通过的合成数据。A、B、C 的主模型用量分别填了 100、70、55。相对 A 的算术降幅为 0.45，同时 C 比 A 多计 2500 个人民币微单位和 1 次池消耗。预期 `decision=non_live_only`。这些数字均未通过模型实测。

## 逐条登记

1. 创建与样例相同结构的私有文件，`schema` 固定为 `agent-dispatch.trial/v1`。为本批选择 `cohort`、主模型可比单位 `main_unit`、三位大写币种列表 `currencies` 和各池别名到单位的映射 `pools`。用量无法对齐时保留未知，不能把不同型号的任意 Token 直接视为可比额度。
2. 按进入试点的时间排列 `cases`，连续纳入最多 20 个可回放的真实工程任务。保留失败项。每个案例要有唯一的 `id`。排除项仅填 `id` 和 `excluded`，原因可选 `non_replayable`、`privacy`、`irreversible`、`missing_baseline`、`contract_changed`、`other`。含排除项在内最多 200 条。
3. 对每个纳入项填写能力 `capability`、基线版本 `baseline`、完整任务书原始 UTF-8 字节的 `brief_sha256`、已审查授权范围的 `permissions_sha256` 和事先约定的 `acceptance_sha256`。使用精确答案时填预期正文摘要，JSON 验收填规范化条件摘要，人工复核填固定标准的摘要。显式继承会话或图片时另填 `context_sha256` 或 `vision_sha256`，分别对固定会话正文和完整规范化图片快照字符串计算摘要。所有摘要使用 64 位小写十六进制。填写 `arms: []` 作为结果起点。
4. 用 `trial plan FILE` 获取 `order` 与 `contract_sha256`。顺序随有效案例轮换为 ABC、BCA、CAB。每轮按同一基线和输入独立执行，各组不得查看其他组答案。真实外部动作只允许一组执行，其余用隔离替身。涉及视觉或意图的结果尽量采用盲评。合同摘要同时固定任务条件、单位、来源和顺序，修改任何一项需重新核实。它不能证明操作者实际遵循了声明的流程，也不具备签名防篡改能力。
5. 一组结果对应一个独立 JSON 对象，结构参见样例中 `arms` 的一项。按计划顺序填写 `arm` 和原合同摘要。用 `trial record FILE --case ID --arm ROW --output NEW_FILE` 追加，成功后使用新文件继续。每次只创建一个新文件，禁止覆盖。不需要分次录入时也可直接填写完整文件。
6. `trial report FILE` 要求全部纳入案例都有完整的三组结果。严禁只挑已通过工单。中途未填完时可运行 `trial plan FILE` 检查进度。计划和录入只检查文件，关联工单在生成报告时才读取。输入为不超过 2 MiB 的普通 UTF-8 JSON 文件，示例中的别名必须换为非敏感标识。不要填密钥、个人路径、任务原文和上游原始请求标识。

## 结果与成本

| 字段 | 含义 |
| --- | --- |
| `accepted`、`attempts` | 独立验收结论和实际执行尝试数，含失败与返工。引用 C 工单时由队列提供这两项 |
| `errors` | 严重遗漏 `severe_omission`、越权 `outside_scope`、重复外部效果 `duplicate_effect`，无严重错误时填空数组 |
| `takeover`、`repaired` | 是否发生主模型或人工接管，是否在交付后返修 |
| `effect` | 无外部动作时三组均为 `none`。有外部动作时填 `simulated`，真实批次中最多一组可标为 `real` |
| `within_budget` | 经核实是否遵守预定外部预算，未知填 `null` |
| `elapsed_ms`、`human_ms` | 端到端历时与人工介入时间，毫秒整数，未知填 `null` |
| `costs` | 按独立请求分行。每组最多 512 行，未测可用空数组。每行有匿名 `id` 和 `values` |

`values` 中的 `main` 使用整批统一的主模型单位。`cash_micros.CNY` 等按币种以百万分之一货币单位计。`pool.demo` 等按池别名及指定单位计。数值使用非负整数，未知为 `null` 或缺字段。明确没有开销才写 0。只要有一项请求的某个维度未知，该组对应维度的总量与单位成本保持未知。

记入失败、返工、缓存读写、复审和接管产生的实际消耗。服务已在总数中包含缓存读写时，不要重复累加。同一请求经 CLI 和网关报告两次，先核对统一成相同匿名 ID 和计量字段，只有完全一致的重复行会被合并。跨组重用 ID 或同 ID 数值冲突均拒绝。不同池、不同币种不会相加，不按并发余额差推算单次扣额。

## 关联本机队列的 C 组

将 C 的 `accepted` 和 `attempts` 替换为 `task_id`，保留其他字段。使用 `agent-dispatch --db FILE trial report INPUT` 读取已有私有队列。使用只读回滚日志数据库，不创建、不迁移，拒绝重复引用、合成探测工单、无尝试或尚未结束的工单。即使探测通过验收，也不会计入 C 组。核对能力、任务书、会话、图片和队列已知的验收摘要。环境权限和基线仍由操作者核实。

`queue_evidence` 单列各次执行的总开销、已观测 Token、尝试覆盖量与返回模型不符次数。没有固定答案或 JSON 条件时 `criterion_matched=false`，需独立核实人工标准。执行器用量不能代表主模型协调开销、端到端耗时或账单。缺少这些数据时请在成本行中保留未知。报告不回显工单 ID、正文或凭据。

## 怎样读结果

- `arms` 分别统计首轮通过、合格交付、失败、尝试、接管和返修。首轮通过要求一次尝试即合格，没有接管或返修。带严重错误的交付按失败计。`stop_capabilities` 列出应暂停自动派工的类别，`regressions` 列出 A 或 B 通过而 C 失败的案例。暂停是复盘建议，程序不修改配置。
- `metrics` 各项保留总量 `total`、已知小计 `known_total` 和缺项案例比例 `missing_ratio`。每份合格交付的 `per_accepted` 将该组全部尝试的消耗除以合格数，缺失数据或没有合格结果时为 `null`。`pairs` 另算两组共同通过案例的总量差，用 C 减 A 和 C 减 B。
- `relative_main_reduction` 根据 A、C 每份合格交付的主模型可比用量计算。A 的分母为零或缺少完整用量时不算降幅。单看降幅会掩盖严重失误、人工介入和其他池支出。
- 先处理任何严重错误和质量回退。真实样本不足 20 组、预算未核实、用量和计时缺失或返回模型不符时不推荐进入下一轮。相对 A 的挑战目标为 40%，还要求 C 比 B 降低单位主模型用量或单位端到端历时。`review_pilot` 仅建议人工复盘，不授权扩大自动派工。

## 离线复跑 20 组队列关联演练

在源码仓库运行，第二条额外向 C 注入四种预设故障。可加 `--output` 和一个新文件名，另存脱敏后的完整报告。演练会自动清理临时队列和记录文件。

```bash
uv run --no-sync python integrations/trial_rehearsal.py
uv run --no-sync python integrations/trial_rehearsal.py --inject
uv run --no-sync pytest -q tests/test_trial_rehearsal.py
```

[演练脚本](../integrations/trial_rehearsal.py)取[压力测试](19-stress.md)的前 20 个源码模块，先用语法树固定验收清单，再按 ABC、BCA、CAB 顺序轮换。A 在进程内提取，B 另起本地 CLI 模拟手工派发，C 通过派工队列和回环服务执行。60 条结果逐条录入，C 的验收和尝试次数按工单 ID 从原队列只读复算。

正常演练三组各通过 20 项。故障演练中，C 有 1 项返工后通过，1 项二次错误，1 项未获重试许可，1 项丢回执后核销，最终通过 17 项，报告提示复盘 3 项回退。两次均为 `synthetic`。只测本机运行耗时，包含 B 的进程启动和 C 的回环等待。未测主模型、现金、池耗和人工介入均保留未知。不得据此估算生产节省或记入 20 组正式工程试点。
