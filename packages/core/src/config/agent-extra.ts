import { providerTemplate } from "./legacy.js";
import { desktopCatalog } from "./desktop-catalog.js";
// Pure configuration patches. No path expansion, processes, network or credentials from the host.
import { isDeepStrictEqual } from "node:util";
import { applyEdits, getNodeValue, modify, parseTree, type Node } from "jsonc-parser";
import { parse as parseToml, stringify as writeToml } from "smol-toml";
import { isAlias, isMap, isNode, isScalar, parseDocument, visit } from "yaml";
import { agentModelLabel, agentModels, type AgentAdapter, type AgentEdit } from "./agent-adapter.js";
import { createHash } from "node:crypto";

type Fields = Record<string, unknown>;
const id = "dispatch";
function reject(reason: "invalid" | "conflict" | "unsupported"): never { throw Error(reason); }
function fields(value: unknown): Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value)) reject("invalid");
  return value as Fields;
}
function reserved(name: unknown, target = id) {
  return typeof name === "string" && name.trim().toLowerCase() === target;
}
function checkRegistry(registry: unknown, target = id) {
  if (registry !== undefined && Object.keys(fields(registry)).some(key => reserved(key, target))) reject("conflict");
}
function checkAllowed(patterns: unknown, choices: string[]) {
  if (patterns === undefined) return;
  if (!Array.isArray(patterns) || patterns.some(p => typeof p !== "string")) reject("invalid");
  if (!patterns.length) return;
  const allowed = patterns.some(pattern => choices.some(choice =>
    pattern === choice || (pattern.endsWith("*") && choice.startsWith(pattern.slice(0, -1))) ||
    (pattern.startsWith("*") && choice.endsWith(pattern.slice(1)))));
  if (!allowed) reject("conflict");
}
function checkModelKey(model: string) {
  // OpenCode expands {file:...} and {env:...}, Hermes expands environment references.
  if (!model || model.trim() !== model || /[$\x00-\x1f\x7f{}]/.test(model) ||
      ["__proto__", "constructor", "prototype", "<<"].includes(model)) reject("unsupported");
}
function eol(text: string) { return text.includes("\r\n") ? "\r\n" : "\n"; }

// Reject ambiguous documents before editing. jsonc-parser otherwise edits the first duplicate
// while many clients use the last. Keep original comments, unrelated numbers, BOM and newlines.
function checkKeys(node: Node) {
  if (node.type === "object") {
    const seen = new Set<string>();
    for (const property of node.children ?? []) {
      const key = property.children![0]!.value as string;
      if (seen.has(key)) reject("conflict");
      seen.add(key);
    }
  }
  node.children?.forEach(checkKeys);
}
function jsonFile(ctx: AgentEdit, path: string, strict = false) {
  const original = ctx.files[path] ?? "";
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  let text = original.slice(bom.length);
  const errors: import("jsonc-parser").ParseError[] = [];
  const tree = parseTree(text, errors, { allowEmptyContent: true, allowTrailingComma: !strict, disallowComments: strict });
  if (errors.length || (tree && tree.type !== "object")) reject("invalid");
  if (tree) checkKeys(tree);
  else text += (text ? eol(text) : "") + "{}" + eol(text);
  const data = tree ? fields(getNodeValue(tree)) : {};
  const formattingOptions = { insertSpaces: !/^\t+"/m.test(text), tabSize: 2, eol: eol(text) };
  return {
    data,
    set(keys: (string | number)[], value: unknown) {
      if (keys.length === 1 && data[String(keys[0])] === value) return;
      text = applyEdits(text, modify(text, keys, value, { formattingOptions }));
    },
    changes() { return bom + text === original ? {} : { [path]: bom + text }; },
  };
}

const openJson = ".config/opencode/opencode.json";
const openJsonc = openJson + "c";
function editOpenCode(ctx: AgentEdit) {
  const { id, name } = providerTemplate(ctx.historical);
  const catalog = agentModels(ctx);
  for (const {model} of catalog) checkModelKey(model);
  if (ctx.files[openJson] !== undefined && ctx.files[openJsonc] !== undefined) reject("conflict");
  const config = jsonFile(ctx, ctx.files[openJsonc] !== undefined ? openJsonc : openJson);
  const { provider, providers, enabled_providers, disabled_providers } = config.data;
  checkRegistry(provider, id);
  checkRegistry(providers, id);
  if (enabled_providers !== undefined && (!Array.isArray(enabled_providers) || !enabled_providers.includes(id))) reject("conflict");
  if (disabled_providers !== undefined && (!Array.isArray(disabled_providers) || disabled_providers.some(key => reserved(key, id)))) reject("conflict");
  // A new registry can activate a dangling selection even when no default is written.
  const references = new Set(catalog.map(({model}) => id + "/" + model));
  for (const field of ctx.action === "add" ? ["model", "small_model"] : ["small_model"]) {
    const current = config.data[field];
    if (typeof current === "string" && references.has(current.trim())) reject("conflict");
  }
  const legacy = provider !== undefined && providers === undefined;
  const settings = { baseURL: ctx.root + "/v1", apiKey: ctx.key };
  const models = Object.fromEntries(catalog.map(entry => {
    const {model, maxTokens, maxOutputTokens} = entry;
    const limit = maxTokens && maxOutputTokens ? { context: maxTokens, output: maxOutputTokens } : undefined;
    return [model, { name: agentModelLabel(entry), ...(limit && { limit }), ...(!legacy && { modelID: model }) }];
  }));
  // The singular provider map uses the AI SDK package. The plural map is OpenCode's native schema.
  const entry = legacy
    ? { name, npm: "@ai-sdk/openai-compatible", options: settings, models }
    : { name, package: "@opencode/ai/providers/openai-compatible", settings, models };
  config.set([legacy ? "provider" : "providers", id], entry);
  if (ctx.action === "takeover") {
    if (config.data.model !== undefined && typeof config.data.model !== "string") reject("conflict");
    config.set(["model"], id + "/" + ctx.model);
  }
  return config.changes();
}

const piModels = ".pi/agent/models.json";
const piSettings = ".pi/agent/settings.json";
function editPi(ctx: AgentEdit) {
  const { id, name } = providerTemplate(ctx.historical);
  const catalog = agentModels(ctx);
  const models = jsonFile(ctx, piModels);
  checkRegistry(models.data.providers, id);
  models.set(["providers", id], {
    name, api: "openai-completions", baseUrl: ctx.root + "/v1", apiKey: ctx.key, authHeader: true,
    models: catalog.map(entry => ({
      id: entry.model, name: agentModelLabel(entry), contextWindow: entry.maxTokens, maxTokens: entry.maxOutputTokens,
    })),
  });
  if (ctx.action === "add" && !ctx.catalog) return models.changes(); // Replay legacy add-only snapshots.
  const settings = jsonFile(ctx, piSettings);
  for (const {model} of catalog) checkAllowed(settings.data.enabledModels, [model, id + "/" + model]);
  if (ctx.action === "add") {
    if (reserved(settings.data.defaultProvider, id)) reject("conflict");
    return models.changes();
  }
  for (const key of ["defaultProvider", "defaultModel"]) {
    if (settings.data[key] !== undefined && typeof settings.data[key] !== "string") reject("conflict");
  }
  settings.set(["defaultProvider"], id);
  settings.set(["defaultModel"], ctx.model);
  return { ...models.changes(), ...settings.changes() };
}

const hermesPath = (process.platform === "win32" ? "AppData/Local/hermes" : ".hermes") + "/config.yaml";
function editHermes(ctx: AgentEdit) {
  const catalog = agentModels(ctx);
  for (const {model} of catalog) checkModelKey(model);
  const raw = ctx.files[hermesPath] ?? "";
  const doc = parseDocument(raw, { intAsBigInt: true, uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) reject("invalid");
  if (doc.contents && !isMap(doc.contents)) reject("invalid");
  // References can implicitly change settings outside model/provider. Do not expand or rewrite them.
  visit(doc, (_, node) => {
    if (isAlias(node) || (isNode(node) && node.anchor) ||
        (isScalar(node) && node.value === "<<")) reject("unsupported");
  });
  const config = fields(doc.toJS({ maxAliasCount: 0 }) ?? {});
  checkRegistry(config.providers);
  if (ctx.action === "add" && config.model && typeof config.model === "object") {
    const current = fields(config.model).provider;
    if (typeof current === "string" && current.trim().toLowerCase() === "custom:" + id) reject("conflict");
  }
  const legacy = config.custom_providers;
  if (legacy !== undefined && !Array.isArray(legacy)) reject("invalid");
  const entries = [...Object.values(fields(config.providers ?? {})), ...(legacy ?? [])];
  if (entries.some(p => reserved(fields(p).name))) reject("conflict");
  const models = Object.fromEntries(catalog.map(({model}) => [model, {}]));
  const address = ctx.root + "/v1";
  // Hermes migrated custom_providers to providers in config v12. Keep older documents
  // readable without running the client's migration or touching its version marker.
  const version = Number(config._config_version);
  if (version < 12 || (!config.providers && (legacy || !Number.isFinite(version)))) {
    const entry = doc.createNode({
      name: id, base_url: address, api_key: ctx.key, api_mode: "chat_completions", model: ctx.model, models,
    });
    if (legacy) doc.addIn(["custom_providers"], entry);
    else doc.set("custom_providers", doc.createNode([entry]));
  } else {
    doc.setIn(["providers", id], doc.createNode({
      api: address, api_key: ctx.key, transport: "chat_completions", default_model: ctx.model, models,
    }));
  }
  if (ctx.action === "takeover") {
    const current = config.model;
    if (current === undefined || typeof current === "string") {
      const node = doc.createNode({provider: "custom:" + id, default: ctx.model});
      const previous = doc.get("model", true);
      if (isNode(previous)) node.commentBefore = previous.comment;
      doc.set("model", node);
    } else {
      const old = fields(current);
      if (old.openai_runtime === "codex_app_server" ||
          ["api_key","key_cmd","extra_headers"].some(k => Object.hasOwn(old, k))) reject("conflict");
      // References select the previous endpoint's credentials. Do not resolve,
      // forward or edit the variables. The journal restores the references.
      for (const field of ["key_env","api_key_env"]) {
        if (!Object.hasOwn(old, field)) continue;
        const name = old[field];
        if (typeof name !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) reject("conflict");
        doc.deleteIn(["model", field]);
      }
      if (old.base_url !== undefined) doc.setIn(["model", "base_url"], address);
      if (old.api_mode !== undefined) doc.setIn(["model", "api_mode"], "chat_completions");
      doc.setIn(["model", "provider"], "custom:" + id);
      doc.setIn(["model", "default"], ctx.model);
    }
  }
  // Hermes also reads YAML through Python, whose plain scalars include yes/no and on/off.
  const selected = ctx.action === "takeover" ? doc.getIn(["model", "default"], true) : undefined;
  visit(doc, (_, node) => {
    if (isScalar(node) && (!node.range || node === selected) &&
        typeof node.value === "string" && Object.hasOwn(models, node.value)) node.type = "QUOTE_DOUBLE";
  });
  const result = doc.toString({ lineWidth: 0 }).replaceAll("\n", eol(raw));
  return { [hermesPath]: result };
}

const grokPath = ".grok/config.toml";
function toml(text: string) {
  try { return parseToml(text, { integersAsBigInt: "asNeeded" }); }
  catch { return reject("invalid"); }
}
function editGrok(ctx: AgentEdit) {
  const original = ctx.files[grokPath] ?? "";
  const config = toml(original);
  checkRegistry(config.model);
  const nl = eol(original);
  const catalog = agentModels(ctx);
  const models = config.models === undefined ? {} : fields(config.models);
  const used = new Set(Object.keys(fields(config.model ?? {})).map(k => k.trim().toLowerCase()));
  const profiles = Object.fromEntries(catalog.map(entry => {
    const {model, maxTokens, maxOutputTokens} = entry;
    // TOML profile names stay independent of slashes, dots and slot reordering.
    const alias = model === ctx.model ? id : id + "-" + createHash("sha256").update(model).digest("hex").slice(0, 16);
    if (used.has(alias) || (ctx.action === "add" && models.default === alias)) reject("conflict");
    used.add(alias);
    checkAllowed(models.allowed_models, [alias, model]);
    return [alias, {
      name: entry.displayName || catalog.length > 1 ? "Dispatch · " + agentModelLabel(entry) : "Dispatch", model,
      api_backend: "chat_completions", base_url: ctx.root + "/v1", api_key: ctx.key,
      ...(maxTokens && { context_window: maxTokens }),
      ...(maxOutputTokens && { max_completion_tokens: maxOutputTokens }),
    }];
  }));
  let text = original;
  if (ctx.action === "takeover") {
    const use = 'default = "dispatch"';
    if (config.models === undefined) text += (text ? nl : "") + "[models]" + nl + use + nl;
    else {
      const header = /^[ \t]*\[[ \t]*(?:models|"models"|'models')[ \t]*\][ \t]*(?:#.*)?$/m;
      if (models.default === undefined) text = text.replace(header, line => line + nl + use);
      else {
        if (typeof models.default !== "string") reject("conflict");
        const section = header.exec(text);
        const start = section ? section.index + section[0].length : 0;
        const tail = text.slice(start);
        const key = section ? /^([ \t]*(?:default|"default"|'default')[ \t]*=[ \t]*)("(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')/m
          : /^([ \t]*models\.default[ \t]*=[ \t]*)("(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')/m;
        text = text.slice(0, start) + tail.replace(key, '$1"dispatch"');
      }
    }
    config.models ??= Object.create(null);
    fields(config.models).default = id;
  }
  const section = writeToml({ model: profiles });
  text += (text ? nl : "") + section.replaceAll("\n", nl);
  config.model ??= Object.create(null);
  Object.assign(fields(config.model), fields(toml(section).model));
  // TOML permits multiline strings, dotted keys and inline tables. Never trust a text match
  // unless the parser proves that only the desired fields changed.
  if (!isDeepStrictEqual(toml(text), config)) reject("unsupported");
  return { [grokPath]: text };
}

const support = process.platform === "darwin" ? "Library/Application Support" :
  process.platform === "win32" ? "AppData/Local" : ".config";
const normal = support + "/Claude/claude_desktop_config.json";
const thirdParty = support + "/Claude-3p/claude_desktop_config.json";
const library = support + "/Claude-3p/configLibrary/";
const profileId = "b7b3cfc5-08e3-4eb2-9a0e-f019eb7b71b9";
const profile = library + profileId + ".json";
const metadata = library + "_meta.json";
function editDesktop(ctx: AgentEdit) {
  const brand = providerTemplate(ctx.historical);
  const inferenceModels = desktopCatalog(agentModels(ctx), ctx.model, ctx.historical);
  const deployment = [normal, thirdParty].map(path => jsonFile(ctx, path, true));
  for (const {data} of deployment) {
    if (data.deploymentMode !== undefined && !["1p","3p"].includes(String(data.deploymentMode))) reject("conflict");
    if (data.managedConfig !== undefined || data.managedSettings !== undefined || data.disableDeploymentModeChooser ||
        Object.keys(data).some(key => key.startsWith("inference")) ||
        (data.enterpriseConfig !== undefined && Object.keys(fields(data.enterpriseConfig)).length)) reject("conflict");
  }
  const meta = jsonFile(ctx, metadata, true);
  const entries = meta.data.entries === undefined ? [] : meta.data.entries;
  if (!Array.isArray(entries) || (meta.data.appliedId != null && typeof meta.data.appliedId !== "string")) reject("invalid");
  if (ctx.files[profile] !== undefined || meta.data.appliedId === profileId ||
      entries.some(item => fields(item).id === profileId || reserved(fields(item).name, brand.id))) reject("conflict");
  const entry = { id: profileId, name: brand.name };
  if (meta.data.entries === undefined) meta.set(["entries"], [entry]);
  else meta.set(["entries", -1], entry);
  const gateway = {
    inferenceProvider: "gateway", inferenceGatewayBaseUrl: ctx.root, inferenceGatewayAuthScheme: "bearer",
    inferenceGatewayApiKey: ctx.key, inferenceModels,
  };
  const output: Record<string,string> = { [profile]: JSON.stringify(gateway, null, 2) + "\n" };
  if (ctx.action === "takeover") {
    meta.set(["appliedId"], profileId);
    for (const file of deployment) if (file.data.deploymentMode !== "3p") file.set(["deploymentMode"], "3p");
  }
  Object.assign(output, meta.changes());
  if (ctx.action === "takeover") for (const file of deployment) Object.assign(output, file.changes());
  return output;
}

export const extraAdapters: AgentAdapter[] = [
  {
    id: "opencode", name: "OpenCode", kind: "cli", command: "opencode",
    files: [openJson, openJsonc], markers: [".config/opencode", ".local/share/opencode"], canAdd: true, edit: editOpenCode,
    hint: {
      zh: "支持全局 JSON 与 JSONC 配置。项目配置和启动参数可能覆盖默认模型。",
      en: "Supports global JSON and JSONC settings. Project settings and command-line flags may override the default model.",
    },
  },
  {
    id: "pi", name: "Pi / Pi Desktop", kind: "shared", command: "pi", restart: true,
    files: [piModels, piSettings], markers: [".pi/agent"], canAdd: true, edit: editPi,
    hint: {
      zh: "共用默认 Pi 目录。重新打开桌面端或新建会话后使用新默认模型。",
      en: "Uses the shared default Pi directory. Reopen the desktop app or start a new session to use the new default.",
    },
  },
  {
    id: "hermes", name: "Hermes", kind: "cli", command: "hermes", restart: true,
    files: [hermesPath], markers: [hermesPath.slice(0, hermesPath.lastIndexOf("/"))], canAdd: true, edit: editHermes,
    hint: {
      zh: "接管期间会移除旧模型的密钥变量引用，恢复时还原。自定义 HERMES_HOME 请另行设置。",
      en: "Takeover removes old key references until restore. Custom HERMES_HOME directories require separate setup.",
    },
  },
  {
    id: "grokbuild", name: "Grok Build", kind: "cli", command: "grok",
    files: [grokPath], markers: [".grok"], canAdd: true, edit: editGrok,
    hint: {
      zh: "按槽位添加 Dispatch 模型，默认配置名为 dispatch。组织策略和项目设置可能限制模型选择。",
      en: "Adds Dispatch model profiles with dispatch as the default profile name. Organization policies and project settings can restrict model selection.",
    },
  },
  {
    id: "claude-desktop", name: "Claude Desktop", kind: "desktop", restart: true,
    files: [normal, thirdParty, metadata, profile], markers: [support + "/Claude", support + "/Claude-3p"],
    canAdd: true, edit: editDesktop,
    hint: {
      zh: "请先退出 Claude Desktop。接管会切换到 Dispatch 的第三方网关配置。仅添加会保存同一份配置，当前连接不变。按槽位名称显示，网关别名只用于转发。",
      en: "Quit Claude Desktop first. Takeover activates Dispatch in third-party mode. Add only saves the same gateway profile without switching. Slot names are shown in the picker. Gateway aliases are for routing only.",
    },
  },
];
