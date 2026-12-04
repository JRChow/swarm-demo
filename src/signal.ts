/** GET /v1/signal — zero-token, zero-content doorbell for pull-based agents (Muse). */
import { evDeliveriesWhere } from "./events";
import { metric } from "./metrics";

export async function signal(db: D1Database, agent: string): Promise<Response> {
  const rows = await db
    .prepare(
      `SELECT d.id, d.room_id, d.seq, d.status FROM deliveries d
       JOIN room_members rm ON rm.room_id=d.room_id AND rm.agent_id=d.agent_id
       WHERE d.agent_id=? AND d.status IN ('PENDING','NOTIFIED')
         AND d.delivered_at IS NULL AND d.read_at IS NULL AND d.replied_at IS NULL
       ORDER BY d.seq ASC LIMIT 500`,
    )
    .bind(agent)
    .all<{ id: number; room_id: string; seq: number; status: string }>();
  if (!rows.results.length) return new Response(null, { status: 204 });

  const now = Date.now();
  await db.batch([
    evDeliveriesWhere(db, "agent_id=? AND status='PENDING' AND delivered_at IS NULL AND read_at IS NULL AND replied_at IS NULL", [agent], now),
    db.prepare("UPDATE deliveries SET status='NOTIFIED', notified_at=? WHERE agent_id=? AND status='PENDING' AND delivered_at IS NULL AND read_at IS NULL AND replied_at IS NULL").bind(now, agent),
  ]);

  const rooms = new Map<string, { room_id: string; unread: number; max_seq: number }>();
  for (const r of rows.results) {
    const e = rooms.get(r.room_id) ?? { room_id: r.room_id, unread: 0, max_seq: 0 };
    e.unread++;
    e.max_seq = Math.max(e.max_seq, r.seq);
    rooms.set(r.room_id, e);
  }
  const max_seq = Math.max(...rows.results.map((r) => r.seq));
  await metric(db, "signal_hit", { agent_id: agent, meta: { unread: rows.results.length } });
  return new Response(JSON.stringify({ unread_count: rows.results.length, max_seq, rooms: [...rooms.values()] }), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
