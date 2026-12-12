<p align="center">
  <img src="docs/assets/dispatch.jpg" alt="Agent Dispatch" width="100%">
</p>

<h3 align="center">给你的 Agent 配一位超级调度员</h3>

<p align="center">
  主模型定目标和验收标准。Agent Dispatch 在预算内派工，核对结果，记录 Token 用量。<br>
  本地工具 · 模型 API · Agent CLI
</p>

<p align="center">
  <a href="#三步上手"><strong>三步上手</strong></a> · <a href="#自动派工">自动派工</a> · <a href="#实测账单">实测账单</a> · <a href="docs/04-mcp.md">MCP</a> · <a href="docs/README.md">文档</a>
</p>

## 三步上手

**01　安装。** 准备 Python 3.11+ 和 [uv](https://github.com/astral-sh/uv)。以下示例在终端运行，无需模型账号或 API Key。

```bash
git clone https://github.com/Audrey-cn/agent-dispatch.git
cd agent-dispatch
uv sync --locked --extra mcp
```

**02　试着骗过调度器。** 让执行器统计四条记录里有几条 `error`。第一次，它声称成功，却没有交出答案。

```bash
uv run --no-sync agent-dispatch demo --scenario recover
```

<picture>
  <source media="(max-width: 540px)" srcset="docs/assets/recover-small.svg">
  <img src="docs/assets/recover.svg" alt="本机恢复演示。首次缺少产物被拒收，允许重试后第二次通过，未调用模型。" width="100%">
</picture>

两次尝试的 `reported_success` 都是 `true`。只有第二次交回了正确答案 `"2"`，工单才变为 `accepted`。这道题允许安全重放。遇到外部操作结果不明的情况，调度器会停下来等你[核对原单](docs/11-supervision.md)。

**03　派一份自己的任务。** 初始化默认只启用本地工具。首次交互时，研究选项直接回车即可关闭。

```bash
uv run --no-sync agent-dispatch init
printf '{"b":2,"a":1}' | uv run --no-sync agent-dispatch ask --type json --key first-json
uv run --no-sync agent-dispatch tokens --today
```

结果是 `{"a":1,"b":2}`。用相同任务键再提交相同输入，就能取回原单。试着再查一次用量，执行次数仍为 **1**，模型消耗为 **0 Token**。

## 自动派工

给主模型一份工程任务时，可以把 JSON 整理留在本机，把允许外发的文本交给符合条件的模型，把难以独立验收的判断留给主模型。

| 你想做什么 | 从这里开始 |
| --- | --- |
| 接入常用 API 和 CLI | [初始化向导](docs/18-agent.md) · [供应商与额度](docs/07-providers.md) · [会话隔离](docs/05-sessions.md) |
| 先看谁能接，再决定是否发出 | [自动委派预览](docs/47-optimize.md) · [同池选路](docs/06-routing.md) · [模型画像](docs/31-model-profiles.md) |
| 让宿主跨会话取回结果 | [MCP 接入](docs/04-mcp.md) · [后台任务](docs/12-background.md) · [按需回收](docs/30-batch-results.md) |
| 分步骤验收，只返工失败部分 | [工作流](docs/50-workflow.md) · [批次](docs/22-batch.md) · [主模型接管](docs/36-cascade.md) |

**先查权限、资料范围、能力和预算，再比较成本。** 自动模式会把协调、复核和可能的返工算进预估。可比记录不足、验收条件不完整或预计无法减少 Token 时，返回 `retain_main`，交给主模型处理。没有合格路线时，不会擅自借用其他额度池。

<details>
<summary><strong>接入第一个外部执行器</strong></summary>

```bash
uv run --no-sync agent-dispatch init --add --wizard
uv run --no-sync agent-dispatch status
```

API 可从目录选型号，也可以手填模型 ID。查不到的余额保留未知。配置中只放凭据引用。

受管客户端默认使用空状态。选择继承时，全局指令、Skill 正文和宿主交付的会话可能发往上游，增加上下文占用。[受管 Claude Code 自动委派](docs/49-managed-optimization.md)需单独开启，仅支持空状态、无工具、单轮可验收文本。原生 Windows 可使用本地工具、管道、直连 API 和后台回收，受管客户端与文件工作区请用 WSL。

</details>

<details>
<summary><strong>分步运行三节点工作流</strong></summary>

```bash
uv run --no-sync agent-dispatch workflow examples/workflow.json
```

[示例](examples/workflow.json)先去重，再计数，最后生成清单指纹。三个节点都在本地执行。检查预算和节点后，把下面的 `PLAN_SHA` 换成预览返回的完整 `plan_sha256`。

```bash
uv run --no-sync agent-dispatch workflow examples/workflow.json --if-plan PLAN_SHA --execute --steps 1
uv run --no-sync agent-dispatch workflow examples/workflow.json --if-plan PLAN_SHA --execute
uv run --no-sync agent-dispatch workflow examples/workflow.json --if-plan PLAN_SHA --result count
```

第一条只推进一步，第二条从断点继续，最后一条取回计数结果 `"2"`。宿主也可以通过[固定计划 MCP](docs/50-workflow.md)完成这三步。

</details>

## 实测账单

同一套发行规则，三种分工，三项留出任务都一次通过，最终产物一致。**把主模型的复核算进去，还省多少？**

<picture>
  <source media="(max-width: 540px)" srcset="docs/assets/tokens-small.svg">
  <img src="docs/assets/tokens.svg" alt="同一工程的三种方案。独做 1440 Token，宿主指定 1379，自动派工 1328。橙色为协调与复核，青色为执行。" width="100%">
</picture>

自动组用了 **620** 个执行 Token，协调和复核又用了 **708** 个。对比主模型独做，合计少了 **112 Token（7.78%）**，累计模型执行时间却从 **8.95 秒** 增至 **15.10 秒**。

第三项尤其值得看。主模型独做只花了 **401 Token**，派出去反而花了 **980**。现在可以用 `host_estimate` 提高这一步的宿主开销预估。原单离线复盘时，调度器把它留给了主模型。

这只是一项小工程。前期校准另用 3,486 Token，未摊入图中。复盘没有再次调用模型，长期节省、现金费用和人工时间仍未知。[完整试点](docs/52-engineering-pilot.md) · [三组交付复算](docs/51-delivery.md)

```bash
uv run --no-sync agent-dispatch tokens --days 7 --by-model
uv run --no-sync agent-dispatch forecast
```

[用量账本](docs/42-tokens.md)包含有读数的失败、返工和接管。缺测保留未知。[预估复盘](docs/45-forecast.md)可以帮你找出哪些任务低估了成本。

## 日常使用和研究反馈

在自己的项目里完成初始化后，先看今天花了多少 Token，再看有没有符合研究条件的工单。两项统计分开，**不参加研究也能查看用量**。

```bash
uv run --no-sync agent-dispatch tokens --today
uv run --no-sync agent-dispatch research progress
```

首次交互选择同意后，进度会显示本期有多少工单计入 20 单门槛，以及最早可查看完整周报的时间。中途开启的首周只用于本机检查，演示和同键重连不会增加样本。当前只研究首次自动验收通过比例。

<details>
<summary><strong>数据留在哪里，如何撤回？</strong></summary>


- **任务库**　默认保存在 `.agent-dispatch/jobs.sqlite3`，含明文输入和候选产物。请放在私有目录。旧版升级先停止所有共库进程并[备份数据库](docs/06-routing.md)。v1 至 v4 首次打开会升级到 v5。
- **研究反馈**　[Feedback Lab](docs/27-feedback-lab.md) 默认关闭。明确同意后才为该项目和任务库的新工单打标，报告由你预览和手动导出，不自动上传。用 `research disable` 撤回，已导出的副本需自行管理。
- **模板更新**　默认使用内置模板。[订阅更新](docs/10-stable.md)与研究授权分开。涉及既有行为变化的模板需确认。

</details>

---

**继续探索**　[命令速查](docs/quick-reference.md) · [视觉接力](docs/13-vision.md) · [独立研究模块](modules/feedback-lab/README.md) · [设计决策](docs/README.md) · [项目全景](PROJECT_PANORAMA.md)

**开发与验收**　[开发约定](AGENTS.md) · [文件索引](INDEX.md) · [验收记录](docs/02-acceptance.md) · [候选包复验](docs/53-release-candidate.md) · [CI](https://github.com/Audrey-cn/agent-dispatch/actions/workflows/ci.yml)
