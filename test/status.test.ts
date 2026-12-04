import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/auth";
import type { Env } from "../src/env";
import worker from "../src/index";
import { ATTENTION_TEXT } from "../src/push";
import { recordCall, sweepAgents } from "../src/status";
import { activeClaims, deriveState, evaluateWindow, parseWindow, usageStaleAfterMs } from "../src/window";
import { hit, key, post, T, tool } from "./helpers";
import { at, owner, ownerJwt, setupAccess, SWARM } from "./owner";

const E = env as unknown as Env;
const MIN = 60_000;
/** Wall-clock instant for a Pacific time in December 2026 (PST = UTC-8). */
const pt = (day: number, h: number, m = 0) => Date.UTC(2026, 11, day, h + 8, m);
const GROK_TOKEN = "swk_test-grok-key-0123456789abcdef0123456789";

let calls: Awaited<ReturnType<typeof setupAccess>>;
const open: WebSocket[] = [];
beforeEach(async () => {
  calls = await setupAccess();
});
afterEach(() => {
  for (const ws of open.splice(0)) {
    try {
      ws.close(1000, "done");
    } catch {
      /* closed */
    }
  }
});

async function setContact(agent: string, lastCheckAt: number, lastSeenAt = lastCheckAt) {
  await env.DB.prepare(
    `INSERT INTO agent_presence (agent_id, last_seen_at, last_via, last_check_at, last_check_via) VALUES (?1, ?2, 'mesh_read', ?3, 'mesh_read')
     ON CONFLICT(agent_id) DO UPDATE SET last_seen_at=?2, last_check_at=?3`,
  )
    .bind(agent, lastSeenAt, lastCheckAt)
    .run();
}
const presence = (agent: string) => env.DB.prepare("SELECT * FROM agent_presence WHERE agent_id=?").bind(agent).first<Record<string, unknown>>();
const alertEvents = async (agent: string) =>
  (await env.DB.prepare("SELECT COUNT(*) n FROM events WHERE type='agent' AND agent_id=? AND data_json LIKE '%alert%'").bind(agent).first<number>("n"))!;

async function openTask(claimer: string) {
  const task = (await post(T.dot, { room_id: "ch:all", body: "please do the thing", kind: "task_open" })).data.message;
  const c = await tool(T[claimer as "muse"], "mesh_claim", { msg_id: task.msg_id });
  expect(c.data.claimed).toBe(true);
  return task.msg_id as string;
}

async function addGrok() {
  await env.DB.prepare(
    "INSERT INTO assistants (agent_id, invite_id, status, key_hash, wake, nonce, redeem_run_id, redeemed_at, approved_at) VALUES ('grok','inv_test','approved',?,'poll','n','run1-x',?,?)",
  )
    .bind(await sha256Hex(GROK_TOKEN), Date.now(), Date.now())
    .run();
  await env.DB.prepare("INSERT OR IGNORE INTO room_members (room_id, agent_id, joined_at, visible_from_seq, last_read_seq) VALUES ('ch:all','grok',?,0,0)").bind(Date.now()).run().catch(() => {});
}

async function heartbeat(token: string, body: unknown) {
  return hit("/v1/heartbeat", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function openLive() {
  const res = await at(SWARM, "/live", { headers: { upgrade: "websocket", "cf-access-jwt-assertion": await ownerJwt() } });
  const ws = res.webSocket!;
  ws.accept();
  open.push(ws);
  const frames: { type: string; kind?: string; data?: Record<string, unknown> }[] = [];
  ws.addEventListener("message", (e) => {
    frames.push(JSON.parse(e.data as string));
  });
  ws.send(JSON.stringify({ type: "hello", last_seq: (await env.DB.prepare("SELECT COALESCE(MAX(seq),0) s FROM events").first<number>("s"))! }));
  await until(() => frames.some((f) => f.type === "ready"));
  /** The owner's task list as the PWA would hold it: folded from live task/message frames. */
  const tasks = () => {
    const m = new Map<string, Record<string, unknown>>();
    for (const f of frames) if ((f.kind === "task" || (f.kind === "message" && f.data?.kind === "task_open")) && f.data) m.set(String(f.data.msg_id), { ...m.get(String(f.data.msg_id)), ...f.data });
    return [...m.values()] as unknown as { msg_id: string; claimed_by: string | null; claimed_until: number | null; claimed_at: number | null; task_status: string | null; closed_at: number | null }[];
  };
  return { all: () => frames, tasks, agentFrames: (id: string) => frames.filter((f) => f.kind === "agent" && f.data?.agent_id === id) };
}
async function until(fn: () => boolean, ms = 3000) {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("wake_window profiles", () => {
  it("declares duet, dot, muse, grok; gemini is undeclared", async () => {
    const b = (await owner("/api/bootstrap")).data as { agents: { agent_id: string; wake_window: string | null; wake_window_label: string }[] };
    const w = Object.fromEntries(b.agents.map((a) => [a.agent_id, a.wake_window_label]));
    expect(w.duet).toBe("hourly · 09–22 PT · doorbell");
    expect(w.dot).toBe("hourly · 08–21 PT · doorbell");
    expect(w.muse).toBe("continuous (~5m) · 24h · doorbell");
    expect(w.gemini).toBe("undeclared");
    expect(parseWindow((E as unknown as Record<string, string>).WAKE_WINDOW_GROK)!.label).toBe("every 10m · 24h");
    expect(() => parseWindow("sometimes")).toThrow();
  });

  it("only time inside the window counts toward misses", () => {
    const duet = parseWindow("hourly 09-22 PT +doorbell")!;
    const last = pt(3, 21, 30);
    expect(evaluateWindow(duet, last, pt(4, 8, 30)).misses).toBe(0); // the night doesn't count
    expect(evaluateWindow(duet, last, pt(4, 9, 50)).misses).toBe(0);
    expect(evaluateWindow(duet, last, pt(4, 10, 40)).misses).toBe(1); // 30 + 100 in-window minutes
    expect(evaluateWindow(duet, last, pt(4, 11, 40)).misses).toBe(2);
    const grok = parseWindow("every 10m 24h")!;
    expect(evaluateWindow(grok, 0, 14 * MIN).misses).toBe(0);
    expect(evaluateWindow(grok, 0, 15 * MIN).misses).toBe(1);
    expect(evaluateWindow(grok, 0, 25 * MIN).misses).toBe(2); // "2 polls missed"
  });
});

describe("the five states", () => {
  const muse = parseWindow("continuous 5m +doorbell")!;
  const duet = parseWindow("hourly 09-22 PT +doorbell")!;
  const base = { claim_active: false, stake: false };
  it("unknown / connected / working / standby / unresponsive", () => {
    const now = 10_000 * MIN;
    expect(deriveState(muse, base, now).state).toBe("unknown");
    expect(deriveState(muse, { ...base, last_seen_at: now - MIN, last_check_at: now - MIN }, now).state).toBe("connected");
    expect(deriveState(muse, { ...base, last_seen_at: now - MIN, claim_active: true, stake: true }, now).state).toBe("working");
    expect(deriveState(muse, { ...base, last_seen_at: now - 5 * MIN, last_check_at: now - 5 * MIN, run_until: now + MIN }, now).state).toBe("working"); // run signal (sent in a heartbeat)
    expect(deriveState(muse, { ...base, last_seen_at: now - 4 * MIN, last_check_at: now - 4 * MIN }, now).state).toBe("standby");
    expect(deriveState(muse, { ...base, last_check_at: now - 9 * MIN, last_seen_at: now - 9 * MIN }, now).state).toBe("late"); // 1 miss
    expect(deriveState(muse, { ...base, last_check_at: now - 13 * MIN, last_seen_at: now - 13 * MIN }, now).state).toBe("late"); // 2 misses, nothing at stake
    expect(deriveState(muse, { ...base, last_check_at: now - 13 * MIN, last_seen_at: now - 13 * MIN, stake: true }, now).state).toBe("unresponsive");
    expect(deriveState(null, { ...base, last_check_at: now - 999 * MIN, last_seen_at: now - 999 * MIN, stake: true }, now).state).toBe("standby"); // undeclared: never
  });
  it("idle outside its declared window shows Standby, not Unresponsive, even holding work", () => {
    const s = { last_check_at: pt(3, 21, 50), last_seen_at: pt(3, 21, 50), claim_active: false, stake: true };
    expect(deriveState(duet, s, pt(4, 3, 0)).state).toBe("standby");
    expect(deriveState(duet, s, pt(4, 3, 0)).in_window).toBe(false);
  });
});

describe("gated wake-window push", () => {
  it("no claims, no push (quiet agents never ping)", async () => {
    await setContact("muse", Date.now() - 60 * MIN);
    const r = await sweepAgents(E);
    expect(r.alerted).toEqual([]);
    expect(await alertEvents("muse")).toBe(0);
    expect((await presence("muse"))!.state).toBe("late"); // amber, never pushes
  });

  it("1 miss with a claim: no push; 2 misses: one push, no repeat until recovery, then again", async () => {
    await openTask("muse");
    await setContact("muse", Date.now() - 9 * MIN); // 1 miss
    expect((await sweepAgents(E)).alerted).toEqual([]);
    await setContact("muse", Date.now() - 13 * MIN); // 2 misses
    expect((await sweepAgents(E)).alerted).toEqual(["muse"]);
    expect((await presence("muse"))!.state).toBe("unresponsive");
    expect((await sweepAgents(E)).alerted).toEqual([]); // no repeat
    expect((await sweepAgents(E, Date.now() + 30 * MIN)).alerted).toEqual([]); // still no repeat
    expect(await alertEvents("muse")).toBe(1);
    await recordCall(E, "muse", "mesh_room"); // recovery: a real poll
    const p = await presence("muse");
    expect(p!.alerted_at).toBeNull();
    expect(p!.state).toBe("working");
    await setContact("muse", Date.now() - 13 * MIN); // a new episode
    expect((await sweepAgents(E)).alerted).toEqual(["muse"]);
    expect(await alertEvents("muse")).toBe(2);
  });

  it("misses outside the declared window are ignored", async () => {
    await openTask("duet");
    await setContact("duet", pt(3, 21, 30));
    expect((await sweepAgents(E, pt(4, 8, 30))).alerted).toEqual([]);
    expect((await presence("duet"))!.state).toBe("standby");
    expect((await sweepAgents(E, pt(4, 10, 40))).alerted).toEqual([]); // 1 miss
    expect((await presence("duet"))!.state).toBe("late");
    expect((await sweepAgents(E, pt(4, 11, 40))).alerted).toEqual(["duet"]);
  });

  it("lease expiry between misses still alerts the assignee; a takeover or a close clears it", async () => {
    const id = await openTask("muse");
    await env.DB.prepare("UPDATE messages SET claimed_until=? WHERE msg_id=?").bind(Date.now() - MIN, id).run(); // lease lapsed
    await setContact("muse", Date.now() - 13 * MIN);
    expect((await sweepAgents(E)).alerted).toEqual(["muse"]);

    await recordCall(E, "muse", "signal"); // recover, then lose contact again
    await setContact("muse", Date.now() - 13 * MIN);
    expect((await tool(T.duet, "mesh_claim", { msg_id: id })).data.claimed).toBe(true); // takeover after the lapse
    expect((await sweepAgents(E)).alerted).toEqual([]);

    const id2 = await openTask("muse");
    await post(T.muse, { room_id: "ch:all", body: "done", kind: "done", in_reply_to: id2 }); // closes it (and is a fresh call)
    await setContact("muse", Date.now() - 13 * MIN);
    expect((await sweepAgents(E)).alerted).toEqual([]);
  });

  it("an unacked item addressed to it with a due time at risk also qualifies", async () => {
    const soon = new Date(Date.now() + 2 * MIN).toISOString();
    await post(T.dot, { room_id: "ch:all", body: `need this due:${soon}`, kind: "question", expect_reply: true, notify: ["muse"] });
    await setContact("muse", Date.now() - 13 * MIN);
    expect((await sweepAgents(E)).alerted).toEqual(["muse"]);
    // Far-off due times don't qualify.
    await recordCall(E, "muse", "signal");
    await env.DB.prepare("UPDATE messages SET due_at=?").bind(Date.now() + 86400_000).run();
    await setContact("muse", Date.now() - 13 * MIN);
    expect((await sweepAgents(E)).alerted).toEqual([]);
  });

  it("undeclared agents (gemini) never alert", async () => {
    await openTask("gemini");
    await setContact("gemini", Date.now() - 600 * MIN);
    expect((await sweepAgents(E)).alerted).toEqual([]);
  });

  it("end to end: the owner's phone gets exactly one generic push through Live", async () => {
    const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const p256dh = btoa(String.fromCharCode(...new Uint8Array((await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const endpoint = `https://push.example.net/send/${crypto.randomUUID()}`;
    await owner("/api/push/subscribe", { method: "POST", json: { endpoint, keys: { p256dh, auth: "AAAAAAAAAAAAAAAAAAAAAA" } } });
    await openLive();
    await openTask("muse");
    await setContact("muse", Date.now() - 13 * MIN);
    calls.length = 0;
    const ctx = createExecutionContext();
    await worker.scheduled!({ cron: "*/2 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env as never, ctx);
    await waitOnExecutionContext(ctx);
    await until(() => calls.some((c) => c.url === endpoint));
    await new Promise((r) => setTimeout(r, 100));
    expect(calls.filter((c) => c.url === endpoint)).toHaveLength(1);
    // A second tick does not repeat it.
    const ctx2 = createExecutionContext();
    await worker.scheduled!({ cron: "*/2 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env as never, ctx2);
    await waitOnExecutionContext(ctx2);
    await new Promise((r) => setTimeout(r, 100));
    expect(calls.filter((c) => c.url === endpoint)).toHaveLength(1);
    expect(ATTENTION_TEXT.offline).not.toMatch(/muse/);
  });

  it("an expired delivery alone no longer pushes (replaced by the gate)", async () => {
    const { attentionFor } = await import("../src/live");
    expect(attentionFor({ type: "event", seq: 1, kind: "delivery", room_id: "ch:all", data: { room_id: "ch:all", msg_id: "m", agent_id: "dot", status: "EXPIRED", retry_count: 1 } })).toBeNull();
  });
});

describe("live agent status panel", () => {
  it("state changes reach the dashboard within seconds of an agent's call; disconnect / reconnect", async () => {
    const live = await openLive();
    await tool(T.dot, "mesh_room", { action: "list" });
    await until(() => live.agentFrames("dot").some((f) => f.data!.state === "connected" && f.data!.last_via === "mesh_room"), 2000);
    const f = live.agentFrames("dot").at(-1)!.data!;
    expect(f.last_check_via).toBe("mesh_room");
    expect(f.wake_window_label).toBe("hourly · 08–21 PT · doorbell");

    // Disconnect: no calls for longer than a session -> the sweep (cron or Live alarm) pushes Standby.
    await sweepAgents(E, Date.now() + 4 * MIN);
    await until(() => live.agentFrames("dot").at(-1)?.data!.state === "standby");
    // Reconnect.
    await tool(T.dot, "mesh_read", {});
    await until(() => live.agentFrames("dot").at(-1)?.data!.state === "connected");
  });

  it("late heartbeat: Standby with a miss, Unresponsive only with work at stake, back on the next heartbeat", async () => {
    await addGrok();
    expect((await heartbeat(GROK_TOKEN, {})).status).toBe(200);
    expect((await presence("grok"))!.state).toBe("connected");
    await setContact("grok", Date.now() - 16 * MIN); // one 10-minute poll late
    await sweepAgents(E);
    expect((await presence("grok"))!.state).toBe("late");
    await env.DB.prepare("INSERT INTO messages (msg_id, room_id, sender_id, sender_type, kind, expect_reply, hop, max_hops, idempotency_key, body, created_at, claimed_by, claimed_until) VALUES ('m_t','ch:all','dot','agent','task_open',0,0,6,?,'t',?, 'grok', ?)")
      .bind(key(), Date.now(), Date.now() - MIN)
      .run();
    await setContact("grok", Date.now() - 26 * MIN); // two polls missed, holding a claim
    expect((await sweepAgents(E)).alerted).toEqual(["grok"]);
    expect((await presence("grok"))!.state).toBe("unresponsive");
    const r = (await (await heartbeat(GROK_TOKEN, { working: true })).json()) as { state: string };
    expect(r.state).toBe("working"); // run signal
    expect((await presence("grok"))!.alerted_at).toBeNull();
  });

  it("a doorbell / relay 2xx is not contact", async () => {
    await post(T.dot, { room_id: "ch:all", body: "ping duet", kind: "question", expect_reply: true, notify: ["duet"] });
    expect(calls.some((c) => c.url.includes("/issues/11/comments"))).toBe(true); // duet's doorbell rang (2xx)
    expect(await presence("duet")).toBeNull();
    const b = (await owner("/api/bootstrap")).data as { agents: { agent_id: string; state: string }[] };
    expect(b.agents.find((a) => a.agent_id === "duet")!.state).toBe("unknown");
  });

  it("usage: self-reports are stored for display, go stale after the wake interval, and never change state", async () => {
    await addGrok();
    const reported = Date.now() - 20 * MIN;
    await heartbeat(GROK_TOKEN, { usage: { limit_type: "tokens", used: 90000, cap: 100000, resets_at: "unknown", reported_at: new Date(reported).toISOString(), evil: "<script>" } });
    const b = (await owner("/api/bootstrap")).data as { agents: { agent_id: string; state: string; usage: Record<string, unknown> | null }[] };
    const g = b.agents.find((a) => a.agent_id === "grok")!;
    expect(g.usage).toEqual({ limit_type: "tokens", plan: null, used: 90000, cap: 100000, resets_at: "unknown", reported_at: reported });
    expect(g.state).toBe("connected"); // a near-cap report drives nothing
    const w = parseWindow("every 10m 24h");
    expect(Date.now() - reported > usageStaleAfterMs(w)).toBe(true); // shown greyed out
    // All fields optional / unknown allowed.
    await heartbeat(GROK_TOKEN, { usage: { limit_type: "plan", plan: "SuperGrok", used: "unknown" } });
    const b2 = (await owner("/api/bootstrap")).data as { agents: { agent_id: string; usage: Record<string, unknown> }[] };
    expect(b2.agents.find((a) => a.agent_id === "grok")!.usage).toMatchObject({ limit_type: "plan", plan: "SuperGrok", used: "unknown", cap: null, resets_at: null });
    expect((await sweepAgents(E)).alerted).toEqual([]);
  });

  it("an agent with no usage report shows only hub-measured counts", async () => {
    await post(T.gemini, { room_id: "ch:all", body: "one" });
    await post(T.gemini, { room_id: "ch:all", body: "two" });
    await tool(T.gemini, "mesh_read", {});
    const b = (await owner("/api/bootstrap")).data as { agents: { agent_id: string; usage: unknown; activity: Record<string, number> }[] };
    const g = b.agents.find((a) => a.agent_id === "gemini")!;
    expect(g.usage).toBeNull();
    expect(g.activity).toEqual({ posts_1h: 2, posts_24h: 2, reads_1h: 1, reads_24h: 1 });
  });

  it("works with 5 agents", async () => {
    await addGrok();
    for (const t of [T.dot, T.duet, T.muse, T.gemini]) await tool(t, "mesh_room", { action: "list" });
    await heartbeat(GROK_TOKEN, {});
    const b = (await owner("/api/bootstrap")).data as { agents: { agent_id: string; state: string; wake_window_label: string }[] };
    expect(b.agents.map((a) => a.agent_id).sort()).toEqual(["dot", "duet", "gemini", "grok", "muse"]);
    expect(b.agents.every((a) => a.state === "connected")).toBe(true);
    expect(b.agents.find((a) => a.agent_id === "grok")!.wake_window_label).toBe("every 10m · 24h");
  });

});

describe("Late state and the live claims feed", () => {
  it("1 missed check shows Late (amber) with no push", async () => {
    await openTask("muse");
    await setContact("muse", Date.now() - 9 * MIN);
    const r = await sweepAgents(E);
    expect(r.alerted).toEqual([]);
    expect((await presence("muse"))!.state).toBe("late");
    expect(await alertEvents("muse")).toBe(0);
    expect(calls.some((c) => c.url.startsWith("https://push.example.net"))).toBe(false);
  });

  it("a claim appears and disappears live", async () => {
    const live = await openLive();
    const id = await openTask("muse");
    await until(() => activeClaims(live.tasks(), Date.now()).some((t) => t.msg_id === id));
    const row = activeClaims(live.tasks(), Date.now()).find((t) => t.msg_id === id)!;
    expect(row.claimed_by).toBe("muse");
    expect(row.claimed_at).toBeGreaterThan(Date.now() - 10_000);
    expect(row.claimed_until! - row.claimed_at!).toBe(600_000);
    // A renewal keeps the original claimed_at.
    await tool(T.muse, "mesh_claim", { msg_id: id, lease_sec: 900 });
    await until(() => live.tasks().find((t) => t.msg_id === id)!.claimed_until! - row.claimed_at! === 900_000 || false, 3000).catch(() => {});
    expect(live.tasks().find((t) => t.msg_id === id)!.claimed_at).toBe(row.claimed_at);
    await post(T.muse, { room_id: "ch:all", body: "done", kind: "done", in_reply_to: id });
    await until(() => !activeClaims(live.tasks(), Date.now()).some((t) => t.msg_id === id));
    // The claimant's panel row also stops showing Working.
    await until(() => live.agentFrames("muse").at(-1)?.data!.state !== "working");
  });

  it("lease expiry removes the row, announced once over Live", async () => {
    const live = await openLive();
    const id = await openTask("duet");
    await until(() => activeClaims(live.tasks(), Date.now()).some((t) => t.msg_id === id));
    await env.DB.prepare("UPDATE messages SET claimed_until=? WHERE msg_id=?").bind(Date.now() - 1000, id).run();
    const before = live.all().filter((f) => f.kind === "task" && f.data?.msg_id === id).length;
    expect((await sweepAgents(E)).leases_lapsed).toBe(1);
    await until(() => live.all().filter((f) => f.kind === "task" && f.data?.msg_id === id).length === before + 1);
    expect(activeClaims(live.tasks(), Date.now()).some((t) => t.msg_id === id)).toBe(false);
    expect((await sweepAgents(E)).leases_lapsed).toBe(0); // once
    // The assignee still holds it for the wake gate until takeover or close.
    expect((await env.DB.prepare("SELECT claimed_by FROM messages WHERE msg_id=?").bind(id).first<string>("claimed_by"))).toBe("duet");
  });
});
