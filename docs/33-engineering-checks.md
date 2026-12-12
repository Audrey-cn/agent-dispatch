# 工程补丁的独立复验

已有独立审核过的本地参考提交时，审核者可以在派工前用 `patch-plan` 固定目标，在收回补丁后用 `patch-verify` 复算。适合指定版本移植、配置同步、已知修复复现。检查器不运行候选或参考代码，不写工作树，不改变工单状态，也不会合并补丁。

遇到新功能、开放式故障排查或多种正确实现时，参考目标可能过窄。可用 [patch-check](14-patch-check.md) 查看静态差异和 JSON 规则，按需另行授权受信测试。任一静态匹配都不足以证明运行时行为、质量等价或额度节省。

## 先固定目标

1. 从受信仓库选择两个完整 Git 提交 ID 和一组精确路径。审核者须确认参考提交已独立审核，目标文件确实满足任务要求，也要核对未纳入的依赖。只向执行器提供获准的基线材料和任务书，避免泄露参考答案。
2. 用同一计划验收各组。保存计划 JSON、`plan_sha256` 和实际发出的任务书 UTF-8 原文摘要。将它们与试点登记记录一起保存在私有目录，避免运行后再选模式、路径或参考版本。摘要本身不能证明登记时间或操作者身份。
3. 只收一份带末尾换行的 unified diff，不代替执行器修剪代码围栏、还原截断或补写行号。若需返工，保留首次交付与失败。

以下 Bash 示例沿用预先保存的仓库、提交、文件、计划和任务信息。可以重复指定 `--allow`。

```bash
D=.venv/bin/agent-dispatch
options=(--repo "$REPO" --base "$BASE" --reference "$REFERENCE" --allow "$FILE" --mode bytes)
"$D" patch-plan "${options[@]}"
```

计划 `agent-dispatch.patch-plan/v1` 记录两端提交、路径、Git 文件模式、文件内容摘要、预期变更集合、比较方式、Python 精确版本及固定解析脚本摘要。文件清单按名称排序。没有变化的文件可作为保护项，至少一项必须有变化。只比较清单内的文件，不能据此判断整个提交已复现。

| 模式 | 通过条件与限制 |
| --- | --- |
| `bytes`（默认） | 清单中每份重建文件均与参考的全部字节匹配，包含注释、空格和末尾换行。参考中的 Python 要能解析，JSON 不允许重复键及非有限数值。 |
| `python-ast` | 仅限 `.py`。逐文件匹配 Python 语法树和注释文本、注释行号。可容许冗余括号、部分空白和引号差异。变更文件的基线和目标都要能解析，且树与注释的组合摘要须不同。 |

Python 解析子进程使用 `-I -B -S`，时间上限 3 秒，拒绝非 UTF-8 源码声明、BOM、双向控制符等格式字符、超过 16,000 个节点或深度超过 80 的树。树比较忽略通常的源位置，保留类型注释和文档字符串。读取源码、行号、堆栈等操作可能区分树相同的写法。这类要求应选 `bytes`。两种模式都使用计划里的 Python 版本复算。

## 从原件复算

```bash
# 独立保存的候选原件
"$D" patch-verify "${options[@]}" --if-plan "$PLAN_SHA" --patch "$PATCH"

# 工单原件
"$D" --db "$DB" patch-verify "${options[@]}" --if-plan "$PLAN_SHA" \
  --task "$JOB" --if-brief "$BRIEF_SHA"

# 使用同一份预先留存的证据摘要核对复验
"$D" --db "$DB" patch-verify "${options[@]}" --if-plan "$PLAN_SHA" \
  --task "$JOB" --if-brief "$BRIEF_SHA" --if-evidence "$EVIDENCE_SHA"
```

- 文件输入只记录文件内容，不证明执行器来源。工单输入从现有本地数据库的一个只读快照读取，要求任务书摘要吻合，状态为 `review` 或 `accepted`，最后一次尝试已结算，状态事件、交付摘要和观察记录一致。拒绝探测任务、声明外部写入的批次节点、工具回执和相互矛盾的执行状态。
- 两个入口都按 [补丁输入边界](14-patch-check.md#输入边界) 校验。只接受 1 至 16 个现有普通文本文件，每个最多 256 KiB，补丁最多 64 KiB。拒绝变更文件模式、换名、文件增删、常见测试路径、链接、路径越界及缺项。只用 Git 提交对象读取基线，逐块核对行号和原文，在临时副本用 `git apply --no-index` 再重建一次，两份结果必须一致。补丁头中自述的对象 ID 不能充当文件摘要。
- `agent-dispatch.patch-verify/v1` 返回计划、交付及证据摘要，逐文件列出重建摘要、`byte_match` 和 `passed`。工单回执还绑定任务与尝试 ID、任务书、规格、路由决策、状态事件和尝试历史的摘要。任一复核决定改变状态后，先前证据摘要都会失效。应保存原回执，并为新状态重新复算。报告始终标记 `candidate_executed=false` 和 `behavior_verified=false`。
- 退出码 0 表示匹配目标，1 表示补丁不适用、越界或未匹配，2 表示输入、计划、证据或本地检查条件有误。请按 `reason` 或 `error` 记录。复核时从原件重算，拒绝直接采用候选自报的通过结果。摘要用于与先前保存的可信记录核对，无法防止同时替换原件和所有记录。

在 [三组试点](25-study.md) 中，A 组主模型和 B 组宿主派工可复验独立保存的原件，C 组应核对原工单。各组保留相同验收标准和各自耗时、失败、返工记录。B 组人工监督耗时保持未知。复验不代替试点登记或工单审核。

## 仓库历史回放

选取本项目历史中 `selection.py` 增加候选等待选项的变更。目标包含默认关闭等待、向绑定预检传入该选项和按可用性排序。下面从受信提交取出该文件的原始差异，另造两个对照。此回放验证检查器能否判别已知差异，未调用模型，不计入前瞻性真实任务。

在保留这两个提交的仓库根目录执行，工作树里的未提交修改不会进入样本。

```bash
uv run --no-sync python - <<'PY'
import json
import subprocess
import tempfile
from pathlib import Path

base = "5a13aa74e68a68009cf826938f423d3c02ecac48"
reference = "17cd2f42c08dc5a646f9bf53ce3a9b03800ff4b6"
path = "src/agent_dispatch/selection.py"
args = ["--repo", ".", "--base", base, "--reference", reference, "--allow", path]
original = subprocess.check_output([
    "git", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--abbrev=7",
    "--unified=3", base, reference, "--", path,
])
old = b"+        allow_wait: bool = False,"
assert original.count(old) == 1
variants = {
    "original": original,
    "spaces": original.replace(old, b"+        allow_wait: bool=False,"),
    "wrong": original.replace(old, b"+        allow_wait: bool = True,"),
}
with tempfile.TemporaryDirectory() as root:
    candidate = Path(root) / "change.patch"
    for mode in ("bytes", "python-ast"):
        opts = [*args, "--mode", mode]
        plan = json.loads(subprocess.check_output(["agent-dispatch", "patch-plan", *opts]))
        print(mode, plan["python"], plan["plan_sha256"])
        for label, raw in variants.items():
            candidate.write_bytes(raw)
            run = subprocess.run([
                "agent-dispatch", "patch-verify", *opts, "--if-plan", plan["plan_sha256"],
                "--patch", str(candidate),
            ], stdout=subprocess.PIPE)
            assert run.returncode in (0, 1)
            report = json.loads(run.stdout)
            assert not report["candidate_executed"] and not report["behavior_verified"]
            print(label, report["reason"], report["artifact_sha256"])
PY
```

2026-12-12 在 Python 3.11.17 上的离线结果如下。

| 差异 | 字节比较 | Python 树和注释比较 |
| --- | --- | --- |
| 原始历史补丁 | 通过 | 通过 |
| 仅去掉默认值两侧的空格 | 目标不匹配 | 通过 |
| 将等待默认值由 `False` 改为 `True` | 目标不匹配 | 目标不匹配 |

原始补丁 SHA-256 为 `3e1ad09c047b1201384b1c8fb0120d57e1e56ab03bdc0040aca7a50c4318d5c8`。Git 的差异生成选项和对象缩写可能影响补丁字节。该环境下 `bytes` 计划摘要为 `a8ff49efe19c70ccd50f2759f7199c3c70c8e1d1376974ffd0081f6fc13a77b6`，`python-ast` 计划摘要为 `859fd9db36862add053665f0fd1e6ee8986de4f7277bcc54d90040f69f757636`。

单测使用隔离仓库和虚构工单，可独立运行。

```bash
uv run --no-sync pytest -q tests/test_patch_verify.py tests/test_patch_check.py
```
