/** A bounded, payload-free view of existing hub telemetry; not recipient receipts or billing. */
import type { HealthSummary, ReceiptLatency, WakeCounts } from "./health-types";

const WAKE_TYPES = {
  wake_sent: "dispatches",
  wake_queued: "queued",
  wake_error: "errors",
  wake_skipped: "skipped",
  wake_retry: "retries",
  wake_expired: "expirations",
} as const satisfies Record<string, keyof WakeCounts>;

function emptyCounts(): WakeCounts {
  return { dispatches: 0, queued: 0, errors: 0, skipped: 0, retries: 0, expirations: 0 };
}

export async function healthSummary(db: D1Database, now = Date.now()): Promise<HealthSummary> {
  const since = now - 24 * 60 * 60 * 1000;
  const types = Object.keys(WAKE_TYPES) as (keyof typeof WAKE_TYPES)[];
  const rows = await db.prepare(
    `SELECT agent_id, event_type, COUNT(*) AS n FROM metrics
     WHERE event_type IN (${types.map(() => "?").join(",")}) AND created_at>=? AND created_at<=?
     GROUP BY agent_id, event_type ORDER BY agent_id`,
  ).bind(...types, since, now).all<{ agent_id: string | null; event_type: keyof typeof WAKE_TYPES; n: number }>();
  const totals = emptyCounts();
  const unattributed = emptyCounts();
  const perAgent = new Map<string, WakeCounts>();
  for (const row of rows.results) {
    const key = WAKE_TYPES[row.event_type];
    totals[key] += row.n;
    if (row.agent_id === null) {
      unattributed[key] += row.n;
      continue;
    }
    const counts = perAgent.get(row.agent_id) ?? emptyCounts();
    counts[key] += row.n;
    perAgent.set(row.agent_id, counts);
  }
  // Use the existing phase-1 metric index. Roll up in D1 so response size is
  // independent of daily traffic. No IDs, prompt contents, or individual timings.
  const targetMs = 5000;
  const receipts = await db.prepare(
    `WITH ranked AS (
      SELECT metric.agent_id, metric.latency_ms,
        ROW_NUMBER() OVER (PARTITION BY metric.agent_id ORDER BY metric.latency_ms) AS rank,
        COUNT(*) OVER (PARTITION BY metric.agent_id) AS n
      FROM metrics metric JOIN deliveries d
        ON d.msg_id=metric.msg_id AND d.agent_id=metric.agent_id
      WHERE metric.event_type='delivery_latency_ms' AND metric.created_at>=? AND metric.created_at<=?
        AND metric.latency_ms>=0 AND d.attempts>0
        AND d.last_attempt_at<=metric.created_at
    )
    SELECT agent_id, MAX(n) AS samples, SUM(latency_ms>=?) AS at_or_above_target,
      MAX(CASE WHEN rank=(n*50+99)/100 THEN latency_ms END) AS p50_ms,
      MAX(CASE WHEN rank=(n*95+99)/100 THEN latency_ms END) AS p95_ms
    FROM ranked GROUP BY agent_id ORDER BY agent_id`,
  ).bind(since, now, targetMs).all<{ agent_id: string } & ReceiptLatency>();
  return {
    window_start: since,
    measured_at: now,
    totals,
    unattributed,
    receipts: { target_ms: targetMs, agents: receipts.results },
    agents: [...perAgent].map(([agent_id, counts]) => ({ agent_id, counts })),
  };
}
