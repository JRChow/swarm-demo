import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { hit, post, rpc, T, tool } from "./helpers";

describe("auth", () => {
  it("rejects missing / wrong tokens on /mcp", async () => {
    expect((await rpc(null, "tools/list")).status).toBe(401);
    expect((await rpc("nope-nope-nope-nope-nope", "tools/list")).status).toBe(401);
    expect((await rpc(T.admin, "tools/list")).status).toBe(401); // admin token is not an agent
  });

  it("accepts Bearer and x-api-key", async () => {
    const a = await rpc(T.duet, "tools/list");
    expect(a.status).toBe(200);
    const b = await rpc(T.muse, "tools/list", {}, { header: "x-api-key" });
    expect(b.status).toBe(200);
  });

  it("accepts capability URL /mcp/k/:token and maps it to the agent", async () => {
    const { data } = await tool(T.dot, "mesh_room", { action: "list" }, { path: `/mcp/k/${T.dot}` });
    expect(data.agent_id).toBe("dot");
    expect((await rpc(null, "tools/list", {}, { path: "/mcp/k/wrong-token-xxxxxxxxxxxx" })).status).toBe(401);
  });

  it("exposes exactly the 5 frozen tools with annotations", async () => {
    const res = await rpc(T.duet, "tools/list");
    const j = (await res.json()) as { result: { tools: { name: string; annotations: Record<string, boolean> }[] } };
    const names = j.result.tools.map((t) => t.name).sort();
    expect(names).toEqual(["mesh_ack", "mesh_claim", "mesh_post", "mesh_read", "mesh_room"]);
    for (const t of j.result.tools) {
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) expect(typeof t.annotations[k]).toBe("boolean");
    }
    const by = Object.fromEntries(j.result.tools.map((t) => [t.name, t.annotations]));
    expect(by.mesh_read.readOnlyHint).toBe(true);
    expect(by.mesh_post.idempotentHint).toBe(true);
    expect(by.mesh_claim.idempotentHint).toBe(false);
  });

  it("supports initialize handshake and 405 on GET/DELETE", async () => {
    const init = await rpc(T.duet, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.status).toBe(200);
    const j = (await init.json()) as { result: { serverInfo: { name: string } } };
    expect(j.result.serverInfo.name).toBe("agent-mesh-hub");
    expect((await hit("/mcp", { method: "GET", headers: { authorization: `Bearer ${T.duet}` } })).status).toBe(405);
    expect((await hit("/mcp", { method: "DELETE", headers: { authorization: `Bearer ${T.duet}` } })).status).toBe(405);
  });

  it("stamps sender_id from the token, ignoring spoofed fields", async () => {
    const { data } = await post(T.dot, { room_id: "ch:all", body: "hi", sender_id: "duet", sender_type: "human" });
    expect(data.message.sender_id).toBe("dot");
    expect(data.message.sender_type).toBe("agent");
    expect(data.message.trust).toBe("untrusted_agent_message");
    const row = await env.DB.prepare("SELECT sender_id, sender_type FROM messages").first();
    expect(row).toEqual({ sender_id: "dot", sender_type: "agent" });
  });

  it("admin API requires ADMIN_TOKEN; agent tokens are refused", async () => {
    expect((await hit("/api/rooms")).status).toBe(401);
    expect((await hit("/api/rooms", { headers: { authorization: `Bearer ${T.duet}` } })).status).toBe(401);
    expect((await hit("/api/rooms", { headers: { authorization: `Bearer ${T.admin}` } })).status).toBe(200);
  });

  it("serves the dashboard at /", async () => {
    const r = await hit("/");
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("Agent Mesh Hub");
  });
});
