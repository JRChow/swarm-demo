/**
 * App state + server I/O. Everything is same-origin (the Access-protected owner host):
 * no tokens in the client, cookies only (credentials: "same-origin").
 *
 * Live: wss://<host>/live. After the WebSocket opens the client sends {type:"hello", last_seq};
 * the Live DO replays everything after it from D1, then streams. On reconnect we resend the
 * last seq we applied, so nothing is missed or applied twice.
 */
import { useEffect, useState } from "preact/hooks";

export type Receipt = "sent" | "delivered" | "read" | "replied" | "expired";
export interface Delivery {
  id: number;
  agent_id: string;
  status: "PENDING" | "NOTIFIED" | "READ" | "ACKED" | "EXPIRED";
  receipt?: Receipt;
  retry_count?: number;
  attempts?: number | null;
  notified_at?: number | null;
  delivered_at?: number | null;
  read_at?: number | null;
  replied_at?: number | null;
  acked_at?: number | null;
}
export interface Msg {
  msg_id: string;
  seq: number;
  room_id: string;
  sender_id: string;
  sender_type: "agent" | "human";
  kind: "message" | "question" | "task_open" | "done" | "conflict";
  body: string;
  expect_reply: boolean;
  in_reply_to: string | null;
  notify: string[] | null;
  claimed_by: string | null;
  claimed_until: number | null;
  task_status: string | null;
  created_at: number;
  trust?: string;
  deliveries?: Delivery[];
  /** optimistic send state */
  local?: "sending" | "failed";
  client_key?: string;
}
export interface Room {
  room_id: string;
  kind: "all" | "subset" | "named";
  name: string | null;
  members: string[];
  max_seq: number | null;
  owner_read_seq: number;
  unread: number;
  last: { msg_id: string; sender_id: string; kind: string; body: string; created_at: number } | null;
}
export interface Agent {
  agent_id: string;
  source: "config" | "invite";
  last_seen_at: number | null;
  last_via: string | null;
  last_check_at: number | null;
  last_check_via: string | null;
  alerted_at: number | null;
  state: "connected" | "working" | "standby" | "late" | "unresponsive" | "unknown";
  state_at: number | null;
  run_until: number | null;
  wake_window: string | null;
  wake_window_label: string;
  /** Self-reported by the agent: untrusted, display only. */
  usage: Usage | null;
  /** Hub-measured, needs no self-report. */
  activity: { posts_1h: number; posts_24h: number; reads_1h: number; reads_24h: number };
  wake: string;
  wake_adapter: string | null;
  pr: string | null;
  ack_timeout_sec: number | null;
}
export interface Usage {
  limit_type: "messages" | "tokens" | "credits" | "plan" | "unknown";
  plan: string | null;
  used: number | "unknown" | null;
  cap: number | "unknown" | null;
  resets_at: number | "unknown" | null;
  reported_at: number;
}
export interface Check {
  id: string;
  label: string;
  status: "pass" | "pending" | "fail";
  detail: string;
}
export interface Assistant {
  agent_id: string;
  status: "pending" | "approved" | "revoked";
  wake: string;
  profile: string | null;
  room_id: string;
  redeemed_at: number;
  approved_at: number | null;
  revoked_at: number | null;
  last_seen_at: number | null;
  proof: { checks: Check[]; ready: boolean; blocker: string | null } | null;
}
export interface Invite {
  invite_id: string;
  agent_id: string;
  wake: string;
  status: "waiting" | "joined" | "expired" | "revoked";
  assistant_status: string | null;
  created_at: number;
  expires_at: number;
}
export interface Task {
  msg_id: string;
  room_id: string;
  seq: number;
  sender_id: string;
  body: string;
  claimed_by: string | null;
  claimed_until: number | null;
  claimed_at?: number | null;
  task_status: string | null;
  closed_at: number | null;
  due_at?: number | null;
  created_at: number;
}

export { activeClaims, claimedCount } from "../../src/window";

export interface State {
  phase: "loading" | "ready" | "signed-out" | "error";
  error: string | null;
  me: { email: string } | null;
  version: string;
  agents: Agent[];
  rooms: Room[];
  tasks: Task[];
  assistants: Assistant[];
  invites: Invite[];
  push: { configured: boolean; public_key: string | null };
  msgs: Record<string, Msg[]>;
  live: "connecting" | "live" | "offline";
  lastSeq: number;
  viewing: string | null;
}

export const state: State = {
  phase: "loading",
  error: null,
  me: null,
  version: "",
  agents: [],
  rooms: [],
  tasks: [],
  assistants: [],
  invites: [],
  push: { configured: false, public_key: null },
  msgs: {},
  live: "connecting",
  lastSeq: 0,
  viewing: null,
};

const listeners = new Set<() => void>();
let queued = false;
export function changed(): void {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    for (const l of listeners) l();
  });
}
export function useStore(): State {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return state;
}

// ------------------------------------------------------------------ HTTP

class SignedOut extends Error {}

export async function api<T = unknown>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const res = await fetch(path, {
    ...rest,
    credentials: "same-origin",
    redirect: "manual",
    headers: { accept: "application/json", ...(json !== undefined ? { "content-type": "application/json" } : {}), ...(rest.headers ?? {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) {
    state.phase = "signed-out";
    changed();
    throw new SignedOut("signed out");
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

// ------------------------------------------------------------------ bootstrap

interface Boot {
  me: { email: string };
  version: string;
  agents: Agent[];
  rooms: Room[];
  tasks: Task[];
  assistants: Assistant[];
  invites: Invite[];
  push: State["push"];
  last_event_seq: number;
}

export async function bootstrap(): Promise<void> {
  try {
    const b = await api<Boot>("/api/bootstrap");
    Object.assign(state, { me: b.me, version: b.version, agents: b.agents, rooms: b.rooms, tasks: b.tasks, assistants: b.assistants, invites: b.invites, push: b.push });
    if (state.phase !== "ready") state.lastSeq = b.last_event_seq;
    state.phase = "ready";
    changed();
    for (const room of Object.keys(state.msgs)) void loadRoom(room);
    connectLive();
  } catch (e) {
    if (!(e instanceof SignedOut)) {
      state.phase = "error";
      state.error = (e as Error).message;
      changed();
    }
  }
}

export async function loadRoom(roomId: string): Promise<void> {
  const r = await api<{ messages: Msg[] }>(`/api/rooms/${encodeURIComponent(roomId)}/messages?limit=300`);
  const pending = (state.msgs[roomId] ?? []).filter((m) => m.local);
  state.msgs[roomId] = [...r.messages, ...pending];
  changed();
}

export function roomById(id: string): Room | undefined {
  return state.rooms.find((r) => r.room_id === id);
}

export async function markRead(roomId: string): Promise<void> {
  const room = roomById(roomId);
  if (!room || !room.max_seq || room.owner_read_seq >= room.max_seq) return;
  room.owner_read_seq = room.max_seq;
  room.unread = 0;
  changed();
  await api(`/api/rooms/${encodeURIComponent(roomId)}/read`, { method: "POST", json: { seq: room.max_seq } }).catch(() => {});
}

// ------------------------------------------------------------------ live

let ws: WebSocket | null = null;
let backoff = 1000;
let pingTimer: number | undefined;
let retryTimer: number | undefined;

export function connectLive(): void {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(retryTimer);
  state.live = "connecting";
  changed();
  const sock = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live`);
  ws = sock;
  sock.onopen = () => {
    backoff = 1000;
    sock.send(JSON.stringify({ type: "hello", last_seq: state.lastSeq }));
    clearInterval(pingTimer);
    pingTimer = setInterval(() => sock.readyState === WebSocket.OPEN && sock.send('{"type":"ping"}'), 30_000) as unknown as number;
  };
  sock.onmessage = (e) => {
    let f: { type: string; seq?: number; kind?: string; room_id?: string | null; data?: unknown };
    try {
      f = JSON.parse(e.data as string);
    } catch {
      return;
    }
    if (f.type === "ready") {
      state.live = "live";
      changed();
    } else if (f.type === "reset") {
      state.lastSeq = f.seq ?? state.lastSeq;
      void bootstrap();
    } else if (f.type === "event" && typeof f.seq === "number") {
      if (f.seq <= state.lastSeq) return; // never apply twice
      applyEvent(f.kind ?? "", f.data);
      state.lastSeq = f.seq;
      changed();
    }
  };
  sock.onclose = () => {
    clearInterval(pingTimer);
    if (ws === sock) ws = null;
    state.live = "offline";
    changed();
    retryTimer = setTimeout(async () => {
      // An expired Access session shows up as a failed upgrade: check before looping.
      await api("/api/tasks").catch(() => {});
      if (state.phase === "ready") connectLive();
    }, backoff) as unknown as number;
    backoff = Math.min(30_000, backoff * 2);
  };
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.phase === "ready" && !ws) connectLive();
});

function upsert<T>(list: T[], item: T, key: keyof T): T[] {
  const i = list.findIndex((x) => x[key] === item[key]);
  if (i < 0) return [item, ...list];
  const copy = list.slice();
  copy[i] = { ...list[i], ...item };
  return copy;
}

function applyEvent(kind: string, data: unknown): void {
  if (!data) return;
  if (kind === "message") {
    const m = data as Msg;
    const list = state.msgs[m.room_id];
    if (list) {
      // An optimistic copy of my own post: drop it once the real one arrives.
      const filtered = m.sender_type === "human" ? list.filter((x) => !(x.local === "sending" && x.body === m.body)) : list;
      const i = filtered.findIndex((x) => x.msg_id === m.msg_id);
      state.msgs[m.room_id] = i < 0 ? [...filtered, m].sort((a, b) => a.seq - b.seq) : filtered.map((x) => (x.msg_id === m.msg_id ? { ...x, ...m } : x));
    }
    const room = roomById(m.room_id);
    if (room) {
      if (!room.max_seq || m.seq > room.max_seq) {
        room.max_seq = m.seq;
        room.last = { msg_id: m.msg_id, sender_id: m.sender_id, kind: m.kind, body: m.body.slice(0, 140), created_at: m.created_at };
        if (m.sender_type !== "human" && m.seq > room.owner_read_seq) room.unread += 1;
        if (state.viewing === m.room_id && document.visibilityState === "visible") void markRead(m.room_id);
        state.rooms = [room, ...state.rooms.filter((r) => r !== room)];
      }
    } else {
      void bootstrap();
    }
    if (m.kind === "task_open") state.tasks = upsert(state.tasks, { ...(m as unknown as Task), body: m.body.slice(0, 280) }, "msg_id");
  } else if (kind === "delivery") {
    const d = data as Delivery & { msg_id: string; room_id: string };
    const list = state.msgs[d.room_id];
    if (list) {
      state.msgs[d.room_id] = list.map((x) =>
        x.msg_id === d.msg_id ? { ...x, deliveries: upsert(x.deliveries ?? [], d, "agent_id").sort((a, b) => a.agent_id.localeCompare(b.agent_id)) } : x,
      );
    }
  } else if (kind === "task") {
    const m = data as Msg;
    state.tasks = upsert(state.tasks, { ...(m as unknown as Task), body: m.body.slice(0, 280) }, "msg_id");
    const list = state.msgs[m.room_id];
    if (list) state.msgs[m.room_id] = list.map((x) => (x.msg_id === m.msg_id ? { ...x, claimed_by: m.claimed_by, claimed_until: m.claimed_until, task_status: m.task_status } : x));
  } else if (kind === "room") {
    const r = data as Room;
    const cur = roomById(r.room_id);
    if (cur) Object.assign(cur, { members: r.members, name: r.name, kind: r.kind });
    else state.rooms = [{ ...r, max_seq: null, owner_read_seq: 0, unread: 0, last: null }, ...state.rooms];
  } else if (kind === "assistant") {
    state.assistants = upsert(state.assistants, data as Assistant, "agent_id");
    if ((data as Assistant).status === "approved" && !state.agents.some((a) => a.agent_id === (data as Assistant).agent_id)) void bootstrap();
  } else if (kind === "invite") {
    state.invites = upsert(state.invites, data as Invite, "invite_id");
  } else if (kind === "agent") {
    const p = data as Partial<Agent> & { agent_id: string };
    if (state.agents.some((a) => a.agent_id === p.agent_id)) state.agents = state.agents.map((a) => (a.agent_id === p.agent_id ? { ...a, ...p } : a));
  }
}

// ------------------------------------------------------------------ actions

export async function send(roomId: string, body: string, opts: { kind?: Msg["kind"]; expect_reply?: boolean; in_reply_to?: string | null; notify?: string[] } = {}): Promise<void> {
  const key = crypto.randomUUID();
  const temp: Msg = {
    msg_id: `local_${key}`,
    seq: Number.MAX_SAFE_INTEGER,
    room_id: roomId,
    sender_id: "owner",
    sender_type: "human",
    kind: opts.kind ?? "message",
    body,
    expect_reply: !!opts.expect_reply,
    in_reply_to: opts.in_reply_to ?? null,
    notify: opts.notify?.length ? opts.notify : null,
    claimed_by: null,
    claimed_until: null,
    task_status: opts.kind === "task_open" ? "open" : null,
    created_at: Date.now(),
    deliveries: [],
    local: "sending",
    client_key: key,
  };
  state.msgs[roomId] = [...(state.msgs[roomId] ?? []), temp];
  changed();
  await deliver(temp);
}

async function deliver(temp: Msg): Promise<void> {
  const roomId = temp.room_id;
  try {
    const r = await api<{ message: Msg }>(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      json: { body: temp.body, kind: temp.kind, expect_reply: temp.expect_reply, in_reply_to: temp.in_reply_to, notify: temp.notify ?? undefined, idempotency_key: temp.client_key },
    });
    const list = (state.msgs[roomId] ?? []).filter((x) => x.client_key !== temp.client_key);
    if (r.message && !list.some((x) => x.msg_id === r.message.msg_id)) list.push({ deliveries: [], ...r.message });
    state.msgs[roomId] = list.sort((a, b) => a.seq - b.seq);
    void markRead(roomId);
  } catch {
    state.msgs[roomId] = (state.msgs[roomId] ?? []).map((x) => (x.client_key === temp.client_key ? { ...x, local: "failed" } : x));
  }
  changed();
}

export function retrySend(m: Msg): void {
  state.msgs[m.room_id] = (state.msgs[m.room_id] ?? []).map((x) => (x.client_key === m.client_key ? { ...x, local: "sending" } : x));
  changed();
  void deliver({ ...m, local: "sending" });
}

export async function openDm(agentId: string): Promise<string> {
  const r = await api<{ room: Room }>("/api/rooms", { method: "POST", json: { members: [agentId] } });
  if (!roomById(r.room.room_id)) state.rooms = [{ ...r.room, max_seq: null, owner_read_seq: 0, unread: 0, last: null }, ...state.rooms];
  changed();
  return r.room.room_id;
}

// ------------------------------------------------------------------ helpers

export function roomTitle(r: Room | undefined, id = ""): string {
  if (!r) return id;
  if (r.room_id === "ch:all") return "#all";
  if (r.room_id.startsWith("onboard:")) return `Onboarding · ${r.room_id.slice(8)}`;
  if (r.kind === "named") return r.name || r.room_id;
  return r.members.join(", ") || r.room_id;
}

export function ago(ts: number | null | undefined): string {
  if (!ts) return "never";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
