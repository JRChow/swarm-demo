/** Hub-recorded event counts, not delivery confirmations or spending. */
export interface WakeCounts {
  dispatches: number;
  queued: number;
  errors: number;
  skipped: number;
  retries: number;
  expirations: number;
}

/** Commit-to-recipient-body receipt, from the phase-1 delivered_at metric. */
export interface ReceiptLatency {
  samples: number;
  at_or_above_target: number;
  p50_ms: number;
  p95_ms: number;
}

export interface HealthSummary {
  window_start: number;
  measured_at: number;
  totals: WakeCounts;
  unattributed: WakeCounts;
  agents: { agent_id: string; counts: WakeCounts }[];
  receipts: { target_ms: number; agents: ({ agent_id: string } & ReceiptLatency)[] };
}
