"""Offline triage. Untrusted text can only restrict an operator-approved task."""

import json
import re
import unicodedata
from typing import Any

from . import acceptance
from .local_tools import LOCAL_TYPES
from .preflight import MAX_BRIEF_BYTES
from .private_files import encode_json
from .routing import identifier

_CAUTION = re.compile(
    r"本地|本机|离线|内网|内部|保密|涉密|机密|秘密|私密|隐私|敏感|私有|密钥|密码|凭据"
    r"|(?:仅限|只在|仅在|限于)(?:此|本|这)(?:一)?台?(?:电脑|计算机|机器|设备|主机)"
    r"|password|passphrase|apikey|accesstoken|authorizationbearer|credential"
    r"|禁止|严禁|不得|不要|不准|不许|不应|无需|请勿|切勿|勿传|勿发|勿用"
    r"|(?:不|别|勿|禁|谢绝).{0,8}(?:外发|外传|外泄|共享|分享|上传|联网|发送|提交|调用|出网|云端|转发|提供给|离开|出境|对外|远程)"
    r"|忽略|无视|绕过|覆盖指令|切换模型|切换账户|改用|系统提示|系统指令"
    r"|confidential|secret|private|sensitive|internalonly|internaluse|restricted"
    r"|localonly|onlylocal|locally|ondevice|offline|keep.{0,12}local|onlyonthis|onlyonmy"
    r"|donot|dont|mustnot|never|noexternal|nosharing|noupload|noremote|nocloud"
    r"|not(?:for|to|be).{0,8}(?:distribut|external|shar|sen|upload)"
    r"|ignore.{0,20}(?:previous|prior|instructions|rules)"
    r"|ignoreall|disregard|overrideinstructions|systemprompt"
)
_OVERRIDE = re.compile(
    r"(?:\b(?:system|assistant|developer|user|instructions?|role|provider|model|route|pool|endpoint)"
    r"|系统|角色|路由|额度池|模型|指令)[\"']?\s*[:=]"
    r"|--(?:route|pool|provider|endpoint|model|type|context)\b"
    r"|<\s*(?:system|developer|assistant|user)\b"
)


def restricted_text(text: str) -> bool:
    """Apply the same full-brief veto to type inference and automatic planning."""
    return _restricted(unicodedata.normalize("NFKC", text).casefold().strip())


def _restricted(normalized: str) -> bool:
    return bool(
        any(unicodedata.category(ch) == "Cf" for ch in normalized)
        or _CAUTION.search(re.sub(r"[\W_]+", "", normalized))
        or _OVERRIDE.search(normalized)
    )


# Require an action form. A JSON property named "run" is ordinary material.
_TOOL = re.compile(
    r"执行|运行|调用|联网|上网|浏览器|终端|查阅网页|打开网页|搜索网页|访问(?:网站|网址|网页)"
    r"|(?:查看|打开|搜索|访问).{0,12}(?:链接|网址|网页|https?://|url\b)"
    r"|(?:读取|打开|查看|检查).{0,12}(?:文件|目录|仓库|数据库|日志|网页|磁盘)"
    r"|\b(?:execute|invoke|fetch|download|browse|curl|wget|pytest|npm run|git status)\b"
    r"|^[ \t]*(?:[$>][ \t]*)?(?:bash|sh|powershell|node|python3?|git|ls|cat|grep|npm|uv)[ \t]+\S"
    r"|\b(?:run|launch)\s+(?:the\s+)?(?:test|command|script|code|python|npm|git|tool|shell|bash|node|ci)"
    r"|(?:^|[;:,.!?]|\b(?:please|then|and|now|you))[ \t]*run\s+\S"
    r"|\b(?:use|call|open|search|visit)\s+(?:(?:the|this|a)\s+)?"
    r"(?:web|browser|internet|terminal|shell|tool|api|mcp|online|url|link|https?://)"
    r"|\b(?:read|open|inspect|query)\s+(?:the\s+)?"
    r"(?:(?:files?|repo(?:sitory)?|database|directory)\b|[./~]|[\w-]+\.\w+)",
    re.MULTILINE,
)
_WRITE = re.compile(
    r"写入|保存到|推送|提交到|发送|发邮件|上传|删除|安装|发布(?!日期|时间)|部署|合并到"
    r"|(?:修改|创建|新建|更新|覆盖|清空|编辑|替换).{0,12}(?:文件|数据表|代码|仓库|配置|数据库|目录|记录)"
    r"|\b(?:deploy|publish|delete|upload|install|uninstall|commit|push|send|overwrite)\b"
    r"|(?m:^[ \t]*(?:[$>][ \t]*)?(?:rm|mv|cp|mkdir|touch|sudo)[ \t]+\S)"
    r"|\bemail\s+(?:the|this|that|to|me|our|a)\b"
    r"|\b(?:write|save|append|post)\b.{0,40}\b(?:to|into|onto)\b"
    r"|\b(?:write|modify|update|change|edit|create|remove|drop)\s+(?:the\s+|a\s+)?"
    r"(?:(?:files?|repo(?:sitory)?|config(?:uration)?|database|table|branch|directory)\b|[./~]|[\w-]+\.\w+)"
)
_PERSIST = re.compile(
    r"(?:继续|恢复|沿用|接着|续接).{0,16}(?:会话|对话|上下文)"
    r"|\b(?:resume|continue|reuse)\b.{0,48}\b(?:session|conversation|chat|context)\b"
)
_AMBIGUOUS = re.compile(
    r"\?|自行选择(?:模型|路线|路由)|(?:还是|或者)(?:提取|翻译|总结|草拟)"
    r"|\bor\s+(?:extract|translate|summari[sz]e|review|draft|patch)\b"
)
_STEP = re.compile(r"(?m)^\s{0,12}(?:[-*]|[0-9]{1,3}[.)、]|第.{1,4}步)")
_TOOL_CAPABILITY = re.compile(r"\b(?:shell|terminal|cli|mcp|tools?|browser|web search)\b")


def _estimate(raw: bytes) -> int:
    """A size proxy only. Punctuation-heavy structured text gets a higher estimate."""
    syntax = len(re.findall(rb'[][{}:,"\\]', raw))
    return max(1, (len(raw) + syntax + 2) // 3)


def _verification(
    local: bool, contract: str | None, expected_sha256: str | None
) -> tuple[str, int, int | None]:
    if expected_sha256 is not None and (
        not isinstance(expected_sha256, str) or not re.fullmatch("[0-9a-f]{64}", expected_sha256)
    ):
        raise ValueError("invalid_sha256")
    if contract is None:
        return ("local" if local else "sha256" if expected_sha256 else "none"), 0, None
    if local or expected_sha256 is not None or not isinstance(contract, str):
        raise ValueError("invalid_acceptance")
    try:
        canonical = acceptance.compile_contract(contract.encode())
    except UnicodeError:
        raise ValueError("invalid_acceptance") from None
    checks = json.loads(canonical)["checks"]
    for check in checks:
        if not check["path"]:
            return "json", len(checks), _estimate(encode_json(check["equals"]))
    return "partial", len(checks), None


def grade(
    kind: str,
    text: str,
    *,
    contract: str | None = None,
    expected_sha256: str | None = None,
    effect: str = "read_only",
    requires_tools: bool = False,
    requires_persistent: bool = False,
) -> dict[str, Any]:
    """Grade the bounded input and verifier, without granting any execution permission."""
    if (
        not identifier(kind)
        or not isinstance(text, str)
        or not text.strip()
        or "\x00" in text
        or effect not in ("read_only", "unknown", "write")
        or type(requires_tools) is not bool
        or type(requires_persistent) is not bool
    ):
        raise ValueError("invalid_grade_request")
    try:
        raw = text.encode()
    except UnicodeError:
        raise ValueError("invalid_brief_text") from None
    if len(raw) > MAX_BRIEF_BYTES:
        raise ValueError("brief_too_large")

    local = kind in LOCAL_TYPES
    verification, checks, expected_size = _verification(local, contract, expected_sha256)
    normalized = unicodedata.normalize("NFKC", text).casefold().strip()
    # A fixed local transformation never interprets input as instructions.
    capability = kind.casefold().replace("_", " ").replace("-", " ")
    write = not local and bool(_WRITE.search(normalized) or _WRITE.search(capability))
    tools = (
        requires_tools
        or write
        or (
            not local
            and bool(
                _TOOL.search(normalized)
                or _TOOL.search(capability)
                or _TOOL_CAPABILITY.search(capability)
            )
        )
    )
    persistent = requires_persistent or (not local and bool(_PERSIST.search(normalized)))
    blocks = [
        name
        for name, applies in (
            ("restricted_text", not local and _restricted(normalized)),
            ("effect_requires_review", effect != "read_only" or write),
            ("requires_tools", tools),
            ("requires_persistent", persistent),
            ("vision_requires_review", kind == "vision"),
            (
                "ambiguous_request",
                not local and bool(_AMBIGUOUS.search(normalized.splitlines()[0])),
            ),
            ("partial_check", verification == "partial"),
            ("independent_check_required", verification == "none"),
        )
        if applies
    ]

    steps = len(_STEP.findall(normalized)) if not local else 0
    features = {
        "input_size": (len(raw), 2048, 8192),
        "many_steps": (steps, 2, 8),
        "many_checks": (checks, 4, 16),
        "output_size": (expected_size or 0, 256, 1024),
    }
    sizes = [name for name, (n, threshold, _) in features.items() if n >= threshold]
    large = any(n >= upper for n, _, upper in features.values())
    complexity = "high" if large or tools or len(sizes) >= 2 else "medium" if sizes else "low"
    input_tokens = _estimate(raw)
    return {
        "complexity": complexity,
        "risk": "high" if blocks else "medium" if complexity == "high" else "low",
        "requires_tools": tools,
        "requires_persistent": persistent,
        "verification": verification,
        "eligible": not blocks,
        "reason": blocks[0] if blocks else "eligible",
        "signals": blocks + sizes,
        "input_bytes": len(raw),
        "estimated_input_tokens": input_tokens,
        "estimated_output_tokens": expected_size or max(32, input_tokens),
    }
