# Agent Dispatch

把可核对的工作交给本地工具、模型 API 或独立 CLI。主模型给出目标、允许发送的材料和验收条件。调度器在授权池内选择资源，监督执行并交回证据。支持跨进程回收，宿主退出后可继续查询同一工单。

## 三步上手

在仓库根目录执行，需要 Python 3.11+ 和 uv。只用 CLI 可以去掉 `--extra mcp`。

```bash
uv sync --locked --extra mcp
uv run --no-sync agent-dispatch init
printf '{"b":2,"a":1}' | uv run --no-sync agent-dispatch ask --type json --key first-json
```

预期 `state=accepted`，正文已按键排序。初始化默认只启用本地计数、哈希、JSON 整理和逐行去重。稍后运行 `init --add --wizard` 添加常用模型、额度池和受管客户端。`status` 查就绪情况，`ask --preview` 检查选路，`ask --background` 启动独立工作进程，`resume ID` 核对并回收。

**[安装包与一次配置指南](docs/18-agent.md)** · [后台派工](docs/12-background.md) · [视觉接力](docs/13-vision.md) · [隔离补丁检查](docs/14-patch-check.md) · [三组配对评估](docs/15-trials.md) · [路线探测](docs/16-probe.md) · [免费档](docs/17-free.md)

**0.9.0rc1 发行候选**　[受管 Claude Code](docs/49-managed-optimization.md) · [工程工作流](docs/50-workflow.md) · [三组交付成本](docs/51-delivery.md) · [真实小样本](docs/52-engineering-pilot.md) · [候选包复验](docs/53-release-candidate.md)

用 `agent-dispatch workflow examples/workflow.json` 预览本地三步工程。确认计划后，带预览摘要运行 `agent-dispatch workflow examples/workflow.json --if-plan PLAN_SHA --execute`，中断后用同一条命令回收。宿主还可通过限定工作流的 MCP 检查、推进和读取。单步的额外复核很昂贵时，用 `host_estimate` 提高估值，避免把协调开销漏掉。

`delivery` 核对真实的独做、宿主指定和自动委派三组工单，分列协调、验收、补做与失败用量。本轮一套三项规则集的自动组比独做少用 112 Token，模型尝试累计多用 6.15 秒。单个应用无法证明长期收益。自动 CLI 需显式选择受管空状态和专用计量，暂限可独立验收的单轮只读纯文本。

**0.8.0**　[自动委派](docs/47-optimize.md) · [只读 MCP](docs/43-task-grade.md) · [组合比较](docs/44-strategy.md) · [预估复盘](docs/45-forecast.md) · [真实试点](docs/48-optimization-pilot.md)

宿主可以把一份带完整验收条件的请求交给 `ask --optimize FILE`。调度器在已授权的同池纯文本 API 中比较一次执行、返工和接管。证据不足、未达到质量门槛或预计总量不低于独做时返回 `retain_main`。普通派工不变。先用 `--preview` 核对，再按摘要执行。用 `forecast` 复盘估值，用 `tokens` 看实际用量。

想看自动选择、三个宿主同键重连和接管，运行以下[本机演练](docs/46-optimize-rehearsal.md)。不需要外部模型账户。

```bash
uv run --no-sync python integrations/optimize_rehearsal.py
uv run --no-sync python integrations/optimize_rehearsal.py --takeover
```

**0.7.0**　[一行查看 Token 用量](docs/42-tokens.md) · [派工前比较总用量](docs/23-delegation.md) · [同任务对照](docs/37-cascade-cost.md)

```bash
uv run --no-sync agent-dispatch tokens
uv run --no-sync agent-dispatch tokens --today
uv run --no-sync agent-dispatch tokens --days 7 --by-model
uv run --no-sync agent-dispatch decide --type count --policy examples/delegation-total.json --compact
```

`tokens` 只读当前任务库，默认返回一行中文，供脚本使用时加 `--json`。单张工单、批次和组合计划分别用 `--task ID`、`--batch ID`、`--cascade ID`。宿主也可直接汇报回执中的 `token_summary`。缺测保留未知，主模型和执行器的用量分开核对。新策略用 `objective=total_tokens`，旧策略省略时继续按主模型用量判断。

**0.6.0**　[局部返工与主模型接管](docs/36-cascade.md) · [组合成本](docs/37-cascade-cost.md) · [固定计划 MCP](docs/39-cascade-mcp.md) · [工程交付实测](docs/41-cascade-pilot.md)

`cascade` 先让每一部分独立验收，再按批准的阶段只处理未通过项。`--compact` 看异常和下一步，`--part ID` 只回收一个通过项。`cascade-compare` 核对同合同的两条路线。适用于可重放、可精确验收的纯文本 API 请求。默认不改变普通队列和既有路线。

无需账户即可用 `uv run --no-sync python integrations/cascade_stress.py` 做[三宿主压力测试](docs/40-cascade-stress.md)。另见[可离线运行的审计工具](docs/38-engineering-delivery.md)。本次真实试点靠一次局部返工完成交付，另一次限额测试的主模型接管仍未通过，真实总成本节省未知。

**0.5.0**　[模型画像和调序](docs/31-model-profiles.md) · [本机共池和换绑](docs/32-shared-pools.md) · [工程补丁复验](docs/33-engineering-checks.md) · [规则正反例](docs/34-contract-tests.md) · [三组实测](docs/35-pilot-diagnostics.md)

在仓库根目录用 `uv run --no-sync agent-dispatch check-acceptance --suite examples/contract-cases.json` 复核 20 组规则，无需模型账户。已配置项目可用 `profiles --type TYPE --adaptive` 预览排序、`pool-guard audit` 检查重复映射。默认不改变顺序或合并账户。若要启用共池保护，先升级同库所有宿主。试点有 3 组质量回退，实际节省未知。

**0.4.0**　[多池轮转和恢复](docs/28-pool-scheduling.md) · [按需批量回收](docs/30-batch-results.md) · [双宿主混合压测](docs/29-mixed-stress.md)

运行批次后先用 `batch-status ID --compact` 查看各池进度和未完成事项。只取需要的已验收正文时，使用 `batch-results FILE --if-plan SHA --node ID`。固定计划 MCP 支持相同操作。

**0.3.0**　[反馈、研究与模板复核](docs/27-feedback-lab.md) · [可单独提取的 Feedback Lab](modules/feedback-lab/README.md) · [双应用示例](modules/feedback-lab/examples/portable.py)

首次交互式 `init` 或 `status` 会询问是否为当前项目和任务库启用本机研究。直接回车关闭，日后可用 `research consent` 更改，`research disable` 撤回。可选报告仅手动导出，不自动上传，关闭不影响派工或模板更新。

**0.2.0**　[批量派工和恢复](docs/22-batch.md) · [委派判断](docs/23-delegation.md) · [故障补救](docs/24-remedies.md) · [连续评估](docs/25-study.md) · [双宿主压力测试](docs/26-batch-stress.md)

用 `agent-dispatch batch examples/batch.json` 先预览 3 项本地工作。核对计划后执行 `agent-dispatch batch examples/batch.json --if-plan SHA --execute`，将 SHA 替换为预览返回的 `plan_sha256`。重新执行同一命令可回收原批次。单任务用法保持不变。

[立项逐条核对](docs/20-design-audit.md) · [上游对照与开发优先级](docs/21-roadmap.md) · [工程压力测试](docs/19-stress.md) · [验收记录](docs/02-acceptance.md)

**验证范围**　直连 API、受管 Codex 与 Claude Code 都已用真实模型做合成验证。Claude 侧栏与 Codex 最近会话索引完成短时观察，长期隔离、实际订阅扣额和工程节省率待验证。补丁默认静态检查，另可显式对照两份独立审核的 Git 快照，不执行候选代码。原生 Windows 支持管道、本地工具、直连 API 和后台回收，文件工作区与受管客户端请使用 WSL。

**已有用户升级**　先停止使用同一队列的旧进程，核对未结任务并备份 SQLite 数据库。新版首次以队列方式打开会从 v1 至 v4 升级到 v5，旧版无法重新打开。详见[额度和升级说明](docs/06-routing.md)。

## 先看一次派工如何失败和恢复

在仓库根目录执行 `uv sync --locked` 和 `uv run --no-sync python integrations/supervised_dispatch.py`。演练全部在临时目录与本机回环服务中完成，不需要模型账户。它验证周额度耗尽时不发请求，首轮答案错误时按授权返工一次，思考超限时保留占位，以及 429 后其他工单能否按指定时间暂停。

主模型可用 `receipt ID` 查看下一步，也可用 `wait ID@版本 ID@版本` 合并等待。详见[派工监督、独立验收与回收](docs/11-supervision.md)。

## 跑第一份真实本地任务

在仓库根目录执行。首次安装开发工具可能需要联网。

```bash
uv sync --locked
uv run --no-sync agent-dispatch doctor
uv run --no-sync agent-dispatch plan examples/profile.json --capability count --local-only
```

下面的命令会提交一份样例任务，并在不同进程中执行、检查、导出。重复用同一键提交相同任务会返回原单。再次有意执行请换一个键。

```bash
D=.venv/bin/agent-dispatch
JOB=$("$D" submit --workspace examples --brief brief.txt --key first-count \
  | .venv/bin/python -c 'import json,sys; print(json.load(sys.stdin)["task_id"])')
"$D" run "$JOB"
"$D" inspect "$JOB" --show-artifact
"$D" ledger "$JOB" > .agent-dispatch/count-ledger.json
```

预期 `state=accepted`，`artifact="3"`。内置 count 计算 UTF-8 文本的非空白行数。数据库默认位于 `.agent-dispatch/jobs.sqlite3`，它含明文输入和候选产物，请放在私有目录。跨项目共享池时在子命令前给出相同的 `--db` 绝对路径。

## 为每个客户端选择空状态或继承

使用 `uv run --no-sync agent-dispatch doctor --scan` 查看配置是否存在、Skill 数量和已知字节数。扫描不读取个人正文。准备好受信任的 Codex 或 Claude Code 会话预设后，用 `agent-dispatch setup --binding profiles/session.binding.json --output profiles/worker.local.json` 选择并另存。

- **空状态**是向导默认项，只用基础 Harness 和任务书。
- **继承**将全局指令、Skill 正文及宿主交付的本次完整会话发送给上游。可能显著增加上下文占用。会话原文保存在本机任务库。两种模式都使用临时会话。

## 从哪里继续

| 需要 | 入口 |
| --- | --- |
| 演练首次空交付和一次返工 | `uv run --no-sync agent-dispatch demo --scenario recover` |
| 预览同一额度池的两个候选 | `uv run --no-sync agent-dispatch plan examples/profile.json --capability summarize` |
| 从 22 个预设生成多模型配置、查目录和额度 | [供应商与模板](docs/07-providers.md) · [上游调查](docs/08-upstream.md) |
| 一次订阅，自动获取兼容模板和诊断建议 | [稳定通道与 Mirage 兼容性](docs/10-stable.md) |
| 一次导入规则、模板和错误库，了解兼容性与资料回流 | [分发包与反馈](docs/09-packs.md) · [JSON Schema](schemas/pack-v1.schema.json) |
| 登记多个执行器、配置预算、调序、配对比较和备份 | [同池派工指南](docs/06-routing.md) |
| 连接外部文本执行器、核对产物、取消和恢复 | [操作手册](docs/03-operations.md) |
| 复用已安装的客户端并控制历史与偏好 | [会话配置和跨平台对照](docs/05-sessions.md) |
| 让其他 Agent 调用 | [MCP 接入](docs/04-mcp.md) |
| 了解当前证据、计划与设计取舍 | [项目交接](PROJECT_PANORAMA.md) · [设计文档](docs/README.md) |
| 本地开发 | [开发约定](AGENTS.md) · [文件索引](INDEX.md) |

不带参数的 `doctor` 仅查看部分命令是否出现在 PATH，可选检查绑定的环境条件。它不会启动 Agent、请求模型或查询账户余额。预览静态排序不会占用额度。

## 接入自己的供应商

未订阅时 `providers` 离线查看预设。`init-provider` 始终离线生成或预览。示例仅展示配置结构，使用虚构模型和变量名，不会调用供应商或保存文件。

```bash
"$D" providers
"$D" init-provider deepseek --key-env EXAMPLE_DISPATCH_TOKEN \
  --pool sample-pool --capability summarize --model sample-first --model sample-second
```

选择型号前可显式调用 `discover --provider ID`。如需查阅公开能力和基础参考价，可用 `model-info ID --fetch`。这两种方式会联网，均不授权执行。已有绑定继续使用 `discover --binding FILE`。详见[接入指南](docs/07-providers.md)。

## 检查或分发模板

```bash
mkdir -p profiles
"$D" pack export --output profiles/starter.json
"$D" pack inspect profiles/starter.json
"$D" pack import profiles/starter.json --store profiles/packs
```

导入只归档，已有配置不受影响。生成配置时给 `init-provider` 加上 `--pack profiles/starter.json`。新包的未知可选条目会原样保留，依赖不可用的模板被停用，缺少必需能力则拒绝整包。`feedback-preview` 仅在本机展示统计区间。详见[兼容矩阵和分发流程](docs/09-packs.md)。

## 让模板保持更新

默认使用内置内容。团队有可信来源时，安装 `updates` 可选依赖，按[稳定通道指南](docs/10-stable.md)一次订阅。`providers` 与未指定包的 `report` 每隔至少 24 小时按需检查一次。纯新增与诊断提示会自动更新，已有模板、规则或必需能力变化时只提示，`pack status` 可离线查看具体差异。`init-provider --template ID` 使用已接受的模板，已有绑定和任务保持原样。未部署公共源，订阅不启用反馈上传。
