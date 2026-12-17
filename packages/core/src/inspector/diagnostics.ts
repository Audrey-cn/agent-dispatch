import { UpstreamError } from "../adapters/shared.js";
import type { CapabilitySidecarStore } from "../capabilities/sidecars-store.js";
import type { ConfigTakeoverManager } from "../config/takeover.js";
import type { CapabilityStore } from "../inspector/capabilities.js";
import type { ErrorLogStore } from "../inspector/error-log.js";
import type { UpstreamCircuitBreaker } from "../router/circuit-breaker.js";
import { keysOfUpstream, type UpstreamKeyPool } from "../router/key-pool.js";
import { fetchUpstreamModels } from "../router/models-discovery.js";
import { importRevision } from "../router/revision.js";
import type { BridgeStore } from "../router/store.js";
import { executeWithFailover, getAuxiliaryRoles, resolveRouteTarget } from "../router/topology.js";
import type { GenAIRequestBody, GenAIStreamFrame, ModelSlot, TopologyContext, UpstreamProfile } from "../types.js";
import { BudgetDeclined, type UsageBudgetStore } from "./usage-budget.js";

export type DiagnosticSeverity = "error" | "warn" | "ok";
export type DiagnosticCategory = "environment" | "network" | "credentials" | "topology" | "deep_probe";

export interface DiagnosticAction {
  kind:
    | "reapply_takeover"
    | "reset_circuit"
    | "apply_network_mode"
    | "navigate";
  labelZh: string;
  labelEn: string;
  page?: "upstreams" | "routing" | "orchestrator" | "capabilities" | "inspector" | "settings";
  upstreamId?: string;
  networkMode?: "direct" | "system-proxy";
}

export interface DiagnosticItem {
  id: string;
  category: DiagnosticCategory;
  severity: DiagnosticSeverity;
  titleZh: string;
  titleEn: string;
  detailZh: string;
  detailEn: string;
  latencyMs?: number;
  action?: DiagnosticAction;
  network?: { id: string; name: string; revision: string; networkMode: NonNullable<UpstreamProfile["networkMode"]> };
}

export interface GlobalDiagnosticsReport {
  checkedAt: string;
  durationMs: number;
  deepProbe: boolean;
  summary: { errors: number; warnings: number; ok: number };
  items: DiagnosticItem[];
}

function isOllamaLocal(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    const h = u.hostname.toLowerCase();
    return (h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]") && u.port === "11434";
  } catch {
    return false;
  }
}

interface DiagnosticsDeps {
  store: BridgeStore;
  takeover: ConfigTakeoverManager;
  circuitBreaker: UpstreamCircuitBreaker;
  keyPool: UpstreamKeyPool;
  capabilities: CapabilityStore;
  errorLogs: ErrorLogStore;
  usageBudget: UsageBudgetStore;
  sidecars?: CapabilitySidecarStore;
  signal: AbortSignal;
  deepProbe?: boolean;
}

const running = new WeakMap<BridgeStore, Map<string, Promise<GlobalDiagnosticsReport>>>();

function configRevision(store: BridgeStore) {
  return importRevision([store.getUpstreams(), store.getRoutes()]);
}

// Join duplicate clicks even across windows, never across gateway instances,
// configuration revisions, or different permissions to make billable calls.
export function runGlobalDiagnostics(deps: DiagnosticsDeps): Promise<GlobalDiagnosticsReport> {
  const revision = configRevision(deps.store);
  const key = revision + (deps.deepProbe === true ? ":deep" : ":basic");
  const active = running.get(deps.store) ?? new Map<string, Promise<GlobalDiagnosticsReport>>();
  running.set(deps.store, active);
  const current = active.get(key);
  if (current) return current;
  const task = collectDiagnostics(deps, revision).finally(() => active.delete(key));
  active.set(key, task);
  return task;
}

type ProbeOutcome = Pick<DiagnosticItem, "severity" | "detailZh" | "detailEn" | "latencyMs">;

async function probePrimary(
  deps: DiagnosticsDeps, slot: ModelSlot, target: NonNullable<ReturnType<typeof resolveRouteTarget>>, keyIndex: number,
): Promise<ProbeOutcome> {
  const { upstream, model } = target;
  if (deps.keyPool.remainingMs(upstream, model, upstream.apiKey) ||
      deps.keyPool.getStickyAlerts().some(a => a.upstreamId === upstream.id && a.keyIndex === keyIndex)) {
    return {
      severity: "warn", detailZh: model + " 当前密钥受限，本次未发起推理。",
      detailEn: model + " was skipped because the selected key is unavailable.",
    };
  }
  const cap = Math.min(upstream.protocol === "openai-responses" ? 16 : 8, slot.maxOutputTokens,
    target.maxOutputTokensCap ?? Infinity, upstream.sanitizer.maxOutputTokensCap ?? Infinity);
  const body: GenAIRequestBody = {
    contents: [{ role: "user", parts: [{ text: "Reply OK." }] }],
    generationConfig: { maxOutputTokens: cap },
  };
  // Use one preselected key. A model-specific probe denial must not quarantine
  // the user's credential, move the rotation cursor or clear live traffic alerts.
  const charge = deps.usageBudget.meter(slot.slotId, cap, []);
  let attempted = false;
  const ctx: TopologyContext = {
    requestId: "diag-" + slot.slotId, slotId: slot.slotId, slot, isStream: false, body, audits: [],
    signal: AbortSignal.any([deps.signal, AbortSignal.timeout(15_000)]),
    meter: (provider, request, limit) => {
      if (attempted || !limit || limit > cap) throw new UpstreamError(409, "Diagnostic POST limit exceeded");
      attempted = true;
      return charge({ ...provider, keyIndex }, request, limit);
    },
  };
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const result = await executeWithFailover(
      ctx,
      { targets: [{ ...target, billingRole: "probe:direct", maxOutputTokensCap: cap }], transformedBody: body },
      { attempts: [], singlePost: true, onFirstChunk() {}, async writeSse() {} },
    );
    const candidate = (result.response as GenAIStreamFrame | undefined)?.candidates?.[0];
    const text = candidate?.content?.parts?.some(part => !part.thought && part.text?.trim());
    const latencyMs = elapsed();
    if (!text || candidate?.finishReason === "SAFETY") {
      // Some reasoning models spend the whole small allowance before visible
      // text. Acknowledge the response without claiming a validated answer.
      const limited = candidate?.finishReason === "MAX_TOKENS" ||
        (candidate?.finishReason !== "SAFETY" && candidate?.content?.parts?.some(part => part.thought));
      return {
        severity: limited ? "ok" : "warn", latencyMs,
        detailZh: model + " 已响应，未验证正文。为节省额度，未继续请求。",
        detailEn: model + " responded without verified text. No further request was made.",
      };
    }
    return {
      severity: "ok", latencyMs,
      detailZh: `模型 ${model} 响应正常（${latencyMs}ms）。`,
      detailEn: `Model ${model} responded in ${latencyMs}ms.`,
    };
  } catch (err) {
    // A report can outlive this session. Never persist upstream response bodies.
    const status = err instanceof UpstreamError ? " (HTTP " + err.statusCode + ")" : "";
    if (err instanceof BudgetDeclined) return {
      severity: "warn", latencyMs: elapsed(),
      detailZh: model + " 因预算或余额限制跳过，请检查用量设置。",
      detailEn: model + " was skipped by the usage policy. Review the budget and balance.",
    };
    return {
      severity: "error", latencyMs: elapsed(),
      detailZh: model + (ctx.signal.aborted ? " 探测超时或已取消。" : " 请求失败" + status + "。"),
      detailEn: model + (ctx.signal.aborted ? " timed out or was cancelled." : " request failed" + status + "."),
    };
  }
}

async function collectDiagnostics(deps: DiagnosticsDeps, revision: string): Promise<GlobalDiagnosticsReport> {
  const started = performance.now();
  const deepProbe = deps.deepProbe === true;
  const items: DiagnosticItem[] = [];

  const { upstreams } = deps.store.getUpstreams();
  const routes = deps.store.getRoutes();
  const enabledUpstreams = upstreams.filter(u => u.enabled);

  // ── 1. Environment & Takeover Health (0 Token, <10ms) ──
  try {
    const tk = deps.takeover.status();
    if (tk.configInvalid) {
      items.push({
        id: "env-invalid", category: "environment", severity: "error",
        titleZh: "Antigravity 配置文件损坏", titleEn: "Invalid Antigravity configuration",
        detailZh: "请修复 JSON 或恢复可用备份。", detailEn: "Repair the JSON or restore a backup.",
        action: { kind: "navigate", page: "settings", labelZh: "查看备份", labelEn: "View backups" },
      });
    } else if (tk.status === "external_drift") {
      items.push({
        id: "env-drift",
        category: "environment",
        severity: "warn",
        titleZh: "Antigravity 配置发生外部漂移",
        titleEn: "Antigravity config drifted externally",
        detailZh: "检测到外部工具改写了 config.json，当前未指向 Dispatch 本地网关。",
        detailEn: "External tool modified config.json; it no longer points to Dispatch.",
        action: { kind: "reapply_takeover", labelZh: "一键重新接管", labelEn: "Re-apply Bridge" },
      });
    } else if (tk.status === "bridged" && tk.ccSwitchDetected && tk.ccSwitchAgyMode && tk.ccSwitchAgyMode !== "direct") {
      items.push({
        id: "env-cc-conflict",
        category: "environment",
        severity: "warn",
        titleZh: "检测到 CC Switch 同时管理 Antigravity",
        titleEn: "CC Switch also manages Antigravity",
        detailZh: `本机 CC Switch 当前处于 ${tk.ccSwitchAgyMode} 模式，建议避免双端同时改写 config.json。`,
        detailEn: `Local CC Switch is in ${tk.ccSwitchAgyMode} mode; avoid dual writes to config.json.`,
        action: { kind: "navigate", page: "settings", labelZh: "查看配置备份", labelEn: "View Backups" },
      });
    } else {
      items.push({
        id: "env-ok",
        category: "environment",
        severity: "ok",
        titleZh: tk.status === "bridged" ? "Antigravity 接管状态正常" : "本机环境与原配置完好",
        titleEn: tk.status === "bridged" ? "Antigravity bridge active" : "Local environment healthy",
        detailZh: tk.status === "bridged"
          ? `已桥接至 ${tk.bridgeUrl}，共有 ${tk.backups.length} 份安全快照。`
          : tk.gatewayEnabled ? "已配置第三方网关，当前未由 Dispatch 接管。" : "未配置活动网关。",
        detailEn: tk.status === "bridged"
          ? `Bridged to ${tk.bridgeUrl} with ${tk.backups.length} snapshot(s).`
          : tk.gatewayEnabled ? "External gateway configured." : "No active gateway configured.",
      });
    }
  } catch {
    items.push({
      id: "env-protected",
      category: "environment",
      severity: "ok",
      titleZh: "主配置保护锁已开启（安全沙盒模式）",
      titleEn: "Real config protection active",
      detailZh: "未读取真实客户端配置。",
      detailEn: "Live client configuration was not read.",
    });
  }

  // ── 2. Credentials, Circuits & Key Pool Health (0 Token) ──
  const openCircuits = deps.circuitBreaker.snapshot();
  for (const cb of openCircuits) {
    const up = upstreams.find(u => u.id === cb.upstreamId);
    const sec = Math.max(1, Math.ceil(cb.remainingCooldownMs / 1000));
    items.push({
      id: `cb-${cb.upstreamId}`,
      category: "credentials",
      severity: "warn",
      titleZh: `供应商「${up?.name ?? cb.upstreamId}」处于熔断冷却中`,
      titleEn: `Provider "${up?.name ?? cb.upstreamId}" circuit is ${cb.state}`,
      detailZh: `连续失败 ${cb.consecutiveFailures} 次，剩余冷却 ${sec}s。`,
      detailEn: `${cb.consecutiveFailures} consecutive failures, ${sec}s cooldown remaining.`,
      action: { kind: "reset_circuit", upstreamId: cb.upstreamId, labelZh: "一键复位熔断", labelEn: "Reset Circuit" },
    });
  }

  const keyAlerts = deps.keyPool.getStickyAlerts();
  for (const alert of keyAlerts) {
    const up = upstreams.find(u => u.id === alert.upstreamId);
    const isExhausted = alert.status === "exhausted";
    items.push({
      id: `key-${alert.upstreamId}-${alert.keyIndex}`,
      category: "credentials",
      severity: "error",
      titleZh: `「${up?.name ?? alert.upstreamId}」Key #${alert.keyIndex + 1} ${isExhausted ? "额度耗尽" : "鉴权失效"} (HTTP ${alert.statusCode})`,
      titleEn: `"${up?.name ?? alert.upstreamId}" Key #${alert.keyIndex + 1} ${alert.status} (HTTP ${alert.statusCode})`,
      detailZh: `脱敏密钥 ${alert.keyMasked} 已被标记跳过，请及时更换或充值。`,
      detailEn: `Masked key ${alert.keyMasked} is quarantined; replace or top up.`,
      action: { kind: "navigate", page: "upstreams", upstreamId: alert.upstreamId, labelZh: "前往更换 Key →", labelEn: "Replace Key →" },
    });
  }

  const probeProviders = new Map<string, { profile: UpstreamProfile; keyIndex: number }>();
  for (const u of enabledUpstreams) {
    const keys = keysOfUpstream(u);
    const keyIndex = keys.findIndex((_, index) => !keyAlerts.some(a => a.upstreamId === u.id && a.keyIndex === index));
    if (keyIndex >= 0 || (!keys.length && (u.allowUnauthenticated || isOllamaLocal(u.baseUrl)))) {
      probeProviders.set(u.id, { profile: { ...u, apiKey: keys[keyIndex] ?? "" }, keyIndex: Math.max(0, keyIndex) });
    } else if (!keys.length) {
      items.push({
        id: `missing-key-${u.id}`,
        category: "credentials",
        severity: "error",
        titleZh: `供应商「${u.name}」未填写 API Key`,
        titleEn: `Provider "${u.name}" is missing an API key`,
        detailZh: "该供应商已启用但未配置密钥，发起请求将触发 401 鉴权失败。",
        detailEn: "Enabled provider has no API key configured.",
        action: { kind: "navigate", page: "upstreams", upstreamId: u.id, labelZh: "去补充密钥 →", labelEn: "Add Key →" },
      });
    }
  }

  // ── 3. Topology & Slot Integrity (0 Token) ──
  if (!enabledUpstreams.length) {
    items.push({
      id: "topo-no-upstreams",
      category: "topology",
      severity: "warn",
      titleZh: "尚未启用任何上游供应商",
      titleEn: "No enabled providers",
      detailZh: "请先添加或通过「导入」快速录入至少一个可用供应商。",
      detailEn: "Add or import at least one enabled provider first.",
      action: { kind: "navigate", page: "upstreams", labelZh: "去添加供应商 →", labelEn: "Add Provider →" },
    });
  }
  for (const [role, target] of Object.entries(routes.fallbacks ?? {})) {
    if (!target) continue;
    const provider = enabledUpstreams.find(u => u.id === target.upstreamId);
    if (provider && (role !== "vision" || (!provider.sanitizer.downgradeImagesToText &&
        deps.capabilities.positiveImageEvidence(provider, target.model) === "verified"))) continue;
    items.push({
      id: "global-" + role, category: "topology", severity: "warn",
      titleZh: role === "vision" ? "全局识图代读尚不可用" : "全局故障备援尚不可用",
      titleEn: role === "vision" ? "Global reader unavailable" : "Global backup unavailable",
      detailZh: "请检查 " + target.model + " 的供应商状态" + (role === "vision" ? "并重新验证识图能力。" : "。"),
      detailEn: "Check provider settings for " + target.model + (role === "vision" ? " and verify vision again." : "."),
      action: { kind:"navigate", page:"capabilities", labelZh:"检查兜底设置", labelEn:"Review defaults" },
    });
  }
  if (!routes.slots.length) {
    items.push({
      id: "topo-no-slots",
      category: "topology",
      severity: "warn",
      titleZh: "尚未配置任何模型槽位",
      titleEn: "No model slots configured",
      detailZh: "添加模型槽位后，Antigravity 与 /v1/models 才能看到并调用你的模型。",
      detailEn: "Add at least one slot so Antigravity and /v1/models expose models.",
      action: { kind: "navigate", page: "routing", labelZh: "去配置槽位 →", labelEn: "Configure Slots →" },
    });
  } else {
    const enabledIds = new Set(enabledUpstreams.map(u => u.id));
    for (const slot of routes.slots) {
      const hasLiveTarget = slot.targets.some(t => enabledIds.has(t.upstreamId));
      if (!hasLiveTarget) {
        items.push({
          id: `topo-dead-${slot.slotId}`,
          category: "topology",
          severity: "error",
          titleZh: `槽位「${slot.displayName || slot.slotId}」无可用上游`,
          titleEn: `Slot "${slot.displayName || slot.slotId}" has no enabled upstream`,
          detailZh: "其绑定的供应商已被禁用或删除，调用此槽位将直接失败。",
          detailEn: "Bound provider is disabled or missing.",
          action: { kind: "navigate", page: slot.kind === "orchestrator" ? "orchestrator" : "routing", labelZh: "去修复槽位 →", labelEn: "Fix Slot →" },
        });
      }
      if (hasLiveTarget && slot.targets[0] && !enabledIds.has(slot.targets[0].upstreamId)) {
        items.push({
          id: "topo-disabled-primary-" + slot.slotId, category: "topology", severity: "warn",
          titleZh: "「" + slot.displayName + "」主供应商未启用",
          titleEn: "Primary provider disabled for " + slot.displayName,
          detailZh: "请检查主供应商。体检不会调用备援模型。",
          detailEn: "Check the primary provider. Diagnostics never call backup models.",
          action: { kind: "navigate", page: slot.kind === "orchestrator" ? "orchestrator" : "routing",
            labelZh: "检查槽位", labelEn: "Inspect Slot" },
        });
      }
      const vision = slot.visionFallback ? [slot.visionFallback] : slot.synergy?.enabled
        ? getAuxiliaryRoles(slot.synergy).filter(r => r.kind === "vision").map(r => r.target) : [];
      for (const [index, target] of vision.entries()) {
        const upstream = enabledUpstreams.find(u => u.id === target.upstreamId);
        const model = target.model || upstream?.defaultModel || slot.slotId;
        if (upstream && !upstream.sanitizer.downgradeImagesToText &&
            deps.capabilities.imageCapability(upstream, model) !== false) continue;
        items.push({
          id: "topo-vision-mismatch-" + slot.slotId + (index ? "-" + index : ""),
          category: "topology",
          severity: "warn",
          titleZh: "「" + slot.displayName + "」的视觉模型不可用",
          titleEn: "Vision unavailable for " + slot.displayName,
          detailZh: "请检查 " + model + " 的供应商、图片占位设置和原生识图能力。",
          detailEn: "Check the provider, image placeholders and native image support for " + model + ".",
          action: { kind: "navigate", page: slot.visionFallback ? "routing" : "orchestrator", labelZh: "调整模型 →", labelEn: "Edit model →" },
        });
      }
    }
  }

  // ── 3b. Native Capability Sidecars (Web Search & Image) ──
  if (deps.sidecars) {
    const eff = deps.sidecars.getEffectiveStatus(upstreams);
    const { activeTier } = eff.search;
    const missing = activeTier === "unconfigured";
    const followsModel = activeTier === "native-auto";
    items.push({
      id: "cap-web-search",
      category: "environment",
      severity: missing ? "warn" : "ok",
      titleZh: `联网搜索 · ${eff.search.activeLabel}`,
      titleEn: "Web search · " + (followsModel ? "Follow main model" : activeTier === "gemini-reuse" ? "Gemini" : activeTier),
      detailZh: missing ? "已选服务缺少有效供应商、模型或凭据。请前往「扩展能力 → 联网搜索」补全。"
        : followsModel ? "仅使用当前模型的原生搜索。需要其他服务时，请在扩展能力中指定。"
        : activeTier === "off" ? "网关搜索已关闭。客户端自带的搜索工具不受影响。"
        : "已指定搜索服务。搜索可能消耗该服务额度，失败后不会改用其他服务。",
      detailEn: missing ? "Check the provider, model and credentials under Capabilities → Web search."
        : followsModel ? "Use only the current model’s native search. Choose another service in Extensions if needed."
        : activeTier === "off" ? "Gateway search is off. Client-run tools are unaffected."
        : "The configured service may charge for searches. No other service is used on failure.",
      ...(missing || followsModel
        ? { action: { kind: "navigate" as const, page: "capabilities" as const, labelZh: "配置搜索 →", labelEn: "Configure search →" } }
        : {}),
    });
    const imageOff = eff.image.mode === "off";
    const imageMissing = !imageOff && !eff.image.ready;
    items.push({
      id: "cap-image-sidecar",
      category: "environment",
      severity: imageMissing ? "warn" : "ok",
      titleZh: `图片生成 · ${eff.image.activeLabel}`,
      titleEn: "Image generation · " + (imageOff ? "Off" : imageMissing ? "Not configured" :
        eff.image.mode === "custom" ? "Selected provider" : "Automatic selection"),
      detailZh: imageOff ? "生图分流已关闭。网关不会另选供应商生成图片。"
        : imageMissing ? "找不到可用的生图供应商。请选择供应商或关闭生图分流。"
        : "生图请求会使用该供应商的额度。模型是否可用以实际请求为准。",
      detailEn: imageOff ? "The gateway will not route image requests to a separate provider."
        : imageMissing ? "Select an available provider or turn off image routing."
        : `Image requests can use quota on ${eff.image.resolvedUpstreamName} (${eff.image.resolvedModel}).`,
      ...(imageMissing
        ? { action: { kind: "navigate" as const, page: "capabilities" as const, labelZh: "配置生图 →", labelEn: "Configure images →" } }
        : {}),
    });
  }

  // ── 4. Network & Outbound Proxy Handshake (0 Token, concurrent /models probe) ──
  const failedListings = new Set<string>();
  const responding = new Set<string>();
  await Promise.all(enabledUpstreams.map(async (u: UpstreamProfile) => {
    try {
      const network = { id: u.id, name: u.name, revision: importRevision(u), networkMode: u.networkMode ?? "auto" as const };
      const provider = probeProviders.get(u.id);
      if (!provider) return;
      const res = await fetchUpstreamModels(provider.profile, deps.signal, "diagnostics");
      if (!res.ok && !res.unsupportedListing) failedListings.add(u.id);
      if (res.networkAdvice?.recommended && res.networkAdvice.recommended !== (u.networkMode ?? "auto")) {
        const adv = res.networkAdvice;
        const rec = adv.recommended;
        items.push({
          id: `net-advice-${u.id}`,
          network,
          category: "network",
          severity: adv.directOk || adv.proxyOk ? "warn" : "error",
          titleZh: `「${u.name}」建议切换为${rec === "direct" ? "直连模式" : "本机系统代理"}`,
          titleEn: `"${u.name}" recommends switching to ${rec}`,
          detailZh: rec === "direct"
            ? `直连 ${adv.directMs ?? "—"}ms，代理 ${adv.proxyOk ? `${adv.proxyMs}ms` : "不可达"}。`
            : `系统代理 ${adv.proxyMs ?? "—"}ms，直连 ${adv.directOk ? `${adv.directMs}ms` : "不可达"}。`,
          detailEn: `Direct: ${adv.directOk ? `${adv.directMs}ms` : "failed"} vs Proxy: ${adv.proxyOk ? `${adv.proxyMs}ms` : "failed"}.`,
          latencyMs: Math.round(res.latencyMs),
          action: {
            kind: "apply_network_mode",
            upstreamId: u.id,
            networkMode: rec,
            labelZh: rec === "direct" ? "一键切直连" : "一键走代理",
            labelEn: rec === "direct" ? "Use Direct" : "Use Proxy",
          },
        });
      } else if (res.ok || res.unsupportedListing) {
        items.push({
          id: `net-ok-${u.id}`,
          network,
          category: "network",
          severity: "ok",
          titleZh: `供应商「${u.name}」网络握手正常`,
          titleEn: `Provider "${u.name}" reachable`,
          detailZh: res.unsupportedListing
            ? `端点可达 (${Math.round(res.latencyMs)}ms)，该厂商未开放 /models 列表接口。`
            : `端点畅通 (${Math.round(res.latencyMs)}ms)，拉取到 ${res.totalCount} 个模型。`,
          detailEn: res.unsupportedListing
            ? `Reachable (${Math.round(res.latencyMs)}ms); /models listing not supported.`
            : `Reachable (${Math.round(res.latencyMs)}ms), discovered ${res.totalCount} model(s).`,
          latencyMs: Math.round(res.latencyMs),
        });
      } else {
        items.push({
          id: `net-fail-${u.id}`,
          category: "network",
          severity: "error",
          titleZh: `供应商「${u.name}」连接异常`,
          titleEn: `Provider "${u.name}" handshake failed`,
          detailZh: res.listingStatus ? `模型列表请求失败（HTTP ${res.listingStatus}），请检查接口和访问权限。`
            : "无法连接上游端点，请检查接口地址、密钥或出站网络模式。",
          detailEn: res.listingStatus ? `Model list request failed (HTTP ${res.listingStatus}). Check endpoint and access.`
            : "Failed to reach upstream endpoint.",
          latencyMs: Math.round(res.latencyMs),
          action: { kind: "navigate", page: "upstreams", upstreamId: u.id, labelZh: "去检查配置 →", labelEn: "Inspect Provider →" },
        });
      }
    } catch {
      items.push({
        id: `net-err-${u.id}`,
        category: "network",
        severity: "error",
        titleZh: `供应商「${u.name}」握手失败`,
        titleEn: `Provider "${u.name}" error`,
        detailZh: "请检查供应商地址与网络模式。",
        detailEn: "Check the provider URL and network mode.",
        action: { kind: "navigate", page: "upstreams", upstreamId: u.id, labelZh: "去检查配置 →", labelEn: "Inspect Provider →" },
      });
    }
  }));

  // Probe only an explicit primary, never an auxiliary, backup or disabled target.
  if (deepProbe && routes.slots.length > 0 && !deps.signal.aborted) {
    if (configRevision(deps.store) !== revision) {
      items.push({
        id: "deep-stale", category: "deep_probe", severity: "warn",
        titleZh: "配置已变更，跳过推理", titleEn: "Inference skipped after configuration change",
        detailZh: "请重新体检以验证最新配置。", detailEn: "Run diagnostics again for the updated configuration.",
      });
    } else {
      const probes = new Map<string, Promise<ProbeOutcome>>();
      await Promise.all(routes.slots.map(async slot => {
        const primary = slot.targets[0];
        if (!primary) return;
        const provider = probeProviders.get(primary.upstreamId);
        if (!provider) return;
        const target = resolveRouteTarget(primary, slot.slotId, () => provider.profile);
        if (!target) return;
        const key = JSON.stringify([target.upstream.id, target.model]);
        const shared = probes.get(key);
        const request = shared ?? probePrimary(deps, slot, target, provider.keyIndex);
        probes.set(key, request);
        const outcome = await request;
        if (outcome.severity === "ok") responding.add(target.upstream.id);
        const failed = outcome.severity === "error";
        const name = slot.displayName || slot.slotId;
        items.push({
          ...outcome, category: "deep_probe",
          id: "deep-" + (failed ? "fail" : outcome.severity) + "-" + slot.slotId,
          titleZh: "「" + name + "」主模型" + (failed ? "探测失败" : outcome.severity === "ok" ? "已响应" : "未验证"),
          titleEn: "Primary model for " + name + (failed ? " failed" : outcome.severity === "ok" ? " responded" : " unverified"),
          detailZh: (shared ? "复用本轮结果。" : "") + outcome.detailZh,
          detailEn: (shared ? "Shared result. " : "") + outcome.detailEn,
          ...(failed ? { action: { kind: "navigate", page: slot.kind === "orchestrator" ? "orchestrator" : "routing",
            labelZh: "去调整槽位 →", labelEn: "Fix Slot →" } } : {}),
        });
      }));
    }
  }

  // A successful inference is stronger evidence than failed /models and HEAD
  // probes. Keep the catalog issue visible without recommending a route flip.
  for (const item of items) {
    const id = item.action?.upstreamId;
    if (item.category !== "network" || !id || !failedListings.has(id) || !responding.has(id)) continue;
    const name = probeProviders.get(id)!.profile.name;
    item.severity = "warn";
    item.titleZh = "「" + name + "」推理正常，模型列表不可用";
    item.titleEn = "Inference reached " + name + ", but the model list is unavailable";
    if (item.action?.kind === "apply_network_mode") {
      item.id = "net-limited-" + id;
      item.detailZh = "当前链路可用于推理，无需切换网络。";
      item.detailEn = "The current route works for inference. No network change is needed.";
      delete item.action;
    }
  }

  // Sort: errors first -> warnings -> ok
  const rank: Record<DiagnosticSeverity, number> = { error: 0, warn: 1, ok: 2 };
  items.sort((a, b) => rank[a.severity] - rank[b.severity]);

  return {
    checkedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - started),
    deepProbe,
    summary: {
      errors: items.filter(i => i.severity === "error").length,
      warnings: items.filter(i => i.severity === "warn").length,
      ok: items.filter(i => i.severity === "ok").length,
    },
    items,
  };
}
