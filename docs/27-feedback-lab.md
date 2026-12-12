# 可独立移植的反馈与研究模块

Agent Dispatch 0.3.0 内置 [Feedback Lab 0.1.0](../modules/feedback-lab/README.md)。用户可以完全关闭研究。维护者也能单独复用评审能力，无需读取任何用户任务库。

| 环节 | 输入和结果 | 不能做的事 |
| --- | --- | --- |
| 收集 | 本应用、项目和任务库内主动同意后的新记录，生成本机分档 | 不回填旧数据，不接受配置包要求采集新字段 |
| 选题 | 同一公开问题、声明与周期下的定长字段报告，输出是否值得调查 | 不能把报告数当作人数，不能据此改路由或发布 |
| 研究 | 预先确定检查规范、样本、基线和独立留出集，复算候选版本的质量、代价和耗时 | 缺测保持未知，禁止用贡献报告代替配对实验 |
| 反哺 | 将计划、评估证据与实际候选字节绑定，供人工复审和可选的签名前复核 | 模块没有私钥，不能发布、自动激活或提升权限 |

## 用户选择与撤回

首次在完整交互终端运行 `init` 或 `status` 会展示声明。只有输入 `y` 或 `yes` 才同意，直接回车拒绝。用户已经选择后，常规更新只显示状态。已同意的用途、版本或声明改变时先停用并清除待导出内容，再在交互入口询问。拒绝后保持关闭，可主动修改。服务、MCP、管道和后台工作进程没有代替用户同意的入口。

```bash
D=.venv/bin/agent-dispatch
"$D" research status
"$D" research consent
"$D" research disable
```

三条命令分别查看、交互选择、撤回。使用非默认项目时，对所有命令传入同样的全局参数 `--project DIR --db FILE`。研究授权存放在操作者的私有配置目录 `research/consent.sqlite3`，可用 `AGENT_DISPATCH_CONFIG_DIR` 指定绝对路径。它独立于项目配置、模板订阅与策略备份。不要在设备间同步授权文件。

- `AGENT_DISPATCH_RESEARCH=off` 对当前进程禁用研究和提示，不清除先前选择。持久撤回使用 `research disable`，同时清空该范围未交付的报告。旧标记随工单保留，再次授权后不可复用。已经导出的文件需要自行管理。
- 默认安装包含组件。去掉 `modules/feedback-lab` 后独立构建宿主，也可以运行普通派工。组件缺失时 `research status` 显示 `unavailable`。若要撤回已保存的同意，应在移除组件前执行，或恢复组件后立即执行。
- 不启动后台发送服务，不向网络上报数据。分档仍可能泄露群体特征。未来如增加接收方、字段或传输方式，应单独审查保留和删除规则并重新征得同意。

## 本机反馈

当前仅研究“首次自动验收通过比例”。范围是项目 CLI、项目 MCP 和批次新建的本地工具工单，以及只发任务说明且预设验收的直连 API 工单。排除探测、会话继承、视觉和外部 CLI。每个任务按首次尝试开始时间归期，只有在周期结束前自动以 `verified` 验收才计为命中。人工批准、重试成功或截止时未完成均不计为首次自动通过。授权库繁忙时跳过标记，可能漏样。该比例不能直接估算总体质量、节省额或某模板的因果效果。

```bash
"$D" research preview
"$D" research stage
"$D" research pending
"$D" research export --if-sha256 SHA --output report.json
```

核对 `pending` 的实际内容后将 `SHA` 替换为返回的摘要。每七天一个固定周期，边界为 UTC 星期四零时。只计算最近结束且全程已同意的周期，首次开启可能需要等待接近两周。少于 20 条不出报告，去重后最多稳定抽取 50 条。任一侧少于 5 条则隐藏比例。每个应用每个本地授权库每期最多封存一份，跨项目共享此上限。预览不占用名额。

报告只含公开问题与声明摘要、周期、样本量区间、比例档和一次性随机编号等规定字段。导出不覆盖文件，只能取件一次，取出后写盘失败也不会自动补发。下一个周期开始即不能再取，读取待交接内容时清理过期字节。详见[授权与暂存](../modules/feedback-lab/CONSENT.md)。

原有 `feedback-preview` 仍只供查看本机历史或主动指定的 Mirage 文件。历史统计没有新协议的同意记录和采样条件，不进入新导出路径。Mirage 自身的用户界面与数据源还未接入此模块。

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
