export interface MetricFields {
  agent_id?: string | null;
  room_id?: string | null;
  msg_id?: string | null;
  latency_ms?: number | null;
  meta?: Record<string, unknown>;
}

export async function metric(db: D1Database, event: string, f: MetricFields = {}): Promise<void> {
  await db
    .prepare("INSERT INTO metrics (event_type, agent_id, room_id, msg_id, latency_ms, meta_json, created_at) VALUES (?,?,?,?,?,?,?)")
    .bind(event, f.agent_id ?? null, f.room_id ?? null, f.msg_id ?? null, f.latency_ms ?? null, f.meta ? JSON.stringify(f.meta) : null, Date.now())
    .run();
}
