import { describe, expect, it } from "vitest";
import {
  apiResourceRef,
  buildPoolCandidates,
  cliResourceRef,
  resolveRoleAssignments,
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
});
