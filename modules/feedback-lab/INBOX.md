# 维护者离线收件

用户自愿导出一份报告后，维护者可把获准研究的报告分批汇入同一份私有文件。一次只研究一个公开问题、一个声明版本、一个七天周期。换周期或改声明时使用新文件。组件本身不联网、不接收后台推送，也不读写用户的授权库。

## 独立使用

在安装了 Feedback Lab 的 Python 3.11+ 环境中运行。下面的示例仅使用虚构报告和临时目录。实际接入时，问题与声明由维护者预先确定。只接收经用户批准导出的规范字节，不接受任意日志或会话文件。

```python
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from feedback_lab.contribution import Question
from feedback_lab.inbox import ingest, inspect

question = Question("sample-app", "first-pass", 1, "仅供本地人工研究。")


def fixture(i):
    row = dict(
        question.public(),
        period=3,
        report_id=f"{i:032x}",
        size="20-49",
        rate="20-39%" if i < 6 else "60-79%",
    )
    return json.dumps(row, sort_keys=True, separators=(",", ":")).encode()


with TemporaryDirectory() as private:
    path = Path(private).resolve() / "period-3.inbox"
    assert inspect(question, path)["summary"]["period"] is None
    first = ingest(question, path, (fixture(i) for i in range(19)))
    assert first["added"] == 19 and first["summary"]["reports"] is None
    again = ingest(question, path, [fixture(0), fixture(19)])
    assert (again["added"], again["duplicates"]) == (1, 1)
    print(inspect(question, path)["summary"])
```

最终得到 20 份报告，结论为 `investigate_only`。6 份处于 `20-39%` 档，14 份处于 `60-79%` 档。这两个档占全部报告的比例分别显示为 `20-39%` 和 `60-79%`，其他档位显示 `suppressed`。这里统计的是报告的分布，不能据此计算所有原始任务的通过率。

接入 Agent Dispatch 后，可在已信任的本地目录中操作。下面的命令使用 POSIX shell，输入文件是用户分别交给维护者的原始导出件。首次使用前创建私有目录，放在项目、共享盘和同步目录之外。

```bash
mkdir -m 700 private-research
agent-dispatch research inbox private-research/week.inbox report-a.json report-b.json
agent-dispatch research inbox private-research/week.inbox report-c.json
agent-dispatch research inbox private-research/week.inbox
```

## 结果与限制

- `ingest(question, path, reports)` 接受规范报告的字节迭代器。单份不超过 1,024 字节，每批最多 4,096 份，含重复。一个收件文件最多保留 4,096 个唯一编号。批内与跨批的相同报告都只计一次。满额后仍可核对重复件。
- 回执 `feedback-lab.inbox-receipt/v1` 中，`added` 和 `duplicates` 仅统计本次输入，`summary` 复用 [贡献汇总](README.md#统计和解释)。`uploaded` 和 `release_authorized` 恒为 `false`。回执不显示任何报告编号、来源路径或逐份档位。
- 文件少于 20 份唯一报告时，`reports` 为 `null`、`share_by_band` 为空，结论为 `insufficient_evidence`。达到门槛后，某档及其余档的报告数均至少 5 份才显示该档的占比区间。单份报告在导出前已独立应用小样本限制。
- `inspect(question, path)` 和空批次只读，两个本批计数均为零。目录存在而文件尚未创建时返回空摘要，`period` 为 `null`。目录缺失、文件损坏或不匹配时会报错，保留现有内容。
- 同一编号内容不同、问题或声明不符、混期、输入超限都会整批拒收。格式校验、去重和文件校验和无法证明来源、授权真实性或用户独立性。重复查询可能暴露某份已知报告是否存在，收件文件及回执都应仅由受信维护者管理。报告只帮助选题，签发仍需[独立评审](REVIEW.md)和另行授权。

## 保管与清理

收件文件上限 320 KiB。文件仅保留格式版本、校验和、公开问题与声明的摘要、周期、按问题和周期计算的编号摘要、样本数档和比例档。原始任务、报告编号原文、个人授权、来源文件名不会写入收件文件。编号摘要可被持有原件的人核对，不提供匿名性保证。文件内容未加密。

选择由维护者独占的本机目录。POSIX 上目录与文件必须归当前用户，组和其他人无访问权限。建议使用目录权限 `0700` 和文件权限 `0600`。Windows 上请另行限制目录 ACL。拒绝多重硬链接文件、符号链接、目录联接、UNC 路径及 `..` 片段。首次写入依赖本地文件系统的硬链接能力，后续写入依赖同卷原子替换。不支持不受信任的并行写入者、共享网络盘或第三方同步程序。

同一目录中的写入通过临时目录 `.feedback-lab-writing` 串行。写入时先生成私有暂存文件，再发布已校验的完整状态。收到 `inbox_busy` 时稍后再试，不能直接移除其他进程的锁。异常断电或强制终止后，先确认没有写入者，再核对并清理遗留的暂存文件与锁目录。可按原批次重试，已提交的报告会去重。试验结束时停止所有读写，删除收件文件，并分别处理手动收到的原件、暂存副本和备份。用户撤回本机授权无法远程删除已交出的副本。
