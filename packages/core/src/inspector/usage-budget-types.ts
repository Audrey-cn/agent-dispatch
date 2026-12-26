import type { GenAIRequestBody, GenAIUsageMetadata, UpstreamProfile } from "../types.js";

export interface ModelPrice {
  upstreamId: string;
  model: string;
  input: number;
  output: number;
  cached?: number;
}

export interface SlotBudget {
  slotId: string;
  /** Missing = preserve unrestricted legacy behavior. Empty = no fallback pool. */
  allowedBackups?: string[];
  dailyLimit?: number;
  onLimit: "stop" | "no-backups";
}

export interface BudgetPolicy {
  prices: ModelPrice[];
  slots: SlotBudget[];
}

export type SkipReason = "pool" | "exhausted" | "limit" | "unpriced" | "unknown-usage" | "storage";
export interface ChargeIdentity {
  clientKeyId?: string;
  clientName?: string;
  slotId: string;
  upstreamId: string;
  upstreamName: string;
  keyAlias: string;
  model: string;
  role: string;
  backup: boolean;
}

export interface UsageCall extends ChargeIdentity {
  priceTier?: "peak" | "off-peak";
  elapsedMs: number;
  statusCode?: number;
  skipped?: SkipReason;
  usage?: GenAIUsageMetadata;
  estimatedUsd?: number;
  referenceUsd?: number;
}

export interface ChargeRow extends ChargeIdentity {
  calls: number;
  failures: number;
  skipped: number;
  measured: number;
  priced: number;
  unpricedSuccesses: number;
  unpricedFailures?: number;
  input: number;
  output: number;
  cached: number;
  estimatedUsd?: number;
  referenceUsd?: number;
}

export interface UsageBudgetReport {
  revision: string;
  policy: BudgetPolicy;
  rows: ChargeRow[];
  today: { slotId: string; spent?: number; pending: number; unknown: boolean }[];
  providers: { id: string; name: string; models: string[]; aliases: string[] }[];
  slots: { slotId: string; displayName: string; backups: string[] }[];
  persistenceFailed: boolean;
}

export interface ProviderBalance {
  remaining: number;
  unit: string;
  checkedAt: string;
  exhausted: boolean;
}

export interface MeterTarget {
  upstream: UpstreamProfile;
  model: string;
  billingRole?: string;
  backup?: boolean;
  keyIndex?: number;
  afterExhaustion?: boolean;
}

export type SettleUsage = (status: number, usage?: GenAIUsageMetadata) => void;
export type UsageMeter = (target: MeterTarget, body: GenAIRequestBody, outputLimit?: number) => SettleUsage;
