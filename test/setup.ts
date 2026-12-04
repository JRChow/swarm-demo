import { env } from "cloudflare:test";
import { beforeEach, vi } from "vitest";
import { resetAgentSync } from "../src/agents";
import schema from "../schema.sql?raw";

const statements = schema
  .split("\n")
  .filter((l) => !l.trim().startsWith("--"))
  .join("\n")
  .split(";")
  .map((s) => s.trim())
  .filter(Boolean);

beforeEach(async () => {
  resetAgentSync();
  // Tests never touch the real network; individual tests install richer mocks (mockGithub).
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: 1 }), { status: 201 })));
  const db = env.DB;
  await db.batch(statements.map((s) => db.prepare(s)));
  await db.batch(
    ["events", "invites", "assistants", "rate_limits", "owner_reads", "push_subs", "metrics", "agent_activity", "agent_presence", "deliveries", "messages", "room_members", "rooms"].map((t) => db.prepare(`DELETE FROM ${t}`)),
  );
  // Reset ids, except the outbox: like production, event seqs never go backwards (Live keeps a cursor).
  await db.prepare("DELETE FROM sqlite_sequence WHERE name != 'events'").run();
  await db.batch(statements.filter((s) => s.startsWith("INSERT") && !s.includes("owner_reads")).map((s) => db.prepare(s)));
});
