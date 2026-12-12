"""Reviewed data only. No upstream scripts, credential values or model defaults."""

import re
from dataclasses import asdict, dataclass

from .http_api import LIMIT_FIELDS

_STANDARD = "max_tokens"
_COMPLETION = "max_completion_tokens"
_WORKSPACE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
CHAT_SUFFIX = "/chat/completions"


@dataclass(frozen=True)
class Provider:
    name: str
    base_url: str
    key_env: str
    docs: str
    metadata_id: str | None = None
    limit_field: str = _STANDARD
    discovery: str = "openai"
    balance: str | None = None
    note: str | None = None
    plan_env: str | None = None

    def endpoint(self, workspace_id: str | None) -> str:
        if self.discovery == "dashscope":
            if not workspace_id or not _WORKSPACE.fullmatch(workspace_id):
                raise ValueError("invalid_workspace_id")
            return self.base_url.replace("{workspace}", workspace_id) + CHAT_SUFFIX
        if workspace_id is not None:
            raise ValueError("unexpected_workspace_id")
        return self.base_url + CHAT_SUFFIX


# Regions use separate suggested environment names to avoid crossing account boundaries.
PROVIDERS = {
    "openai": Provider(
        "OpenAI",
        "https://api.openai.com/v1",
        "OPENAI_API_KEY",
        "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
        "openai",
        _COMPLETION,
    ),
    "anthropic-compat": Provider(
        "Anthropic · OpenAI 兼容层",
        "https://api.anthropic.com/v1",
        "ANTHROPIC_API_KEY",
        "https://platform.claude.com/docs/en/api/openai-sdk",
        "anthropic",
        discovery="manual",
        note="兼容层仅建议用于测试和比较。未实现原生 Messages。",
    ),
    "gemini": Provider(
        "Google Gemini",
        "https://generativelanguage.googleapis.com/v1beta/openai",
        "GEMINI_API_KEY",
        "https://ai.google.dev/gemini-api/docs/openai",
        "google",
    ),
    "deepseek": Provider(
        "DeepSeek",
        "https://api.deepseek.com",
        "DEEPSEEK_API_KEY",
        "https://api-docs.deepseek.com/",
        "deepseek",
        balance="account",
    ),
    "moonshot-cn": Provider(
        "Kimi · 中国",
        "https://api.moonshot.cn/v1",
        "MOONSHOT_API_KEY",
        "https://platform.kimi.com/docs/api/chat",
        "moonshotai-cn",
        _COMPLETION,
        balance="account",
    ),
    "moonshot-intl": Provider(
        "Kimi · 国际",
        "https://api.moonshot.ai/v1",
        "MOONSHOT_INTL_API_KEY",
        "https://platform.kimi.ai/docs/api/chat",
        "moonshotai",
        _COMPLETION,
        balance="account",
    ),
    "dashscope-beijing": Provider(
        "百炼 · 北京",
        "https://{workspace}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
        "DASHSCOPE_API_KEY",
        "https://help.aliyun.com/zh/model-studio/regions/",
        "alibaba-cn",
        _COMPLETION,
        "dashscope",
        note="需要工作空间 ID。按模型核对输出上限字段。",
    ),
    "dashscope-singapore": Provider(
        "百炼 · 新加坡",
        "https://{workspace}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
        "DASHSCOPE_SG_API_KEY",
        "https://help.aliyun.com/zh/model-studio/regions/",
        "alibaba",
        _COMPLETION,
        "dashscope",
        note="需要工作空间 ID。按模型核对输出上限字段。",
    ),
    "zhipu": Provider(
        "智谱 · 通用 API",
        "https://open.bigmodel.cn/api/paas/v4",
        "ZHIPU_API_KEY",
        "https://docs.bigmodel.cn/api-reference/模型-api/对话补全",
        "zhipuai",
        discovery="manual",
        note="使用通用 API 凭据。不要填入 Coding Plan 凭据。",
    ),
    "zai": Provider(
        "Z.ai · 通用 API",
        "https://api.z.ai/api/paas/v4",
        "ZAI_API_KEY",
        "https://docs.z.ai/api-reference/llm/chat-completion",
        "zai",
        discovery="manual",
    ),
    "minimax-cn": Provider(
        "MiniMax · 中国按量 API",
        "https://api.minimax.cn/v1",
        "MINIMAX_API_KEY",
        "https://platform.minimax.cn/docs/api-reference/text-chat-openai",
        "minimax-cn",
        _COMPLETION,
        "manual",
        note="订阅窗口使用独立的 plan-usage 命令。",
        plan_env="MINIMAX_PLAN_KEY",
    ),
    "siliconflow-cn": Provider(
        "硅基流动 · 中国",
        "https://api.siliconflow.cn/v1",
        "SILICONFLOW_API_KEY",
        "https://docs.siliconflow.cn/docs/api/chat-completions-post",
        "siliconflow-cn",
        discovery="siliconflow",
        note="已停用旧账户信息接口。",
    ),
    "volcengine": Provider(
        "火山方舟 · 北京",
        "https://ark.cn-beijing.volces.com/api/v3",
        "ARK_API_KEY",
        "https://docs.volcengine.com/docs/ark/text-generation?lang=en",
        "volcengine",
        note="可手填已开通的推理接入点 ID。",
    ),
    "qianfan": Provider(
        "百度千帆",
        "https://qianfan.baidubce.com/v2",
        "QIANFAN_API_KEY",
        "https://cloud.baidu.com/doc/qianfan-api/s/wmwbl48n4",
    ),
    "tokenhub-guangzhou": Provider(
        "腾讯 TokenHub · 广州",
        "https://tokenhub.tencentmaas.com/v1",
        "TOKENHUB_API_KEY",
        "https://cloud.tencent.com/document/product/1823/130078",
    ),
    "tokenhub-singapore": Provider(
        "腾讯 TokenHub · 新加坡",
        "https://tokenhub-intl.tencentmaas.com/v1",
        "TOKENHUB_SG_API_KEY",
        "https://cloud.tencent.com/document/product/1823/130078",
    ),
    "openrouter": Provider(
        "OpenRouter",
        "https://openrouter.ai/api/v1",
        "OPENROUTER_API_KEY",
        "https://openrouter.ai/docs/quickstart",
        "openrouter",
        discovery="public",
        balance="key",
        note="匿名查询公共目录。上游聚合路由的实际后端与数据范围需单独核对。",
    ),
    "mistral": Provider(
        "Mistral",
        "https://api.mistral.ai/v1",
        "MISTRAL_API_KEY",
        "https://docs.mistral.ai/api/endpoint/chat",
        "mistral",
    ),
    "groq": Provider(
        "Groq",
        "https://api.groq.com/openai/v1",
        "GROQ_API_KEY",
        "https://console.groq.com/docs/api-reference",
        "groq",
        _COMPLETION,
    ),
    "xai": Provider(
        "xAI",
        "https://api.x.ai/v1",
        "XAI_API_KEY",
        "https://docs.grok.com/developers/rest-api-reference/inference/chat-completions",
        "xai",
        _COMPLETION,
    ),
    "ollama": Provider(
        "Ollama · 本机",
        "http://127.0.0.1:11434/v1",
        "OLLAMA_API_KEY",
        "https://docs.ollama.com/api/openai-compatibility",
        note="回环服务仍需显式提供专用环境变量。无认证时使用测试占位值。",
    ),
    "lmstudio": Provider(
        "LM Studio · 本机",
        "http://127.0.0.1:1234/v1",
        "LMSTUDIO_API_KEY",
        "https://lmstudio.ai/docs/developer/openai-compat",
        note="核对本机端口与认证状态，避免复用其他服务的密钥。",
    ),
}


def model_identifier(name: object) -> bool:
    return (
        isinstance(name, str)
        and len(name) <= 256
        and re.fullmatch(r"~?[A-Za-z0-9][A-Za-z0-9._:/+@\[\]-]*", name) is not None
        and ":/" not in name
        and all(part not in ("", ".", "..") for part in name.split("/"))
    )


def provider(name: str) -> Provider:
    if name not in PROVIDERS:
        raise ValueError("unknown_provider")
    return PROVIDERS[name]


def describe(name: str | None) -> dict[str, object]:
    items = [(name, provider(name))] if name is not None else list(PROVIDERS.items())
    return {
        "schema": "agent-dispatch.providers/v1",
        "live_probe": False,
        "protocol": "chat_completions",
        "auth": "bearer_env",
        "limit_fields": LIMIT_FIELDS,
        "providers": [
            {"id": key, **asdict(item), "endpoint": item.base_url + CHAT_SUFFIX}
            for key, item in items
        ],
    }


def endpoint_preset(endpoint: str) -> str | None:
    """Match registered API endpoints without exposing a private URL or workspace."""
    for name, preset in PROVIDERS.items():
        if preset.discovery == "dashscope":
            label = endpoint.removeprefix("https://").partition(".")[0]
            if _WORKSPACE.fullmatch(label) and preset.endpoint(label) == endpoint:
                return name
        elif endpoint == preset.endpoint(None):
            return name
    return None


def discovery_mode(endpoint: str) -> str:
    """Only exact known origins can use a non-standard inventory request."""
    name = endpoint_preset(endpoint)
    return PROVIDERS[name].discovery if name else "openai"
