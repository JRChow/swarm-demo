import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { T } from "./helpers";
import { AGENT_HOST, at, owner, ownerJwt, setupAccess, SWARM } from "./owner";

const route = "/api/health/summary";

beforeEach(async () => {
  await setupAccess();
});

describe("owner-only wake telemetry summary", () => {
  it("requires the owner host and the owner's verified Access identity", async () => {
    expect((await owner(route)).status).toBe(200);
    expect((await at(SWARM, route)).status).toBe(401);
    expect((await at(SWARM, route, { headers: { "cf-access-jwt-assertion": await ownerJwt({ email: "other@example.com" }) } })).status).toBe(401);
    expect((await at(SWARM, route, { headers: { authorization: `Bearer ${T.dot}` } })).status).toBe(401);
    expect((await at(SWARM, route, { headers: { authorization: `Bearer ${T.admin}` } })).status).toBe(401);
    expect((await at(AGENT_HOST, route, { headers: { authorization: `Bearer ${T.admin}` } })).status).toBe(404);
    expect((await owner(route, { method: "POST" })).status).toBe(404);
  });

  it("returns bounded system and per-agent event counts without payloads or inferred receipts", async () => {
    const now = Date.now();
    const recently = now - 1000;
    const put = (type: string, agent: string | null, ts = recently, ms = 123, id = "private-id-fixture") => env.DB
      .prepare("INSERT INTO metrics (event_type, agent_id, room_id, msg_id, latency_ms, meta_json, created_at) VALUES (?,?,?,?,?,?,?)")
      .bind(type, agent, "private-room-fixture", id, ms, '{"detail":"private-meta-fixture"}', ts);
    for (const [id, attempts, lastAt] of [
      ["private-wake-1", 1, recently - 4000],
      ["private-wake-2", 1, recently - 5000],
      ["private-wake-3", 2, recently - 1000],
      ["private-passive", 0, null],
      ["private-late-retry", 1, now + 1000],
    ] as const) {
      await env.DB.prepare(
        "INSERT INTO messages (msg_id, room_id, sender_id, sender_type, kind, expect_reply, hop, max_hops, idempotency_key, body, created_at) VALUES (?, 'ch:all','muse','agent','message',0,0,6,?,'fixture',?)",
      ).bind(id, id, recently - 6000).run();
      await env.DB.prepare(
        "INSERT INTO deliveries (msg_id,seq,room_id,agent_id,status,attempts,last_attempt_at) SELECT msg_id,seq,room_id,'dot','PENDING',?,? FROM messages WHERE msg_id=?",
      ).bind(attempts,lastAt,id).run();
    }
    await env.DB.batch([
      put("wake_sent", "dot"), put("wake_sent", "dot"), put("wake_error", "dot"), put("wake_retry", "dot"),
      put("wake_queued", "muse"), put("wake_expired", "muse"), put("wake_skipped", null),
      put("wake_sent", "gemini", now - 25 * 3600_000), put("wake_sent", "gemini", now + 3600_000),
      put("wake_cleanup", "dot"), put("ack_latency_ms", "dot"),
      put("delivery_latency_ms", "dot", recently, 4000, "private-wake-1"),
      put("delivery_latency_ms", "dot", recently, 5000, "private-wake-2"),
      put("delivery_latency_ms", "dot", recently, 6000, "private-wake-3"),
      put("delivery_latency_ms", "dot", recently, 120_000, "private-passive"),
      put("delivery_latency_ms", "dot", recently, 120_000, "private-late-retry"),
      put("delivery_latency_ms", "muse", recently, -1),
      put("delivery_latency_ms", "muse", now - 25 * 3600_000, 1000),
    ]);
    const result = await owner(route);
    expect(result.status).toBe(200);
    expect(result.res.headers.get("cache-control")).toBe("no-store");
    expect(result.data.measured_at - result.data.window_start).toBe(24 * 3600_000);
    expect(result.data.totals).toEqual({ dispatches: 2, queued: 1, errors: 1, skipped: 1, retries: 1, expirations: 1 });
    expect(result.data.unattributed).toEqual({ dispatches: 0, queued: 0, errors: 0, skipped: 1, retries: 0, expirations: 0 });
    expect(result.data.agents).toEqual([
      { agent_id: "dot", counts: { dispatches: 2, queued: 0, errors: 1, skipped: 0, retries: 1, expirations: 0 } },
      { agent_id: "muse", counts: { dispatches: 0, queued: 1, errors: 0, skipped: 0, retries: 0, expirations: 1 } },
    ]);
    expect(result.data.receipts).toEqual({
      target_ms: 5000,
      agents: [{ agent_id: "dot", samples: 3, at_or_above_target: 2, p50_ms: 5000, p95_ms: 6000 }],
    });
    expect(JSON.stringify(result.data)).not.toMatch(/private-|read_rate|cost/);
    const legacy = await at(AGENT_HOST, "/api/metrics", { headers: { authorization: `Bearer ${T.admin}` } });
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toHaveProperty("window_days", 7);
  });

  it("reports no recorded events without inventing per-agent values", async () => {
    const result = await owner(route);
    expect(result.data.agents).toEqual([]);
    expect(result.data.totals).toEqual({ dispatches: 0, queued: 0, errors: 0, skipped: 0, retries: 0, expirations: 0 });
  });
});
