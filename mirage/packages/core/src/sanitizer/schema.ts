/**
 * JSON Schema sanitizer for Gemini/Protobuf -> OpenAI-compatible upstreams.
 * Fixes the sv9-mac field bug: protojson serializes int64 as strings and emits
 * Gemini-only keys that strict OpenAI/DeepSeek validators reject.
 */
import type { SanitizerAuditEvent } from "../types.js";

const INT64_KEYS = new Set([
  "maxItems",
  "minItems",
  "maxLength",
  "minLength",
  "maxProperties",
  "minProperties",
]);

const STRIPPED_KEYS = new Set(["nullable", "propertyOrdering", "$schema", "$id", "examples", "default"]);

interface Stats {
  int64: number;
  types: number;
  stripped: number;
  properties: number;
  items: number;
  required: number;
}

export function sanitizeSchema(schema: unknown, audits: SanitizerAuditEvent[]): unknown {
  const stats: Stats = { int64: 0, types: 0, stripped: 0, properties: 0, items: 0, required: 0 };
  const result = walk(schema, stats);

  if (stats.int64 > 0) {
    audits.push({
      rule: "schema_int64_coerced",
      detail: `Coerced ${stats.int64} int64 schema field(s) from string to number`,
      count: stats.int64,
    });
  }

  const detail: string[] = [];
  if (stats.types > 0) detail.push(`lowercased ${stats.types} type value(s)`);
  if (stats.stripped > 0) detail.push(`stripped ${stats.stripped} Gemini-only key(s)`);
  if (stats.properties > 0) detail.push(`added ${stats.properties} missing properties object(s)`);
  if (stats.items > 0) detail.push(`added ${stats.items} default items`);
  if (stats.required > 0) detail.push(`removed ${stats.required} dangling required entr(ies)`);

  if (detail.length > 0) {
    audits.push({
      rule: "schema_cleanup",
      detail: detail.join("; "),
      count: stats.types + stats.stripped + stats.properties + stats.items + stats.required,
    });
  }

  return result;
}

function walk(value: unknown, stats: Stats): unknown {
  if (Array.isArray(value)) return value.map((entry) => walk(entry, stats));
  if (!isPlainObject(value)) return value;

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (STRIPPED_KEYS.has(key)) {
      stats.stripped++;
      continue;
    }
    if (INT64_KEYS.has(key) && typeof entry === "string" && /^\d+$/.test(entry)) {
      out[key] = Number(entry);
      stats.int64++;
      continue;
    }
    out[key] = walk(entry, stats);
  }

  const type = out["type"];
  if (typeof type === "string") {
    const lower = type.toLowerCase();
    if (lower !== type) {
      out["type"] = lower;
      stats.types++;
    }
  }

  if (out["type"] === "object" && out["properties"] === undefined) {
    out["properties"] = {};
    stats.properties++;
  }

  if (Array.isArray(out["required"]) && isPlainObject(out["properties"])) {
    const properties = out["properties"];
    const required = out["required"];
    const kept = required.filter(
      (entry): entry is string => typeof entry === "string" && Object.prototype.hasOwnProperty.call(properties, entry),
    );
    if (kept.length !== required.length) {
      stats.required += required.length - kept.length;
      out["required"] = kept;
    }
  }

  if (out["type"] === "array" && out["items"] === undefined) {
    out["items"] = { type: "string" };
    stats.items++;
  }

  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
