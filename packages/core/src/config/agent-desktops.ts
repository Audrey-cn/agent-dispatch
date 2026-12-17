import { providerTemplate } from "./legacy.js";
// User-level model registries only. Never inspect sign-in state, extension storage or project files.
import { applyEdits, findNodeAtLocation, getNodeValue, modify, parseTree, type Node, type ParseError } from "jsonc-parser";
import { agentModelLabel, agentModels, type AgentAdapter, type AgentEdit } from "./agent-adapter.js";
import { createHash } from "node:crypto";

type Fields = Record<string, unknown>;
function object(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid");
  return value as Fields;
}
function array(value: unknown = []): unknown[] {
  if (!Array.isArray(value)) throw Error("invalid");
  return value;
}
function identifier(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw Error("invalid");
  return value.trim();
}
function reserved(value: unknown, target: string) {
  return typeof value === "string" && value.trim().toLowerCase() === target;
}

// Refuse duplicate keys, including escaped spellings. Otherwise the parser and
// editor can disagree on which entry is active. Patch in place to retain unknown
// fields, comments in JSONC, and integer literals beyond JS numeric precision.
function uniqueKeys(node: Node) {
  if (node.type === "object") {
    const keys = node.children!.map(child => child.children![0]!.value);
    if (keys.length !== new Set(keys).size) throw Error("conflict");
  }
  node.children?.forEach(uniqueKeys);
}
function document(ctx: AgentEdit, path: string, format: "json" | "jsonc" | "jsonc-array" = "json") {
  const original = ctx.files[path] ?? "";
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const errors: ParseError[] = [];
  let text = original.slice(bom.length);
  const tree = parseTree(text, errors, {
    allowEmptyContent: true, allowTrailingComma: format !== "json", disallowComments: format === "json",
  });
  if (errors.length) throw Error("invalid");
  const empty = format === "jsonc-array" ? [] : {};
  if (tree) uniqueKeys(tree);
  else text += (text ? eol : "") + JSON.stringify(empty) + eol;
  const formattingOptions = { insertSpaces: !/^\t+"/m.test(text), tabSize: 2, eol };
  return {
    data: tree ? getNodeValue(tree) as unknown : empty,
    set(keys: (number | string)[], value: unknown) {
      text = applyEdits(text, modify(text, keys, value, { formattingOptions }));
    },
    append(keys: string[], entries: unknown[]) {
      // Avoid reparsing a potentially large registry once per slot. For strict JSON
      // insert after the last value, preserving existing integer literals verbatim.
      if (!entries.length) return;
      if (format !== "json") throw Error("invalid");
      if (entries.length === 1) return this.set([...keys, -1], entries[0]);
      const target = findNodeAtLocation(parseTree(text)!, keys);
      if (target && target.type !== "array") throw Error("invalid");
      const tail = target?.children?.at(-1);
      if (!tail) return this.set(keys, entries);
      const offset = tail.offset + tail.length;
      const indent = formattingOptions.insertSpaces ? "  " : "\t";
      const body = JSON.stringify(entries, null, indent).slice(1, -1).trimEnd()
        .replaceAll("\n", eol + indent.repeat(keys.length));
      text = text.slice(0, offset) + "," + body + text.slice(offset);
    },
    changes() { return bom + text === original ? {} : { [path]: bom + text }; },
  };
}

function validate(ctx: AgentEdit, addOnly = false) {
  if (addOnly && ctx.action !== "add") throw Error("unsupported");
  const catalog = agentModels(ctx);
  for (const {model, maxTokens, maxOutputTokens} of catalog) {
    if (!model || model.trim() !== model || /[$\x00-\x1f\x7f{}]/.test(model)) throw Error("unsupported");
    for (const limit of [maxTokens, maxOutputTokens]) {
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw Error("invalid");
    }
  }
  return catalog;
}
function selectDefault(ctx: AgentEdit, path: string, model: string, references: Set<string>) {
  const settings = document(ctx, path, "jsonc");
  const previous = object(settings.data).model;
  if (previous !== undefined && typeof previous !== "string") throw Error("conflict");
  if (ctx.action === "add") {
    // A stale selection can refer to a secondary ID, even before the provider exists.
    // Never silently redirect a currently selected model on an add-only request.
    if (previous && references.has(previous.trim())) throw Error("conflict");
    return {};
  }
  if (previous !== model) settings.set(["model"], model);
  return settings.changes();
}

const copilotProviders = ".copilot/providers.json";
const copilotSettings = ".copilot/settings.json";
function editCopilot(ctx: AgentEdit) {
  const brand = providerTemplate(ctx.historical);
  const catalog = validate(ctx);
  const doc = document(ctx, copilotProviders);
  const registry = object(doc.data);
  const providers = new Set<string>();
  for (const entry of array(registry.providers).map(object)) {
    const name = identifier(entry.name);
    if (reserved(name, brand.id) || providers.has(name)) throw Error("conflict");
    if (name.includes("/") || typeof entry.baseUrl !== "string" || !entry.baseUrl.trim() ||
        (entry.transport === "websockets" && entry.wireApi !== "responses")) throw Error("invalid");
    providers.add(name);
  }
  const models = new Set<string>();
  for (const entry of array(registry.models).map(object)) {
    const provider = identifier(entry.provider);
    const qualified = provider + "/" + identifier(entry.id);
    if (reserved(provider, brand.id) || models.has(qualified)) throw Error("conflict");
    if (!providers.has(provider)) throw Error("invalid");
    models.add(qualified);
  }
  // The CLI selects provider/id. Keep the actual wire model separate so even a
  // model containing slashes can be selected unambiguously.
  doc.set(["providers", -1], {
    name: brand.id, type: "openai", wireApi: "completions", baseUrl: ctx.root + "/v1", apiKey: ctx.key,
  });
  const references = new Set<string>();
  doc.append(["models"], catalog.map(entry => {
    const {model, maxTokens, maxOutputTokens} = entry;
    const id = model === ctx.model ? "primary" : "slot-" + createHash("sha256").update(model).digest("hex").slice(0, 16);
    if (references.has(brand.id + "/" + id)) throw Error("conflict");
    references.add(brand.id + "/" + id);
    return {
      id, provider: brand.id, modelId: model, wireModel: model, name: brand.name + " · " + agentModelLabel(entry),
      maxContextWindowTokens: maxTokens, maxOutputTokens,
    };
  }));
  return { ...doc.changes(), ...selectDefault(ctx, copilotSettings, brand.id + "/primary", references) };
}

const codeUser = process.platform === "darwin" ? "Library/Application Support/Code/User"
  : process.platform === "win32" ? "AppData/Roaming/Code/User" : ".config/Code/User";
const codeModels = codeUser + "/chatLanguageModels.json";
function editVsCode(ctx: AgentEdit) {
  const brand = providerTemplate(ctx.historical);
  const catalog = validate(ctx, true);
  for (const {maxTokens, maxOutputTokens} of catalog) {
    if (!maxTokens || !maxOutputTokens || maxOutputTokens >= maxTokens) throw Error("unsupported");
  }
  const doc = document(ctx, codeModels, "jsonc-array");
  if (array(doc.data).map(object).some(group => reserved(group.name, brand.id))) throw Error("conflict");
  doc.set([-1], {
    vendor: "customendpoint", name: brand.name,
    models: catalog.map(entry => ({
      id: entry.model, name: brand.name + " · " + agentModelLabel(entry), apiType: "chat-completions",
      url: ctx.root + "/v1/chat/completions", requestHeaders: { Authorization: "Bearer " + ctx.key },
      contextWindow: entry.maxTokens, maxOutputTokens: entry.maxOutputTokens, toolCalling: true, vision: false,
    })),
  });
  return doc.changes();
}

const buddySettings = ".codebuddy/settings.json";
function editBuddy(ctx: AgentEdit, path: string, settings?: string) {
  const brand = providerTemplate(ctx.historical);
  const catalog = validate(ctx, !settings);
  const rawId = (value: unknown) => identifier(value).replace(/^custom-local:/i, "");
  if (catalog.some(({model}) => rawId(model) !== model)) throw Error("unsupported");
  const doc = document(ctx, path);
  const registry = object(doc.data);
  const ids = new Set(catalog.map(m => m.model));
  for (const entry of array(registry.models).map(object)) {
    const id = rawId(entry.id);
    if (ids.has(id) || reserved(entry.vendor, brand.id) || reserved(entry.name, brand.id)) throw Error("conflict");
    ids.add(id);
  }
  const visible = new Set(array(registry.availableModels).map(rawId));
  // Empty/missing lists show all models. Creating a new list would hide the rest.
  if (visible.size) doc.append(["availableModels"], catalog.map(m => m.model).filter(id => !visible.has(id)));
  const references = new Set(catalog.flatMap(({model}) => [model, "custom-local:" + model]));
  doc.append(["models"], catalog.map(entry => ({
    id: entry.model, name: entry.displayName || catalog.length > 1 ? brand.name + " · " + agentModelLabel(entry) : brand.name,
    vendor: brand.name, apiKey: ctx.key,
    url: ctx.root + "/v1/chat/completions", supportsToolCall: true,
    maxInputTokens: entry.maxTokens, maxOutputTokens: entry.maxOutputTokens,
  })));
  return { ...doc.changes(), ...(settings && selectDefault(ctx, settings, "custom-local:" + ctx.model, references)) };
}

const zcodeFile = ".zcode/v2/provider_config.json";
function editZCode(ctx: AgentEdit) {
  const brand = providerTemplate(ctx.historical);
  const catalog = validate(ctx, true);
  const ids = catalog.map(m => m.model);
  const doc = document(ctx, zcodeFile);
  const root = object(doc.data);
  if (root.schemaVersion === undefined) doc.set(["schemaVersion"], 1);
  else if (root.schemaVersion !== 1) throw Error("unsupported");
  const config = object(root.config === undefined ? {} : root.config);
  const providers = object(config.providerConfigRules === undefined ? {} : config.providerConfigRules);
  if (config.templateRules !== undefined || providers.templateRules !== undefined) throw Error("unsupported");
  for (const entry of array(providers.providerRules).map(object)) {
    if (reserved(identifier(entry.providerId), brand.id) || reserved(entry.providerName, brand.id)) throw Error("conflict");
  }
  const rulesPath = ["config", "modelConfigRules"];
  if (config.modelConfigRules === undefined) {
    doc.set(rulesPath, { providerModelRules: [], manualProviderModelRules: [] });
  } else {
    const modelRules = object(config.modelConfigRules);
    for (const rules of [modelRules.providerModelRules, modelRules.manualProviderModelRules]) {
      if (!Array.isArray(rules)) throw Error("invalid");
      if (rules.map(object).some(rule => reserved(rule.providerId, brand.id))) throw Error("conflict");
    }
  }
  doc.set(["config", "providerConfigRules", "providerRules", -1], {
    providerId: brand.id, providerName: brand.name, enabled: true,
    config: {
      group: "standard-personal", access: { type: "api-key", apiKey: ctx.key },
      api: { type: "openai-chat-completions", baseUrl: ctx.root + "/v1" },
      personalModelIds: ids, modelOrder: ids,
    },
  });
  const rules = catalog.filter(m => m.maxTokens || m.maxOutputTokens);
  doc.append([...rulesPath, "providerModelRules"], rules.map(({model, maxTokens, maxOutputTokens}) => ({
    providerId: brand.id, modelId: model, config: {
      ...(maxTokens && { properties: { contextWindow: maxTokens } }),
      ...(maxOutputTokens && { optionSpecs: { maxOutputTokens: { max: maxOutputTokens } } }),
    },
  })));
  return doc.changes();
}

function workBuddy(global: boolean): AgentAdapter {
  const dir = global ? ".workbuddy-ai" : ".workbuddy";
  const path = dir + "/models.json";
  return {
    id: global ? "workbuddy-global" : "workbuddy", name: global ? "WorkBuddy AI (Global)" : "WorkBuddy (CN)",
    kind: "desktop", files: [path], markers: [dir], restart: true, addOnly: true,
    edit: ctx => editBuddy(ctx, path),
    hint: {
      zh: "仅添加到本版本的默认目录。关闭应用后添加，重启后在模型选择器中选 Dispatch。自定义目录请在模型配置中手动添加。",
      en: "Quit before adding to this edition’s default folder. Restart and select Dispatch in the model picker. For a custom folder, use Model Configuration manually.",
    },
  };
}

function qoderCli(cn: boolean): AgentAdapter {
  // The CLI explicitly requires the account's BYOK wizard, not settings.json.
  return {
    id: cn ? "qoder-cn" : "qoder", name: cn ? "Qoder CLI (CN)" : "Qoder CLI (Global)",
    kind: "cli", files: [], markers: [cn ? ".qoder-cn" : ".qoder"], command: cn ? "qoderclicn" : "qodercli",
    hint: {
      zh: "个人版请打开 /model → Custom → Add custom model。仅当账号目录允许填写本机地址和模型 ID 时才能接入。若只列出指定供应商，请改用 Qoder 桌面端，勿向供应商提交 Dispatch 密钥。",
      en: "On the Individual plan, open /model → Custom → Add custom model. Continue only if your account allows a local URL and a custom model ID. If only preset providers appear, use Qoder Desktop. Never send a Dispatch key to a preset provider.",
    },
  };
}

function qoderDesktop(cn: boolean): AgentAdapter {
  // Desktop exposes custom connections in Settings. The dot directories are
  // shared with the CLI, so they cannot identify a desktop installation.
  const base = process.platform === "darwin" ? "Library/Application Support"
    : process.platform === "win32" ? "AppData/Roaming" : ".config";
  return {
    id: cn ? "qoder-desktop-cn" : "qoder-desktop", name: cn ? "Qoder Desktop (CN)" : "Qoder Desktop (Global)",
    kind: "desktop", files: [], markers: [base + (cn ? "/Qoder CN" : "/Qoder"), ...(!cn ? [base + "/com.qoder.app.stable"] : [])],
    hint: {
      zh: "登录后，在「设置 → 模型 → 添加模型 → 供应商 → 自定义」选择本地直连，用「添加 Model ID」逐项添加。填写显示名称后校验并添加，再在对话中选择模型。",
      en: "After signing in, go to Settings → Models → Add model → Provider → Custom and use a direct connection. Use Add Model ID for each additional model. Set display names, validate and add, then choose a model in chat.",
    },
  };
}

const codeBuddyModels = ".codebuddy/models.json";
export const desktopAdapters: AgentAdapter[] = [
  {
    id: "copilot", name: "GitHub Copilot CLI", kind: "cli", command: "copilot", markers: [".copilot"],
    files: [copilotProviders, copilotSettings], restart: true, canAdd: true, edit: editCopilot,
    hint: {
      zh: "默认目录的 BYOK 配置。重启后用 /model 选择 Dispatch 槽位，默认项为 dispatch/primary，启动参数和环境变量可能覆盖默认模型。仅添加后若手动设为默认，恢复前请先切回。",
      en: "Default BYOK folder. Restart and select a Dispatch slot in /model. The default is dispatch/primary. Flags and environment settings may override the default. If you set an added model as default, switch back before restoring.",
    },
  },
  {
    id: "copilot-vscode", name: "GitHub Copilot (VS Code)", kind: "desktop", markers: [codeUser],
    files: [codeModels], restart: true, addOnly: true, edit: editVsCode,
    hint: {
      zh: "仅添加到 VS Code 稳定版默认配置，需允许自定义端点。重启后在聊天模型列表选 Dispatch。其他配置请用“管理语言模型”。",
      en: "Requires Custom Endpoint in the default VS Code Stable profile. Restart and select Dispatch in chat. For other profiles use Manage Language Models.",
    },
  },
  workBuddy(false), workBuddy(true),
  {
    id: "codebuddy", name: "CodeBuddy Code", kind: "cli", command: "codebuddy", markers: [".codebuddy"],
    files: [codeBuddyModels, buddySettings], restart: true, canAdd: true,
    edit: ctx => editBuddy(ctx, codeBuddyModels, buddySettings),
    hint: {
      zh: "接管会设置用户级默认模型。重启后用 /model 确认，项目配置可能覆盖选择。仅添加后若手动设为默认，恢复前请先切回。",
      en: "Takeover sets the user default. Restart and check /model for project overrides. If you set an added model as default, switch back before restoring.",
    },
  },
  {
    id: "zcode", name: "ZCode", kind: "desktop", markers: [".zcode/v2"], files: [zcodeFile], locks: [zcodeFile + ".lock"],
    restart: true, addOnly: true, edit: editZCode,
    hint: {
      zh: "请先退出 ZCode。仅添加个人供应商，当前选择由客户端加密管理。重启后在模型设置中选 Dispatch。",
      en: "Quit ZCode first. Only a personal provider is added. ZCode manages the active selection in encrypted storage. Restart and select Dispatch in Model settings.",
    },
  },
  qoderCli(false), qoderCli(true), qoderDesktop(false), qoderDesktop(true),
];
