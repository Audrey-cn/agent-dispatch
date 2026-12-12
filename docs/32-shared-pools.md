# 多个 Key 共用一个本地额度池

同一账单账户可能给不同模型或 Agent 分发多个 Key。先在服务商处核实这些 Key 的归属和预算口径，再把需要统一限流的绑定指向**同一个项目队列里的同名池**。`pool-guard` 可在本机检查重复映射，并把确认过的池、账户别名、绑定和凭据对应起来。首次确认前，旧项目仍按原有额度池规则执行。

这项检查不联网、不调用模型、不查询余额。`provider_account_verified=false` 表示程序无法核实真实账户关系。相同值能证明凭据被重复使用，不同值无法证明计费独立。账户别名由操作者声明，请使用虚构短名，不要填邮箱、账号或 Key。

## 操作示例

假设已经在宿主环境中分别为 `DEMO_ALPHA` 和 `DEMO_BETA` 设置了凭据。以下示例只在新私有目录生成配置和队列，不发送任务。已有项目直接从 `pool-guard audit` 开始，所有操作保持相同的 `--project` 和 `--db`。

```bash
D=.venv/bin/agent-dispatch
"$D" --project app init --provider deepseek --prefix alpha --type extract --model sample-one \
  --pool common --key-env DEMO_ALPHA --max-attempts 3
"$D" --project app init --add --provider deepseek --prefix beta --type summarize --model sample-two \
  --pool common --key-env DEMO_BETA --max-attempts 3

"$D" --project app pool-guard audit
"$D" --project app pool-guard bind common --account work
```

1. `audit` 只检查当前项目已授权的绑定，遵守任务类型、固定路线和上下文范围。查看 `distinct_credentials`、`confirmed`、`missing_bindings` 和 `repeated_across_pools`。`missing_pools` 只计数队列中当前项目看不到的受保护池。退出码 0 表示未发现本次可检查的异常，仍需检查是否已经确认。1 表示有重复映射、缺失或变化等待核对情况。2 表示配置、参数或存储错误。
2. `bind` 默认预览整个池。检查 `routes`、凭据数、并发和累计上限，尤其关注 `removed_bindings`、`rotated_credentials` 以及需要重查的额度或窗口。首次预览可能初始化队列和本地随机盐，不会锁池或消耗尝试。仅显式确认才启用保护。
3. 确认前先停止该队列的旧宿主和后台进程，确保所有读写方支持新版检查。池内的待执行、执行中、取消中、待复核和效果未决任务，以及进行中的窗口刷新，都需要先妥善处理。不能通过更换 Key 绕过核对或恢复流程。
4. 用最新预览的 `plan_sha256` 代替 `SHA` 执行确认。凭据、项目、池版本或观测变化会让旧预览失效。相同绑定重复确认不清空额度。

```bash
"$D" --project app pool-guard bind common --account work --if-plan SHA
"$D" --project app pool-guard audit
```

首次确认或变更后，已配置的剩余额度和窗口必须重新观测。`recheck_quota` 和 `recheck_windows` 指出需要重查的项目。只在原有额度机制下补录有依据的读数。无法得知的额度保留未知。带费用的实测、外部账户核验、联网刷新均不属于本命令。

## 派工和回收

- 两条路线竞争同一池内的真实预留。示例默认同时最多执行一次、累计最多三次。既有累计尝试、已扣次数、冷却和显式扩额记录原样保留。重试、探测、前后台和批次派工共用同一检查。额度池相同不会授予新任务类型、扩大上下文权限或使路线互相接管。
- `pool_binding_unconfirmed` 表示新增或更改了绑定。`pool_identity_changed`、`pool_identity_unavailable` 或 `missing_credential` 表示凭据变动或不可用。处理方式是恢复原绑定和凭据，或先结清任务，再按原账户别名重新预览确认。失败的准入不会记为一次尝试，批次中独立且符合约束的其他任务仍可运行。
- `credential_pool_conflict` 表示同一凭据试图跨池使用，包括改用别的环境变量名、使用已经轮换下来的旧 Key 或转入未确认的池。`pool_account_conflict` 表示同一别名跨池或不同别名替代原账户。先在项目配置层处理冲突。工具不合并历史账本、不搬动任务、不自动跨池，也不提供清空历史保护的命令。
- 每次执行只为该绑定明确声明的变量创建内存快照，准入和实际调用使用同一份值。普通 API、流式 API、CLI 和读数都遵守这一点。并发任务各自隔离。环境变量中途变化不会将已预留的请求改投其他 Key，下一次执行时重新核对。
- 窗口的账户别名和读取绑定必须匹配。刷新前后都核对凭据，失联后以 `pool_reader_unconfirmed` 关闭读数。`key_window_not_shared` 表示单个 Key 的观测不能代表多个 Key 共用的预算。可以在初始配置时使用有独立依据的整池手工窗口，不把各 Key 返回的余额相加。
- 使用原生 API 或声明唯一凭据环境变量的托管 CLI 时可确认归属。任意自定义 CLI 的实际用钥方式无法确定，`custom_identity_unknown` 阻止将它作为已核实的成员。未保护池的 CLI 显式传入了受保护凭据时，也会被拦截。本地进程仍须可信，工具无法观测脚本内置密钥、外部登录、其他队列、跨机器用量或供应商内部账务变化。

## 存储与兼容

可选保护表位于原私有队列中。保存随机盐、账户和凭据的 HMAC、绑定摘要以及确认版本。历史凭据标记仅用于防止换池绕过。`pool-guard` 不输出密钥、环境变量名、账户别名或单个 Key 的稳定标记。队列、备份和预览摘要请按私有数据保管，能够读取整个数据库的人可能对低熵值进行离线猜测。

首次确认后，SQLite 在所有外部尝试写入时核验新版宿主同事务设置的一次性许可。旧宿主尝试向未保护池派工也会被拒绝，防止同一 Key 绕路。未启用保护的 v5 队列不增加该触发器。旧工具无法理解新保护，不再用于配置、刷新或派工。此约束依赖受信的程序和私有数据库，不能防止直接修改数据库的操作者。

## 本地复验

[双进程演练](../integrations/guarded_pool_stress.py)用两把虚构凭据竞争一个 SQLite 预留，每轮同时认领，先完成取得名额的任务，再让另一条原单恢复。第 16 轮后轮换其中一把，检查旧进程不能再认领。第 32 轮结束时应有 64 次预留、32 次忙碌后恢复，剩余占位为 0，累计次数恰好达到上限。父进程提供合成交付，不调用真实执行器。

```bash
uv run --no-sync pytest -q tests/test_shared_pools.py tests/test_pool_scheduling.py tests/test_windows.py
uv run --no-sync python integrations/guarded_pool_stress.py
```

测试使用临时项目、虚构凭据和本地执行桩。覆盖不同 Key 共用真实 SQLite 预留、同值跨池、凭据失联与轮换、旧客户端写入、批次恢复、限额探测、窗口失效，以及认领后环境变量发生变化时普通请求、流式请求、临时 CLI 和读取器的实际取值。测试没有证明真实账户共池、线上并发或账单节省。
