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

export function isPlainObjectSchema(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value);
}

export function sanitizeGoogleNativeSchema(
  schema: Record<string, unknown>, audits: SanitizerAuditEvent[],
): Record<string, unknown> {
  let count = 0;
  function visit(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(visit);
    if (!isPlainObject(value)) return value;
    const result = { ...value };
    for (const key of ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]) {
      const fields = value[key];
      if (isPlainObject(fields)) {
        result[key] = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, visit(field)]));
      }
    }
    for (const key of ["items", "prefixItems", "additionalProperties", "contains", "anyOf", "allOf", "oneOf", "not", "if", "then", "else"]) {
      if (key in value) result[key] = visit(value[key]);
    }
    if (Array.isArray(value.enum) && value.enum.some(item => typeof item !== "string")) {
      const items = value.enum.filter(item => ["string", "number", "boolean"].includes(typeof item));
      if (items.length) {
        result.enum = [...new Set(items.map(String))];
        if (items.some(item => typeof item !== "string")) result.type = "string";
      } else {
        delete result.enum;
      }
      count++;
    }
    return result;
  }
  const result = visit(schema) as Record<string, unknown>;
  if (count) audits.push({ rule: "schema_cleanup", detail: "Normalized Gemini tool enums", count });
  return result;
}

export function resolveToolParametersSchema(
  declaration: { parameters?: unknown; parametersJsonSchema?: unknown },
  shouldSanitize: boolean,
  audits: SanitizerAuditEvent[],
): Record<string, unknown> {
  const fallback: Record<string, unknown> = { type: "object", properties: {} };
  const raw = declaration.parameters ?? declaration.parametersJsonSchema;
  if (!isPlainObject(raw)) {
    if (raw !== undefined && raw !== null) {
      audits.push({
        rule: "schema_cleanup",
        detail: "Replaced non-object top-level tool parameter schema with empty object schema",
        count: 1,
      });
    }
    return fallback;
  }
  const result = shouldSanitize ? sanitizeSchema(raw, audits) : raw;
  return isPlainObject(result) ? result : fallback;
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
    if (type.toUpperCase() === "TYPE_UNSPECIFIED") {
      delete out["type"];
      stats.stripped++;
    } else {
      const lower = type.toLowerCase();
      if (lower !== type) {
        out["type"] = lower;
        stats.types++;
      }
    }
  } else if (Array.isArray(type)) {
    const primary = type.find(
      (entry): entry is string => typeof entry === "string" && entry.toLowerCase() !== "null" && entry.toUpperCase() !== "TYPE_UNSPECIFIED",
    );
    if (primary) {
      out["type"] = primary.toLowerCase();
      stats.types++;
    } else {
      delete out["type"];
      stats.stripped++;
    }
  }

  if (
    out["additionalProperties"] !== undefined &&
    typeof out["additionalProperties"] !== "boolean" &&
    !isPlainObject(out["additionalProperties"])
  ) {
    delete out["additionalProperties"];
    stats.stripped++;
  }

  if (
    out["items"] !== undefined &&
    typeof out["items"] !== "boolean" &&
    !isPlainObject(out["items"]) &&
    !Array.isArray(out["items"])
  ) {
    delete out["items"];
    stats.stripped++;
  }

  for (const combinator of ["anyOf", "oneOf", "allOf"] as const) {
    const list = out[combinator];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      delete out[combinator];
      stats.stripped++;
      continue;
    }
    const valid = list.filter(entry => isPlainObject(entry) || typeof entry === "boolean");
    if (valid.length !== list.length) stats.stripped += list.length - valid.length;
    if (valid.length === 0) {
      delete out[combinator];
      stats.stripped++;
    } else {
      out[combinator] = valid;
    }
  }

  if (Array.isArray(out["enum"]) && out["enum"].length === 0) {
    delete out["enum"];
    stats.stripped++;
  }

  if (isPlainObject(out["properties"])) {
    const cleanedProps: Record<string, unknown> = {};
    for (const [propKey, propSchema] of Object.entries(out["properties"])) {
      if (isPlainObject(propSchema) || typeof propSchema === "boolean") {
        cleanedProps[propKey] = propSchema;
      } else {
        stats.stripped++;
      }
    }
    out["properties"] = cleanedProps;
  }

  if (out["type"] === "object" && out["properties"] === undefined) {
    out["properties"] = {};
    stats.properties++;
  }

  if (out["required"] !== undefined) {
    if (!Array.isArray(out["required"])) {
      delete out["required"];
      stats.required++;
    } else {
      const required = out["required"];
      const seen = new Set<string>();
      const properties = isPlainObject(out["properties"]) ? out["properties"] : undefined;
      const kept = required.filter((entry): entry is string => {
        if (typeof entry !== "string" || seen.has(entry)) return false;
        if (properties && !Object.prototype.hasOwnProperty.call(properties, entry)) return false;
        seen.add(entry);
        return true;
      });
      if (kept.length !== required.length) {
        stats.required += required.length - kept.length;
        out["required"] = kept;
      }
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
