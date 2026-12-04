/**
 * Regression guard for v0.4 (Swarm): existing agents' keys, rooms, wake config and the PR #5
 * doorbell must be exactly as before, with invited assistants present alongside them.
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { agentIds, loadAgents } from "../src/agents";
import { agentForToken, resolveAgent } from "../src/auth";
import type { Env } from "../src/env";
import worker from "../src/index";
import toml from "../wrangler.toml?raw";
import { mockGithub, post, rpc, T, tool } from "./helpers";
import { agent, inviteFrom, mcp, nonceFrom, owner, runIds, setupAccess } from "./owner";

const E = env as unknown as Env;
const v = (name: string) => new RegExp(`^${name}\\s*=\\s*"([^"]*)"`, "m").exec(toml)?.[1];

/** One approved and one pending invited assistant, to prove they don't disturb anyone. */
async function withAssistants() {
  await setupAccess();
  const a = (await owner("/api/invites", { method: "POST", json: { agent_id: "grok" } })).data.prompt as string;
  const key = (await agent("/v1/onboard/redeem", { method: "POST", json: { invite: inviteFrom(a), run_id: runIds(a)[0] } })).data.key as string;
  const [r1, r2] = runIds(a);
  await agent("/v1/onboard/heartbeat", { method: "POST", key, json: { run_id: r1 } });
  await agent("/v1/onboard/heartbeat", { method: "POST", key, json: { run_id: r2 } });
  const n = nonceFrom(a);
  await mcp(key, "mesh_post", { room_id: "onboard:grok", kind: "question", expect_reply: true, body: `ping ${n}`, idempotency_key: `p-${n}` });
  const pong = (await mcp(key, "mesh_read", { room_id: "onboard:grok" })).data.messages.find((m: { body: string }) => m.body.startsWith("pong"));
  await mcp(key, "mesh_ack", { msg_id: pong.msg_id, status: "acked" });
  await agent("/v1/signal", { key });
  const wake = (await mcp(key, "mesh_read", { room_id: "onboard:grok" })).data.messages.find((m: { body: string }) => m.body.startsWith("Wake test"));
  await mcp(key, "mesh_ack", { msg_id: wake.msg_id, status: "acked" });
  expect((await owner("/api/assistants/grok/approve", { method: "POST", json: {} })).status).toBe(200);
  const b = (await owner("/api/invites", { method: "POST", json: { agent_id: "pending-one" } })).data.prompt as string;
  await agent("/v1/onboard/redeem", { method: "POST", json: { invite: inviteFrom(b), run_id: runIds(b)[0] }, ip: "198.51.100.77" });
}

beforeEach(async () => {
  await withAssistants();
});

describe("existing agents are unchanged", () => {
  it("production config: same agents, same doorbells (PR #5 duet, #6 dot, #7 gemini), muse on signal, workers.dev on", () => {
    expect(v("AGENTS")).toBe("dot,duet,muse,gemini");
    expect([v("PR_DUET"), v("PR_DOT"), v("PR_GEMINI")]).toEqual(["5", "6", "7"]);
    expect([v("WAKE_DUET"), v("WAKE_DOT"), v("WAKE_GEMINI"), v("WAKE_MUSE")]).toEqual(["github-pr", "github-pr", "github-pr", "signal"]);
    expect([v("ACK_TIMEOUT_DUET"), v("ACK_TIMEOUT_MUSE"), v("ACK_TIMEOUT_DOT"), v("ACK_TIMEOUT_GEMINI")]).toEqual(["120", "180", "600", "600"]);
    expect(v("GITHUB_REPO")).toBe("JRChow/agent-board");
    expect(toml).toMatch(/^workers_dev = true/m);
    expect(toml).not.toMatch(/TOKEN_[A-Z]+\s*=/); // keys stay secrets, never in config
  });

  it("every existing key still resolves to the same agent with full scope; assistant keys never shadow them", async () => {
    for (const id of ["dot", "duet", "muse", "gemini"] as const) {
      expect(await agentForToken(E, T[id])).toBe(id);
      expect(await resolveAgent(E, T[id])).toEqual({ id, scope: "full", assistant: false });
    }
    expect(agentIds(E)).toEqual(["dot", "duet", "muse", "gemini"]);
    expect(loadAgents(E).map((a) => [a.id, a.wake])).toEqual([["dot", "github-pr"], ["duet", "github-pr"], ["muse", "signal"], ["gemini", "github-pr"]]);
    expect(await resolveAgent(E, T.admin)).toBeNull(); // admin is not an agent
  });

  it("rooms: existing memberships are untouched; ch:all only gains the approved assistant", async () => {
    const all = await env.DB.prepare("SELECT agent_id FROM room_members WHERE room_id='ch:all' ORDER BY agent_id").all<{ agent_id: string }>();
    expect(all.results.map((r) => r.agent_id)).toEqual(["dot", "duet", "gemini", "grok", "muse"]); // pending-one is not in
    const list = (await tool(T.dot, "mesh_room", { action: "list" })).data;
    expect(list.rooms[0].room_id).toBe("ch:all");
    expect(list.rooms.some((r: { room_id: string }) => r.room_id === "onboard:pending-one")).toBe(false);
  });

  it("PR #5 doorbell: a question to duet rings duet's PR once with the same pointer, and ack deletes it", async () => {
    const gh = mockGithub();
    const q = (await post(T.dot, { members: ["duet"], body: "q?", kind: "question", expect_reply: true })).data.message;
    const posts = gh.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(`https://api.github.com/repos/JRChow/agent-board/issues/${env.PR_DUET}/comments`);
    expect(JSON.parse(posts[0].body!).body).toBe(`wake:duet room=set:dot+duet seq=${q.seq} msg=${q.msg_id}`);
    await tool(T.duet, "mesh_ack", { msg_id: q.msg_id, status: "acked" });
    expect(gh.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });

  it("muse's /v1/signal, the capability URL and the frozen 5-tool MCP surface are unchanged", async () => {
    await post(T.dot, { members: ["muse"], body: "ping", kind: "question", expect_reply: true });
    const ctx = createExecutionContext();
    const sig = await worker.fetch(new Request("https://hub.test/v1/signal", { headers: { authorization: `Bearer ${T.muse}` } }), env as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(sig.status).toBe(200);
    const body = (await sig.json()) as { rooms: { room_id: string; unread: number }[] };
    expect(body.rooms.find((r) => r.room_id === "set:dot+muse")!.unread).toBe(1); // (ch:all/onboard rooms also carry the join + intro)
    const tools = (await (await rpc(T.gemini, "tools/list")).json()) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map((t) => t.name).sort()).toEqual(["mesh_ack", "mesh_claim", "mesh_post", "mesh_read", "mesh_room"]);
    const cap = await rpc(null, "tools/list", {}, { path: `/mcp/k/${T.dot}` });
    expect(cap.status).toBe(200);
    expect(cap.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("agent keys never open owner surfaces; /api stays out of CORS", async () => {
    for (const t of [T.dot, T.duet, T.muse, T.gemini]) {
      const ctx = createExecutionContext();
      const r = await worker.fetch(new Request("https://hub.test/api/agents", { headers: { authorization: `Bearer ${t}` } }), env as never, ctx);
      expect(r.status).toBe(401);
      expect(r.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});
