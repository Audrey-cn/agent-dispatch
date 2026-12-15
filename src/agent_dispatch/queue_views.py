"""Read-only report queries over the dispatch queue journal."""

import sqlite3
from collections.abc import Iterator

from .queue import schema_features
from .routing import identifier


def attempts(
    db: sqlite3.Connection,
    scope: str,
    key: str | None,
    bounds: list[float],
    *,
    activity: bool = False,
) -> sqlite3.Cursor:
    """Project attempt counters for tokens/savings without returning provider text."""
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    filters = []
    params: list[object] = []
    if bounds:
        filters.append("a.started_at >= ? AND a.started_at < ?")
        params.extend(bounds)
    if scope != "queue":
        table, column, predicate = {
            "task": ("jobs", "task_id", "a.task_id=?"),
            "batch": ("batches", "id", "a.task_id IN (SELECT task FROM batch_nodes WHERE batch=?)"),
            "cascade": (
                "cascades",
                "id",
                "s.plan_sha=(SELECT plan_sha FROM cascades WHERE id=?)",
            ),
        }[scope]
        if (
            not identifier(key)
            or table not in tables
            or not db.execute(f"SELECT 1 FROM {table} WHERE {column}=?", (key,)).fetchone()  # noqa: S608
        ):
            raise ValueError(f"unknown_{scope}")
        filters.append(predicate)
        params.append(key)

    # The indexed lookbacks intentionally include attempts before the time filter.
    # A standalone lead run is not a takeover. A second ordinary attempt is a repair.
    join, stage = "", ""
    if "cascade_steps" in tables:
        join = "LEFT JOIN cascade_steps s ON s.task = a.task_id"
        stage = """
            WHEN s.stage='lead' AND EXISTS (
                SELECT 1 FROM cascade_steps p JOIN attempts prior ON prior.task_id=p.task
                WHERE p.plan_sha=s.plan_sha AND p.part=s.part AND p.stage!='lead'
            ) THEN 'takeover'
            WHEN s.stage IN ('repair','lead','worker') THEN s.stage
        """
    probe = ""
    if schema_features(db).has_decision:
        probe = "WHEN json_extract(j.decision, '$.probe')=1 THEN 'probe'"
    detail = ""
    if activity:
        # Group separate cascade stage jobs by the approved part. Do not project
        # submitted text, credentials, answer bodies, or original repair inputs.
        chain = "s.plan_sha, s.part" if join else "NULL AS plan_sha, NULL AS part"
        detail = f"""
          a.task_id, j.state AS job_state, a.reason, {chain},
          json_type(a.observation,'$.json_repair') AS repair_type,
        """
    # Limit the projection to counters and configured identifiers. Never return
    # provider text. Keep usage as a JSON object so booleans cannot turn into 1.
    return db.execute(
        (
            f""  # noqa: S608 - fragments are allowlisted identifiers
            f"""
        SELECT {detail} a.state, a.pool, json_extract(j.spec,'$.kind') AS kind,
          json_extract(j.spec,'$.requested_model') AS model,
          json_type(a.observation,'$.model')='text' AND
          json_extract(a.observation,'$.model')=json_extract(j.spec,'$.requested_model') AS verified,
          CASE coalesce(json_type(a.observation,'$.usage'),'null')
             WHEN 'object' THEN json_extract(a.observation,'$.usage')
             WHEN 'null' THEN NULL ELSE 'false' END AS usage,
          CASE {probe} {stage}
             WHEN EXISTS (SELECT 1 FROM attempts earlier
                          WHERE earlier.task_id=a.task_id AND earlier.rowid<a.rowid)
             THEN 'repair' ELSE 'initial' END AS stage
        FROM attempts a JOIN jobs j ON a.task_id=j.task_id {join}
        WHERE {" AND ".join(filters) or "1"}
        {"ORDER BY a.rowid" if activity else ""}
        """
        ),
        params,
    )


def evidence_rows(db: sqlite3.Connection, fields: str, limit: int) -> sqlite3.Cursor:
    """Select complete attempts for the most recent bounded set of tasks."""
    exclude = ""
    if schema_features(db).has_decision:
        exclude = (
            "JOIN jobs AS probe ON probe.task_id=a.task_id "
            "WHERE json_extract(probe.decision, '$.probe') IS NOT 1"
        )
    query = (
        f""  # noqa: S608 - fields are allowlisted column names
        f"""
WITH recent AS (
    SELECT task_id, max(seq) AS latest
    FROM (SELECT a.task_id, a.rowid AS seq FROM attempts a
          {exclude} ORDER BY a.rowid DESC LIMIT ?)
    GROUP BY task_id ORDER BY latest DESC LIMIT ?
)
SELECT {fields}
FROM recent JOIN jobs j USING(task_id) JOIN attempts a USING(task_id)
ORDER BY recent.latest DESC, a.rowid
"""
    )
    return db.execute(query, (limit * 2, limit))


def forecast_records(
    db: sqlite3.Connection,
    *,
    plan: str | None = None,
    cohort: str | None = None,
    window: int = 32,
) -> Iterator[tuple[object, ...]]:
    """Raw rows from the optional forecast ledger, newest cohort rows first."""
    if not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='forecasts_v1'"
    ).fetchone():
        return
    sql = "SELECT plan_sha,cohort,payload,checksum FROM forecasts_v1"
    args: tuple[object, ...] = ()
    if cohort is not None:
        sql += " WHERE cohort=? ORDER BY seq DESC LIMIT ?"
        args = (cohort, window)
    elif plan is not None:
        sql += " WHERE plan_sha=?"
        args = (plan,)
    yield from db.execute(sql, args)
