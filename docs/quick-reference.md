# Agent Dispatch 0.10.0rc10 命令速查

[回到首页](../README.md) · [安装与配置](18-agent.md) · [全部文档](README.md)

在已检出的仓库根目录执行，示例假设已按[三步上手](../README.md#三步上手)安装。示例中的 `D` 是当前终端里的可执行文件路径。初始化后的默认本机工具不使用模型额度。接入外部供应商前先核对授权。

## 在调用端核对 Mirage 接入

点「Agent 调度 → 复制检查指令」，把指令发给目标 Agent。命令行可用 `agent-dispatch verify CODE`，MCP 可用 `dispatch_verify(code="CODE")`。使用面板生成的一次性检查码，5 分钟内任选一种方式执行。只回传本机接入检查，不提交任务。

## 只读查看与本地演练

`access-status` 查看当前用户的[无头调用权限](58-mirage.md)，无需初始化项目。

```bash
uv run --no-sync agent-dispatch access-status
uv run --no-sync agent-dispatch tokens --today
uv run --no-sync agent-dispatch tokens --days 7 --by-model
uv run --no-sync agent-dispatch savings --days 7
uv run --no-sync agent-dispatch research metrics
uv run --no-sync agent-dispatch decide --type count --policy examples/delegation-total.json --compact
uv run --no-sync agent-dispatch check-acceptance --suite examples/contract-cases.json
```

单张工单、批次和组合计划分别用 `tokens --task ID`、`tokens --batch ID`、`tokens --cascade ID`。只看 [Token](42-tokens.md) 无需后台服务。用 [forecast](45-forecast.md) 复查预估。

- [`savings`](55-savings.md) 汇总首过、本地修复、返工、接管和用量。添加 `--json` 取汇总数据。有[同题三组清单](51-delivery.md)时，改用 `savings --manifest FILE` 核对节省，缺证时不推算。派工前的[成本门槛](56-economy.md)另看 `ask --optimize FILE --preview`。
- [`research metrics`](27-feedback-lab.md) 列出六项研究指标，不读工单。用 `research progress` 查本机进度，达标后用 `research preview --metric format-recovered` 预览本地 JSON 修复分档。研究默认关闭，每期最多手动导出一项。

```bash
uv run --no-sync python integrations/optimize_rehearsal.py
uv run --no-sync python integrations/optimize_rehearsal.py --takeover
uv run --no-sync python integrations/cascade_stress.py
uv run --no-sync python integrations/supervisor_rehearsal.py
uv run --no-sync python integrations/savings_rehearsal.py
```

以上使用本机模拟服务，覆盖[三进程重连、返工与接管](46-optimize-rehearsal.md)、[组合计划压力测试](40-cascade-stress.md)、[跨目录派工与重连](57-supervisor.md)和[同题节省核算](55-savings.md)。与真实模型数据分开记录。

## 先预告，再派工

以下示例需要项目已授权 `extract` 走直连 API。预览不建单、不调用模型。

```bash
printf '生成 start、replay、repeat 三个计数，分别对应零次、一次和两次。' |
  uv run --no-sync agent-dispatch ask --type extract --key repair-counts \
    --acceptance examples/acceptance.json --repair-json --preview
```

1. 核对候选，改用 `--submit-only` 固定路线。按待执行回执的 `dispatch_notice.summary` 说明执行器、模型、额度池、任务和预计耗时。样本不足时说明未知，单次上限单列。
2. 获准执行后用 `resume ID` 启动，`receipt ID` 跟踪原单。[`--repair-json`](54-json-repair.md) 仅尝试去除单层围栏和尾逗号，仍按完整根值验收。修复不追加模型调用。
3. 出错时先查 `remedy guide ID`。仅在提示 `offline_recheck` 时用 `remedy guide ID --candidate corrected.json` 离线复验。不会修改原单或重发。

## 批次、组合与恢复

```bash
uv run --no-sync agent-dispatch batch examples/batch.json
```

核对计划后，用预览的 `plan_sha256` 替换 `SHA`，执行 `uv run --no-sync agent-dispatch batch examples/batch.json --if-plan SHA --execute`。重连同一计划可以复用原单。

- [批次](22-batch.md)可使用 `batch-status ID --compact` 查看进度，以 `batch-results FILE --if-plan SHA --node ID` 取回已通过的正文。
- [组合计划](36-cascade.md)用 `--compact` 看异常和下一步，`--part ID` 只回收通过项。用 [cascade-compare](37-cascade-cost.md) 核对同一组验收条件下两条路线的用量。

## 先看一次派工如何失败和恢复

在仓库根目录执行 `uv sync --locked` 和 `uv run --no-sync python integrations/supervised_dispatch.py`。演练全部在临时目录与本机回环服务中完成，不需要模型账户。它验证周额度耗尽时不发请求，首轮答案错误时按授权返工一次，思考超限时保留占位，以及 429 后其他工单能否按指定时间暂停。

主模型可用 `receipt ID` 查看下一步，也可用 `wait ID@版本 ID@版本` 合并等待。详见[派工监督、独立验收与回收](11-supervision.md)。

## 跑第一份真实本地任务

在仓库根目录执行。首次安装开发工具可能需要联网。

```bash
uv sync --locked
uv run --no-sync agent-dispatch doctor
uv run --no-sync agent-dispatch plan examples/profile.json --capability count --local-only
```

下面的命令适用于 macOS、Linux 和 WSL，会提交一份样例任务，并在不同进程中执行、检查、导出。重复用同一键提交相同任务会返回原单。再次有意执行请换一个键。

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
| 从 22 个预设生成多模型配置、查目录和额度 | [供应商与模板](07-providers.md) · [上游调查](08-upstream.md) |
| 一次订阅，自动获取兼容模板和诊断建议 | [稳定通道与 Mirage 兼容性](10-stable.md) |
| 一次导入规则、模板和错误库，了解兼容性与资料回流 | [分发包与反馈](09-packs.md) · [JSON Schema](../schemas/pack-v1.schema.json) |
| 登记多个执行器、配置预算、调序、配对比较和备份 | [同池派工指南](06-routing.md) |
| 连接外部文本执行器、核对产物、取消和恢复 | [操作手册](03-operations.md) |
| 复用已安装的客户端并控制历史与偏好 | [会话配置和跨平台对照](05-sessions.md) |
| 让其他 Agent 调用 | [MCP 接入](04-mcp.md) |
| 了解当前证据、计划与设计取舍 | [项目交接](../PROJECT_PANORAMA.md) · [设计文档](README.md) |
| 本地开发 | [开发约定](../AGENTS.md) · [文件索引](../INDEX.md) |

不带参数的 `doctor` 仅查看部分命令是否出现在 PATH，可选检查绑定的环境条件。它不会启动 Agent、请求模型或查询账户余额。预览静态排序不会占用额度。

## 接入自己的供应商

未订阅时 `providers` 离线查看预设。`init-provider` 始终离线生成或预览。示例仅展示配置结构，使用虚构模型和变量名，不会调用供应商或保存文件。

```bash
D=.venv/bin/agent-dispatch
"$D" providers
"$D" init-provider deepseek --key-env EXAMPLE_DISPATCH_TOKEN \
  --pool sample-pool --capability summarize --model sample-first --model sample-second
```

选择型号前可显式调用 `discover --provider ID`。如需查阅公开能力和基础参考价，可用 `model-info ID --fetch`。这两种方式会联网，均不授权执行。已有绑定继续使用 `discover --binding FILE`。详见[接入指南](07-providers.md)。

## 检查或分发模板

```bash
D=.venv/bin/agent-dispatch
mkdir -p profiles
"$D" pack export --output profiles/starter.json
"$D" pack inspect profiles/starter.json
"$D" pack import profiles/starter.json --store profiles/packs
```

导入只归档，已有配置不受影响。生成配置时给 `init-provider` 加上 `--pack profiles/starter.json`。新包的未知可选条目会原样保留，依赖不可用的模板被停用，缺少必需能力则拒绝整包。`feedback-preview` 仅在本机展示统计区间。详见[兼容矩阵和分发流程](09-packs.md)。

## 让模板保持更新

默认使用内置内容。团队有可信来源时，安装 `updates` 可选依赖，按[稳定通道指南](10-stable.md)一次订阅。`providers` 与未指定包的 `report` 每隔至少 24 小时按需检查一次。纯新增与诊断提示会自动更新，已有模板、规则或必需能力变化时只提示，`pack status` 可离线查看具体差异。`init-provider --template ID` 使用已接受的模板，已有绑定和任务保持原样。未部署公共源，订阅不启用反馈上传。
