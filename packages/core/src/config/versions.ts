import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { atomicWrite, isMissing, jsonText, object } from "./atomic.js";
import { decrypt, encrypt, SyncConflict } from "./secure-sync.js";
import { importRevision } from "../router/import-plan.js";
import type { BridgeStore } from "../router/store.js";
import type { CapabilitySidecarStore } from "../capabilities/sidecars-store.js";

const pattern =
  /^(\d{13})-(routes|upstreams|import|extensions|preferences|manual|daily|restore)-[a-f0-9-]{36}\.sealed$/;
const preferences = {
  autoTakeoverOnLaunch: false,
  systemNotifications: true,
  autoCheckUpdates: true,
  autoDownload: true,
};
type Kind = "routes" | "upstreams" | "import" | "extensions" | "preferences" | "manual" | "daily" | "restore";
interface Settings {
  keep: number;
  interval: number;
}
function valid(t: Settings) {
  return [0, 5, 10, 20, 50].includes(t.keep) && [0, 6, 24, 168].includes(t.interval);
}
function diff<T>(before: T[], after: T[], id: (r: T) => string, label: (r: T) => string) {
  const old = new Map(before.map((item, i) => [id(item), { item, i }]));
  const ids = new Set(after.map(id));
  return {
    added: after.filter((x) => !old.has(id(x))).map(label),
    replaced: after
      .filter((x, i) => {
        const v = old.get(id(x));
        return v && (v.i !== i || !isDeepStrictEqual(v.item, x));
      })
      .map(label),
    deleted: before.filter((x) => !ids.has(id(x))).map(label),
  };
}
export class ConfigVersions {
  private dir: string;
  private key: Buffer;
  private options: Settings = { keep: 10, interval: 24 };
  private timer?: NodeJS.Timeout;
  private restoring = false;
  private settings: string;
  constructor(
    private readonly store: BridgeStore,
    private readonly extensions: CapabilitySidecarStore,
    key: string,
  ) {
    this.dir = join(store.dataDir, "versions");
    this.key = Buffer.from(key, "hex");
    this.settings = join(this.dir, "retention.json");
    if (existsSync(this.settings)) {
      const options = JSON.parse(readFileSync(this.settings, "utf8"));
      if (!valid(options)) throw Error("Invalid retention");
      this.options = options;
    }
  }
  private prefs() {
    const prefs: Record<string, unknown> = {};
    try {
      Object.assign(
        prefs,
        object(JSON.parse(readFileSync(join(this.store.dataDir, "desktop-prefs.json"), "utf8"))),
      );
    } catch (e) {
      if (!isMissing(e)) throw e;
    }
    return prefs;
  }
  private current() {
    const prefs = this.prefs();
    return {
      routes: this.store.getRoutes(),
      upstreams: this.store.getUpstreams(),
      extensions: this.extensions.get(),
      preferences: Object.fromEntries(
        Object.entries(preferences).map(([k, d]) => [k, typeof prefs[k] === "boolean" ? prefs[k] : d]),
      ),
    };
  }
  private ids() {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((name) => pattern.test(name))
      .sort()
      .reverse();
  }
  list() {
    return {
      ...this.options,
      items: this.ids().map((id) => ({
        id,
        createdAt: new Date(Number(id.slice(0, 13))).toISOString(),
        kind: id.split("-")[1],
      })),
    };
  }
  configure(keep: number, interval: number) {
    if (!valid({ keep, interval })) throw Error("Invalid retention");
    atomicWrite(this.settings, jsonText({ keep, interval }));
    this.options = { keep, interval };
    this.trim();
  }
  private trim() {
    for (const old of this.ids().slice(this.options.keep)) rmSync(join(this.dir, old), { force: true });
  }
  capture(kind: Kind) {
    if (this.restoring || this.options.keep === 0) return;
    const config = this.current();
    const latest = Number(this.ids()[0]?.slice(0, 13) ?? 0);
    const id = Math.max(Date.now(), latest + 1) + "-" + kind + "-" + randomUUID() + ".sealed";
    atomicWrite(join(this.dir, id), encrypt(config, this.key, id), true);
    this.trim();
    return id;
  }
  tick() {
    if (!this.options.keep || !this.options.interval) return;
    const latest = Number(this.ids()[0]?.slice(0, 13) ?? 0);
    if (
      Date.now() - latest >= this.options.interval * 3600000 &&
      (this.store.getUpstreams().upstreams.length || this.store.getRoutes().slots.length)
    )
      this.capture("daily");
  }
  start() {
    if (this.timer) return;
    const tick = () => {
      try {
        this.tick();
      } catch {
        console.warn("Could not create scheduled Dispatch snapshot");
      }
    };
    tick();
    this.timer = setInterval(tick, 60000);
    this.timer.unref();
  }
  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }
  private read(id: string) {
    if (typeof id !== "string" || !pattern.test(id)) throw Error("Invalid version");
    return decrypt(readFileSync(join(this.dir, id), "utf8"), this.key, id) as ReturnType<
      ConfigVersions["current"]
    >;
  }
  preview(id: string) {
    // Undefined optional fields disappear in the sealed JSON. Compare the same representation.
    const from: ReturnType<ConfigVersions["current"]> = JSON.parse(JSON.stringify(this.current())),
      to = this.read(id);
    return {
      revision: importRevision([id, from]),
      upstreams: diff(
        from.upstreams.upstreams,
        to.upstreams.upstreams,
        (x) => x.id,
        (x) => x.name,
      ),
      slots: diff(
        from.routes.slots,
        to.routes.slots,
        (x) => x.slotId,
        (x) => x.displayName,
      ),
      defaultChanged: from.routes.defaultSlotId !== to.routes.defaultSlotId,
      ...(!isDeepStrictEqual(from.routes.fallbacks,to.routes.fallbacks) && {fallbacksChanged:true}),
      extensions: !isDeepStrictEqual(from.extensions, to.extensions),
      preferences: Object.keys(preferences).filter((k) => from.preferences[k] !== to.preferences[k]),
    };
  }
  restore(id: string, revision: string) {
    const config = this.read(id);
    if (importRevision([id, this.current()]) !== revision) throw new SyncConflict("Configuration changed");
    const prefs = { ...this.prefs(), ...config.preferences };
    // A snapshot captured before reminders were merged into automatic checks
    // can still contain the retired field.
    delete prefs.updateReminders;
    const { next, routing } = this.store.prepareBundle(config.upstreams, config.routes);
    this.capture("restore");
    this.restoring = true;
    try {
      this.store.restoreLocal(next, routing, config.extensions, prefs);
      this.extensions.reload();
    } finally {
      this.restoring = false;
    }
  }
}
