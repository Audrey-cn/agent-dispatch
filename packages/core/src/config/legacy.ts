// Read-only identifiers for authenticated imports and replay of owned snapshots.
// New connections and exports always use the current identifiers.
export const oldBundleVersion = "mirage-config-v1";
export const oldProvider = { id: "mirage", name: "Mirage" };
export const historicalCatalogPrefix = "claude-sonnet-mirage-";
export function providerTemplate(historical?: boolean) {
  return historical ? oldProvider : { id: "dispatch", name: "Dispatch" };
}
export const oldRecoverySuffix = ".mirage-recovery";
