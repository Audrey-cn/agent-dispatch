import type { RoutesConfig } from "../types.js";

// The renderer only gets masked settings. Only named targets can pin a provider.
type SelectedProvider = { upstreamId?: string; model?: string };
export type ProviderBindings = {
  search?: { geminiUpstreamId?: string; geminiModel?: string };
  image?: SelectedProvider;
  fast?: SelectedProvider;
  subagents?: { browser?: SelectedProvider; research?: SelectedProvider };
};

export interface ProviderReference {
  kind: "primary" | "backup" | "relay" | "executor" | "vision" | "frontend" | "custom" |
    "globalVision" | "globalFailure" | "search" | "image" | "fast" | "browser" | "research";
  slot?: string;
  role?: string;
  model?: string;
}

export function providerReferences(id: string, routes: RoutesConfig, bindings?: ProviderBindings | null) {
  const uses: ProviderReference[] = [];
  function add(kind: ProviderReference["kind"], target?: SelectedProvider, slot?: string, role?: string) {
    if (target?.upstreamId === id) uses.push({ kind, slot, role, model: target.model });
  }
  for (const slot of routes.slots) {
    const name = slot.displayName && slot.displayName !== slot.slotId
      ? slot.displayName + " (" + slot.slotId + ")" : slot.slotId;
    slot.targets.forEach((target, index) => add(index ? "backup" : "primary", target, name));
    add("relay", slot.visionFallback, name);
    add("executor", slot.synergy?.executorTarget, name);
    add("vision", slot.synergy?.visionTarget, name);
    for (const role of slot.synergy?.auxiliaryRoles ?? []) {
      add(role.kind, role.target, name, role.label || role.id);
    }
  }
  const { fallbacks } = routes;
  add("globalVision", fallbacks?.vision);
  add("globalFailure", fallbacks?.failure);
  add("search", { upstreamId: bindings?.search?.geminiUpstreamId, model: bindings?.search?.geminiModel });
  add("image", bindings?.image);
  add("fast", bindings?.fast);
  add("browser", bindings?.subagents?.browser);
  add("research", bindings?.subagents?.research);
  return uses;
}

export class ProviderInUse extends Error {
  constructor(readonly references: ProviderReference[]) {
    super("Provider is still referenced");
  }
}
