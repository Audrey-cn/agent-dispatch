# 离线派工质量审计工具的交付与复验

[组装脚本](../integrations/engineering_delivery.py)围绕一个完整的小工具设计四个可独立验收的模块。最终应用只依赖 Python 3.11+ 标准库。它读取同一观察窗口的工单数、首轮自动通过数、最终通过数、累计用量和预算，计算质量与用量，给出下一步建议。它不会读取队列、联网或修改派工策略。

## 交付边界

执行器交付下列四份声明式 JSON。驱动、样例和使用说明由本仓库预先提供。驱动只按固定字段、取整方式与决策表读取数据，拒绝内容摘要变化。测试不加载或运行模型生成的程序。

| 模块 | 责任 | 独立验收要点 |
| --- | --- | --- |
| `fields.json` | 六项输入的范围和空值约束 | 明确哪些字段可为 `null`，区分布尔值与整数 |
| `metrics.json` | 首轮和最终通过率、含失败的每份交付用量 | 分子、分母、万分比和取整方向 |
| `actions.json` | 质量与预算的六种组合 | 超预算优先暂停，低质量复核，缺测补测 |
| `vectors.json` | 已知输入的三组验收向量 | 恰好达标、超限、零分母与缺失计量 |

该实验检验从任务分解到组合交付的流程。完整应用使用了预制的可信驱动，工程范围限于四个模块的配置与测试向量。四个模块属于同一份交付，不能当成四个独立软件项目。精确比对也可能拒绝功能接近的不同设计。

## 先在本机复核参考实现

下面的 Bash 命令在仓库根目录运行，使用已同步的隔离环境。仅生成独立参考应用，不消耗模型额度。

```bash
W=$(mktemp -d)
D=integrations/engineering_delivery.py
uv run --no-sync python "$D" plan > "$W/frozen.json"
uv run --no-sync python "$D" reference "$W/reference"
uv run --no-sync python "$D" verify "$W/reference"
uv run --no-sync python -I "$W/reference/audit.py" --self-test
uv run --no-sync python -I "$W/reference/audit.py" < "$W/reference/sample.json"
uv run --no-sync pytest -q tests/test_engineering_delivery.py
```

自测应返回 `{"passed": 3}`。样例含 20 张工单，首轮通过 17 张，最终通过 19 张，合计 2100 token，预算 2400 token，首轮要求 90%。结果应为首轮 8500、最终 9500、每份通过用量 111、预算 `within`、质量 `below`、动作 `review`。

结果来自完整输入的整数计算。通过率为万分数，向下取整。平均用量向上取整，分母为零或用量未知时为 `null`。总量和预算必须使用同一计量单位、同一来源。未实测的总量保留 `null`，不能用部分已知值代替。跨供应商 token 数无法直接换算为实际费用。

## 从已通过的派工计划组装

1. 在派工前保存 `plan` 输出。将其中的 `parts` 原样填入计划，另由宿主明确设定授权阶段、预算和重放条件。脚本的 `parts()` 返回相同的列表。不得将完整参考清单发送给执行器。每次只发送该模块的 `text` 和已授权的纠错提示。
2. 预览派工计划，固定 `plan_sha256`，保留原项目和原队列。对照组与试验组独立执行。只按事先批准的条件返工或接管尚未通过的模块。不修改参考答案、替换失败项或借用另一组的工单。
3. 等全部四项通过后，使用以下命令。`PLAN` 是派工计划文件，`SHA` 为该计划的批准摘要，`PROJECT` 与 `DB` 指向原项目和原队列。`W` 为上面的临时目录。输出目录必须尚不存在。

```bash
uv run --no-sync python "$D" cascade "$PLAN" "$W/app" \
  --if-plan "$SHA" --project "$PROJECT" --db "$DB"
uv run --no-sync python "$D" verify "$W/app"
uv run --no-sync python -I "$W/app/audit.py" --self-test
```

`cascade` 使用只读数据库快照核对原计划、冻结的任务书、每项验收条件、尝试记录及原始正文摘要。缺件、计划改变、复制到另一队列、身份未核对、待复核或存在未确认效果时均无法交付。通过后将四份原始 JSON 再做一次完整根值核对与规范化，写入新目录。程序从不采用候选提供的文件名、命令或可执行内容。自测只运行刚刚复核过的可信驱动，请在独占的私有目录内执行。

若只有独立文件，可在私有目录 `INPUT` 准备上述四个原始文件，运行 `uv run --no-sync python "$D" assemble "$INPUT" "$W/files-app"`。这一方式仅验证内容，无法证明来源。不得由此推断某次真实派工已完成。

## 复验口径

每个命令返回 `agent-dispatch.engineering-delivery/v1`。退出码 0 表示该模式的检查通过，2 表示文件、内容或条件无效。`verify_mode` 含义如下。

| 模式 | 证据 |
| --- | --- |
| `plan` | 参考清单与预期文件摘要 |
| `local_reference` | 仅由预先准备的完整参考值生成 |
| `accepted_modules` | 对外部四份文件进行内容核对 |
| `queue_snapshot` | 从同一已通过计划的原始工单重新组装，额外记录计划、合同与原始正文摘要 |
| `offline_recheck` | 对输出目录的七个文件逐字节重算，不执行任何目录内的代码 |

冻结清单 `parts_sha256` 为 `67688ab1ecaf36708662942383a2f76ad1aca7fdc8349c6b3245d653a2019132`。它是任务列表的规范 JSON 摘要，与包含授权范围、绑定和预算的计划摘要用途不同。`bundle_sha256` 为七个文件名与内容摘要组成的规范 JSON 的 SHA-256，本版应为 `5fe202cb9ec283c4709f41740e312b62e96918044a9226ba719800a8bdcdb5af`。ZIP 压缩包自身另行计算摘要。

规范化忽略对象键顺序和无意义空白，保留数组顺序、类型及取值。两个交付目录摘要相同只表示文件内容相同。质量回退、返工、接管和总开销要从各自的原始记录单独核对。
