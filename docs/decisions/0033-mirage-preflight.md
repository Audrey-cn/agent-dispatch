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
