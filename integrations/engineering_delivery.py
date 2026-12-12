"""Frozen engineering exercise. Assemble a standalone quality audit using inert JSON."""

import argparse
import hashlib
import json
import sqlite3
import sys
from contextlib import suppress
from pathlib import Path

from agent_dispatch.acceptance import SCHEMA, compile_contract, verify
from agent_dispatch.cascade_plan import SCHEMA as CASCADE_SCHEMA
from agent_dispatch.cascade_plan import compile_plan
from agent_dispatch.cascade_store import Snapshot
from agent_dispatch.feedback import FeedbackQueue
from agent_dispatch.preflight import MAX_BRIEF_BYTES
from agent_dispatch.private_files import encode_json, read_regular, write_bytes
from agent_dispatch.project import Project, load_project
from agent_dispatch.queue import Queue

PARTS_SHA256 = "67688ab1ecaf36708662942383a2f76ad1aca7fdc8349c6b3245d653a2019132"


def parts() -> list[dict]:
    """Create independent contracts. Send only the short text, never the reference."""
    prefix = (
        "为离线派工质量审计工具开发一个独立的 JSON 数据模块。"
        "只返回该模块的 JSON 值，不要代码围栏、注释、额外字段或解释。"
    )
    briefs = {
        "fields": (
            "实现输入校验配置。返回对象，每个键为字段名，每个值是三项数组"
            "[最小整数,最大整数,可为null的布尔值]，两端都包含。"
            "工单总数 tasks 范围 1 到 1000000。首轮通过数 first 和最终通过数 accepted"
            " 都是 0 到 1000000。实测用量 tokens 和预算 limit 是 0 到 1000000000。"
            "首轮通过率门槛 minimum_bps 是 0 到 10000。只有实测用量和预算允许 null。"
        ),
        "metrics": (
            "实现指标表。返回对象，键为输出指标名，值为四项数组"
            "[分子字段名,分母字段名,整数倍率,取整方式]。输入字段为工单总数 tasks、"
            "首轮通过数 first、最终通过数 accepted、全量用量 tokens。"
            "输出首轮通过率 first_pass_bps 和最终通过率 accepted_bps，"
            "都用万分数向下取整（floor）。每个最终通过工单的平均总用量"
            " tokens_per_accepted 不放大，向上取整（ceil）。"
        ),
        "actions": (
            "实现决策矩阵。返回两层对象，外层键是首轮质量 below（未达标）"
            "与 meets（达标），内层键是预算状态 over（已超）、unknown（缺测）、"
            "within（未超）。每个组合的值只填一个动作字符串，按如下优先级推导。"
            "已超预算一律 hold，否则质量未达标则 review，"
            "其余情况若缺测则 measure，全部过关才 keep。覆盖全部六种组合。"
        ),
        "vectors": (
            "编写验收向量。按输入顺序返回三个结果数组组成的二维数组。"
            "每个结果为 [首轮通过率万分数,最终通过率万分数,每份通过的平均用量,动作字符串]。"
            "两种通过率都除以工单总数后乘一万向下取整，平均用量是总用量除以最终通过数"
            "向上取整，缺测或分母为零填 null。总用量大于预算则 hold，否则首轮万分数"
            "低于 9000 则 review，其余缺测则 measure，否则 keep。"
            "三个输入均为 [工单总数,首轮通过数,最终通过数,总用量,预算]，"
            "依次是 [10,9,10,101,101]、[3,2,2,19,18]、[2,0,0,null,80]。"
        ),
    }
    reference = {
        "fields": {
            "tasks": [1, 1_000_000, False],
            "first": [0, 1_000_000, False],
            "accepted": [0, 1_000_000, False],
            "tokens": [0, 1_000_000_000, True],
            "limit": [0, 1_000_000_000, True],
            "minimum_bps": [0, 10_000, False],
        },
        "metrics": {
            "first_pass_bps": ["first", "tasks", 10_000, "floor"],
            "accepted_bps": ["accepted", "tasks", 10_000, "floor"],
            "tokens_per_accepted": ["tokens", "accepted", 1, "ceil"],
        },
        "actions": {
            "below": {"over": "hold", "unknown": "review", "within": "review"},
            "meets": {"over": "hold", "unknown": "measure", "within": "keep"},
        },
        "vectors": [[9000, 10000, 11, "keep"], [6666, 6666, 10, "hold"], [0, 0, None, "review"]],
    }
    return [
        {
            "id": key,
            "text": prefix + text,
            "acceptance": {"schema": SCHEMA, "checks": [{"path": [], "equals": reference[key]}]},
        }
        for key, text in briefs.items()
    ]


# The only executable file is this fixed driver. Its digest table is derived from
# the frozen reference, never from the submitted strings or their file names.
_DRIVER = r'''"""Audit one local aggregate. No credentials, queue access or network."""

import hashlib
import json
import sys
from pathlib import Path

DIGESTS = __FIXED_DIGESTS__
CASES = [
    (10, 9, 10, 101, 101),
    (3, 2, 2, 19, 18),
    (2, 0, 0, None, 80),
]


def load(name):
    path = Path(__file__).with_name(name + ".json")
    if path.is_symlink() or not path.is_file():
        raise ValueError
    with path.open("rb") as fp:
        raw = fp.read(65537)
    if hashlib.sha256(raw).hexdigest() != DIGESTS[name]:
        raise ValueError
    return json.loads(raw)


def unique(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError
    return fields


def audit(row, rules, metrics, actions):
    if type(row) is not dict or row.keys() != rules.keys():
        raise ValueError
    for key, (lo, hi, nullable) in rules.items():
        value = row[key]
        if nullable and value is None:
            continue
        if type(value) is not int or not lo <= value <= hi:
            raise ValueError
    if not row["first"] <= row["accepted"] <= row["tasks"]:
        raise ValueError
    data = {}
    for key, (top, bottom, scale, rounding) in metrics.items():
        n, d = row[top], row[bottom]
        if n is None or d == 0:
            data[key] = None
        elif rounding == "floor":
            data[key] = n * scale // d
        elif rounding == "ceil":
            data[key] = (n * scale + d - 1) // d
        else:
            raise ValueError
    quality = "below" if data["first_pass_bps"] < row["minimum_bps"] else "meets"
    budget = "unknown"
    if row["limit"] is not None and row["tokens"] is not None:
        budget = "over" if row["tokens"] > row["limit"] else "within"
    return {**data, "budget": budget, "quality": quality, "action": actions[quality][budget]}


def main():
    try:
        config = [load(name) for name in ("fields", "metrics", "actions")]
        expected = load("vectors")
    except (OSError, ValueError):
        sys.stderr.write('{"error":"invalid_module"}\n')
        return 2
    try:
        if sys.argv[1:] == ["--self-test"]:
            for example, answer in zip(CASES, expected, strict=True):
                row = dict(zip(("tasks", "first", "accepted", "tokens", "limit"), example))
                data = audit({**row, "minimum_bps": 9000}, *config)
                checks = ("first_pass_bps", "accepted_bps", "tokens_per_accepted", "action")
                if [data[k] for k in checks] != answer:
                    raise ValueError
            print(json.dumps({"passed": len(expected)}))
        elif len(sys.argv) == 1:
            raw = sys.stdin.buffer.read(65537)
            if len(raw) > 65536:
                raise ValueError
            print(json.dumps(audit(json.loads(raw.decode(), object_pairs_hook=unique), *config)))
        else:
            raise ValueError
    except (OSError, ValueError, OverflowError, RecursionError):
        sys.stderr.write('{"error":"invalid_input"}\n')
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
'''

_GUIDE = """# 离线派工质量审计

Python 3.11+，仅使用标准库。解压后进入本目录执行。

```bash
python -I audit.py --self-test
python -I audit.py < sample.json
```

使用一个观察窗口内的完整统计。每次从标准输入读一个 UTF-8 JSON 对象，最大 64 KiB。
tasks 为工单总数，first 为首轮自动通过数，accepted 为最终通过数。
tokens 为含失败与返工的全部 token，limit 为同口径预算。未实测或无预算时对应字段填 null。
minimum_bps 为首轮通过率门槛，9000 代表 90%。输入字段必须完整且不能重复。

首轮与最终通过率按万分数向下取整，每份通过的总用量向上取整。无通过项或用量未知时后者为空。
hold 表示已超预算，review 表示未达质量要求，measure 表示有待补测，keep 表示达到已设门槛。
动作仅供参考，不修改配置，不联网。单次复算完成返回 0，输入或模块异常返回 2。
"""

_SAMPLE = {
    "tasks": 20,
    "first": 17,
    "accepted": 19,
    "tokens": 2100,
    "limit": 2400,
    "minimum_bps": 9000,
}


def _digest(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _reference():
    specs = parts()
    if _digest(encode_json(specs)) != PARTS_SHA256:
        raise ValueError("changed_contract")
    return {p["id"]: encode_json(p["acceptance"]["checks"][0]["equals"]).decode() for p in specs}


def _bundle(artifacts: dict[str, str]) -> dict[str, bytes]:
    expected = _reference()
    if type(artifacts) is not dict or artifacts.keys() != expected.keys():
        raise ValueError("invalid_module_set")
    modules = {}
    digests = {}
    for p in parts():
        name = p["id"]
        contract = compile_contract(encode_json(p["acceptance"]))
        candidate = artifacts[name]
        if type(candidate) is not str or not verify(contract, candidate)["passed"]:
            raise ValueError("rejected_module_" + name)
        raw = encode_json(json.loads(candidate)) + b"\n"
        digests[name] = _digest((expected[name] + "\n").encode())
        if _digest(raw) != digests[name]:
            raise ValueError("module_digest_mismatch")
        modules[name + ".json"] = raw
    return {
        **modules,
        "audit.py": _DRIVER.replace("__FIXED_DIGESTS__", encode_json(digests).decode()).encode(),
        "sample.json": encode_json(_SAMPLE) + b"\n",
        "README.md": _GUIDE.encode(),
    }


def _receipt(files: dict[str, bytes], mode: str) -> dict:
    hashes = {name: _digest(raw) for name, raw in files.items()}
    return {
        "schema": "agent-dispatch.engineering-delivery/v1",
        "verify_mode": mode,
        "parts_sha256": PARTS_SHA256,
        "files_sha256": hashes,
        "bundle_sha256": _digest(encode_json(hashes)),
        "candidate_code_executed": False,
    }


def assemble(artifacts: dict[str, str], output: Path) -> dict:
    """Check all four original JSON strings before creating a new private directory."""
    files = _bundle(artifacts)
    try:
        output.mkdir(mode=0o700)
    except FileExistsError:
        raise ValueError("output_exists") from None
    created = []
    try:
        for name, raw in files.items():
            dest = output / name
            write_bytes(dest, raw)
            created.append(dest)
    except BaseException:
        for path in created:
            with suppress(OSError):
                path.unlink()
        with suppress(OSError):
            output.rmdir()
        raise
    return _receipt(files, "accepted_modules")


def assemble_cascade(
    project: Project, q: Queue, plan_path: Path, expected_plan: str, output: Path
) -> dict:
    """Read one already accepted snapshot. Never provision a queue or request a retry."""
    reader = FeedbackQueue(q.path)
    plan = compile_plan(project, reader, plan_path)
    if plan.sha != expected_plan:
        raise ValueError("stale_cascade_plan")
    if plan.contract != _digest(encode_json([CASCADE_SCHEMA, "brief", parts()])):
        raise ValueError("wrong_delivery_contract")
    with reader._connect() as db:
        snap = Snapshot(plan)
        snap.read(db)
        if not snap.registered or snap.report()["state"] != "accepted":
            raise ValueError("delivery_incomplete")
    project.require_current()
    return {
        **assemble(snap.bodies, output),
        "verify_mode": "queue_snapshot",
        "plan_sha256": plan.sha,
        "contract_sha256": plan.contract,
        "artifact_sha256": {key: _digest(body.encode()) for key, body in snap.bodies.items()},
    }


def _check_directory(directory: Path, names) -> None:
    if (
        directory.is_symlink()
        or not directory.is_dir()
        or {p.name for p in directory.iterdir()} != set(names)
    ):
        raise ValueError("invalid_module_set")


def verify_bundle(directory: Path) -> dict:
    """Compare with the frozen package locally, without importing the assembled files."""
    expected = _bundle(_reference())
    _check_directory(directory, expected)
    for name, raw in expected.items():
        if read_regular(directory / name, MAX_BRIEF_BYTES, "invalid_bundle") != raw:
            raise ValueError("invalid_bundle")
    return _receipt(expected, "offline_recheck")


def main(argv=None):
    parser = argparse.ArgumentParser(description="离线组装并核对质量审计 CLI")
    commands = parser.add_subparsers(required=True, dest="action")
    commands.add_parser("plan", help="输出冻结的任务与验收条件，执行器只接收 text")
    commands.add_parser("verify", help="按固定摘要复核交付目录").add_argument("path", type=Path)
    commands.add_parser("reference", help="生成独立参考应用").add_argument("output", type=Path)
    build = commands.add_parser("assemble", help="验收四个 JSON 数据文件并生成应用")
    build.add_argument("path", type=Path)
    build.add_argument("output", type=Path)
    linked = commands.add_parser("cascade", help="在原数据库复核同一已通过计划并组装")
    linked.add_argument("path", type=Path)
    linked.add_argument("output", type=Path)
    linked.add_argument("--if-plan", required=True)
    linked.add_argument("--project", type=Path, default=Path(".agent-dispatch"))
    linked.add_argument("--db", type=Path)
    args = parser.parse_args(argv)
    try:
        if args.action == "verify":
            result = verify_bundle(args.path)
        elif args.action == "reference":
            result = {**assemble(_reference(), args.output), "verify_mode": "local_reference"}
        elif args.action == "cascade":
            project = load_project(args.project)
            reader = FeedbackQueue(args.db or args.project / "jobs.sqlite3")
            result = assemble_cascade(project, reader, args.path, args.if_plan, args.output)
        elif args.action == "assemble":
            names = {p["id"]: p["id"] + ".json" for p in parts()}
            _check_directory(args.path, names.values())
            payload = {
                k: read_regular(args.path / name, MAX_BRIEF_BYTES, "invalid_module").decode()
                for k, name in names.items()
            }
            result = assemble(payload, args.output)
        else:
            result = {**_receipt(_bundle(_reference()), "plan"), "parts": parts()}
    except (
        OSError,
        UnicodeError,
        sqlite3.Error,
        json.JSONDecodeError,
        RecursionError,
        OverflowError,
    ):
        print('{"error":"invalid_delivery_input"}', file=sys.stderr)
        return 2
    except ValueError as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=True, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
