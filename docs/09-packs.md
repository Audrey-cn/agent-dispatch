# 分发包、版本兼容与本地反馈

希望减少日常手动操作时，参阅[单一签名稳定通道与 Mirage 接入](10-stable.md)。下文介绍独立的手动导入与归档。

一次导入一个 JSON 文件，可以同时携带规则、模板和诊断建议。导入只保存候选版本。生成新配置或查看错误建议时明确指定要使用的文件。个人预算、账号、继承偏好与在途任务继续由本机控制。

## 三份互相独立的数据

| 数据 | 可以包含什么 | 谁可以改变行为 |
| --- | --- | --- |
| `agent-dispatch.pack/v1` 分发包 | 受限的数字上限、模板引用、错误码及提示 | 操作者选择文件与模板，内核按本地上限取交集 |
| `agent-dispatch.policy-backup/v1` 个人备份 | 个人路线清单和主动勾选的精选偏好，可能含个人明文 | 本机用户在新目录恢复，重新绑定资源。禁止作为公共包发布 |
| `agent-dispatch.feedback/v1` 研究预览 | 从一种来源计算出的样本量区间与比例区间 | 没有网络发送入口，不参与路由、重试或授权 |

## 离线试用

仓库根目录已执行 `uv sync --locked` 后运行以下命令。样例全部使用虚构模型、池名和环境变量。`pack export` 拒绝覆盖同名文件。

```bash
D=.venv/bin/agent-dispatch
mkdir -p profiles
"$D" pack export --output profiles/starter.json
"$D" pack inspect profiles/starter.json
"$D" pack import profiles/starter.json --store profiles/packs
"$D" init-provider deepseek --pack profiles/starter.json --template deepseek \
  --model sample-first --pool sample-pool --capability summarize \
  --key-env EXAMPLE_ONLY_TOKEN --max-tokens 8000 --timeout 20
```

内置 `starter` 第 1 版有 22 个模板、1 条共用上限规则与 23 条诊断建议。上述预览输出上限为 4096，超时仍为 20 秒。省略 `--template` 时按供应商 ID 选择。只有额外指定 `--output` 才会写入新目录。`pack import` 返回相对路径 `file`，与 `--store` 拼接即可引用核过摘要的归档文件。裸文件也能直接试用，不经过库内版本比较。

拿到下一版时，先用 `pack inspect NEW.json --against OLD.json` 比对同一包。核对新旧摘要、必需功能、必需条目、跳过原因以及生效条目的增删改。差异表按本客户端能解释的条目数据比较，扩展元数据和不支持条目的原文变化请对照两个文件。检查通过后再导入。`pack export --source FILE --output COPY.json` 逐字节保留未知可选内容。**转存不做脱敏**，向他人分享前必须审查原文。

`report --pack FILE` 只在匹配内核已识别的错误码时附加 `untrusted_pack_hint`。原有建议、排序和验收结论不变。不要把提示拼成命令、权限配置或 Agent 指令。未知运行错误沿用内核的 `other` 分类。识别新的底层故障或执行修复动作仍需内核支持。

## 稳定接口与升级约定

[JSON Schema](../schemas/pack-v1.schema.json) 用于编写和预检。最终以 `pack inspect` 的严格解析、能力和引用检查为准。格式是 UTF-8 JSON，最大 1 MiB，1 至 512 个条目。禁止重复键和重复的 `(kind, id)` 组合。数值限制用整数写法。包名、条目名和种类为 1 至 48 位小写英文字母、数字、短横线或下划线，以字母或数字开头。

```json
{
  "schema": "agent-dispatch.pack/v1",
  "minor": 1,
  "id": "sample-text",
  "revision": 2,
  "entries": [
    {"kind":"rule","id":"short","version":1,"required":true,
     "data":{"max_tokens":800,"timeout":30}},
    {"kind":"template","id":"summary","version":1,"required":false,
     "data":{"provider":"deepseek","models":["sample-first"],
             "capabilities":["summarize"],"rules":["short"]}},
    {"kind":"diagnostic","id":"truncated","version":1,"required":false,
     "data":{"hint":"核查是否给最终正文留下足够的输出空间。"}},
    {"kind":"future","id":"extra","version":2,"required":false,
     "data":{"marker":1}}
  ]
}
```

| 变更 | 发布者怎么写 | v1 读取结果 |
| --- | --- | --- |
| 新的组合、数字或提示 | 保留 `schema` 和条目 `version`，增加 `revision` | 直接识别。规则只影响引用它的模板 |
| 可忽略的附加资料 | 包或条目的 `extensions` 对象内扩展，可提高 `minor` | 不解释，归档和转存保留原文。旧包省略 `minor` 视作 0 |
| 新种类、新语义或新功能 | 新 `kind`、升条目 `version` 或声明 `requires`，独立可选项标 `required:false` | 不支持的条目跳过并报告，其他可用 |
| 模板所依赖的规则不可用 | 用 `rules` 列出每一项必需规则 | 依赖它的模板整体不可用，不会去掉上限后继续运行 |
| 新的必要限制 | 将对应条目标 `required:true` 或声明包级 `requires`。约束必须显式关联目标模板 | 缺能力时整包拒绝，旧配置保持原样 |
| 打破外层约定 | 更换 `schema` 主版本，发布迁移程序 | 客户端拒绝新主版本。已知版本中拼错字段或加入未定义字段也拒绝 |

`revision` 是同一 ID 的发布序号，从 1 递增，每次改变文件字节都要换新序号。`minor` 表示兼容扩展的格式代次。`requires` 是必须支持的功能名列表，当前识别 `rule.v1`、`template.v1` 和 `diagnostic.v1`。`required` 表示缺失这条能力是否必须拒绝整包，不意味着自动启用。

- `rule.v1` 仅支持 `timeout`、`max_tokens`、`max_parallel` 和 `max_attempts` 四类上限。多条规则逐项取最小值，不修改已有池。
- `template.v1` 只能引用已编入客户端的供应商 ID。`models` 为空时由操作者指定，非空时只允许列表内模型。用户显式选择的任务能力必须在 `capabilities` 内。模板不能添加地址、密钥、CLI 参数、脚本、工具权限或继承要求。新协议与新目的地址单独审核。
- `diagnostic.v1` 只携带最多 300 个可打印字符的人工提示。若要为同类条目增加有执行含义的字段，应升级条目版本并声明依赖，禁止借 `extensions` 隐式改变语义。

## 从上游取包

`pack pull URL --sha256 HEX --store DIR` 仅接受手动指定的 HTTPS 文件和独立取得的 64 位小写 SHA-256。无凭据 GET，禁止查询串、重定向和片段。拉取仍会向目标服务暴露常规网络连接信息。文件与本地导入走同一个校验流程。`pack import` 也可附 `--sha256`。这两个手动命令仅核对文件内容。持续更新使用独立的 `pack subscribe` 和签名文件。来自同一不可信来源的包和摘要不能证明作者身份。

使用自己控制的私有目录和支持硬链接的本地文件系统。保存前核对同一包已归档各版本的摘要及身份。拒绝旧序号、同号不同内容和重复序号。相同最新文件重复导入不再写入。保留旧文件，可显式指定已审查旧版，或用更高序号重新发布已知良好内容。若历史版本要求当前客户端没有的功能，仍可保存新的兼容版本，同时告知无法推算该次差异。异常退出后如有 `pack_store_busy`，先确认所有导入进程均已停止并检查 `.import` 临时目录，避免误清活跃锁。篡改或删除本地库、换库和裸文件都可能绕开历史比较。

稳定通道已实现公钥固定、签名、版本和有效期校验。公开分发仍需密钥轮换与撤回机制，参考 [TUF 安全模型](https://theupdateframework.io/docs/security/)。维护者应在发布前完成合成回放和人工审批。订阅更新和贡献研究数据应分别选择。

## 资料回流边界

```bash
"$D" --db profiles/practice.sqlite3 feedback-preview
"$D" feedback-preview --mirage-stats profiles/usage-stats.json
```

二选一，均要求操作者明确提供或已有对应资料。第一条仅以只读方式打开本地已有的 Dispatch v1/v2/v3 回滚日志数据库，不创建、不迁移，不打开可能创建旁文件的 WAL 数据库。第二条仅读取指定的 Mirage v1 日统计文件，最多 1 MiB、400 天。不扫描用户目录，不读取中转请求正文或映射账户。

| 观察范围 | 分母与指标 |
| --- | --- |
| 调度器 | 最近至多 200 个已尝试任务，含未结任务。看首轮验收、返工、未知状态和失败 |
| 中转请求 | 请求总数对应 HTTP 错误比例 |
| 有结果分类的请求 | 仅使用已有结果分类的请求，分别看限流、冷却、带工具结果的请求、未确认和补救。多类信号可能重叠 |
| 中转补救 | 按补救尝试数看失败和慢响应。多条工具回执不能折算成多个成功任务 |

每个分母不足 20 就省略整组。某项事件或其余样本不足 5 就隐藏该项，仅展示样本量区间和 20 个百分点宽的比例区间。输出不含正文、日期、模型 ID、路径、账号、任务标识、精确计数或用量。此处阈值是可检验的产品初值。重复对比、稀有组合和网络元数据仍有识别风险，参考 [NIST 去标识化指南](https://csrc.nist.gov/pubs/sp/800/188/final)。

0.3.0 的[可选反馈和研究](27-feedback-lab.md)使用独立报告协议。原本机预览不会自动转换成贡献，模板更新也不会开启研究。

**建议优先收集自愿提交、可独立重现的合成反例。** 例如“空交付且有思考用量”可用虚构回执验证，无需上传用户任务。若以后提供自动贡献，应单独默认关闭，展示具体接收者、固定字段、采样窗口、保存期限、退出和删除机制，限制重叠时间窗口与重复提交。新增字段重新征得同意。研究结果只能成为候选提案，通过测试后再由维护者发布。禁止将 AGY 中转当作默认的用户资料采集通道。
