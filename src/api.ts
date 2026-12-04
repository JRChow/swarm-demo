/**
 * Admin JSON API for the owner. Every route needs an admin gate (index.ts): the owner's
 * Cloudflare Access identity on DASHBOARD_HOST, or break-glass ADMIN_TOKEN.
 * Onboarding / push / app routes (v0.4) exist ONLY on the Access-protected owner host.
 */
import { presenceRows, statusView } from "./status";
import { activeAssistants, loadAgents } from "./agents";
import { HUMAN_ID, type Env } from "./env";
import * as mesh from "./mesh";
import { evDeliveryIds, maxEventSeq } from "./events";
import * as onboard from "./onboard";
import { healthSummary } from "./health-summary";
import { notifyOwner, pushConfigured, saveSubscription } from "./push";
import { metric } from "./metrics";
import { json, MeshError, percentile } from "./util";
import type { WakeRouter } from "./wake/router";

const human: mesh.Caller = { id: HUMAN_ID, type: "human" };

export interface ApiCtx {
  /** Request arrived on the Access-protected owner host. */
  ownerHost: boolean;
  /** Verified owner email (Access) or "break-glass". */
  who: string;
  version: string;
}

export async function handleApi(
  req: Request,
  env: Env,
  router: WakeRouter,
  waitUntil: (p: Promise<unknown>) => void,
  ctx: ApiCtx = { ownerHost: false, who: "break-glass", version: "" },
): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const db = env.DB;
  try {
    if (ctx.ownerHost) {
      const r = await ownerRoutes(req, env, router, waitUntil, ctx, path);
      if (r) return r;
    }

    if (req.method === "GET" && path === "/api/agents") {
      const pres = await db.prepare("SELECT agent_id, last_seen_at, last_via FROM agent_presence").all<{ agent_id: string; last_seen_at: number; last_via: string }>();
      const seen = new Map(pres.results.map((p) => [p.agent_id, p]));
      return json({
        agents: loadAgents(env).map((a) => ({
          agent_id: a.id,
          last_seen_at: seen.get(a.id)?.last_seen_at ?? null,
          last_via: seen.get(a.id)?.last_via ?? null,
          token_configured: !!a.token && a.token.length >= 16,
          wake: a.wake,
          wake_adapter: router.adapterFor(a.id)?.name ?? null,
          pr: a.pr ?? null,
          ack_timeout_sec: a.ackTimeoutSec,
        })),
        github: { repo: env.GITHUB_REPO ?? null, pat_configured: !!env.GITHUB_PAT },
      });
    }

    if (req.method === "GET" && path === "/api/rooms") {
      const rooms = await db
        .prepare(
          `SELECT r.*,
            (SELECT group_concat(agent_id, ',') FROM (SELECT agent_id FROM room_members x WHERE x.room_id=r.room_id ORDER BY agent_id)) AS members,
            (SELECT COUNT(*) FROM messages m WHERE m.room_id=r.room_id) AS message_count,
            (SELECT MAX(seq) FROM messages m WHERE m.room_id=r.room_id) AS max_seq,
            (SELECT COUNT(*) FROM deliveries d WHERE d.room_id=r.room_id AND d.status IN ('PENDING','NOTIFIED')) AS pending,
            (SELECT COUNT(*) FROM deliveries d WHERE d.room_id=r.room_id AND d.status='EXPIRED') AS expired
           FROM rooms r ORDER BY CASE r.kind WHEN 'all' THEN 0 WHEN 'subset' THEN 1 ELSE 2 END, COALESCE(max_seq,0) DESC`,
        )
        .all<Record<string, unknown> & { members: string | null }>();
      return json({ rooms: rooms.results.map((r) => ({ ...r, members: r.members ? r.members.split(",") : [] })) });
    }

    if (req.method === "POST" && path === "/api/rooms") {
      const b = (await req.json()) as { members?: string[]; name?: string };
      return json(await mesh.roomOpen(db, human, b));
    }

    const m = /^\/api\/rooms\/([^/]+)\/messages$/.exec(path);
    if (m) {
      const roomId = decodeURIComponent(m[1]);
      if (req.method === "GET") {
        const since = Number(url.searchParams.get("since_seq") ?? 0) || 0;
        const limit = Math.min(500, Number(url.searchParams.get("limit") ?? 200) || 200);
        const msgs = await db
          .prepare("SELECT * FROM (SELECT * FROM messages WHERE room_id=? AND seq>? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC")
          .bind(roomId, since, limit)
          .all<mesh.MessageRow>();
        const ids = msgs.results.map((x) => x.msg_id);
        const dels = ids.length
          ? await db
              // One JSON parameter, not one per id: D1 caps a statement at 100 bound parameters.
              .prepare(`SELECT ${mesh.DELIVERY_PUBLIC_COLUMNS} FROM deliveries WHERE msg_id IN (SELECT value FROM json_each(?))`)
              .bind(JSON.stringify(ids))
              .all<{ msg_id: string; status: string; delivered_at?: number | null; read_at?: number | null; replied_at?: number | null }>()
          : { results: [] as { msg_id: string; status: string }[] };
        const byMsg = new Map<string, ReturnType<typeof mesh.deliveryView>[]>();
        for (const d of dels.results) byMsg.set(d.msg_id, [...(byMsg.get(d.msg_id) ?? []), mesh.deliveryView(d)]);
        return json({ room_id: roomId, messages: msgs.results.map((x) => ({ ...mesh.messageView(x), deliveries: byMsg.get(x.msg_id) ?? [] })) });
      }
      if (req.method === "POST") {
        const b = (await req.json()) as Partial<mesh.PostArgs>;
        const r = await mesh.post(db, human, {
          room_id: roomId,
          body: String(b.body ?? ""),
          kind: (b.kind ?? "message") as mesh.MessageKind,
          expect_reply: !!b.expect_reply,
          notify: b.notify?.length ? b.notify : undefined,
          idempotency_key: b.idempotency_key || crypto.randomUUID(),
          in_reply_to: b.in_reply_to || undefined,
          due_at: typeof b.due_at === "number" && Number.isFinite(b.due_at) ? b.due_at : null,
        }, waitUntil);
        if (r.wake.length) waitUntil(Promise.all(r.wake.map((t) => router.ring(db, t))));
        if (r.message && ctx.ownerHost) {
          await db
            .prepare("INSERT INTO owner_reads (room_id, last_read_seq) VALUES (?,?) ON CONFLICT(room_id) DO UPDATE SET last_read_seq=MAX(last_read_seq, excluded.last_read_seq)")
            .bind(roomId, r.message.seq)
            .run();
        }
        return json({ duplicate: r.duplicate, message: r.message, recipients: r.recipients, woke: r.wake.map((w) => w.agent_id) });
      }
    }

    const rr = /^\/api\/deliveries\/(\d+)\/retry$/.exec(path);
    if (rr && req.method === "POST") {
      const id = Number(rr[1]);
      const d = await db
        .prepare("SELECT id, msg_id, seq, room_id, agent_id, status, external_ref FROM deliveries WHERE id=?")
        .bind(id)
        .first<{ id: number; msg_id: string; seq: number; room_id: string; agent_id: string; status: string; external_ref: string | null }>();
      if (!d) return json({ error: "ERR_NO_DELIVERY", message: `delivery ${id} not found` }, 404);
      if (d.status === "ACKED" || d.status === "READ") return json({ error: "ERR_ALREADY_HANDLED", message: `delivery is ${d.status}` }, 409);
      await db.batch([
        db.prepare(
          `UPDATE deliveries SET status='PENDING', retry_count=0, attempts=0, last_attempt_at=NULL,
             notified_at=NULL, delivered_at=NULL, read_at=NULL, replied_at=NULL, external_ref=NULL WHERE id=?`,
        ).bind(id),
        evDeliveryIds(db, [id])!,
      ]);
      await router.cleanup(db, d.agent_id, d.external_ref);
      await router.ring(db, { agent_id: d.agent_id, room_id: d.room_id, seq: d.seq, msg_id: d.msg_id, delivery_id: d.id });
      await metric(db, "manual_rering", { agent_id: d.agent_id, room_id: d.room_id, msg_id: d.msg_id, meta: { previous: d.status } });
      const after = await db.prepare("SELECT id, agent_id, status, retry_count, notified_at FROM deliveries WHERE id=?").bind(id).first();
      return json({ ok: true, delivery: after });
    }

    if (req.method === "GET" && path === "/api/metrics") {
      const since = Date.now() - 7 * 86400_000;
      const lat = async (ev: string) => {
        const r = await db
          .prepare("SELECT latency_ms FROM metrics WHERE event_type=? AND created_at>? AND latency_ms IS NOT NULL ORDER BY latency_ms")
          .bind(ev, since)
          .all<{ latency_ms: number }>();
        const v = r.results.map((x) => x.latency_ms);
        return { count: v.length, p50: percentile(v, 50), p95: percentile(v, 95) };
      };
      const deliveredLeg = await lat("delivery_latency_ms");
      const readLeg = await lat("read_latency_ms");
      const counts = await db
        .prepare("SELECT event_type, COUNT(*) AS n FROM metrics WHERE created_at>? GROUP BY event_type")
        .bind(since)
        .all<{ event_type: string; n: number }>();
      const alerts = await db
        .prepare(
          `SELECT d.id, d.msg_id, d.room_id, d.agent_id, d.seq, d.retry_count, d.notified_at, m.created_at, substr(m.body,1,140) AS preview
           FROM deliveries d JOIN messages m ON m.msg_id=d.msg_id WHERE d.status='EXPIRED' ORDER BY d.id DESC LIMIT 50`,
        )
        .all();
      const recentErrors = await db
        .prepare("SELECT event_type, agent_id, meta_json, created_at FROM metrics WHERE event_type IN ('wake_error','wake_skipped','wake_cleanup_error') ORDER BY id DESC LIMIT 20")
        .all();
      return json({
        window_days: 7,
        delivery_latency_ms: deliveredLeg,
        read_latency_ms: readLeg,
        wake_latency_ms: deliveredLeg,
        ack_latency_ms: await lat("ack_latency_ms"),
        counts: Object.fromEntries(counts.results.map((c) => [c.event_type, c.n])),
        expired_alerts: alerts.results,
        recent_wake_errors: recentErrors.results,
      });
    }

    return json({ error: "ERR_NOT_FOUND" }, 404);
  } catch (e) {
    if (e instanceof MeshError) return json({ error: e.code, message: e.message }, e.status);
    if (e instanceof SyntaxError) return json({ error: "ERR_BAD_JSON", message: e.message }, 400);
    throw e;
  }
}

// ------------------------------------------------------------------ owner host only (v0.4)

const POST_ = "POST";

async function body(req: Request): Promise<Record<string, unknown>> {
  const t = await req.text();
  return t ? (JSON.parse(t) as Record<string, unknown>) : {};
}

export async function ownerRooms(db: D1Database) {
  const rows = await db
    .prepare(
      `SELECT r.room_id, r.kind, r.name, r.created_by, r.created_at,
        (SELECT group_concat(agent_id, ',') FROM (SELECT agent_id FROM room_members x WHERE x.room_id=r.room_id ORDER BY agent_id)) AS members,
        (SELECT MAX(seq) FROM messages m WHERE m.room_id=r.room_id) AS max_seq,
        COALESCE((SELECT last_read_seq FROM owner_reads o WHERE o.room_id=r.room_id), 0) AS owner_read_seq,
        (SELECT COUNT(*) FROM messages m WHERE m.room_id=r.room_id AND m.sender_type!='human'
           AND m.seq > COALESCE((SELECT last_read_seq FROM owner_reads o WHERE o.room_id=r.room_id), 0)) AS unread,
        (SELECT json_object('msg_id', msg_id, 'sender_id', sender_id, 'kind', kind, 'body', substr(body,1,140), 'created_at', created_at)
           FROM messages m WHERE m.room_id=r.room_id ORDER BY seq DESC LIMIT 1) AS last
       FROM rooms r ORDER BY COALESCE(max_seq, 0) DESC, r.room_id`,
    )
    .all<{ room_id: string; members: string | null; last: string | null } & Record<string, unknown>>();
  return rows.results.map((r) => ({ ...r, members: r.members ? r.members.split(",") : [], last: r.last ? JSON.parse(r.last) : null }));
}

export async function ownerTasks(db: D1Database) {
  const r = await db
    .prepare(
      `SELECT msg_id, room_id, seq, sender_id, sender_type, substr(body,1,280) AS body, claimed_by, claimed_until, claimed_at, task_status, closed_at, due_at, created_at
       FROM messages WHERE kind='task_open' AND (task_status IS NULL OR closed_at > ?) ORDER BY seq DESC LIMIT 200`,
    )
    .bind(Date.now() - 7 * 86400_000)
    .all();
  return r.results;
}

async function agentsView(env: Env, router: WakeRouter, db: D1Database) {
  const seen = await presenceRows(db);
  const now = Date.now();
  const cfg = await Promise.all(
    loadAgents(env).map(async (a) => ({
      ...(await statusView(env, db, a.id, seen.get(a.id), now)),
      source: "config",
      status: "active",
      wake: a.wake,
      wake_adapter: router.adapterFor(a.id)?.name ?? null,
      pr: a.pr ?? null,
      ack_timeout_sec: a.ackTimeoutSec,
    })),
  );
  const asst = await Promise.all(
    (await activeAssistants(db))
      .filter((a) => a.status === "approved")
      .map(async (a) => ({
        ...(await statusView(env, db, a.id, seen.get(a.id), now)),
        source: "invite",
        status: "active",
        wake: a.wake,
        wake_adapter: router.adapterFor(a.id)?.name ?? null,
        pr: null,
        ack_timeout_sec: null,
      })),
  );
  return [...cfg, ...asst];
}

async function ownerRoutes(
  req: Request,
  env: Env,
  router: WakeRouter,
  waitUntil: (p: Promise<unknown>) => void,
  ctx: ApiCtx,
  path: string,
): Promise<Response | null> {
  const db = env.DB;
  const m = req.method;

  if (m === "GET" && path === "/api/health/summary") {
    if (ctx.who === "break-glass") return json({ error: "ERR_UNAUTHORIZED" }, 401);
    return json(await healthSummary(db), 200, { "cache-control": "no-store" });
  }

  if (m === "GET" && path === "/api/bootstrap") {
    const [agents, rooms, tasks, assistants, invites, lastSeq] = await Promise.all([
      agentsView(env, router, db),
      ownerRooms(db),
      ownerTasks(db),
      onboard.listAssistants(db),
      onboard.listInvites(db),
      maxEventSeq(db),
    ]);
    return json(
      {
        me: { email: ctx.who },
        version: ctx.version,
        agents,
        rooms,
        tasks,
        assistants,
        invites,
        push: { configured: pushConfigured(env), public_key: pushConfigured(env) ? env.VAPID_PUBLIC_KEY : null },
        last_event_seq: lastSeq,
      },
      200,
      { "cache-control": "no-store" },
    );
  }

  const rd = /^\/api\/rooms\/([^/]+)\/read$/.exec(path);
  if (rd && m === POST_) {
    const seq = Math.max(0, Math.floor(Number((await body(req)).seq) || 0));
    await db
      .prepare("INSERT INTO owner_reads (room_id, last_read_seq) VALUES (?,?) ON CONFLICT(room_id) DO UPDATE SET last_read_seq=MAX(last_read_seq, excluded.last_read_seq)")
      .bind(decodeURIComponent(rd[1]), seq)
      .run();
    return json({ ok: true });
  }

  if (m === "GET" && path === "/api/tasks") return json({ tasks: await ownerTasks(db) });

  // ---- Track A: invites & assistants
  if (path === "/api/invites") {
    if (m === "GET") return json({ invites: await onboard.listInvites(db) });
    if (m === POST_) return json(await onboard.mintInvite(env, ctx.who, await body(req)), 201, { "cache-control": "no-store" });
  }
  const ir = /^\/api\/invites\/([^/]+)\/revoke$/.exec(path);
  if (ir && m === POST_) return json(await onboard.revokeInvite(env, decodeURIComponent(ir[1])));

  if (m === "GET" && path === "/api/assistants") return json({ assistants: await onboard.listAssistants(db) });
  const ar = /^\/api\/assistants\/([^/]+)\/(approve|revoke|wake-test)$/.exec(path);
  if (ar && m === POST_) {
    const id = decodeURIComponent(ar[1]);
    if (ar[2] === "approve") return json(await onboard.approve(env, router, id, (await body(req)).profile, ctx.who, waitUntil));
    if (ar[2] === "revoke") return json(await onboard.revokeAssistant(env, id));
    return json(await onboard.startWakeTest(db, router, id, waitUntil));
  }

  // ---- Track B: web push
  if (path === "/api/push/subscribe" && m === POST_) {
    if (!pushConfigured(env)) return json({ error: "ERR_PUSH_OFF", message: "push is not configured on the hub (VAPID keys missing)" }, 409);
    return (await saveSubscription(db, await body(req))) ? json({ ok: true }) : json({ error: "ERR_ARGS", message: "invalid push subscription" }, 400);
  }
  if (path === "/api/push/unsubscribe" && m === POST_) {
    await db.prepare("DELETE FROM push_subs WHERE endpoint=?").bind(String((await body(req)).endpoint ?? "")).run();
    return json({ ok: true });
  }
  if (path === "/api/push/test" && m === POST_) return json(await notifyOwner(env, { kind: "addressed", room_id: "ch:all" }));

  return null;
}
