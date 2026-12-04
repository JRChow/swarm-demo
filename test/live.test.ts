import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { post, T, tool } from "./helpers";
import { at, AGENT_HOST, ownerJwt, setupAccess, SWARM } from "./owner";

const open: WebSocket[] = [];
beforeEach(async () => {
  await setupAccess();
});
afterEach(() => {
  for (const ws of open.splice(0)) {
    try {
      ws.close(1000, "test done");
    } catch {
      /* closed */
    }
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 3000) {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error("timed out waiting for live frames");
    await sleep(10);
  }
}
type Frame = { type: string; seq?: number; kind?: string; data?: Record<string, unknown> };

async function openLive(lastSeq: number) {
  const res = await at(SWARM, "/live", { headers: { upgrade: "websocket", "cf-access-jwt-assertion": await ownerJwt() } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  open.push(ws);
  const frames: Frame[] = [];
  ws.addEventListener("message", (e) => {
    frames.push(JSON.parse(e.data as string));
  });
  ws.send(JSON.stringify({ type: "hello", last_seq: lastSeq }));
  await until(() => frames.some((f) => f.type === "ready"));
  return { ws, frames, events: () => frames.filter((f) => f.type === "event") };
}
const maxSeq = async () => (await env.DB.prepare("SELECT COALESCE(MAX(seq),0) s FROM events").first<number>("s"))!;

describe("B2 /live: Access JWT verified before the WebSocket upgrade", () => {
  it("refuses missing / wrong-account JWTs and non-owner hosts; upgrades for the owner", async () => {
    const up = { upgrade: "websocket" };
    expect((await at(SWARM, "/live", { headers: up })).status).toBe(401);
    expect((await at(SWARM, "/live", { headers: { ...up, "cf-access-jwt-assertion": await ownerJwt({ email: "x@gmail.com" }) } })).status).toBe(401);
    expect((await at(SWARM, "/live", { headers: { ...up, authorization: `Bearer ${T.admin}` } })).status).toBe(401); // no break-glass for live
    expect((await at(SWARM, "/live", { headers: { "cf-access-jwt-assertion": await ownerJwt() } })).status).toBe(426);
    expect((await at(AGENT_HOST, "/live", { headers: { ...up, "cf-access-jwt-assertion": await ownerJwt() } })).status).toBe(404);
    const { frames } = await openLive(0);
    expect(frames.at(-1)).toMatchObject({ type: "ready" });
  });
});

describe("B2 durable outbox: every write path commits its event with the state change", () => {
  it("post, read, ack, signal, claim and close each leave outbox rows", async () => {
    const q = (await post(T.dot, { members: ["duet"], body: "q?", kind: "question", expect_reply: true })).data.message;
    await post(T.dot, { room_id: "ch:all", body: "for muse", kind: "question", expect_reply: true, notify: ["muse"] });
    await tool(T.duet, "mesh_read", {});
    await tool(T.duet, "mesh_ack", { msg_id: q.msg_id, status: "acked" });
    const sig = await worker.fetch(new Request("https://hub.test/v1/signal", { headers: { authorization: `Bearer ${T.muse}` } }), env as never, createExecutionContext());
    expect(sig.status).toBe(200);
    const task = (await post(T.muse, { room_id: "ch:all", body: "do it", kind: "task_open" })).data.message;
    await tool(T.duet, "mesh_claim", { msg_id: task.msg_id });
    await post(T.duet, { room_id: "ch:all", body: "done", kind: "done", in_reply_to: task.msg_id });
    const ev = (await env.DB.prepare("SELECT type, msg_id, agent_id, data_json FROM events ORDER BY seq").all<{ type: string; msg_id: string; agent_id: string }>()).results;
    const has = (type: string, pred: (e: { msg_id: string; agent_id: string }) => boolean = () => true) => ev.some((e) => e.type === type && pred(e));
    expect(has("message", (e) => e.msg_id === q.msg_id)).toBe(true);
    expect(ev.filter((e) => e.type === "delivery" && e.msg_id === q.msg_id && e.agent_id === "duet").length).toBeGreaterThanOrEqual(3); // rang, read, acked
    expect(has("delivery", (e) => e.agent_id === "muse")).toBe(true); // signal flip
    expect(ev.filter((e) => e.type === "task" && e.msg_id === task.msg_id)).toHaveLength(2); // claim + close
    expect(has("room")).toBe(true); // set:dot+duet opened
  });

  it("a failed statement writes no event (same transaction)", async () => {
    // v0.5: every authenticated call also commits an "agent" status event (contact); only state-change events matter here.
    const stateSeq = async () => (await env.DB.prepare("SELECT COALESCE(MAX(seq),0) s FROM events WHERE type != 'agent'").first<number>("s"))!;
    const before = await stateSeq();
    const r = await tool(T.dot, "mesh_post", { room_id: "nope", body: "x", kind: "message", expect_reply: false, idempotency_key: "k" });
    expect(r.isError).toBe(true);
    expect(await stateSeq()).toBe(before);
  });
});

describe("B2 Live replay: last seen seq, no gaps, no duplicates", () => {
  it("replays exactly the events after the client's seq, in order, then streams new ones once", async () => {
    for (let i = 0; i < 3; i++) await post(T.dot, { room_id: "ch:all", body: `m${i}` });
    const max = await maxSeq();
    expect(max).toBeGreaterThanOrEqual(3);
    const from = max - 2;
    const c = await openLive(from);
    const seqs = c.events().map((f) => f.seq);
    expect(seqs).toEqual([from + 1, from + 2]);
    const m = c.events().find((f) => f.kind === "message")!;
    expect(m.data).toMatchObject({ room_id: "ch:all", sender_id: "dot" }); // hydrated from D1
    expect(Array.isArray(m.data!.deliveries)).toBe(true);

    await post(T.duet, { room_id: "ch:all", body: "live one" }); // commits, then pokes Live
    await until(() => c.events().some((f) => f.data?.body === "live one"));
    await sleep(50);
    const all = c.events().map((f) => f.seq!);
    expect(new Set(all).size).toBe(all.length); // no duplicates
    expect(all).toEqual([...all].sort((a, b) => a - b)); // ordered
    expect(all.at(-1)).toBe(await maxSeq());
    for (let i = 1; i < all.length; i++) expect(all[i]).toBe(all[i - 1] + 1); // no gaps
  });

  it("a reconnect with the last seq it saw gets only what it missed", async () => {
    await post(T.dot, { room_id: "ch:all", body: "a" });
    const c1 = await openLive(await maxSeq());
    expect(c1.events()).toHaveLength(0);
    c1.ws.close(1000, "bye");
    await post(T.dot, { room_id: "ch:all", body: "while away" });
    const missedFrom = (await maxSeq()) - 1; // a client that had seen everything up to the message before
    const c2 = await openLive(missedFrom);
    expect(c2.events().map((f) => f.seq)).toEqual([missedFrom + 1]);
    expect(c2.events()[0].data).toMatchObject({ body: "while away" });
  });

  it("a failed publish still catches up: events committed without a poke reach live clients on the next pump", async () => {
    const c = await openLive(await maxSeq());
    const noLive = { ...env, LIVE: undefined } as unknown as Env; // publishing is impossible
    for (const body of ["lost-1", "lost-2"]) {
      const ctx = createExecutionContext();
      await worker.fetch(
        new Request("https://hub.test/mcp", {
          method: "POST",
          headers: { authorization: `Bearer ${T.dot}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mesh_post", arguments: { room_id: "ch:all", body, kind: "message", expect_reply: false, idempotency_key: body } } }),
        }),
        noLive as never,
        ctx,
      );
      await waitOnExecutionContext(ctx);
    }
    await sleep(50);
    expect(c.events().some((f) => f.data?.body === "lost-1")).toBe(false);
    // Next tick (cron catch-up) pumps from D1.
    const ctx = createExecutionContext();
    await worker.scheduled!({ cron: "*/2 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env as never, ctx);
    await waitOnExecutionContext(ctx);
    await until(() => c.events().some((f) => f.data?.body === "lost-2"));
    const bodies = c.events().filter((f) => f.kind === "message").map((f) => f.data!.body);
    expect(bodies).toEqual(["lost-1", "lost-2"]);
  });

  it("unknown or too-old positions get a reset (reload snapshot) instead of a partial replay", async () => {
    await post(T.dot, { room_id: "ch:all", body: "x" });
    const c = await openLive(-1);
    expect(c.frames[0]).toMatchObject({ type: "reset", seq: await maxSeq() });
  });
});
