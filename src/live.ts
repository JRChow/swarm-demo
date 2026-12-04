/**
 * Live — one SQLite-backed Durable Object that fans the D1 outbox out to the owner's app over
 * WebSockets (Hibernation API), and sends owner-attention Web Push.
 *
 * Ordering & delivery:
 *  - D1 is the source of truth. Writers commit state + event row together, then poke Live.
 *  - Live only ever reads events from D1 in seq order (`pump`), so a lost poke just delays.
 *  - Each socket carries {lastSeq} in its attachment. A client says hello with its last seen
 *    seq; Live replays (seq > last) from D1, then the socket gets every later event exactly
 *    once (sent iff seq > its lastSeq). All of this runs on one serial chain → no gaps, no dups.
 *  - Pushes are decided in `pump` from the outbox, once per event (cursor persisted in DO storage).
 */
import { DurableObject } from "cloudflare:workers";
import { activeAssistants, addressableIds, setKnownAgents } from "./agents";
import { runRetryLadder } from "./cron";
import type { Env } from "./env";
import * as mesh from "./mesh";
import { assembleAssistantView, inviteView, type AssistantRow, type InviteRow } from "./onboard";
import { notifyOwner, type Attention } from "./push";
import { type PresenceRow, statusView, sweepAgents } from "./status";
import { WakeRouter } from "./wake/router";

const PAGE = 200;
const MAX_REPLAY = 5_000;
const ALARM_MS = 30_000;

interface EventRow {
  seq: number;
  type: string;
  room_id: string | null;
  msg_id: string | null;
  agent_id: string | null;
  data_json: string | null;
  created_at: number;
}
interface Attach {
  lastSeq: number;
  ready: boolean;
}
export interface LiveFrame {
  type: "event";
  seq: number;
  kind: string;
  room_id: string | null;
  data: unknown;
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

async function selectIn<T>(db: D1Database, prefix: string, keys: readonly (string | number)[]): Promise<T[]> {
  if (!keys.length) return [];
  // One JSON parameter: D1 caps a statement at 100 bound parameters, and a page can hold more ids than that.
  return (await db.prepare(`${prefix} (SELECT value FROM json_each(?))`).bind(JSON.stringify(keys)).all<T>()).results;
}

function jsonId(raw: string | null, key: string): string | number | undefined {
  if (!raw) return undefined;
  try {
    const v = (JSON.parse(raw) as Record<string, string | number | undefined>)[key];
    return v == null || v === "" ? undefined : v;
  } catch {
    return undefined;
  }
}

/** Turn one page of outbox rows into frames. One IN (...) query per table, not one query per row. */
export async function hydrate(db: D1Database, rows: EventRow[], env?: Env): Promise<LiveFrame[]> {
  const msgIds = unique(rows.filter((e) => (e.type === "message" || e.type === "task") && e.msg_id).map((e) => e.msg_id!));
  const messageOnlyIds = unique(rows.filter((e) => e.type === "message" && e.msg_id).map((e) => e.msg_id!));
  const deliveryIds = unique(
    rows.filter((e) => e.type === "delivery").map((e) => jsonId(e.data_json, "id")).filter((id): id is number => typeof id === "number"),
  );
  const roomIds = unique(rows.filter((e) => e.type === "room" && e.room_id).map((e) => e.room_id!));
  const assistantIds = unique(rows.filter((e) => e.type === "assistant" && e.agent_id).map((e) => e.agent_id!));
  const inviteIds = unique(
    rows.filter((e) => e.type === "invite").map((e) => jsonId(e.data_json, "invite_id")).filter((id): id is string => typeof id === "string"),
  );

  const [messages, msgDeliveries, deliveries, rooms, members, assistants, invites] = await Promise.all([
    selectIn<mesh.MessageRow>(db, "SELECT * FROM messages WHERE msg_id IN", msgIds),
    selectIn<Record<string, unknown>>(db, `SELECT ${mesh.DELIVERY_PUBLIC_COLUMNS} FROM deliveries WHERE msg_id IN`, messageOnlyIds),
    selectIn<Record<string, unknown>>(db, `SELECT ${mesh.DELIVERY_PUBLIC_COLUMNS} FROM deliveries WHERE id IN`, deliveryIds),
    selectIn<Record<string, unknown>>(db, "SELECT room_id, kind, name, created_by, created_at FROM rooms WHERE room_id IN", roomIds),
    selectIn<{ room_id: string; agent_id: string }>(db, "SELECT room_id, agent_id FROM room_members WHERE room_id IN", roomIds),
    selectIn<AssistantRow>(db, "SELECT * FROM assistants WHERE agent_id IN", assistantIds),
    selectIn<InviteRow>(db, "SELECT * FROM invites WHERE invite_id IN", inviteIds),
  ]);
  const agentEventIds = unique(rows.filter((e) => e.type === "agent" && e.agent_id).map((e) => e.agent_id!));
  const presenceIds = unique([...assistants.map((a) => a.agent_id), ...agentEventIds]);
  const wakeMsgIds = unique(assistants.map((a) => a.wake_msg_id).filter((id): id is string => !!id));
  const [presence, wakeRows, inviteAssistants] = await Promise.all([
    selectIn<PresenceRow>(db, "SELECT * FROM agent_presence WHERE agent_id IN", presenceIds),
    selectIn<{ msg_id: string; agent_id: string; status: string; notified_at: number | null }>(
      db,
      "SELECT msg_id, agent_id, status, notified_at FROM deliveries WHERE msg_id IN",
      wakeMsgIds,
    ),
    selectIn<AssistantRow>(db, "SELECT * FROM assistants WHERE invite_id IN", inviteIds),
  ]);

  const messageById = new Map(messages.map((m) => [m.msg_id, m]));
  const deliveriesByMsg = new Map<string, Record<string, unknown>[]>();
  for (const d of msgDeliveries) {
    const id = String(d.msg_id);
    const list = deliveriesByMsg.get(id) ?? [];
    list.push(mesh.deliveryView(d as { status: string; delivered_at?: number | null; read_at?: number | null; replied_at?: number | null }));
    deliveriesByMsg.set(id, list);
  }
  for (const list of deliveriesByMsg.values()) list.sort((a, b) => String(a.agent_id).localeCompare(String(b.agent_id)));
  const deliveryById = new Map(deliveries.map((d) => [Number(d.id), mesh.deliveryView(d as { status: string })]));
  const roomById = new Map(rooms.map((r) => [String(r.room_id), r]));
  const membersByRoom = new Map<string, string[]>();
  for (const m of members) {
    const list = membersByRoom.get(m.room_id) ?? [];
    list.push(m.agent_id);
    membersByRoom.set(m.room_id, list);
  }
  for (const list of membersByRoom.values()) list.sort();
  const assistantById = new Map(assistants.map((a) => [a.agent_id, a]));
  const presenceById = new Map(presence.map((p) => [p.agent_id, p]));
  const wakeByAgent = new Map(wakeRows.map((w) => [`${w.msg_id}:${w.agent_id}`, w]));
  const inviteById = new Map(invites.map((i) => [i.invite_id, i]));
  const assistantByInvite = new Map(inviteAssistants.map((a) => [a.invite_id, a]));

  const out: LiveFrame[] = [];
  for (const e of rows) {
    let data: unknown = null;
    if ((e.type === "message" || e.type === "task") && e.msg_id) {
      const m = messageById.get(e.msg_id);
      if (m) {
        const view = mesh.messageView(m) as Record<string, unknown>;
        delete view.policy_notice;
        if (e.type === "message") view.deliveries = deliveriesByMsg.get(e.msg_id) ?? [];
        data = view;
      }
    } else if (e.type === "delivery") {
      const id = jsonId(e.data_json, "id");
      data = typeof id === "number" ? (deliveryById.get(id) ?? null) : null;
    } else if (e.type === "room" && e.room_id) {
      const r = roomById.get(e.room_id);
      if (r) data = { ...r, members: membersByRoom.get(e.room_id) ?? [] };
    } else if (e.type === "assistant" && e.agent_id) {
      const a = assistantById.get(e.agent_id);
      const seen = a ? presenceById.get(a.agent_id) : undefined;
      const presence = seen && seen.last_seen_at != null ? { last_seen_at: seen.last_seen_at, last_via: seen.last_via ?? "" } : null;
      data = a ? assembleAssistantView(a, presence, a.wake_msg_id ? (wakeByAgent.get(`${a.wake_msg_id}:${a.agent_id}`) ?? null) : null) : null;
    } else if (e.type === "agent" && e.agent_id) {
      const p = presenceById.get(e.agent_id) ?? null;
      const alert = e.data_json ? (JSON.parse(e.data_json) as { alert?: string; misses?: number }) : null;
      const view = env ? await statusView(env, db, e.agent_id, p) : p;
      data = view ? { ...view, ...(alert?.alert ? { alert: { reason: alert.alert, misses: alert.misses }, alert_msg_id: e.msg_id } : {}) } : null;
    } else if (e.type === "invite") {
      const id = jsonId(e.data_json, "invite_id");
      const i = typeof id === "string" ? inviteById.get(id) : undefined;
      data = i ? inviteView(i, assistantByInvite.get(i.invite_id) ?? null) : null;
    }
    out.push({ type: "event", seq: e.seq, kind: e.type, room_id: e.room_id, data });
  }
  return out;
}

/** Owner-attention rules: addressed to him, conflict, assistant waiting for Approve, gated wake-window alert (src/status.ts). */
export function attentionFor(f: LiveFrame): Attention | null {
  const d = f.data as Record<string, unknown> | null;
  if (!d) return null;
  if (f.kind === "message") {
    if (d.sender_type === "human") return null;
    const room = String(d.room_id);
    if (d.kind === "conflict") return { kind: "conflict", room_id: room, msg_id: String(d.msg_id) };
    const notify = (d.notify as string[] | null) ?? [];
    const addressed = notify.includes("owner") || /(^|[^\w])@owner\b/i.test(String(d.body ?? "")) || d.reply_to_owner === true;
    return addressed ? { kind: "addressed", room_id: room, msg_id: String(d.msg_id) } : null;
  }
  if (f.kind === "assistant") {
    const proof = d.proof as { ready?: boolean } | null;
    return d.status === "pending" && proof?.ready ? { kind: "approve", room_id: String(d.room_id) } : null;
  }
  if (f.kind === "agent") {
    // Only the gated wake-window alert (src/status.ts) carries `alert`; ordinary status updates never ping.
    // An expired delivery is a receipt on the message, not a second owner push.
    const alert = d.alert as { reason?: string } | undefined;
    return alert ? { kind: "offline", room_id: String(f.room_id ?? "ch:all"), msg_id: d.alert_msg_id ? String(d.alert_msg_id) : undefined } : null;
  }
  return null;
}

/** Mark replies to the owner's own messages as addressed to him. Parents were loaded once per page. */
function replyContext(f: LiveFrame, parentType: Map<string, string>): LiveFrame {
  const d = f.data as Record<string, unknown> | null;
  if (f.kind !== "message" || !d?.in_reply_to || d.sender_type === "human") return f;
  return parentType.get(String(d.in_reply_to)) === "human" ? { ...f, data: { ...d, reply_to_owner: true } } : f;
}

export class Live extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalive pings are answered by the runtime without waking a hibernated object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => {});
    return p;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/poke" && req.method === "POST") {
      await this.serial(() => this.maintain());
      return new Response("ok");
    }
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ lastSeq: -1, ready: false } satisfies Attach);
      await this.ensureAlarm();
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string" || raw.length > 1000) return;
    let m: { type?: string; last_seq?: unknown };
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.type === "hello") {
      const last = Number.isFinite(Number(m.last_seq)) ? Math.floor(Number(m.last_seq)) : -1;
      await this.serial(() => this.replay(ws, last));
    } else if (m.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", t: Date.now() }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
    } catch {
      /* already closed */
    }
  }

  async alarm(): Promise<void> {
    // While the owner is watching, re-derive agent states every tick (connected -> standby etc.).
    if (this.ctx.getWebSockets().length) {
      await sweepAgents(this.env, Date.now(), { poke: false }).catch((e) => console.error("[live] agent sweep", e));
    }
    await this.serial(() => this.maintain());
  }

  /** Fan out new events, run one step of the retry ladder, and arm the next alarm. */
  private async maintain(): Promise<void> {
    await this.pump();
    let nextAt: number | null = null;
    try {
      const assistants = await activeAssistants(this.env.DB);
      setKnownAgents(addressableIds(this.env, assistants));
      nextAt = (await runRetryLadder(this.env, WakeRouter.fromEnv(this.env, undefined, assistants), Date.now())).nextAt;
    } catch (e) {
      console.warn(`[live] retry ladder: ${(e as Error).message}`);
      nextAt = Date.now() + 15_000;
    }
    await this.scheduleNext(nextAt);
  }

  private async scheduleNext(retryAt: number | null): Promise<void> {
    const candidates: number[] = [];
    if (retryAt != null) candidates.push(Math.max(retryAt, Date.now() + 500));
    if (this.ctx.getWebSockets().length) candidates.push(Date.now() + ALARM_MS);
    if (!candidates.length) return;
    const at = Math.min(...candidates);
    const existing = await this.ctx.storage.getAlarm();
    if (existing == null || at < existing) await this.ctx.storage.setAlarm(at);
  }

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
  }

  private async maxSeq(): Promise<number> {
    return (await this.env.DB.prepare("SELECT COALESCE(MAX(seq),0) AS s FROM events").first<number>("s")) ?? 0;
  }

  /** Catch a (re)connecting client up from D1, then mark it live. Runs on the serial chain. */
  private async replay(ws: WebSocket, last: number): Promise<void> {
    const db = this.env.DB;
    const max = await this.maxSeq();
    const min = (await db.prepare("SELECT COALESCE(MIN(seq),0) AS s FROM events").first<number>("s")) ?? 0;
    // Unknown, pruned or too far behind: tell the client to reload its snapshot, then stream from max.
    if (last < 0 || last > max || (min > 0 && last < min - 1) || max - last > MAX_REPLAY) {
      this.safeSend(ws, { type: "reset", seq: max });
      ws.serializeAttachment({ lastSeq: max, ready: true } satisfies Attach);
      this.safeSend(ws, { type: "ready", seq: max });
      return;
    }
    let cur = last;
    while (cur < max) {
      const rows = await db.prepare("SELECT * FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?").bind(cur, max, PAGE).all<EventRow>();
      if (!rows.results.length) break;
      for (const f of await hydrate(db, rows.results, this.env)) this.safeSend(ws, f);
      cur = rows.results[rows.results.length - 1].seq;
    }
    ws.serializeAttachment({ lastSeq: max, ready: true } satisfies Attach);
    this.safeSend(ws, { type: "ready", seq: max });
  }

  /** Read new outbox rows, fan out to live sockets (seq > socket.lastSeq), and push attention. */
  private async pump(): Promise<void> {
    const db = this.env.DB;
    const sockets = this.ctx.getWebSockets().map((ws) => ({ ws, a: (ws.deserializeAttachment() as Attach | null) ?? { lastSeq: -1, ready: false } }));
    const max = await this.maxSeq();
    let cursor = await this.ctx.storage.get<number>("cursor");
    if (cursor == null) {
      // First boot: don't notify about history, but don't skip what a connected client hasn't seen yet either.
      const seen = sockets.filter((s) => s.a.ready && s.a.lastSeq >= 0).map((s) => Math.min(s.a.lastSeq, max));
      cursor = seen.length ? Math.min(...seen) : max;
      await this.ctx.storage.put("cursor", cursor);
    }
    if (cursor > max) {
      // The outbox went backwards (database restored/reset): restart from what live clients have seen.
      const seen = sockets.filter((s) => s.a.ready).map((s) => Math.min(s.a.lastSeq, max));
      cursor = seen.length ? Math.min(...seen) : max;
      for (const s of sockets) if (s.a.lastSeq > max) s.a.lastSeq = cursor;
      await this.ctx.storage.put("cursor", cursor);
    }
    const attention: Attention[] = [];
    for (;;) {
      const rows: D1Result<EventRow> = await db.prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?").bind(cursor, PAGE).all<EventRow>();
      if (!rows.results.length) break;
      const frames = await hydrate(db, rows.results, this.env);
      const replyIds = unique(
        frames.flatMap((f) => {
          const d = f.data as { in_reply_to?: unknown; sender_type?: unknown } | null;
          return f.kind === "message" && d?.in_reply_to && d.sender_type !== "human" ? [String(d.in_reply_to)] : [];
        }),
      );
      const parentType = new Map<string, string>();
      if (replyIds.length) {
        const parents = await db.prepare("SELECT msg_id, sender_type FROM messages WHERE msg_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(replyIds)).all<{ msg_id: string; sender_type: string }>();
        for (const p of parents.results) parentType.set(p.msg_id, p.sender_type);
      }
      for (const f of frames) {
        for (const s of sockets) {
          if (!s.a.ready || f.seq <= s.a.lastSeq) continue;
          this.safeSend(s.ws, f);
          s.a.lastSeq = f.seq;
        }
        const att = attentionFor(replyContext(f, parentType));
        if (att && (await this.shouldPush(att, f))) attention.push(att);
      }
      cursor = rows.results[rows.results.length - 1].seq;
      await this.ctx.storage.put("cursor", cursor);
      if (rows.results.length < PAGE) break;
    }
    for (const s of sockets) if (s.a.ready) s.ws.serializeAttachment(s.a);
    for (const a of attention) {
      const r = await notifyOwner(this.env, a);
      if (r.sent || r.failed) console.log(`[live] push ${a.kind}: sent=${r.sent} failed=${r.failed}`);
    }
  }

  private async shouldPush(a: Attention, f: LiveFrame): Promise<boolean> {
    if (a.kind === "approve") {
      const key = `pushed:approve:${(f.data as { agent_id?: string }).agent_id}`;
      if (await this.ctx.storage.get(key)) return false;
      await this.ctx.storage.put(key, Date.now());
      return true;
    }
    // "offline" alerts are deduplicated at the source: one per episode (agent_presence.alerted_at).
    return true;
  }

  private safeSend(ws: WebSocket, frame: unknown): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      /* socket gone; hibernation API will deliver close */
    }
  }
}
