/**
 * Durable outbox for live updates (Track B).
 *
 * Every write path adds one of these INSERT statements to the SAME D1 batch as its state
 * change, so an event row exists iff the change committed. After the batch, the request pokes
 * the Live Durable Object, which reads new rows from D1 in seq order and fans them out.
 * A failed poke is harmless: the next poke, the Live alarm, the cron tick, or a client's
 * reconnect (replay from its last seen seq) catches up. No event payload is trusted from
 * the writer: Live hydrates each row from D1 when it sends it.
 *
 * Statements that update by predicate insert their events BEFORE the update with the same
 * predicate (same transaction), so exactly the changed rows get events.
 */

export type EventType = "message" | "delivery" | "task" | "room" | "assistant" | "invite" | "agent";

let writes = 0;
/** Monotonic per-isolate count of event statements built; index.ts pokes Live when it moves. */
export function eventWrites(): number {
  return writes;
}

function ins(db: D1Database, sql: string, ...binds: unknown[]): D1PreparedStatement {
  writes++;
  return db.prepare(sql).bind(...binds);
}

/** A message row (and, via hydration, its per-recipient deliveries). Only if the message exists. */
export function evMessage(db: D1Database, msgId: string, now = Date.now()): D1PreparedStatement {
  return ins(db, "INSERT INTO events (type, room_id, msg_id, created_at) SELECT 'message', room_id, msg_id, ? FROM messages WHERE msg_id=?", now, msgId);
}

/** Task claim/close state of a task_open message. */
export function evTask(db: D1Database, msgId: string, now = Date.now()): D1PreparedStatement {
  return ins(db, "INSERT INTO events (type, room_id, msg_id, created_at) SELECT 'task', room_id, msg_id, ? FROM messages WHERE msg_id=?", now, msgId);
}

/** Task event only when the closing message row was actually inserted (a duplicate post emits nothing). */
export function evTaskIfMessage(db: D1Database, taskId: string, byMsgId: string, now = Date.now()): D1PreparedStatement {
  return ins(
    db,
    `INSERT INTO events (type, room_id, msg_id, created_at)
     SELECT 'task', room_id, msg_id, ? FROM messages WHERE msg_id=? AND EXISTS (SELECT 1 FROM messages WHERE msg_id=?)`,
    now,
    taskId,
    byMsgId,
  );
}

/** Task claim event, only if this exact claim (claimant + lease end) took effect. */
export function evTaskClaimed(db: D1Database, msgId: string, by: string, until: number, now = Date.now()): D1PreparedStatement {
  return ins(
    db,
    "INSERT INTO events (type, room_id, msg_id, created_at) SELECT 'task', room_id, msg_id, ? FROM messages WHERE msg_id=? AND claimed_by=? AND claimed_until=?",
    now, msgId, by, until,
  );
}

/** Deliveries by id (use AFTER an update by id). */
export function evDeliveryIds(db: D1Database, ids: number[], now = Date.now()): D1PreparedStatement | null {
  if (!ids.length) return null;
  return ins(
    db,
    `INSERT INTO events (type, room_id, msg_id, agent_id, data_json, created_at)
     SELECT 'delivery', room_id, msg_id, agent_id, json_object('id', id), ? FROM deliveries WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`,
    now,
    JSON.stringify(ids), // one parameter: D1 caps a statement at 100 bound parameters
  );
}

/** Deliveries matching a predicate (use BEFORE an UPDATE with the same predicate, same batch). */
export function evDeliveriesWhere(db: D1Database, where: string, binds: unknown[], now = Date.now()): D1PreparedStatement {
  return ins(
    db,
    `INSERT INTO events (type, room_id, msg_id, agent_id, data_json, created_at)
     SELECT 'delivery', room_id, msg_id, agent_id, json_object('id', id), ? FROM deliveries WHERE ${where} ORDER BY id`,
    now,
    ...binds,
  );
}

export function evRoom(db: D1Database, roomId: string, now = Date.now()): D1PreparedStatement {
  return ins(db, "INSERT INTO events (type, room_id, created_at) VALUES ('room', ?, ?)", roomId, now);
}

export function evAssistant(db: D1Database, agentId: string, now = Date.now()): D1PreparedStatement {
  return ins(db, "INSERT INTO events (type, agent_id, created_at) VALUES ('assistant', ?, ?)", agentId, now);
}

export function evInvite(db: D1Database, inviteId: string, now = Date.now()): D1PreparedStatement {
  return ins(db, "INSERT INTO events (type, data_json, created_at) VALUES ('invite', json_object('invite_id', ?), ?)", inviteId, now);
}

export async function maxEventSeq(db: D1Database): Promise<number> {
  return (await db.prepare("SELECT COALESCE(MAX(seq),0) AS s FROM events").first<number>("s")) ?? 0;
}

/** Fire-and-forget nudge to the Live DO. Never throws. */
export async function pokeLive(env: { LIVE?: DurableObjectNamespace }): Promise<void> {
  if (!env.LIVE) return;
  try {
    const stub = env.LIVE.get(env.LIVE.idFromName("live"));
    const r = await stub.fetch("https://live.internal/poke", { method: "POST" });
    await r.body?.cancel();
  } catch (e) {
    console.warn(`[live] poke failed (will catch up): ${(e as Error).message}`);
  }
}

/** Agent status changed (state, contact, usage). Committed in the same batch as the presence write. */
export function evAgentNow(db: D1Database, agentId: string, now = Date.now()): D1PreparedStatement {
  return ins(db, "INSERT INTO events (type, agent_id, created_at) VALUES ('agent', ?, ?)", agentId, now);
}

/** Wake-window alert for an agent, only if it is not already alerted. Use BEFORE setting alerted_at. */
export function evAgentAlert(
  db: D1Database,
  agentId: string,
  a: { reason: string; misses: number; room_id: string; msg_id: string },
  now = Date.now(),
): D1PreparedStatement {
  return ins(
    db,
    `INSERT INTO events (type, agent_id, room_id, msg_id, data_json, created_at)
     SELECT 'agent', agent_id, ?, ?, json_object('alert', ?, 'misses', ?), ? FROM agent_presence WHERE agent_id=? AND alerted_at IS NULL`,
    a.room_id, a.msg_id, a.reason, a.misses, now, agentId,
  );
}

/** Task events for leases that lapsed and haven't been announced yet. Use BEFORE the matching lease_seen UPDATE. */
export function evLeasesExpired(db: D1Database, now = Date.now()): D1PreparedStatement {
  return ins(
    db,
    `INSERT INTO events (type, room_id, msg_id, created_at)
     SELECT 'task', room_id, msg_id, ?1 FROM messages
     WHERE kind='task_open' AND task_status IS NULL AND claimed_by IS NOT NULL AND claimed_until <= ?1 AND lease_seen IS NOT claimed_until ORDER BY seq`,
    now,
  );
}
