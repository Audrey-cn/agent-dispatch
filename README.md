<p align="center">
  <img src="docs/assets/dispatch.jpg" alt="Agent Dispatch" width="100%">
</p>

<h3 align="center">让主力 Agent 当总工</h3>

<p align="center">
  把手里的模型 API、本机 Agent 和本地工具接到一起。<br>
  <strong>一次配置 · 按任务派工 · 逐单验收</strong>
</p>

<p align="center">
  <a href="#下载桌面版"><strong>下载 Mirage 桌面版</strong></a> · <a href="#怎么组合">怎么组合</a> · <a href="#出错怎么办">出错怎么办</a> · <a href="#实测账单">实测账单</a> · <a href="#三步上手">无密钥 CLI 演练</a>
</p>

<p align="center">
  <a href="https://github.com/Audrey-cn/agent-dispatch/actions/workflows/ci.yml"><img src="https://github.com/Audrey-cn/agent-dispatch/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/Audrey-cn/agent-dispatch/releases/latest"><img src="https://img.shields.io/github/v/release/Audrey-cn/agent-dispatch?label=Mirage" alt="Latest release"></a>
</p>

> **桌面开箱即用**：[下载 Mirage 最新正式版](https://github.com/Audrey-cn/agent-dispatch/releases/latest)（macOS Apple 芯片 & Intel · Windows x64 · Linux x64，内置 Agent Dispatch CLI）。一个软件提供**双核心**：**模型编排与多客户端网关** + **独立 Agent 调度中心**。[Mirage 桌面版说明](mirage/README.md) · [English](mirage/README_EN.md)

**派工什么时候更费 Token？** [一次发行规则试点](docs/52-engineering-pilot.md#实际结果)共测了三题。自动派工合计比主模型独做少用 112 Token，第三题却从独做的 **401** 增至 **980**。[看逐项账单](#实测账单)或[在本机试一次拒收与重试](#三步上手)。

> “Codex，你当总工。方案和验收你来，简单活分出去，别把主力额度都用完。优先用订阅池，周期额度先查再用，按量付费的等我指定。每次开工前告诉我，谁来做、用哪个模型、走哪个池、要多久。”

换个项目，开个新对话，还要把这段话再说一遍吗？

把常用模型、岗位分工和额度限制存进一份私有配置。任意桌面端或 CLI Agent（Claude Code、Codex、Claude Desktop、Cursor 等）通过 **[CLI + Skill](docs/57-supervisor.md) 一句提示词即可无感接入**（无头场景也保留可选 [MCP](docs/04-mcp.md) 扩展）。即使宿主没有跨对话记忆，也能查到允许使用的路线，接着处理原来的工单。

首次打开 Mirage 可选择从「Agent 调度」或「模型编排 / 客户端接入」起步。侧栏「Agent 调度」包含 3 个极简标签页：**调度中心**（全局总开关 + 一键复制接入提示词）、**调度资源池**（自动扫描本机 Agent、复用供应商模型库、按 **文档与文本 / 前端与视觉 UI / 工程与修复 / 架构与审阅 / 视觉读图** 5 大工程岗位自动排兵并硬隔离不适配模型）、**任务日志**（任务回执、产物验收、报错诊断与路线优化明细）。[查看桌面接入与架构说明](docs/58-mirage.md)

**下次只说「帮我准备这次发版」。** 主模型拆解任务，开工前给你一份分工说明。以下型号、额度池和时间均为虚构。

> **提取变更项**　直连 API · 模型 Flash-A · 日常订阅池 · 预计 8 秒\
> **复核发布说明**　Claude Code · 模型 Review-B · 团队池 · 预计 24 秒\
> **核对清单**　本机工具 · 不调用模型\
> **发布决策**　留给主模型。周期池读数已过期，本次不使用。

**用得越久，分工越有依据。** 开启本地调序后，同池路线按交付表现排序。另可让[自动委派策略](docs/56-economy.md)把复核太费 Token 的活留给主模型。愿意参与[研究](docs/27-feedback-lab.md)时，可以手动分享分档统计，帮助维护者挑选值得改进的模板。

[如何一次配置、跨项目复用](docs/57-supervisor.md) · [一条命令跑通本机演练](#三步上手)

## 下载桌面版

从 [GitHub Releases](https://github.com/Audrey-cn/agent-dispatch/releases/latest) 获取 **Mirage 桌面版**（含 `SHA256SUMS.txt` 与独立无头 Wheel `agent_dispatch-*.whl`）：

| 平台 | 安装包 |
| --- | --- |
| macOS · Apple 芯片 | `Mirage-*-arm64.dmg` |
| macOS · Intel | `Mirage-*.dmg`（不含 `arm64`） |
| Windows · x64 | `Mirage.Setup.*.exe`（安装版）或 `Mirage.*.exe`（便携版） |
| Linux · x64 | `Mirage-*-linux-x86_64.AppImage` 或 `Mirage-*-linux-amd64.deb` |

安装后添加供应商，在侧栏「Agent 调度 → 调度中心」开启总开关并复制接入提示词发给常用 Agent，即可零配置开始派工。[完整桌面指南](mirage/README.md) · [详细架构与策略说明](docs/58-mirage.md)

## 怎么组合

**谁发任务、谁来执行，可以分开选。** 你可以在常用的桌面或终端 Agent 里提需求，让它通过 **CLI + Skill** 无感派工（无头环境也支持可选 [MCP](docs/04-mcp.md) 扩展），也可以从终端或脚本直接调用 Agent Dispatch。

**01　独立调用模型 API**\
从变更记录里提取版本号和修复项，直接把任务书发给[指定模型](docs/07-providers.md)就够了，省去启动 Agent 客户端和加载个人指令的开销。主模型看不了图？也可以让[视觉 API](docs/13-vision.md) 读一张获准外发的截图，交回可核对的证据。

**02　API + Agent Harness**\
让本机 Codex 或 Claude Code 充当 Harness，负责组织上下文、调用兼容的模型 API。每次新开纯文本会话，默认只带基础指令和本次任务。若评审规范写在 Skill 里，可选[继承](docs/05-sessions.md)，个人指令、Skill 正文和你提供的会话也会发给上游，输入 Token 会随之增加。

**03　多模型 + 本地工具**\
给发布流程补验收规则时，主模型定下哪些情况该放行、哪些必须拒绝，执行模型按规格生成测试，本地程序整理 JSON、跑正反例。主模型只需复核有疑问的部分。本地检查消耗 **0 个模型 Token**。

**有多组额度？** 按任务分配额度池。一个池满了，[其他池的独立任务](docs/28-pool-scheduling.md)和本地工作可以先跑，排队的任务留在原池。

## 出错怎么办

**4 个模块，只重做出错的 1 个。**

在一次[真实工程试点](docs/41-cascade-pilot.md)中，调度器保留了三个已验收的 JSON 模块，只对截断的模块发起[局部返工](docs/36-cascade.md)。最终交付的七个文件与主模型独做的结果逐字节一致。算上失败和返工，这次比独做多用了 935 Token。

**给模型空转设上限。** 开启[流式监督](docs/11-supervision.md)后，你能限制无进展的等待时间和可见的思考字符数。心跳、空白都不能延长等待。超限就停止本地等待，半截答案不会流入下一步。

**一条 API 报错，其他路线还能接单。** 服务端连续报错时，调度器只暂停[故障路线](docs/06-routing.md)，新任务仍可选同池其他合格路线。若收到带有效等待时间的限流通知，同池任务一起等，避免接连发出无效请求。

**JSON 多了代码围栏或尾逗号，先在本机处理。** 普通文本 API 可开启[有限格式修复](docs/54-json-repair.md)，按完整规则验收通过就省下一次重交。约定 `{"passed":true}` 却交回 `{"passed":1}` 仍会拒收。对可安全重试的任务，你可以另行授权模型返工一次。

**断线重连，已完成的任务不用重跑。** 一次[双宿主本地压测](docs/29-mixed-stress.md)中，两个宿主共用同一任务库。按原计划重连后，调度器恢复了 1,024 张待处理工单，复查了 4,096 张已结束工单，额外请求 **0 次**。

<details>
<summary><strong>何时暂停、何时返工、何时需要你确认？</strong></summary>

同一 API 路线在 60 秒内连续两次返回 5xx，暂停 30 秒。收到带有效 `Retry-After` 秒数的 429 时，暂停整个额度池。原单不会自动换池重发。

支持[事件协议](docs/11-supervision.md)的自定义 CLI 报告需要授权时，调度器停止等待，把决定交回宿主。即使进程正常退出，也要核对产物和要求提供的工具回执。外部写入可能已经生效时，先核实结果，避免重复操作。

流式监督适用于兼容的流式 Chat Completions API 和自定义事件 CLI。它只能统计上游发来的思考字符，本地停止等待后，仍需核对上游是否停止计费。

用 `remedy guide ID` 查看原单建议。JSON 返工需预设验收条件，并在允许安全重放时开启 `--retry-on-reject`。调度器要求模型重交，不猜测缺失值。手头已有修订稿，可以[在本机复验](docs/24-remedies.md)，无需再次调用模型。

</details>

<details>
<summary><strong>在本机复现一次 JSON 返工、思考超限和 API 限流</strong></summary>

完成[安装](#三步上手)后，在仓库根目录运行。演练使用本机模拟服务和临时任务库，无需模型账号。

```bash
uv run --no-sync python integrations/supervised_dispatch.py
```

第一次把重放次数 1 写成了 99，返工一次后通过验收。第三次触发思考上限，第四次收到限流通知。同池下一单在发出前被拦住，模拟服务共收到 **4 次请求**。[查看演练记录](docs/11-supervision.md)

</details>

## 实测账单

**主模型少用了多少？所有模型加起来呢？** 2026 年 12 月 12 日，我们用 0.9.0rc1 让真实模型根据虚构字段生成发布验收规则。三种方式各做同一组留出题，每组都一次通过，产物一致。

<picture>
  <source media="(max-width: 540px)" srcset="docs/assets/tokens-small.svg">
  <img src="docs/assets/tokens.svg" alt="主模型独做 1440 Token。宿主指定时主模型 717、执行模型 662，共 1379。自动派工时主模型 708、执行模型 620，共 1328。" width="100%">
</picture>

- **主模型用量少了 50.83%**。从独做的 1,440 Token 降到自动派工的 708，其中协调 295、复核 413。
- **总用量少了 7.78%**。加上执行模型的 620 Token，共用 1,328，净少 112。累计模型执行时间从 8.95 秒增至 15.10 秒。

**第三题为什么用得更多？** 这题要求生成一条规则，接受 `{"savings_verified":false}`，拒绝 `{"savings_verified":null}`。独做用 401 Token。前两题由脚本协调和验收，第三题派工时额外请主模型协调和复核。把这两次调用算上，生成 272、协调 295、复核 413，合计 **980 Token**。[逐题数据](docs/52-engineering-pilot.md#实际结果) · [正反例](integrations/release_contracts.py)

这次测的是**直连 API 与本地工具分工**。图中只统计同一工程的三项任务，不含前期校准的 3,486 Token 和日常研发对话。不能据此推算长期节省或实际扣费。[完整试点](docs/52-engineering-pilot.md) · [三组交付复算](docs/51-delivery.md)

<details>
<summary><strong>什么时候留给主模型更划算？加上 Harness 会更省吗？</strong></summary>

[事后复盘](docs/52-engineering-pilot.md#后验检查)时，把实测的协调与复核开销填入 `host_estimate` 再离线预览，调度器建议派出前两题，把第三题留给主模型。预览使用了已知结果，没有重新调用模型。

[同题三路测试](docs/05-sessions.md)用同一模型分别走直连 API、Codex + API 和 Claude Code + API，三路都一次交付。尚无可比的三路 Token 数据。只需要模型回答时，建议先用直连建立基线，再评估复用指令和上下文是否值得。

</details>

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

两次尝试的 `reported_success` 都是 `true`。第一次的 `reason` 是 `missing_artifact`，第二次交回正确答案 `"2"`，`reason` 变为 `verified`，最终 `outcome` 为 `accepted`。这道题允许安全重放。遇到外部操作结果不明的情况，调度器会停下来等你[核对原单](docs/11-supervision.md)。

<details>
<summary><strong>离线检查八个参考样例</strong></summary>

在仓库根目录运行下面的命令，检查五个校准例和三个留出例。

```bash
uv run --no-sync python integrations/release_contracts.py
```

预期返回 `"offline": true`、`"checked": 8` 和[参考规则集摘要](docs/52-engineering-pilot.md#离线复验)。本次只检查参考样例的组装与验收逻辑，无法离线重现当时模型的 Token 用量。

</details>

**03　派一份自己的任务。** 初始化默认只启用本地工具。首次交互时，研究选项直接回车即可关闭。

```bash
uv run --no-sync agent-dispatch init
printf '{"b":2,"a":1}' | uv run --no-sync agent-dispatch ask --type json --key first-json
uv run --no-sync agent-dispatch tokens --today
```

结果是 `{"a":1,"b":2}`。用相同任务键再提交相同输入，就能取回原单。试着再查一次用量，执行次数仍为 **1**，模型消耗为 **0 Token**。

<details>
<summary><strong>🥚 彩蛋 · 总工，手里还缺一个能白嫖的模型？</strong></summary>

去 [Agnes AI 控制台](https://platform.agnes-ai.com/) 看看。2026-12-12 核对时，[国际站 API 价目表](https://agnes-ai.com/en/docs/pricing)里，默认用户（`default`）试用 `agnes-3.0-flash` 的输入、缓存输入和输出都标为 **$0**。可以拿一段公开的更新日志，试试让它提取三条修复项。

先确认自己的 Key 和试用价格。Agent Plan 另计，免费档也有[频率限制](https://agnes-ai.com/en/docs/faqs)。运行 `agent-dispatch free-models agnes` 可离线查看[核对提示](docs/17-free.md#agnes)。调度器无法确认你的账户档位，仍会拦住直连派工。

</details>

<details>
<summary><strong>试试跨项目派工。两个工作目录，共用一份配置</strong></summary>

```bash
uv run --no-sync python integrations/supervisor_rehearsal.py
```

只使用临时目录、虚构凭据和本机模拟服务。看 CLI 与 MCP 怎样预告派工、按原单重连、在本地修复 JSON 格式，以及主池用完后怎样阻止未授权的换池。

</details>

## 自动派工

你可以按任务类型固定执行器，也可以让调度器在授权池内选。启用[自动委派策略](docs/47-optimize.md)后，它还会先算这项工作值不值得派出去。

| 你想做什么 | 从这里开始 |
| --- | --- |
| 接入常用 API 和 CLI | [初始化向导](docs/18-agent.md) · [供应商与额度](docs/07-providers.md) · [会话隔离](docs/05-sessions.md) |
| 先看谁能接，再决定是否发出 | [自动委派预览](docs/47-optimize.md) · [同池选路](docs/06-routing.md) · [模型画像](docs/31-model-profiles.md) |
| 让宿主跨会话取回结果 | [CLI + Skill 接入](docs/57-supervisor.md) · [后台任务](docs/12-background.md) · [按需回收](docs/30-batch-results.md) · [可选 MCP](docs/04-mcp.md) |
| 分步骤验收，只返工失败部分 | [工作流](docs/50-workflow.md) · [批次](docs/22-batch.md) · [主模型接管](docs/36-cascade.md) |

调度器先核对权限、资料范围、能力和预算，再估算执行、协调、复核和可能的返工成本。可比记录不足、验收条件不完整或预计无法减少 Token 时，自动委派策略返回 `retain_main`，交给主模型处理。现在也能[指定最低预期节省比例](docs/56-economy.md)，把历史上偏高的协调和复核开销算进去。

<details>
<summary><strong>接入 API 或 Agent Harness，预览第一次派工</strong></summary>

在向导里选直连 API 或受管客户端。要试开头的提取任务，授权任务类型 `extract`。受管客户端先选空状态。

```bash
uv run --no-sync agent-dispatch init --add --wizard
uv run --no-sync agent-dispatch status
printf '提取版本号和修复项。v1.2 修复了重复计数。' | uv run --no-sync agent-dispatch ask --type extract --preview
```

`--preview` 只看路由，不把任务发给模型。核对执行器、型号和额度池，确认允许外发后再去掉它。API 可从目录选型号，也可以手填模型 ID。查不到的余额保留未知。配置中只放凭据引用。

受管客户端使用单独配置的 API 凭据，不沿用日常登录。Codex 和继承模式需显式指定。[受管 Claude Code 自动委派](docs/49-managed-optimization.md)需单独开启，仅支持空状态、无工具、单轮可验收文本。原生 Windows 现已支持本地工具、管道、直连 API、后台回收以及受限工作区文件与视觉读图快照（`--workspace` / `vision`）；POSIX 专属受管 CLI 进程隔离建议使用 WSL 或 macOS/Linux。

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

## 日常使用和研究反馈

**不参加研究也能查看用量。** 用 [savings](docs/55-savings.md) 看近七天交付、修复、返工和接管。只有提供同题对照且证据完整时才显示节省比例。

```bash
uv run --no-sync agent-dispatch savings
uv run --no-sync agent-dispatch tokens --days 7 --by-model
uv run --no-sync agent-dispatch forecast
```

[用量账本](docs/42-tokens.md)包含有读数的失败、返工和接管。缺测保留未知。[预估复盘](docs/45-forecast.md)可以帮你找出哪些任务低估了成本。

查看本机研究进度。

```bash
uv run --no-sync agent-dispatch research metrics
uv run --no-sync agent-dispatch research progress
```

首次交互选择同意后，进度会显示本期有多少工单计入 20 单门槛，以及最早可查看完整周报的时间。中途开启的首周只用于本机检查，演示和同键重连不会增加样本。每期可以从首次直接通过、本地修复、返工恢复、拒收、空转、服务异常六项中选一项，手动导出分档。

<details>
<summary><strong>数据留在哪里，如何撤回？</strong></summary>

- **任务库**　默认保存在 `.agent-dispatch/jobs.sqlite3`，含明文输入和候选产物。请放在私有目录。旧版升级先停止所有共库进程并[备份数据库](docs/06-routing.md)。v1 至 v4 首次打开会升级到 v5。
- **研究反馈**　[Feedback Lab](docs/27-feedback-lab.md) 默认关闭。明确同意后才为该项目和任务库的新工单打标，报告由你预览和手动导出，不自动上传。用 `research disable` 撤回，已导出的副本需自行管理。
- **本地调优**　可选[按实绩调序](docs/31-model-profiles.md)，只在已授权的同池候选中调整。
- **模板更新**　研究汇总只用于选题，改动需独立评测和人工审查。默认使用内置模板。[订阅更新](docs/10-stable.md)与研究授权分开。涉及既有行为变化的模板需确认。

</details>

---

**继续探索**　[命令速查](docs/quick-reference.md) · [视觉接力](docs/13-vision.md) · [独立研究模块](modules/feedback-lab/README.md) · [设计决策](docs/README.md) · [项目全景](PROJECT_PANORAMA.md)

**开发与验收**　[开发约定](AGENTS.md) · [文件索引](INDEX.md) · [验收记录](docs/02-acceptance.md) · [候选包复验](docs/53-release-candidate.md) · [CI](https://github.com/Audrey-cn/agent-dispatch/actions/workflows/ci.yml)
