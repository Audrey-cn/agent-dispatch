import type { ClaudeModelTiers } from "./agent-api.js";
import { providerTemplate } from "./legacy.js";
import { isDeepStrictEqual } from "node:util";
import {
  applyEdits, findNodeAtLocation, getNodeValue, parseTree,
  type Edit, type Node, type ParseError,
} from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { agentModelLabel, agentModels, type AgentAdapter, type AgentEdit, type AgentLaunch, type AgentLaunchContext } from "./agent-adapter.js";

const claudeSettings = ".claude/settings.json";
const codexConfig = ".codex/config.toml";
const geminiSettings = ".gemini/settings.json";
const geminiEnv = ".gemini/.env";

type Dict = Record<string, unknown>;
function object(value: unknown): Dict {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid");
  return value as Dict;
}
function blocked(condition: unknown) {
  if (condition) throw Error("conflict");
}
function active(value: unknown) {
  return value !== undefined && !/^(?:0|false|off|no)?$/i.test(String(value).trim());
}
function placeholder(value: unknown) {
  return typeof value === "string" && value.trim() === "PROXY_MANAGED";
}
function eol(text: string) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}
function validateContext(ctx: Omit<AgentEdit, "files" | "action">) {
  const local = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/.exec(ctx.root);
  if (!local || Number(local[1]) > 65535 || !/^[A-Za-z0-9_-]{1,256}$/.test(ctx.key) ||
      placeholder(ctx.key)) throw Error("invalid");
  for (const model of [ctx.model, ...Object.values(ctx.tierModels ?? {})]) {
    if (typeof model !== "string" || !/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_@.+:/-]{0,255}$/u.test(model) ||
        model.split("/").some(s => !s || s === "." || s === "..")) throw Error("invalid");
  }
  for (const limit of [ctx.maxTokens, ctx.maxOutputTokens]) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw Error("invalid");
  }
  if (ctx.catalog) agentModels({ ...ctx, files: {}, action: "takeover" });
}
function adapter(edit: (ctx: AgentEdit) => Record<string, string>): NonNullable<AgentAdapter["edit"]> {
  return ctx => {
    validateContext(ctx);
    try {
      const files = edit(ctx);
      return Object.fromEntries(Object.entries(files).filter(([path, text]) => ctx.files[path] !== text));
    } catch (error) {
      // Parser diagnostics may quote a line containing an existing credential.
      if (error instanceof Error && ["conflict", "unsupported"].includes(error.message)) throw error;
      throw Error("invalid");
    }
  };
}
function bindClaudeTiers(env: Dict, model: string, tierModels?: ClaudeModelTiers) {
  for (const family of ["OPUS", "SONNET", "HAIKU", "FABLE"]) {
    env[`ANTHROPIC_DEFAULT_${family}_MODEL`] = tierModels?.[family.toLowerCase() as keyof ClaudeModelTiers] || model;
  }
}
function claudeLaunch(ctx: AgentLaunchContext): AgentLaunch {
  validateContext(ctx);
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: ctx.root, ANTHROPIC_AUTH_TOKEN: ctx.key, ANTHROPIC_MODEL: ctx.model,
  };
  if (ctx.catalog) env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = "1";
  if (ctx.maxTokens !== undefined) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(ctx.maxTokens);
  if (ctx.maxOutputTokens !== undefined) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(ctx.maxOutputTokens);
  bindClaudeTiers(env, ctx.model, ctx.tierModels);
  return { args: [], env };
}
function geminiLaunch(ctx: AgentLaunchContext): AgentLaunch {
  validateContext(ctx);
  return { args: [], env: {
    GOOGLE_GEMINI_BASE_URL: ctx.root, GEMINI_API_KEY: ctx.key, GEMINI_MODEL: ctx.model,
  } };
}

// Work with syntax offsets rather than serializing the user's whole document.
// Reject duplicate keys (including escaped spellings) before selecting any path.
function checkKeys(node: Node) {
  if (node.type === "object") {
    const names = new Set<string>();
    for (const prop of node.children ?? []) {
      const key = prop.children![0]!.value as string;
      blocked(names.has(key));
      names.add(key);
    }
  }
  node.children?.forEach(checkKeys);
}

function settings(raw: string = "", changes: (doc: Dict) => Dict): string {
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = raw.slice(bom.length);
  const nl = eol(text);
  const unit = /\n([ \t]+)"/.exec(text)?.[1] ?? "  ";
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true, allowEmptyContent: true });
  if (errors.length || (root && root.type !== "object")) throw Error("invalid");
  if (!root) {
    const prefix = text && !text.endsWith("\n") ? text + nl : text;
    return bom + prefix + JSON.stringify(changes({}), null, unit).replaceAll("\n", nl) + nl;
  }
  checkKeys(root);
  const edits: Edit[] = [];
  function patch(node: Node, updates: Dict) {
    if (node.type !== "object") throw Error("invalid");
    const added: Dict = {};
    for (const [name, value] of Object.entries(updates)) {
      const old = findNodeAtLocation(node, [name]);
      if (!old) added[name] = value;
      else if (Array.isArray(value)) {
        // Append only new picker rows. Existing JSONC comments, ordering and
        // unrelated (including managed) settings keep their original bytes.
        if (old.type !== "array") throw Error("conflict");
        const last = old.children?.at(-1);
        if (value.length) edits.push({
          offset: last ? last.offset + last.length : old.offset + 1, length: 0,
          content: (last ? "," : "") + value.map(row=>JSON.stringify(row)).join(","),
        });
      }
      else if (typeof value === "object") patch(old, object(value));
      else if (old.type !== "string") throw Error("invalid");
      else if (old.value !== value) edits.push({ offset: old.offset, length: old.length, content: JSON.stringify(value) });
    }
    if (!Object.keys(added).length) return;
    // Insert immediately inside the opening brace. Existing comments stay
    // with their own properties, including inline and trailing-comma comments.
    const offset = node.offset + 1;
    const indent = /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", node.offset) + 1))![0];
    const lines = JSON.stringify(added, null, unit).slice(1, -2).replaceAll("\n", nl + indent);
    const tail = /^[ \t]*\r?\n/.test(text.slice(offset)) ? "" : nl + indent + (node.children?.length ? unit : "");
    edits.push({ offset, length: 0, content: lines + (node.children?.length ? "," : "") + tail });
  }
  patch(root, changes(object(getNodeValue(root))));
  return bom + applyEdits(text, edits);
}

function claude({ files, action, model, key, root, maxTokens, maxOutputTokens, catalog, historical, tierModels }: AgentEdit) {
  if (action !== "takeover") throw Error("unsupported");
  const result = settings(files[claudeSettings], doc => {
    const env = doc.env === undefined ? {} : object(doc.env);
    blocked(Object.values(env).some(placeholder));
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
      if (Object.hasOwn(env, name) && typeof env[name] !== "string") throw Error("invalid");
    }
    blocked(Object.keys(env).some(k => /^(ANTHROPIC_|CLAUDE_CODE_)/i.test(k) && k !== k.toUpperCase()));
    blocked(["apiKey", "apiKeyHelper", "apiBaseUrl", "modelOverrides", "awsAuthRefresh",
      "awsCredentialExport", "gcpAuthRefresh"].some(k => !!doc[k]));
    blocked(Object.entries(env).some(([name, value]) => active(value) &&
      /^(?:CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY|MANTLE|GATEWAY|ANTHROPIC_AWS|ANTHROPIC_GOOGLE_CLOUD)|CLAUDE_CODE_OAUTH_(?:TOKEN|REFRESH_TOKEN)|ANTHROPIC_CUSTOM_HEADERS)$/.test(name)));
    blocked(env.ANTHROPIC_API_KEY && env.ANTHROPIC_AUTH_TOKEN);
    // Respect the existing header scheme. Never leave an old x-api-key next
    // to a new Bearer token (the gateway prioritizes x-api-key).
    const credential = env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN";
    const next: Dict = { ANTHROPIC_BASE_URL: root, [credential]: key, ANTHROPIC_MODEL: model };
    if (catalog) next.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = "1";
    // Gateway aliases otherwise inherit a guessed window. Leave compaction
    // controls alone, even for IDs that the CLI maps to a built-in model.
    if (maxTokens !== undefined) next.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(maxTokens);
    if (maxOutputTokens !== undefined) next.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxOutputTokens);
    bindClaudeTiers(next, model, tierModels);
    for (const name of ["ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL", "ANTHROPIC_DEFAULT_MODEL"]) {
      if (Object.hasOwn(env, name)) next[name] = model;
    }
    if (!catalog) return { env: next, model };
    // Gateway discovery filters IDs by name in Claude Code. Also register the
    // real public IDs in the supported picker, without inventing model aliases.
    const picker = doc.modelPicker === undefined ? {} : object(doc.modelPicker);
    const rows = picker.options ?? [];
    if (!Array.isArray(rows) || picker.options === null) throw Error("conflict");
    const existing = new Set(rows.map(row => object(row).model));
    const options = catalog.filter(entry=>!existing.has(entry.model))
      .map(entry=>({model:entry.model, label:agentModelLabel(entry), description:providerTemplate(historical).name}));
    // On a clean picker the built-in family aliases would all repeat the
    // default. Keep any existing user lineup and its replacement policy intact.
    const modelPicker = {options, ...(doc.modelPicker === undefined && {replaceBuiltInOptions:true})};
    return { env: next, model, ...(options.length && {modelPicker}) };
  });
  return { [claudeSettings]: result };
}

function toml(text: string) {
  return parseToml(text, { integersAsBigInt: "asNeeded", unsafeKeyBehaviour: "throw" });
}

// Only touch scalar assignments already confirmed to be top-level by TOML.
// Reparse the result and compare the entire document, so a nested key or a
// lookalike line inside a multiline literal can never be silently rewritten.
function codex({ files, action, model, root, key, maxTokens, catalog, historical }: AgentEdit) {
  const provider = providerTemplate(historical);
  const raw = files[codexConfig] ?? "";
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  let text = raw.slice(bom.length);
  const nl = eol(text);
  const expected = toml(text);
  const providers = expected.model_providers ??= Object.create(null);
  const tables = object(providers);
  const current = expected.model_provider ?? "openai";
  if (typeof current !== "string") throw Error("invalid");
  const activeProvider = Object.hasOwn(tables, current) ? object(tables[current]) : {};
  blocked(Object.hasOwn(tables, provider.id) || current === provider.id || current === "cc-switch-official");
  blocked(placeholder(expected.experimental_bearer_token) ||
    Object.values(tables).some(provider => placeholder(object(provider).experimental_bearer_token)));
  const officialUrl = current === "openai" ? expected.openai_base_url :
    activeProvider.requires_openai_auth === true ? activeProvider.base_url : undefined;
  blocked(typeof officialUrl === "string" && /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(officialUrl));

  if (action === "takeover") {
    // A selected profile can override the root provider. Never rewrite a
    // separate login/profile or claim takeover when it would still win.
    blocked(expected.profile);
    const updates: Record<string, string | number> = { model_provider: provider.id, model };
    // A global override would pin every model to the initial model's window.
    if (!catalog && maxTokens !== undefined) updates.model_context_window = maxTokens;
    if (Object.hasOwn(expected, "review_model")) updates.review_model = model;
    const prepend: string[] = [];
    for (const [name, value] of Object.entries(updates)) {
      const previous = expected[name];
      expected[name] = value;
      if (previous === undefined) prepend.push(name + " = " + JSON.stringify(value));
      else if (typeof previous !== typeof value) throw Error("invalid");
      else if (previous !== value) {
        const literal = typeof value === "number"
          ? String.raw`[-+\w]+`
          : String.raw`"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'`;
        const pattern = new RegExp(
          String.raw`^([ \t]*(?:${name}|"${name}"|'${name}')[ \t]*=[ \t]*)(?:${literal})(?=[ \t]*(?:#|$))`, "m",
        );
        if (!pattern.test(text)) throw Error("conflict");
        text = text.replace(pattern, (_, prefix: string) => prefix + JSON.stringify(value));
      }
    }
    if (prepend.length) text = prepend.join(nl) + nl + text;
  }
  // The provider has its own credential and never asks for the user's OpenAI
  // login. No auth.json, keychain, login flags or other provider are changed.
  const entry = {
    name: provider.name, base_url: root + "/v1", wire_api: "responses",
    requires_openai_auth: false, experimental_bearer_token: key,
    ...(catalog && { model_catalog_url: root + "/v1/codex/models?default=" + encodeURIComponent(model) }),
  };
  tables[provider.id] = Object.assign(Object.create(null), entry);
  if (text && !text.endsWith("\n")) text += nl;
  if (text && !text.endsWith(nl + nl)) text += nl;
  text += ["[model_providers." + provider.id + "]", ...Object.entries(entry).map(([k, v]) => k + " = " + JSON.stringify(v)), ""].join(nl);
  try {
    blocked(!isDeepStrictEqual(toml(text), expected));
  } catch { throw Error("conflict"); }
  return { [codexConfig]: bom + text };
}

// dotenv accepts export prefixes and quoted multiline values. Process each
// logical assignment once and never treat lines within a string as settings.
function dotenv(text: string, values: Record<string, string>): string {
  const edits: Edit[] = [];
  const seen = new Set<string>();
  const nl = eol(text);
  let offset = text.startsWith("\uFEFF") ? 1 : 0;
  while (offset < text.length) {
    const end = text.indexOf("\n", offset);
    const row = text.slice(offset, end < 0 ? text.length : end).replace(/\r$/, "");
    const start = offset;
    offset = end < 0 ? text.length : end + 1;
    if (/^[ \t]*(?:#|$)/.test(row)) continue;
    const match = /^([ \t]*(?:export[ \t]+)?([\w.-]+)(?:[ \t]*=[ \t]*|:[ \t]+))/.exec(row);
    if (!match) throw Error("conflict");
    const name = match[2]!;
    let at = start + match[1]!.length;
    const quote = text[at];
    let value: string;
    if (quote === "'" || quote === '"' || quote === "\x60") {
      at++;
      let close = at;
      while (close < text.length && text[close] !== quote) {
        close += text[close] === "\\" && quote !== "'" ? 2 : 1;
      }
      if (close >= text.length) throw Error("conflict");
      value = text.slice(at, close);
      const tail = text.indexOf("\n", close);
      offset = tail < 0 ? text.length : tail + 1;
      blocked(!/^[ \t]*(?:#.*)?\r?\n?$/.test(text.slice(close + 1, offset)));
    } else {
      value = row.slice(match[1]!.length).split("#", 1)[0]!.trimEnd();
    }
    blocked(name !== name.toUpperCase() && Object.hasOwn(values, name.toUpperCase()));
    if (Object.hasOwn(values, name)) {
      blocked(seen.has(name) || placeholder(value));
      seen.add(name);
      if (value !== values[name]) edits.push({ offset: at, length: value.length, content: values[name]! });
    } else {
      blocked(["GOOGLE_API_KEY", "GEMINI_CLI_CUSTOM_HEADERS", "GEMINI_CLI_USE_COMPUTE_ADC",
        "GOOGLE_GENAI_USE_VERTEXAI"].includes(name) && active(value));
      blocked(name === "GEMINI_DEFAULT_AUTH_TYPE" && value && value !== "gemini-api-key");
      blocked(name === "GOOGLE_GENAI_API_VERSION" && value && !["v1", "v1beta"].includes(value));
    }
  }
  const missing = Object.entries(values).filter(([k]) => !seen.has(k)).map(([k,v]) => k + "=" + v);
  const next = applyEdits(text, edits);
  if (!missing.length) return next;
  return next + (next && !next.endsWith("\n") ? nl : "") + missing.join(nl) + (!text || text.endsWith("\n") ? nl : "");
}

function gemini({ files, action, model, root, key }: AgentEdit) {
  if (action !== "takeover") throw Error("unsupported");
  const config = settings(files[geminiSettings], doc => {
    const security = doc.security === undefined ? {} : object(doc.security);
    const auth = security.auth === undefined ? {} : object(security.auth);
    blocked(auth.useExternal || (auth.enforcedType && auth.enforcedType !== "gemini-api-key"));
    return { security: { auth: { selectedType: "gemini-api-key" } }, model: { name: model } };
  });
  const env = dotenv(files[geminiEnv] ?? "", {
    GOOGLE_GEMINI_BASE_URL: root, GEMINI_API_KEY: key, GEMINI_MODEL: model,
  });
  return { [geminiSettings]: config, [geminiEnv]: env };
}

export const standardAdapters: AgentAdapter[] = [
  {
    id: "claude", name: "Claude Code", kind: "cli", command: "claude", restart: true,
    files: [claudeSettings], markers: [".claude.json"], edit: adapter(claude), launch: claudeLaunch,
    hint: {
      zh: "重启后用 /model 选择槽位。自定义 ID 会写入模型列表，仍受版本、组织策略和项目设置限制。",
      en: "Restart and use /model to choose a slot. Custom IDs are added to the picker, subject to client version, policies and project settings.",
    },
  },
  {
    id: "codex", name: "Codex CLI / Desktop", kind: "shared", command: "codex", restart: true,
    files: [codexConfig], markers: [".codex"], canAdd: true, edit: adapter(codex),
    hint: {
      zh: "CLI 和桌面端共用配置。仅添加会注册 dispatch 提供商，保留当前选择。接管后重启并新建会话，原登录保持不变。",
      en: "CLI and Desktop share this file. Add registers the dispatch provider without switching. Restart and start a new session after takeover. Login is unchanged.",
    },
  },
  {
    id: "gemini", name: "Gemini CLI", kind: "cli", command: "gemini", restart: true,
    files: [geminiEnv, geminiSettings], edit: adapter(gemini), launch: geminiLaunch,
    hint: {
      zh: "重启 Gemini CLI。项目 .env 和终端变量可能覆盖用户目录设置。",
      en: "Restart Gemini CLI. Project .env files and shell variables can override user settings.",
    },
  },
];
