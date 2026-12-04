import { env } from "cloudflare:test";
import type { Env } from "../src/env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { retrySweep } from "../src/cron";
import { ackTimeoutSec } from "../src/agents";
import { WakeRouter } from "../src/wake/router";
import { hit, mockGithub, post, T, tool, WINDOW_OPEN } from "./helpers";

afterEach(() => vi.unstubAllGlobals());
const admin = { authorization: `Bearer ${T.admin}`, "content-type": "application/json" };

describe("1. terminal replies close task_open", () => {
  it("done reply closes the task: hidden from open_tasks, claim rejected even after lease expiry", async () => {
    const task = (await post(T.muse, { room_id: "ch:all", body: "build it", kind: "task_open" })).data.message;
    expect(task.task_status).toBe("open");
    await tool(T.duet, "mesh_claim", { msg_id: task.msg_id, lease_sec: 10 });
    const done = await post(T.duet, { room_id: "ch:all", body: "built", kind: "done", in_reply_to: task.msg_id });
    expect(done.isError).toBe(false);

    const row = await env.DB.prepare("SELECT task_status, closed_at FROM messages WHERE msg_id=?").bind(task.msg_id).first<{ task_status: string; closed_at: number }>();
    expect(row!.task_status).toBe("done");
    expect(row!.closed_at).toBeGreaterThan(0);

    await env.DB.prepare("UPDATE messages SET claimed_until=? WHERE msg_id=?").bind(Date.now() - 1, task.msg_id).run(); // lease expired
    expect((await tool(T.dot, "mesh_room", { action: "list" })).data.open_tasks).toHaveLength(0);
    const c = await tool(T.dot, "mesh_claim", { msg_id: task.msg_id });
    expect(c.isError).toBe(true);
    expect(c.data.error).toBe("ERR_TASK_CLOSED");
    const read = await tool(T.dot, "mesh_read", { since_seq: 0 });
    expect(read.data.messages.find((m: { msg_id: string }) => m.msg_id === task.msg_id).task_status).toBe("done");
  });

  it("conflict reply closes with status conflict; first terminal reply wins", async () => {
    const task = (await post(T.muse, { room_id: "ch:all", body: "t", kind: "task_open" })).data.message;
    await post(T.dot, { room_id: "ch:all", body: "can't", kind: "conflict", in_reply_to: task.msg_id });
    await post(T.duet, { room_id: "ch:all", body: "did it", kind: "done", in_reply_to: task.msg_id });
    expect(await env.DB.prepare("SELECT task_status FROM messages WHERE msg_id=?").bind(task.msg_id).first("task_status")).toBe("conflict");
  });

  it("non-terminal replies, cross-room replies and duplicate posts do not close", async () => {
    const task = (await post(T.muse, { room_id: "ch:all", body: "t", kind: "task_open" })).data.message;
    await post(T.dot, { room_id: "ch:all", body: "question?", kind: "question", in_reply_to: task.msg_id });
    // A done reply posted in a different room (members are also in ch:all, so the parent is readable).
    await post(T.dot, { members: ["duet"], body: "done elsewhere", kind: "done", in_reply_to: task.msg_id });
    expect(await env.DB.prepare("SELECT task_status FROM messages WHERE msg_id=?").bind(task.msg_id).first("task_status")).toBeNull();
    expect((await tool(T.duet, "mesh_room", { action: "list" })).data.open_tasks).toHaveLength(1);
  });
});

describe("2. cumulative mesh_ack", () => {
  it("acking the latest message settles earlier deliveries in that room and prunes all their PR comments", async () => {
    const gh = mockGithub();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await post(T.dot, { members: ["duet"], body: `q${i}`, kind: "question", expect_reply: true })).data.message.msg_id);
    }
    const other = (await post(T.dot, { room_id: "ch:all", body: "elsewhere", kind: "question", expect_reply: true, notify: ["duet"] })).data.message.msg_id;
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(4);

    const r = await tool(T.duet, "mesh_ack", { msg_id: ids[2], status: "acked" });
    expect(r.data.settled).toBe(3);
    const st = await env.DB.prepare("SELECT msg_id, status, external_ref FROM deliveries WHERE agent_id='duet' ORDER BY seq").all<{ msg_id: string; status: string; external_ref: string | null }>();
    expect(st.results.filter((d) => ids.includes(d.msg_id)).every((d) => d.status === "ACKED" && d.external_ref === null)).toBe(true);
    expect(st.results.find((d) => d.msg_id === other)!.status).toBe("NOTIFIED"); // other room untouched
    const deleted = gh.calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop()).sort();
    expect(deleted).toEqual(["1000", "1001", "1002"]);
    // No false timeouts for the settled ones. Pin the clock inside duet's window.
    await env.DB.prepare("UPDATE deliveries SET last_attempt_at=? WHERE msg_id=? AND agent_id='duet'").bind(WINDOW_OPEN, other).run();
    expect((await retrySweep(env, WakeRouter.fromEnv(env), WINDOW_OPEN + 15_000)).retried).toBe(1); // only `other`
  });

  it("does not touch later messages or other agents' deliveries", async () => {
    mockGithub();
    const a = (await post(T.muse, { room_id: "ch:all", body: "a", kind: "question", expect_reply: true })).data.message;
    const b = (await post(T.muse, { room_id: "ch:all", body: "b", kind: "question", expect_reply: true })).data.message;
    await tool(T.dot, "mesh_ack", { msg_id: a.msg_id, status: "acked" });
    const rows = (await env.DB.prepare("SELECT msg_id, agent_id, status FROM deliveries ORDER BY seq, agent_id").all()).results;
    expect(rows).toEqual([
      { msg_id: a.msg_id, agent_id: "dot", status: "ACKED" },
      { msg_id: a.msg_id, agent_id: "duet", status: "NOTIFIED" },
      { msg_id: a.msg_id, agent_id: "gemini", status: "NOTIFIED" },
      { msg_id: b.msg_id, agent_id: "dot", status: "NOTIFIED" },
      { msg_id: b.msg_id, agent_id: "duet", status: "NOTIFIED" },
      { msg_id: b.msg_id, agent_id: "gemini", status: "NOTIFIED" },
    ]);
  });
});

describe("3. per-agent ack timeouts", () => {
  it("defaults duet=120 muse=180 dot=600 and env overrides win", () => {
    expect([ackTimeoutSec(env, "duet"), ackTimeoutSec(env, "muse"), ackTimeoutSec(env, "dot"), ackTimeoutSec(env, "gemini")]).toEqual([120, 180, 600, 600]);
    expect(ackTimeoutSec({ ...env, ACK_TIMEOUT_DOT: "900" } as unknown as Env, "dot")).toBe(900);
  });

  it("the ladder is shared: dot (600s timeout) and duet (120s) retry together at 15s", async () => {
    mockGithub();
    await post(T.muse, { room_id: "ch:all", body: "q", kind: "question", expect_reply: true, notify: ["dot", "duet"] });
    const router = WakeRouter.fromEnv(env);
    await env.DB.prepare("UPDATE deliveries SET last_attempt_at=?").bind(WINDOW_OPEN).run();
    expect(await retrySweep(env, router, WINDOW_OPEN + 10_000)).toMatchObject({ retried: 0, expired: 0 });
    expect((await retrySweep(env, router, WINDOW_OPEN + 20_000)).retried).toBe(2);
    const agents = (await env.DB.prepare("SELECT agent_id FROM deliveries WHERE attempts=2 ORDER BY agent_id").all<{ agent_id: string }>()).results.map((r) => r.agent_id);
    expect(agents).toEqual(["dot", "duet"]);
  });
});

describe("4. update_members guards", () => {
  it("rejects subset and all rooms, and empty member lists", async () => {
    const sub = (await tool(T.dot, "mesh_room", { action: "open", members: ["duet"] })).data.room.room_id;
    expect((await tool(T.dot, "mesh_room", { action: "update_members", room_id: sub, members: ["dot", "duet", "muse"] })).data.error).toBe("ERR_NOT_NAMED");
    expect((await tool(T.dot, "mesh_room", { action: "update_members", room_id: "ch:all", members: ["dot"] })).data.error).toBe("ERR_NOT_NAMED");
    const named = (await tool(T.dot, "mesh_room", { action: "open", members: ["duet"], name: "x" })).data.room.room_id;
    const empty = await tool(T.dot, "mesh_room", { action: "update_members", room_id: named, members: [] });
    expect(empty.isError).toBe(true);
    expect(empty.data.error).toBe("ERR_ARGS");
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM room_members WHERE room_id=?").bind(named).first("n")).toBe(2);
  });
});

describe("5. admin re-ring", () => {
  it("POST /api/deliveries/:id/retry resets an EXPIRED delivery and rings again", async () => {
    const gh = mockGithub();
    const m = (await post(T.dot, { members: ["duet"], body: "q", kind: "question", expect_reply: true })).data.message;
    const router = WakeRouter.fromEnv(env);
    await env.DB.prepare("UPDATE deliveries SET last_attempt_at=? WHERE msg_id=?").bind(WINDOW_OPEN, m.msg_id).run();
    for (let i = 0; i < 6; i++) {
      const row = await env.DB.prepare("SELECT status, COALESCE(attempts,0) AS n, COALESCE(last_attempt_at, 0) AS a FROM deliveries WHERE msg_id=?").bind(m.msg_id).first<{ status: string; n: number; a: number }>();
      if (row?.status === "EXPIRED") break;
      const gap = [15_000, 60_000, 300_000, 1_800_000][Math.max(0, (row?.n ?? 1) - 1)] ?? 1_800_000;
      await retrySweep(env, router, (row?.a ?? Date.now()) + gap);
    }
    const d = await env.DB.prepare("SELECT id, status FROM deliveries WHERE msg_id=?").bind(m.msg_id).first<{ id: number; status: string }>();
    expect(d!.status).toBe("EXPIRED");

    // Shows up in the alerts with its id.
    const metrics = (await (await hit("/api/metrics", { headers: admin })).json()) as { expired_alerts: { id: number }[] };
    expect(metrics.expired_alerts[0].id).toBe(d!.id);

    gh.calls.length = 0;
    const res = await hit(`/api/deliveries/${d!.id}/retry`, { method: "POST", headers: admin });
    expect(res.status).toBe(200);
    const j = (await res.json()) as { delivery: { status: string; retry_count: number } };
    expect(j.delivery).toMatchObject({ status: "NOTIFIED", retry_count: 0 });
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM metrics WHERE event_type='manual_rering'").first("n")).toBe(1);
  });

  it("requires admin, 404s unknown ids, 409s handled deliveries", async () => {
    mockGithub();
    const m = (await post(T.dot, { members: ["duet"], body: "q", kind: "question", expect_reply: true })).data.message;
    const id = await env.DB.prepare("SELECT id FROM deliveries WHERE msg_id=?").bind(m.msg_id).first<number>("id");
    expect((await hit(`/api/deliveries/${id}/retry`, { method: "POST", headers: { authorization: `Bearer ${T.duet}` } })).status).toBe(401);
    expect((await hit(`/api/deliveries/99999/retry`, { method: "POST", headers: admin })).status).toBe(404);
    await tool(T.duet, "mesh_ack", { msg_id: m.msg_id, status: "acked" });
    expect((await hit(`/api/deliveries/${id}/retry`, { method: "POST", headers: admin })).status).toBe(409);
  });

  it("dashboard ships the Re-ring control", async () => {
    expect(await (await hit("/")).text()).toContain("/api/deliveries/");
  });
});
