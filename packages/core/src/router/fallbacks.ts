import type { ModelSlot, RoutesConfig, RouteTarget } from "../types.js";
import { parseModelEffort } from "../sanitizer/effort.js";

export type Fallbacks = NonNullable<RoutesConfig["fallbacks"]>;
export interface RouteEvidence {
  endpoint: string;
  model: string;
  images?: boolean;
  verified?: boolean;
  omitsImages?: boolean;
}

// A reader is on standby while the primary accepts images. Older explicit
// relays protected unverified primaries, so keep them until a positive check.
export function nativeFirst(slot: ModelSlot, evidence: boolean | undefined) {
  return slot.kind !== "orchestrator" && !slot.synergy?.enabled && slot.supportsImages &&
    evidence !== false && (!slot.visionFallback || evidence === true);
}

// Keep policy pure so UI, tests, model catalogs and execution agree. Never store
// the expanded routes: changing a global default must also remove its old effect.
export function resolveDefaults(slot: ModelSlot, defaults: Fallbacks | undefined,
  lookup: (target: RouteTarget) => RouteEvidence | undefined): Fallbacks {
  if (!defaults || slot.kind === "orchestrator" || slot.synergy?.enabled || !slot.targets[0]) return {};
  const main = lookup(slot.targets[0]);
  if (!main) return {};
  const distinct = (target: RouteTarget) => {
    const other = lookup(target);
    if (!other || !other.model) return;
    const sameService = target.upstreamId === slot.targets[0]!.upstreamId ||
      main.endpoint.replace(/\/+$/, "") === other.endpoint.replace(/\/+$/, "");
    if (sameService && parseModelEffort(other.model).slotId === parseModelEffort(main.model).slotId) return;
    return other;
  };
  const { vision, failure } = defaults;
  const result: Fallbacks = {};
  if (vision && slot.inheritVision !== false && !slot.visionFallback &&
      !main.omitsImages && (slot.supportsImages || main.images !== true)) {
    const relay = distinct(vision);
    if (relay?.verified && !relay.omitsImages) result.vision = vision;
  }
  if (failure && slot.inheritFailure !== false && slot.targets.length === 1 && distinct(failure)) {
    result.failure = failure;
  }
  return result;
}
