/**
 * Agent registry — fully config-driven, so adding an agent never needs a code change.
 *
 *   AGENTS = "dot,duet,muse,gemini"          (wrangler.toml [vars]; ids: lowercase, a-z0-9_-)
 *   TOKEN_<ID>        secret                 auth token (Bearer, x-api-key, or /mcp/k/<token>)
 *   WAKE_<ID>         "github-pr"|"signal"|"none"   (default: github-pr if PR_<ID> set, else signal)
 *   PR_<ID>           doorbell PR number     (github-pr adapter)
 *   ACK_TIMEOUT_<ID>  seconds                (default ACK_TIMEOUT_SEC, then 120)
 *
 * <ID> is the agent id upper-cased with '-' -> '_' (e.g. grok-2 -> TOKEN_GROK_2).
 * Every registered agent is auto-added to the all-hands room ch:all.
 */
import type { Env } from "./env";

export const DEFAULT_AGENTS = ["dot", "duet", "muse", "gemini"];
const ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export type WakeKind = "github-pr" | "signal" | "none";

export interface AgentDef {
  id: string;
  token?: string;
  wake: WakeKind;
  pr?: string;
  ackTimeoutSec: number;
}

export function envKey(id: string): string {
  return id.toUpperCase().replace(/-/g, "_");
}

function v(env: Env, name: string): string | undefined {
  const x = (env as unknown as Record<string, unknown>)[name];
  return typeof x === "string" && x.trim() ? x.trim() : undefined;
}

export const RESERVED_IDS: ReadonlySet<string> = new Set(["owner", "system", "hub", "all", "admin"]);
export function isValidAgentId(id: string): boolean {
  return ID_RE.test(id) && !RESERVED_IDS.has(id);
}

export function agentIds(env: Env): string[] {
  const raw = v(env, "AGENTS");
  const ids = raw ? raw.split(/[\s,]+/).map((s) => s.toLowerCase()).filter(Boolean) : DEFAULT_AGENTS;
  return [...new Set(ids.filter((id) => isValidAgentId(id)))];
}

export function ackTimeoutSec(env: Env, agent: string): number {
  const n = Number(v(env, `ACK_TIMEOUT_${envKey(agent)}`) ?? v(env, "ACK_TIMEOUT_SEC") ?? 120);
  return Math.max(10, Number.isFinite(n) && n > 0 ? n : 120);
}

export function loadAgents(env: Env): AgentDef[] {
  return agentIds(env).map((id) => {
    const k = envKey(id);
    const pr = v(env, `PR_${k}`);
    const w = v(env, `WAKE_${k}`);
    const wake: WakeKind = w === "github-pr" || w === "signal" || w === "none" ? w : pr ? "github-pr" : "signal";
    return { id, token: v(env, `TOKEN_${k}`), wake, pr, ackTimeoutSec: ackTimeoutSec(env, id) };
  });
}

// ---- per-isolate view used by the data plane (env is constant per deployment) ----
let known: string[] = DEFAULT_AGENTS;
export function setKnownAgents(ids: string[]): void {
  known = ids;
}
export function knownAgents(): readonly string[] {
  return known;
}
export function isAgent(x: string): boolean {
  return known.includes(x);
}

// ---- keep ch:all in sync with the registry (once per isolate per registry) ----
let syncedKey = "";
export async function syncAllRoom(db: D1Database, ids: string[]): Promise<void> {
  const key = ids.join(",");
  if (key === syncedKey) return;
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO rooms (room_id, kind, name, created_by, created_at) VALUES ('ch:all','all','#all','system',0)"),
    ...ids.map((id) => db.prepare("INSERT OR IGNORE INTO room_members (room_id, agent_id) VALUES ('ch:all', ?)").bind(id)),
  ]);
  syncedKey = key;
}
/** Tests only: the DB is wiped between tests. */
export function resetAgentSync(): void {
  syncedKey = "";
  invalidateAssistants();
}

// ---- assistants that joined by invite (D1 registry: members, hashed keys, wake mode) ----
export interface AssistantDef {
  id: string;
  wake: "signal" | "poll";
  status: "pending" | "approved";
}
let asstCache: { at: number; list: AssistantDef[] } | null = null;
const ASST_TTL_MS = 5_000;

/** Pending + approved assistants (revoked ones are gone). Cached briefly per isolate. */
export async function activeAssistants(db: D1Database): Promise<AssistantDef[]> {
  if (asstCache && Date.now() - asstCache.at < ASST_TTL_MS) return asstCache.list;
  let list: AssistantDef[] = [];
  try {
    const r = await db.prepare("SELECT agent_id, wake, status FROM assistants WHERE status IN ('pending','approved') ORDER BY agent_id").all<{ agent_id: string; wake: "signal" | "poll"; status: "pending" | "approved" }>();
    list = r.results.map((x) => ({ id: x.agent_id, wake: x.wake, status: x.status }));
  } catch (e) {
    console.warn(`[agents] assistants table unavailable: ${(e as Error).message}`);
  }
  asstCache = { at: Date.now(), list };
  return list;
}
export function invalidateAssistants(): void {
  asstCache = null;
}

/** Everyone other agents can address: config agents + approved assistants (pending ones stay private). */
export function addressableIds(env: Env, assistants: AssistantDef[]): string[] {
  const base = agentIds(env);
  return [...base, ...assistants.filter((a) => a.status === "approved" && !base.includes(a.id)).map((a) => a.id)];
}
