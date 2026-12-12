# Feedback Lab 0.3.0

可独立复制的 Python 3.11+ 组件。只使用标准库，运行时无需原宿主、服务器、模型、网络或签名密钥。把这个目录整体移到另一个仓库就能构建、安装、试跑和测试。没有后台进程或自动上传入口。

## 试用

在本目录内创建隔离环境。下面使用 POSIX 路径，Windows 可改用环境中的 `Scripts/python.exe`。

```bash
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python .
.venv/bin/python -I examples/portable.py
.venv/bin/python -I -m feedback_lab evaluate < examples/review.json
```

示例只使用临时目录和虚构观察。`portable.py` 演示 20 份周报去重、两款产品分别授权和证据不足时停止发布。`evaluate` 返回 `insufficient_evidence`，退出码 1 符合预期。附带 wheel 的使用者也可以直接安装 `feedback_lab-0.3.0-py3-none-any.whl`，无需在本地构建。

## 可拔插接口

| 目的 | 接口 | 接入方负责 |
| --- | --- | --- |
| 用户选择 | `Question`、`Lab.status()`、`Lab.choose(enabled=...)` | 固定公开用途、应用与项目范围，展示实际声明。缺省关闭，用户明确同意才开启 |
| 提供本机观测 | `Source(window) → Iterable[Observation]` | 创建事件时固定授权代次，按项目与周期只读，为所选问题提供可复核的布尔值 |
| 本机进度 | `Lab.progress(source)` | 只显示当期去重样本向门槛的进度和交接状态。首个不完整周期不可导出，进度没有成功数或比例 |
| [跨批收件](INBOX.md) | `inbox.ingest`、`inbox.inspect` | 为同一问题、声明和周期指定一个私有文件，核对来源和手动交接授权 |
| 预览与交接 | `Lab.preview`、`stage`、`pending`、`take` | 仅接受获准的输出目的。交接前复核摘要。保管交出后的副本 |
| 研究选题 | `summarize(question, reports)` | 审核报告来源和适用范围，不能把报告数量当作用户数量 |
| 独立评估 | `evaluate(evidence)`、`verify_review(...)` | 预先批准计划、审查原始证据、核验独立留出和版本，评估结束后决定是否发布 |
| 非 Python 宿主 | `python -I -m feedback_lab evaluate` 或 `verify` | 通过标准输入传入一个评估对象，验证返回协议和退出码 |

[双应用完整示例](EXAMPLE.md) · [隐私授权与暂存](CONSENT.md) · [成对评审协议](REVIEW.md)

### 换一个产品要写什么

1. 选择固定的产品与研究问题，使用简短的公开标识。不得来自用户名、模型输出、路由名称或用户配置。声明只包含统一的公开文字，声明摘要将随报告交付。用途、指标含义、接收方式变化时必须提升修订号并重新获得许可。
2. 为一个安装选择一个私有授权文件。调用方将本地项目范围转换为 64 位小写十六进制摘要。这个范围、原始事件键、授权代次都不出现在报告中。不要同步授权库。
3. 实现一个只读函数或可调用类，按传入范围和授权代次返回本地观察。示例见 [portable.py](examples/portable.py)。每条记录的 `hit` 必须明确为布尔值。无法确定的记录按预先公开的口径处理，禁止将缺测伪造为已测的零成本。
4. 选择如何处理合格候选。可交给本地人工审批、内部签名工具或另一个受控发布系统。模块不会修改宿主的模板、账户、权限和预算。

```python
from pathlib import Path

from feedback_lab.contribution import Lab, Question

question = Question("sample-editor", "first-save-ok", 1, "汇总首次保存成功的比例，仅供本机导出。")
lab = Lab(Path("private/choices.sqlite3"), question, "a" * 64)
assert not lab.status()["enabled"]  # 新目录中，查看状态不创建授权文件
```

### 同一声明下选择一个问题

0.3.0 增加仅限关键字的 `metrics` 参数。省略它会沿用 0.2.0 的单项问题及原政策摘要。要让用户在多个问题之间选择，宿主须在征得同意前固定并公开问题清单。下面的两个问题共用一份授权，每期最多交接其中一份报告。

```python
from dataclasses import replace

metrics = ("first-save-ok", "save-recovered")
notice = (
    "可选研究首次保存成功和重试后保存成功的比例，仅标记同意后的新记录。"
    "每周可在本机预览两项分档，下一周内手动导出一项，不自动上传。"
    "在设置中关闭可撤回授权并清空待导出内容。已导出的副本请自行管理。"
)
first = Question("sample-editor", metrics[0], 2, notice, metrics=metrics)
retry = replace(first, metric=metrics[1])
assert first.grant_policy == retry.grant_policy
assert first.policy != retry.policy
```

- `metrics` 须是最多 8 个不重复公开标识组成的元组。非空时必须包含当前 `metric`。更换 `metric` 保留原元组及顺序，切换问题无需再次授权。单项改为多项时须重新获得同意。
- 每个问题用同一个授权库和作用域构造 `Lab`。宿主按当前 `metric` 选择对应的只读来源，`Source` 只接收时间窗。若要比较同一批记录，应保持各问题的纳入条件、事件键和发生时间一致，仅改变 `hit` 判定。不同问题的命中可以重叠。
- 可以分别调用 `preview`。只有用户选定一项后才调用对应的 `stage`。同一授权下，`pending` 和 `take` 可识别清单内已封存的问题，交接前要向用户展示报告实际的 `metric` 和摘要。收件与汇总时须用与该报告一致的 `Question`。

Agent Dispatch 的第 2 版声明提供六项选择，分别统计首次直接通过、本地 JSON 修复通过、同单重试恢复、首次交付被拒、执行中止和服务故障。中止按首次尝试在当期触发的本地事件统计，上游是否仍在执行或扣额可能尚未核实。指标含义和历史报告的 `--legacy` 读取方式由宿主定义，独立模块不读取调度队列。

### 首日进度与完整周期

`Lab.progress(source)` 的结果只留本机，时间为 Unix 秒。未授权时不读取来源，已授权时按 `epoch`、范围和起止时间过滤。当前窗可能只有一部分，来源须按窗口提供首次尝试。重复编号只计一次，矛盾记录拒绝。进度计数到 20 为止，不提供命中数。估计可用时间是第一个完整周期的结束时间，不能保证样本足够。查询不会预留名额或导出。

- `current.full_consent` 为假表示当前窗仅用于查看本机采集是否运转。首个完整窗从 `first_full_start` 开始，直到 `first_preview_at` 才能检查。
- `report_state` 取 `no_complete_period`、`insufficient_sample`、`ready`、`pending` 或 `period_used`。有完整窗且尚未占位时，`closed` 显示已结束周期的门槛进度。没有达到门槛不得手动拼接前后周期。
- 同一安装库内，同一应用的所有项目和问题共用每期一个名额。其他项目封存周报后，本项目只能看到名额已使用。最终以封存和交接时的授权校验为准。进度回执不能作为贡献输入。

### 统计和解释

`preview` 返回最近已结束的完整授权周期。周期锚定 Unix 纪元，每七天一段。按本地事件键去重，同一键出现冲突会拒收。最多检查 100,000 条输入，按本次授权的随机密钥稳定抽取至多 50 条。少于 20 条不出报告。命中或未命中少于 5 条时比例为 `suppressed`，其余按 20 个百分点分档。

`stage` 生成一次性随机编号并返回固定报告及其摘要。`pending` 用于进程重启后查看原报告。`take(expected_sha256=...)` 只允许取件一次，返回规范 JSON 字节。取件后的保存、删除、传输和访问控制由宿主负责。接收端用原字节验证，勿重新排版或加入末尾换行。

`summarize` 每次只接受一个问题、同一公开声明摘要和周期，最多 4,096 份。相同随机编号的相同内容去重，同号异文、未知字段和不规范编码拒绝。少于 20 个不同报告不展示分布，其他情况下只给分档的报告占比，可能全部被隐藏。`investigate_only` 只表示可以调查。分档不保证匿名性，随机编号不能证明来源真实，重复导入另一批文件也不会跨批自动去重。

### 非 Python 宿主

```bash
node examples/review.mjs .venv/bin/python
.venv/bin/python -I -m feedback_lab verify --candidate-sha256 CANDIDATE --plan-sha256 PLAN < evidence.json
```

替换两个占位符为通过可信渠道获得的摘要。标准输入最多 1 MiB。`evaluate` 返回 0 表示可交由人工审查，1 表示存在阻断项或证据不足。非法输入、`verify` 核对失败均为 2。不要将子进程退出码单独作为发布依据。Node 示例只依赖系统 Node、Python 与本包，演示评审接口。用户选择和采集接入由各应用单独实现。

## 独立开发

```bash
uv build --wheel
uv pip install --python .venv/bin/python pytest
.venv/bin/python -I -m pytest -q tests
```

请勿在同一解释器里重复安装已经内嵌该包的宿主和单独的 wheel。已部署的宿主应使用各自隔离的环境。
