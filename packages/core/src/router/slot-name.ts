import type { ModelSlot } from "../types.js";

type NamedSlot = Pick<ModelSlot, "displayName" | "nameMode" | "kind" | "synergy">;
const groupPrefix = "Orchestrator · ";

// Legacy slots stored just the resolved label. Treat only an exact previous
// default as automatic, and pin any other name before changing destinations.
export function slotNameForModel(
  slot: NamedSlot, previousModel: string, nextModel: string,
): Pick<NamedSlot, "displayName" | "nameMode"> {
  const name = slot.displayName.trim();
  const previous = previousModel.trim();
  const group = slot.kind === "orchestrator" || slot.synergy?.enabled;
  const prefixed = group && name === groupPrefix + previous;
  if (name && (slot.nameMode === "custom" || (name !== previous && !prefixed))) {
    return { displayName: slot.displayName, nameMode: "custom" };
  }
  // Upgraded single slots keep their original unprefixed naming convention.
  const prefix = group && (!name || prefixed) ? groupPrefix : "";
  return { displayName: nextModel.trim() ? prefix + nextModel.trim() : "", nameMode: undefined };
}

export function editedSlotName(displayName: string): Pick<NamedSlot, "displayName" | "nameMode"> {
  return { displayName, nameMode: displayName.trim() ? "custom" : undefined };
}
