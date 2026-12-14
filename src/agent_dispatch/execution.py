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

    @property
    def confirmed_http_429(self) -> bool:
        """A received HTTP rejection, distinct from the local stop reason."""
        return (
            self.http_status == 429
            and self.reported_success is False
            and self.error in ("rate_limited", "cancelled")
        )
