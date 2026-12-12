import { createHmac, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { UpstreamError } from "../adapters/shared.js";
import { object } from "../config/atomic.js";
import { type BridgeStore, maskedUrl, validateUpstreamUrl } from "./store.js";

// Revision tokens cover local secrets without returning a reusable hash of them.
const revisionKey = randomBytes(32);
export function importRevision(value: unknown): string {
  return createHmac("sha256", revisionKey).update(JSON.stringify(value)).digest("hex");
}

export function configImportRevision(store: BridgeStore): string {
  return importRevision([store.getUpstreams(), store.getRoutes()]);
}

function compare<T>(before: T[], after: T[], id: (item: T) => string, name: (item: T) => string) {
  const old = new Set(before.map(id));
  const current = new Set(after.map(id));
  const retained = before.filter(item => current.has(id(item)));
  const row = (item: T) => ({ id: id(item), name: name(item) });
  const added = after.filter(item => !old.has(id(item))).map(row);
  const replaced = after.filter(item => old.has(id(item)))
    .filter((item, i) => !isDeepStrictEqual(retained[i], item)).map(row);
  const deleted = before.filter(item => !current.has(id(item))).map(row);
  return { added, replaced, deleted };
}

export function planConfigImport(store: BridgeStore, bundle: Record<string, unknown>) {
  if (bundle.version !== 1) throw new Error("Unsupported config bundle version");
  if (bundle.upstreams === undefined && bundle.routes === undefined) throw new Error("Empty import");
  const revision = configImportRevision(store);
  if (bundle.expectedRevision !== undefined && bundle.expectedRevision !== revision) {
    throw new UpstreamError(409, "Configuration changed. Preview again.");
  }
  const current = store.getUpstreams().upstreams;
  const routes = store.getRoutes();
  let imported;
  if (bundle.upstreams !== undefined) {
    if (!Array.isArray(bundle.upstreams)) throw new Error("Invalid upstreams in bundle");
    const incoming = bundle.upstreams.map(entry => {
      const raw = object(entry);
      const old = current.find(u => u.id === raw.id);
      const baseUrl = validateUpstreamUrl(raw.baseUrl);
      const sameOrigin = old && new URL(old.baseUrl).origin === baseUrl.origin;
      // Redacted bundles never assert knowledge of a local credential.
      const profile = { ...raw };
      if (bundle.preserveLocal === true) {
        delete profile.apiKey;
        delete profile.apiKeys;
        profile.networkMode = old?.networkMode;
        profile.baseUrl = maskedUrl(String(raw.baseUrl));
        const headerNames = new Set(Object.keys(object(raw.customHeaders ?? {})));
        if (sameOrigin) for (const name of Object.keys(old.customHeaders ?? {})) headerNames.add(name);
        profile.customHeaders = Object.fromEntries([...headerNames].map(name => [name, "********"]));
        if (sameOrigin && old.baseUrl.split("?")[0] === String(profile.baseUrl).split("?")[0]) {
          if (new URL(old.baseUrl).search) profile.baseUrl = maskedUrl(old.baseUrl);
        }
      }
      if (sameOrigin && raw.apiKeyMasked !== undefined && !profile.apiKey) delete profile.apiKey;
      return profile;
    });
    imported = { version: 1, upstreams: incoming };
  }
  const { next, routing } = store.prepareBundle(imported, bundle.routes, true);
  const preview = {
    revision,
    upstreams: compare(current, next.upstreams, u => u.id, u => u.name),
    slots: compare(routes.slots, routing.slots, s => s.slotId, s => s.displayName),
    defaultSlotId: routing.defaultSlotId,
    previousDefaultSlotId: routes.defaultSlotId,
    pending: next.upstreams.flatMap(u => u.repair ? [{ id: u.id, name: u.name, missing: u.repair }] : []),
  };
  return { imported, preview };
}
