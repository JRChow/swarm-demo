/**
 * Worker bindings. Per-agent settings are dynamic (see src/agents.ts):
 * TOKEN_<ID>, PR_<ID>, WAKE_<ID>, ACK_TIMEOUT_<ID> — read by name, so no field is needed here.
 */
export interface Env {
  DB: D1Database;
  AGENTS?: string;
  ADMIN_TOKEN?: string;
  GITHUB_PAT?: string;
  GITHUB_REPO?: string;
  ACK_TIMEOUT_SEC?: string;
  // Owner dashboard via Cloudflare Access (all optional; unset => Access path fails closed).
  DASHBOARD_HOST?: string; // e.g. "mesh-admin.example.com": the Access-protected hostname
  ACCESS_TEAM_DOMAIN?: string; // e.g. "myteam.cloudflareaccess.com"
  ACCESS_AUD?: string; // Access application AUD tag
  OWNER_EMAILS?: string; // comma list of allowed Google accounts
  // v0.4 Swarm
  LIVE?: DurableObjectNamespace; // Live DO (WebSocket fan-out of the D1 outbox)
  ASSETS?: Fetcher; // PWA static assets (web/dist)
  AGENT_BASE_URL?: string; // public agent host (workers.dev), used in onboarding prompts
  LEGACY_DASHBOARD_HOSTS?: string; // old dashboard hostnames that 301 to DASHBOARD_HOST
  LEGACY_REDIRECT_UNTIL?: string; // ISO date; after it, legacy hosts return 410
  VAPID_PUBLIC_KEY?: string; // secret (base64url raw P-256 point)
  VAPID_PRIVATE_KEY?: string; // secret (base64url raw P-256 scalar)
  VAPID_SUBJECT?: string; // https:// URL or mailto:
}

export type AgentId = string;
export const HUMAN_ID = "owner";
