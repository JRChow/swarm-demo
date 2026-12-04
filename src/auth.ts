import { loadAgents } from "./agents";
import type { AgentId, Env } from "./env";

const enc = new TextEncoder();

async function digest(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", enc.encode(s));
}

/** Constant-time string equality (hash both sides so lengths never leak). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([digest(a), digest(b)]);
  return crypto.subtle.timingSafeEqual(da, db);
}

/** Resolve a presented token to an agent id. Checks every agent (no early exit). */
export async function agentForToken(env: Env, token: string | null | undefined): Promise<AgentId | null> {
  if (!token) return null;
  let found: AgentId | null = null;
  for (const { id: agent, token: expected } of loadAgents(env)) {
    // Unset / too-short tokens can never authenticate.
    const ok = !!expected && expected.length >= 16 && (await safeEqual(token, expected));
    if (ok && !found) found = agent;
  }
  return found;
}

export type Scope = "full" | "onboarding";
export interface AgentIdentity {
  id: AgentId;
  scope: Scope;
  /** true for invited assistants (D1 registry), false for config agents (TOKEN_<ID>). */
  assistant: boolean;
}

export const ASSISTANT_KEY_PREFIX = "swk_";

export async function sha256Hex(s: string): Promise<string> {
  return [...new Uint8Array(await digest(s))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Config agents first (unchanged path), then invited assistants by SHA-256 of their key.
 * Pending assistants get scope "onboarding" (their own onboard:<id> room only).
 */
export async function resolveAgent(env: Env, token: string | null | undefined): Promise<AgentIdentity | null> {
  const cfg = await agentForToken(env, token);
  if (cfg) return { id: cfg, scope: "full", assistant: false };
  if (!token || !token.startsWith(ASSISTANT_KEY_PREFIX) || token.length < 40 || token.length > 200) return null;
  let row: { agent_id: string; status: string } | null = null;
  try {
    row = await env.DB.prepare("SELECT agent_id, status FROM assistants WHERE key_hash=? AND status IN ('pending','approved')")
      .bind(await sha256Hex(token))
      .first<{ agent_id: string; status: string }>();
  } catch {
    return null;
  }
  if (!row) return null;
  return { id: row.agent_id, scope: row.status === "approved" ? "full" : "onboarding", assistant: true };
}

export async function isAdmin(env: Env, token: string | null | undefined): Promise<boolean> {
  if (!token || !env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 16) return false;
  return safeEqual(token, env.ADMIN_TOKEN);
}

/** Extract a bearer token from `Authorization: Bearer` or `x-api-key`. */
export function presentedToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  return req.headers.get("x-api-key")?.trim() || null;
}
