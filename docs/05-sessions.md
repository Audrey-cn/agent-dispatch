# CLI 会话隔离和偏好迁移

## 选用方式

| 需要 | 使用方式 | 会话与能力 |
| --- | --- | --- |
| 已有上下文的纯文本摘要或转换 | [直连 API](03-operations.md) | 不启动 CLI。适合先建立成本和质量基线 |
| 复用已安装的 Codex 或 Claude Code，选择空状态或继承 | [会话预设](../examples/session.binding.json) | 每次新环境，请求关闭历史。当前限定为纯文本 |
| 其他可信程序 | [通用 CLI](../examples/cli.binding.json) | 同样分配临时目录，原生历史策略未知。自行验证其权限和存储位置 |
| 需要沿用登录态、可执行技能或操作项目文件 | 暂不自动派发 | 独立身份、工作区沙箱与桌面接管尚未实现 |

### 配置预设

将模板和所需偏好放进受信任、不会被任务修改的个人目录。下列命令只检查本地条件，模板使用虚构路径、模型与服务，预期尚未就绪。

```bash
mkdir -p profiles
cp -n examples/session.binding.json examples/preferences.json profiles/
.venv/bin/agent-dispatch doctor --binding profiles/session.binding.json
```

`argv` 只能包含可信 CLI 的单个绝对路径，不允许附加参数或 `env_names`。对使用 Node 启动的 Codex，请把启动器和 Node 放在同一个受信目录或确保 Node 已在系统默认搜索路径中。选择具体 `model`，核对 `pool`、尝试上限和调用范围，将 `session.key_env` 指向专用凭据变量。预设不使用日常登录。客户端升级、公司管理策略、系统凭据存储或云端同步都可能影响实际行为。

| session.client | session.base_url 示例 | 调用方式 |
| --- | --- | --- |
| `claude` | `https://example.invalid` | 客户端追加 `/v1/messages`。使用 `-p --bare --no-session-persistence`，不提供内置工具，限制 MCP |
| `codex` | `https://example.invalid/v1` | 客户端追加 `/responses`。使用 `exec --ephemeral --ignore-user-config --sandbox read-only`，关闭 shell、应用、插件、钩子、读图、多代理和目标等能力 |

基址不带末尾斜杠。仅使用 HTTPS 或指向 127.0.0.1、[::1] 的回环 HTTP。预设内网络请求、重定向、重试等仍取决于第三方程序。一个派工尝试不一定只产生一笔上游费用。检查 `doctor` 或 MCP `dispatch_info` 返回的 `client`、`state_directory`、`native_history` 和 `preferences_sha256`。`disable_requested` 表示会带上关闭历史的参数。实际执行步骤见[操作手册](03-operations.md)。

### 扫描和选择

`doctor --scan` 对 PATH 中识别到的命令做元数据检查，不运行客户端。当前可选模式覆盖 macOS 与 Linux 上的 Codex 和 Claude Code，也适用于 WSL。未适配客户端返回 `unsupported_client`。使用自己的已审查预设作为模板，先核对可执行文件、模型、服务地址、额度池和密钥变量。向导不猜测账号或改动系统配置。

```bash
D=.venv/bin/agent-dispatch
"$D" doctor --scan
"$D" setup --binding profiles/session.binding.json
"$D" setup --binding profiles/session.binding.json --output profiles/worker.local.json
```

第二行命令扫描，第三行预览。最后一行在终端中展示目标、Skill 数量、用户资料字节数和大上下文警告，保存为新的私有文件，拒绝覆盖原文件。无交互时传入 `--mode empty` 或 `--mode inherit` 明确选择。省略选择不会读取管道输入或写文件。

| 模式 | 发给执行器的内容 | 使用条件 |
| --- | --- | --- |
| 空状态 `empty`，回车默认 | 客户端基础 Harness 和本次任务书 | 拒绝额外的会话参数。不会启用旧的精选偏好 |
| 继承 `inherit` | 任务书、用户全局指令、Skill 的 SKILL.md 全文、宿主提供的本次完整会话 | 可能大幅占用上下文，增加费用和等待。需要明确提供会话 |

两种模式都复用指定的程序，在独立目录中执行并要求关闭原生历史。CLI 的基础系统提示和协议字段仍会占用上下文。派工不会直接恢复桌面端的线程。

**资料范围**

- Codex 使用 `CODEX_HOME` 或 `~/.codex` 下的全局指令，非空 `AGENTS.override.md` 优先，再考虑 `AGENTS.md`。检查该目录及 `~/.agents` 下的 `skills/*/SKILL.md`。参考 [Codex 指令](https://developers.openai.com/codex/guides/agents-md/) 和 [Skills](https://developers.openai.com/codex/skills/)。
- Claude Code 使用 `CLAUDE_CONFIG_DIR` 或 `~/.claude` 下的 `CLAUDE.md` 与 `skills/*/SKILL.md`。参考 [Claude Code 用户指令](https://code.claude.com/docs/en/memory) 和 [Skills](https://code.claude.com/docs/en/skills)。
- 发现配置只检查文件元数据。扫描每个 skills 目录最多检查 512 个一级条目，跳过隐藏项。全局指令允许单次链接到 HOME 内名为 `AGENTS.md`、`AGENTS.override.md` 或 `CLAUDE.md` 的普通文件，向导会提示。拒绝链接链、链接的 Skill、硬链接及越界文件。无法完整获取时，保留空状态选择。
- **继承会将正文交给指定上游。** 不导入配置文件内容、插件、凭据、历史数据库或脚本，不跟随 Markdown 引用。请检查指令、Skill 和会话中是否写入敏感信息。绑定只保存选择和校验摘要。资料或执行目标变化会触发 `inheritance_changed`，请审查差异并重新配置。已启动的 MCP 服务沿用启动时的快照。
- 个人资料合计、单次会话各限 1 MiB，任务书限 64 KiB。超过上限直接拒绝。显示的是 UTF-8 字节数，不能据此保证模型窗口够用。调用方负责提供完整的会话文本，Dispatch 不猜测最近一次会话。

**继承模式建单**

```bash
"$D" submit --workspace examples --brief brief.txt --context conversation.txt \
  --key context-trial --profile examples/profile.json --capability summarize \
  --pool demo-pool --route mock-cli --binding profiles/worker.local.json
```

示例使用[虚构会话](../examples/conversation.txt)。请使用工作区内已审查的相对路径。空状态省略 `--context`。建单不调用模型。继承模式把会话快照明文存入本机 SQLite，便于重启或授权返工，状态查询只显示摘要与字节数。执行和验收见[操作手册](03-operations.md)。原生权限、可执行 Skill 和会话同步的范围见[设计决策](decisions/0004-context-choice.md)。

### 已有精选偏好绑定的兼容方式

`preferences` 是可选的绑定目录内相对文件路径。在未指定 context 的原有模板里，移除该字段即不附带参考文本。向导会保留原文件，在新绑定中移除 preferences，禁止同时设置两者。只复制人工审阅过的[偏好快照](../examples/preferences.json)即可在其他设备复用同一套表达偏好和技能摘要。不要填入凭据、私人对话、代码和机器路径。该文件不包含授权、学习记录或余额。每台设备单独配置执行器与凭据。

- v1 包含 `preferences` 和 `skills` 两个文本数组，每个至多 16 条，合计至少一条。每条单行可打印 UTF-8 文本最多 512 字节。完整附加块最多 8192 字节。
- 快照按受限文件方式读取，拒绝路径穿越与链接。渲染成有边界的单行 JSON，附加到 CLI 标准输入。**偏好正文会发给执行器和其上游**。队列只记录绑定摘要，但模型仍可能在候选产物中复述内容。
- 建单和执行时校验同一绑定。改动偏好后重新载入会得到新指纹，旧任务会被拒绝执行，不占用新尝试。单绑定 MCP 在启动时读取一次，重启才读取修改。使用[资源库](06-routing.md)时每次选路和执行前重验。要回收旧单请保留原快照。内容摘要不能验证客户端可执行文件是否已升级。

## 显式集成测试

开发者先安装项目环境。以下操作会启动真实客户端，测试应在受信测试机上单独运行。只使用合成输入、虚构凭据和绑定在本机回环地址的模拟服务。脚本不要求真实账号，不使用用户项目，不检查日常会话。首次运行或换版本前确认可信的客户端路径，按项目约定汇报。每次调用上限 25 秒。

```bash
client=codex  # 或 claude
bin=$(command -v "$client")
.venv/bin/python integrations/check_session.py "$client" "$bin" --control
.venv/bin/python integrations/check_session.py "$client" "$bin"
```

对照组和预设组均在一次性目录内运行。对照组只去掉关闭历史的选项。脚本在清理目录**之前**检查 `sessions/` 或 `projects/` 下的 JSONL 文件，检查模拟日常配置未被写入、其标记未进入请求、指定偏好进入请求、恰好一次目标模型请求、凭据与端点正确、没有工具声明、交付物独立匹配和目录回收。每次只输出汇总。以 `passed` 和退出码核对整组条件，`artifact_status` 单独表示产物验收。

### 2026-12-12 对照结果

| 环境 | 客户端 | 保存开启 → 关闭的文件数 | 开启 / 关闭耗时 | 每次请求体 |
| --- | --- | --- | --- | --- |
| Linux x86_64 / WSL | Codex 0.172.0 | 1 → 0 | 1.454 / 1.150 秒 | 22,556 字节 |
| Linux x86_64 / WSL | Claude Code 2.1.332 | 1 → 0 | 1.422 / 0.968 秒 | 1,146 字节 |
| macOS x86_64 | Claude Code 2.1.337 | 1 → 0 | 0.759 / 0.742 秒 | 1,198 字节 |

最终六次均通过，均无工具声明。各组只测一对，标准输入均为 248 字节。请求体是模拟服务收到的 HTTP 正文长度，包含客户端自行添加的指令与协议字段。关闭历史没有减小这三组请求。不能用字节数换算账单、速度排名、模型质量或节省比例。

早期 Codex 版本配置仍声明五个工具，包含 `view_image`。收紧时曾因 `tools.experimental_request_user_input` 的配置类型错误退出 1，服务未收到请求。改用 `tools.experimental_request_user_input.enabled=false` 等设置后复验通过。

范围仅覆盖本地文件与合成请求。桌面侧栏、服务端历史、其他类型数据库、原生订阅和实际计费均未验证。进程强制中断可能留有临时数据。隔离目录不能替代 OS 强制访问控制。

### 2026-12-12 双模式验证

在上面的集成命令后分别添加 `--mode empty` 与 `--mode inherit`，无需加 `--control`。测试在合成目录中创建全局指令、Skill、无关脚本与旧历史，先走向导再建单。仅继承模式的请求应带上指令、Skill 与会话首尾标记。无关脚本、历史标记和密钥不能进入请求体。

| 真实客户端与回环模拟模型 | 空状态耗时 | 继承耗时 | 请求体字节数，空状态 → 继承 |
| --- | --- | --- | --- |
| Linux x86_64 / WSL · Codex | 0.836 秒 | 0.290 秒 | 22,342 → 22,756 |
| macOS x86_64 · Claude Code | 0.643 秒 | 0.647 秒 | 984 → 1,398 |

四次均通过。每次一个合成模型请求，工具声明和对话文件各零份。测试资料很短，不能据此推断实际费用或性能。另以临时夹具验证大段中文会话完整传递、重启回收和输入变化拦截。

### 0.1.1 真实传输复验

[计量脚本](../integrations/cli_meter.py)是单独的显式集成测试。首先预览。示例是虚构模型与额度池。

```bash
uv run --no-sync python integrations/cli_meter.py --model MiniMax-Example --pool example-plan --client all
```

仅当已核实订阅、权限、具体模型和请求上限后，用实际模型及池别名替换示例，通过进程环境提供国内订阅变量 `MINIMAX_PLAN_KEY`，再追加 `--execute`。工具按[Claude Code](https://platform.minimax.cn/docs/m-plan/claude-code) 与 [Codex](https://platform.minimax.cn/docs/m-plan/codex) 的上游协议分别转发，直连走 Chat Completions。 `--client` 可选 `claude`、`codex`、`api`、`both` 或 `all`。默认前两种，每条路径最多转交一道固定合成题，输出上限 512，首个失败停止。不会向用户项目的队列写入，池别名用于标注这一批，脚本自行检查[订阅窗口](https://platform.minimax.cn/docs/m-plan/usage-rules)，不能替代生产队列的预算预留。

CLI 使用空状态、本机一次性转发口令和固定地址。测试拒绝工具声明、不同模型和额外请求，不输出原始交付。客户端有自己的协议开销。回执中的缓存、推理、输入和输出字段可能互有包含，缺失总数保持未知。窗口百分比没有变化也可能已经扣额。

在独立测试中，用同一合成题验证两种真实 CLI 及直连均一次交付。短时观察 Claude 桌面端可见列表与 Codex 最近会话索引未见新增测试条目。后者没有做屏幕逐项比对。未验证重启后、跨设备同步、长期运行或服务端保留行为。
