/** Owner-host test harness: a signed Cloudflare Access JWT + requests to the Swarm host. */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { vi } from "vitest";
import { resetJwksCache } from "../src/access";
import type { Env } from "../src/env";
import worker from "../src/index";

export const SWARM = "swarm.test";
export const LEGACY = "mesh-admin.test";
export const AGENT_HOST = "hub.test";
const TEAM = "myteam.cloudflareaccess.com";
const AUD = "swarm-aud-0123456789";
export const OWNER = "owner@example.com";

export const OWNER_ENV = {
  ...env,
  DASHBOARD_HOST: SWARM,
  LEGACY_DASHBOARD_HOSTS: LEGACY,
  LEGACY_REDIRECT_UNTIL: "2099-01-01",
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  OWNER_EMAILS: OWNER,
  AGENT_BASE_URL: "https://hub.test",
} as unknown as Env;

const alg = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (o: unknown) => b64u(new TextEncoder().encode(JSON.stringify(o)));
let keys: CryptoKeyPair | undefined;
let jwk: JsonWebKey | undefined;

export type FetchHook = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;

/** Install a fetch stub that serves the Access JWKS (and lets a test answer anything else). */
export async function setupAccess(hook?: FetchHook) {
  resetJwksCache();
  keys ??= (await crypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
  jwk ??= { ...((await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey), kid: "k1" } as JsonWebKey;
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `https://${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
      calls.push({ url, init });
      const r = await hook?.(url, init);
      if (r) return r;
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ id: 1000 + calls.length }), { status: 201 });
    }),
  );
  return calls;
}

export async function ownerJwt(claims: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = enc({ aud: [AUD], iss: `https://${TEAM}`, exp: now + 600, iat: now, nbf: now, email: OWNER, type: "app", ...claims });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys!.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64u(sig)}`;
}

export async function at(host: string, path: string, init: RequestInit = {}, e: Env = OWNER_ENV): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://${host}${path}`, init), e as never, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** Owner API call on the Swarm host with a valid Access JWT. */
export async function owner(path: string, init: RequestInit & { json?: unknown } = {}) {
  const { json, ...rest } = init;
  const headers = { "cf-access-jwt-assertion": await ownerJwt(), ...(json !== undefined ? { "content-type": "application/json" } : {}), ...((rest.headers as Record<string, string>) ?? {}) };
  const res = await at(SWARM, path, { ...rest, headers, body: json !== undefined ? JSON.stringify(json) : rest.body });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, data: (await res.json().catch(() => null)) as any, res };
}

/** Agent-host call (workers.dev side) with the owner env (so prompts/URLs match). */
export async function agent(path: string, init: RequestInit & { json?: unknown; key?: string; ip?: string } = {}) {
  const { json, key, ip, ...rest } = init;
  const headers: Record<string, string> = { "cf-connecting-ip": ip ?? "203.0.113.7", ...((rest.headers as Record<string, string>) ?? {}) };
  if (json !== undefined) headers["content-type"] = "application/json";
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await at(AGENT_HOST, path, { ...rest, headers, body: json !== undefined ? JSON.stringify(json) : rest.body });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, data: (await res.json().catch(() => null)) as any, res };
}

let rpcId = 1;
/** MCP tool call against the agent host with an assistant key. */
export async function mcp(key: string, name: string, args: Record<string, unknown> = {}) {
  const res = await at(AGENT_HOST, "/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
  });
  if (res.status !== 200) return { status: res.status, data: null, isError: true };
  const j = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: 200, data: JSON.parse(j.result.content[0].text) as any, isError: !!j.result.isError };
}

/** Pull the invite out of a generated prompt (tests only). */
export function inviteFrom(prompt: string): string {
  return /INVITE \(single use, expires [^)]+\): (swi_[A-Za-z0-9_-]+)/.exec(prompt)![1];
}
export function runIds(prompt: string): [string, string] {
  return [/RUN 1 \(now\)\. This run's id is (\S+)/.exec(prompt)![1], /This run's id is (run2-\S+)/.exec(prompt)![1]];
}
export function nonceFrom(prompt: string): string {
  return /"body":"ping ([A-Za-z0-9_-]+)"/.exec(prompt)![1];
}
