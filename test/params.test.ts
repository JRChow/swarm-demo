import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { evDeliveryIds } from "../src/events";
import { hit, T, tool } from "./helpers";

// D1 caps a statement at 100 bound parameters (the local runtime enforces it too:
// "too many SQL variables"). Id lists must travel as one JSON parameter via json_each.
const N = 150;

async function seed150(): Promise<{ ids: string[]; deliveryIds: number[] }> {
  await tool(T.duet, "mesh_room", { action: "list" }); // auto-joins every agent to ch:all
  const now = Date.now();
  const ids = Array.from({ length: N }, (_, i) => `m_p${String(i).padStart(3, "0")}`);
  await env.DB.batch(
    ids.flatMap((id, i) => [
      env.DB.prepare(
        "INSERT INTO messages (msg_id, room_id, sender_id, sender_type, kind, expect_reply, hop, max_hops, idempotency_key, body, created_at) VALUES (?, 'ch:all', 'dot', 'agent', 'question', 1, 0, 6, ?, ?, ?)",
      ).bind(id, `k-${id}`, `question ${i}`, now + i),
      env.DB.prepare("INSERT INTO deliveries (msg_id, seq, room_id, agent_id, status) SELECT msg_id, seq, room_id, 'duet', 'PENDING' FROM messages WHERE msg_id=?").bind(id),
    ]),
  );
  const d = await env.DB.prepare("SELECT id FROM deliveries WHERE agent_id='duet' ORDER BY id").all<{ id: number }>();
  return { ids, deliveryIds: d.results.map((r) => r.id) };
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM events").run();
});

describe(`id lists larger than D1's 100-parameter cap (${N} ids)`, () => {
  it("room messages endpoint loads a room with 150 messages and their deliveries", async () => {
    await seed150();
    const res = await hit("/api/rooms/ch%3Aall/messages?limit=200", { headers: { authorization: `Bearer ${T.admin}` } });
    expect(res.status).toBe(200);
    const j = (await res.json()) as { messages: { msg_id: string; deliveries: { agent_id: string }[] }[] };
    expect(j.messages).toHaveLength(N);
    expect(j.messages.every((m) => m.deliveries.length === 1 && m.deliveries[0].agent_id === "duet")).toBe(true);
  });

  it("delivery-id list in the event insert", async () => {
    const { deliveryIds } = await seed150();
    expect(deliveryIds).toHaveLength(N);
    await env.DB.batch([evDeliveryIds(env.DB, deliveryIds)!]);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM events WHERE type='delivery'").first<number>("n");
    expect(n).toBe(N);
    // Cumulative ack of the newest message settles all 150 pending deliveries through the same path.
    await env.DB.prepare("DELETE FROM events").run();
    const ack = await tool(T.duet, "mesh_ack", { msg_id: "m_p149", status: "acked" });
    expect(ack.isError).toBe(false);
    expect(ack.data.settled).toBe(N);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM events WHERE type='delivery'").first<number>("n")).toBe(N);
  });

  it("message-id list in the delivered_at update on mesh_read", async () => {
    await seed150();
    const r = await tool(T.duet, "mesh_read", { limit: 100 }); // 100 ids would be 101 parameters without json_each
    expect(r.isError).toBe(false);
    expect(r.data.messages).toHaveLength(100);
    const stamped = await env.DB.prepare("SELECT COUNT(*) n FROM deliveries WHERE agent_id='duet' AND delivered_at IS NOT NULL AND status!='READ'").first<number>("n");
    expect(stamped).toBe(100);
    const r2 = await tool(T.duet, "mesh_read", { limit: 100 });
    expect(r2.data.messages.length).toBeGreaterThanOrEqual(50);
  });
});
