export interface ResearchStatus {
  delivery?: ResearchDelivery;
  enabled: boolean;
  state: "off" | "collecting" | "insufficient" | "ready" | "exported" | "unavailable";
  nextAt?: number;
  sampleSize?: number;
  localRate?: string;
  preview?: { json: string; sha256: string };
}

export type DeliveryAction = "enable" | "disable" | "sync" | "clear";

export interface ResearchInbox {
  hasReports: boolean;
  decision: "empty" | "insufficient_evidence" | "investigate_only";
  period: number | null;
  shareByBand: Record<string, string>;
}

export interface ResearchDelivery {
  role: "receiver" | "sender";
  receiver: string;
  peer?: string;
  enabled: boolean;
  state: "off" | "waiting" | "connected" | "retry" | "sent" | "unavailable";
  nextAt?: number;
  checkedAt?: number;
  sentAt?: number;
  inbox?: ResearchInbox;
}
