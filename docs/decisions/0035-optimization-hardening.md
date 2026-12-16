# ADR 0035 · 优化交接执行：网关认证、桌面 IPC 与结构门禁

状态：候选变更。执行 [优化交接稿](../handoff-2026-12-15-optimization.md) 的 P0/P1/P2 项；队列 schema 仍为 v5。

## 背景

静态审查发现三类需要收口的边界：本机网关允许不透明来源 `Origin: null` 的 CORS 读取并接受查询串令牌，桌面 IPC 发送方校验与持久化偏好校验不完整，调度池自动同步失败被静默吞掉；同时 Python/TypeScript 的池同步契约和限额各自维护，队列读连接缺少只读约束，部分复杂函数与巨型前端文件增大回归风险，工程门禁也缺少复杂度和 Mirage lint。

## 决策

- **桌面本机网关认证**：管理接口只接受请求头 `x-mirage-admin-token`、`x-admin-token` 或 `Authorization: Bearer`，不再读取 `?token=`。`Origin: null` 仅在使用 `x-mirage-admin-token`（或仅请求该头及白名单头的 CORS 预检）时回写 `access-control-allow-origin: null`，其他不透明来源不回写。Host/Origin 本机限制与定时安全比较保持不变；桌面 UI 的普通请求和 SSE 改用 `x-mirage-admin-token`。这会改变外部脚本通过查询串调用管理接口的行为，旧调用应改为请求头。
- **Electron IPC 与导航**：所有 `ipcMain` 处理器校验 `event.sender` 是已登记窗口、`senderFrame` 是主帧且 URL 为本地 UI；需要 deck 身份的入口继续单独校验。`will-navigate` 与 `will-redirect` 共用白名单守卫，外部 http(s) 交给系统浏览器。`set-prefs` 只接受已知布尔/枚举/字符串字段，拒绝未知字段或错误类型。调度池同步失败记录到系统错误日志（脱敏）并经事件通知 UI；NoticeBar 显示失败与重试入口，重试走同一 `syncPool` 接口。
- **共享契约**：`schemas/dispatch-pool-sync-v1.schema.json` 描述同步载荷与 CLI/API 路由；`schemas/dispatch-limits.json` 定义并发、输出上限与超时关系，并在 `packages/core/src/config/dispatch-limits.json` 镜像以保证打包内容自包含。Python 与 TypeScript 各有契约测试，校验常量、字段、黄金载荷和超时关系（worker 120s / 网关池请求 110s / 普通请求 30s，10s 余量是刻意保留）。
- **队列连接**：`Queue` 提供 `read()`（SQLite URI `?mode=ro`）与 `write()` 上下文；`schema_features(db)` 集中判断 schema 支持范围与可选列。报告类 SQL 移到 `queue_views.py`，不改变 v5 表结构或迁移。
- **复杂度与断言**：7 个 F 级函数拆分到 ≤20；`scripts/check_complexity.py` 以 `scripts/complexity-baseline.json` 记录现存 E/F 函数，CI 阻止新增或恶化，降到阈值以下后可 `--write` 收紧基线。生产代码中的运行时 `assert` 改为显式 `ValueError`/`OSError`，B904 补异常链来源。不改变错误码语义，只让 `python -O` 下仍执行校验。后续审查未覆盖项时扫描 `integrations/mirage_worker.py`，将 `_dispatch` 从 F(44) 拆分为校验、早返、快照与任务落盘辅助函数（C(13)），并把该文件纳入复杂度门禁扫描；其余 D 级函数留待按需拆分。
- **结构与工程卫生**：拆分 `server.ts` 路由、桌面 `main.ts` IPC、`App.tsx` 状态 hooks 与两个巨型 UI 组件；扩展 ruff 规则（`B/SIM/PTH/BLE/S`，安全边界处附理由 `noqa`）；Mirage 增加 ESLint（typescript-eslint recommended + react-hooks）；移除根 `mirage/package.json` 的误导版本号；全景页历史迁入 `CHANGELOG.md`，`INDEX.md` 增加生成/校验的自动索引区块；离线演练提供 `integrations/run_all.py` 计时汇总。

## 验收与边界

- Python：`tests/test_mirage_setup.py` 的共享契约测试，`tests/test_queue.py` 的只读连接与 schema 特性测试，完整 `pytest`、`mypy`、`ruff check/format` 与复杂度门禁。
- Mirage：`security-regression.test.ts`（null origin/查询串拒绝/预检）、`local-recovery.test.ts`、`dispatch-gateway.test.ts`（限额与黄金载荷）、`ipc-security.test.ts`（发送方、导航/重定向与偏好白名单）、UI `inspector-layout`/`capabilities-deck` 渲染回归；`npm run typecheck && npm test && npm run lint`。
- 已知边界：未启动真实 Electron 窗口或真实模型请求；未删除本机 `mirage/release`/`output` 打包产物；数据库 v5 迁移未改动，旧版本进程仍不应与当前版本混跑。网关认证头变更需要现有外部管理脚本同步升级。
- Mirage lint 使用 typescript-eslint recommended 与 react-hooks 的 `rules-of-hooks`（错误）/`exhaustive-deps`（警告）；现有 25 条 `exhaustive-deps` 警告保留，待后续按组件分批清理，React Compiler 新增规则暂不启用。
