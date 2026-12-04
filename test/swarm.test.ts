import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { agent, AGENT_HOST, at, LEGACY, OWNER_ENV, ownerJwt, setupAccess, SWARM } from "./owner";
import { T } from "./helpers";

beforeEach(async () => {
  await setupAccess();
});

describe("B3 Swarm PWA on the owner host (Workers static assets)", () => {
  it("serves the shell, manifest and service worker only after Access verification", async () => {
    const jwt = { "cf-access-jwt-assertion": await ownerJwt() };
    const shell = await at(SWARM, "/", { headers: jwt });
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain('<link rel="manifest" href="/manifest.webmanifest"');
    expect(shell.headers.get("cache-control")).toBe("no-cache");
    expect(shell.headers.get("content-security-policy")).toContain(`connect-src 'self' wss://${SWARM}`);
    const deep = await at(SWARM, "/some/spa/route", { headers: jwt }); // SPA fallback
    expect(await deep.text()).toContain('<div id="app"></div>');
    const sw = await at(SWARM, "/sw.js", { headers: jwt });
    expect(sw.status).toBe(200);
    const swText = await sw.text();
    expect(swText).toContain('url.pathname.startsWith("/api/")'); // never caches API/live responses
    expect(sw.headers.get("cache-control")).toBe("no-cache");
    expect((await at(SWARM, "/manifest.webmanifest", { headers: jwt })).status).toBe(200);
    for (const p of ["/", "/sw.js", "/manifest.webmanifest", "/assets/x.js"]) expect((await at(SWARM, p)).status, p).toBe(401);
  });

  it("the agent host never serves the PWA; it keeps the break-glass token page", async () => {
    const r = await at(AGENT_HOST, "/");
    expect(await r.text()).toContain('const CFG={"mode":"token","who":""}');
    expect((await at(AGENT_HOST, "/sw.js")).status).toBe(404);
  });

  it("agent surfaces are not served on the owner host", async () => {
    const jwt = { "cf-access-jwt-assertion": await ownerJwt() };
    for (const p of ["/mcp", "/mcp/k/abc", "/v1/signal", "/v1/onboard/redeem", "/v1/onboard/heartbeat"]) {
      expect((await at(SWARM, p, { method: "POST", headers: jwt })).status, p).toBe(404);
    }
  });

  it("bootstrap gives the app everything for first paint, with the owner's own unread counts", async () => {
    const { owner } = await import("./owner");
    const { post } = await import("./helpers");
    await post(T.dot, { room_id: "ch:all", body: "hello owner" });
    const b = (await owner("/api/bootstrap")).data;
    expect(b.me.email).toBe("owner@example.com");
    expect(b.agents.map((a: { agent_id: string }) => a.agent_id)).toEqual(["dot", "duet", "muse", "gemini"]);
    const all = b.rooms.find((r: { room_id: string }) => r.room_id === "ch:all");
    expect(all.unread).toBe(1);
    expect(all.last.body).toBe("hello owner");
    expect(b.push).toMatchObject({ configured: true });
    expect(b.last_event_seq).toBeGreaterThan(0);
    await owner("/api/rooms/ch%3Aall/read", { method: "POST", json: { seq: all.max_seq } });
    expect((await owner("/api/bootstrap")).data.rooms.find((r: { room_id: string }) => r.room_id === "ch:all").unread).toBe(0);
  });
});

describe("B5 rename: mesh-admin 301-redirects to Swarm for a month", () => {
  it("301s every path to the same path on the new host, then 410 after the cut-off", async () => {
    const r = await at(LEGACY, "/api/agents?x=1");
    expect(r.status).toBe(301);
    expect(r.headers.get("location")).toBe(`https://${SWARM}/api/agents?x=1`);
    expect((await at(LEGACY, "/")).headers.get("location")).toBe(`https://${SWARM}/`);
    const later = { ...OWNER_ENV, LEGACY_REDIRECT_UNTIL: "2020-01-01" } as unknown as Env;
    expect((await at(LEGACY, "/", {}, later)).status).toBe(410);
  });

  it("the agent host is unaffected by the rename", async () => {
    expect((await at(AGENT_HOST, "/healthz")).status).toBe(200);
    expect((await agent("/v1/signal", { key: T.muse })).status).toBe(204);
    expect(env).toBeTruthy();
  });
});
