import { type CallExtras, parseUsage, pruneActivity, recordCall, sweepAgents } from "./status";
import { isDashboardHost, verifyAccess } from "./access";
import { activeAssistants, addressableIds, agentIds, setKnownAgents, syncAllRoom } from "./agents";
import { handleApi } from "./api";
import { isAdmin, presentedToken, resolveAgent } from "./auth";
import { retrySweep } from "./cron";
import type { Env } from "./env";
import { eventWrites, pokeLive } from "./events";
import { corsPreflight, handleMcp, withCors } from "./mcp";
import * as onboard from "./onboard";
import { signal } from "./signal";
import { dashboardHtml, type DashboardMode } from "./ui";
import { json } from "./util";
import { WakeRouter } from "./wake/router";

export { Live } from "./live";

const VERSION = "0.5.0"; // not exported: Wrangler rejects non-handler exports from the entry module in local dev

const DASH_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
};

function serveDashboard(mode: DashboardMode, who = ""): Response {
  return new Response(dashboardHtml(mode, who), { headers: DASH_HEADERS });
}

/**
 * Admin gate for /api/*. Two independent paths, neither related to agent tokens:
 *  - break-glass: Bearer ADMIN_TOKEN (isAdmin compares ONLY against ADMIN_TOKEN), any hostname;
 *  - owner identity: a verified Cloudflare Access JWT, accepted ONLY on DASHBOARD_HOST.
 * Returns who is acting ("break-glass" or the owner's email), or null.
 */
async function adminIdentity(req: Request, env: Env, onDashHost: boolean): Promise<string | null> {
  if (await isAdmin(env, presentedToken(req))) return "break-glass";
  if (!onDashHost) return null;
  const { owner, reason } = await verifyAccess(req, env);
  if (!owner) console.warn(`[access] denied: ${reason}`);
  return owner?.email ?? null;
}

function unauthorized(): Response {
  return json({ error: "ERR_UNAUTHORIZED", message: "missing or invalid token" }, 401, { "www-authenticate": 'Bearer realm="agent-mesh-hub"' });
}

function signInRequired(): Response {
  return new Response("Sign-in required. Reload this page to sign in with Google.", {
    status: 401,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Old dashboard hostnames: 301 to the new one until LEGACY_REDIRECT_UNTIL, then 410. */
function legacyRedirect(req: Request, env: Env, now = Date.now()): Response | null {
  const host = new URL(req.url).hostname.toLowerCase();
  const legacy = (env.LEGACY_DASHBOARD_HOSTS ?? "").split(/[\s,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (!legacy.includes(host) || !env.DASHBOARD_HOST) return null;
  const until = Date.parse(env.LEGACY_REDIRECT_UNTIL ?? "");
  if (Number.isFinite(until) && now > until) {
    return new Response(`This address has moved to https://${env.DASHBOARD_HOST}/`, { status: 410, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  const u = new URL(req.url);
  return new Response(null, { status: 301, headers: { location: `https://${env.DASHBOARD_HOST}${u.pathname}${u.search}`, "cache-control": "no-store" } });
}

function appHeaders(res: Response, host: string, path: string): Response {
  const h = new Headers(res.headers);
  h.set("x-frame-options", "DENY");
  h.set("referrer-policy", "no-referrer");
  h.set("x-content-type-options", "nosniff");
  h.set(
    "content-security-policy",
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss://${host}; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  );
  const ct = h.get("content-type") ?? "";
  if (path === "/sw.js") h.set("service-worker-allowed", "/");
  if (ct.includes("text/html") || path === "/sw.js" || path.endsWith(".webmanifest")) h.set("cache-control", "no-cache");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const ids = agentIds(env);
  const assistants = await activeAssistants(env.DB);
  setKnownAgents(addressableIds(env, assistants));
  await syncAllRoom(env.DB, ids).catch((e) => console.warn("[agents] ch:all sync failed", e));
  const router = WakeRouter.fromEnv(env, undefined, assistants);
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);

  const moved = legacyRedirect(req, env);
  if (moved) return moved;

  // --- Owner app hostname (behind Cloudflare Access): owner surfaces only ---
  if (isDashboardHost(req, env)) {
    if (path === "/healthz") return json({ ok: true, service: "agent-mesh-hub", version: VERSION });
    if (path.startsWith("/api/")) {
      const who = await adminIdentity(req, env, true);
      if (!who) return unauthorized();
      return handleApi(req, env, router, waitUntil, { ownerHost: true, who, version: VERSION });
    }
    if (path === "/live") {
      // Live updates: the owner's Access JWT is verified BEFORE the WebSocket upgrade (no break-glass here).
      const { owner, reason } = await verifyAccess(req, env);
      if (!owner) {
        console.warn(`[access] live denied: ${reason}`);
        return unauthorized();
      }
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "ERR_UPGRADE", message: "WebSocket upgrade required" }, 426);
      if (!env.LIVE) return json({ error: "ERR_UNAVAILABLE" }, 503);
      return env.LIVE.get(env.LIVE.idFromName("live")).fetch(req);
    }
    // Agent endpoints (/mcp, /mcp/k/*, /v1/*) are deliberately not served here.
    if (path === "/mcp" || path.startsWith("/mcp/") || path.startsWith("/v1/")) return json({ error: "ERR_NOT_FOUND" }, 404);
    if (req.method === "GET" || req.method === "HEAD") {
      const { owner, reason } = await verifyAccess(req, env);
      if (!owner) {
        console.warn(`[access] app denied: ${reason}`);
        return signInRequired();
      }
      if (!env.ASSETS) return serveDashboard("access", owner.email);
      return appHeaders(await env.ASSETS.fetch(req), url.hostname, path);
    }
    return json({ error: "ERR_NOT_FOUND" }, 404);
  }

  // --- Agent host (workers.dev, outside Cloudflare Access) ---

  // Invite redeem: POST-only, the invite only ever travels in the request body.
  if (path === "/v1/onboard/redeem") return onboard.redeem(req, env);
  if (path === "/v1/onboard/heartbeat") {
    if (req.method !== "POST") return json({ error: "ERR_METHOD", message: "POST only" }, 405, { allow: "POST" });
    const who = await resolveAgent(env, presentedToken(req));
    if (!who) return unauthorized();
    const extras = await heartbeatExtras(req.clone());
    waitUntil(recordCall(env, who.id, "heartbeat", extras).catch((e) => console.error("[status]", e)));
    return onboard.heartbeat(req, env, who);
  }
  // General heartbeat for any authenticated agent: contact + optional run signal + optional usage self-report.
  if (path === "/v1/heartbeat") {
    if (req.method !== "POST") return json({ error: "ERR_METHOD", message: "POST only" }, 405, { allow: "POST" });
    const who = await resolveAgent(env, presentedToken(req));
    if (!who) return unauthorized();
    const extras = await heartbeatExtras(req);
    const state = await recordCall(env, who.id, "heartbeat", extras);
    return json({ ok: true, agent_id: who.id, state, usage_recorded: !!extras.usage }, 200, { "cache-control": "no-store" });
  }

  // --- MCP (Streamable HTTP) ---
  const cap = /^\/mcp\/k\/([^/]+)\/?$/.exec(path);
  if (path === "/mcp" || path === "/mcp/" || cap) {
    if (req.method === "OPTIONS") return corsPreflight();
    const token = cap ? decodeURIComponent(cap[1]) : presentedToken(req);
    const who = await resolveAgent(env, token);
    if (!who) return withCors(unauthorized());
    if (req.method === "POST") {
      const via = await req
        .clone()
        .json()
        .then((b) => {
          const m = b as { method?: string; params?: { name?: string } };
          return m.method === "tools/call" ? (m.params?.name ?? "tools/call") : (m.method ?? "mcp");
        })
        .catch(() => "mcp");
      // Recorded after the call so its own effects (a claim, a close) are reflected in the agent's state.
      const res = await handleMcp(req, { env, agent: who.id, scope: who.scope, assistant: who.assistant, router, waitUntil });
      waitUntil(recordCall(env, who.id, via).catch((e) => console.error("[status]", e)));
      return withCors(res);
    }
    return withCors(await handleMcp(req, { env, agent: who.id, scope: who.scope, assistant: who.assistant, router, waitUntil }));
  }

  // --- Pull doorbell ---
  if (path === "/v1/signal") {
    if (req.method === "OPTIONS") return corsPreflight();
    if (req.method !== "GET") return json({ error: "ERR_METHOD" }, 405, { allow: "GET" });
    const who = await resolveAgent(env, presentedToken(req));
    if (!who) return unauthorized();
    const res = await signal(env.DB, who.id);
    waitUntil(recordCall(env, who.id, "signal").catch((e) => console.error("[status]", e)));
    return res;
  }

  // --- Admin API (break-glass ADMIN_TOKEN only on this host) ---
  if (path.startsWith("/api/")) {
    const who = await adminIdentity(req, env, false);
    if (!who) return unauthorized();
    return handleApi(req, env, router, waitUntil, { ownerHost: false, who, version: VERSION });
  }

  if (path === "/healthz") return json({ ok: true, service: "agent-mesh-hub", version: VERSION });

  // Break-glass dashboard (token prompt) on every non-Access hostname.
  if (path === "/" && req.method === "GET") return serveDashboard("token");
  return json({ error: "ERR_NOT_FOUND" }, 404);
}

/** Optional heartbeat fields: {working?: boolean, usage?: {...}}. Anything malformed is ignored. */
async function heartbeatExtras(req: Request): Promise<CallExtras> {
  try {
    const b = (await req.json()) as { working?: unknown; usage?: unknown };
    return { working: typeof b.working === "boolean" ? b.working : undefined, usage: parseUsage(b.usage, Date.now()) };
  } catch {
    return {};
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const before = eventWrites();
    const res = await route(req, env, ctx);
    // Something committed outbox events: nudge Live (best effort; Live catches up on its own).
    if (eventWrites() !== before) ctx.waitUntil(pokeLive(env));
    return res;
  },

  async scheduled(_ctrl: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const assistants = await activeAssistants(env.DB);
    setKnownAgents(addressableIds(env, assistants));
    ctx.waitUntil(
      (async () => {
        await retrySweep(env, WakeRouter.fromEnv(env, undefined, assistants));
        await sweepAgents(env).catch((e) => console.error("[cron] agent sweep", e));
        await pruneActivity(env.DB).catch(() => {});
        await env.DB.prepare("DELETE FROM events WHERE created_at < ?").bind(Date.now() - 30 * 86400_000).run().catch(() => {});
        await env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(Math.floor(Date.now() / 1000) - 7200).run().catch(() => {});
        await pokeLive(env); // catch-up tick: pushes/fan-out even if a poke was lost
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
