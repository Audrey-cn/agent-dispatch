import { createHmac, randomBytes } from "node:crypto";

// Revision tokens cover local secrets without returning a reusable hash of them.
const revisionKey = randomBytes(32);
export function importRevision(value: unknown): string {
  return createHmac("sha256", revisionKey).update(JSON.stringify(value)).digest("hex");
}
