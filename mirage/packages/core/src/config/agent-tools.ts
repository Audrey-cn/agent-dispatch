// Pure home-relative patches. Authentication files, user profiles and includes are never followed.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import JSON5 from "json5";
import { parse as parseToml, stringify as writeToml } from "smol-toml";
import { isAlias, isMap, isNode, isPair, isScalar, isSeq, parseDocument, stringify, visit } from "yaml";
import type { AgentAdapter, AgentEdit } from "./agent-adapter.js";

type Fields = Record<string, unknown>;
type Edit = NonNullable<AgentAdapter["edit"]>;
const api = "openai-completions";
const id = "mirage";

class Refusal extends Error {}
function stop(code: "invalid" | "conflict" | "unsupported"): never { throw new Refusal(code); }
function safe(edit: Edit): Edit {
  return ctx => {
    // Literal selectors only. Several clients also accept globs, interpolations or role lists.
    if (!ctx.model || /[\s\x00-\x1f\x7f*$?{},]/.test(ctx.model) ||
        ["__proto__", "prototype", "constructor", "<<"].includes(ctx.model)) stop("unsupported");
    try { return edit(ctx); }
    catch (error) {
      // Parser diagnostics can contain verbatim source lines.
      if (error instanceof Refusal) throw error;
      throw Error("invalid");
    }
  };
}
function object(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date) stop("invalid");
  return value as Fields;
}
function free(registry: unknown, name = id) {
  if (registry !== undefined && Object.keys(object(registry)).some(k => k.trim().toLowerCase() === name.toLowerCase())) stop("conflict");
}
function allowed(patterns: unknown, refs: string[]) {
  if (patterns === undefined) return;
  if (!Array.isArray(patterns) || patterns.some(v => typeof v !== "string")) stop("invalid");
  if (patterns.length && !patterns.some(p => refs.some(ref => p === ref || (p.endsWith("*") && ref.startsWith(p.slice(0, -1)))))) stop("conflict");
}
function model(ctx: AgentEdit) {
  return { id: ctx.model, name: ctx.model, ...(ctx.maxTokens && { contextWindow: ctx.maxTokens }),
    ...(ctx.maxOutputTokens && { maxTokens: ctx.maxOutputTokens }) };
}
function newline(source: string) { return source.includes("\r\n") ? "\r\n" : "\n"; }
function replace(text: string, start: number, end: number, value: string) {
  return text.slice(0, start) + value + text.slice(end);
}

// JSON5.parse validates and decodes. Locate just the requested value in the original
// document, including unquoted keys, so comments and unrelated numeric literals survive.
function patchJson5(text: string, keys: string[], value: unknown) {
  const expected = object(JSON5.parse(text));
  const tokens = /\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\]|\\(?:\r\n|[\s\S]))*'|[{}\[\],:]|[^\s{}\[\],:/"']+/gy;
  function next() {
    for (;;) {
      const token = tokens.exec(text);
      if (!token) stop("invalid");
      if (!/^\s|^\//.test(token[0])) return token;
    }
  }
  let result: string | undefined;
  function walk(token: RegExpExecArray, path?: string[]) {
    if (token[0] !== "{" && token[0] !== "[") {
      if (path?.length) stop("conflict");
      if (path) result = replace(text, token.index, token.index + token[0].length, JSON.stringify(value));
      return;
    }
    const map = token[0] === "{";
    if (path && (!map || !path.length)) stop("conflict");
    const seen = new Set<string>();
    let child = next();
    while (child[0] !== "}" && child[0] !== "]") {
      if (map) {
        const key = Object.keys(JSON5.parse("{" + child[0] + ":0}"))[0]!;
        if (seen.has(key) || key === "$include") stop("conflict");
        seen.add(key);
        if (next()[0] !== ":") stop("invalid");
        walk(next(), path?.[0] === key ? path.slice(1) : undefined);
      } else walk(child);
      child = next();
      if (child[0] === ",") child = next();
    }
    if (path && !seen.has(path[0]!)) {
      const nested = path.slice(1).reduceRight<unknown>((v, k) => ({[k]: v}), value);
      const nl = newline(text);
      const indent = "  ".repeat(keys.length - path.length + 1);
      const inserted = JSON.stringify(path[0]) + ": " + JSON.stringify(nested, null, 2).replaceAll("\n", nl + indent);
      const position = token.index + 1;
      result = replace(text, position, position, nl + indent + inserted + (seen.size ? "," : nl + indent.slice(2)));
    }
  }
  walk(next(), keys);
  let target = expected;
  for (const key of keys.slice(0, -1)) {
    if (target[key] === undefined) target[key] = {};
    target = object(target[key]);
  }
  target[keys.at(-1)!] = value;
  if (!result || !isDeepStrictEqual(JSON5.parse(result), expected)) stop("unsupported");
  return result;
}

const clawPath = ".openclaw/openclaw.json";
function openclaw(ctx: AgentEdit) {
  let text = ctx.files[clawPath] ?? "";
  if (!text.trim()) text += "{}" + newline(text);
  const config = object(JSON5.parse(text));
  const providers = config.models === undefined ? undefined : object(config.models).providers;
  free(providers);
  if (config.auth !== undefined) {
    const auth = object(config.auth);
    free(auth.order);
    if (auth.profiles !== undefined && Object.values(object(auth.profiles)).some(p => object(p).provider === id)) stop("conflict");
  }
  const agents = config.agents === undefined ? {} : object(config.agents);
  const defaults = agents.defaults === undefined ? {} : object(agents.defaults);
  const ref = id + "/" + ctx.model;
  if (defaults.modelPolicy !== undefined) allowed(object(defaults.modelPolicy).allow, [ref]);
  text = patchJson5(text, ["models", "providers", id], {
    baseUrl: ctx.root + "/v1", api, apiKey: ctx.key, authHeader: true, models: [model(ctx)],
  });
  // Legacy installations treat a nonempty catalog as an allowlist. Never create
  // a restrictive catalog on a fresh install or change an explicit model policy.
  if (defaults.models !== undefined && Object.keys(object(defaults.models)).length && defaults.modelPolicy === undefined) {
    const catalog = object(defaults.models);
    if (!Object.hasOwn(catalog, ref)) text = patchJson5(text, ["agents", "defaults", "models", ref], {});
  }
  if (ctx.action === "takeover") {
    const path = ["agents", "defaults", "model"];
    if (typeof defaults.model !== "string") {
      const current = defaults.model === undefined ? undefined : object(defaults.model).primary;
      if (current !== undefined && typeof current !== "string") stop("conflict");
      path.push("primary");
    }
    text = patchJson5(text, path, ref);
  }
  return { [clawPath]: text };
}

const kimiPath = ".kimi-code/config.toml";
function kimi(ctx: AgentEdit) {
  if (!ctx.maxTokens || !Number.isSafeInteger(ctx.maxTokens) || ctx.maxTokens < 1) stop("unsupported");
  let text = ctx.files[kimiPath] ?? "";
  const read = (s: string) => parseToml(s, { integersAsBigInt: "asNeeded", unsafeKeyBehaviour: "throw" });
  const expected = read(text);
  const ref = id + "/" + ctx.model;
  const nl = newline(text);
  free(expected.providers);
  free(expected.models, ref);
  if (expected.models !== undefined && Object.values(object(expected.models)).some(m => object(m).provider === id)) stop("conflict");
  if (ctx.action === "takeover") {
    if (expected.default_model === undefined) text = "default_model = " + JSON.stringify(ref) + nl + text;
    else {
      if (typeof expected.default_model !== "string") stop("conflict");
      const key = /^([ \t]*(?:default_model|"default_model"|'default_model')[ \t]*=[ \t]*)("(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')(?=[ \t]*(?:#.*)?$)/m;
      text = text.replace(key, (_, prefix: string) => prefix + JSON.stringify(ref));
    }
    expected.default_model = ref;
  }
  const section = writeToml({
    providers: { [id]: { type: "openai", base_url: ctx.root + "/v1", api_key: ctx.key } },
    models: { [ref]: { provider: id, model: ctx.model, max_context_size: ctx.maxTokens } },
  });
  text += (text ? nl : "") + section.replaceAll("\n", nl);
  // No TOML reserialization. A match inside a multiline string or another table
  // must fail this comparison even if the result is syntactically valid.
  for (const [name, table] of Object.entries(read(section))) {
    expected[name] ??= Object.create(null);
    Object.assign(object(expected[name]), table);
  }
  if (!isDeepStrictEqual(read(text), expected)) stop("unsupported");
  return { [kimiPath]: text };
}

// Edit only the affected YAML range. In particular, serializing a whole document
// would normalize unrelated scalar values, comments or scripts in other plugins.
function yaml(text: string, profile = false) {
  const doc = parseDocument(text, { resolveKnownTags: false });
  if (doc.errors.length) stop("invalid");
  if (doc.warnings.some(w => !profile || w.code !== "TAG_RESOLVE_FAILED")) stop("unsupported");
  visit(doc, (_, node, path) => {
    if (isAlias(node) || (isNode(node) && "anchor" in node && node.anchor)) stop("unsupported");
    if (isNode(node) && node.tag) {
      // Other Cordis plugins can contain !!js scalars. Keep them opaque and
      // byte-identical. Never interpret a script as an editable value.
      const row = path[2], field = path[3];
      if (!profile || node.tag !== "tag:yaml.org,2002:js" || !isScalar(node) ||
          !isMap(row) || row.get("id") === "llm-pi-ai" || !isPair(field) || !isScalar(field.key) || field.key.value !== "config") stop("unsupported");
    }
    if (isMap(node) && node.items.some(p => !isScalar(p.key) || typeof p.key.value !== "string" || p.key.value === "<<")) stop("unsupported");
  });
  return doc;
}

function yamlSet(text: string, path: (string | number)[], value: unknown) {
  const profile = typeof path[0] === "number";
  const doc = yaml(text, profile);
  const nl = newline(text);
  const flow = (v: unknown) => stringify(v, { collectionStyle: "flow", lineWidth: 0, defaultStringType: "QUOTE_DOUBLE" }).trim();
  const block = (v: unknown) => stringify(v, { lineWidth: 0, defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" }).trimEnd();
  let node: unknown = doc.contents;
  let result: string | undefined;
  for (let i = 0; i < path.length; i++) {
    if (typeof path[i] === "number" ? !isSeq(node) : !isMap(node)) stop("conflict");
    const child = doc.getIn(path.slice(0, i + 1), true);
    if (child === undefined) {
      if ((!isSeq(node) && !isMap(node)) || !node.range) stop("invalid");
      const nested = path.slice(i + 1).reduceRight<unknown>((v, k) => ({[k]: v}), value);
      const entry = isSeq(node) ? [nested] : { [path[i]!]: nested };
      const start = node.range[0];
      if (node.flow && !node.items.length && text.trim() === (profile ? "[]" : "{}")) {
        result = replace(text, start, node.range[1], block(entry).replaceAll("\n", nl));
      } else if (node.flow) {
        result = replace(text, start + 1, start + 1, flow(entry).slice(1, -1) + (node.items.length ? "," : ""));
      } else {
        const indent = " ".repeat(start - text.lastIndexOf("\n", start) - 1);
        const row = block(entry).replaceAll("\n", nl + indent);
        result = replace(text, start, start, row + nl + indent);
      }
      break;
    }
    if (!isNode(child)) stop("invalid");
    if (i === path.length - 1) {
      if (!isScalar(child) || !child.range || (typeof child.value !== "string" && child.value !== null) ||
          !["PLAIN","QUOTE_DOUBLE","QUOTE_SINGLE"].includes(child.type ?? "")) stop("conflict");
      const prefix = child.range[0] === child.range[1] ? " " : "";
      result = replace(text, child.range[0], child.range[1], prefix + flow(value));
      break;
    }
    node = child;
  }
  if (!result) stop("invalid");
  doc.setIn(path, value);
  const expected = doc.toJS();
  if (path.length === 1 && Array.isArray(expected)) expected.unshift(expected.pop());
  if (!isDeepStrictEqual(yaml(result, profile).toJS(), expected)) stop("unsupported");
  return result;
}

function template(raw: string | undefined, empty = "{}") {
  const text = raw ?? "";
  if (yaml(text, empty === "[]").contents != null) return text;
  return text + (text && !text.endsWith("\n") ? newline(text) : "") + empty + newline(text);
}

const mcodePath = ".minimax/config.yaml";
function mcode(ctx: AgentEdit) {
  if (ctx.action !== "add") stop("unsupported");
  const text = template(ctx.files[mcodePath]);
  const config = object(yaml(text).toJS());
  if (config.custom_provider !== null) free(config.custom_provider);
  const limit = ctx.maxTokens && ctx.maxOutputTokens ? { context: ctx.maxTokens, output: ctx.maxOutputTokens } : undefined;
  const entry = {
    name: "Mirage", kind: "custom", enabled: true, api,
    options: { baseURL: ctx.root + "/v1", apiKey: ctx.key },
    models: { [ctx.model]: { name: ctx.model, ...(limit && { limit }) } },
  };
  const output = config.custom_provider === null
    ? yamlSet(text, ["custom_provider"], { [id]: entry })
    : yamlSet(text, ["custom_provider", id], entry);
  return { [mcodePath]: output };
}

const ompRoot = ".omp/agent/";
const ompModels = ompRoot + "models.yml";
const ompConfig = ompRoot + "config.yml";
const ompLegacy = ompRoot + "models.json";
function omp(ctx: AgentEdit) {
  function choose(path: string) {
    const alt = path.replace(".yml", ".yaml");
    if (ctx.files[alt] === undefined) return path;
    if (ctx.files[path] !== undefined) stop("conflict");
    return alt;
  }
  const models = choose(ompModels);
  const config = choose(ompConfig);
  // omp migrates models.json only when neither YAML file exists.
  if (ctx.files[models] === undefined && ctx.files[ompLegacy] !== undefined) stop("conflict");
  const text = template(ctx.files[models]);
  free(object(yaml(text).toJS()).providers);
  const settings = template(ctx.files[config]);
  const data = object(yaml(settings).toJS());
  const disabled = data.disabledProviders;
  if (disabled !== undefined && (!Array.isArray(disabled) || disabled.some(p => typeof p !== "string" || p.toLowerCase() === id))) stop("conflict");
  const ref = id + "/" + ctx.model;
  allowed(data.enabledModels, [ctx.model, ref]);
  const output = { [models]: yamlSet(text, ["providers", id], {
    api, baseUrl: ctx.root + "/v1", apiKey: ctx.key, authHeader: true, models: [model(ctx)],
  }) };
  if (ctx.action === "takeover") {
    const selected = data.modelRoles === undefined ? undefined : object(data.modelRoles).default;
    if (selected !== ref) output[config] = yamlSet(settings, ["modelRoles", "default"], ref);
  }
  return output;
}

const dshHome = ".dsh/cordis.patch.yml";
const dshEnv = ".dsh/.env";
const profiles = ["web", "desktop", "headless", "acp"].map(name => ".dsh/profiles/" + name + "/cordis.patch.yml");
const dshPatches = [dshHome, ...profiles];
function dsh(ctx: AgentEdit) {
  if (ctx.action !== "add") stop("unsupported");
  const env = ctx.files[dshEnv] ?? "";
  // Bind the reference to this grant, not to an existing environment variable.
  // A new variable is prepended so a trailing multiline value cannot capture it.
  const prefix = "MIRAGE_DSH_API_KEY";
  const ref = prefix + "_" + createHash("sha256").update(ctx.key).digest("hex").slice(0, 24).toUpperCase();
  if (!/^[a-zA-Z0-9_-]+$/.test(ctx.key)) stop("invalid");
  if (env.includes(prefix)) stop("conflict");
  const bom = env.startsWith("\uFEFF") ? "\uFEFF" : "";
  const output: Record<string, string> = { [dshEnv]: bom + ref + "=" + ctx.key + newline(env) + env.slice(bom.length) };
  const provider = { displayName: "Mirage", api, apiKeyEnv: ref, baseURL: ctx.root + "/v1", models: [model(ctx)] };
  const plugin = "llm-pi-ai";
  for (const [i, path] of dshPatches.entries()) {
    // Prepare web and desktop. Don't initialize optional headless or ACP profiles.
    if ((i === 0 || i > 2) && ctx.files[path] === undefined) continue;
    const text = template(ctx.files[path], "[]");
    const entries = yaml(text, true).toJS();
    if (!Array.isArray(entries)) stop("invalid");
    const matches = entries.map((row, n) => object(row).id === plugin ? n : -1).filter(n => n >= 0);
    if (matches.length > 1 || text.includes(prefix)) stop("conflict");
    const index = matches[0];
    const current = index === undefined ? undefined : object(entries[index]);
    if (current?.disabled || (path === dshHome && current?.config !== undefined)) stop("conflict");
    if (path === dshHome) continue;
    if (current?.config !== undefined) free(object(current.config).providers);
    output[path] = index === undefined
      ? yamlSet(text, [entries.length], { id: plugin, config: { providers: { [id]: provider } } })
      : yamlSet(text, [index, "config", "providers", id], provider);
  }
  return output;
}

export const toolAdapters: AgentAdapter[] = [
  {
    id: "openclaw", name: "OpenClaw", kind: "shared", command: "openclaw", restart: true,
    files: [clawPath], canAdd: true, edit: safe(openclaw),
    hint: {
      zh: "支持单文件 JSON5。接管只改默认主模型，保留备援和各助手的独立设置。请重启 Gateway。",
      en: "Single-file JSON5 only. Takeover sets the primary model and keeps fallbacks and agent overrides. Restart the Gateway.",
    },
  },
  {
    id: "mcode", name: "MiniMax Code", kind: "shared", command: "mcode", restart: true,
    files: [mcodePath], locks: [mcodePath + ".lock"], addOnly: true, edit: safe(mcode),
    hint: {
      zh: "退出终端和桌面端后再添加。仅写入默认配置的自定义供应商，重启后在 /model 中选择 Mirage。",
      en: "Quit the CLI and desktop first. Adds a custom provider in the default profile only. Restart and select Mirage in /model.",
    },
  },
  {
    id: "kimi", name: "Kimi Code", kind: "shared", command: "kimi", restart: true,
    files: [kimiPath], canAdd: true, edit: safe(kimi),
    hint: {
      zh: "适用于使用 ~/.kimi-code 的新版终端和桌面端。旧版 ~/.kimi 请先用 Kimi 官方工具迁移。",
      en: "For current CLI and desktop versions using ~/.kimi-code. Migrate legacy ~/.kimi with Kimi first.",
    },
  },
  {
    id: "dsh", name: "DeepSeek Harness", kind: "shared", command: "dsh", restart: true,
    files: [...dshPatches, dshEnv], locks: dshPatches.map(path => path + ".lock"), addOnly: true, edit: safe(dsh),
    hint: {
      zh: "退出 DSH 后添加。密钥写入用户 .env，备份可能含原有密钥。重启后在设置的模型页选择 Mirage，保留登录与默认模型。",
      en: "Quit DSH first. The key goes in the home .env and backups may include existing keys. Restart and choose Mirage in Settings → Models. Login and defaults stay intact.",
    },
  },
  {
    id: "omp", name: "Oh My Pi", kind: "cli", command: "omp", restart: true,
    files: [ompModels, ompRoot + "models.yaml", ompConfig, ompRoot + "config.yaml", ompLegacy],
    canAdd: true, edit: safe(omp),
    hint: {
      zh: "仅支持默认目录的 YAML 配置。旧版 models.json 请先启动 omp 迁移。接管只改变默认角色，其他角色保持原样。",
      en: "Default-directory YAML only. Start omp to migrate legacy models.json first. Takeover changes only the default role.",
    },
  },
];
