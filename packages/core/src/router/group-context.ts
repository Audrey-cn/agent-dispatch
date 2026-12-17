import type { AuxiliaryRole, ModelSlot, SlotSynergyConfig, UpstreamProfile } from "../types.js";
import { lookupModelDefaults, modelHint } from "./model-defaults.js";

export const UNKNOWN_CONTEXT = 65_536;
export const LEGACY_CONTEXT = 65_536;
export const LEGACY_OUTPUT = 8_192;

export function getAuxiliaryRoles(synergy?: SlotSynergyConfig): AuxiliaryRole[] {
  if (!synergy) return [];
  if (synergy.auxiliaryRoles) return synergy.auxiliaryRoles;
  const roles: AuxiliaryRole[] = [];
  if (synergy.visionTarget) {
    roles.push({ id: "vision", kind: "vision", target: synergy.visionTarget, visionScope: synergy.visionScope ?? "any" });
  }
  if (synergy.executorTarget) {
    roles.push({ id: "executor", kind: "executor", target: synergy.executorTarget });
  }
  return roles;
}

type Provider = Pick<UpstreamProfile, "id" | "defaultModel" | "modelHints">;

export function contextMembers(slot: ModelSlot, upstreams: Provider[]) {
  const members = [
    ...slot.targets.map((target, index) => ({ target, role: index ? "backup" : "primary" })),
    ...getAuxiliaryRoles(slot.synergy).map(role => ({ target: role.target, role: role.kind })),
  ];
  return members.map(({ target, role }) => {
    const upstream = upstreams.find(u => u.id === target.upstreamId);
    const model = target.model || upstream?.defaultModel || slot.slotId;
    const defaults = lookupModelDefaults(model, upstream);
    return { model, role, matched: defaults.matched, maxTokens: defaults.matched ? defaults.maxTokens : UNKNOWN_CONTEXT };
  });
}

export function automaticContext(slot: ModelSlot, upstreams: Provider[]) {
  const members = contextMembers(slot, upstreams);
  return members.length ? Math.min(...members.map(m => m.maxTokens)) : slot.maxTokens;
}

// Do not inflate a small provider window to satisfy the client invariant.
// This may lower an automatic group's output ceiling, but never increases it.
export function automaticOutput(slot: ModelSlot, upstreams: Provider[], context: number) {
  const primary = slot.targets[0];
  const provider = upstreams.find(p => p.id === primary?.upstreamId);
  const hint = modelHint(provider, primary?.model || provider?.defaultModel || slot.slotId);
  return Math.min(slot.maxOutputTokens, Math.floor(context / 2), hint?.maxOutputTokens ?? Infinity);
}
