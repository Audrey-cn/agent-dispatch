import { describe, expect, it } from "vitest";
import {
  apiResourceRef,
  buildPoolCandidates,
  cliResourceRef,
  poolPlan,
  normalizePool,
  resolveRoleAssignments,
  selectCliBackingModel,
  selectDefaultPoolModels,
} from "../src/router/dispatch-specialty.js";
import type { PoolAgentOption, PoolModelOption } from "../src/config/dispatch-api.js";

const catalog: PoolModelOption[] = [
  { id: "mimo::mimo-v2.6-pro", upstreamId: "mimo", provider: "MiMo", protocol: "openai", model: "mimo-v2.6-pro", supportsImages: true },
  { id: "ds::deepseek-flash", upstreamId: "ds", provider: "DeepSeek", protocol: "openai", model: "deepseek-flash", supportsImages: true },
  { id: "ds::deepseek-v4-pro", upstreamId: "ds", provider: "DeepSeek", protocol: "openai", model: "deepseek-v4-pro", supportsImages: true },
  { id: "mm::MiniMax-M4", upstreamId: "mm", provider: "MiniMax M4", protocol: "anthropic", model: "MiniMax-M4", supportsImages: true },
];

const agents: PoolAgentOption[] = [
  { id: "claude", name: "Claude Code", installed: true },
  { id: "codex", name: "Codex CLI", installed: true },
];

describe("dispatch-specialty 5-lane matching", () => {
  it("auto-assigns optimal specialty roster with hard exclusions on frontend and vision", () => {
    const candidates = buildPoolCandidates(
      catalog,
      catalog.map((c) => ({ upstreamId: c.upstreamId, model: c.model })),
      agents,
      ["claude", "codex"],
      true,
    );
    const resolved = new Map(resolveRoleAssignments(candidates).map((r) => [r.role, r]));

    // Docs favors MiMo / DeepSeek Flash
    expect(resolved.get("docs")?.candidates[0]).toBe(apiResourceRef("mimo", "mimo-v2.6-pro"));

    // Frontend favors MiniMax M4 and strictly excludes MiMo & DeepSeek Flash/Pro
    const fe = resolved.get("frontend")?.candidates ?? [];
    expect(fe[0]).toBe(apiResourceRef("mm", "MiniMax-M4"));
    expect(fe).not.toContain(apiResourceRef("mimo", "mimo-v2.6-pro"));
    expect(fe).not.toContain(apiResourceRef("ds", "deepseek-flash"));

    // Code favors Codex CLI / Claude Code / DeepSeek
    const code = resolved.get("code")?.candidates ?? [];
    expect(code[0]).toBe(cliResourceRef("codex"));
    expect(code[1]).toBe(cliResourceRef("claude"));

    // Review favors DeepSeek Pro / Claude Code / Codex CLI
    expect(resolved.get("review")?.candidates[0]).toBe(apiResourceRef("ds", "deepseek-v4-pro"));

    // Vision strictly picks multimodal API (MiniMax M4), never CLI or text-only models
    const vision = resolved.get("vision")?.candidates ?? [];
    expect(vision).toEqual([apiResourceRef("mm", "MiniMax-M4")]);
  });

  it("hard-excludes pure-text MiMo from frontend and vision when it is the only enabled model", () => {
    const candidates = buildPoolCandidates(
      [catalog[0]!],
      [{ upstreamId: "mimo", model: "mimo-v2.6-pro" }],
      agents,
      [],
      true,
    );
    const resolved = new Map(resolveRoleAssignments(candidates).map((r) => [r.role, r]));
    expect(resolved.get("docs")?.candidates).toEqual([apiResourceRef("mimo", "mimo-v2.6-pro")]);
    expect(resolved.get("frontend")?.candidates).toEqual([]);
    expect(resolved.get("vision")?.candidates).toEqual([]);
  });

  it("honors manual role pins while still rejecting CLI routes on vision", () => {
    const candidates = buildPoolCandidates(
      catalog,
      catalog.map((c) => ({ upstreamId: c.upstreamId, model: c.model })),
      agents,
      ["claude", "codex"],
      true,
    );
    const resolved = new Map(
      resolveRoleAssignments(candidates, {
        code: {
          mode: "manual",
          primary: apiResourceRef("ds", "deepseek-flash"),
          backup: cliResourceRef("codex"),
        },
        vision: {
          mode: "manual",
          primary: cliResourceRef("claude"), // Must be rejected!
          backup: apiResourceRef("mm", "MiniMax-M4"),
        },
      }).map((r) => [r.role, r]),
    );

    expect(resolved.get("code")?.source).toBe("manual");
    expect(resolved.get("code")?.candidates).toEqual([
      apiResourceRef("ds", "deepseek-flash"),
      cliResourceRef("codex"),
    ]);
    // Vision drops illegal CLI primary, keeps valid multimodal API backup
    expect(resolved.get("vision")?.candidates).toEqual([apiResourceRef("mm", "MiniMax-M4")]);
  });

  it("excludes APIs with supportsImages=false from vision", () => {
    const noImgCatalog: PoolModelOption[] = [
      { id: "mm::MiniMax-M4", upstreamId: "mm", provider: "MiniMax", protocol: "anthropic", model: "MiniMax-M4", supportsImages: false },
    ];
    const candidates = buildPoolCandidates(
      noImgCatalog,
      [{ upstreamId: "mm", model: "MiniMax-M4" }],
      [],
      [],
      true,
    );
    const resolved = new Map(resolveRoleAssignments(candidates).map((r) => [r.role, r]));
    expect(resolved.get("vision")?.candidates).toEqual([]);
    expect(resolved.get("frontend")?.candidates).toEqual([apiResourceRef("mm", "MiniMax-M4")]);
  });

  it("selects specialty-appropriate CLI backing models per role without leaking MiMo into frontend", () => {
    const mimoAndAgnes: PoolModelOption[] = [
      catalog[0]!, // MiMo
      { id: "agnes::agnes-2.5-flash", upstreamId: "agnes", provider: "Agnes AI", protocol: "openai", model: "agnes-2.5-flash", supportsImages: true },
    ];
    // Even though MiMo is first in the pool, frontend CLI picks Agnes rather than MiMo.
    expect(selectCliBackingModel("frontend", mimoAndAgnes)?.model).toBe("agnes-2.5-flash");
    // Docs CLI picks MiMo.
    expect(selectCliBackingModel("docs", mimoAndAgnes)?.model).toBe("mimo-v2.6-pro");
    // With full catalog, frontend CLI picks MiniMax M4, review CLI picks DeepSeek Pro, code CLI picks DeepSeek Flash/Pro.
    expect(selectCliBackingModel("frontend", catalog)?.model).toBe("MiniMax-M4");
    expect(selectCliBackingModel("review", catalog)?.model).toBe("deepseek-v4-pro");
    expect(selectCliBackingModel("code", catalog)?.upstreamId).toBe("ds");
    // Vision never backs CLI routes.
    expect(selectCliBackingModel("vision", catalog)).toBeUndefined();
    // When ONLY MiMo is enabled, frontend auto refuses to sneak MiMo in, while manual pin allows explicit fallback.
    expect(selectCliBackingModel("frontend", [catalog[0]!], catalog, false)).toBeUndefined();
    expect(selectCliBackingModel("frontend", [catalog[0]!], catalog, true)?.model).toBe("mimo-v2.6-pro");
  });

  it("balances first-run default pool models round-robin across healthy upstreams", () => {
    const multi: PoolModelOption[] = [
      { id: "mimo::p1", upstreamId: "mimo", provider: "MiMo", protocol: "openai", model: "mimo-1" },
      { id: "mimo::p2", upstreamId: "mimo", provider: "MiMo", protocol: "openai", model: "mimo-2" },
      { id: "mimo::p3", upstreamId: "mimo", provider: "MiMo", protocol: "openai", model: "mimo-3" },
      { id: "agnes::a1", upstreamId: "agnes", provider: "Agnes", protocol: "openai", model: "agnes-1" },
      { id: "mm::m1", upstreamId: "mm", provider: "MiniMax", protocol: "anthropic", model: "MiniMax-M4" },
      { id: "ds::d1", upstreamId: "ds", provider: "DeepSeek", protocol: "openai", model: "deepseek-flash" },
      { id: "blocked::b1", upstreamId: "blocked", provider: "Down", protocol: "openai", model: "down-1", blocked: "unavailable" },
    ];
    const picked = selectDefaultPoolModels(multi, 4);
    expect(picked).toEqual([
      { upstreamId: "mimo", model: "mimo-1" },
      { upstreamId: "agnes", model: "agnes-1" },
      { upstreamId: "mm", model: "MiniMax-M4" },
      { upstreamId: "ds", model: "deepseek-flash" },
    ]);
  });

  it("hard-excludes image/video/audio/embedding generation models from defaults and all 5 auto roles", () => {
    const mixed: PoolModelOption[] = [
      { id: "agnes::agnes-image-2.1-flash", upstreamId: "agnes", provider: "Agnes AI", protocol: "openai", model: "agnes-image-2.1-flash", supportsImages: true },
      { id: "agnes::agnes-video-v2.0", upstreamId: "agnes", provider: "Agnes AI", protocol: "openai", model: "agnes-video-v2.0", supportsImages: true },
      { id: "agnes::agnes-2.5-flash", upstreamId: "agnes", provider: "Agnes AI", protocol: "openai", model: "agnes-2.5-flash", supportsImages: true },
    ];
    expect(selectDefaultPoolModels(mixed, 6)).toEqual([
      { upstreamId: "agnes", model: "agnes-2.5-flash" },
    ]);
    const candidates = buildPoolCandidates(
      mixed,
      mixed.map((c) => ({ upstreamId: c.upstreamId, model: c.model })),
      [],
      [],
      false,
    );
    const resolved = new Map(resolveRoleAssignments(candidates).map((r) => [r.role, r]));
    for (const role of ["docs", "frontend", "code", "review", "vision"] as const) {
      expect(resolved.get(role)?.candidates).toEqual([apiResourceRef("agnes", "agnes-2.5-flash")]);
    }
  });
});


it('requires selected live models, pauses a backup-only lane and keeps explicit failover', () => {
  const config = {enabledModels:[{upstreamId:'gone', model:'gone'}],enabledAgents:['codex' as const],capabilities:['code','patch','vision'],limit:7,adaptive:true};
  for (const c of [config,{...config,enabledModels:[]}]) {
    expect(poolPlan(catalog,agents,c,false).candidates).toEqual([]);
    expect(selectCliBackingModel('code',[],catalog,true)).toBeUndefined();
  }
  const models = [{...catalog[3]!,supportsImages:false}];
  const authorized = {...config,enabledModels:models};
  const backup = apiResourceRef(models[0]!.upstreamId, models[0]!.model);
  const plan = poolPlan(models,agents,authorized,true);
  expect(plan.candidates.map(r=>r.ref)).toEqual([backup]);
  expect(plan.eligible('vision',true)).toEqual([]);
  const paused = {mode:'manual' as const,backup};
  expect(normalizePool({...authorized,roleAssignments:{code:paused}}).capabilities).toEqual(['vision']);
  const lane = (primary?:string) => resolveRoleAssignments(plan.candidates,{code:{...paused,primary}})[2]!.candidates;
  expect(lane()).toEqual([]);
  expect(lane('api:missing::gone')).toEqual([backup]);
});


it("shares hard vision eligibility while honoring manual order among actual multimodal models", () => {
  const extra: PoolModelOption = {
    id: "demo::custom-multimodal", upstreamId: "demo", provider: "Fixture",
    protocol: "openai", model: "custom-multimodal", supportsImages: true,
  };
  const models = [...catalog, extra];
  const config = {enabledModels: models, enabledAgents: ["codex" as const],
    capabilities: ["vision"], limit: 7, adaptive: true};
  const textPrimary = apiResourceRef("mimo", "mimo-v2.6-pro");
  const textBackup = apiResourceRef("ds", "deepseek-flash");
  const preferred = apiResourceRef("mm", "MiniMax-M4");
  const manualFirst = apiResourceRef("demo", extra.model);
  const auto = poolPlan(models, agents, config, false);
  expect(auto.eligible("vision", false).map(c => c.ref)).toEqual([preferred, manualFirst]);
  expect(auto.eligible("vision", true).map(c => c.ref)).toEqual([preferred, manualFirst]);
  expect(auto.resolvedRoles[4]?.candidates).toEqual([preferred, manualFirst]);
  const vision = (primary: typeof preferred, backup: typeof preferred) =>
    poolPlan(models, agents, {...config, roleAssignments: {vision: {mode: "manual", primary, backup}}}, false)
      .resolvedRoles[4]?.candidates;
  expect(vision(textPrimary, textBackup)).toEqual([]);
  expect(vision(textPrimary, preferred)).toEqual([preferred]);
  expect(vision(manualFirst, textBackup)).toEqual([manualFirst]);
  expect(vision(manualFirst, preferred)).toEqual([manualFirst, preferred]);
});

it("excludes blocked catalog models from automatic roles and CLI backing selection", () => {
  const blocked = catalog.map(item => item.upstreamId === "mm"
    ? { ...item, blocked: "exhausted" as const } : item);
  const config = {
    enabledModels: blocked.map(c => ({ upstreamId: c.upstreamId, model: c.model })),
    enabledAgents: [], capabilities: ["frontend"], limit: 7, adaptive: true,
  };
  const plan = poolPlan(blocked, agents, config, false);
  const frontend = plan.resolvedRoles.find(role => role.role === "frontend")?.candidates ?? [];
  expect(frontend).not.toContain(apiResourceRef("mm", "MiniMax-M4"));
  expect(frontend).toEqual([apiResourceRef("ds", "deepseek-v4-pro")]);
  expect(selectCliBackingModel("frontend", blocked)?.upstreamId).toBe("ds");
  expect(selectCliBackingModel("frontend", blocked.map(item => ({ ...item, blocked: "exhausted" as const })))).toBeUndefined();
});
