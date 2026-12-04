/**
 * Cloudflare Access owner identity for the admin dashboard.
 *
 * Only active on DASHBOARD_HOST (a hostname fronted by an Access app). Verifies the
 * `Cf-Access-Jwt-Assertion` header Access injects: RS256 signature against the team's
 * cached JWKS, `aud` == ACCESS_AUD, `iss` == https://<ACCESS_TEAM_DOMAIN>, `exp`/`nbf`,
 * and `email` in OWNER_EMAILS. Fails closed: any missing config or check -> null.
 *
 * This identity is ONLY ever consulted for /api/* and "/" (admin). It never feeds
 * agentForToken(), and agent tokens never satisfy it.
 */
import type { Env } from "./env";

export interface OwnerIdentity {
  email: string;
  via: "access";
}

const SKEW_SEC = 60;
const JWKS_TTL_MS = 60 * 60 * 1000;
const MIN_REFETCH_MS = 30 * 1000;

interface Jwk extends JsonWebKey {
  kid?: string;
}
interface JwksEntry {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}
const jwksCache = new Map<string, JwksEntry>();

/** Tests only. */
export function resetJwksCache(): void {
  jwksCache.clear();
}

/** "team.cloudflareaccess.com" | "https://team.cloudflareaccess.com/" -> "team.cloudflareaccess.com" */
export function teamHost(raw: string | undefined): string | null {
  if (!raw) return null;
  const h = raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  return /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(h) ? h : null;
}

export function ownerEmails(env: Env): string[] {
  return (env.OWNER_EMAILS ?? "")
    .split(/[\s,]+/)
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes("@"));
}

/** Is this request addressed to the Access-fronted dashboard hostname? */
export function isDashboardHost(req: Request, env: Env): boolean {
  const want = env.DASHBOARD_HOST?.trim().toLowerCase();
  return !!want && new URL(req.url).hostname.toLowerCase() === want;
}

function b64urlBytes(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}
function b64urlJson<T>(s: string): T {
  return JSON.parse(new TextDecoder().decode(b64urlBytes(s))) as T;
}

async function loadKeys(team: string, force: boolean): Promise<Map<string, CryptoKey>> {
  const now = Date.now();
  const hit = jwksCache.get(team);
  if (hit && !force && now - hit.fetchedAt < JWKS_TTL_MS) return hit.keys;
  if (hit && force && now - hit.fetchedAt < MIN_REFETCH_MS) return hit.keys; // throttle kid-miss refetches
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`jwks ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const k of body.keys ?? []) {
    if (!k.kid || k.kty !== "RSA") continue;
    keys.set(
      k.kid,
      await crypto.subtle.importKey("jwk", { kty: k.kty, n: k.n, e: k.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]),
    );
  }
  jwksCache.set(team, { keys, fetchedAt: now });
  return keys;
}

interface Claims {
  aud?: string | string[];
  iss?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
  email?: string;
  type?: string;
}

/** Returns the verified owner, or null (fail closed) with a reason for logging. */
export async function verifyAccess(req: Request, env: Env, nowMs = Date.now()): Promise<{ owner: OwnerIdentity | null; reason?: string }> {
  const aud = env.ACCESS_AUD?.trim();
  const team = teamHost(env.ACCESS_TEAM_DOMAIN);
  const owners = ownerEmails(env);
  if (!aud || !team || owners.length === 0) return { owner: null, reason: "access not configured" };

  const jwt = req.headers.get("cf-access-jwt-assertion");
  if (!jwt) return { owner: null, reason: "no assertion" };
  const parts = jwt.split(".");
  if (parts.length !== 3) return { owner: null, reason: "malformed" };

  try {
    const header = b64urlJson<{ alg?: string; kid?: string }>(parts[0]);
    if (header.alg !== "RS256" || !header.kid) return { owner: null, reason: "bad alg/kid" };

    let keys = await loadKeys(team, false);
    if (!keys.has(header.kid)) keys = await loadKeys(team, true); // key rotation
    const key = keys.get(header.kid);
    if (!key) return { owner: null, reason: "unknown kid" };

    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return { owner: null, reason: "bad signature" };

    const c = b64urlJson<Claims>(parts[1]);
    const now = Math.floor(nowMs / 1000);
    const auds = Array.isArray(c.aud) ? c.aud : c.aud ? [c.aud] : [];
    if (!auds.includes(aud)) return { owner: null, reason: "aud" };
    if (c.iss !== `https://${team}`) return { owner: null, reason: "iss" };
    if (typeof c.exp !== "number" || c.exp + SKEW_SEC < now) return { owner: null, reason: "expired" };
    if (typeof c.nbf === "number" && c.nbf - SKEW_SEC > now) return { owner: null, reason: "nbf" };
    if (c.type && c.type !== "app") return { owner: null, reason: "not an app token" }; // service tokens / org tokens
    const email = (c.email ?? "").toLowerCase();
    if (!email || !owners.includes(email)) return { owner: null, reason: "not an owner" };
    return { owner: { email, via: "access" } };
  } catch (e) {
    return { owner: null, reason: `verify error: ${(e as Error).message}` };
  }
}
