# 宿主离开后继续完成一次派工

一次 `start` 只启动指定工单的独立工作进程。它会在原额度池中认领、执行和验收，结束后退出。其他排队任务保持原状。适合宿主想先继续处理其他工作，或需要关闭当前命令窗口再回收结果的场景。

## 本地演练

在仓库根目录用 `uv sync --locked` 安装项目。后台子进程使用当前 Python 的隔离模式加载已安装的包，不能依赖临时的 `PYTHONPATH` 或当前目录里的代码。以下命令使用新临时库，不请求外部模型。

```bash
D=.venv/bin/agent-dispatch
DB="$(mktemp -d)/queue.sqlite3"
JOB=$(printf 'first\n\nsecond\n' | "$D" --db "$DB" submit --stdin --key local-trial \
  | .venv/bin/python -c 'import json,sys; print(json.load(sys.stdin)["task_id"])')
"$D" --db "$DB" start "$JOB"
"$D" --db "$DB" wait "$JOB@1" --timeout 10
"$D" --db "$DB" receipt "$JOB"
"$D" --db "$DB" inspect "$JOB" --show-artifact
```

`start` 等待工作进程在队列中成功认领。返回的是当时的紧凑回执。短任务可能已经 `accepted`，长任务一般显示 `running`。退出码 0 表示收到认领确认。交付前要检查最终状态。示例中初始版本为 1，最终应看到 `accepted` 和正文 `2`。等待时若只收到在途状态，继续用刚收到的 `revision` 等待后续变化。

## 外部执行与 MCP

- 固定外部路线使用 `start ID --binding FILE`。通过资源库建单使用 `start ID --registry FILE`，执行前重新核查登记、范围和绑定。两项互斥，无法再按另一条路线重选。检查[同池派工](06-routing.md)与[回收流程](11-supervision.md)。
- 启动前向用户说明执行器、模型、额度池、任务和预计时间。原工单的返工许可、预算、时限和验收条件仍然有效。工作进程不会自行扩权。
- MCP 先 `submit_task`，再 `start_task({"task_id":"已提交的ID"})`。只传任务 ID。用 `wait_tasks` 或 `inspect_task` 获取进度。服务重启后，使用原私有库和同一授权范围继续等待。需要一次同步等到结束时仍可用 `run_task`。同一单不要同时调用两种入口。
- 任务书、会话及图片从私有队列读取。工作进程经专用匿名管道接收选定绑定及所需凭据，启动命令无正文、凭据或用户目录参数。不会复用宿主或 MCP 的标准流。CLI 仍由原来的单次隔离环境执行。任务库含明文快照，须保护本机访问权限。

## 中断与恢复

| 现象 | 如何处理 |
| --- | --- |
| `pool_busy`、额度不足、窗口暂停或冷却 | 查看原工单回执和当前池状态。未能认领不会新增尝试。首次任务仍待运行时，可在限制解除后按原 ID 启动 |
| `not_pending` | 工单已经被认领或处于其他状态。检查原 ID，避免重复创建 |
| `background_host_restricted` | 当前 Windows MCP 宿主限制子进程寿命，或无法确定限制。拒绝启动时未认领、不发请求。保持宿主在线使用 `run_task`，或由独立终端的操作者核对原单后用 `start ID --registry FILE` 启动同一笔任务 |
| `background_unavailable` | 工作进程或队列无法打开。核查安装、系统进程限制和权限，再检查原单 |
| `background_unconfirmed` 或宿主在启动时掉线 | 认领确认丢失，执行可能已经开始。在原库查询同一工单，禁止据此更换提交键或自动重发 |
| `running` 或 `cancelling` | 要停止时用 `cancel ID`，继续等回执。关闭前台窗口不等于取消 |
| 工作进程或机器异常中断 | 超过执行期限和宽限期后运行 `recover`。进入 `uncertain` 的工单保留并发占位，必须核对外部影响、扣额和实际停止情况，才能执行 `resolve ID --confirmed-stopped ATTEMPT_ID` |

后台进程依赖本机继续运行。POSIX 使用独立会话，原生 Windows 使用独立进程组和分离的控制台，外部 CLI 进程控制仍需 POSIX。父进程管理器若强制终止整个进程树、用户注销或系统重启，都可能打断工作。没有常驻服务、开机自启或自动重放。启动握手最多等待 15 秒，任务本身受已绑定的总超时控制。

Windows MCP 的 `dispatch_info` 会报告 `background_supported`。如果[当前作业对象](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-queryinformationjobobject)设置了[关闭时结束所有关联进程](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_limit_information)的标志，服务拒绝 `start_task`。没有尝试改写宿主策略。原生 Windows 验证了受限宿主拒绝、独立终端启动同一笔待执行工单、宿主重连后回收。终端自身也可能受生命周期管理，长任务推荐使用 WSL 或受控常开终端。

## 复现宿主重启验证

```bash
uv sync --locked --extra mcp
uv run --no-sync pytest -q tests/test_background.py tests/test_bridge.py
```

测试通过本地回环服务故意延迟响应。先确认原 CLI 或 MCP 进程退出，再放行响应并从同一队列恢复。检查只有一次请求、一次预留，以及独立验收的最终状态。还验证并发抢单、授权变更、丢失启动确认、取消核销和不继承无关凭据。
