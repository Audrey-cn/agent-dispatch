# 连续工程试点

[分组诊断](35-pilot-diagnostics.md)可按能力复核失败花费、通过组合、回退序号和计量缺口。

`study` 在本机登记新任务，固定输入和验收标准，再逐臂留存结果。它不启动执行器，不发送数据，不修改额度池或全局授权。复算沿用 [trial/v1](15-trials.md)。报告始终为 `savings_verified=false`。20 组是试点复盘门槛，无法凭此证明质量等价、订阅节省或通用收益。

| 组别 | 固定做法 | 证据 |
| --- | --- | --- |
| A | 主模型独做 | 独立验收后登记结果、尝试次数与消耗 |
| B | 宿主按旧流程逐项指定执行器，标记 `b_mode=host_directed` | 单列宿主派工。未测的人工耗时填 `human_ms:null`，不能把宿主执行时间算成人工时间 |
| C | Agent Dispatch 程序派工 | 关联原队列，用工单取回验收、尝试次数和已观测执行器用量 |

## 日常流程

复制[虚构配置](../examples/study.json)到私有目录。前瞻性真实工程任务用 `cohort=real`，历史回放用 `replay`，演练用 `synthetic`。按实物单位设置 `main_unit`、`currencies` 与 `pools`。一个库固定一种来源、单位和 B 组流程。三组独立工作，使用同一基线、材料、授权与验收标准，避免互见答案。

```bash
agent-dispatch --db jobs.sqlite3 study init pilot.sqlite3 settings.json
agent-dispatch --db jobs.sqlite3 study add pilot.sqlite3 case.json
agent-dispatch --db jobs.sqlite3 study status pilot.sqlite3
agent-dispatch --db jobs.sqlite3 study record pilot.sqlite3 demo arm.json
agent-dispatch --db jobs.sqlite3 study report pilot.sqlite3
agent-dispatch --db jobs.sqlite3 study diagnose pilot.sqlite3
```

1. `init` 独占创建私有试点库，不预建任务库。所有命令沿用同一个 `--db` 路径。输入 JSON 不能指定数据库。
2. 新任务执行前 `add` 一个 [trial 案例](15-trials.md)，只接受空的 `arms: []` 或 `{"id":"skipped","excluded":"privacy"}` 这样的排除项。任务书以实际交给执行器的 UTF-8 字节计算摘要，注意末尾换行。不得在看到结果后替换基线、删除失败、追加排除或调整顺序。纳入项按 ABC、BCA、CAB 轮换，先完成当前案例，最多 20 组，含排除项共 200 条。
3. 查看 `next_action`。`record` 表示按 `next.case`、`next.arm` 和 `next.contract_sha256` 执行并提交一臂。退出后用 `status` 继续，`plan` 包含登记与各臂录入的本机 Unix 时间。`add` 表示可登记下一例，`closed` 表示已到上限。每次只登记一臂，提交冲突时重新查进度。
4. 轮到 C 时，用此时生成的 `next.submission_key` 作为派工 `--key`。中断后复用原键，不能换单挑结果。录入 C 时用 `task_id` 替代 `accepted` 和 `attempts`。只认同一私有队列中该键生成、已至少尝试一次且最终核销的非探测工单。会核对任务、能力、会话、图片和已知的验收摘要。若队列无自动验收条件，应先依据已固定的标准独立复核，登记时附加 `--manual-criterion SHA256` 确认原标准。报告保留 `criterion_matched=false`，不会将其冒充自动验收。
5. 拒绝、回退、返工、接管和等待都要留下。按[各臂字段说明](15-trials.md)逐笔记录消耗，未测的计时和预算填 `null`，没有计量记录填 `costs: []`。执行器 token 与主模型开销分列，缺测不可用零补齐。
6. `report` 重新核对所有已登记 C 的证据。嵌套的 `report` 只复算完整配对，没有完整组时为 `null`。未完成案例仍在外层进度中。`study export pilot.sqlite3 NEW.json` 另存不覆盖的私有 `trial/v1` 快照，含工单 ID 和未完成臂。用 `trial plan NEW.json` 复查合同，全部完成后可用同一 `--db` 的 `trial report NEW.json` 复算。快照不含暂停记录、登记时间或宿主派工标签，保留原试点库用于审计。原报告字段 `no_improvement_vs_manual` 在这里指未优于宿主指定执行器的 B 组。

## 停止与复核

任一臂出现 `severe_omission`、`outside_scope` 或 `duplicate_effect` 时立即暂停。C 失败而 A 或 B 通过，两个条件一旦同时成立就暂停，含 C 先执行的轮次。登记已保存，`next_action=review` 且 `next=null`，无法继续加案例或写入下一臂。操作者需另行暂停相关实际授权、核实外部效果、定位并处理原因。确认可继续时使用当前 `paused.review_sha256` 和不含正文的复核代号。

```bash
agent-dispatch --db jobs.sqlite3 study review pilot.sqlite3 --resume SHA256 --reason scope-reviewed
```

旧摘要不能解锁下一次暂停。恢复只允许继续登记，历史失败、严重错误与原报告的复核提示仍保留。该机制不能拦截用户绕过试点直接发起的工单。

## 本地演练

在项目根目录运行以下代码。只创建临时文件，使用两行虚构输入和本地计数。A、B 由固定成功回执模拟，C 走本地 CLI 的正常提交和执行。演练不计入真实工程样本。

```python
import hashlib
import json
import subprocess
import tempfile
from pathlib import Path


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


with tempfile.TemporaryDirectory() as root:
    folder = Path(root)
    study = folder / "pilot.sqlite3"
    input_file = folder / "data.json"
    command = ["agent-dispatch", "--db", str(folder / "jobs.sqlite3")]

    def call(*args, text=None):
        raw = subprocess.check_output([*command, *args], input=text, text=True)
        return json.loads(raw)

    def save(data):
        input_file.write_text(json.dumps(data), encoding="utf-8")
        return input_file

    call("study", "init", study, "examples/study.json")
    brief = "demo\nsecond"
    case = {
        "id": "demo",
        "capability": "count",
        "baseline": "v1",
        "arms": [],
        "brief_sha256": sha(brief),
        "permissions_sha256": sha("local-only"),
        "acceptance_sha256": sha("2"),
    }
    status = call("study", "add", study, save(case))
    while status["next_action"] == "record":
        target = status["next"]
        row = {
            "arm": target["arm"],
            "contract_sha256": target["contract_sha256"],
            "errors": [],
            "effect": "none",
            "takeover": False,
            "repaired": False,
            "within_budget": None,
            "human_ms": None,
            "elapsed_ms": None,
            "costs": [],
        }
        if target["arm"] == "C":
            task = call(
                "submit",
                "--stdin",
                "--local-only",
                "--capability",
                "count",
                "--expect-sha256",
                sha("2"),
                "--key",
                target["submission_key"],
                text=brief,
            )
            row["task_id"] = task["task_id"]
            call("run", task["task_id"])
        else:
            row.update(accepted=True, attempts=1)
        status = call("study", "record", study, "demo", save(row))
    result = call("study", "report", study)
    assert result["completed"] == 1 and result["cohort"] == "synthetic"
    assert result["report"]["arms"]["C"]["accepted"] == 1
    assert result["report"]["relative_main_reduction"] is None
    print(result["report"]["decision"])
```

预期为 `non_live_only`。此处 `check_output` 仅用于确定会通过的演练。日常执行遇到非零退出，先按原工单核对最终状态，留存失败与费用。

## 证据边界

试点库按事务追加事件，校验摘要链，拒绝重复写入和覆盖。`status` 读取本地登记，后续写入、导出与复算会核对原工单和已记录的证据摘要。来源标签、A/B 执行过程、环境授权、工作副本基线、人工标准和本机时钟仍依赖操作者。摘要链可发现常见损坏，不能防止拥有文件权限者重写整库或回滚备份。只在本机私有目录保存试点库、队列和快照，禁止提交、公开或上传。

定向回归可运行 `uv run --no-sync pytest -q tests/test_study.py tests/test_trials.py`。
