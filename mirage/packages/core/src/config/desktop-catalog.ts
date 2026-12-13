import { createHash } from "node:crypto";
import { CLAUDE_DESKTOP_LIMIT, supportsClaudeDesktopModel } from "./agent-models.js";
import type { AgentModel } from "./agent-adapter.js";

// A versionless gateway routing alias, never an upstream model or a capability declaration.
// Hash the public ID, not a list index or display name. Old selections must fail when deleted.
const prefix = "claude-sonnet-mirage-";
export function desktopRoute(id: string): string {
  if (supportsClaudeDesktopModel(id) && !id.startsWith(prefix)) return id;
  return prefix + createHash("sha256").update(id).digest("hex").slice(0, 32);
}

export function resolveDesktopRoute(ids: string[], requested: string) {
  if (!requested.startsWith(prefix)) return requested;
  const matches = ids.filter(id => desktopRoute(id) === requested);
  if (matches.length !== 1 || ids.includes(requested)) return;
  return matches[0];
}

export function desktopCatalog(catalog: readonly AgentModel[], preferred: string) {
  // Recreate pre-catalog profiles exactly during pending restore and preference merge.
  if (catalog.every(entry => entry.displayName === undefined)) {
    if (!supportsClaudeDesktopModel(preferred)) throw Error("unsupported");
    return [preferred, ...catalog.map(m => m.model)
      .filter(id => id !== preferred && supportsClaudeDesktopModel(id))];
  }
  if (catalog.length > CLAUDE_DESKTOP_LIMIT) throw Error("unsupported");
  const used = new Set<string>();
  const ids = new Set(catalog.map(entry => entry.model));
  const ordered = [...catalog.filter(e => e.model === preferred), ...catalog.filter(e => e.model !== preferred)];
  return ordered.map(({ model, displayName }) => {
    const name = desktopRoute(model);
    if (used.has(name) || (model !== name && ids.has(name)) || model.startsWith(prefix)) throw Error("conflict");
    used.add(name);
    return { name, labelOverride: displayName?.trim() || model };
  });
}
