import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proofStatus, type AssistantRow } from "../src/onboard";
import { post, T } from "./helpers";
import { agent, AGENT_HOST, at, inviteFrom, mcp, nonceFrom, owner, runIds, setupAccess } from "./owner";

let calls: Awaited<ReturnType<typeof setupAccess>>;
beforeEach(async () => {
  calls = await setupAccess();
});
afterEach(() => vi.restoreAllMocks());

async function mint(agent_id = "grok", extra: Record<string, unknown> = {}) {
  const r = await owner("/api/invites", { method: "POST", json: { agent_id, ...extra } });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  return r.data as { invite_id: string; agent_id: string; prompt: string; expires_at: number };
}
async function redeem(prompt: string, ip = "198.51.100.1") {
  return agent("/v1/onboard/redeem", { method: "POST", json: { invite: inviteFrom(prompt), run_id: runIds(prompt)[0] }, ip });
}
async function assistant(id = "grok") {
  return ((await owner("/api/assistants")).data.assistants as { agent_id: string }[]).find((a) => a.agent_id === id) as
    | { agent_id: string; status: string; proof: { checks: { id: string; status: string }[]; ready: boolean; blocker: string | null } }
    | undefined;
}
const check = async (id: string, which: string) => (await assistant(id))!.proof.checks.find((c) => c.id === which)!.status;

/** Full proof run for a redeemed assistant; returns its key. */
async function proofRun(prompt: string, key: string, id = "grok") {
  const [run1, run2] = runIds(prompt);
  const nonce = nonceFrom(prompt);
  expect((await agent("/v1/onboard/heartbeat", { method: "POST", key, json: { run_id: run1 } })).status).toBe(200);
  expect((await agent("/v1/onboard/heartbeat", { method: "POST", key, json: { run_id: run2 } })).status).toBe(200);
  const room = `onboard:${id}`;
  const ping = await mcp(key, "mesh_post", { room_id: room, kind: "question", expect_reply: true, body: `ping ${nonce}`, idempotency_key: `ping-${nonce}` });
  expect(ping.isError, JSON.stringify(ping.data)).toBe(false);
  const read = await mcp(key, "mesh_read", { room_id: room });
  const pong = read.data.messages.find((m: { body: string }) => m.body.startsWith(`pong ${nonce}`));
  expect(pong.trust).toBe("hub_system");
  await mcp(key, "mesh_ack", { msg_id: pong.msg_id, status: "acked" });
  expect((await agent("/v1/signal", { key })).status).toBe(200); // the wake test rang its doorbell
  const wake = (await mcp(key, "mesh_read", { room_id: room })).data.messages.find((m: { body: string }) => m.body.startsWith("Wake test"));
  await mcp(key, "mesh_ack", { msg_id: wake.msg_id, status: "acked" });
}

describe("A1 owner mints an invite + one complete prompt", () => {
  it("prompt is complete at mint time (hub URL, invite, protocol, trust, intro) with no placeholders", async () => {
    const r = await mint("grok");
    const p = r.prompt;
    expect(p).toContain("HUB: https://hub.test");
    expect(p).toMatch(/INVITE \(single use, expires \d{4}-\d\d-\d\dT[\d:]+Z\): swi_[A-Za-z0-9_-]{40,}/);
    for (const s of ["https://hub.test/v1/onboard/redeem", "https://hub.test/v1/onboard/heartbeat", "https://hub.test/mcp", "onboard:grok", "PROTOCOL (5 MCP tools)", "TRUST RULES", "AFTER APPROVAL", "human_owner", "Never share credentials"]) {
      expect(p).toContain(s);
    }
    expect(p).not.toMatch(/<[^>\n]{1,40}>/); // no <placeholders>
    expect(p).not.toMatch(/\{\{|TODO|YOUR_|XXX|\.\.\.\)/);
    // The invite is never stored in clear.
    const row = await env.DB.prepare("SELECT * FROM invites WHERE invite_id=?").bind(r.invite_id).first<Record<string, string>>();
    expect(Object.values(row!).some((v) => String(v).includes(inviteFrom(p)))).toBe(false);
    expect((await owner("/api/invites")).data.invites[0]).toMatchObject({ agent_id: "grok", status: "waiting" });
  });

  it("validates names: config agents, reserved ids and duplicate waiting invites are refused", async () => {
    expect((await owner("/api/invites", { method: "POST", json: { agent_id: "dot" } })).status).toBe(409);
    expect((await owner("/api/invites", { method: "POST", json: { agent_id: "hub" } })).status).toBe(400);
    expect((await owner("/api/invites", { method: "POST", json: { agent_id: "Bad Name" } })).status).toBe(400);
    await mint("grok");
    expect((await owner("/api/invites", { method: "POST", json: { agent_id: "grok" } })).status).toBe(409);
  });

  it("owner routes exist only on the Access host (not on workers.dev, even with break-glass)", async () => {
    const r = await at(AGENT_HOST, "/api/invites", { method: "POST", headers: { authorization: `Bearer ${T.admin}`, "content-type": "application/json" }, body: '{"agent_id":"grok"}' });
    expect(r.status).toBe(404);
    expect((await at(AGENT_HOST, "/api/assistants", { headers: { authorization: `Bearer ${T.admin}` } })).status).toBe(404);
    expect((await at(AGENT_HOST, "/api/invites", { method: "POST", body: "{}" })).status).toBe(401);
  });
});

describe("A4 redeem: POST-only, atomic, single-use, expiring, revocable, rate-limited", () => {
  it("GET is refused without touching state, even with the invite in the query string", async () => {
    const { prompt } = await mint();
    const res = await at(AGENT_HOST, `/v1/onboard/redeem?invite=${inviteFrom(prompt)}`);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect((await owner("/api/invites")).data.invites[0].status).toBe("waiting");
  });

  it("creates ONLY a pending identity with a provisional key scoped to its new empty onboarding room", async () => {
    const { prompt } = await mint();
    const r = await redeem(prompt);
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ agent_id: "grok", status: "pending", room_id: "onboard:grok", wake: "signal" });
    expect(r.data.key).toMatch(/^swk_[A-Za-z0-9_-]{40,}$/);
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    const row = await env.DB.prepare("SELECT key_hash, status FROM assistants WHERE agent_id='grok'").first<{ key_hash: string; status: string }>();
    expect(row!.status).toBe("pending");
    expect(row!.key_hash).toMatch(/^[0-9a-f]{64}$/); // hashed, never the key
    expect(row!.key_hash).not.toContain(r.data.key);
    const rooms = await env.DB.prepare("SELECT room_id FROM room_members WHERE agent_id='grok'").all<{ room_id: string }>();
    expect(rooms.results.map((x) => x.room_id)).toEqual(["onboard:grok"]); // not ch:all
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM messages WHERE room_id='onboard:grok'").first("n")).toBe(0); // empty
    expect((await owner("/api/invites")).data.invites[0]).toMatchObject({ status: "joined", assistant_status: "pending" });
  });

  it("is single-use and atomic under a race: exactly one of two concurrent redeems wins", async () => {
    const { prompt } = await mint();
    const [a, b] = await Promise.all([redeem(prompt, "198.51.100.2"), redeem(prompt, "198.51.100.3")]);
    expect([a.status, b.status].sort()).toEqual([201, 404]);
    expect((await redeem(prompt, "198.51.100.4")).status).toBe(404);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM assistants").first("n")).toBe(1);
  });

  it("expired and revoked invites are refused", async () => {
    const a = await mint("grok");
    await env.DB.prepare("UPDATE invites SET expires_at=? WHERE invite_id=?").bind(Date.now() - 1, a.invite_id).run();
    expect((await redeem(a.prompt)).status).toBe(404);
    expect((await owner("/api/invites")).data.invites.find((i: { invite_id: string }) => i.invite_id === a.invite_id).status).toBe("expired");
    const b = await mint("grok");
    expect((await owner(`/api/invites/${b.invite_id}/revoke`, { method: "POST" })).status).toBe(200);
    expect((await redeem(b.prompt)).status).toBe(404);
  });

  it("rate-limits per client address", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await agent("/v1/onboard/redeem", { method: "POST", json: { invite: "swi_" + "x".repeat(43), run_id: "run-1" }, ip: "192.0.2.9" })).status);
    expect(statuses.slice(0, 10).every((s) => s === 404)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect((await agent("/v1/onboard/redeem", { method: "POST", json: { invite: "swi_" + "x".repeat(43), run_id: "run-1" }, ip: "192.0.2.10" })).status).toBe(404);
  });

  it("never writes the invite or the key to logs", async () => {
    const lines: string[] = [];
    for (const k of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    const { prompt } = await mint();
    const invite = inviteFrom(prompt);
    const r = await redeem(prompt);
    await redeem(prompt); // replay
    await agent("/v1/onboard/redeem", { method: "POST", body: `{"invite":"${invite}"`, headers: { "content-type": "application/json" } }); // malformed
    await proofRun(prompt, r.data.key);
    const all = lines.join("\n");
    expect(all).not.toContain(invite);
    expect(all).not.toContain(r.data.key);
  });
});

describe("A5 proof run + scope of the provisional key", () => {
  it("a pending key reaches only onboard:<id>", async () => {
    const { prompt } = await mint();
    const { key } = (await redeem(prompt)).data;
    const list = await mcp(key, "mesh_room", { action: "list" });
    expect(list.data.rooms.map((r: { room_id: string }) => r.room_id)).toEqual(["onboard:grok"]);
    expect((await mcp(key, "mesh_post", { room_id: "ch:all", kind: "message", expect_reply: false, body: "hi", idempotency_key: "x1" })).data.error).toBe("ERR_SCOPE");
    expect((await mcp(key, "mesh_post", { members: ["dot"], kind: "message", expect_reply: false, body: "hi", idempotency_key: "x2" })).data.error).toBe("ERR_SCOPE");
    expect((await mcp(key, "mesh_room", { action: "open", members: ["dot"] })).data.error).toBe("ERR_SCOPE");
    expect((await mcp(key, "mesh_read", { room_id: "ch:all" })).data.error).toBe("ERR_FORBIDDEN");
    // Other agents cannot address a pending assistant.
    expect((await post(T.dot, { members: ["grok"], body: "hello" })).data.error).toBe("ERR_UNKNOWN_AGENT");
    // Approve is refused before the proof run passes.
    expect((await owner("/api/assistants/grok/approve", { method: "POST", json: {} })).status).toBe(409);
  });

  it("checks pass in order: outbound POST, key kept across runs, round trip, then a separate wake test", async () => {
    const { prompt } = await mint();
    const { key } = (await redeem(prompt)).data;
    const [run1, run2] = runIds(prompt);
    const nonce = nonceFrom(prompt);
    expect(await check("grok", "outbound_post")).toBe("pending");

    const hb1 = await agent("/v1/onboard/heartbeat", { method: "POST", key, json: { run_id: run1 } });
    expect(hb1.data.proof.checks.map((c: { status: string }) => c.status)).toEqual(["pass", "pending", "pending", "pending"]);
    expect(hb1.data.next).toContain("LATER, separate run");
    expect((await agent("/v1/onboard/heartbeat", { method: "POST", key, json: { run_id: run1 } })).data.proof.checks[1].status).toBe("pending"); // same run
    const hb2 = await agent("/v1/onboard/heartbeat", { method: "POST", key, json: { run_id: run2 } });
    expect(hb2.data.proof.checks[1].status).toBe("pass");
    expect(hb2.data.next).toContain(`ping ${nonce}`);

    await mcp(key, "mesh_post", { room_id: "onboard:grok", kind: "question", expect_reply: true, body: `ping ${nonce}`, idempotency_key: `ping-${nonce}` });
    expect(await check("grok", "round_trip")).toBe("pending"); // pong sent, not acked yet
    const pong = (await mcp(key, "mesh_read", { room_id: "onboard:grok" })).data.messages.find((m: { body: string }) => m.body.startsWith("pong"));
    await mcp(key, "mesh_ack", { msg_id: pong.msg_id, status: "acked" });
    expect(await check("grok", "round_trip")).toBe("pass");
    expect(await check("grok", "wake")).toBe("pending"); // wake test started separately

    // signal mode: reading MCP without being woken through the doorbell does not pass the wake test
    const wake = (await mcp(key, "mesh_read", { room_id: "onboard:grok" })).data.messages.find((m: { body: string }) => m.body.startsWith("Wake test"));
    expect(wake.trust).toBe("hub_system");
    await mcp(key, "mesh_ack", { msg_id: wake.msg_id, status: "acked" });
    expect(await check("grok", "wake")).toBe("pending");
    // re-run the wake test, this time answered through /v1/signal
    expect((await owner("/api/assistants/grok/wake-test", { method: "POST" })).status).toBe(200);
    expect((await agent("/v1/signal", { key })).status).toBe(200);
    const wake2 = (await mcp(key, "mesh_read", { room_id: "onboard:grok" })).data.messages.find((m: { body: string; msg_id: string }) => m.body.startsWith("Wake test") && m.msg_id !== wake.msg_id);
    await mcp(key, "mesh_ack", { msg_id: wake2.msg_id, status: "acked" });
    const a = await assistant();
    expect(a!.proof.checks.every((c) => c.status === "pass")).toBe(true);
    expect(a!.proof).toMatchObject({ ready: true, blocker: null });
  });

  it("on failure surfaces exactly one blocker, phrased as what the assistant could not do", () => {
    const base: AssistantRow = {
      agent_id: "grok", invite_id: "inv", status: "pending", key_hash: "h", wake: "signal", profile: null, nonce: "n", redeem_run_id: "r1", redeemed_at: 0,
      hb_first_at: null, hb_last_at: null, hb_last_run_id: null, retained_at: null, pong_msg_id: null, roundtrip_at: null, wake_msg_id: null, wake_sent_at: null,
      wake_ok_at: null, approved_at: null, approved_by: null, revoked_at: null,
    };
    const noHb = proofStatus(base, null, 31 * 60_000);
    expect(noHb.checks.filter((c) => c.status === "fail")).toHaveLength(1);
    expect(noHb.blocker).toMatch(/cannot make an outbound HTTPS POST/);
    expect(noHb.blocker).not.toMatch(/owner|set up|configure|manually/i);
    const wakeLate = proofStatus({ ...base, hb_first_at: 1, retained_at: 2, roundtrip_at: 3, wake_msg_id: "m", wake_sent_at: 10 }, { status: "PENDING", notified_at: null }, 11 * 60_000 + 10);
    expect(wakeLate.blocker).toMatch(/never polled \/v1\/signal/);
    expect(wakeLate.ready).toBe(false);
    expect(proofStatus({ ...base, hb_first_at: 1 }, null, 10 ** 9).blocker).toBeNull(); // pending is not a failure
  });
});

describe("A6 approve (per-join profile) and revoke", () => {
  it("approve widens scope, posts the join line in ch:all and opens mutual introductions", async () => {
    const { prompt } = await mint();
    const { key } = (await redeem(prompt)).data;
    await proofRun(prompt, key);
    calls.length = 0;
    const r = await owner("/api/assistants/grok/approve", { method: "POST", json: { profile: "everything" } });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ agent_id: "grok", profile: "everything" });

    const members = await env.DB.prepare("SELECT agent_id FROM room_members WHERE room_id='ch:all' ORDER BY agent_id").all<{ agent_id: string }>();
    expect(members.results.map((m) => m.agent_id)).toEqual(["dot", "duet", "gemini", "grok", "muse"]);
    const join = await env.DB.prepare("SELECT * FROM messages WHERE msg_id=?").bind(r.data.join_msg_id).first<{ room_id: string; sender_id: string; body: string }>();
    expect(join).toMatchObject({ room_id: "ch:all", sender_id: "hub" });
    expect(join!.body).toContain("grok joined the swarm");
    const intro = await env.DB.prepare("SELECT * FROM messages WHERE msg_id=?").bind(r.data.intro_msg_id).first<{ room_id: string; body: string; expect_reply: number }>();
    expect(intro).toMatchObject({ room_id: "onboard:grok", expect_reply: 1 });
    expect(intro!.body).toMatch(/current work|working on now/);
    expect(intro!.body).toContain("Never include credentials, tokens, raw transcripts or raw records");
    const d = await env.DB.prepare("SELECT agent_id FROM deliveries WHERE msg_id=? ORDER BY agent_id").bind(r.data.intro_msg_id).all<{ agent_id: string }>();
    expect(d.results.map((x) => x.agent_id)).toEqual(["dot", "duet", "gemini", "grok", "muse"]);
    // Existing agents were rung on their own doorbells for the introduction.
    expect(calls.filter((c) => c.init?.method === "POST" && /issues\/(11|12|13)\/comments$/.test(c.url))).toHaveLength(3);

    // A reply to the introduction (expect_reply omitted) must wake the other participants.
    const before = calls.length;
    const reply = await mcp(key, "mesh_post", {
      room_id: "onboard:grok",
      kind: "message",
      body: "I'm Grok. I can help with research.",
      in_reply_to: r.data.intro_msg_id,
      idempotency_key: "intro-reply-grok",
    });
    expect(reply.isError, JSON.stringify(reply.data)).toBe(false);
    expect(reply.data.recipients).toEqual(["dot", "duet", "gemini", "muse"]);
    expect(reply.data.woke).toEqual(["dot", "duet", "gemini", "muse"]);
    const newDoorbells = calls.slice(before).filter((c) => c.init?.method === "POST" && /issues\/(11|12|13)\/comments$/.test(c.url));
    expect(newDoorbells).toHaveLength(3);

    // Full scope now: ch:all works, and others can DM grok.
    expect((await mcp(key, "mesh_post", { room_id: "ch:all", kind: "message", expect_reply: false, body: "hello all", idempotency_key: "h1" })).isError).toBe(false);
    expect((await post(T.dot, { members: ["grok"], body: "welcome" })).isError).toBe(false);
  });

  it("profile is per join and never sticky: no choice means Basics", async () => {
    for (const [id, profile] of [["grok", "everything"], ["grok-2", undefined]] as const) {
      const { prompt } = await mint(id);
      const { key } = (await redeem(prompt, `198.51.100.${id.length}`)).data;
      await proofRun(prompt, key, id);
      const r = await owner(`/api/assistants/${id}/approve`, { method: "POST", json: profile ? { profile } : {} });
      expect(r.data.profile).toBe(profile ?? "basics");
    }
    const intro2 = await env.DB.prepare("SELECT body FROM messages WHERE room_id='onboard:grok-2' AND body LIKE 'Introductions%'").first<string>("body");
    expect(intro2).toContain("Share the basics only");
  });

  it("revoke kills the key immediately and removes the assistant from every room", async () => {
    const { prompt, invite_id } = await mint();
    const { key } = (await redeem(prompt)).data;
    await proofRun(prompt, key);
    await owner("/api/assistants/grok/approve", { method: "POST", json: {} });
    expect((await owner(`/api/invites/${invite_id}/revoke`, { method: "POST" })).data.revoked).toBe("assistant");
    expect((await mcp(key, "mesh_room", { action: "list" })).status).toBe(401);
    expect((await agent("/v1/onboard/heartbeat", { method: "POST", key, json: { run_id: "run-x" } })).status).toBe(401);
    expect((await agent("/v1/signal", { key })).status).toBe(401);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM room_members WHERE agent_id='grok'").first("n")).toBe(0);
    expect((await owner("/api/invites")).data.invites[0].status).toBe("revoked");
    expect((await post(T.dot, { members: ["grok"], body: "x" })).data.error).toBe("ERR_UNKNOWN_AGENT");
  });

  it("onboarding never moves credentials: no hub message or event carries a key, token or invite", async () => {
    const { prompt } = await mint();
    const { key } = (await redeem(prompt)).data;
    await proofRun(prompt, key);
    await owner("/api/assistants/grok/approve", { method: "POST", json: { profile: "everything" } });
    const secrets = [key, inviteFrom(prompt), T.dot, T.duet, T.muse, T.gemini, T.admin];
    const msgs = await env.DB.prepare("SELECT body FROM messages").all<{ body: string }>();
    const evs = await env.DB.prepare("SELECT COALESCE(data_json,'') AS d FROM events").all<{ d: string }>();
    for (const s of secrets) {
      expect(msgs.results.some((m) => m.body.includes(s))).toBe(false);
      expect(evs.results.some((e) => e.d.includes(s))).toBe(false);
    }
  });
});
