# CLI 会话隔离和偏好迁移

## 选用方式

| 需要 | 使用方式 | 会话与能力 |
| --- | --- | --- |
| 已有上下文的纯文本摘要或转换 | [直连 API](03-operations.md) | 不启动 CLI。适合先建立成本和质量基线 |
| 复用已安装的 Codex 或 Claude Code，按需带上精选偏好 | [会话预设](../examples/session.binding.json) | 每次新环境，请求关闭历史。当前限定为纯文本 |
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

### 迁移偏好

`preferences` 是可选的绑定目录内相对文件路径。移除该字段即不附带参考文本。只复制人工审阅过的[偏好快照](../examples/preferences.json)即可在其他设备复用同一套表达偏好和技能摘要。不要填入凭据、私人对话、代码和机器路径。该文件不包含授权、学习记录或余额。每台设备单独配置执行器与凭据。

- v1 包含 `preferences` 和 `skills` 两个文本数组，每个至多 16 条，合计至少一条。每条单行可打印 UTF-8 文本最多 512 字节。完整附加块最多 8192 字节。
- 快照按受限文件方式读取，拒绝路径穿越与链接。渲染成有边界的单行 JSON，附加到 CLI 标准输入。**偏好正文会发给执行器和其上游**。队列只记录绑定摘要，但模型仍可能在候选产物中复述内容。
- 建单和执行时校验同一绑定。改动偏好后重新载入会得到新指纹，旧任务会被拒绝执行，不占用新尝试。MCP 在启动时读取一次，重启才读取修改。要回收旧单请保留原快照。内容摘要不能验证客户端可执行文件是否已升级。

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
