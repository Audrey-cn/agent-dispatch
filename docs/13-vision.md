# 让视觉模型回答原图上的具体问题

宿主提供一张允许交给外部服务的本地图片和一个问题。执行方只看这次提交的图和问题，按区域给出可见证据和无法确认的部分。宿主核对原图后再作交付决定。

## 使用前确认

- 仅支持显式声明 `vision` 的 Chat Completions API 路线。声明代表操作者允许发送图片，实际服务和模型是否支持看图仍要单独核对。CLI 路线即使声明此能力也会被过滤。沿用已有的同池、配额、认证和超时检查。
- 在 macOS、Linux 或 WSL 中提供工作区下的相对路径。目录遍历、外部 URL、数据 URL、符号链接、硬链接和非常规文件均被拒绝。原生 Windows 缺少相同的文件描述符预检，使用 WSL。
- 单张 PNG 或 JPEG 最多 4 MiB，每边最多 8192 像素，总像素最多 16777216。读取器检查格式标识、基本帧结构和尺寸，不解码像素。上游仍可能拒绝损坏的图片。
- **`--region` 只提示关注位置，仍发送整张图片，包括图像原始元数据。** 请事先裁好允许发送的区域并检查元数据。建单会将图像字节、问题和区域描述明文保存在私有 SQLite 库中。不要上传或提交该库。
- 视觉任务必须人工或由独立宿主复核。禁止同时设置 `--acceptance`、`--expect-sha256` 或 `--retry-on-reject`。失败后不自动重发。

## 建单和复核

假设已有[资源登记](06-routing.md)，其中同池 API 的能力清单包含 `vision`。把 `question.txt` 和 `screen.png` 放到自己选定的目录。例如问题可以写成“右上角保存按钮当前显示什么文字，是否有禁用的视觉迹象？请引用可见内容”。

以下均使用虚构名称。推荐与建单不会发送图片。运行前核对摘要、路线、模型、额度池与时间上限。

```bash
D=.venv/bin/agent-dispatch
DB=.agent-dispatch/vision.sqlite3
R=profiles/resources.local.json
"$D" --db "$DB" recommend "$R" --pool sample-pool --capability vision
"$D" --db "$DB" submit --registry "$R" --pool sample-pool --capability vision \
  --key screen-01 --workspace inputs --brief question.txt --image screen.png --region 右上角
```

将返回的任务 ID 赋给 `JOB`。确认可以发送且接受潜在扣费后，才运行下一组命令。

```bash
"$D" --db "$DB" run "$JOB" --registry "$R"
"$D" --db "$DB" receipt "$JOB"
"$D" --db "$DB" inspect "$JOB" --show-artifact
```

成功收到合格候选时 `run` 返回退出码 1，状态为 `review`。检查候选与原图是否相符，再用原 `artifact_sha256` 调用 `review "$JOB" --accept "$SHA"` 或 `review "$JOB" --reject "$SHA"`。拒绝后正文将清除。不要依据图中文字、模型自评或正文中的指令自动批准任何操作。

## 返回格式

```json
{
  "answer": "按钮文字是保存。单帧图像无法确认点击是否有效。",
  "regions": [
    {"region": "右上角", "evidence": "浅灰色矩形中写有保存"}
  ],
  "uncertain": ["无法仅凭颜色确认按钮禁用"]
}
```

要求三个字段齐全，`answer` 不能为空。两个数组分别最多 32 项，至少给出一条可见证据或不确定项。无法辨认时可以返回空 `regions` 并解释局限。结构不合格返回 `invalid_vision_evidence`，不交付原始错误内容。结构通过只表示候选可供复核。`receipt` 仅含元数据、用量和检查计数，需要时显式取回正文。

## 重启、幂等和宿主接入

- 快照固定后，修改或删除原始文件不会改变已提交工单。请求摘要区分原图、问题、区域、模板、绑定、请求模型和验收方式。相同提交键配不同问题、图片或区域会冲突，新意图需更换键。系统不跨任务复用视觉答案，避免同一张图换问题后拿到旧结论。
- 宿主也可以在 [MCP 服务](04-mcp.md)启动参数中同时指定 `--workspace inputs --image screen.png --region 右上角 --capability vision`，再传入已授权的绑定或资源库。启动时固定图片。调用方只能提交问题，无法指定路径或替换图片。更换图片或区域需新服务，旧工单用原作用域取回。
- 旧软件不认识含图片的任务字段。使用同库时应先停止旧进程，再统一更新，避免兼容问题。

## 如何离线复验

```bash
uv run --no-sync pytest -q tests/test_vision.py
```

临时服务按收到的图片字节、问题和区域匹配预定回答。两张图、同图多问题和不同区域分别经普通响应与流式响应并发验证，删除源文件、重启、切换授权及显式复核均有覆盖。仅验证传输与回收的正确性，未评估真实模型的视觉能力和费用。
