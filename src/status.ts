/**
 * Live agent status: presence, checks, the five panel states, the gated wake-window alert,
 * self-reported usage (display only) and hub-measured activity.
 *
 * Contact = an authenticated agent call only (MCP, /v1/signal, heartbeat). Doorbell, relay or
 * webhook 2xx responses never touch presence, and the hub never sends dummy wakes to probe.
 *
 * The owner is pushed only when an agent becomes "unresponsive" (src/window.ts deriveState):
 *  (a) it missed 2 checks in a row inside its declared window, and
 *  (b) it holds an unclosed task_open it claimed (lease expiry does not matter; another agent's
 *      claim or a close clears it), or an unacked item addressed to it whose due time falls
 *      before its next expected check.
 * One push per episode: alerted_at is set with the alert and cleared by the agent's next check.
 * Agents without a declared window never become unresponsive; self-reported usage never drives
 * states, alerts or wakes.
 */
import { activeAssistants, addressableIds, envKey } from "./agents";
import type { Env } from "./env";
import { evAgentAlert, evAgentNow, evLeasesExpired, pokeLive } from "./events";
import { type AgentState, CHECK_VIAS, deriveState, parseWindow, type WakeWindow } from "./window";

export function windowSpec(env: Env, agentId: string): string | null {
  const x = (env as unknown as Record<string, unknown>)[`WAKE_WINDOW_${envKey(agentId)}`];
  return typeof x === "string" && x.trim() ? x.trim() : null;
}

export function windowFor(env: Env, agentId: string): WakeWindow | null {
  try {
    return parseWindow(windowSpec(env, agentId));
  } catch (e) {
    console.warn(`ignoring wake window for ${agentId}: ${(e as Error).message}`);
    return null;
  }
}

export interface PresenceRow {
  agent_id: string;
  last_seen_at: number | null;
  last_via: string | null;
  last_check_at: number | null;
  last_check_via: string | null;
  alerted_at: number | null;
  alert_ref: string | null;
  state: AgentState | null;
  state_at: number | null;
  run_until: number | null;
  usage_json: string | null;
  usage_reported_at: number | null;
}
const PRESENCE_COLS = "agent_id, last_seen_at, last_via, last_check_at, last_check_via, alerted_at, alert_ref, state, state_at, run_until, usage_json, usage_reported_at";

export async function presenceRows(db: D1Database): Promise<Map<string, PresenceRow>> {
  const r = await db.prepare(`SELECT ${PRESENCE_COLS} FROM agent_presence`).all<PresenceRow>();
  return new Map(r.results.map((p) => [p.agent_id, p]));
}

// ---------------------------------------------------------------- pending work (wake gate (b))

export async function atStake(db: D1Database, agentId: string, w: WakeWindow | null, now: number): Promise<{ reason: "claimed" | "due"; msg_id: string; room_id: string } | null> {
  const claimed = await db
    .prepare("SELECT msg_id, room_id FROM messages WHERE kind='task_open' AND claimed_by=? AND task_status IS NULL AND closed_at IS NULL ORDER BY seq LIMIT 1")
    .bind(agentId)
    .first<{ msg_id: string; room_id: string }>();
  if (claimed) return { reason: "claimed", ...claimed };
  const due = await db
    .prepare(
      `SELECT m.msg_id, m.room_id FROM deliveries d JOIN messages m ON m.msg_id = d.msg_id
       WHERE d.agent_id=?1 AND d.status != 'ACKED' AND m.due_at IS NOT NULL AND m.due_at <= ?2
         AND (m.kind != 'task_open' OR (m.task_status IS NULL AND (m.claimed_by IS NULL OR m.claimed_by = ?1)))
       ORDER BY m.due_at LIMIT 1`,
    )
    .bind(agentId, now + (w?.period_ms ?? 0))
    .first<{ msg_id: string; room_id: string }>();
  return due ? { reason: "due", ...due } : null;
}

async function claimActive(db: D1Database, agentId: string, now: number): Promise<boolean> {
  const r = await db
    .prepare("SELECT 1 x FROM messages WHERE kind='task_open' AND claimed_by=? AND task_status IS NULL AND closed_at IS NULL AND claimed_until > ? LIMIT 1")
    .bind(agentId, now)
    .first();
  return !!r;
}

async function computeState(db: D1Database, w: WakeWindow | null, p: Partial<PresenceRow> & { agent_id: string }, now: number) {
  const [stake, active] = await Promise.all([atStake(db, p.agent_id, w, now), claimActive(db, p.agent_id, now)]);
  return { ...deriveState(w, { last_seen_at: p.last_seen_at, last_check_at: p.last_check_at, run_until: p.run_until, claim_active: active, stake: !!stake }, now), stake };
}

// ---------------------------------------------------------------- usage (self-reported, untrusted)

export interface Usage {
  limit_type: "messages" | "tokens" | "credits" | "plan" | "unknown";
  plan: string | null;
  used: number | "unknown" | null;
  cap: number | "unknown" | null;
  resets_at: number | "unknown" | null;
  reported_at: number;
}

const num = (x: unknown): number | "unknown" | null =>
  x === "unknown" ? "unknown" : typeof x === "number" && Number.isFinite(x) && x >= 0 && x < 1e15 ? x : typeof x === "string" && /^\d+(\.\d+)?$/.test(x) ? Number(x) : null;
const when = (x: unknown): number | "unknown" | null => {
  if (x === "unknown") return "unknown";
  const t = typeof x === "number" ? (x < 1e11 ? x * 1000 : x) : typeof x === "string" ? Date.parse(x) : NaN;
  return Number.isFinite(t) && t > 0 ? t : null;
};

/** Sanitize a self-report. Everything optional; unknown fields dropped; strings clipped. Never trusted beyond display. */
export function parseUsage(x: unknown, now: number): Usage | null {
  if (!x || typeof x !== "object") return null;
  const u = x as Record<string, unknown>;
  const lt = String(u.limit_type ?? "unknown").toLowerCase();
  const reported = when(u.reported_at);
  return {
    limit_type: (["messages", "tokens", "credits", "plan"].includes(lt) ? lt : "unknown") as Usage["limit_type"],
    plan: typeof u.plan === "string" && u.plan.trim() ? u.plan.trim().replace(/[^\w .+\-/]/g, "").slice(0, 40) : null,
    used: num(u.used),
    cap: num(u.cap),
    resets_at: when(u.resets_at),
    // An agent can backdate its report but not post-date it.
    reported_at: typeof reported === "number" ? Math.min(reported, now) : now,
  };
}

// ---------------------------------------------------------------- recording calls

const EMIT_EVERY_MS = 10_000;
const RUN_TTL_MS = 15 * 60_000;
const BUCKET_MS = 5 * 60_000;

export interface CallExtras {
  /** heartbeat run signal: true holds "working" for up to 15 min, false clears it */
  working?: boolean;
  usage?: Usage | null;
}

/**
 * Record an authenticated hub call. Checks (signal, heartbeat, mesh_room, mesh_read) also move
 * last_check_at and end an alert episode. The state is recomputed; an "agent" outbox event is
 * committed with the change when the state changes, an alert ends, usage arrives, or at most
 * every 10 s otherwise, so the panel updates live.
 */
export async function recordCall(env: Env, agentId: string, via: string, extras: CallExtras = {}, now = Date.now()): Promise<AgentState> {
  const db = env.DB;
  const check = CHECK_VIAS.has(via);
  const prev = await db.prepare(`SELECT ${PRESENCE_COLS} FROM agent_presence WHERE agent_id=?`).bind(agentId).first<PresenceRow>();
  const runUntil = extras.working === true ? now + RUN_TTL_MS : extras.working === false ? null : (prev?.run_until ?? null);
  const next = {
    agent_id: agentId,
    last_seen_at: now,
    last_check_at: check ? now : (prev?.last_check_at ?? null),
    run_until: runUntil,
  };
  const w = windowFor(env, agentId);
  const { state } = await computeState(db, w, next, now);
  const emit =
    !prev ||
    state !== prev.state ||
    (check && prev.alerted_at != null) ||
    extras.usage != null ||
    extras.working !== undefined ||
    now - ((check ? prev.last_check_at : prev.last_seen_at) ?? 0) >= EMIT_EVERY_MS;
  const v = via.slice(0, 40);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO agent_presence (agent_id, last_seen_at, last_via, last_check_at, last_check_via, state, state_at, run_until, usage_json, usage_reported_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?2, ?7, ?8, ?9)
         ON CONFLICT(agent_id) DO UPDATE SET last_seen_at=excluded.last_seen_at, last_via=excluded.last_via,
           last_check_at=COALESCE(excluded.last_check_at, last_check_at), last_check_via=COALESCE(excluded.last_check_via, last_check_via),
           alerted_at=CASE WHEN excluded.last_check_at IS NULL THEN alerted_at END,
           alert_ref=CASE WHEN excluded.last_check_at IS NULL THEN alert_ref END,
           state_at=CASE WHEN state IS excluded.state THEN state_at ELSE excluded.state_at END,
           state=excluded.state, run_until=excluded.run_until,
           usage_json=COALESCE(excluded.usage_json, usage_json), usage_reported_at=COALESCE(excluded.usage_reported_at, usage_reported_at)`,
      )
      .bind(agentId, now, v, check ? now : null, check ? v : null, state, runUntil, extras.usage ? JSON.stringify(extras.usage) : null, extras.usage?.reported_at ?? null),
  ];
  if (via === "mesh_read") {
    stmts.push(
      db.prepare("INSERT INTO agent_activity (agent_id, bucket, reads) VALUES (?, ?, 1) ON CONFLICT(agent_id, bucket) DO UPDATE SET reads = reads + 1").bind(agentId, Math.floor(now / BUCKET_MS)),
    );
  }
  if (emit) stmts.push(evAgentNow(db, agentId, now));
  await db.batch(stmts);
  if (emit) await pokeLive(env);
  return state;
}

// ---------------------------------------------------------------- sweep (cron + Live alarm)

/**
 * Re-derive every agent's state as time passes (connected -> standby, -> unresponsive), commit an
 * event for each change, and raise the wake-window alert (one push) when an agent becomes
 * unresponsive. Returns the agents alerted in this sweep.
 */
export async function sweepAgents(env: Env, now = Date.now(), opts: { poke?: boolean } = {}): Promise<{ alerted: string[]; changed: string[]; leases_lapsed: number }> {
  const db = env.DB;
  const ids = addressableIds(env, await activeAssistants(db));
  const pres = await presenceRows(db);
  const alerted: string[] = [];
  const changed: string[] = [];
  // Claims feed: announce lapsed leases once (the row leaves the owner's feed live).
  const [lapsed] = await db.batch([
    evLeasesExpired(db, now),
    db
      .prepare("UPDATE messages SET lease_seen = claimed_until WHERE kind='task_open' AND task_status IS NULL AND claimed_by IS NOT NULL AND claimed_until <= ? AND lease_seen IS NOT claimed_until")
      .bind(now),
  ]);
  const leasesLapsed = lapsed.meta.changes ?? 0;
  for (const id of ids) {
    const p = pres.get(id);
    if (!p) continue; // never seen: "unknown" until its first authenticated call
    const w = windowFor(env, id);
    const { state, misses, stake } = await computeState(db, w, p, now);
    if (state === "unresponsive" && p.alerted_at == null && stake) {
      const [ev] = await db.batch([
        evAgentAlert(db, id, { reason: stake.reason, misses, room_id: stake.room_id, msg_id: stake.msg_id }, now),
        db
          .prepare("UPDATE agent_presence SET alerted_at=?1, alert_ref=?2, state=?3, state_at=CASE WHEN state IS ?3 THEN state_at ELSE ?1 END WHERE agent_id=?4 AND alerted_at IS NULL")
          .bind(now, stake.msg_id, state, id),
      ]);
      if ((ev.meta.changes ?? 0) > 0) {
        alerted.push(id);
        changed.push(id);
      }
      continue;
    }
    if (state !== p.state) {
      await db.batch([
        evAgentNow(db, id, now),
        db.prepare("UPDATE agent_presence SET state=?, state_at=? WHERE agent_id=?").bind(state, now, id),
      ]);
      changed.push(id);
    }
  }
  if ((changed.length || leasesLapsed) && opts.poke !== false) await pokeLive(env);
  return { alerted, changed, leases_lapsed: leasesLapsed };
}

/** Kept for callers/tests that only care about alerts. */
export async function evaluateAlerts(env: Env, now = Date.now()): Promise<string[]> {
  return (await sweepAgents(env, now)).alerted;
}

// ---------------------------------------------------------------- views

export interface Activity {
  posts_1h: number;
  posts_24h: number;
  reads_1h: number;
  reads_24h: number;
}

export async function activityFor(db: D1Database, agentId: string, now = Date.now()): Promise<Activity> {
  const h = now - 3600_000;
  const d = now - 86400_000;
  const [posts, reads] = await Promise.all([
    db
      .prepare("SELECT COALESCE(SUM(created_at >= ?2), 0) p1, COUNT(*) p24 FROM messages WHERE sender_id=?1 AND created_at >= ?3")
      .bind(agentId, h, d)
      .first<{ p1: number; p24: number }>(),
    db
      .prepare("SELECT COALESCE(SUM(CASE WHEN bucket >= ?2 THEN reads END), 0) r1, COALESCE(SUM(reads), 0) r24 FROM agent_activity WHERE agent_id=?1 AND bucket >= ?3")
      .bind(agentId, Math.floor(h / BUCKET_MS), Math.floor(d / BUCKET_MS))
      .first<{ r1: number; r24: number }>(),
  ]);
  return { posts_1h: posts?.p1 ?? 0, posts_24h: posts?.p24 ?? 0, reads_1h: reads?.r1 ?? 0, reads_24h: reads?.r24 ?? 0 };
}

/** Status fields shared by bootstrap and live "agent" events. */
export async function statusView(env: Env, db: D1Database, agentId: string, p: PresenceRow | null | undefined, now = Date.now()) {
  const w = windowFor(env, agentId);
  return {
    agent_id: agentId,
    state: (p?.state ?? "unknown") as AgentState,
    state_at: p?.state_at ?? null,
    last_seen_at: p?.last_seen_at ?? null,
    last_via: p?.last_via ?? null,
    last_check_at: p?.last_check_at ?? null,
    last_check_via: p?.last_check_via ?? null,
    alerted_at: p?.alerted_at ?? null,
    run_until: p?.run_until ?? null,
    wake_window: w?.spec ?? null,
    wake_window_label: w?.label ?? "undeclared",
    usage: p?.usage_json ? (JSON.parse(p.usage_json) as Usage) : null,
    activity: await activityFor(db, agentId, now),
  };
}

export async function pruneActivity(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare("DELETE FROM agent_activity WHERE bucket < ?").bind(Math.floor((now - 2 * 86400_000) / BUCKET_MS)).run();
}
