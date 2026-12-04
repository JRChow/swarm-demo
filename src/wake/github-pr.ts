import type { WakeAdapter, WakeResult, WakeTarget } from "./types";

export interface GithubPrConfig {
  token?: string;
  repo?: string; // "owner/name"
  pr?: string; // PR number for THIS agent only (never shared)
  fetchImpl?: typeof fetch;
}

const API = "https://api.github.com";

/**
 * Permanent-PR doorbell: posts a 1-line, content-free pointer comment on the
 * agent's own PR, and deletes it again on ack so the PR stays open and clean.
 */
export class GithubPrAdapter implements WakeAdapter {
  readonly name = "github-pr";
  constructor(private cfg: GithubPrConfig) {}

  private headers(): HeadersInit {
    return {
      authorization: `Bearer ${this.cfg.token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "agent-mesh-hub",
      "content-type": "application/json",
    };
  }

  // Never call fetch as a method of this object: Workers throws "Illegal invocation".
  private f(input: string, init: RequestInit): Promise<Response> {
    const impl = this.cfg.fetchImpl ?? fetch;
    return impl(input, init);
  }

  async wake(t: WakeTarget): Promise<WakeResult> {
    const { token, repo, pr } = this.cfg;
    if (!token || !repo || !pr || !/^\d+$/.test(pr)) {
      return { ok: false, skipped: true, error: `github-pr not configured for ${t.agent_id} (need GITHUB_PAT, GITHUB_REPO, PR_${t.agent_id.toUpperCase()})` };
    }
    const body = `wake:${t.agent_id} room=${t.room_id} seq=${t.seq} msg=${t.msg_id}`;
    const res = await this.f(`${API}/repos/${repo}/issues/${pr}/comments`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ body }),
    });
    if (!res.ok) return { ok: false, error: `github ${res.status}` };
    const data = (await res.json()) as { id?: number };
    return { ok: true, external_ref: data.id != null ? String(data.id) : undefined };
  }

  async cleanup(externalRef: string): Promise<void> {
    const { token, repo } = this.cfg;
    if (!token || !repo || !/^\d+$/.test(externalRef)) return;
    const res = await this.f(`${API}/repos/${repo}/issues/comments/${externalRef}`, {
      method: "DELETE",
      headers: this.headers(),
    });
    // 404 = already gone; fine.
    if (!res.ok && res.status !== 404) throw new Error(`github delete ${res.status}`);
  }
}
