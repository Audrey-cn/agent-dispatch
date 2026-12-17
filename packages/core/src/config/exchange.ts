import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { BridgeStore } from "../router/store.js";
import { configImportRevision } from "../router/import-plan.js";
import { object } from "./atomic.js";
import { webdav, sealBundle, openBundle, SyncConflict, SyncMissing, type SyncTarget } from "./secure-sync.js";

// Some filesystem-backed servers use inode, second-resolution mtime and size.
// Bind the opaque client revision to the actual ciphertext as well as the
// validator, so an equal-length rewrite cannot silently reuse a client revision.
function remoteRevision(dest: SyncTarget, data: { etag: string; content: string }) {
  const hash = createHash("sha256")
    .update(JSON.stringify([dest.url, dest.user, data.etag]))
    .update(data.content)
    .digest("base64url");
  return `"dispatch-${hash}"`;
}

export async function exchange(store: BridgeStore, value: unknown, sandbox = false) {
  const { action, passphrase, target, etag, envelope } = object(value);
  if (typeof passphrase !== "string" || passphrase.trim().length < 12) throw Error("Invalid passphrase");
  const revision = configImportRevision(store);
  const remote = action === "push" || action === "pull";
  if (remote && sandbox) throw Error("Network sync disabled in preview");
  const dest = remote ? (object(target) as unknown as SyncTarget) : undefined;
  if (action === "export" || action === "push") {
    const upstreams = store.getMaskedUpstreams().upstreams.map(({ networkMode: _network, ...u }) => u);
    const content = await sealBundle(
      { version: 1, exportedAt: new Date().toISOString(), upstreams, routes: store.getRoutes() },
      passphrase,
    );
    if (revision !== configImportRevision(store)) throw new SyncConflict("Local changes");
    if (!dest) return { content };
    if (typeof etag !== "string") throw Error("Missing revision");
    // Do not rely on an unknown DAV server honoring If-None-Match for an
    // already existing object. Only a definite 404 permits a first upload.
    const readRemote = () => webdav(dest).catch((error) => {
      if (!(error instanceof SyncMissing)) throw error;
      if (etag) throw new SyncConflict("Remote file removed");
      return undefined;
    });
    const current = await readRemote();
    if (current) {
      if (remoteRevision(dest, current) !== etag) throw new SyncConflict("Remote changes");
      // Prevent our own same-second edit from reusing the previous validator.
      // The conditional PUT still guards concurrent changes after this read.
      if (Buffer.byteLength(current.content) === Buffer.byteLength(content)) {
        await wait(1050);
        // An independent client could have reused the previous tag during
        // the wait. Check the full revision again immediately before PUT.
        const latest = await readRemote();
        if (!latest || remoteRevision(dest, latest) !== etag) throw new SyncConflict("Remote changes");
      }
    }
    if (revision !== configImportRevision(store)) throw new SyncConflict("Local changes");
    const written = await webdav(dest, { content, etag: current?.etag ?? "" });
    return { etag: remoteRevision(dest, written), changed: revision !== configImportRevision(store) };
  }
  if (action !== "import" && action !== "pull") throw Error("Invalid operation");
  const data = dest ? await webdav(dest) : { content: envelope, etag: undefined };
  if (typeof data.content !== "string") throw Error("Missing content");
  const incoming = object(await openBundle(data.content, passphrase));
  if (incoming.version !== 1 || !Array.isArray(incoming.upstreams) || !incoming.routes)
    throw Error("Invalid bundle");
  if (revision !== configImportRevision(store)) throw new SyncConflict("Local changes");
  return {
    bundle: { version: 1, upstreams: incoming.upstreams, routes: incoming.routes },
    etag: dest && data.etag ? remoteRevision(dest, { content: data.content, etag: data.etag }) : undefined,
    revision,
  };
}
