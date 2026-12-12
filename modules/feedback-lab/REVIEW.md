# 从研究证据到发布评审

`feedback_lab.review` 只计算配对评估结果。传入本地结构化证据，取回不含逐项记录的评审摘要。程序不收集统计、不联网、不执行被评估的内容，也没有签名或修改配置的权限。

## 试跑

在本模块根目录运行。Python 3.11+，无第三方运行时依赖。若已安装模块，可移除 `PYTHONPATH=src`。

```bash
PYTHONPATH=src python - <<'PY'
import json
from pathlib import Path

from feedback_lab.review import evaluate

data = json.loads(Path("examples/review.json").read_text(encoding="utf-8"))
result = evaluate(data)
print(result["decision"], result["issues"])
PY
```

[虚构样例](examples/review.json)只有两组配对的合成数据，输出 `insufficient_evidence`。即使候选数值更好，仍不能据此进入发布评审。

## 输入契约

输入为已解析的 `feedback-lab.evaluation/v1` JSON 对象。所有字段必填，拒绝额外字段、自由文本、文件路径、设备和用户标识。所有摘要使用 64 位小写十六进制 SHA-256。此接口用于维护者的本地独立评估，不能把用户贡献报文直接当作输入。

| 字段 | 定义 |
| --- | --- |
| `schema`、`candidate_sha256` | 固定协议名与本次待发布候选原始字节的摘要 |
| `plan.baseline_sha256` | 已知基线版本的内容摘要，需与候选不同 |
| `plan.checks_sha256` | 预先批准的验收规范摘要，覆盖检查器版本、样本清单及顺序、采样与计量方法、用途、范围及有效期 |
| `plan.min_pairs` | 预先要求的配对数下限，整数 20 到 1024。20 只是一项最低筛选要求，不代表统计显著性 |
| `plan.independent` | 布尔值。由评估方确认检查器和留出题与候选生成和调优过程分离 |
| `plan.usage_unit` | `requests`、`tokens` 或 `microunits`。一次比较只能采用一个可比单位。使用百万分之一的计量单位时须在验收规范中固定原始单位 |
| `cohort` | 独立留出用 `holdout`。观察数据、模拟和回放分别用 `observation`、`synthetic`、`replay`，只能用于定位问题和演练 |
| `pairs` | 最多 1024 项。按预先约定的顺序逐项记录同一道任务的 `baseline` 与 `candidate`，每侧均含 `passed`、`usage`、`elapsed_ms` |
| `safety` | `privacy`、`permissions`、`effects` 分别检查隐私、权限、外部效果。每项均为布尔值或 `null`。只有显式通过的检查才能放行 |

`passed` 表示独立验收结果，取布尔值或 `null`。收到技术回执或由操作人同意使用，不能替代预定验收。每项用量及耗时均为非负整数，最高 `8796093022207`。从首次提交到交付或终止，须涵盖失败、等待、重试、复核和接管。未知值一律填 `null`。任何一项计量未知时该侧对应总量也保留 `null`，同时统计缺测数。

## 如何判定

1. 检查隐私、权限和外部效果。任一项失败立即符合拦截条件。逐对检查结果，基线通过而候选拒收的项目即使只有一项，也不能用其他新增通过抵消。
2. 对用量、耗时各自比较两组总消耗除以各自通过数，另比双方共同通过项目的总量。任一比较出现退化即拦截。没有共同通过项时保留证据缺口。
3. `decision` 优先返回 `blocked`，其次是样本不足、检查未完成、缺测、基线未变或来源不合格等导致的 `insufficient_evidence`。同时保留全部 `issues`。仅当两类问题都不存在时返回 `eligible_for_review`，表示候选可交给独立维护者进一步审核。
4. `feedback-lab.review/v1` 返回候选、计划与证据摘要和配对汇总。即使符合评审条件，仍需复核时间和样本的代表性。一次比较只覆盖声明的计量单位，不能从请求数直接换算到账单或人工耗时。

## 宿主如何接入

```python
from hashlib import sha256

from feedback_lab.review import verify_review


def check_candidate(
    evidence: object, candidate_bytes: bytes, trusted_plan_sha256: str
) -> dict[str, object]:
    return verify_review(
        evidence,
        sha256(candidate_bytes).hexdigest(),
        expected_plan_sha256=trusted_plan_sha256,
    )
```

`verify_review` 始终从证据重算，拒绝传入旧结果代替证据。格式不符、候选不符、计划不符、未达到评审条件依次对应 `ValueError` 的四种错误码 `invalid_evaluation`、`review_target_mismatch`、`review_plan_mismatch`、`review_not_eligible`。省略可选的 `expected_plan_sha256` 只适合无可信计划可比较的本地诊断，不可用于正式发布。

计划摘要针对 `plan` 对象，证据摘要针对整个评估输入。计算时采用 `json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")` 的字节。宿主须**从独立审批记录**取得计划摘要，另外确认评估证据的来源与完整性，落实样本清单校验、去重、同条件执行及留出集隔离。摘要本身无法认证来源，复制一份数据并更改来源字段也不能使其成为真实独立证据。宿主从文件读取时应限制字节数，拒绝重复字段和非有限值。签名、分发、回退及本地授权由宿主单独处理。
