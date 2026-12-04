import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { vi } from "vitest";
import worker from "../src/index";
import { inWindow, parseWindow } from "../src/window";

/** 09:00 America/Los_Angeles on 2026-06-15 (PDT), inside dot 08-21 and duet 09-22. */
export const WINDOW_OPEN = Date.UTC(2026, 5, 15, 16, 0, 0);
/** Midnight PT that morning, outside those hour windows. Muse is 24h and stays inside. */
export const WINDOW_CLOSED = Date.UTC(2026, 5, 15, 7, 0, 0);
const DUET_WINDOW = parseWindow("hourly 09-22 PT +doorbell")!;
if (!inWindow(DUET_WINDOW, WINDOW_OPEN) || inWindow(DUET_WINDOW, WINDOW_CLOSED)) {
  throw new Error("wake-window test fixtures are not where duet's window says they are");
}

export const T = {
  dot: env.TOKEN_DOT,
  duet: env.TOKEN_DUET,
  muse: env.TOKEN_MUSE,
  gemini: env.TOKEN_GEMINI,
  admin: env.ADMIN_TOKEN,
};

export async function hit(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request("https://hub.test" + path, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

let rpcId = 1;
export async function rpc(token: string | null, method: string, params: unknown = {}, opts: { path?: string; header?: "bearer" | "x-api-key" } = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  if (token && !opts.path) {
    if (opts.header === "x-api-key") headers["x-api-key"] = token;
    else headers.authorization = `Bearer ${token}`;
  }
  return hit(opts.path ?? "/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }) });
}

/** Call an MCP tool; returns parsed JSON payload + isError flag. */
export async function tool(token: string, name: string, args: Record<string, unknown> = {}, opts: { path?: string; header?: "bearer" | "x-api-key" } = {}) {
  const res = await rpc(token, "tools/call", { name, arguments: args }, opts);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  const j = (await res.json()) as { result?: { content: { text: string }[]; isError?: boolean }; error?: unknown };
  if (!j.result) throw new Error("rpc error: " + JSON.stringify(j.error));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { data: JSON.parse(j.result.content[0].text) as any, isError: !!j.result.isError };
}

let k = 0;
export const key = () => `k${Date.now()}-${k++}`;

export async function post(token: string, args: Record<string, unknown>) {
  return tool(token, "mesh_post", { kind: "message", expect_reply: false, idempotency_key: key(), ...args });
}

/** Mock GitHub API: POST comment -> id, DELETE -> 204. */
export function mockGithub() {
  let nextId = 1000;
  const calls: { method: string; url: string; body?: string }[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body as string | undefined });
    if (method === "POST") return new Response(JSON.stringify({ id: nextId++ }), { status: 201 });
    if (method === "DELETE") return new Response(null, { status: 204 });
    return new Response("{}", { status: 200 });
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
}
