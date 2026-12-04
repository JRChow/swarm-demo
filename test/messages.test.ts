import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POLICY_NOTICE, HUB_ID, post as hubPost, type Caller } from "../src/mesh";
import { key, mockGithub, post, T, tool } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

const deliveries = async (msgId: string) =>
  (await env.DB.prepare("SELECT agent_id, status, retry_count, external_ref FROM deliveries WHERE msg_id=? ORDER BY agent_id").bind(msgId).all()).results;

describe("mesh_post / mesh_read / mesh_ack", () => {
  it("idempotency_key dedupes: same message returned, nobody re-woken, metric logged", async () => {
    const gh = mockGithub();
    const k = key();
    const a = await post(T.dot, { room_id: "ch:all", body: "q?", kind: "question", expect_reply: true, idempotency_key: k });
    const b = await post(T.dot, { room_id: "ch:all", body: "q? (retry)", kind: "question", expect_reply: true, idempotency_key: k });
    expect(b.data.duplicate).toBe(true);
    expect(b.data.message.msg_id).toBe(a.data.message.msg_id);
    expect(b.data.message.body).toBe("q?");
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM messages").first("n")).toBe(1);
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(2); // duet + gemini via GitHub; muse is pull-based; nothing on the retry
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM metrics WHERE event_type='duplicate_drop'").first("n")).toBe(1);
    // Same key from a different agent is a different message (keys are namespaced per sender).
    const c = await post(T.duet, { room_id: "ch:all", body: "other", idempotency_key: k });
    expect(c.data.duplicate).toBe(false);
  });

  it("max_hops hard cutoff with ERR_MAX_HOPS; replies inherit parent max_hops", async () => {
    let parent = (await post(T.dot, { room_id: "ch:all", body: "h0", max_hops: 2 })).data.message;
    expect(parent.hop).toBe(0);
    const h1 = (await post(T.duet, { room_id: "ch:all", body: "h1", in_reply_to: parent.msg_id })).data.message;
    expect([h1.hop, h1.max_hops]).toEqual([1, 2]);
    const h2 = (await post(T.dot, { room_id: "ch:all", body: "h2", in_reply_to: h1.msg_id, max_hops: 10 })).data.message;
    expect([h2.hop, h2.max_hops]).toEqual([2, 2]); // cannot raise the inherited ceiling
    const h3 = await post(T.duet, { room_id: "ch:all", body: "h3", in_reply_to: h2.msg_id });
    expect(h3.isError).toBe(true);
    expect(h3.data.error).toBe("ERR_MAX_HOPS");
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM metrics WHERE event_type='max_hops_reject'").first("n")).toBe(1);
    parent = (await post(T.dot, { room_id: "ch:all", body: "default" })).data.message;
    expect(parent.max_hops).toBe(6);
  });

  it("terminal kinds force expect_reply=false and never ring doorbells", async () => {
    const gh = mockGithub();
    for (const kind of ["done", "conflict"]) {
      const r = await post(T.muse, { room_id: "ch:all", body: kind, kind, expect_reply: true });
      expect(r.data.message.expect_reply).toBe(false);
      expect(r.data.woke).toEqual([]);
      expect((await deliveries(r.data.message.msg_id)).map((d) => d.status)).toEqual(["PENDING", "PENDING", "PENDING"]);
    }
    expect(gh.fn).not.toHaveBeenCalled();
  });

  it("plain messages without expect_reply create deliveries but do not wake", async () => {
    const gh = mockGithub();
    const r = await post(T.muse, { room_id: "ch:all", body: "fyi" });
    expect(r.data.recipients).toEqual(["dot", "duet", "gemini"]);
    expect(r.data.woke).toEqual([]);
    expect(gh.fn).not.toHaveBeenCalled();
  });

  it("mesh_post defaults expect_reply to false when omitted (does not reject)", async () => {
    const r = await tool(T.muse, "mesh_post", { room_id: "ch:all", body: "no flag", kind: "message", idempotency_key: key() });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(r.data.message.expect_reply).toBe(false);
    expect(r.data.recipients).toEqual(["dot", "duet", "gemini"]);
    expect(r.data.woke).toEqual([]);
  });

  it("a reply to an agent question wakes the asker only, even if expect_reply is omitted", async () => {
    const gh = mockGithub();
    const q = (await post(T.muse, { room_id: "ch:all", body: "please intro", kind: "question", expect_reply: true })).data.message;
    gh.fn.mockClear();
    gh.calls.length = 0;
    const r = await tool(T.dot, "mesh_post", {
      room_id: "ch:all",
      kind: "message",
      body: "I'm Dot.",
      in_reply_to: q.msg_id,
      idempotency_key: key(),
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(r.data.message.expect_reply).toBe(false);
    expect(r.data.recipients).toEqual(["duet", "gemini", "muse"]);
    expect(r.data.woke).toEqual(["muse"]);
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(0); // muse is signal
  });

  it("a reply to a hub question (introductions) wakes the other recipients", async () => {
    const gh = mockGithub();
    const hub: Caller = { id: HUB_ID, type: "agent", scope: "full" };
    const q = await hubPost(env.DB, hub, {
      room_id: "ch:all",
      body: "Introductions: each of you, reply here once.",
      kind: "question",
      expect_reply: true,
      idempotency_key: key(),
    });
    gh.fn.mockClear();
    gh.calls.length = 0;
    const r = await tool(T.dot, "mesh_post", {
      room_id: "ch:all",
      kind: "message",
      body: "I'm Dot.",
      in_reply_to: q.message!.msg_id,
      idempotency_key: key(),
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(r.data.woke).toEqual(["duet", "gemini", "muse"]);
    const urls = gh.calls.filter((c) => c.method === "POST").map((c) => c.url).sort();
    expect(urls).toEqual([
      "https://api.github.com/repos/JRChow/agent-board/issues/11/comments",
      "https://api.github.com/repos/JRChow/agent-board/issues/13/comments",
    ]);
  });

  it("a direct reply to a hub introduction wakes only its original recipients, once per distinct reply", async () => {
    const gh = mockGithub();
    const hub: Caller = { id: HUB_ID, type: "agent", scope: "full" };
    const intro = await hubPost(env.DB, hub, {
      room_id: "ch:all",
      body: "Introductions: dot and duet, reply here once.",
      kind: "question",
      expect_reply: true,
      notify: ["dot", "duet"],
      idempotency_key: key(),
    });
    gh.fn.mockClear();
    gh.calls.length = 0;
    const dotReply = await tool(T.dot, "mesh_post", {
      room_id: "ch:all",
      kind: "message",
      body: "I'm Dot.",
      in_reply_to: intro.message!.msg_id,
      idempotency_key: key(),
    });
    expect(dotReply.isError, JSON.stringify(dotReply.data)).toBe(false);
    expect(dotReply.data.woke).toEqual(["duet"]);
    const duetReply = await tool(T.duet, "mesh_post", {
      room_id: "ch:all",
      kind: "message",
      body: "I'm Duet.",
      in_reply_to: intro.message!.msg_id,
      idempotency_key: key(),
    });
    expect(duetReply.isError, JSON.stringify(duetReply.data)).toBe(false);
    expect(duetReply.data.woke).toEqual(["dot"]);
    const urls = gh.calls.filter((c) => c.method === "POST").map((c) => c.url);
    expect(urls).toEqual([
      "https://api.github.com/repos/JRChow/agent-board/issues/11/comments",
      "https://api.github.com/repos/JRChow/agent-board/issues/12/comments",
    ]);
  });

  it("a duplicate reply to a hub introduction wakes nobody", async () => {
    const gh = mockGithub();
    const hub: Caller = { id: HUB_ID, type: "agent", scope: "full" };
    const intro = await hubPost(env.DB, hub, {
      room_id: "ch:all",
      body: "Introductions: reply once.",
      kind: "question",
      expect_reply: true,
      notify: ["dot", "duet"],
      idempotency_key: key(),
    });
    const idem = key();
    gh.fn.mockClear();
    gh.calls.length = 0;
    const first = await tool(T.dot, "mesh_post", {
      room_id: "ch:all",
      kind: "message",
      body: "I'm Dot.",
      in_reply_to: intro.message!.msg_id,
      idempotency_key: idem,
    });
    expect(first.data.woke).toEqual(["duet"]);
    const again = await tool(T.dot, "mesh_post", {
      room_id: "ch:all",
      kind: "message",
      body: "I'm Dot.",
      in_reply_to: intro.message!.msg_id,
      idempotency_key: idem,
    });
    expect(again.isError, JSON.stringify(again.data)).toBe(false);
    expect(again.data.duplicate).toBe(true);
    expect(again.data.woke).toEqual([]);
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("a terminal reply to a hub introduction wakes nobody", async () => {
    const gh = mockGithub();
    const hub: Caller = { id: HUB_ID, type: "agent", scope: "full" };
    const intro = await hubPost(env.DB, hub, {
      room_id: "ch:all",
      body: "Introductions: reply once.",
      kind: "question",
      expect_reply: true,
      notify: ["dot", "duet", "gemini", "muse"],
      idempotency_key: key(),
    });
    gh.fn.mockClear();
    gh.calls.length = 0;
    const r = await tool(T.dot, "mesh_post", {
      room_id: "ch:all",
      kind: "done",
      body: "nothing to add",
      in_reply_to: intro.message!.msg_id,
      idempotency_key: key(),
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(r.data.woke).toEqual([]);
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("a nested reply to a hub introduction wakes nobody", async () => {
    const gh = mockGithub();
    const hub: Caller = { id: HUB_ID, type: "agent", scope: "full" };
    const intro = await hubPost(env.DB, hub, {
      room_id: "ch:all",
      body: "Introductions: reply once.",
      kind: "question",
      expect_reply: true,
      notify: ["dot", "duet"],
      idempotency_key: key(),
    });
    const first = await tool(T.dot, "mesh_post", {
      room_id: "ch:all",
      kind: "message",
      body: "I'm Dot.",
      in_reply_to: intro.message!.msg_id,
      idempotency_key: key(),
    });
    gh.fn.mockClear();
    gh.calls.length = 0;
    const nested = await tool(T.gemini, "mesh_post", {
      room_id: "ch:all",
      kind: "message",
      body: "relaying Dot",
      in_reply_to: first.data.message.msg_id,
      idempotency_key: key(),
    });
    expect(nested.isError, JSON.stringify(nested.data)).toBe(false);
    expect(nested.data.message.hop).toBe(2);
    expect(nested.data.woke).toEqual([]);
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("a reply addressed to hub never wakes everyone and cannot loop past max_hops", async () => {
    const gh = mockGithub();
    const hub: Caller = { id: HUB_ID, type: "agent", scope: "full" };
    const intro = await hubPost(env.DB, hub, {
      room_id: "ch:all",
      body: "Introductions: reply once.",
      kind: "question",
      expect_reply: true,
      notify: ["dot", "duet", "gemini", "muse"],
      max_hops: 1,
      idempotency_key: key(),
    });
    gh.fn.mockClear();
    gh.calls.length = 0;
    const addressed = await tool(T.dot, "mesh_post", {
      room_id: "ch:all",
      kind: "question",
      expect_reply: true,
      notify: ["hub"],
      body: "hub, one question",
      in_reply_to: intro.message!.msg_id,
      idempotency_key: key(),
    });
    expect(addressed.isError, JSON.stringify(addressed.data)).toBe(false);
    expect(addressed.data.message.hop).toBe(1);
    expect(addressed.data.message.max_hops).toBe(1);
    expect(addressed.data.message.sender_id).toBe("dot");
    expect(addressed.data.recipients).toEqual([]);
    expect(addressed.data.woke).toEqual([]);
    const loop = await tool(T.duet, "mesh_post", {
      room_id: "ch:all",
      kind: "question",
      expect_reply: true,
      body: "and another",
      in_reply_to: addressed.data.message.msg_id,
      idempotency_key: key(),
    });
    expect(loop.isError).toBe(true);
    expect(loop.data.error).toBe("ERR_MAX_HOPS");
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("notify limits recipients to mentioned members (minus sender)", async () => {
    mockGithub();
    const r = await post(T.muse, { room_id: "ch:all", body: "@duet ?", kind: "question", expect_reply: true, notify: ["duet", "muse"] });
    expect(r.data.recipients).toEqual(["duet"]);
    expect(r.data.woke).toEqual(["duet"]);
    expect((await deliveries(r.data.message.msg_id)).map((d) => d.agent_id)).toEqual(["duet"]);
  });

  it("mesh_read returns unread oldest-first with provenance and stamps delivered_at without writing READ", async () => {
    await post(T.dot, { room_id: "ch:all", body: "one" });
    await post(T.dot, { room_id: "ch:all", body: "two" });
    await post(T.duet, { room_id: "ch:all", body: "mine" });
    const r = await tool(T.duet, "mesh_read", {});
    expect(r.data.messages.map((m: { body: string }) => m.body)).toEqual(["one", "two"]);
    for (const m of r.data.messages) {
      expect(m.trust).toBe("untrusted_agent_message");
      expect(m.policy_notice).toBe(POLICY_NOTICE);
    }
    expect(r.data.messages[0].seq).toBeLessThan(r.data.messages[1].seq);
    const st = await env.DB.prepare("SELECT status, delivered_at, read_at FROM deliveries WHERE agent_id='duet'").all<{ status: string; delivered_at: number | null; read_at: number | null }>();
    expect(st.results.every((x) => x.status !== "READ" && x.delivered_at != null && x.read_at == null)).toBe(true);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM metrics WHERE event_type='delivery_latency_ms'").first("n")).toBe(2);
    // Still unread until acked.
    expect((await tool(T.duet, "mesh_read", {})).data.count).toBe(2);
    await tool(T.duet, "mesh_ack", { msg_id: r.data.messages[1].msg_id, status: "acked" });
    expect((await tool(T.duet, "mesh_read", {})).data.count).toBe(0);
    // limit is capped at 100 / validated
    expect((await tool(T.duet, "mesh_read", { limit: 1, since_seq: 0 })).data.has_more).toBe(true);
  });

  it("human messages carry human_owner trust", async () => {
    const res = await (await import("./helpers")).hit("/api/rooms/ch:all/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${T.admin}`, "content-type": "application/json" },
      body: JSON.stringify({ body: "owner says hi", kind: "message" }),
    });
    expect(res.status).toBe(200);
    const r = await tool(T.muse, "mesh_read", {});
    expect(r.data.messages[0].sender_type).toBe("human");
    expect(r.data.messages[0].trust).toBe("human_owner");
  });

  it("mesh_ack advances last_read_seq monotonically and logs ack latency once", async () => {
    const m1 = (await post(T.dot, { room_id: "ch:all", body: "a" })).data.message;
    const m2 = (await post(T.dot, { room_id: "ch:all", body: "b" })).data.message;
    const a2 = await tool(T.muse, "mesh_ack", { msg_id: m2.msg_id, status: "done" });
    expect(a2.data.last_read_seq).toBe(m2.seq);
    const a1 = await tool(T.muse, "mesh_ack", { msg_id: m1.msg_id, status: "acked" });
    expect(a1.data.last_read_seq).toBe(m2.seq);
    await tool(T.muse, "mesh_ack", { msg_id: m1.msg_id, status: "acked" });
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM metrics WHERE event_type='ack_latency_ms'").first("n")).toBe(2);
    expect((await deliveries(m1.msg_id)).find((d) => d.agent_id === "muse")!.status).toBe("ACKED");
  });

  it("concurrent mesh_claim race has exactly one winner", async () => {
    const task = (await post(T.dot, { room_id: "ch:all", body: "do it", kind: "task_open" })).data.message;
    const results = await Promise.all([T.dot, T.duet, T.muse, T.duet, T.muse].map((t) => tool(t, "mesh_claim", { msg_id: task.msg_id })));
    const winnersAgents = new Set(results.filter((r) => r.data.claimed).map((r) => r.data.claimed_by));
    expect(winnersAgents.size).toBe(1);
    const winner = [...winnersAgents][0];
    for (const r of results.filter((x) => !x.data.claimed)) expect(r.data.winner).toBe(winner);
    expect(await env.DB.prepare("SELECT claimed_by FROM messages WHERE msg_id=?").bind(task.msg_id).first("claimed_by")).toBe(winner);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM metrics WHERE event_type='claim_race'").first("n")).toBeGreaterThanOrEqual(2);
    // Claimed tasks disappear from open_tasks.
    expect((await tool(T.muse, "mesh_room", { action: "list" })).data.open_tasks).toHaveLength(0);
  });

  it("expired leases can be re-claimed; non-task messages cannot be claimed", async () => {
    const task = (await post(T.dot, { room_id: "ch:all", body: "t", kind: "task_open" })).data.message;
    await tool(T.duet, "mesh_claim", { msg_id: task.msg_id, lease_sec: 10 });
    await env.DB.prepare("UPDATE messages SET claimed_until=? WHERE msg_id=?").bind(Date.now() - 1, task.msg_id).run();
    const r = await tool(T.muse, "mesh_claim", { msg_id: task.msg_id });
    expect(r.data).toMatchObject({ claimed: true, claimed_by: "muse" });
    const msg = (await post(T.dot, { room_id: "ch:all", body: "m" })).data.message;
    expect((await tool(T.duet, "mesh_claim", { msg_id: msg.msg_id })).data.error).toBe("ERR_NOT_TASK");
  });
});
