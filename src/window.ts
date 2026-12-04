/**
 * Declared wake windows (shared by the worker and the owner PWA, so badges and alerts agree).
 *
 * Spec grammar (whitespace separated, any order):
 *   hourly | every <N>m | continuous [<N>m]   cadence (continuous defaults to 5m between polls)
 *   HH-HH (or HH:MM-HH:MM) | 24h              active hours, local time; end exclusive; may wrap midnight
 *   PT | <IANA zone>                          default America/Los_Angeles
 *   +doorbell                                 also answers its doorbell outside the window
 * Examples: "hourly 09-22 PT +doorbell", "every 10m 24h", "continuous 5m +doorbell".
 *
 * Misses: only time INSIDE the window counts. With period p and grace g = p/2, an agent whose
 * last check was at t0 has missed floor((A - g) / p) checks, where A is the in-window time
 * between t0 and now (0 while A < p + g). late = 1 miss, missed = 2 or more.
 */

export interface WakeWindow {
  spec: string;
  label: string;
  period_ms: number;
  grace_ms: number;
  start_min: number;
  end_min: number;
  all_day: boolean;
  tz: string;
  continuous: boolean;
  doorbell: boolean;
}


export const DEFAULT_TZ = "America/Los_Angeles";
const SLOT = 15 * 60_000; // every real zone offset is a multiple of 15 minutes
const HORIZON = 8 * 86_400_000;

export function parseWindow(spec: string | null | undefined): WakeWindow | null {
  const raw = (spec ?? "").trim();
  if (!raw || /^(none|undeclared|-)$/i.test(raw)) return null;
  const toks = raw.split(/\s+/);
  let period = 0;
  let continuous = false;
  let allDay = true;
  let start = 0;
  let end = 24 * 60;
  let tz = DEFAULT_TZ;
  let doorbell = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const l = t.toLowerCase();
    let m: RegExpExecArray | null;
    if (l === "hourly") period = 60;
    else if (l === "continuous") continuous = true;
    else if (l === "every") continue;
    else if (l === "24h" || l === "24/7") allDay = true;
    else if ((m = /^(\d+)(m|min)$/.exec(l))) period = Number(m[1]);
    else if ((m = /^(\d+)h$/.exec(l))) period = Number(m[1]) * 60;
    else if ((m = /^(\d{1,2})(?::(\d\d))?-(\d{1,2})(?::(\d\d))?$/.exec(l))) {
      start = Number(m[1]) * 60 + Number(m[2] ?? 0);
      end = Number(m[3]) * 60 + Number(m[4] ?? 0);
      if (start > 24 * 60 || end > 24 * 60 || start === end) throw new Error(`bad hours in wake window "${raw}"`);
      allDay = start === 0 && end === 24 * 60;
    } else if (l === "pt" || l === "pacific") tz = DEFAULT_TZ;
    else if (t.includes("/")) {
      new Intl.DateTimeFormat("en-US", { timeZone: t }); // throws on unknown zones
      tz = t;
    } else if (l === "+") continue;
    else if (l === "+doorbell" || l === "doorbell") doorbell = true;
    else throw new Error(`unknown token "${t}" in wake window "${raw}"`);
  }
  if (continuous && !period) period = 5;
  if (!(period > 0)) throw new Error(`wake window "${raw}" has no cadence (hourly, every <N>m or continuous)`);
  const period_ms = period * 60_000;
  const hh = (x: number) => `${String(Math.floor(x / 60)).padStart(2, "0")}${x % 60 ? `:${String(x % 60).padStart(2, "0")}` : ""}`;
  const cadence = continuous ? `continuous (~${period}m)` : period === 60 ? "hourly" : `every ${period}m`;
  const hours = allDay ? "24h" : `${hh(start)}–${hh(end)} ${tz === DEFAULT_TZ ? "PT" : tz}`;
  return {
    spec: raw,
    label: `${cadence} · ${hours}${doorbell ? " · doorbell" : ""}`,
    period_ms,
    grace_ms: period_ms / 2,
    start_min: start,
    end_min: end,
    all_day: allDay,
    tz,
    continuous,
    doorbell,
  };
}

const fmts = new Map<string, Intl.DateTimeFormat>();
function minuteOfDay(t: number, tz: string): number {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "numeric", hourCycle: "h23" });
    fmts.set(tz, f);
  }
  let h = 0;
  let m = 0;
  for (const p of f.formatToParts(t)) {
    if (p.type === "hour") h = Number(p.value) % 24;
    else if (p.type === "minute") m = Number(p.value);
  }
  return h * 60 + m;
}

export function inWindow(w: WakeWindow, t: number): boolean {
  if (w.all_day) return true;
  const m = minuteOfDay(t, w.tz);
  return w.start_min < w.end_min ? m >= w.start_min && m < w.end_min : m >= w.start_min || m < w.end_min;
}

/** In-window milliseconds between t0 and t1 (looks back at most 8 days). */
export function activeMs(w: WakeWindow, t0: number, t1: number): number {
  if (t1 <= t0) return 0;
  if (w.all_day) return t1 - t0;
  let t = Math.max(t0, t1 - HORIZON);
  let acc = 0;
  while (t < t1) {
    const next = Math.min(t1, (Math.floor(t / SLOT) + 1) * SLOT);
    if (inWindow(w, t)) acc += next - t;
    t = next;
  }
  return acc;
}

/** The moment in-window time since t0 reaches `target` ms (null if not within 8 days). */
export function afterActive(w: WakeWindow, t0: number, target: number): number | null {
  if (w.all_day) return t0 + target;
  let t = t0;
  let acc = 0;
  while (t < t0 + HORIZON) {
    const next = (Math.floor(t / SLOT) + 1) * SLOT;
    if (inWindow(w, t)) {
      if (acc + (next - t) >= target) return t + (target - acc);
      acc += next - t;
    }
    t = next;
  }
  return null;
}

export interface WindowEval {
  misses: number;
  /** Deadline for the next check before another miss is counted (null without a check to anchor on). */
  next_check_by: number | null;
  in_window: boolean;
}

export function evaluateWindow(w: WakeWindow | null, lastCheckAt: number | null | undefined, now: number): WindowEval {
  if (!w) return { misses: 0, next_check_by: null, in_window: false };
  const in_window = inWindow(w, now);
  if (lastCheckAt == null) return { misses: 0, next_check_by: null, in_window };
  const a = activeMs(w, lastCheckAt, now);
  const misses = a < w.grace_ms + w.period_ms ? 0 : Math.floor((a - w.grace_ms) / w.period_ms);
  return { misses, next_check_by: afterActive(w, lastCheckAt, w.grace_ms + (misses + 1) * w.period_ms), in_window };
}

/**
 * Per-agent state (the owner's status panel):
 *  unresponsive  missed 2+ expected checks inside its declared window while it holds pending work
 *                (a claimed open task, or an unacked item due before its next check): the wake-gate rule; pushes once
 *  late          missed 1+ expected check inside its declared window (amber; never pushes)
 *  working       holds a live task claim (lease not expired) or a current run signal (heartbeat working:true)
 *  connected     an authenticated hub call within CONNECTED_MS (agents use stateless HTTP, so this is "session current")
 *  standby       none of the above; the panel shows the next expected check and the last authenticated read
 *  unknown       never made an authenticated call
 * Only authenticated agent calls count as contact: doorbell/relay/webhook 2xx responses never do.
 */
export type AgentState = "connected" | "working" | "standby" | "late" | "unresponsive" | "unknown";
export const AGENT_STATES: readonly AgentState[] = ["unresponsive", "late", "working", "connected", "standby", "unknown"];
export const CONNECTED_MS = 3 * 60_000;

export interface StateInput {
  last_seen_at?: number | null;
  last_check_at?: number | null;
  run_until?: number | null;
  /** holds a claimed open task whose lease has not expired */
  claim_active: boolean;
  /** holds pending work for the wake gate (any unclosed claim, lease or not, or an at-risk due item) */
  stake: boolean;
}

export function deriveState(w: WakeWindow | null, s: StateInput, now: number): { state: AgentState } & WindowEval {
  const contact = s.last_check_at ?? s.last_seen_at ?? null;
  const ev = evaluateWindow(w, contact, now);
  let state: AgentState;
  if (s.last_seen_at == null && contact == null) state = "unknown";
  else if (w && ev.misses >= 2 && s.stake) state = "unresponsive";
  else if (w && ev.misses >= 1) state = "late";
  else if (s.claim_active || (s.run_until != null && s.run_until > now)) state = "working";
  else if (s.last_seen_at != null && now - s.last_seen_at <= CONNECTED_MS) state = "connected";
  else state = "standby";
  return { state, ...ev };
}

/** A self-reported usage figure is shown greyed out once older than the agent's wake interval (1 h if undeclared). */
export function usageStaleAfterMs(w: WakeWindow | null): number {
  return w?.period_ms ?? 60 * 60_000;
}

/** Human transport label for the last authenticated call. */
export function transportOf(via: string | null | undefined): string {
  if (!via) return "—";
  if (via === "signal") return "signal poll";
  if (via === "heartbeat") return "HTTP heartbeat";
  return `MCP ${via}`;
}

/** Hub calls that count as a check (poll or heartbeat). Posting, acking or claiming only counts as "seen". */
export const CHECK_VIAS: ReadonlySet<string> = new Set(["signal", "heartbeat", "mesh_room", "mesh_read"]);

/** Minimal task shape shared by the hub and the PWA. */
export interface ClaimTask {
  claimed_by: string | null;
  claimed_until: number | null;
  task_status: string | null;
  closed_at: number | null;
}

/** Live claims feed: open tasks with a current lease, soonest expiry first. */
export function activeClaims<T extends ClaimTask>(tasks: T[], now: number): T[] {
  return tasks
    .filter((t) => t.claimed_by && !t.closed_at && (t.task_status == null || t.task_status === "open") && (t.claimed_until ?? 0) > now)
    .sort((a, b) => (a.claimed_until ?? 0) - (b.claimed_until ?? 0));
}

/** Open tasks an agent holds (lease expiry does not release it; a takeover or close does). */
export function claimedCount(tasks: ClaimTask[], agentId: string): number {
  return tasks.filter((t) => t.claimed_by === agentId && !t.closed_at && (t.task_status == null || t.task_status === "open")).length;
}
