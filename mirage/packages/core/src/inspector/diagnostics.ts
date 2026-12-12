import type { CapabilitySidecarStore } from "../capabilities/sidecars-store.js";
import type { ConfigTakeoverManager } from "../config/takeover.js";
import type { CapabilityStore } from "../inspector/capabilities.js";
import type { ErrorLogStore } from "../inspector/error-log.js";
import type { UpstreamCircuitBreaker } from "../router/circuit-breaker.js";
import type { UpstreamKeyPool } from "../router/key-pool.js";
import { fetchUpstreamModels } from "../router/models-discovery.js";
import type { BridgeStore } from "../router/store.js";
import { executeWithFailover, getAuxiliaryRoles } from "../router/topology.js";
import type { GenAIRequestBody, InspectorRecord, TopologyContext, UpstreamProfile } from "../types.js";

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
    return (h === "127.0.0.1" || h === "localhost" || h === "::1") && u.port === "11434";
  } catch {
    return false;
  }
}

export async function runGlobalDiagnostics(deps: {
  store: BridgeStore;
  takeover: ConfigTakeoverManager;
  circuitBreaker: UpstreamCircuitBreaker;
  keyPool: UpstreamKeyPool;
  capabilities: CapabilityStore;
  errorLogs: ErrorLogStore;
  sidecars?: CapabilitySidecarStore;
  signal: AbortSignal;
  deepProbe?: boolean;
}): Promise<GlobalDiagnosticsReport> {
  const started = performance.now();
  const deepProbe = deps.deepProbe === true;
  const items: DiagnosticItem[] = [];

  const { upstreams } = deps.store.getUpstreams();
  const routes = deps.store.getRoutes();
  const enabledUpstreams = upstreams.filter(u => u.enabled);
  const caps = deps.capabilities.list();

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
        detailZh: "检测到外部工具改写了 config.json，当前未指向 Mirage 本地网关。",
        detailEn: "External tool modified config.json; it no longer points to Mirage.",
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
          : tk.gatewayEnabled ? "已配置第三方网关，当前未由 Mirage 接管。" : "未配置活动网关。",
        detailEn: tk.status === "bridged"
          ? `Bridged to ${tk.bridgeUrl} with ${tk.backups.length} snapshot(s).`
          : tk.gatewayEnabled ? "External gateway configured." : "No active gateway configured.",
      });
    }
  } catch (err) {
    items.push({
      id: "env-protected",
      category: "environment",
      severity: "ok",
      titleZh: "主配置保护锁已开启（安全沙盒模式）",
      titleEn: "Real config protection active",
      detailZh: err instanceof Error ? err.message : "Protected mode active",
      detailEn: err instanceof Error ? err.message : "Protected mode active",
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

  for (const u of enabledUpstreams) {
    if (!u.apiKey && !u.apiKeys?.length && !isOllamaLocal(u.baseUrl)) {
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
      if (slot.synergy?.enabled) {
        const visionRole = getAuxiliaryRoles(slot.synergy).find(r => r.kind === "vision");
        if (visionRole) {
          const cap = caps.find(c => c.upstreamId === visionRole.target.upstreamId && c.model === visionRole.target.model);
          if (cap && !cap.supportsImages) {
            items.push({
              id: `topo-vision-mismatch-${slot.slotId}`,
              category: "topology",
              severity: "warn",
              titleZh: `协同编排「${slot.displayName}」的视觉位实测不支持图片`,
              titleEn: `Orchestrator "${slot.displayName}" vision role does not support images`,
              detailZh: `视觉辅助位模型 ${visionRole.target.model} 实测未通过视觉体检，建议更换为多模态模型。`,
              detailEn: `Auxiliary vision model ${visionRole.target.model} failed image capability check.`,
              action: { kind: "navigate", page: "orchestrator", labelZh: "去调整编排 →", labelEn: "Adjust Orchestrator →" },
            });
          }
        }
      }
    }
  }

  // ── 3b. Native Capability Sidecars (Web Search & Image) ──
  if (deps.sidecars) {
    const eff = deps.sidecars.getEffectiveStatus(upstreams);
    items.push({
      id: "cap-web-search",
      category: "environment",
      severity: eff.search.activeTier === "off" ? "warn" : "ok",
      titleZh: `联网搜索承接：${eff.search.activeLabel}`,
      titleEn: `Web Search Sidecar: ${eff.search.activeTier}`,
      detailZh: eff.search.activeTier === "bing-rss"
        ? "当前使用大陆直连免 Key 兜底（Bing 中文 RSS），可开箱使用；在「路由映射 → 能力增强」配置免费 Tavily 或 Gemini 通道可升级高精度引用。"
        : eff.search.activeTier === "off"
          ? "联网搜索承接已关闭，非 Gemini 槽位调用 search_web 将无法联网。"
          : "非 Gemini 槽位调用 search_web 时将自动分流并合成标准引用卡片。",
      detailEn: eff.search.activeTier === "bing-rss"
        ? "Zero-key Bing CN RSS fallback active; configure Tavily or Gemini for higher precision."
        : "Automatic web search grounding is ready for non-Gemini slots.",
      ...(eff.search.activeTier === "off" || eff.search.activeTier === "bing-rss"
        ? { action: { kind: "navigate" as const, page: "capabilities" as const, labelZh: "能力增强设置 →", labelEn: "Capability Settings →" } }
        : {}),
    });
    items.push({
      id: "cap-image-sidecar",
      category: "environment",
      severity: eff.image.ready ? "ok" : "warn",
      titleZh: `图片生成承接：${eff.image.activeLabel}`,
      titleEn: `Image Sidecar: ${eff.image.ready ? "ready" : "soft-degraded"}`,
      detailZh: eff.image.ready
        ? `已就绪，遇到生图请求将自动分流至 ${eff.image.resolvedUpstreamName} (${eff.image.resolvedModel})。`
        : "当前未绑定生图通道，遇到生图请求时将返回友好软降级提示（不会报错崩溃）。",
      detailEn: eff.image.ready
        ? `Ready via ${eff.image.resolvedUpstreamName} (${eff.image.resolvedModel}).`
        : "No image upstream configured; image requests gracefully soft-degrade without errors.",
      ...(!eff.image.ready
        ? { action: { kind: "navigate" as const, page: "capabilities" as const, labelZh: "去绑定生图 →", labelEn: "Configure Image →" } }
        : {}),
    });
  }

  // ── 4. Network & Outbound Proxy Handshake (0 Token, concurrent /models probe) ──
  await Promise.all(enabledUpstreams.map(async (u: UpstreamProfile) => {
    try {
      const res = await fetchUpstreamModels(u, deps.signal);
      if (res.networkAdvice?.recommended && res.networkAdvice.recommended !== (u.networkMode ?? "auto")) {
        const adv = res.networkAdvice;
        const rec = adv.recommended;
        items.push({
          id: `net-advice-${u.id}`,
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
          detailZh: res.error || "无法连接上游端点，请检查接口地址、密钥或出站网络模式。",
          detailEn: res.error || "Failed to reach upstream endpoint.",
          latencyMs: Math.round(res.latencyMs),
          action: { kind: "navigate", page: "upstreams", upstreamId: u.id, labelZh: "去检查配置 →", labelEn: "Inspect Provider →" },
        });
      }
    } catch (err) {
      items.push({
        id: `net-err-${u.id}`,
        category: "network",
        severity: "error",
        titleZh: `供应商「${u.name}」握手失败`,
        titleEn: `Provider "${u.name}" error`,
        detailZh: err instanceof Error ? err.message : String(err),
        detailEn: err instanceof Error ? err.message : String(err),
        action: { kind: "navigate", page: "upstreams", upstreamId: u.id, labelZh: "去检查配置 →", labelEn: "Inspect Provider →" },
      });
    }
  }));

  // ── 5. Optional Deep Slot Inference Handshake (tiny maxOutputTokens=8, opt-in) ──
  if (deepProbe && routes.slots.length > 0) {
    const enabledMap = new Map(enabledUpstreams.map(u => [u.id, u]));
    await Promise.all(routes.slots.map(async slot => {
      const primary = slot.targets.find(t => enabledMap.has(t.upstreamId));
      if (!primary) return;
      const upstream = enabledMap.get(primary.upstreamId)!;
      const body: GenAIRequestBody = {
        contents: [{ role: "user", parts: [{ text: "Reply OK." }] }],
        generationConfig: { maxOutputTokens: 8 },
      };
      const ctx: TopologyContext = {
        requestId: `diag-${slot.slotId}`,
        slotId: slot.slotId,
        isStream: false,
        body,
        slot,
        signal: deps.signal,
        audits: [],
      };
      const t0 = performance.now();
      const attempts: InspectorRecord["failoverAttempts"] = [];
      try {
        await executeWithFailover(
          ctx,
          { targets: [{ upstream, model: primary.model || upstream.defaultModel || slot.slotId }], transformedBody: body },
          { attempts, maxTransientRetries: 0, onFirstChunk() {}, async writeSse() {} },
        );
        const ms = Math.round(performance.now() - t0);
        items.push({
          id: `deep-ok-${slot.slotId}`,
          category: "deep_probe",
          severity: "ok",
          titleZh: `槽位「${slot.displayName || slot.slotId}」真实推理通过`,
          titleEn: `Slot "${slot.displayName || slot.slotId}" live inference OK`,
          detailZh: `模型 ${primary.model || slot.slotId} 响应正常 (${ms}ms)。`,
          detailEn: `Model ${primary.model || slot.slotId} responded cleanly (${ms}ms).`,
          latencyMs: ms,
        });
      } catch (err) {
        const ms = Math.round(performance.now() - t0);
        items.push({
          id: `deep-fail-${slot.slotId}`,
          category: "deep_probe",
          severity: "error",
          titleZh: `槽位「${slot.displayName || slot.slotId}」推理握手失败`,
          titleEn: `Slot "${slot.displayName || slot.slotId}" inference failed`,
          detailZh: `${primary.model || slot.slotId}：${err instanceof Error ? err.message : String(err)}`,
          detailEn: `${primary.model || slot.slotId}: ${err instanceof Error ? err.message : String(err)}`,
          latencyMs: ms,
          action: { kind: "navigate", page: slot.kind === "orchestrator" ? "orchestrator" : "routing", labelZh: "去调整槽位 →", labelEn: "Fix Slot →" },
        });
      }
    }));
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
