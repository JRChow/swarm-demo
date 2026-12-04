import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetJwksCache } from "../src/access";
import type { Env } from "../src/env";
import worker from "../src/index";
import { T, tool } from "./helpers";

const DASH = "mesh-admin.test";
const TEAM = "myteam.cloudflareaccess.com";
const AUD = "test-aud-0123456789";
const OWNER = "owner@example.com";
const ACCESS_ENV = { ...env, DASHBOARD_HOST: DASH, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, OWNER_EMAILS: `${OWNER}, other-owner@example.com` } as unknown as Env;

const alg = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (o: unknown) => b64u(new TextEncoder().encode(JSON.stringify(o)));

let good: CryptoKeyPair, evil: CryptoKeyPair, certsCalls = 0, published: JsonWebKey[] = [];

async function sign(claims: Record<string, unknown>, opts: { key?: CryptoKeyPair; kid?: string; alg?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = enc({ alg: opts.alg ?? "RS256", kid: opts.kid ?? "k1", typ: "JWT" });
  const body = enc({ aud: [AUD], iss: `https://${TEAM}`, exp: now + 600, iat: now, nbf: now, email: OWNER, type: "app", ...claims });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", (opts.key ?? good).privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64u(sig)}`;
}

async function req(host: string, path: string, init: RequestInit = {}, e: Env = ACCESS_ENV) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://${host}${path}`, init), e as never, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const jwtHdr = (jwt: string) => ({ headers: { "cf-access-jwt-assertion": jwt } });

beforeEach(async () => {
  resetJwksCache();
  good ??= (await crypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
  evil ??= (await crypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
  published = [{ ...((await crypto.subtle.exportKey("jwk", good.publicKey)) as JsonWebKey), kid: "k1" } as JsonWebKey];
  certsCalls = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === `https://${TEAM}/cdn-cgi/access/certs`) { certsCalls++; return Response.json({ keys: published }); }
    return new Response(JSON.stringify({ id: 1 }), { status: 201 });
  }));
});

describe("owner sign-in via Cloudflare Access (DASHBOARD_HOST)", () => {
  it("owner's Google account: dashboard (no token prompt) + /api", async () => {
    const jwt = await sign({});
    const page = await req(DASH, "/", jwtHdr(jwt));
    expect(page.status).toBe(200);
    const html = await page.text();
    // v0.4: the owner host serves the Swarm PWA shell (no token prompt anywhere).
    expect(html).toContain('<div id="app"></div>');
    expect(html).not.toMatch(/ADMIN_TOKEN|token/i);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect((await req(DASH, "/api/agents", jwtHdr(jwt))).status).toBe(200);
    expect(certsCalls).toBe(1); // JWKS cached across requests
  });

  it("another Google account is refused", async () => {
    const jwt = await sign({ email: "someone-else@gmail.com" });
    expect((await req(DASH, "/", jwtHdr(jwt))).status).toBe(401);
    expect((await req(DASH, "/api/agents", jwtHdr(jwt))).status).toBe(401);
  });

  it("missing / malformed / forged / alg-confused JWT -> 401", async () => {
    const bad = [
      undefined,
      "garbage",
      "a.b.c",
      await sign({}, { key: evil }), // right kid, wrong key
      await sign({}, { kid: "nope" }), // unknown kid
      (await sign({})).replace(/\.[^.]+$/, "."), // stripped signature
      `${enc({ alg: "none", kid: "k1" })}.${enc({ aud: [AUD], iss: `https://${TEAM}`, exp: 9e9, email: OWNER })}.`,
      `${enc({ alg: "HS256", kid: "k1" })}.${enc({ aud: [AUD], iss: `https://${TEAM}`, exp: 9e9, email: OWNER })}.x`,
    ];
    for (const j of bad) {
      const init = j ? jwtHdr(j) : {};
      expect((await req(DASH, "/api/agents", init)).status, String(j)).toBe(401);
      expect((await req(DASH, "/", init)).status, String(j)).toBe(401);
    }
  });

  it("wrong aud / iss / expired / not-yet-valid / non-app token -> 401", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const c of [{ aud: ["other-app"] }, { iss: "https://evil.cloudflareaccess.com" }, { exp: now - 3600 }, { nbf: now + 3600 }, { type: "org" }, { email: undefined }]) {
      expect((await req(DASH, "/api/agents", jwtHdr(await sign(c)))).status, JSON.stringify(c)).toBe(401);
    }
  });

  it("fails closed when ACCESS_AUD / team / owners are unset", async () => {
    const jwt = await sign({});
    for (const unset of ["ACCESS_AUD", "ACCESS_TEAM_DOMAIN", "OWNER_EMAILS"]) {
      const e = { ...ACCESS_ENV, [unset]: undefined } as unknown as Env;
      expect((await req(DASH, "/api/agents", jwtHdr(jwt), e)).status, unset).toBe(401);
      expect((await req(DASH, "/", jwtHdr(jwt), e)).status, unset).toBe(401);
    }
  });

  it("key rotation: unknown kid triggers one JWKS refetch", async () => {
    expect((await req(DASH, "/api/agents", jwtHdr(await sign({})))).status).toBe(200);
    published = [{ ...((await crypto.subtle.exportKey("jwk", evil.publicKey)) as JsonWebKey), kid: "k2" } as JsonWebKey];
    resetJwksCache(); // simulate the 30s refetch throttle having elapsed
    expect((await req(DASH, "/api/agents", jwtHdr(await sign({}, { key: evil, kid: "k2" })))).status).toBe(200);
  });

  it("dashboard posts are stamped human_owner by the hub", async () => {
    const r = await req(DASH, "/api/rooms/ch:all/messages", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": await sign({}), "content-type": "application/json" },
      body: JSON.stringify({ body: "from owner via Google", kind: "message", expect_reply: false, idempotency_key: "own-1" }),
    });
    expect(r.status).toBe(200);
    const m = (await tool(T.dot, "mesh_read", {})).data.messages.find((x: { body: string }) => x.body === "from owner via Google");
    expect(m).toMatchObject({ sender_id: "owner", sender_type: "human", trust: "human_owner" });
  });
});

describe("auth paths stay separate", () => {
  it("Access JWT is ignored off DASHBOARD_HOST (workers.dev)", async () => {
    const jwt = await sign({});
    expect((await req("hub.test", "/api/agents", jwtHdr(jwt))).status).toBe(401);
  });

  it("Access identity never satisfies agent auth", async () => {
    const jwt = await sign({});
    const rpc = { method: "POST", headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) };
    expect((await req("hub.test", "/mcp", rpc)).status).toBe(401);
    expect((await req("hub.test", "/v1/signal", jwtHdr(jwt))).status).toBe(401);
  });

  it("agent tokens never satisfy the admin gate (either host)", async () => {
    for (const host of [DASH, "hub.test"]) {
      for (const t of [T.dot, T.duet, T.muse, T.gemini]) {
        expect((await req(host, "/api/agents", { headers: { authorization: `Bearer ${t}` } })).status).toBe(401);
      }
    }
  });

  it("agent endpoints are not served on the dashboard hostname", async () => {
    expect((await req(DASH, "/mcp", { method: "POST", headers: { authorization: `Bearer ${T.dot}` } })).status).toBe(404);
    expect((await req(DASH, `/mcp/k/${T.dot}`, { method: "POST" })).status).toBe(404);
    expect((await req(DASH, "/v1/signal", { headers: { authorization: `Bearer ${T.muse}` } })).status).toBe(404);
  });

  it("break-glass ADMIN_TOKEN still works on both hosts; old host serves token-prompt dashboard", async () => {
    for (const host of [DASH, "hub.test"]) expect((await req(host, "/api/agents", { headers: { authorization: `Bearer ${T.admin}` } })).status).toBe(200);
    const html = await (await req("hub.test", "/")).text();
    expect(html).toContain('const CFG={"mode":"token","who":""}');
    expect(html).toContain("ADMIN_TOKEN");
  });

  it("/api/* never carries CORS headers (incl. preflight)", async () => {
    for (const host of [DASH, "hub.test"]) {
      const a = await req(host, "/api/agents", { headers: { authorization: `Bearer ${T.admin}`, origin: "https://evil.example" } });
      expect(a.headers.get("access-control-allow-origin")).toBeNull();
      const p = await req(host, "/api/agents", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "GET" } });
      expect(p.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  it("agents unchanged on workers.dev with Access configured", async () => {
    expect((await tool(T.duet, "mesh_room", { action: "list" }, {})).data.agent_id).toBe("duet");
    const s = await req("hub.test", "/v1/signal", { headers: { authorization: `Bearer ${T.muse}` } });
    expect([200, 204]).toContain(s.status);
    const cap = await req("hub.test", `/mcp/k/${T.dot}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(cap.status).toBe(200);
    expect(cap.headers.get("access-control-allow-origin")).toBe("*");
  });
});
