import { env } from "cloudflare:test";
import type { Env } from "../src/env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { retrySweep } from "../src/cron";
import { WakeRouter } from "../src/wake/router";
import { hit, mockGithub, post, T, tool, WINDOW_OPEN } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

const delivery = (msgId: string, agent: string) =>
  env.DB.prepare("SELECT * FROM deliveries WHERE msg_id=? AND agent_id=?").bind(msgId, agent).first<Record<string, unknown>>();
const signal = (token: string) => hit("/v1/signal", { headers: { authorization: `Bearer ${token}` } });

describe("GitHub PR doorbell", () => {
  it("1:1 DM to duet rings only PR_DUET with a content-free pointer, and prunes it on ack", async () => {
    const gh = mockGithub();
    const r = await post(T.dot, { members: ["duet"], body: "SECRET BODY", kind: "question", expect_reply: true });
    const m = r.data.message;
    expect(r.data.woke).toEqual(["duet"]);
    const posts = gh.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe("https://api.github.com/repos/JRChow/agent-board/issues/11/comments");
    const body = JSON.parse(posts[0].body!).body;
    expect(body).toBe(`wake:duet room=set:dot+duet seq=${m.seq} msg=${m.msg_id}`);
    expect(body).not.toContain("SECRET");
    expect(body).not.toContain(T.duet);

    // Regression: fetch must be called unbound (Workers rejects other `this` with "Illegal invocation").
    for (const ctx of gh.fn.mock.contexts) expect(ctx === undefined || ctx === globalThis).toBe(true);

    const d = await delivery(m.msg_id, "duet");
    expect(d).toMatchObject({ status: "NOTIFIED", external_ref: "1000" });

    await tool(T.duet, "mesh_read", {});
    const seen = await delivery(m.msg_id, "duet");
    expect(seen!.status).toBe("NOTIFIED");
    expect(seen!.delivered_at).toEqual(expect.any(Number));
    expect(seen!.read_at).toBeNull();
    await tool(T.duet, "mesh_ack", { msg_id: m.msg_id, status: "acked" });
    const del = gh.calls.filter((c) => c.method === "DELETE");
    expect(del).toHaveLength(1);
    expect(del[0].url).toBe("https://api.github.com/repos/JRChow/agent-board/issues/comments/1000");
    expect(await delivery(m.msg_id, "duet")).toMatchObject({ status: "ACKED", external_ref: null });
  });

  it("group question rings dot and duet on separate PRs; task_open wakes even without expect_reply", async () => {
    const gh = mockGithub();
    await post(T.muse, { room_id: "ch:all", body: "anyone?", kind: "task_open" });
    const urls = gh.calls.filter((c) => c.method === "POST").map((c) => c.url).sort();
    expect(urls).toEqual([
      "https://api.github.com/repos/JRChow/agent-board/issues/11/comments",
      "https://api.github.com/repos/JRChow/agent-board/issues/12/comments",
      "https://api.github.com/repos/JRChow/agent-board/issues/13/comments",
    ]);
  });

  it("skips gracefully when a PR number is unset", async () => {
    const gh = mockGithub();
    const router = WakeRouter.fromEnv({ ...env, PR_DOT: undefined } as unknown as Env);
    const r = await post(T.duet, { members: ["dot"], body: "q", kind: "question", expect_reply: true });
    // the default router (from test env) already rang; ring again with the unconfigured one
    gh.fn.mockClear();
    const d = await delivery(r.data.message.msg_id, "dot");
    await router.ring(env.DB, { agent_id: "dot", room_id: "set:dot+duet", seq: r.data.message.seq, msg_id: r.data.message.msg_id, delivery_id: d!.id as number });
    expect(gh.fn).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM metrics WHERE event_type='wake_skipped'").first("n")).toBe(1);
  });

  it("a GitHub failure does not fail mesh_post", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    const r = await post(T.dot, { members: ["duet"], body: "q", kind: "question", expect_reply: true });
    expect(r.isError).toBe(false);
    expect((await delivery(r.data.message.msg_id, "duet"))!.status).toBe("PENDING");
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM metrics WHERE event_type='wake_error'").first("n")).toBe(1);
  });
});

describe("/v1/signal", () => {
  it("204 when idle, 200 with counts (no bodies) when pending, flips PENDING->NOTIFIED, 204 after read+ack", async () => {
    mockGithub();
    expect((await hit("/v1/signal")).status).toBe(401);
    expect((await signal(T.muse)).status).toBe(204);

    const m = (await post(T.duet, { members: ["muse"], body: "TOP SECRET", kind: "question", expect_reply: true })).data.message;
    expect((await delivery(m.msg_id, "muse"))!.status).toBe("PENDING");

    const res = await signal(T.muse);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("TOP SECRET");
    expect(JSON.parse(text)).toEqual({ unread_count: 1, max_seq: m.seq, rooms: [{ room_id: "set:duet+muse", unread: 1, max_seq: m.seq }] });
    expect((await delivery(m.msg_id, "muse"))!.status).toBe("NOTIFIED");

    // Still unanswered -> still signalled.
    expect((await signal(T.muse)).status).toBe(200);
    await tool(T.muse, "mesh_read", {});
    expect((await signal(T.muse)).status).toBe(204);
    // Other agents' signal is independent.
    expect((await signal(T.dot)).status).toBe(204);
  });
});

describe("retry ladder", () => {
  it("re-rings at 15s then walks 60s, 5m and 30m before EXPIRED", async () => {
    const gh = mockGithub();
    const m = (await post(T.dot, { members: ["duet"], body: "q", kind: "question", expect_reply: true })).data.message;
    const router = WakeRouter.fromEnv(env);
    await env.DB.prepare("UPDATE deliveries SET last_attempt_at=? WHERE msg_id=? AND agent_id='duet'").bind(WINDOW_OPEN, m.msg_id).run();
    const anchor = async () =>
      (await env.DB.prepare("SELECT COALESCE(last_attempt_at, 0) AS a, COALESCE(attempts,0) AS n FROM deliveries WHERE msg_id=? AND agent_id='duet'").bind(m.msg_id).first<{ a: number; n: number }>())!;

    let row = await anchor();
    expect(row.n).toBe(1);
    expect(await retrySweep(env, router, row.a + 14_000)).toEqual({ retried: 0, expired: 0 });

    gh.calls.length = 0;
    expect(await retrySweep(env, router, row.a + 15_000)).toEqual({ retried: 1, expired: 0 });
    expect(gh.calls.map((c) => c.method)).toEqual(["DELETE", "POST"]);
    expect(await delivery(m.msg_id, "duet")).toMatchObject({ retry_count: 1, attempts: 2, status: "NOTIFIED" });

    row = await anchor();
    expect(await retrySweep(env, router, row.a + 59_000)).toEqual({ retried: 0, expired: 0 });
    expect(await retrySweep(env, router, row.a + 60_000)).toEqual({ retried: 1, expired: 0 });
    row = await anchor();
    expect(await retrySweep(env, router, row.a + 5 * 60_000)).toEqual({ retried: 1, expired: 0 });
    row = await anchor();
    expect(row.n).toBe(4);
    expect(await retrySweep(env, router, row.a + 30 * 60_000 - 1)).toEqual({ retried: 0, expired: 0 });
    expect(await retrySweep(env, router, row.a + 30 * 60_000)).toEqual({ retried: 0, expired: 1 });
    expect((await delivery(m.msg_id, "duet"))!.status).toBe("EXPIRED");
    expect(await retrySweep(env, router, Date.now() + 60 * 60_000)).toEqual({ retried: 0, expired: 0 });

    const metrics = await hit("/api/metrics", { headers: { authorization: `Bearer ${T.admin}` } });
    const j = (await metrics.json()) as { expired_alerts: { msg_id: string }[]; counts: Record<string, number> };
    expect(j.expired_alerts.map((a) => a.msg_id)).toEqual([m.msg_id]);
    expect(j.counts.wake_retry).toBe(3);
    expect(j.counts.wake_expired).toBe(1);
  });

  it("ignores channel FYI messages and acked deliveries; a DM FYI is wake-worthy", async () => {
    mockGithub();
    await post(T.dot, { room_id: "ch:all", body: "fyi" });
    const dm = (await post(T.dot, { members: ["muse"], body: "dm fyi" })).data.message;
    const q = (await post(T.dot, { members: ["duet"], body: "q", kind: "question", expect_reply: true })).data.message;
    await tool(T.duet, "mesh_ack", { msg_id: q.msg_id, status: "acked" });
    const router = WakeRouter.fromEnv(env);
    const muse = await env.DB.prepare("SELECT COALESCE(last_attempt_at,0) AS a FROM deliveries WHERE msg_id=? AND agent_id='muse'").bind(dm.msg_id).first<{ a: number }>();
    expect(await retrySweep(env, router, (muse?.a ?? 0) + 14_000)).toEqual({ retried: 0, expired: 0 });
    expect(await retrySweep(env, router, (muse?.a ?? 0) + 15_000)).toEqual({ retried: 1, expired: 0 });
  });

  it("scheduled() handler runs the sweep", async () => {
    const { createScheduledController, createExecutionContext, waitOnExecutionContext } = await import("cloudflare:test");
    const worker = (await import("../src/index")).default;
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "*/2 * * * *" }), env, ctx);
    await waitOnExecutionContext(ctx);
  });
});
