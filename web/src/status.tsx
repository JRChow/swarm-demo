import { useEffect, useState } from "preact/hooks";
import type { HealthSummary, WakeCounts } from "../../src/health-types";
import { AGENT_STATES, evaluateWindow, parseWindow, transportOf, usageStaleAfterMs, type WakeWindow } from "../../src/window";
import { activeClaims, api, type Agent, ago, type Task, type Usage } from "./store";

/** Re-render on a clock so "x ago" and next-check times stay current between live events. */
function useNow(ms = 15_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const windows = new Map<string, WakeWindow | null>();
function windowOf(spec: string | null): WakeWindow | null {
  if (!spec) return null;
  if (!windows.has(spec)) {
    try {
      windows.set(spec, parseWindow(spec));
    } catch {
      windows.set(spec, null);
    }
  }
  return windows.get(spec)!;
}

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const since = (t: number | null | undefined) => (t ? (ago(t) === "now" ? "just now" : `${ago(t)} ago`) : "never");
const fmtNum = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : String(n));
const val = (x: number | "unknown" | null) => (x == null ? null : x === "unknown" ? "unknown" : fmtNum(x));

const LABEL = { connected: "Connected", working: "Working", standby: "Standby", late: "Late", unresponsive: "Unresponsive", unknown: "Unknown" } as const;

function UsageLine({ u, w, now }: { u: Usage; w: WakeWindow | null; now: number }) {
  const stale = now - u.reported_at > usageStaleAfterMs(w) ||
    (typeof u.resets_at === "number" && u.resets_at <= now);
  const remaining = !stale && typeof u.used === "number" && Number.isFinite(u.used) &&
    typeof u.cap === "number" && Number.isFinite(u.cap) && u.cap > 0
    ? Math.max(0, 100 * (u.cap - u.used) / u.cap) : null;
  const used = val(u.used);
  const cap = val(u.cap);
  const amount = used && cap ? `${used} / ${cap}` : used ? `${used} used` : cap ? `cap ${cap}` : "amount unknown";
  const kind = u.limit_type === "plan" ? (u.plan ?? "plan") : u.limit_type === "unknown" ? (u.plan ?? "usage") : u.limit_type;
  const reset = u.resets_at === "unknown" ? " · reset unknown" : typeof u.resets_at === "number" ? ` · resets ${u.resets_at - now < 86400_000 ? clock(u.resets_at) : new Date(u.resets_at).toLocaleDateString()}` : "";
  return (
    <div class={`row-s usage ${stale ? "stale" : ""}`}>
      Usage (self-reported; not enforced) · {remaining != null ? `${remaining.toFixed(1)}% remaining` : "remaining not visible"} · {kind}: {amount}
      {reset} · {since(u.reported_at)}
      {stale ? " (stale)" : ""}
    </div>
  );
}

export function useHealthSummary() {
  const [refreshKey, setRefreshKey] = useState(0);
  const [summary, setSummary] = useState<HealthSummary>();
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    const abort = new AbortController();
    setPhase("loading");
    void api<HealthSummary>("/api/health/summary", { signal: abort.signal })
      .then((value) => {
        if (abort.signal.aborted) return;
        setSummary(value);
        setPhase("ready");
      })
      .catch(() => { if (!abort.signal.aborted) setPhase("error"); });
    return () => abort.abort();
  }, [refreshKey]);
  return { summary, phase, refresh: () => setRefreshKey((n) => n + 1) };
}

function wakeLine(w: WakeCounts): string {
  return `${w.dispatches} sent · ${w.queued} queued events · ${w.errors} errors · ${w.skipped} skipped · ${w.retries} retries · ${w.expirations} expired`;
}

export function WakeHealth({ health }: { health: ReturnType<typeof useHealthSummary> }) {
  return (
    <div class="row status-row">
      <div class="row-main">
        <div class="row-t"><span class="name">Wake telemetry</span></div>
        {health.summary && <div class="row-s">{wakeLine(health.summary.totals)}</div>}
        {health.summary && Object.values(health.summary.unattributed).some(Boolean) && <div class="row-s">Not attributed to an agent: {wakeLine(health.summary.unattributed)}</div>}
        {health.summary && <div class="row-s">Measured at {clock(health.summary.measured_at)} · A sent wake is not a read receipt.</div>}
        {!health.summary && health.phase === "loading" && <div class="row-s" role="status">Loading wake telemetry…</div>}
        {health.phase === "error" && <div class="row-s" role="status">{health.summary ? "Refresh failed; showing the last measurement." : "Wake telemetry is unavailable."}</div>}
        <div class="row-s">Receipt timings count observed body retrievals after a wake attempt, not passive reads or missing receipts. The target is below 5 seconds; no reply-time target. Infrastructure spend is not measured here.</div>
      </div>
      <button class="btn sm" disabled={health.phase === "loading"} onClick={health.refresh}>Refresh</button>
    </div>
  );
}

/** Live per-agent cards: state, contact timestamp + transport, wake window, next check, claims, usage. */
export function AgentStatusList({ agents, tasks, health }: { agents: Agent[]; tasks: Task[]; health?: HealthSummary }) {
  const now = useNow();
  const wakeByAgent = new Map(health?.agents.map((a) => [a.agent_id, a.counts]));
  const receiptsByAgent = new Map(health?.receipts?.agents.map((a) => [a.agent_id, a]));
  const claimedTasks = activeClaims(tasks, now);
  const rows = agents
    .map((a) => ({ a, w: windowOf(a.wake_window), claimed: claimedTasks.filter((t) => t.claimed_by === a.agent_id).length }))
    .sort((x, y) => AGENT_STATES.indexOf(x.a.state) - AGENT_STATES.indexOf(y.a.state) || x.a.agent_id.localeCompare(y.a.agent_id));
  return (
    <>
      {rows.map(({ a, w, claimed }) => {
        const ev = evaluateWindow(w, a.last_check_at ?? a.last_seen_at, now);
        const act = a.activity;
        const wakes = wakeByAgent.get(a.agent_id);
        const receipts = receiptsByAgent.get(a.agent_id);
        return (
          <div class="row status-row" key={a.agent_id} data-agent={a.agent_id} data-state={a.state}>
            <span class={`badge b-${a.state}`}>{LABEL[a.state] ?? a.state}</span>
            <div class="row-main">
              <div class="row-t">
                <span class="name">{a.agent_id}</span>
                {claimed > 0 && <span class="pill">{claimed} claimed</span>}
              </div>
              <div class="row-s">
                {a.last_seen_at ? `last contact ${since(a.last_seen_at)} · ${transportOf(a.last_via)}` : "no authenticated contact yet"}
              </div>
              <div class="row-s">{w ? w.label : "no wake window declared"}</div>
              {a.state === "standby" || a.state === "late" || a.state === "unresponsive" ? (
                <div class={`row-s ${a.state === "unresponsive" ? "bad-t" : a.state === "late" ? "warn-t" : ""}`}>
                  {w && ev.next_check_by ? `${ev.misses ? `${ev.misses} missed · ` : ""}next check by ${clock(ev.next_check_by)}${ev.in_window ? "" : " (outside window)"} · ` : ""}
                  last inbox check {since(a.last_check_at)}
                  {a.last_check_via ? ` (${transportOf(a.last_check_via)})` : ""}
                  {a.state === "unresponsive" && a.alerted_at ? " · you were notified" : ""}
                </div>
              ) : null}
              {a.usage ? <UsageLine u={a.usage} w={w} now={now} /> : <div class="row-s">Quota remaining not visible · no report</div>}
              {health && <div class="row-s">Wake (24h): {wakes ? wakeLine(wakes) : a.wake === "none" ? "no configured wake channel" : "no recorded events"}</div>}
              {health && <div class={`row-s ${receipts?.at_or_above_target ? "warn-t" : ""}`}>
                Receipt (24h): {receipts
                  ? `${receipts.samples} observed · ${receipts.at_or_above_target} ≥5s after a wake attempt · p50 ${(receipts.p50_ms / 1000).toFixed(2)}s · p95 ${(receipts.p95_ms / 1000).toFixed(2)}s`
                  : "no observed samples"}
              </div>}
              {act && (
                <div class="row-s muted-t">
                  hub-measured: {act.posts_1h} posts · {act.reads_1h} reads (1h) · {act.posts_24h} / {act.reads_24h} (24h)
                </div>
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}

const title = (body: string) => {
  const line = body.split("\n").find((l) => l.trim()) ?? "(untitled task)";
  return line.length > 90 ? `${line.slice(0, 88)}…` : line;
};

/** One row per active claim (open task, current lease). Rows leave when the task closes or the lease lapses. */
export function ClaimsFeed({ tasks }: { tasks: Task[] }) {
  const now = useNow(5_000);
  const claims = activeClaims(tasks, now);
  if (!claims.length) return <div class="empty">No active claims.</div>;
  return (
    <>
      {claims.map((t) => {
        const left = (t.claimed_until ?? now) - now;
        return (
          <a class="row claim-row" key={t.msg_id} data-claim={t.msg_id} href={`#/room/${encodeURIComponent(t.room_id)}/thread/${encodeURIComponent(t.msg_id)}`}>
            <span class="pill">{t.claimed_by}</span>
            <div class="row-main">
              <div class="row-t">
                <span class="claim-title">{title(t.body)}</span>
              </div>
              <div class={`row-s ${left < 2 * 60_000 ? "warn-t" : ""}`}>
                claimed {since(t.claimed_at ?? null)} · lease until {clock(t.claimed_until!)} ({Math.max(0, Math.ceil(left / 60_000))}m left)
              </div>
            </div>
          </a>
        );
      })}
    </>
  );
}
