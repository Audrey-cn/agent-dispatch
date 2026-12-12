"""Transport observations. Only the independent verifier decides acceptance."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Execution:
    artifact: str | None = None
    error: str | None = None
    exit_code: int | None = None
    reported_success: bool | None = None
    usage: dict[str, int] | None = None
    model: str | None = None
    tool_receipt: str | None = None
    progress: dict[str, int] | None = None
    retry_after: int | None = None
    http_status: int | None = None
