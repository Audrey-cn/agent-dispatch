"""Validate provider counters once, without deriving missing totals or adding subsets."""

from dataclasses import dataclass

TOKEN_FIELDS = (
    "total_tokens",
    "prompt_tokens",
    "completion_tokens",
    "cached_tokens",
    "reasoning_tokens",
)


def valid_counter(n: object) -> bool:
    return type(n) is int and 0 <= n < 2**63


def validated_usage(raw: object) -> dict[str, int] | None:
    """Return observed counters, {} for missing data, or None for invalid data."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        return None
    counts = {k: raw[k] for k in TOKEN_FIELDS if k in raw}
    if any(not valid_counter(n) for n in counts.values()):
        return None
    prompt = counts.get("prompt_tokens", counts.get("cached_tokens", 0))
    completion = counts.get("completion_tokens", counts.get("reasoning_tokens", 0))
    if (
        counts.get("cached_tokens", 0) > prompt
        or counts.get("reasoning_tokens", 0) > completion
        or counts.get("total_tokens", prompt + completion) < prompt + completion
    ):
        return None
    return counts


def validated_executor_usage(kind: str, raw: object) -> dict[str, int] | None:
    """Only the managed client transport supplies a Messages meter, never the child."""
    if kind == "api":
        return validated_usage(raw)
    if kind != "cli" or not isinstance(raw, dict) or "messages_v1" not in raw:
        return {}
    counts = validated_usage(raw)
    creation = raw.get("cache_creation_input_tokens")
    if (
        type(raw["messages_v1"]) is not int
        or raw["messages_v1"] != 1
        or type(creation) is not int
        or not 0 <= creation < 2**63
        or counts is None
        or set(counts) != {"total_tokens", "prompt_tokens", "completion_tokens", "cached_tokens"}
        or counts["total_tokens"] != counts["prompt_tokens"] + counts["completion_tokens"]
        or creation + counts["cached_tokens"] > counts["prompt_tokens"]
    ):
        return None
    return counts


@dataclass
class TokenMeter:
    """Only API/CLI attempts need a usage receipt. Local tools cannot mask gaps."""

    attempts: int = 0
    external_attempts: int = 0
    metered_attempts: int = 0
    subtotal: int = 0

    def add(self, total: int | None, *, local: bool) -> None:
        self.attempts += 1
        if not local:
            self.external_attempts += 1
            if total is not None:
                self.metered_attempts += 1
                self.subtotal += total

    @property
    def total_tokens(self) -> int | None:
        return self.subtotal if self.metered_attempts == self.external_attempts else None

    def counts(self) -> dict[str, int | None]:
        return dict(
            attempts=self.attempts,
            external_attempts=self.external_attempts,
            metered_attempts=self.metered_attempts,
            total_tokens=self.total_tokens,
            known_tokens=self.subtotal if self.metered_attempts else None,
        )

    def summary(self) -> str:
        if not self.attempts:
            return "暂无执行记录"
        if not self.external_attempts:
            return "本地工具 0 Token"
        if self.total_tokens is not None:
            return f"执行器 {self.total_tokens:,} Token"
        known = f"已知 {self.subtotal:,}，" if self.metered_attempts else ""
        return f"执行器 Token 总量未知（{known}有读数 {self.metered_attempts}/{self.external_attempts}）"
