# 优化设计交接稿 · 2026-12-15

> 对象：接手执行的 Agent。基线：Dispatch `0.10.0rc8` / Mirage `0.6.2`（工作树快照 2026-12-15）。
> 性质：**静态审查**。审查方读取了 `src/agent_dispatch/` 全部 101 个模块、`mirage/packages/{core,ui,cli}/src`、`mirage/apps/desktop/src`、CI 与顶层文档，运行了 ruff（扩展规则）与 radon。**没有**运行 pytest、mypy、vitest、tsc，也没有启动桌面端。下文每条结论都附文件位置，执行前请先复核。

开工前先读 `AGENTS.md`。仓库约束保持不变：不扩权；原始模型输出视为不可信；结构和接口改动后同步 `INDEX.md`、`PROJECT_PANORAMA.md` 与测试。

---

## 0. 总体判断

项目的安全意识与验证纪律都较强：Python 端在 `ruff check` 默认规则下零告警，`mypy --strict` 已接入 CI；网关只绑定 `127.0.0.1`，并校验 Host；令牌比较使用 `timingSafeEqual`；Electron 窗口启用了 `contextIsolation` 与 `sandbox`。主要问题不在正确性，而在**可维护性的增长速度**：

1. 少数“上帝函数/上帝文件”的圈复杂度已达 F 级（50–70），每次改动的回归面很大。
2. Python ↔ TypeScript 之间的同步契约（池同步、限额常量）只靠人工在两边各改一次。
3. 桌面端有两处纵深防御缺口，涉及管理令牌的暴露面。
4. 文档的维护成本随每个版本线性增长（58 篇编号文档、33 篇 ADR，每次改动都要求同步全景页）。

优先级：**P0 = 安全/数据风险，先做；P1 = 降低回归风险的结构性重构；P2 = 工程效率与卫生。**

---

## P0 · 安全加固（预计各 0.5 天以内）

### P0-1 桌面窗口缺少导航拦截，管理令牌可能被远端页面拿到

- 证据：`mirage/apps/desktop/src/main.ts` 只有 `setWindowOpenHandler`（约 296 行），没有 `will-navigate` / `will-redirect` 处理。`preload.cts:117` 向渲染层暴露 `getConnection()`，而 `main.ts:976` 的 `mirage:get-connection` 不校验发送方，会直接返回 `adminToken`。
- 风险：渲染层里任何一个顶层导航（例如在发行说明、模型名或供应商返回文本中渲染出的普通链接）都会把窗口切换到远端页面。preload 仍然存在，远端脚本因此可以调用 `getConnection()` 取得管理令牌，进而调用 `/admin/*`。
- 做法：
  1. 在 `createDeckWindow`/托盘窗口创建处加入 `webContents.on("will-navigate", e => { if (!isAppUrl(e.url)) { e.preventDefault(); if (/^https?:/i.test(e.url)) shell.openExternal(e.url); } })`，`will-redirect` 同样处理。`isAppUrl` 只放行 `loadFile` 的 `file://` UI 路径与开发模式的 Vite 地址（见 `main.ts:321–336`）。
  2. 给 `mirage:get-connection`、`mirage:set-prefs`、`mirage:quit-app`、`mirage:manage` 等全部 handler 加发送方校验。把现有 `requireDeck` 推广为 `requireAppSender(event)`：允许 deck 与 tray 的主 frame，拒绝其他发送方。目前 28 个 handler 中只有 9 处调用了 `requireDeck`。
  3. `mirage:set-prefs` 的 `patch` 现在原样传给 `updateDesktopPrefs`，应改为白名单字段并校验类型。
- 验收：新增 vitest 用例，模拟非 deck 的 `event.sender` 或子 frame 调用上述 handler，断言抛出 `Invalid sender`；断言 `will-navigate` 对 `https://example.com` 调用了 `preventDefault`。

### P0-2 网关接受 `Origin: null`，管理令牌可经 URL 查询串传入

- 证据：`mirage/packages/core/src/server.ts:162` 的 `applyLocalCors` 会对 `origin === "null"` 回写 `access-control-allow-origin: null`。`server.ts:153` 的 `matchesAdmin` 也接受 `?token=`。
- 风险：任何网站里的 sandbox iframe 的 Origin 都是 `null`，因此可以对 `/admin/*` 发起可读响应的跨域请求。前提是它拿到令牌；而令牌一旦出现在 URL 中，就可能留在日志、历史记录或 Referer 里。`/v1` 与 `/mcp` 已拒绝 `null`，只有 `/admin` 是缺口。
- 做法：桌面渲染层改用 IPC 通道，或使用自定义协议给出的固定 Origin，然后在 `applyLocalCors` 中去掉 `"null"`。如果短期内做不到，就只允许携带 `x-mirage-admin-token` 头的 `null` Origin 请求，并移除 `searchParams.get("token")` 这条路径。移除前先用 grep 确认没有调用方依赖它（`ui/src/api/client.ts`、`scripts/smoke-*.cjs`）。
- 验收：在 `core/test/security-regression.test.ts` 中补两条用例：`Origin: null` 访问 `/admin/*` 时不回写 ACAO；`?token=` 不再生效。

### P0-3 吞掉的异常

- `main.ts:768`、`main.ts:974` 的 `poolManager.autoSync().catch(() => {})` 会静默失败。池同步失败后，用户看到的路由与 Python 侧实际池不一致，且没有任何提示。全仓 `apps/desktop/src` 与 `core/src` 共有 11 处空 catch，需要逐一过目。
- 做法：失败时写入 `inspector/error-log.ts`，并在 UI 的 NoticeBar 显示“调度池同步失败，点击重试”。

---

## P1 · 结构性重构（降低回归面）

**原则**：每项只做“提取 + 搬移”，不改行为；先补特征测试再动刀；一项一个提交。

### P1-1 拆分 F 级复杂度函数（radon 实测）

| 位置 | CC | 建议拆法 |
| --- | --- | --- |
| `cascade_store.py:96` `Snapshot._observe` | 70 | 按阶段（lead/worker/repair/takeover）拆成表驱动的小函数 |
| `cli.py:233` `_dispatch` | 69 | 改为 `COMMANDS: dict[str, Callable]` 注册表，每个子命令一个函数 |
| `agent_commands.py:321` `agent_command` | 65 | 同上，复用同一套注册表模式 |
| `mirage_setup.py:347` `_validate_sync_pool` | 58 | 由 P1-2 的共享 schema 替代 |
| `delivery.py:318` `_arm` | 58 | 拆分“计算”与“格式化” |
| `queue.py:752` `Queue.finish` | 55 | 拆出 `_settle_attempt`、`_apply_verdict`、`_schedule_retry`，保持单事务 |
| `queue.py:80` `Job.__post_init__` | 48 | 按字段组拆成多个 `_validate_*` |

完成标准：以上函数降到 CC ≤ 20。CI 中加入 `radon cc -n E src`，把它作为不允许再新增 E/F 级函数的门槛（先以 baseline 文件豁免存量）。

### P1-2 Python ↔ TS 共享契约（最高收益项）

- 证据：池同步载荷由 `apps/desktop/src/dispatch-pool.ts`（`--sync-pool`，约 302 行）构造，再由 `mirage_setup.py:347` 手写校验。限额常量两边各写一份：Python `mirage_setup.py:35–37`（并发 6、输出 8192、超时 **120 s**），TS `core/src/router/dispatch-gateway.ts:27–28`（输出 8192、超时 **110 s**）。按 `PROJECT_PANORAMA` 的记录，rc7 就是“两边同步调整”的。
- 待确认：120 s 与 110 s 的差值是有意的（网关先于 worker 超时）还是漂移。如果是有意的，用常量名和注释写明这层关系。
- 做法：新增 `schemas/dispatch-pool-sync-v1.schema.json` 与 `schemas/dispatch-limits.json`（当前只有 `pack-v1.schema.json`）。Python 侧用纯标准库的小型校验器，或从 schema 生成 TypedDict（项目坚持零运行时依赖，不要引入 jsonschema）。TS 侧通过 `import ... with { type: "json" }` 读取常量。在 `tests/test_mirage_setup.py` 与 `core/test/dispatch-gateway.test.ts` 中各放同一组 golden 载荷，作为契约测试。

### P1-3 收敛对 `Queue._connect()` 私有方法的外部调用

- 证据：`queue.py` 之外有 17 个模块直接调用 `queue._connect()`，其中 `remedies.py` 4 处、`batch.py` 3 处，`optimizer`、`forecast`、`tokens`、`waiting`、`savings`、`study`、`workflow` 等各 1–2 处。另有 `feedback.py`、`study_store.py`、`update_cache.py`、`window_commands.py`、`mirage_setup.py` 自行调用 `sqlite3.connect`。
- 风险：事务模式、`foreign_keys`、`stale_batch_plan` 校验都写在 `_connect` 里，外部调用方容易绕开。schema 版本判断（`PRAGMA user_version >= 2`）也分散在 `comparison.py`、`tokens.py` 等多处。
- 做法：公开 `Queue.read()` / `Queue.write()` 两个上下文管理器作为正式 API，提供只读查询模块 `queue_views.py` 集中存放报表 SQL（tokens/savings/forecast/evidence），把 `user_version` 判断集中到一个 `schema_features(db)` 中。只读模块统一走 `?mode=ro`。

### P1-4 前端巨型组件

| 文件 | 行数 | 说明 |
| --- | --- | --- |
| `ui/src/App.tsx` | 1560 | 48 个 `useState` |
| `core/src/server.ts` | 1513 | 路由、鉴权、admin、MCP、`/v1` 全部写在一个闭包里 |
| `ui/components/LiveInspector.tsx` | 1368 | |
| `ui/components/CapabilitiesDeck.tsx` | 1315 | |
| `desktop/src/main.ts` | 1183 | 28 个 IPC handler |

- `server.ts`：按前缀拆成 `routes/admin.ts`、`routes/mcp.ts`、`routes/v1.ts`、`routes/dispatch.ts`，共享一个 `RequestContext`。Host/Origin 校验与鉴权集中到一个中间件，也便于落实 P0-2。
- `main.ts`：把 IPC 注册拆到 `ipc/updates.ts`、`ipc/research.ts`、`ipc/dispatch.ts`，统一套用 `requireAppSender`。
- `App.tsx`：把导航、更新、引导状态抽成 `useReducer` 或若干自定义 hook。现有 `useSoftwareUpdate.ts` 可作为范例。

### P1-5 生产代码中的 `assert`

- 证据：`src/` 中有 33 处 `assert`（如 `queue`/`worker`/`bridge`/`setup`/`streaming`），`python -O` 下会被移除。
- 做法：逐处判断。属于类型收窄的保留；作为运行时校验的改为显式 `raise ValueError(...)`，与项目现有的错误码风格（`"stale_batch_plan"` 一类）保持一致。同时修复 `queue.py:426/429` 的 B904（补上 `raise ... from err`）。

---

## P2 · 工程效率与卫生

1. **启用更多 ruff 规则**：建议增量启用 `B`、`SIM`、`PTH`、`BLE`、`S`（`S608` 已人工核实为常量拼接，可逐行 `noqa` 并附理由）。不建议启用 `RUF001`（中文全角标点会产生 388 条噪声）和 `PLR2004`。
2. **Mirage 缺少 lint**：`mirage/package.json` 没有 ESLint。建议引入 `typescript-eslint` 的 recommended 规则加 `eslint-plugin-react-hooks`。新增 CI 门槛 `npm run typecheck && npm test`，并核对 `mirage.yml` 是否已覆盖这一步。
3. **版本号**：根目录 `mirage/package.json` 仍是 `0.1.0`，desktop 是 `0.6.2`，Python 是 `0.10.0rc8`。建议将根包设为 private 且不写版本，或由 `release-notes.mjs` 统一写入，避免误读。
4. **文档维护成本**：`AGENTS.md` 要求每次结构改动同步 `INDEX.md`（23 KB）和 `PROJECT_PANORAMA.md`（29 KB，且按版本持续追加）。建议：
   - 全景页只保留“当前状态 + 下一阶段”，历史版本条目移入 `CHANGELOG.md`；
   - 给 `INDEX.md` 加一个生成脚本（扫描 `src` 模块 docstring 与 `docs` 标题），CI 校验其是否最新，取代手工同步。
5. **工作目录体积**：`mirage/release/` 中有约 260 MB 的 dmg/zip，`mirage/output/` 中有约 90 KB 的 `audit-*.cjs`。它们已被 `.gitignore` 排除，不会入库，但会拖慢本地全文搜索和备份。可选做法：把打包输出目录移到仓库之外，或定期清理。
6. **`integrations/` 脚本**：CI 中的 offline 步骤依次串行执行 10 余个演练脚本。可以把它们合并为一个 `integrations/run_all.py`，并汇总输出耗时，方便定位慢项。

---

## 建议执行顺序与交接方式

| 阶段 | 内容 | 预计 | 前置 |
| --- | --- | --- | --- |
| 1 | P0-1、P0-2、P0-3 | 1 天 | 无 |
| 2 | P1-2 共享契约（先确认 110/120 s 差值） | 1–1.5 天 | 无 |
| 3 | P1-3 Queue API 收敛 | 1 天 | 全量 pytest 绿 |
| 4 | P1-1 拆 F 级函数（每个函数一个 PR） | 2–3 天 | 3 |
| 5 | P1-4 server.ts / main.ts 拆分 | 2 天 | 1 |
| 6 | P1-5、P2 | 按需 | — |

每阶段完成后运行 `AGENTS.md` 中的全部检查，以及 `cd mirage && npm run typecheck && npm test`。用户可见的行为不得改变；如必须改变，先写 ADR（下一个编号为 `0034`）。

### 不要做的事

- 不要为了“减少依赖”删除现有的安全校验，例如文件权限位检查、`readVerifiedManifestPin`。
- 不要合并 `jobs.sqlite3` 的 schema 版本，也不要修改 v5 迁移。数据库兼容策略见 `PROJECT_PANORAMA.md` 的“使用已有数据库时”一节。
- 不要在真实额度池上跑压测。凡涉及真实调用，按 `AGENTS.md` 先说明执行器、模型、池、任务和预计时间。

### 审查未覆盖

`tests/` 与 `core/test` 的用例质量、`modules/feedback-lab`、`integrations/mirage_worker.py`（39 KB）、`mirage/scripts/smoke-desktop.cjs`（110 KB），以及所有 CSS。接手方如时间允许，可先对 `mirage_worker.py` 做同样的复杂度扫描。
