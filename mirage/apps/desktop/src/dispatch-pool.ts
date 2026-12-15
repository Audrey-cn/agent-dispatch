import { managedProjectDirectory, privateDispatchDirectory } from "./dispatch-paths.js";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import {
  ALL_POOL_CAPABILITIES,
  ROLE_CAPABILITIES,
  SPECIALTY_ROLE_IDS,
  beginVerification,
  poolPlan,
  parseResourceRef,
  readPoolBinding,
  normalizePool,
  selectDefaultPoolModels,
  type ConnectPromptReceipt,
  type createMirageServer,
  type DispatchPoolConfig,
  type DispatchPoolState,
  type PoolAgentOption,
  type RoleAssignmentRule,
  type SpecialtyRoleId,
} from "@agy-mirage/core";
import { createAgentInstallProbe } from "./agent-install.js";
import { trustedExecutable } from "./dispatch-executable.js";
import { cliInvocation, safePath, shellQuote } from "./dispatch-setup.js";

type Worker = { program: string; args: string[] };
type Gateway = Pick<
  ReturnType<typeof createMirageServer>,
  "port" | "dispatchPoolCatalog" | "dispatchPoolRouteKey"
>;

const win = process.platform === "win32";
const POOL_CONFIG_FILE = "dispatch-pool.json";
const ALLOWED_CAPS = ALL_POOL_CAPABILITIES;

const defaultConfig = (): DispatchPoolConfig => ({
  enabledModels: [],
  enabledAgents: [],
  capabilities: [...ALLOWED_CAPS],
  limit: 500,
  adaptive: true,
});

function inspectExecutable(candidate: string): string | undefined {
  return trustedExecutable(candidate)?.file;
}

function findAgentBinary(home: string, host: "claude" | "codex", customPath?: string): string | undefined {
  if (customPath) {
    const verified = inspectExecutable(customPath);
    if (verified) return verified;
  }
  let found: string | undefined;
  const inspect = (path: string) => {
    const verified = inspectExecutable(path);
    if (!verified) return;
    found = verified;
    return lstatSync(verified);
  };
  createAgentInstallProbe(home, process.platform, inspect)({ id: host, command: host });
  if (found) return found;
  const paths = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)
    .map(dir => join(dir, win ? host + ".exe" : host));
  if (host === "codex" && process.platform === "darwin") {
    paths.push(
      "/Applications/Codex.app/Contents/Resources/codex",
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    );
  }
  for (const candidate of paths) {
    const verified = inspectExecutable(candidate);
    if (verified) return verified;
  }
  return undefined;
}

export function detectPoolAgents(
  home = homedir(),
  customAgentPaths?: Partial<Record<"claude" | "codex", string>>,
): Array<PoolAgentOption & { executable?: string }> {
  const claudeCustom = customAgentPaths?.claude;
  const codexCustom = customAgentPaths?.codex;
  const claudeBin = findAgentBinary(home, "claude", claudeCustom);
  const codexBin = findAgentBinary(home, "codex", codexCustom);
  return [
    {
      id: "claude",
      name: "Claude Code",
      installed: !!claudeBin,
      executable: claudeBin,
      customPath: claudeCustom && inspectExecutable(claudeCustom) ? claudeCustom : undefined,
      note: claudeBin ? undefined : "Not found in standard locations",
    },
    {
      id: "codex",
      name: "Codex CLI",
      installed: !!codexBin,
      executable: codexBin,
      customPath: codexCustom && inspectExecutable(codexCustom) ? codexCustom : undefined,
      note: codexBin ? undefined : "Not found in standard locations",
    },
  ];
}

// Keep a single deterministic CLI path inside the Mirage data directory so any
// external desktop/CLI agent uses the exact same version as the running app.
export function ensureCliEntrypoint(dataDir: string, worker: Worker): string | undefined {
  if (!isAbsolute(dataDir) || !isAbsolute(worker.program)) return undefined;
  try {
    const binDir = join(dataDir, "bin");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    const target = join(binDir, win ? "agent-dispatch.cmd" : "agent-dispatch");
    if (!win && worker.args.length === 0) {
      try {
        if (lstatSync(target).isSymbolicLink() && readlinkSync(target) === worker.program) {
          return target;
        }
      } catch { /* Create or replace below. */ }
      const tmp = join(binDir, `.agent-dispatch.${process.pid}.tmp`);
      try { unlinkSync(tmp); } catch { /* Ignore. */ }
      symlinkSync(worker.program, tmp);
      renameSync(tmp, target);
      return target;
    }
    const content = win
      ? `@echo off\r\n"${worker.program}" ${worker.args.map(a => `"${a}"`).join(" ")} --cli %*\r\n`
      : `#!/bin/sh\nexec ${shellQuote(worker.program)}${worker.args.map(a => " " + shellQuote(a)).join("")} --cli "$@"\n`;
    const tmp = join(binDir, `.agent-dispatch.${process.pid}.tmp`);
    writeFileSync(tmp, content, { mode: 0o700 });
    if (!win) chmodSync(tmp, 0o755);
    renameSync(tmp, target);
    return target;
  } catch {
    return undefined;
  }
}

function readCustomPaths(raw: unknown): Partial<Record<"claude" | "codex", string>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Partial<Record<"claude" | "codex", string>> = {};
  for (const key of ["claude", "codex"] as const) {
    const val = (raw as Record<string, unknown>)[key];
    if (typeof val === "string" && isAbsolute(val) && val.length <= 1024) {
      out[key] = val;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function readRoleAssignments(raw: unknown): Partial<Record<SpecialtyRoleId, RoleAssignmentRule>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Partial<Record<SpecialtyRoleId, RoleAssignmentRule>> = {};
  for (const role of SPECIALTY_ROLE_IDS) {
    const item = (raw as Record<string, unknown>)[role];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const mode = obj.mode === "manual" ? "manual" : "auto";
    if (mode === "auto") continue;
    const primary = typeof obj.primary === "string" && parseResourceRef(obj.primary) ? obj.primary : undefined;
    const backup =
      typeof obj.backup === "string" && parseResourceRef(obj.backup) && obj.backup !== primary
        ? obj.backup
        : undefined;
    out[role] = {
      mode: "manual",
      ...(primary ? { primary } : {}),
      ...(backup ? { backup } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

function readSavedPoolConfig(dataDir: string): { config: DispatchPoolConfig; exists: boolean } {
  try {
    const path = join(dataDir, POOL_CONFIG_FILE);
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 65536) throw Error("Cannot read saved pool");
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<DispatchPoolConfig> & {schema?: number};
    const enabledModels = Array.isArray(parsed.enabledModels)
      ? parsed.enabledModels.filter(
          (x): x is { upstreamId: string; model: string } =>
            !!x && typeof x.upstreamId === "string" && typeof x.model === "string",
        )
      : [];
    const enabledAgents = Array.isArray(parsed.enabledAgents)
      ? parsed.enabledAgents.filter((x): x is "claude" | "codex" => x === "claude" || x === "codex")
      : [];
    const rawCaps = Array.isArray(parsed.capabilities)
      ? parsed.capabilities.filter((x): x is string => ALLOWED_CAPS.includes(x))
      : [...ALLOWED_CAPS];
    const capSet = new Set(rawCaps);
    // Upgrade legacy pre-5-role capability lists smoothly.
    if (!parsed.schema) {
      if (capSet.has("summarize") || capSet.has("extract") || capSet.has("draft")) capSet.add("docs");
      if (capSet.has("patch")) capSet.add("code");
    }
    const capabilities = [...capSet];
    const limit = typeof parsed.limit === "number" && Number.isSafeInteger(parsed.limit) &&
      parsed.limit >= 1 && parsed.limit <= 10000 ? parsed.limit : 500;
    const adaptive = typeof parsed.adaptive === "boolean" ? parsed.adaptive : true;
    const customAgentPaths = readCustomPaths(parsed.customAgentPaths);
    const roleAssignments = readRoleAssignments(parsed.roleAssignments);
    return {
      config: normalizePool({
        enabledModels,
        enabledAgents,
        capabilities,
        limit,
        adaptive,
        ...(customAgentPaths ? { customAgentPaths } : {}),
        ...(roleAssignments ? { roleAssignments } : {}),
      }),
      exists: true,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw Error("Cannot read saved pool");
    return { config: defaultConfig(), exists: false };
  }
}

function validateConfig(raw: unknown): DispatchPoolConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid pool config");
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.enabledModels) || obj.enabledModels.length > 30 ||
      !Array.isArray(obj.enabledAgents) || obj.enabledAgents.length > 2 ||
      !Array.isArray(obj.capabilities) || obj.capabilities.length > ALLOWED_CAPS.length ||
      typeof obj.limit !== "number" || !Number.isSafeInteger(obj.limit) || obj.limit < 1 || obj.limit > 10000 ||
      typeof obj.adaptive !== "boolean") {
    throw Error("Invalid pool config");
  }
  const seenModels = new Set<string>();
  const enabledModels: Array<{ upstreamId: string; model: string }> = [];
  for (const item of obj.enabledModels) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw Error("Invalid model entry");
    const { upstreamId, model } = item as Record<string, unknown>;
    if (typeof upstreamId !== "string" || typeof model !== "string" || !upstreamId.trim() || !model.trim()) {
      throw Error("Invalid model entry");
    }
    const key = `${upstreamId}::${model}`;
    if (!seenModels.has(key)) {
      seenModels.add(key);
      enabledModels.push({ upstreamId, model });
    }
  }
  const enabledAgents = [...new Set(obj.enabledAgents.filter((a): a is "claude" | "codex" => a === "claude" || a === "codex"))];
  const capabilities = [...new Set(obj.capabilities.filter((c): c is string =>
    typeof c === "string" && ALLOWED_CAPS.includes(c)))];
  const customAgentPaths = readCustomPaths(obj.customAgentPaths);
  const roleAssignments = readRoleAssignments(obj.roleAssignments);
  return normalizePool({
    enabledModels,
    enabledAgents,
    capabilities,
    limit: obj.limit,
    adaptive: obj.adaptive,
    ...(customAgentPaths ? { customAgentPaths } : {}),
    ...(roleAssignments ? { roleAssignments } : {}),
  });
}

async function runSyncPool(worker: Worker, dataDir: string, payload: object): Promise<{ pin: string; effectiveLimit?: number }> {
  const env: NodeJS.ProcessEnv = { MIRAGE_DATA_DIR: privateDispatchDirectory(dataDir) };
  for (const key of ["HOME", "USERPROFILE", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const raw = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      worker.program,
      [...worker.args, "--sync-pool"],
      { env, cwd: dirname(worker.program), encoding: "utf8", windowsHide: true, timeout: 25_000, maxBuffer: 131_072 },
      (error, stdout, stderr) => {
        if (error) reject(Error(stderr.trim() || "Failed to sync dispatch pool"));
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => reject(Error("Failed to write sync pool payload")));
    child.stdin?.end(JSON.stringify(payload));
  });
  return JSON.parse(raw) as { pin: string; effectiveLimit?: number };
}

export function createDispatchPoolManager(dataDir: string, worker: Worker, server: () => Gateway) {
  const projectDir = join(dataDir, "dispatch-project");
  let inflightSync: Promise<unknown> | null = null;

  function effectiveConfig(): { config: DispatchPoolConfig; saved: boolean } {
    const { config, exists } = readSavedPoolConfig(dataDir);
    if (exists) return { config, saved: true };
    // Smart first-run defaults: auto-select installed local CLI agents and up to 6 balanced healthy models.
    const catalog = server().dispatchPoolCatalog();
    const detected = detectPoolAgents();
    const enabledAgents = detected.filter(a => !win && a.installed).map(a => a.id);
    const enabledModels = selectDefaultPoolModels(catalog, 6);
    return {
      config: { ...config, enabledAgents, enabledModels },
      saved: false,
    };
  }

  function resolveSnapshot(config: DispatchPoolConfig) {
    const catalog = server().dispatchPoolCatalog();
    const detected = detectPoolAgents(homedir(), config.customAgentPaths);
    const catalogMap = new Map(catalog.map(item => [`${item.upstreamId}::${item.model}`, item]));
    const { selectedModels, backingForRole, resolvedRoles } = poolPlan(catalog, detected, config, win);
    return { catalog, catalogMap, detected, selectedModels, backingForRole, resolvedRoles };
  }

  function expectedRoutes(config: DispatchPoolConfig): Array<{
    id: string;
    kind: "api" | "cli";
    client?: "claude" | "codex";
    upstreamId: string;
    model: string;
    capabilities: string[];
    executable?: string;
  }> {
    const { catalogMap, detected, backingForRole, resolvedRoles } = resolveSnapshot(config);
    const out: Array<{
      id: string;
      kind: "api" | "cli";
      client?: "claude" | "codex";
      upstreamId: string;
      model: string;
      capabilities: string[];
      executable?: string;
    }> = [];
    for (const lane of resolvedRoles) {
      const laneCaps = ROLE_CAPABILITIES[lane.role].filter(c => config.capabilities.includes(c));
      if (!laneCaps.length) continue;
      let slot = 0;
      for (const ref of lane.candidates) {
        const parsed = parseResourceRef(ref);
        if (!parsed) continue;
        if (parsed.kind === "api") {
          const item = catalogMap.get(`${parsed.upstreamId}::${parsed.model}`);
          if (!item) continue;
          slot += 1;
          out.push({
            id: `mirage-${lane.role}-${String(slot).padStart(2, "0")}`,
            kind: "api",
            upstreamId: item.upstreamId,
            model: item.model,
            capabilities: [...laneCaps].sort(),
          });
        } else {
          const info = detected.find(a => a.id === parsed.agentId);
          const roleBacking = backingForRole(lane.role, lane.mode);
          if (!roleBacking || win || !info?.installed || !info.executable || lane.role === "vision") continue;
          slot += 1;
          out.push({
            id: `mirage-${lane.role}-${String(slot).padStart(2, "0")}`,
            kind: "cli",
            client: parsed.agentId,
            upstreamId: roleBacking.upstreamId,
            model: roleBacking.model,
            capabilities: [...laneCaps].sort(),
            executable: info.executable,
          });
        }
      }
    }
    return out.slice(0, 48);
  }

  function bindingMatchesCurrent(config: DispatchPoolConfig): boolean {
    try {
      const gw = server();
      const binding = readPoolBinding(dataDir);
      if (!binding || binding.endpoint !== `http://127.0.0.1:${gw.port}/v1/chat/completions`) {
        return false;
      }
      // Verify every route's HMAC still matches current upstream credentials & baseUrl.
      for (const route of binding.routes) {
        if (gw.dispatchPoolRouteKey(route.upstreamId, route.model, route.token) !== route.routeKey) {
          return false;
        }
      }
      // Verify per-lane route IDs, executors, upstreams, and backing models match the resolved lineup.
      const expected = expectedRoutes(config);
      if (binding.routes.length !== expected.length) return false;
      const sameCaps = (a: string[] | undefined, b: string[]) =>
        Array.isArray(a) && a.length === b.length && a.every((value, index) => value === b[index]);
      for (let i = 0; i < expected.length; i++) {
        const cur = binding.routes[i];
        const exp = expected[i]!;
        if (
          cur?.id !== exp.id ||
          cur.kind !== exp.kind ||
          (cur.client ?? undefined) !== exp.client ||
          cur.upstreamId !== exp.upstreamId ||
          cur.model !== exp.model ||
          !sameCaps(cur.capabilities, exp.capabilities) ||
          (cur.executable ?? undefined) !== exp.executable
        ) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  async function state(): Promise<DispatchPoolState> {
    await recover();
    const canonicalProject = managedProjectDirectory(dataDir);
    const cliPath = ensureCliEntrypoint(dataDir, worker);
    const { config } = effectiveConfig();
    const { catalog, detected, resolvedRoles } = resolveSnapshot(config);
    const agents = detected.map(({ executable: _exec, ...rest }) => rest);
    let binding = null;
    try { binding = readPoolBinding(dataDir); } catch { binding = null; }
    let effectiveLimit: number | undefined;
    let error: string | undefined;
    if (!binding) {
      error = "not_synced";
    } else if (!bindingMatchesCurrent(config)) {
      error = "binding_stale";
    } else {
      try {
        const result = await runSyncPool(worker, dataDir, { verify: binding.pin, desktop: config });
        if (result.pin === binding.pin && binding.pin === readPoolBinding(dataDir)?.pin) {
          effectiveLimit = result.effectiveLimit;
        }
      } catch { /* Do not expose worker details; report a safe reason code below. */ }
      if (!Number.isSafeInteger(effectiveLimit)) error = "verify_failed";
    }
    const synced = Number.isSafeInteger(effectiveLimit);
    return {
      catalog,
      agents,
      config,
      resolvedRoles,
      cliPath,
      projectDir: canonicalProject,
      synced, effectiveLimit,
      ...(synced ? {} : { error }),
      pin: binding?.pin,
      routeCount: binding?.routes.length ?? 0,
    };
  }

  async function performSave(config: DispatchPoolConfig, explicit: boolean): Promise<DispatchPoolState> {
    const gw = server();
    const { catalogMap, detected, backingForRole, resolvedRoles } = resolveSnapshot(config);
    const endpoint = `http://127.0.0.1:${gw.port}/v1/chat/completions`;
    const existingTokens = new Map<string, string>();
    try {
      const prev = readPoolBinding(dataDir);
      if (prev) {
        for (const r of prev.routes) {
          existingTokens.set(`${r.id}:${r.kind}:${r.client ?? ""}:${r.upstreamId}:${r.model}`, r.token);
        }
      }
    } catch { /* Mint fresh tokens below. */ }

    const usedTokens = new Set<string>();
    const mintToken = (tokenKey: string) => {
      const reused = existingTokens.get(tokenKey);
      if (reused && !usedTokens.has(reused)) {
        usedTokens.add(reused);
        return reused;
      }
      const fresh = "mdp_" + randomBytes(32).toString("hex");
      usedTokens.add(fresh);
      return fresh;
    };

    const routes: Array<Record<string, unknown>> = [];
    for (const lane of resolvedRoles) {
      const laneCaps = ROLE_CAPABILITIES[lane.role].filter(c => config.capabilities.includes(c));
      if (!laneCaps.length) continue;
      let slot = 0;
      for (const ref of lane.candidates) {
        const parsed = parseResourceRef(ref);
        if (!parsed) continue;
        if (parsed.kind === "api") {
          const item = catalogMap.get(`${parsed.upstreamId}::${parsed.model}`);
          if (!item) continue;
          slot += 1;
          const id = `mirage-${lane.role}-${String(slot).padStart(2, "0")}`;
          const token = mintToken(`${id}:api::${item.upstreamId}:${item.model}`);
          const routeKey = gw.dispatchPoolRouteKey(item.upstreamId, item.model, token);
          routes.push({
            id,
            kind: "api",
            upstreamId: item.upstreamId,
            provider: item.provider,
            model: item.model,
            token,
            routeKey,
            capabilities: laneCaps,
            priority: slot,
          });
        } else if (!win && lane.role !== "vision") {
          const info = detected.find(a => a.id === parsed.agentId);
          const roleBacking = backingForRole(lane.role, lane.mode);
          if (!roleBacking || !info?.installed || !info.executable) continue;
          slot += 1;
          const id = `mirage-${lane.role}-${String(slot).padStart(2, "0")}`;
          const token = mintToken(`${id}:cli:${parsed.agentId}:${roleBacking.upstreamId}:${roleBacking.model}`);
          const routeKey = gw.dispatchPoolRouteKey(roleBacking.upstreamId, roleBacking.model, token);
          routes.push({
            id,
            kind: "cli",
            client: parsed.agentId,
            executable: info.executable,
            upstreamId: roleBacking.upstreamId,
            provider: info.name,
            model: roleBacking.model,
            token,
            routeKey,
            capabilities: laneCaps,
            priority: slot,
          });
        }
      }
    }

    const receipt = await runSyncPool(worker, dataDir, {
      endpoint, desktop: config, explicit,
      capabilities: config.capabilities,
      limit: config.limit,
      adaptive: config.adaptive,
      routes: routes.slice(0, 48),
    });
    const next = await state();
    if (!next.synced || next.pin !== receipt.pin) throw Error("Dispatch pool verification failed");
    return next;
  }

  async function recover() {
    if (existsSync(join(projectDir, ".config-lock")) || existsSync(join(projectDir, ".pool-pending"))) {
      await runSyncPool(worker, dataDir, { recover: true });
    }
  }

  async function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = async () => { await recover(); return task(); };
    const pending = inflightSync ? inflightSync.then(run, run) : run();
    inflightSync = pending;
    try { return await pending; }
    finally { if (inflightSync === pending) inflightSync = null; }
  }

  async function save(rawConfig: unknown): Promise<DispatchPoolState> {
    const config = validateConfig(rawConfig);
    return serialize(() => performSave(config, config.limit !== effectiveConfig().config.limit));
  }

  async function autoSync(): Promise<DispatchPoolState | null> {
    return serialize(async () => {
      const { config, saved } = effectiveConfig();
      if (!saved && (!server().dispatchPoolCatalog().length || existsSync(join(projectDir, "agent.json")))) return null;
      const current = await state();
      if (current.synced) return current;
      return performSave(validateConfig(config), false);
    }).catch(() => null);
  }

  async function saveLimit(limit: unknown): Promise<DispatchPoolState> {
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000) {
      throw Error("Invalid cumulative attempt limit");
    }
    return serialize(async () => {
      const { config } = effectiveConfig();
      if (config.limit === limit) {
        const current = await state();
        if (current.synced) return current;
      }
      return performSave(validateConfig({ ...config, limit }), config.limit !== limit);
    });
  }

  async function setCustomAgentPath(agentId: "claude" | "codex", binaryPath: string): Promise<DispatchPoolState> {
    if (agentId !== "claude" && agentId !== "codex") throw Error("Invalid agent id");
    return serialize(() => {
      const verified = inspectExecutable(binaryPath);
      if (!verified) throw Error("Selected file is not a trusted executable");
      // Read only after earlier writes have committed; a path change is not a quota edit.
      const { config } = effectiveConfig();
      return performSave(validateConfig({
        ...config,
        enabledAgents: [...new Set([...config.enabledAgents, agentId])],
        customAgentPaths: { ...config.customAgentPaths, [agentId]: verified },
      }), false);
    });
  }

  function connectPrompt(lang: "zh" | "en"): ConnectPromptReceipt {
    const cliPath = ensureCliEntrypoint(dataDir, worker);
    if (!cliPath) throw Error("Dispatch CLI entrypoint unavailable");
    const invocation = cliInvocation(process.platform, cliPath);
    const customDataDir = process.env.MIRAGE_DATA_DIR;
    if (customDataDir && !safePath(customDataDir, win)) throw Error("Invalid connection path");
    const challenge = beginVerification(dataDir);
    const env = customDataDir
      ? win
        ? `$env:MIRAGE_DATA_DIR = ${shellQuote(customDataDir, true)}; `
        : `MIRAGE_DATA_DIR=${shellQuote(customDataDir)} `
      : "";
    const cmd = `${env}${invocation} connect --code ${challenge.code}`;
    const shell = win ? "PowerShell" : "POSIX shell";
    const prompt = lang === "zh"
      ? `请在 ${shell} 执行本机命令 ${cmd} 自动完成 Agent Dispatch 的接入、Skill 安装与连通性核对，只回报接入结果、当前是否允许新任务以及可用能力。若当前环境没有终端执行权限或命令返回错误，请直接说明原因并停止，不要搜索其他目录或修改任何文件。`
      : `In ${shell}, run the local command ${cmd} to install the Agent Dispatch skill, align the CLI, and complete local verification. Report only the result, whether new tasks are allowed, and available capabilities. If you cannot run shell commands or the command fails, stop immediately and report the error without searching other folders or modifying any files.`;
    return {
      code: challenge.code,
      expiresAt: challenge.expiresAt,
      cliPath,
      prompt,
    };
  }

  return {
    state,
    save,
    saveLimit,
    autoSync,
    setCustomAgentPath,
    connectPrompt,
    ensureCli: () => ensureCliEntrypoint(dataDir, worker),
  };
}
