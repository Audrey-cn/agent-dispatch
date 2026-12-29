/**
 * Core protocol, routing, sanitization, topology, and inspection contracts for Dispatch (dispatch).
 * Zero Electron / UI dependencies — strictly pure Node ESM + TypeScript.
 */

export type UpstreamProtocol = "openai" | "openai-responses" | "anthropic" | "google-native";
export type NetworkMode = "auto" | "direct" | "system-proxy";

export interface SanitizerFlags {
  /** Strip nullable / propertyOrdering / $schema, lowercase JSON Schema types, fix missing properties/items */
  sanitizeSchema: boolean;
  /** Split inline <think>...</think> tags emitted in content into thought: true parts */
  extractInlineThinkTags: boolean;
  /** Normalize consecutive same-role messages and strip empty assistant ghosts */
  normalizeRoleSequence: boolean;
  /** Clamp requested maxOutputTokens to maxOutputTokensCap */
  maxOutputTokensCap?: number;
  /** Retry without stream_options if upstream rejects include_usage with HTTP 400 */
  adaptiveStreamOptions: boolean;
  /** If upstream does not support vision, replace inlineData images with safe text placeholders */
  downgradeImagesToText: boolean;
  /** Salvage truncated/dirty streaming tool_calls arguments JSON */
  salvageMalformedToolJson: boolean;
  /** Automatically inject Anthropic prompt cache breakpoints (auto-downgrades on 400) */
  autoPromptCaching: boolean;
  /** Max recent images to keep in multi-turn history (older images pruned to text placeholder; 0 = unlimited). Default: 4 */
  maxHistoryImages?: number;
  /** Max chars for earlier (non-latest) historical tool outputs before head+tail folding (0 = unlimited). Default: 16000 */
  maxHistoryToolChars?: number;
  /**
   * How to handle historical thought: true parts on OpenAI-compatible upstreams:
   * - "auto" (default): pass back aggregated `reasoning_content` when thought parts exist (and "" when tool_calls exist in thinking mode) — required by DeepSeek/Kimi/MiniMax multi-turn tool calling
   * - "always": always include `reasoning_content` on assistant turns with tool_calls
   * - "strip": strip historical thought parts (for strict legacy OpenAI endpoints that reject reasoning_content)
   */
  preserveReasoningContent: "auto" | "always" | "strip";
  /** Omit sampling params known to conflict with certain reasoning endpoints */
  omitParams?: Array<"temperature" | "top_p" | "stop">;
}

export const DEFAULT_SANITIZER_FLAGS: SanitizerFlags = {
  sanitizeSchema: true,
  extractInlineThinkTags: true,
  normalizeRoleSequence: true,
  adaptiveStreamOptions: true,
  downgradeImagesToText: false,
  salvageMalformedToolJson: true,
  autoPromptCaching: true,
  maxHistoryImages: 4,
  preserveReasoningContent: "auto",
};

/** Per-model settings supplied by an explicit import or the provider's catalog.
 * Hints initialize new slots only. They never count as verified capabilities. */
export interface ModelHint {
  maxTokens?: number;
  maxOutputTokens?: number;
  supportsThinking?: boolean;
  supportsImages?: boolean;
  efforts?: ThinkingEffort[];
  defaultEffort?: ThinkingEffort;
}

export interface UpstreamProfile {
  /** Missing credential fields. An empty list means ready to verify, still disabled. */
  repair?: string[];
  /** Explicit opt-in for unauthenticated loopback services. */
  allowUnauthenticated?: boolean;
  /** Stable source identities retained when merging accounts into a key pool. */
  importSources?: string[];
  id: string;
  name: string;
  protocol: UpstreamProtocol;
  baseUrl: string;
  /** Stored securely in local vault; NEVER serialized unmasked to inspector/admin responses */
  apiKey: string;
  /** Optional multi-key quota pool (same provider). Rotates on 429/401/402/403. */
  apiKeys?: string[];
  /** Optional default upstream model ID if not overridden by route target */
  defaultModel?: string;
  /** Models enrolled/enabled by the user under this provider (feeds slot & orchestrator dropdowns) */
  enabledModels?: string[];
  modelHints?: Record<string, ModelHint>;
  /** Optional custom headers to inject on outbound requests */
  customHeaders?: Record<string, string>;
  /** Anthropic version header override (default: 2023-06-01) */
  anthropicVersion?: string;
  /** First progress timeout in ms. Default 30000, or 60000 for high-effort tool requests. */
  ttfbTimeoutMs?: number;
  /** Stream idle timeout in ms (0 to disable). Default 35000, 60000 or 120000 by profile. */
  streamIdleTimeoutMs?: number;
  /** Max pure-thinking chars before triggering Thought-to-Answer Continuation rescue (0 to disable). Default: 28000. */
  maxThoughtChars?: number;
  /** Opt into task-aware limits on pure thinking before any output. */
  thoughtPolicy?: "responsive";
  continuationMode?: "conservative" | "quick" | "adaptive" | "off";
  /** Outbound transport mode: auto (default), direct (bypass proxy), or system-proxy (use OS/env proxy without TUN) */
  networkMode?: NetworkMode;
  sanitizer: SanitizerFlags;
  enabled: boolean;
}

export type MaskedUpstreamProfile = Omit<UpstreamProfile, "apiKey" | "apiKeys"> & {
  apiKeyMasked: string;
  hasApiKey: boolean;
  apiKeyCount: number;
};

export interface RouteTarget {
  upstreamId: string;
  /** Upstream model ID to send to provider (falls back to upstream.defaultModel or slotId) */
  model: string;
  /** Optional per-target maxOutputTokens cap override */
  maxOutputTokensCap?: number;
}

export type ThinkingEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface EffortVariantSpec {
  effort: ThinkingEffort;
  label?: string;
  thinkingLevel?: string;
  thinkingBudget?: number;
}

export type AuxiliaryRoleKind = "executor" | "vision" | "frontend" | "custom";

export interface AuxiliaryRole {
  id: string;
  kind: AuxiliaryRoleKind;
  label?: string;
  target: RouteTarget;
  /** Keywords or file extensions for custom roles, or an override for frontend roles. Entries may be comma-separated. */
  matchKeywords?: string[];
  /** Image history to consider for vision roles. Defaults to the latest turn. */
  visionScope?: "latest" | "any";
  /** For vision roles: "route" hands the turn to the vision model; "relay" converts images to structured text and feeds back to primary orchestrator. */
  visionMode?: "route" | "relay";
}

export interface SlotSynergyConfig {
  enabled: boolean;
  executorTarget?: RouteTarget;
  visionTarget?: RouteTarget;
  visionScope?: "latest" | "any";
  auxiliaryRoles?: AuxiliaryRole[];
}

/**
 * Dynamic Model Slot exposed to Antigravity (~/.gemini/config/config.json).
 * Slots are NOT hardcoded — users and future topology presets can define any Slot[].
 * Enforces language_server hard invariant: maxTokens >= 2 * maxOutputTokens.
 */
export interface ModelSlot {
  nameMode?: "custom";
  inheritVision?: boolean;
  inheritFailure?: boolean;
  slotId: string;
  displayName: string;
  /** "slot" = standard model slot; "orchestrator" = multi-model Orchestrator synergy entry */
  kind?: "slot" | "orchestrator";
  /** Derive maxTokens from the models in this group whenever routing changes. */
  autoContext?: boolean;
  maxTokens: number;
  maxOutputTokens: number;
  /** Native image support of the primary, independent of visual relay. */
  supportsImages: boolean;
  /** Single-slot, latest-turn image relay. Never authorizes full-turn handoff. */
  visionFallback?: RouteTarget;
  supportsThinking?: boolean;
  thinkingBudget?: number;
  thinkingLevel?: string;
  /** Optional virtual variants expanded into models.list[] (e.g. slot@effort-low). */
  effortVariants?: EffortVariantSpec[];
  /** Default client entry when explicitly provided in an imported template. */
  defaultEffort?: ThinkingEffort;
  /** Primary target + ordered failover chain (tried sequentially on 429/5xx/TTFB timeout before first chunk) */
  targets: RouteTarget[];
  synergy?: SlotSynergyConfig;
  /** Reserved extension point for future Local Capability Topology (e.g. vision-sidecar, hybrid-router) */
  topologyId?: string;
}

export interface RoutesConfig {
  fallbacks?: { vision?: RouteTarget; failure?: RouteTarget };
  version: 1;
  defaultSlotId: string;
  slots: ModelSlot[];
}

export interface UpstreamsConfig {
  version: 1;
  upstreams: UpstreamProfile[];
}

// ---------------------------------------------------------------------------
// Google GenAI v1beta wire types (subset relevant to Antigravity Desktop/CLI)
// ---------------------------------------------------------------------------

export interface GenAIInlineData {
  mimeType: string;
  data: string;
  displayName?: string;
}

export interface GenAIFileData {
  mimeType?: string;
  fileUri: string;
  displayName?: string;
}

export interface GenAIFunctionCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

export interface GenAIFunctionResponse {
  id?: string;
  name: string;
  response: unknown;
  parts?: GenAIPart[];
}

export interface GenAIPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: GenAIInlineData;
  fileData?: GenAIFileData;
  functionCall?: GenAIFunctionCall;
  functionResponse?: GenAIFunctionResponse;
}

export interface GenAIContent {
  role?: "user" | "model" | "system" | string;
  parts: GenAIPart[];
}

export interface GenAIFunctionDeclaration {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface GenAITool {
  functionDeclarations?: GenAIFunctionDeclaration[];
  googleSearch?: Record<string, unknown>;
  googleSearchRetrieval?: Record<string, unknown>;
  urlContext?: Record<string, unknown>;
  codeExecution?: Record<string, unknown>;
}

export interface GenAIToolConfig {
  functionCallingConfig?: {
    mode?: "AUTO" | "ANY" | "NONE" | "MODE_UNSPECIFIED" | string;
    allowedFunctionNames?: string[];
  };
}

export interface GenAIGenerationConfig {
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stopSequences?: string[];
  responseModalities?: string[];
  responseMimeType?: string;
  responseSchema?: Record<string, unknown>;
  thinkingConfig?: {
    thinkingBudget?: number;
    thinkingLevel?: string;
    includeThoughts?: boolean;
    /** Preserves Anthropic adaptive/disabled thinking across inbound -> outbound translation. */
    thinkingMode?: "enabled" | "adaptive" | "disabled";
  };
}

export interface GenAIRequestBody {
  systemInstruction?: { parts?: GenAIPart[] };
  system_instruction?: { parts?: GenAIPart[] };
  contents?: GenAIContent[];
  tools?: GenAITool[];
  toolConfig?: GenAIToolConfig;
  generationConfig?: GenAIGenerationConfig;
  [key: string]: unknown;
}

export interface GenAIUsageMetadata {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
  cachedContentTokenCount?: number;
  cacheCreationInputTokenCount?: number;
  thoughtsTokenCount?: number;
}

export interface GenAIGroundingMetadata {
  webSearchQueries?: string[];
  groundingChunks?: Array<{
    web?: {
      uri: string;
      title: string;
    };
  }>;
  groundingSupports?: Array<{
    segment?: { startIndex?: number; endIndex?: number; text?: string };
    groundingChunkIndices?: number[];
  }>;
}

export interface GenAIStreamFrame {
  candidates?: Array<{
    content?: {
      role: "model";
      parts: GenAIPart[];
    };
    finishReason?: "STOP" | "MAX_TOKENS" | "SAFETY" | "OTHER" | string;
    groundingMetadata?: GenAIGroundingMetadata;
    index: number;
  }>;
  usageMetadata?: GenAIUsageMetadata;
  error?: {
    code: number;
    message: string;
    status?: string;
  };
}

// ---------------------------------------------------------------------------
// Sanitizer Audit & Live Inspector
// ---------------------------------------------------------------------------

export interface ContinuationTrace {
  trigger: "thought_time" | "thought_limit" | "repetition_loop" | "max_tokens";
  action: "quick" | "limited" | "stop" | "handoff";
  outcome: "answer" | "tool" | "incomplete" | "cancelled" | "failed";
  elapsedMs: number;
  extra: number;
  usageComplete: boolean;
  chars: number;
  tools: number;
}

export interface SanitizerAuditEvent {
  delivery?: { upstreamId: string; model: string; role: string; sent: number; omitted: number };
  cached?: boolean;
  continuation?: ContinuationTrace;
  rule:
    | "schema_cleanup"
    | "schema_int64_coerced"
    | "thinking_effort_mapped"
    | "role_normalized"
    | "tool_id_mapped"
    | "max_tokens_clamped"
    | "stream_options_downgraded"
    | "think_tag_extracted"
    | "tool_json_salvaged"
    | "tool_arg_coerced"
    | "image_downgraded"
    | "google_bearer_stripped"
    | "google_unsigned_tool"
    | "google_tool_attachment_text"
    | "synergy_routed"
    | "global_failover"
    | "backup_unavailable"
    | "global_vision"
    | "failover_triggered"
    | "rate_limited"
    | "rate_limit_skipped"
    | "transient_retry"
    | "circuit_breaker_skipped"
    | "prompt_cache_injected"
    | "prompt_cache_downgraded"
    | "image_delivery"
    | "image_rejected"
    | "vision_relay_failed"
    | "image_blocked"
    | "image_route_skipped"
    | "vision_relayed"
    | "key_rotated"
    | "history_images_pruned"
    | "history_images_omitted"
    | "context_overflow_failover"
    | "context_overflow_compacted"
    | "response_control_filtered"
    | "tool_arguments_missing"
    | "wait_extended"
    | "replay_blocked"
    | "tool_arguments_retry"
    | "desktop_handoff"
    | "continuation_stopped"
    | "thinking_runaway_rescued"
    | "web_search_unavailable"
    | "web_search_routed"
    | "web_search_synthesized"
    | "image_sidecar_routed"
    | "image_sidecar_unconfigured"
    | "attachment_downgraded"
    | "pdf_document_mapped"
    | "tool_config_mapped"
    | "structured_output_mapped"
    | "url_context_fetched"
    | "history_tool_output_folded"
    | "fast_tier_routed"
    | "subagent_routed";
  detail: string;
  count?: number;
}

export interface TaskContinuity {
  id: string;
  state: "handoff" | "tool" | "answer" | "stalled" | "blocked" | "unconfirmed" | "incomplete";
  interruptions: number;
  resumed: number;
  receipts: number;
  /** Delta relative to the last request of this desktop task. */
  newReceipts?: number;
  blocked: number;
  tokens: number;
  usageComplete: boolean;
}

export interface StreamMetrics {
  billing?: import("./inspector/usage-budget-types.js").UsageCall[];
  /** Delay advised at the time a 429 was returned, not a live countdown. */
  retryAfterSeconds?: number;
  /** The current request ends with a tool result. History is not counted. */
  hasToolResult?: boolean;
  responseState?: "answer" | "tool" | "incomplete";
  firstOutputMs?: number;
  thinkingMs?: number;
  maxIdleMs?: number;
}

export interface InspectorRecord extends StreamMetrics {
  clientKeyId?: string;
  clientName?: string;
  continuity?: TaskContinuity;
  id: string;
  timestamp: string;
  slotId: string;
  upstreamId: string;
  upstreamName: string;
  protocol: UpstreamProtocol;
  targetModel: string;
  isStream: boolean;
  statusCode: number;
  ttfbMs?: number;
  totalMs: number;
  hasImages: boolean;
  imageCount: number;
  toolCount: number;
  usage?: GenAIUsageMetadata;
  sanitizations: SanitizerAuditEvent[];
  failoverAttempts: Array<{
    upstreamId: string;
    model: string;
    statusCode?: number;
    error: string;
  }>;
  errorMessage?: string;
  /** Redacted & size-capped summary for Live Inspector */
  inboundSummary?: Record<string, unknown>;
  outboundSummary?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Local Capability Topology Extension Interface (MVP = DirectSlotPipeline)
// ---------------------------------------------------------------------------

export interface TopologyContext {
  imageCapability?: (upstream: UpstreamProfile, model: string) => boolean | undefined;
  observeImagePost?: (upstream: UpstreamProfile, model: string) => { reject(): boolean } | undefined;
  visionScopeKey?: string;
  beforeVisionRelay?: (primary: ResolvedExecutionPlan["targets"][number]) => Promise<void>;
  onVisionAttempt?: (target: ResolvedExecutionPlan["targets"][number]) => void;
  meter?: import("./inspector/usage-budget-types.js").UsageMeter;
  requestId: string;
  slotId: string;
  /** Parsed virtual effort suffix from modelId (e.g. "deepseek-flash@effort-high" -> "high"). */
  effort?: ThinkingEffort;
  isStream: boolean;
  /** True for countTokens preflight requests; side-effecting sidecars (like vision relay) must be skipped. */
  countTokens?: boolean;
  body: GenAIRequestBody;
  slot?: ModelSlot;
  signal: AbortSignal;
  audits: SanitizerAuditEvent[];
}

export interface ResolvedExecutionPlan {
  localImageEstimate?: boolean;
  targets: Array<{
    billingRole?: string;
    backup?: boolean;
    globalBackup?: boolean;
    upstream: UpstreamProfile;
    model: string;
    maxOutputTokensCap?: number;
  }>;
  transformedBody: GenAIRequestBody;
}

/**
 * Extension point for future Local Capability Topology (e.g. Vision-to-Text Sidecar,
 * Planner+Executor split, Cost/Health-aware multi-provider graphs).
 */
export interface TopologyPipeline {
  readonly id: string;
  readonly name: string;
  resolve(
    ctx: TopologyContext,
    getUpstream: (id: string) => UpstreamProfile | undefined,
  ): Promise<ResolvedExecutionPlan>;
}

// ---------------------------------------------------------------------------
// Config Takeover & Coexistence
// ---------------------------------------------------------------------------

export type TakeoverStatus = "unmanaged" | "bridged" | "external_drift" | "missing";

export interface ConfigBackupEntry {
  filename: string;
  path: string;
  createdAt: string;
  sha256: string;
  isBaseline: boolean;
  summary?: {
    mode: "official" | "bridged" | "external";
    modelCount: number;
    gatewayUrl?: string;
  };
}

export interface TakeoverStateReport {
  canRestorePreservingEdits?: boolean;
  unownedBridge?: boolean;
  preserveOnRestore?: boolean;
  status: TakeoverStatus;
  configPath: string;
  configExists: boolean;
  currentSha256?: string;
  gatewayEnabled?: boolean;
  configInvalid?: boolean;
  currentGatewayUrl?: string;
  currentWireProtocol?: string;
  bridgeUrl: string;
  ccSwitchDetected: boolean;
  ccSwitchAgyMode?: string;
  backups: ConfigBackupEntry[];
}
