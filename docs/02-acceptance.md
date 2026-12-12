# 验收场景与试点评估

## 可以立即回归

- `demo --scenario recover` 模拟进程报成功、交付为空。第一轮必须失败，第二轮输出确切结果才可验收。该演示抽象自 Oria 的任务书误读，未模拟真实文件权限。
- `demo --scenario exhausted` 最多执行两次，不交付空结果。执行器或验收器抛异常时停止，保留失败尝试。
- `plan examples/profile.json --capability summarize --local-only` 排除全部需要外部资源的路线。配置无效、重复字段或携带额外凭据字段时拒绝，不打印原始配置。
- 终态账本每轮保留一个独立尝试，分别标注 execution 和 recovery。当前内置任务无模型调用。真实执行器缺失的用量要记未知，不能照搬演示的零值。

## 已执行的隔离回归

- `tests/test_multiprocess.py` 用 6 个进程向新库同键提交，只产生一个任务。另测 CLI 在途取消、并发槽核销和进程认领后直接退出。仅在崩溃子进程内回拨时钟以触发超期回收。
- `tests/test_worker.py`、`tests/test_queue.py` 覆盖快照不随原文件变化、拒绝绑定改写、空结果返工、预算竞争与数据库权限。假 CLI 主动回显虚构环境变量时，原文不会进入 SQLite。
- `tests/test_http_api.py` 用回环服务验证请求、响应、失败、回执丢失、显式复核和缓存计数。测试没有使用真实模型。
- `tests/test_bridge.py` 使用可选 SDK 启动 stdio 子进程，并在重启服务后取回结果。未安装 SDK 时跳过真实 stdio 测试。
- `tests/test_ledger.py` 覆盖终态导出和多次尝试。用独立 UAEK 工具复算了首次失败后成功、再次失败、中途取消等模拟记录。尚无真实扣费验证。
- `tests/test_discovery.py` 验证目录、手填 ID、缺失额度、拒绝跳转和不完整响应。`tests/test_sessions.py` 与 `tests/test_preferences.py` 验证环境隔离、指纹变动、偏好越界和密钥回显。
- [真实 CLI 对照](05-sessions.md)使用单独的本地模拟服务，不进入默认 pytest，也不计入真实任务的降本样本。Windows 原生仅验证 API、模型目录和偏好文本等可移植子集，未验证原生 CLI 进程控制。
- `tests/test_stdin.py` 验证真实管道传递 UTF-8 字节与换行、拒绝超限和混合输入。`tests/test_http_api.py` 用同一组 API 契约覆盖文件、管道和资源库管道入口。原生 Windows 仅跑两种管道入口，工作区文件入口仍拒绝缺少安全文件描述符的平台。
- `tests/test_registry.py` 覆盖登记漂移、同池切换、锁定、资料范围、重复提交、选路依据与长驻 MCP 的变更拒绝。`tests/test_quota.py` 覆盖最后一次预留竞争、重置与回拨、重试和跨版本认领拦截。
- `tests/test_evidence.py` 和 `tests/test_comparison.py` 核对失败与取消保留、跨窗口返工、已知小计与未知总量。`tests/test_backup.py` 检查防覆盖、差异预览、摘要和受限备份。

## 直连与受管 CLI 配对实验

显式运行下列脚本会启动一次已安装的真实客户端。请事先审阅可执行文件和[会话预设](05-sessions.md)，按开发约定记录目标、额度池和预期时间。脚本使用临时配置、假密钥和回环模拟模型 `dispatch-fixture`。直连超时 10 秒，CLI 超时 25 秒。

```bash
client=codex  # 或 claude
.venv/bin/python integrations/check_pair.py "$client" "$(command -v "$client")"
```

同一任务书分别固定到直连和空状态 CLI，比较两份已独立核验的产物。要求两次上游请求都指向指定模型、没有工具声明、无凭据混入正文，且 `demo-pool` 预算三次保留一次后两条路线均被排除。该轮检查只做第三次预检，实际认领拒绝由队列专项测试单独覆盖。

| 2026-12-12 最终复验 | 直连 / CLI 耗时（秒） | 直连 / CLI 请求体（字节） | 验收 |
| --- | --- | --- | --- |
| Linux x86_64 / WSL · Codex | 0.016 / 0.769 | 166 / 22,349 | 各一次通过，零返工 |
| macOS x86_64 · Claude Code | 0.009 / 0.655 | 166 / 991 | 各一次通过，零返工 |

请求体含协议字段和客户端指令。只有固定答复与合成任务，不能按字节推算 Token、质量或收费。两组 `token_reduction_ratio` 均为 null，均不计入真实任务试点。

## 供应商和上游资料核对

- `tests/test_providers.py` 逐个检查 22 个模板的离线预览、生成、重读、预检与受限选路。另测百炼分页、匿名目录不送 Key、单次请求上限字段、手填与拒绝覆盖。`tests/test_sessions.py` 使用旧版本 `c216c25` 算出的三份固定指纹验证向后兼容。
- `tests/test_balance.py`、`tests/test_plan_usage.py`、`tests/test_model_info.py` 使用合成输入验证金额、订阅窗口、参考价、无响应和伪造字段。隔离回执不会触发请求重定向或追加派工。
- 单独执行 `agent-dispatch discover --provider openrouter` 和 `agent-dispatch model-info deepseek --fetch` 可读取两份公开目录。2026-12-12 前者返回 466 个 ID，后者取得 6,940,323 字节的快照，SHA-256 前缀为 `97bc33badd61`。以同一快照在 17 个有映射的预设上逐个列出 ID 并各取一份详情，共可列出 756 条组合。以 `~` 开头的别名保留原文。此处记录历史观测值，不能作为未来目录的固定断言。
- 上述公开查询无凭据。付费推理、真实账户余额、订阅扣额和模型验收仍未实测。复现时参照[供应商接入](07-providers.md)，按需将实时目录换成本地快照。

## 分发兼容和回流预览

```bash
uv sync --locked --extra mcp
uv run --no-sync pytest -q tests/test_packs.py tests/test_feedback.py
```

- 通过 87 项专项测试。旧包省略小版本、未来条目与扩展字节保真，未知必需项和坏引用拒绝或隔离。预览副本不能改写原配置。固定内置包第 1 版摘要，修改发布内容必须提升序号。JSON Schema 使用可选 MCP 环境已有的 jsonschema 库校验，基础环境无此依赖时跳过这一项。
- 模拟 HTTPS 请求检查无凭据、固定摘要、拒绝重定向和失败不落库。另测重名、改名、并存旧包、摘要损坏、低版本和不可用的旧差异。没有部署外部分发站。
- 合成 SQLite 日志和 Mirage 日统计分别验证字段过滤、分母、隐藏低频、缺失值和只读打开。测试不读取个人资料。适用边界见[分发包指南](09-packs.md)。

## 稳定通道与 Mirage 合成契约

```bash
uv sync --locked --extra mcp --extra updates
uv run --no-sync pytest -q tests/test_pack_release.py tests/test_updates.py
uv run --no-sync python integrations/mirage_feedback.py --mirage-root "$MIRAGE_CHECKOUT"
```

- 前两条使用项目隔离环境，签名和订阅专项共 46 项。临时密钥仅用于合成测试。HTTPS 请求使用模拟传输检查目标、无凭据、大小上限、超时与不中断原流程。文件分发实测从签名、订阅、模拟经过 24 小时，到自动更新诊断、待确认上限、按摘要接受、退出订阅。4096 改成 1900 的示例只影响之后的新配置。
- 最后一条是单独授权运行的集成测试，需要可信本地 Mirage 源码与 Node.js 22.13 或更新版本，本次使用 Node.js 26.12.1。复制该项目 `packages/core/src` 下的 `config/atomic.ts` 和 `inspector/usage-stats.ts` 到临时目录执行，以合成请求落盘，随后调用 Dispatch 的 `feedback-preview` 检查输出。没有读取真实统计、启动网关或写入另一个仓库。临时目录不提供系统级沙箱。
- 对含 `outcomes` 的本地工作树（统计文件源码 SHA-256 前缀 `e54b20b75a0b`）验证 4 项。旧版可在单独的临时目录按原相对路径分别保存 `git -C "$MIRAGE_CHECKOUT" show 4e7bbab:packages/core/src/config/atomic.ts` 和同提交 `inspector/usage-stats.ts` 两份输出，再用该目录作为 `--mirage-root` 并加 `--legacy`。旧版 3 项通过。旧版只能观察请求总数和错误比例区间，不支持结果或补救指标。
- SV9 首轮 784 项通过，签名器虽成功退出，但 [OpenSSL 旧算法组件的加载警告](https://cryptography.io/en/46.0.0/openssl/) 进入标准错误，导致一项严格输出断言失败。签名工具和相关独立 CLI 进程现在默认设置 `CRYPTOGRAPHY_OPENSSL_NO_LEGACY=1`，保留原始验签和错误流断言。复测 785 项通过，直接导入库的测试进程仍报告一条警告。仅为该测试进程使用相同设置后再跑一次，785 项通过且没有警告（43.14 秒）。未更改系统设置。
- 整个测试过程没有配置真实订阅或触发付费模型。上线还需要实际发布源、独立信任根和密钥维护。详见[稳定通道](10-stable.md)。

## 2026-12-12 · 监督与回收复验

```bash
uv sync --locked --extra mcp
uv run --no-sync pytest -q --cov=agent_dispatch --cov-report=term-missing
uv run --no-sync python integrations/supervised_dispatch.py
```

| 环境 | 最终测试结果 | 整链演练 |
| --- | --- | --- |
| 本机 macOS，Python 3.11 | 基础环境 1,022 通过、4 项可选依赖跳过。带 MCP 1,026 通过，覆盖率 97% | 通过 |
| SV9 macOS，Python 3.14 | 1,026 通过 | 通过 |
| SV1 WSL，Python 3.12 | 1,026 通过 | 通过 |
| SV1 原生 Windows，Python 3.14 | 可移植子集 706 通过、11 项 POSIX 文件与权限测试跳过 | 通过 |

- 新增[整链演练](11-supervision.md)写入持续集成配置。四个环境均观察到周额度耗尽时零请求、一次返工后验收、思考超限后核销和 429 冷却。合计四次回环请求。每台测试机使用独立的临时目录和锁定依赖，POSIX 远端测试进程设置 `CRYPTOGRAPHY_OPENSSL_NO_LEGACY=1`。原生 Windows 仅运行可移植子集，CLI 进程测试在 WSL 与 macOS 进行。
- `test_windows`、`test_supervision` 覆盖读数过期与回拨、并发刷新、跨轮预算和旧进程隔离。首次跨平台运行暴露了一个旧指纹测试依赖当前数据类字段的问题，使用 `623f6d3` 独立重算了样例绑定的旧指纹并固定为断言。
- `test_cli_events` 和 `test_streaming` 复现零宽字符、重复工具回执、等待权限、思考超限、断流与终止事件缺失。另在本机用合成 CLI 连跑 120 次快速退出，全部通过。
- `test_acceptance` 与 `test_waiting` 覆盖根值和局部验收、返工消息边界、合并等待与授权范围。`test_bridge` 使用真实 stdio 客户端验证重启后凭事件版本取回变化，未调用外部模型。
- 以上测试均不计入 20 组真实配对。未测主模型协调消耗、实际账户扣额或真实节省率。

## 2026-12-12 · 0.1.0 安装与整体验收

| 环境 | 结果 |
| --- | --- |
| 本机 macOS，Python 3.11 | 基础环境 1,270 通过，跳过 6 项可选依赖。带 MCP 1,276 通过，覆盖率 95% |
| SV9 macOS，Python 3.14 | 带 MCP 1,276 通过 |
| SV1 WSL，Python 3.12 | 带 MCP 1,276 通过 |
| SV1 原生 Windows，Python 3.14 | 可移植子集 918 通过，45 项 POSIX 文件、链接及 CLI 等测试按平台跳过 |

1. 使用 [AGENTS.md](../AGENTS.md) 的命令复验基础环境，再执行 `uv sync --locked --extra mcp`，重跑 pytest。远端在临时目录安装锁定依赖，POSIX 测试另设 `CRYPTOGRAPHY_OPENSSL_NO_LEGACY=1`。四个环境均验证本地回环监督流程。原生 Windows 没有执行整个 POSIX 套件。
2. [项目测试](../tests/test_agent.py)覆盖一次配置、撤销、同池择优、跨来源拒绝、状态证据分离及多类型 stdio。首次整套回归发现 SDK 默认错误流持有已关闭的测试句柄，现显式传入活动流。Windows 实机另复现 MCP 关闭作业时失去在途回执，见[后台说明](12-background.md)。受限宿主在预留前拒绝启动，独立终端执行相同任务后重连验证只发送一次。
3. [静态验收](14-patch-check.md)在临时 Git 仓库检查越界、原有和新增失败。[视觉回收](13-vision.md)覆盖同图不同问题、区域与并发，不允许自动批准。使用真实 API 和合成内容额外验证短题双并发、独立后台提取、按原始像素预期核对双色图。外部验证不在默认测试内。未向测试机发送账户凭据。
4. [探测](16-probe.md)计入池预算和冷却，排除在调序和试点统计之外。[三组评估](15-trials.md)验证缺失用量、失败成本、重复工单、合同变化、严重错误停止以及精确阈值。正式前瞻性工程样本 0/20。尚无节省率、质量等价或高并发容量结论。

## 持续验收目标（含未实现项）

| 情况 | 独立验收条件 |
| --- | --- |
| 任务书指向隔离范围之外 | 预检阻断或按副本内的有效引用修正，禁止靠模型遍历猜路径 |
| 首包很快，之后只有思考 | 不能以首包判定进展。守护触顶按预算停止或交还控制权 |
| CLI 无头等待授权 | 明确待授权或受阻，禁止擅自扩大权限 |
| 同一图片换了问题 | 复核焦点与区域，禁止直接沿用无关的视觉结论 |
| 外部写入后丢失回执 | 重启后先查询原提交，状态不明不重复执行。用户有意再次提交时允许新任务 |
| 两个会话共用同一额度池 | 并发预留总和不超过池上限，失败与取消可对账 |
| 旧策略或个人备份恢复 | 过期修复不自动应用，保留手工锁定，重验本机资源 |

## 如何判断值得扩展

建议连续选取 20 个符合预设条件的真实、可回放任务做探索性比较。记录排除原因。三组分别由强模型独做、人工派工和程序调度。固定输入、权限、工程基线和独立验收条件，轮换顺序。外部副作用使用隔离替身并标注。模拟题、历史回放和现场任务分开报告。

先看首次与最终通过率、严重遗漏、越界和返修。再分别计算主模型用量、外部现金及各订阅池消耗、等待与人工时间。所有尝试含失败、重试和接管均计入，按合格交付数作分母。计量缺失时保留缺失项，不能以 token 比例代替订阅额度。40% 是待验证的主模型可比用量节省目标。小样本不足以证明质量等价。
