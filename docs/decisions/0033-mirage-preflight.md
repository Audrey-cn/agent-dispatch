# ADR 0033 · Mirage 0.6.2 / Dispatch 0.10.0rc8 预发布加固

状态：候选变更。分支和 Draft PR 不等于发版；以最终提交的 GitHub Actions 日志为验收凭据。

## 队列与恢复边界

- 桌面显式改变基础限额时，旧的追加链转入 `pool_extension_history`，保留追加和已消耗的记录，不重置已用次数。自动同步同一个基础限额不退休有效追加。基础限额、有效限额和已用量不得混为一谈。
- 资源池变更由私有的进程中断日志 `.pool-pending`、文件原子替换和 SQLite 写事务协调。写锁拿不到时不能回成功；未提交恢复上一次文件，已提交则只清理日志。看到未完成标记时不使用混合代次的项目与绑定。不要手工删日志，或在其他程序仍写库时复制数据库。备份时先关闭写入，按 SQLite 的备份方式处理数据库和 WAL。此设计针对进程中断，不能保证在存储系统损坏或突然断电时恢复。
- 受管入口在原生程序启动前核验数据目录和项目目录本身（拒绝软链及非私有目录），再解析合法的父目录别名。工作目录、MIRAGE_DATA_DIR、队列文件和项目回执用规范路径；Python 仍拒绝向已绑定入口直接传非规范路径。
- 批次批准的队列身份版本变更。旧批准摘要不再可用；尚未登记的计划重新预览并批准。已登记的批次保留旧回执，不能用同名重复提交来冒充续跑。先核对每个未结任务与外部效果，再用新批次 ID 仅纳入确认仍需执行的任务。
- 本地取消不代表上游未执行。只在取消前已有带有效 Retry-After 的 429 证据时保留回执与同池冷却；未读到响应不能补造证据。

## 追加回归：生效顺序与计量

- 首次保存与更新同样在 SQLite 写事务中物化额度行。以旧额度通过预检的方案仍须在认领事务比对额度；旧库缺行不得通过回读验收，正常同步可补齐。
- 路径授权与限额窄写入在同一桌面写队列里读取最新配置，不从过期快照恢复已撤销的模型。逐字输入不是授权动作，完成输入后只提交最终合法值。
- 视觉的手选与自动排序共用硬过滤；已知纯文本模型不会因为目录允许传图而获得视觉绑定。对本地任务，零 token 是已知值，不产生外部计量分母。

## 桌面与指标

- 接入提示词和设置向导使用同一套终端路径规则。路径含换行或不可见控制字符时停止生成命令，PowerShell 还排除弯引号。用临时目录验证空格和单引号能正确引用，非法路径不会创建新的验证码。
- macOS 原生冒烟在验证失焦保存和分页键盘操作前，会把隔离的测试窗口带到前台并检查控件的 `:focus` 状态。仅检查 `activeElement` 可能漏掉窗口在后台时没有触发的失焦事件。
- 资源池从首次默认选择过渡到持久授权；失效、全不选或暂停不扩大授权。三条入口使用同一个岗位选择器。保存后以落盘重读与实际绑定为准。
- 日志的动作只绑定当前来源、选中项与详情回执。未知用量不是零，部分用量是已知小计；覆盖率明确标注参与计量的次数。
- 托盘窗口是网关内存中的 300 个秒级桶，独立于最多 100 条明细，重启或清空后归零。首输出是第一个有效输出的时间，不是首字节，也不把没有有效输出的请求算入均值。

## 审查修复：P0 闭环与安全边界

- 失败转移计费只以显式的 `backup` 标记判定，不再用 `plan.targets.indexOf(target) > 0` 推断。synergy、fast-tier 或 subagent 前插辅助 target 后，原主 target 仍按主路线受 `allowedBackups` 与预算检查，账单角色也不被误记为 `backup`。非首个槽位备份仍由 `DirectSlotPipeline` 显式标记为 backup。
- 图片 sidecar 的结果在非 GenAI 入站协议中不再被转换器丢弃：OpenAI Chat 输出 `message.content` 的 `image_url` 数据 URL（流式为 `delta.content` 中的同形块），Anthropic 输出 `image` base64 块（流式为 `content_block_start` + `content_block_stop`），Responses 输出 `image_generation_call` 项（流式发出 `response.output_item.added`/`done`）。三种协议均不再出现付费生图后返回 200 空内容。
- 图片 sidecar 错误正文改用共享脱敏格式，不把上游密钥原样返回客户端；上游返回的 `first.url` 改走公网地址校验、DNS 固定与逐跳重定向检查的二进制抓取（复用 URL Context 的边界），限制响应大小、显式拒绝非 `image/*` 类型；sidecar 的 JSON 响应与错误读取也设置字节上限。
- `connect` 在 Windows 优先解析 `data_dir/bin/agent-dispatch.cmd`，冻结 worker 缺少受管入口时显式携带 `--cli`；使用同桌面一致的终端路径规则，POSIX 用 `shlex.quote`，PowerShell 用 `& '…'` 与单引号双写，SKILL 与 usage 示例按平台生成。控制字符、格式字符、行/段分隔符及 PowerShell 弯引号路径会被拒绝。
- 发布工作流新增 `quality` job（Ruff、格式、Mypy、pytest）并让 `publish` 依赖它；headless job 在构建 wheel 后安装到临时环境并运行 `--version`、离线恢复演示、验收契约与 `integrations/release_contracts.py`，任何一步失败都阻止发布。

复现验收：

```sh
cd mirage
npm run typecheck
npx vitest run packages/core/test/usage-budget.test.ts packages/core/test/capability-sidecars.test.ts packages/core/test/url-context-boundary.test.ts
cd ..
uv run --no-sync pytest -q tests/test_connect_and_pool.py tests/test_mirage_worker.py
```

## 审查修复：P1 信任边界、协议一致性与前后端可见性

- Python 与桌面端的本地信任口径统一：受管 CLI/技能目录、可执行文件及其父目录拒绝组/其他可写位（`0o022`）、setuid/setgid/sticky 与未知所有者；`sync_pool` 的 CLI 可执行文件在 Python 侧同样做 realpath、普通文件/可执行位、所有者与父目录校验；`MIRAGE_DATA_DIR` 及项目私有目录要求 `0700`（`mode & 0o077 == 0`）。`connect` 支持 `CLAUDE_CONFIG_DIR`/`CODEX_HOME`，SKILL 用临时文件 + fsync + `os.replace` 原子发布，并拒绝软链或不可信目录；SKILL 内容改为按实际项目授权/路由渲染，已有 Skill 在池同步后自动刷新，不再宣称未授权岗位或读图能力。
- 池同步授权绑定记录 `capabilities` 与受管 CLI `executable`，桌面与 Python 校验必须与实际岗位路线一致；任一项漂移都视为未同步并触发重同步。`connect` 的安装与刷新只写当前可信宿主配置目录。
- 队列证据不变量：视觉任务剥离 Markdown 围栏后，回执与 observation 的 `artifact_sha256` 以最终保存产物为准重新计算。批量/级联把 `missing_credential`、`missing_environment`、`cli_unavailable`、`unsupported_platform`、`free_tier_unconfirmed` 统一按执行器预检门禁处理，不冒泡为未知异常。
- Mirage 流式错误按入站协议收尾：Anthropic 补 `content_block_stop`、`event: error` 与 `message_stop`；Responses 发出 `response.failed`；OpenAI Chat 发协议错误帧与 `[DONE]`；已发送响应头后发生上游错误时由运行层按协议写入错误帧并结束流，保留可用的 `retryAfter`。Anthropic 流式 usage 与 `cache_read_input_tokens` 按非流式口径扣除缓存 token。仅修改上游配置也会触发 `routesChanged`，资源池绑定因此重建 HMAC。资源池目录、自动岗位与 CLI 底座会排除 `usageBudget` 判定的预算阻塞模型，派工前再次拒绝。**已知边界**：派工池使用合成槽位 `dispatch-pool:<upstreamId>`，用量预算 UI 尚未把该槽位映射为可配置的日预算条目；需要后续独立设计稳定映射。
- 桌面可见性：`overview` 汇总桌面调试库与资源池库的待验收数量；任务日志、详情和侧栏在页面可见时每 4 秒低频率轮询，并继续响应 `onChange` 与窗口聚焦，外部 Agent 直接写入 `dispatch-project/jobs.sqlite3` 的任务会及时出现。详情刷新保留同任务已打开的验收确认，但任务状态/产物摘要变化会使旧确认失效。
- UI 状态：任务统计报告按来源与周期绑定，切换或失败时进入 loading/error 并清空旧值，失败不再显示伪 0；错误提供重试，空样本提示只在成功拿到空报告时出现，优化明细渲染 `remedies.active`。调度总开关与通道开关保存失败时回读策略文件并显示错误。接入提示词在验证码过期、被替换或权限 scope 变化后清除并提示重新复制；仍在等待时显示校验状态。资源池首帧显示加载态，读取失败或 `synced:false` 时展示安全原因码并可直接重试同步（新增窄接口 `syncPool`）。
- 桌面构建与冒烟隔离不再把自定义 `MIRAGE_DATA_DIR`/`MIRAGE_CONFIG_PATH`/`MIRAGE_PORT` 当作冒烟隔离，仅 `MIRAGE_UI_DEV_URL` 与 `MIRAGE_SMOKE_*` 生效。三处 CLI 校验共用 `trustedExecutable`，补父目录 write 位、setuid 与普通文件检查。
- 发布工作流顶层权限降为 `contents: read`，仅 `publish` job 授予 `contents: write`；所有 checkout 设 `persist-credentials: false`；第三方 actions 固定到 commit SHA（checkout、setup-python、setup-node、upload-artifact、download-artifact、action-gh-release）。

复现验收：

```sh
uv run --no-sync ruff check .
uv run --no-sync ruff format --check .
uv run --no-sync mypy src modules/feedback-lab/src
uv run --no-sync pytest -q
cd mirage
npm run typecheck
npm test
npm run build
```

定向回归还包括 `tests/test_connect_and_pool.py`、`tests/test_verification.py`、`tests/test_sessions.py`、`tests/test_vision.py`、`tests/test_batch.py`、`tests/test_cascade.py`、`tests/test_mirage_worker.py`，以及 Mirage 的 `midstream-errors.test.ts`、`protocol-completion.test.ts`、`dispatch-gateway.test.ts`、`dispatch-specialty.test.ts`、`dispatch-hub.test.ts`、`dispatch-host.test.ts`、`dispatch-pool-manager.test.ts`、`executable-trust.test.ts`。以上均为本地隔离夹具；真实 Electron 窗口、Windows 原生流程与 GitHub Actions 运行未在本机执行。

## 审查修复：P2 边界、文档与 Windows CI

- 自定义 `MIRAGE_DATA_DIR` 时，复制的一句话接入提示词会带上对应的 POSIX 或 PowerShell 环境变量赋值；不安全的数据目录路径会在签发验证码前拒绝。桌面只接受本地 UI 文件或配置的开发地址加载、导航和 `get-connection` 调用，拒绝同窗跳转到外部页面并把 HTTP(S) 链接交给系统浏览器。
- 用量分账的“费用未知”改为统计后端的 `unpricedSuccesses`，不把失败或跳过调用算入未知费用；构建后端固定为 `hatchling==1.33.0`。
- 版本指南、速查页与发布候选说明统一为 `0.10.0rc8`；Windows 支持范围与 README 对齐（原生支持受限工作区文件/视觉快照，POSIX 资料继承与受管 CLI 进程控制使用 WSL）；更新 `docs/58-mirage.md` 中已移除的旧面板入口说明。
- 持续集成新增 Windows 原生 Python job；便携测试补齐 POSIX-only 分支的平台跳过，Windows 下的接入入口使用 `.cmd`，集成脚本子进程保留 `USERPROFILE`，并新增接入软链/目录拒绝回归。
- 尚未处理：安装包/安装器实际启动冒烟未纳入持续集成（一次性 macOS 实包探针仍见下节）；派工池日预算槽位映射仍待独立设计。

复现验收：

```sh
cd mirage
npm run typecheck
npx vitest run packages/ui/test/dispatch-pool-manager.test.ts packages/ui/test/inspector-layout.test.ts packages/ui/test/local-ui.test.ts
npm run build
CI=true node scripts/smoke-desktop.cjs
cd ..
uv run --no-sync ruff check .
uv run --no-sync ruff format --check .
uv run --no-sync mypy src modules/feedback-lab/src
uv run --no-sync pytest -q
```

## 合成验证

补修后的[一次性 macOS ARM64 实包探针](https://github.com/Audrey-cn/agent-dispatch/actions/runs/49526847011/job/152480526600)（`ff53a2a`）同样构建临时 `Mirage.app`，检查 arm64、`app.asar` 与包内 CLI 0.10.0rc8；没有上传、发布或使用发布签名，本轮探针也已移除。

[一次性 macOS ARM64 实包探针](https://github.com/Audrey-cn/agent-dispatch/actions/runs/49516394091/job/152444062085)（`8a6260a`）：macOS 26.7.3、Node 22.23.5、electron-builder 26.0.12。通过原生冒烟和分页后，用 `--dir --publish never` 生成临时 `Mirage.app`；检查 arm64 Mach-O、`app.asar` 和内置 `mirage-dispatch --cli --version`（0.10.0rc8）。跳过 Electron 发布签名，没有上传或发布。探针通过后移除，不是长期 CI 流程。

在 CI 环境用 `uv sync --locked` 后运行 `uv run --no-sync pytest` 和 Ruff/Mypy 门禁。在 `mirage/` 用 `npm ci`、`npm run typecheck`、`npm test`、`npm run build`、`npm run build:dispatch`、`node scripts/smoke-dispatch.mjs`。真实 Electron 回归执行 `node scripts/smoke-desktop.cjs`；GitHub Actions 默认再运行一次分页模式。Linux 无显示器使用 `xvfb-run -a` 并配置 Electron sandbox。Dock 只在 macOS 核验。编译、单测、原生冒烟及最终安装包验证应分别记录。

手动运行分页模式（PowerShell）：

```powershell
$env:MIRAGE_SMOKE_PAGING = '1'
node scripts/smoke-desktop.cjs
Remove-Item Env:MIRAGE_SMOKE_PAGING
```

PowerShell 运行带空格的 Windows 调度入口时需要调用运算符，例如 `& 'C:\Example Path\agent-dispatch.cmd' --version`。该示例不注册客户端或调用供应商。
