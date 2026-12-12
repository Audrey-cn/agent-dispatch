# 可独立移植的反馈与研究模块

Agent Dispatch 0.10.0rc1 内置 [Feedback Lab 0.3.0](../modules/feedback-lab/README.md)。研究默认关闭。用户同意后可以在本机预览六个固定指标，每期只选择其中一项手动导出。维护者也能单独复用评审能力，无需读取任何用户任务库。

| 环节 | 输入和结果 | 不能做的事 |
| --- | --- | --- |
| 收集 | 本应用、项目和任务库内主动同意后的新记录，生成本机分档 | 不回填旧数据，不接受配置包要求采集新字段 |
| 选题 | 同一公开问题、声明与周期下的定长字段报告，输出是否值得调查 | 不能把报告数当作人数，不能据此改路由或发布 |
| 研究 | 预先确定检查规范、样本、基线和独立留出集，复算候选版本的质量、代价和耗时 | 缺测保持未知，禁止用贡献报告代替配对实验 |
| 反哺 | 将计划、评估证据与实际候选字节绑定，供人工复审和可选的签名前复核 | 模块没有私钥，不能发布、自动激活或提升权限 |

## 用户选择与撤回

首次在完整交互终端运行 `init` 或 `status` 会展示声明。只有输入 `y` 或 `yes` 才同意，直接回车拒绝。用户已经选择后，常规更新只显示状态。已同意的问题清单、研究修订号或声明改变时先停用并清除待导出内容，再在交互入口询问。拒绝后保持关闭，可主动修改。服务、MCP、管道和后台工作进程没有代替用户同意的入口。

```bash
D=.venv/bin/agent-dispatch
"$D" research metrics
"$D" research status
"$D" research consent
```

`metrics` 列出问题、声明、修订号和导出上限，不读取工单。`research status` 查看本项目选择，`research consent` 在终端交互选择。使用非默认项目时，对所有命令传入同样的全局参数 `--project DIR --db FILE`。研究授权存放在操作者的私有配置目录 `research/consent.sqlite3`，可用 `AGENT_DISPATCH_CONFIG_DIR` 指定绝对路径。它独立于项目配置、模板订阅与策略备份。不要在设备间同步授权文件。

**从 0.9 升级**时，旧版单一问题的授权不覆盖第 2 版声明。系统首次核对新声明时会把原有同意置为 `renewal_required`，清空该范围待导出内容，等待用户重新确认。已经拒绝的用户保持关闭。新授权只覆盖之后创建的合格工单。已导出的第 1 版报告仍可[分开汇总](#维护者怎样接收首批报告)。

- `AGENT_DISPATCH_RESEARCH=off` 对当前进程禁用研究和提示，不清除先前选择。持久撤回使用 `research disable`，同时清空该范围未交付的报告。旧标记随工单保留，再次授权后不可复用。已经导出的文件需要自行管理。
- 默认安装包含组件。去掉 `modules/feedback-lab` 后独立构建宿主，也可以运行普通派工。组件缺失时 `research status` 显示 `unavailable`。若要撤回已保存的同意，应在移除组件前执行，或恢复组件后立即执行。
- 不启动后台发送服务，不向网络上报数据。分档仍可能泄露群体特征。未来如增加接收方、字段或传输方式，应单独审查保留和删除规则并重新征得同意。

## 第一天怎样确认已经开始

选择同意后，照常交付有实际用途的任务。无需启动单独服务。用 `agent-dispatch research progress` 查看本机进度，交互式 `status` 也会通过标准错误给出提示，脚本读取的标准输出仍为 JSON。演示、路线预览、未开始执行的工单、同键重连不增加样本。不要为凑数重复提交。

| 进度项 | 如何理解 |
| --- | --- |
| `state` | 仅 `enabled` 读取当前授权范围。未启用可用交互式 `research consent` 选择 |
| `current` | 本期符合条件的首次尝试数，最多显示 20，`remaining` 显示离 20 还差几单。只看是否开始记数，未披露通过数 |
| `current.full_consent` | 若为假，说明这一期中途开始授权，当前记录无法拼进下期报告 |
| `first_full_start`、`first_preview_at` | 首个完整周的开始与结束，Unix 秒。中文摘要标明 UTC 时间 |
| `report_state` | 完整周期尚未结束、样本不足、可预览、待导出或名额已用。名额已用时不能另起项目重复贡献 |
| `closed` | 仅在上一完整周期可评估且名额未占用时返回上期进度，和当前期分别统计 |

例如在北京时间 2026 年 12 月 12 日同意，当日可看到合格任务的进度。第一份完整周报只计算 12 月 17 日 08:00 至 12 月 24 日 08:00 之前开始的首单。最早在 12 月 24 日 08:00 后预览，满足门槛才可封存。已封存报告须在 12 月 31 日 08:00 前取出。进度和报告都是本机数据，获准导出仍不等于获准上传。

## 本机反馈

范围包括项目 CLI、项目 MCP 和批次新建的本地工具工单，以及只发任务说明且预设验收的直连 API 工单。自动优化、工作流和组合派工里的首个合格 API 执行阶段同样计入。串行计划的每个独立部分按自己的原单计算。排除探测、会话继承、视觉、外部 CLI、单独的返工和接管阶段。主模型保留的任务没有外部首单。授权库繁忙时跳过标记，可能漏样，历史工单不追补。

六个问题共用同一批样本。每张合格工单按**首次尝试的开始时间**归期，未完成的工单也在分母内。下表各项分别统计占全部抽样工单的比例。自动通过要求在周期结束前取得 `accepted` 与 `verified`，人工批准不计入。

| `--metric` | 一张工单何时计入分子 |
| --- | --- |
| `first-auto-verified`（默认） | 首次尝试直接自动通过，未使用本地 JSON 修复 |
| `format-recovered` | 首次尝试经过预先授权的[本地 JSON 修复](54-json-repair.md)，再按原合同自动通过 |
| `retry-recovered` | 同单第二次尝试在本期内自动通过。组合计划另建的返工单不计入 |
| `output-rejected` | 首次尝试在本期内记录为产物缺失、输出截断、摘要不符或验收检查失败 |
| `execution-stalled` | 首次尝试在本期内触发无进展超时或思考超限，队列记录本地中止事件 |
| `service-failure` | 首次尝试在本期内遇到限流或 HTTP 5xx 服务端错误 |

一次交付被拒后同单重试通过，可同时命中 `output-rejected` 和 `retry-recovered`，各档比例不能相加。空转按本地中止时间统计，即使上游执行、扣额或工具效果尚未核实，也保留该次触发记录。跨期核对不改变原期的触发事实，也不能据此认定上游已停止或允许重发。分档仅用于选题，无法直接证明总体质量、节省额或模板改动的因果效果。

例如要调查交付格式问题，可以先比较两项预览，再只封存其中一项。

```bash
"$D" research preview --metric output-rejected
"$D" research preview --metric format-recovered
"$D" research stage --metric format-recovered
"$D" research pending
"$D" research export --if-sha256 SHA --output report.json
```

核对 `pending` 的实际问题、分档和周期后将 `SHA` 替换为返回的摘要。`preview` 和 `stage` 各自省略 `--metric` 时都使用默认问题，预览不会改变封存选项。每七天一个固定周期，边界为 UTC 星期四零时。只计算最近结束且全程已同意的周期，首次开启可能需要等待接近两周。少于 20 条不出报告，去重后最多稳定抽取 50 条。命中或未命中少于 5 条则隐藏比例。

**同一安装的授权库中，一个应用每期最多封存一份**，所有项目、任务库和问题共享此上限。预览不占名额。待导出期间，在原项目和任务库中对同一问题再次执行 `stage` 会返回原报告，换问题封存会收到 `different_metric_pending`。导出或撤回后不会退还当期名额。

报告只含公开问题与声明摘要、周期、样本量区间、比例档和一次性随机编号等规定字段。导出不覆盖文件，只能取件一次，取出后写盘失败也不会自动补发。下一个周期开始即不能再取，读取待交接内容时清理过期字节。详见[授权与暂存](../modules/feedback-lab/CONSENT.md)。

原有 `feedback-preview` 仍只供查看本机历史或主动指定的 Mirage 文件。历史统计没有新协议的同意记录和采样条件，不进入新导出路径。Mirage 自身的用户界面与数据源还未接入此模块。

## 维护者怎样接收首批报告

用户核对报告并手动交接后，维护者可在仓库和同步目录之外建立一个权限为 0700 的私有目录。原始导出件不要重新排版或添加换行。每个问题、声明与周期使用一个收件文件。

```bash
mkdir -m 700 private-research
agent-dispatch research inbox private-research/week.inbox report-a.json report-b.json
agent-dispatch research inbox private-research/week.inbox report-c.json report-b.json
agent-dispatch research inbox private-research/week.inbox
```

前两条收件命令会对重复的同一份 B 报告去重，最后一条只读查看。批内或跨批同号异文、混期、非规范输入会拒绝整批。收件仅保存周期内的去重摘要和分档，不保存编号原文、文件名或任务。持有原件者可能比对摘要，访问需受限。详见[保管限制](../modules/feedback-lab/INBOX.md)。

以上示例处理第 2 版默认问题。其他问题在 `inbox` 写入、查看和 `summarize` 时都要指定同一个 `--metric`。Agent Dispatch 0.9 使用 Feedback Lab 0.2.0 的第 1 版单项问题“首次自动验收通过比例”。历史报告仅通过这两个维护命令的 `--legacy` 选项读取，限 `first-auto-verified`。即使指标名相同，两版报告也须分别收件和汇总，旧授权不会因此恢复。

```bash
"$D" research inbox --metric format-recovered private-research/format.inbox report.json
"$D" research inbox --metric format-recovered private-research/format.inbox
"$D" research summarize --metric format-recovered report.json
"$D" research inbox --legacy private-research/legacy.inbox old-report.json
"$D" research summarize --legacy old-report.json
```

首批不足 20 份时可以确认新增与重复数，不公布分布。20 单是某项目生成一份报告的最低要求，20 份报告是维护者查看分布的最低要求，20 对独立样本才是后续发布评审最低数量。三个门槛不可相互替代。小团队可用独立合成样本排查问题，不能重复提交自己的报告凑数。

## 维护者研究和反哺

```bash
"$D" research summarize reports/*.json
"$D" research evaluate modules/feedback-lab/examples/review.json
"$D" research evaluate evidence.json
"$D" research review-pack evidence.json --pack starter.json --if-plan PLAN
```

1. `summarize` 每次最多处理 4,096 份本机文件。相同编号的重复报告仅计一次，同号异文、未知字段、跨周期或声明不符会拒绝。至少 20 个不同编号才能输出 `investigate_only`。编号不能证明来源独立，输入须保持导出时的原始字节。
2. 示例评估只含合成数据，应当输出 `insufficient_evidence` 并返回 1。真实研究应由维护者另行制定并批准计划，记录样本清单、检查器、用量单位、范围和独立证据。按[评审协议](../modules/feedback-lab/REVIEW.md)生成 `evidence.json`。现有[三组试点](25-study.md)仍沿用原口径，无法自动变成合格留出证据。
3. 至少 20 对、最多 1,024 对。核对隐私、权限、实际效果与逐项质量，检查含失败与返工的单位成功成本和时间，以及两侧都通过的同组任务。任一质量回退即拦截。证据齐全且无阻断时返回 `eligible_for_review`，仍需人工核对样本独立性、来源真实性和实际收益。
4. 用事先独立批准的计划摘要替换 `PLAN`。`review-pack` 复算评估，并核对实际 `starter` 候选文件，拒绝存在跳过项或未评估扩展的包。回执包含候选、计划和证据摘要，`signed` 与 `activated` 均为假。

通过人工复审后，可在[原离线签名命令](10-stable.md)中**同时**增加 `--review-evidence evidence.json --if-plan PLAN --if-evidence EVIDENCE_SHA`。此路径会在读私钥前复算证据，签名使用复核过的同一份字节。兼容原有不带三项参数的签发流程。需要强制评审的团队须在控制私钥的发布流程强制使用这三项参数。客户端验签、更新确认和撤回策略不变。

## 独立提取

复制 `modules/feedback-lab/` 整个目录，在新目录执行以下命令。无需复制 Dispatch 的任务、配置、模板或签名代码。

```bash
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python .
.venv/bin/python -I examples/portable.py
node examples/review.mjs .venv/bin/python
```

Python 示例在临时目录模拟两个应用和 20 份报告，Node 示例通过标准输入调用评审，验证不合格样本会停在研究阶段。其他应用只需固定研究问题、接入本地选择界面、实现只读观察来源，并决定如何处理评审回执。当前跨语言子进程接口覆盖评审与核验。更多内容见[独立接入指南](../modules/feedback-lab/README.md)和 [ADR 0013](decisions/0013-portable-research.md)。
