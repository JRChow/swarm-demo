/**
 * Phase 1 receipts. Points match the hub spec, with the schema correction:
 * status CHECK is unchanged; receipt columns are nullable and derived.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import migration from "../migrations/0007_receipts.sql?raw";
import { hydrate } from "../src/live";
import { post as hubPost, receiptOf, type Caller } from "../src/mesh";
import { aggregateReceipt, nextLadder } from "../src/receipts";
import { WakeRouter } from "../src/wake/router";
import { hit, key, mockGithub, post, T, tool, WINDOW_CLOSED, WINDOW_OPEN } from "./helpers";
import { inWindow, parseWindow } from "../src/window";
import { retrySweep } from "../src/cron";

const caller: Caller = { id: "dot", type: "agent", scope: "full" };

describe("1. migration 0007 is additive and leaves the status CHECK alone", () => {
  it("only adds the receipt columns and does not rebuild or widen status", () => {
    expect(migration.toUpperCase()).not.toContain("DROP");
    expect(migration).not.toMatch(/DELIVERED|REPLIED/);
    for (const col of ["delivered_at", "read_at", "replied_at", "attempts", "last_attempt_at"]) {
      expect(migration).toContain(`ADD COLUMN ${col}`);
    }
  });

  it("a pre-migration INSERT still works, and DELIVERED is not a legal status", async () => {
    const cols = (await env.DB.prepare("PRAGMA table_info(deliveries)").all<{ name: string }>()).results.map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["delivered_at", "read_at", "replied_at", "attempts", "last_attempt_at"]));
    await env.DB.prepare("INSERT INTO deliveries (msg_id, seq, room_id, agent_id, status) VALUES ('m_oldshape', 1, 'ch:all', 'dot', 'PENDING')").run();
    const row = await env.DB.prepare("SELECT attempts, delivered_at, read_at, replied_at, last_attempt_at FROM deliveries WHERE msg_id='m_oldshape'").first<{
      attempts: number | null;
      delivered_at: number | null;
      read_at: number | null;
      replied_at: number | null;
      last_attempt_at: number | null;
    }>();
    expect(row).toMatchObject({ attempts: 0, delivered_at: null, read_at: null, replied_at: null, last_attempt_at: null });
    await env.DB.prepare("UPDATE deliveries SET status='READ' WHERE msg_id='m_oldshape'").run();
    expect(await env.DB.prepare("SELECT status FROM deliveries WHERE msg_id='m_oldshape'").first("status")).toBe("READ");
    await expect(
      env.DB.prepare("INSERT INTO deliveries (msg_id, seq, room_id, agent_id, status) VALUES ('m_bad', 2, 'ch:all', 'dot', 'DELIVERED')").run(),
    ).rejects.toThrow();
  });
});

describe("2-4. delivered_at, READ, replied_at", () => {
  it("only mesh_read stamps delivered_at, and only for bodies it returns", async () => {
    mockGithub();
    const fyi = (await post(T.muse, { room_id: "ch:all", body: "fyi" })).data.message;
    const task = (await post(T.muse, { room_id: "ch:all", body: "do it", kind: "task_open" })).data.message;
    const leg = (msg: string) =>
      env.DB.prepare("SELECT status, delivered_at, read_at FROM deliveries WHERE msg_id=? AND agent_id='dot'").bind(msg).first<{
        status: string;
        delivered_at: number | null;
        read_at: number | null;
      }>();
    await tool(T.dot, "mesh_room", { action: "list" });
    expect((await leg(task.msg_id))!.delivered_at).toBeNull();
    expect((await leg(fyi.msg_id))!.delivered_at).toBeNull();
    const page = await tool(T.dot, "mesh_read", { limit: 1 });
    expect(page.data.messages).toHaveLength(1);
    const returned = page.data.messages[0].msg_id as string;
    const held = returned === fyi.msg_id ? task.msg_id : fyi.msg_id;
    expect((await leg(returned))!.delivered_at).toEqual(expect.any(Number));
    expect((await leg(held))!.delivered_at).toBeNull();
    await tool(T.dot, "mesh_read", {});
    const after = await leg(held);
    expect(after!.delivered_at).toEqual(expect.any(Number));
    expect(after!.status).not.toBe("READ");
    expect(after!.read_at).toBeNull();
    expect(receiptOf(after!)).toBe("delivered");
  });

  it("mesh_ack status=read sets READ and read_at; acked stays ACKED and is still cumulative", async () => {
    mockGithub();
    const a = (await post(T.muse, { room_id: "ch:all", body: "a", kind: "question", expect_reply: true })).data.message;
    const b = (await post(T.muse, { room_id: "ch:all", body: "b", kind: "question", expect_reply: true })).data.message;
    const read = await tool(T.dot, "mesh_ack", { msg_id: b.msg_id, status: "read" });
    expect(read.data.settled).toBe(2);
    const rows = (await env.DB.prepare("SELECT msg_id, status, read_at FROM deliveries WHERE agent_id='dot' ORDER BY seq").all<{
      msg_id: string;
      status: string;
      read_at: number | null;
    }>()).results;
    const earlier = rows.find((r) => r.msg_id === a.msg_id)!;
    const exact = rows.find((r) => r.msg_id === b.msg_id)!;
    expect(earlier).toMatchObject({ status: "READ", read_at: null });
    expect(exact.status).toBe("READ");
    expect(exact.read_at).toEqual(expect.any(Number));
    expect(receiptOf(earlier)).toBe("read");
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM metrics WHERE event_type='read_latency_ms'").first("n")).toBe(1);
    expect(await env.DB.prepare("SELECT msg_id FROM metrics WHERE event_type='read_latency_ms'").first("msg_id")).toBe(b.msg_id);
    const later = (await post(T.muse, { room_id: "ch:all", body: "c", kind: "question", expect_reply: true })).data.message;
    await tool(T.duet, "mesh_ack", { msg_id: later.msg_id, status: "done" });
    const duet = await env.DB.prepare("SELECT status, read_at, acked_at FROM deliveries WHERE msg_id=? AND agent_id='duet'").bind(later.msg_id).first<{
      status: string;
      read_at: number | null;
      acked_at: number | null;
    }>();
    expect(duet).toMatchObject({ status: "ACKED", read_at: null });
    expect(duet!.acked_at).toEqual(expect.any(Number));
    expect(receiptOf(duet!)).toBe("read");
  });

  it("a reply sets replied_at and leaves status inside the CHECK, including after ACKED", async () => {
    mockGithub();
    const q = (await post(T.muse, { room_id: "ch:all", body: "q", kind: "question", expect_reply: true })).data.message;
    await post(T.dot, { room_id: "ch:all", body: "answer", in_reply_to: q.msg_id });
    const d = await env.DB.prepare("SELECT status, replied_at, delivered_at FROM deliveries WHERE msg_id=? AND agent_id='dot'").bind(q.msg_id).first<{
      status: string;
      replied_at: number | null;
      delivered_at: number | null;
    }>();
    expect(d!.replied_at).toEqual(expect.any(Number));
    expect(["PENDING", "NOTIFIED", "READ", "ACKED", "EXPIRED"]).toContain(d!.status);
    expect(receiptOf(d!)).toBe("replied");

    const q2 = (await post(T.muse, { room_id: "ch:all", body: "q2", kind: "question", expect_reply: true })).data.message;
    await tool(T.duet, "mesh_ack", { msg_id: q2.msg_id, status: "acked" });
    await post(T.duet, { room_id: "ch:all", body: "late", in_reply_to: q2.msg_id });
    const acked = await env.DB.prepare("SELECT status, replied_at FROM deliveries WHERE msg_id=? AND agent_id='duet'").bind(q2.msg_id).first<{
      status: string;
      replied_at: number | null;
    }>();
    expect(acked).toMatchObject({ status: "ACKED" });
    expect(acked!.replied_at).toEqual(expect.any(Number));
    expect(receiptOf(acked!)).toBe("replied");
  });

  it("receipt precedence and the aggregate tick", () => {
    expect(receiptOf({ status: "NOTIFIED" })).toBe("sent");
    expect(receiptOf({ status: "PENDING" })).toBe("sent");
    expect(receiptOf({ status: "NOTIFIED", delivered_at: 1 })).toBe("delivered");
    expect(receiptOf({ status: "READ" })).toBe("read");
    expect(receiptOf({ status: "ACKED" })).toBe("read");
    expect(receiptOf({ status: "NOTIFIED", read_at: 1 })).toBe("read");
    expect(receiptOf({ status: "ACKED", replied_at: 1 })).toBe("replied");
    expect(receiptOf({ status: "EXPIRED" })).toBe("expired");
    expect(receiptOf({ status: "EXPIRED", delivered_at: 1 })).toBe("delivered");
    expect(aggregateReceipt(["read", "replied", "sent"])).toBe("sent");
    expect(aggregateReceipt(["read", "delivered"])).toBe("delivered");
    expect(aggregateReceipt(["read", "replied"])).toBe("read");
    expect(aggregateReceipt(["expired", "read"])).toBe("expired");
    expect(aggregateReceipt(["replied"])).toBe("replied");
  });
});

describe("5. DM wake", () => {
  it("a 2-member set room wakes on a plain message; channels, larger sets, and done do not", async () => {
    const gh = mockGithub();
    const dm = await post(T.dot, { members: ["duet"], body: "fyi" });
    expect(dm.data.woke).toEqual(["duet"]);
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(1);

    gh.calls.length = 0;
    expect((await post(T.dot, { room_id: "ch:all", body: "fyi" })).data.woke).toEqual([]);
    expect((await post(T.dot, { members: ["duet", "muse"], body: "fyi" })).data.woke).toEqual([]);
    const named = (await tool(T.dot, "mesh_room", { action: "open", members: ["duet"], name: "topic" })).data.room.room_id;
    expect((await post(T.dot, { room_id: named, body: "fyi" })).data.woke).toEqual([]);
    expect((await post(T.dot, { members: ["duet"], body: "closing", kind: "done" })).data.woke).toEqual([]);
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(0);

    const owner = await hit("/api/rooms/ch:all/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${T.admin}`, "content-type": "application/json" },
      body: JSON.stringify({ body: "owner fyi", kind: "message", expect_reply: false, idempotency_key: key() }),
    });
    expect(((await owner.json()) as { woke: string[] }).woke).toEqual([]);
  });
});

describe("6. retry ladder on the Live alarm", () => {
  it("nextLadder is 15s, 60s, 5m, then 30m to EXPIRED", () => {
    expect(nextLadder(1, 1_000, 1_000 + 14_999)).toMatchObject({ action: "wait" });
    expect(nextLadder(1, 1_000, 1_000 + 15_000)).toMatchObject({ action: "ring" });
    expect(nextLadder(2, 1_000, 1_000 + 60_000)).toMatchObject({ action: "ring" });
    expect(nextLadder(3, 1_000, 1_000 + 5 * 60_000)).toMatchObject({ action: "ring" });
    expect(nextLadder(4, 1_000, 1_000 + 30 * 60_000 - 1)).toMatchObject({ action: "wait" });
    expect(nextLadder(4, 1_000, 1_000 + 30 * 60_000)).toMatchObject({ action: "expire" });
  });

  it("skips the ladder outside the wake window and starts the 15s gap when it opens", async () => {
    mockGithub();
    const duet = parseWindow("hourly 09-22 PT +doorbell")!;
    expect(inWindow(duet, WINDOW_CLOSED)).toBe(false);
    expect(inWindow(duet, WINDOW_OPEN)).toBe(true);
    const m = (await post(T.dot, { members: ["duet"], body: "overnight", kind: "message" })).data.message;
    await env.DB.prepare("UPDATE deliveries SET last_attempt_at=?, attempts=1 WHERE msg_id=? AND agent_id='duet'").bind(WINDOW_CLOSED, m.msg_id).run();
    const router = WakeRouter.fromEnv(env);
    const overnight = await retrySweep(env, router, WINDOW_CLOSED + 6 * 3600_000);
    expect(overnight).toEqual({ retried: 0, expired: 0 });
    const still = await env.DB.prepare("SELECT status, COALESCE(attempts,0) AS n FROM deliveries WHERE msg_id=? AND agent_id='duet'").bind(m.msg_id).first<{ status: string; n: number }>();
    expect(still).toMatchObject({ n: 1 });
    expect(still!.status).not.toBe("EXPIRED");
    const skipped = await env.DB.prepare("SELECT meta_json FROM metrics WHERE event_type='wake_skipped' AND msg_id=?").bind(m.msg_id).first<{ meta_json: string }>();
    expect(JSON.parse(skipped!.meta_json)).toMatchObject({ reason: "outside_window" });
    expect(await retrySweep(env, router, WINDOW_OPEN + 14_000)).toEqual({ retried: 0, expired: 0 });
    expect(await retrySweep(env, router, WINDOW_OPEN + 15_000)).toEqual({ retried: 1, expired: 0 });
    expect(await env.DB.prepare("SELECT COALESCE(attempts,0) AS n FROM deliveries WHERE msg_id=? AND agent_id='duet'").bind(m.msg_id).first("n")).toBe(2);
  });

  it("poking Live runs a due retry without marking the row delivered", async () => {
    const gh = mockGithub();
    const m = (await post(T.dot, { members: ["duet"], body: "q", kind: "question", expect_reply: true })).data.message;
    const duet = parseWindow("hourly 09-22 PT +doorbell")!;
    const now = Date.now();
    const anchor = now - 30_000;
    await env.DB.prepare("UPDATE deliveries SET last_attempt_at=? WHERE msg_id=? AND agent_id='duet'").bind(anchor, m.msg_id).run();
    gh.calls.length = 0;
    const res = await env.LIVE.get(env.LIVE.idFromName("live")).fetch("https://live.internal/poke", { method: "POST" });
    expect(res.status).toBe(200);
    const after = await env.DB.prepare("SELECT status, COALESCE(attempts,0) AS n, retry_count, delivered_at FROM deliveries WHERE msg_id=? AND agent_id='duet'").bind(m.msg_id).first<{
      status: string;
      n: number;
      retry_count: number;
      delivered_at: number | null;
    }>();
    expect(after!.delivered_at).toBeNull();
    if (inWindow(duet, now) && inWindow(duet, anchor)) {
      expect(after).toMatchObject({ status: "NOTIFIED", n: 2, retry_count: 1 });
      expect(gh.calls.map((c) => c.method)).toEqual(["DELETE", "POST"]);
    } else {
      expect(after!.n).toBe(1);
      expect(after!.status).not.toBe("EXPIRED");
    }
  });
});

describe("7. post path", () => {
  it("inserts in one batch, resolves a duplicate with one idempotency SELECT, and defers metrics", async () => {
    const db = env.DB;
    const info = { batches: 0, selects: [] as string[] };
    const wrapped = new Proxy(db, {
      get(target, prop, recv) {
        if (prop === "batch") {
          return (stmts: D1PreparedStatement[]) => {
            info.batches++;
            return target.batch(stmts);
          };
        }
        if (prop === "prepare") {
          return (sql: string) => {
            if (/^\s*SELECT/i.test(sql)) info.selects.push(sql.replace(/\s+/g, " "));
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? (v as (...args: unknown[]) => unknown).bind(target) : v;
      },
    });
    const pending: Promise<unknown>[] = [];
    const idem = key();
    const first = await hubPost(wrapped, caller, { room_id: "ch:all", body: "once", kind: "message", idempotency_key: idem }, (p) => pending.push(p));
    expect(first.duplicate).toBe(false);
    expect(info.batches).toBe(1);
    expect(info.selects.some((s) => /idempotency_key/i.test(s))).toBe(false);
    expect(info.selects.some((s) => /FROM messages WHERE msg_id/i.test(s))).toBe(false);
    expect(pending.length).toBeGreaterThan(0);
    await Promise.all(pending);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM metrics WHERE event_type='post' AND msg_id=?").bind(first.message!.msg_id).first("n")).toBe(1);

    info.batches = 0;
    info.selects = [];
    const again = await hubPost(wrapped, caller, { room_id: "ch:all", body: "twice", kind: "message", idempotency_key: idem }, (p) => pending.push(p));
    expect(again.duplicate).toBe(true);
    expect(again.message!.msg_id).toBe(first.message!.msg_id);
    expect(info.selects.filter((s) => /idempotency_key/i.test(s))).toHaveLength(1);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM messages WHERE idempotency_key LIKE ?").bind(`%${idem}`).first("n")).toBe(1);
  });
});

describe("8. Live.hydrate batches a page", () => {
  it("loads messages and deliveries with IN lists instead of one query per event", async () => {
    mockGithub();
    for (let i = 0; i < 4; i++) await post(T.dot, { room_id: "ch:all", body: `m${i}`, kind: "question", expect_reply: true });
    const rows = (await env.DB.prepare("SELECT * FROM events WHERE type='message' ORDER BY seq").all()).results;
    expect(rows.length).toBeGreaterThanOrEqual(4);
    let prepares = 0;
    const db = new Proxy(env.DB, {
      get(target, prop, recv) {
        if (prop === "prepare") {
          return (sql: string) => {
            prepares++;
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? (v as (...args: unknown[]) => unknown).bind(target) : v;
      },
    });
    const frames = await hydrate(db, rows as never);
    expect(frames.filter((f) => f.kind === "message" && f.data)).toHaveLength(rows.length);
    const deliveries = (frames[0].data as { deliveries: { receipt: string }[] }).deliveries;
    expect(deliveries.length).toBeGreaterThan(0);
    expect(deliveries.every((d) => d.receipt === "sent")).toBe(true);
    expect(prepares).toBeLessThan(rows.length);
  });
});

describe("webhook wake hook", () => {
  it("a 2xx ring records an attempt and NOTIFIED, and does not set delivered_at", async () => {
    await env.DB.prepare("INSERT INTO deliveries (msg_id, seq, room_id, agent_id, status) VALUES ('m_wh', 1, 'ch:all', 'duet', 'PENDING')").run();
    const id = await env.DB.prepare("SELECT id FROM deliveries WHERE msg_id='m_wh'").first<number>("id");
    const router = new WakeRouter({
      duet: { name: "webhook", async wake() { return { ok: true, external_ref: "wh-2xx" }; } },
    });
    expect(await router.ring(env.DB, { agent_id: "duet", room_id: "ch:all", seq: 1, msg_id: "m_wh", delivery_id: id! })).toBe(true);
    const row = await env.DB.prepare("SELECT status, attempts, delivered_at, external_ref FROM deliveries WHERE id=?").bind(id).first<{
      status: string;
      attempts: number;
      delivered_at: number | null;
      external_ref: string | null;
    }>();
    expect(row).toMatchObject({ status: "NOTIFIED", attempts: 1, delivered_at: null, external_ref: "wh-2xx" });
  });
});
