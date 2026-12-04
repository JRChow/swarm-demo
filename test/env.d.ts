declare module "*.sql?raw" {
  const s: string;
  export default s;
}
declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    TOKEN_DOT: string;
    TOKEN_DUET: string;
    TOKEN_MUSE: string;
    TOKEN_GEMINI: string;
    ADMIN_TOKEN: string;
    GITHUB_PAT: string;
    GITHUB_REPO: string;
    PR_DUET: string;
    PR_DOT: string;
    PR_GEMINI: string;
    ACK_TIMEOUT_SEC: string;
    VAPID_PUBLIC_KEY: string;
    VAPID_PRIVATE_KEY: string;
    LIVE: DurableObjectNamespace;
  }
}
declare module "*.toml?raw" {
  const s: string;
  export default s;
}
