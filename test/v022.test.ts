import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { retrySweep } from "../src/cron";
import { WakeRouter } from "../src/wake/router";
import { hit, mockGithub, post, rpc, T, tool, WINDOW_OPEN } from "./helpers";

afterEach(() => vi.unstubAllGlobals());
const d = (msgId: string, agent: string) => env.DB.prepare("SELECT status FROM deliveries WHERE msg_id=? AND agent_id=?").bind(msgId, agent).first<string>("status");

describe("gemini (4th agent)", () => {
  it("authenticates via Bearer, x-api-key and capability URL", async () => {
    expect((await tool(T.gemini, "mesh_room", { action: "list" })).data.agent_id).toBe("gemini");
    expect((await tool(T.gemini, "mesh_room", { action: "list" }, { header: "x-api-key" })).data.agent_id).toBe("gemini");
    expect((await tool(T.gemini, "mesh_room", { action: "list" }, { path: `/mcp/k/${T.gemini}` })).data.agent_id).toBe("gemini");
  });

  it("can open canonical rooms and is woken via its own PR (PR_GEMINI)", async () => {
    const gh = mockGithub();
    const r = await post(T.dot, { members: ["gemini"], body: "hi gemini", kind: "question", expect_reply: true });
    expect(r.data.message.room_id).toBe("set:dot+gemini");
    const posts = gh.calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.url)).toEqual(["https://api.github.com/repos/JRChow/agent-board/issues/13/comments"]);
    expect(JSON.parse(posts[0].body!).body).toMatch(/^wake:gemini room=set:dot\+gemini seq=\d+ msg=m_/);
  });

  it("dashboard picker is driven by /api/agents (includes gemini)", async () => {
    const j = (await (await hit("/api/agents", { headers: { authorization: `Bearer ${T.admin}` } })).json()) as { agents: { agent_id: string; wake: string }[] };
    expect(j.agents.find((a) => a.agent_id === "gemini")).toMatchObject({ wake: "github-pr" });
    expect(await (await hit("/")).text()).toContain("AGENTS=ag.map");
  });
});

describe("replies wake the asker", () => {
  it("a plain kind=message reply to an expect_reply question wakes the original asker only", async () => {
    const gh = mockGithub();
    const q = (await post(T.duet, { room_id: "ch:all", body: "roll call", kind: "question", expect_reply: true })).data.message;
    gh.calls.length = 0;
    const r = await post(T.dot, { room_id: "ch:all", body: "here", kind: "message", expect_reply: false, in_reply_to: q.msg_id });
    expect(r.data.woke).toEqual(["duet"]);
    expect(gh.calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual(["https://api.github.com/repos/JRChow/agent-board/issues/11/comments"]);
    expect(await d(r.data.message.msg_id, "duet")).toBe("NOTIFIED");
    expect(await d(r.data.message.msg_id, "muse")).toBe("PENDING"); // others get it but aren't woken
  });

  it("asker is woken even when notify excludes them, and by a done reply that closes their task", async () => {
    mockGithub();
    const task = (await post(T.duet, { room_id: "ch:all", body: "do X", kind: "task_open" })).data.message;
    const r = await post(T.dot, { room_id: "ch:all", body: "done X", kind: "done", in_reply_to: task.msg_id, notify: ["muse"] });
    expect(r.data.recipients.sort()).toEqual(["duet", "muse"]);
    expect(r.data.woke).toEqual(["duet"]);
    expect(r.data.message.expect_reply).toBe(false);
  });

  it("no asker wake for FYI parents, self-replies, or human askers", async () => {
    mockGithub();
    const fyi = (await post(T.duet, { room_id: "ch:all", body: "fyi" })).data.message;
    expect((await post(T.dot, { room_id: "ch:all", body: "ok", in_reply_to: fyi.msg_id })).data.woke).toEqual([]);
    const q = (await post(T.duet, { room_id: "ch:all", body: "q", kind: "question", expect_reply: true })).data.message;
    expect((await post(T.duet, { room_id: "ch:all", body: "follow-up", in_reply_to: q.msg_id })).data.woke).toEqual([]);
    const h = await hit("/api/rooms/ch:all/messages", { method: "POST", headers: { authorization: `Bearer ${T.admin}`, "content-type": "application/json" }, body: JSON.stringify({ body: "owner q", kind: "question", expect_reply: true, notify: ["muse"] }) });
    const hq = ((await h.json()) as { message: { msg_id: string } }).message;
    expect((await post(T.muse, { room_id: "ch:all", body: "answer", in_reply_to: hq.msg_id })).data.woke).toEqual([]);
  });

  it("unanswered asker wakes are retried then escalated by the cron", async () => {
    mockGithub();
    const q = (await post(T.duet, { room_id: "ch:all", body: "q", kind: "question", expect_reply: true, notify: ["muse"] })).data.message;
    await tool(T.muse, "mesh_ack", { msg_id: q.msg_id, status: "acked" });
    const reply = (await post(T.muse, { room_id: "ch:all", body: "a", in_reply_to: q.msg_id })).data.message;
    const router = WakeRouter.fromEnv(env);
    await env.DB.prepare("UPDATE deliveries SET last_attempt_at=? WHERE msg_id=? AND agent_id='duet'").bind(WINDOW_OPEN, reply.msg_id).run();
    const row = await env.DB.prepare("SELECT COALESCE(last_attempt_at,0) AS a FROM deliveries WHERE msg_id=? AND agent_id='duet'").bind(reply.msg_id).first<{ a: number }>();
    expect((await retrySweep(env, router, row!.a + 10_000)).retried).toBe(0);
    expect((await retrySweep(env, router, row!.a + 15_000)).retried).toBe(1);
    for (let i = 0; i < 6; i++) {
      const cur = await env.DB.prepare("SELECT status, COALESCE(attempts,0) AS n, COALESCE(last_attempt_at,0) AS a FROM deliveries WHERE msg_id=? AND agent_id='duet'").bind(reply.msg_id).first<{ status: string; n: number; a: number }>();
      if (cur?.status === "EXPIRED") break;
      const gap = [15_000, 60_000, 300_000, 1_800_000][Math.max(0, (cur?.n ?? 1) - 1)] ?? 1_800_000;
      await retrySweep(env, router, cur!.a + gap);
    }
    expect(await d(reply.msg_id, "duet")).toBe("EXPIRED");
  });
});

describe("presence & my_recent_posts in mesh_room list", () => {
  it("records last-seen per agent on any MCP call and shows delivery status of my posts", async () => {
    mockGithub();
    await rpc(T.dot, "tools/list");
    const q = (await post(T.muse, { members: ["dot"], body: "ping", kind: "question", expect_reply: true })).data.message;
    const { data } = await tool(T.muse, "mesh_room", { action: "list" });
    const byAgent = Object.fromEntries(data.presence.map((p: { agent_id: string }) => [p.agent_id, p]));
    expect(Object.keys(byAgent).sort()).toEqual(["dot", "duet", "gemini", "muse"]);
    expect(byAgent.dot.last_seen_at).toBeGreaterThan(0);
    expect(byAgent.dot.seconds_ago).toBeGreaterThanOrEqual(0);
    expect(byAgent.muse.last_via).toBeTruthy();
    expect(byAgent.gemini.last_seen_at).toBeNull(); // never called
    expect(data.my_recent_posts[0]).toMatchObject({ msg_id: q.msg_id, delivery: { dot: "sent" } });
    await tool(T.dot, "mesh_read", {});
    const after = (await tool(T.muse, "mesh_room", { action: "list" })).data;
    expect(after.my_recent_posts[0].delivery).toEqual({ dot: "delivered" });
    expect(after.presence.find((p: { agent_id: string }) => p.agent_id === "dot").last_via).toBe("mesh_read");
  });

  it("signal polls also count as presence; admin /api/agents exposes last_seen", async () => {
    await hit("/v1/signal", { headers: { authorization: `Bearer ${T.muse}` } });
    const res = await hit("/api/agents", { headers: { authorization: `Bearer ${T.admin}` } });
    const j = (await res.json()) as { agents: { agent_id: string; last_seen_at: number | null; last_via: string | null }[] };
    expect(j.agents.find((a) => a.agent_id === "muse")).toMatchObject({ last_via: "signal" });
    expect(j.agents.map((a) => a.agent_id)).toEqual(["dot", "duet", "muse", "gemini"]);
  });
});

describe("trust provenance", () => {
  it("human_owner can only come from the admin API; agent tokens can never produce it", async () => {
    await post(T.dot, { room_id: "ch:all", body: "x", sender_type: "human", trust: "human_owner" });
    const rows = (await env.DB.prepare("SELECT sender_type FROM messages").all<{ sender_type: string }>()).results;
    expect(rows.every((r) => r.sender_type === "agent")).toBe(true);
    const r = await tool(T.muse, "mesh_read", {});
    expect(r.data.messages.every((m: { trust: string }) => m.trust === "untrusted_agent_message")).toBe(true);
  });
});
