import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ackTimeoutSec, agentIds, envKey, loadAgents, setKnownAgents, syncAllRoom } from "../src/agents";
import { agentForToken } from "../src/auth";
import type { Env } from "../src/env";
import { WakeRouter } from "../src/wake/router";

// A new agent is added purely via config: no code changes.
const grokEnv = {
  ...env,
  AGENTS: "dot,duet,muse,gemini,grok-bot",
  TOKEN_GROK_BOT: "test-grok-token-0123456789abcdef",
  PR_GROK_BOT: "21",
  ACK_TIMEOUT_GROK_BOT: "300",
} as unknown as Env;

describe("config-driven agent registry", () => {
  it("parses AGENTS, rejects bad ids and reserved names", () => {
    expect(agentIds({ ...env, AGENTS: "a, B  owner,system,9x,grok-bot,a" } as unknown as Env)).toEqual(["a", "b", "grok-bot"]);
    expect(envKey("grok-bot")).toBe("GROK_BOT");
  });

  it("grok-bot via config: token auth, github-pr wake on its PR, own timeout", async () => {
    expect(await agentForToken(grokEnv, "test-grok-token-0123456789abcdef")).toBe("grok-bot");
    expect(await agentForToken(env as unknown as Env, "test-grok-token-0123456789abcdef")).toBeNull();
    const g = loadAgents(grokEnv).find((a) => a.id === "grok-bot")!;
    expect(g).toMatchObject({ wake: "github-pr", pr: "21", ackTimeoutSec: 300 });
    expect(WakeRouter.fromEnv(grokEnv).adapterFor("grok-bot")?.name).toBe("github-pr");
    expect(ackTimeoutSec(grokEnv, "muse")).toBe(180);
  });

  it("WAKE_<ID> overrides; no PR defaults to signal; 'none' means no adapter", () => {
    const e = { ...env, AGENTS: "x,y,z", WAKE_Y: "none", PR_Z: "3", WAKE_Z: "signal" } as unknown as Env;
    const r = WakeRouter.fromEnv(e);
    expect([r.adapterFor("x")?.name, r.adapterFor("y"), r.adapterFor("z")?.name]).toEqual(["signal", undefined, "signal"]);
  });

  it("syncAllRoom adds new agents to ch:all; membership then allows posting", async () => {
    await syncAllRoom(env.DB, agentIds(grokEnv));
    const m = await env.DB.prepare("SELECT agent_id FROM room_members WHERE room_id='ch:all' ORDER BY agent_id").all<{ agent_id: string }>();
    expect(m.results.map((r) => r.agent_id)).toEqual(["dot", "duet", "gemini", "grok-bot", "muse"]);
    setKnownAgents(agentIds(env as unknown as Env));
  });
});
