import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Assistants } from "./assistants";
import { ago, api, bootstrap, loadRoom, markRead, type Delivery, type Msg, openDm, retrySend, roomById, roomTitle, send, state, useStore, changed } from "./store";
import { aggregateTick, tickFor } from "./ticks";
import { You } from "./you";

// ------------------------------------------------------------------ routing (hash)

export type Route =
  | { tab: "home" }
  | { tab: "tasks" }
  | { tab: "assistants" }
  | { tab: "you" }
  | { tab: "room"; room: string; thread?: string };

export function parseRoute(h = location.hash): Route {
  const p = h.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  if (p[0] === "room" && p[1]) return { tab: "room", room: p[1], thread: p[2] === "thread" ? p[3] : undefined };
  if (p[0] === "tasks" || p[0] === "assistants" || p[0] === "you") return { tab: p[0] };
  return { tab: "home" };
}
export function go(path: string): void {
  location.hash = path;
}
function useRoute(): Route {
  const [r, set] = useState(parseRoute());
  useEffect(() => {
    const on = () => set(parseRoute());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return r;
}

// ------------------------------------------------------------------ shell

export function App() {
  const s = useStore();
  const route = useRoute();
  useEffect(() => {
    state.viewing = route.tab === "room" ? route.room : null;
    if (route.tab === "room") void markRead(route.room);
  }, [route]);

  if (s.phase === "loading") return <div class="center muted">Loading…</div>;
  if (s.phase === "signed-out")
    return (
      <div class="center">
        <p>Your sign-in has expired.</p>
        <button class="btn primary" onClick={() => location.reload()}>Sign in again</button>
      </div>
    );
  if (s.phase === "error")
    return (
      <div class="center">
        <p>Couldn't load Swarm: {s.error}</p>
        <button class="btn" onClick={() => void bootstrap()}>Retry</button>
      </div>
    );

  const unread = s.rooms.reduce((n, r) => n + (r.unread || 0), 0);
  const pending = s.assistants.filter((a) => a.status === "pending").length;
  const openTasks = s.tasks.filter((t) => !t.task_status || t.task_status === "open").length;
  const tab = route.tab === "room" ? "home" : route.tab;
  return (
    <div class="app">
      <main class="main">
        {route.tab === "home" && <Home />}
        {route.tab === "room" && (route.thread ? <Thread room={route.room} root={route.thread} /> : <RoomView room={route.room} />)}
        {route.tab === "tasks" && <Tasks />}
        {route.tab === "assistants" && <Assistants />}
        {route.tab === "you" && <You />}
      </main>
      <nav class="tabs">
        <TabBtn id="home" label="Home" icon="◉" active={tab === "home"} badge={unread} />
        <TabBtn id="tasks" label="Tasks" icon="☰" active={tab === "tasks"} badge={openTasks} quiet />
        <TabBtn id="assistants" label="Assistants" icon="✦" active={tab === "assistants"} badge={pending} />
        <TabBtn id="you" label="You" icon="◐" active={tab === "you"} dot={s.live !== "live"} />
      </nav>
    </div>
  );
}

function TabBtn(p: { id: string; label: string; icon: string; active: boolean; badge?: number; quiet?: boolean; dot?: boolean }) {
  return (
    <a class={`tab ${p.active ? "on" : ""}`} href={`#/${p.id}`} aria-current={p.active ? "page" : undefined}>
      <span class="ico" aria-hidden="true">{p.icon}</span>
      <span>{p.label}</span>
      {!!p.badge && <span class={`badge ${p.quiet ? "quiet" : ""}`}>{p.badge > 99 ? "99+" : p.badge}</span>}
      {p.dot && <span class="dot warn" title="Live updates reconnecting" />}
    </a>
  );
}

function Header(p: { title: string; back?: string; sub?: string; right?: preact.ComponentChildren }) {
  return (
    <header class="hdr">
      {p.back !== undefined ? (
        <a class="back" href={p.back} aria-label="Back">‹</a>
      ) : (
        <span class="back-spacer" />
      )}
      <div class="hdr-t">
        <h1>{p.title}</h1>
        {p.sub && <div class="sub">{p.sub}</div>}
      </div>
      <div class="hdr-r">{p.right}</div>
    </header>
  );
}

// ------------------------------------------------------------------ home: channels + DMs

function Home() {
  const s = useStore();
  const [picking, setPicking] = useState(false);
  const channels = s.rooms.filter((r) => r.kind !== "subset");
  const dms = s.rooms.filter((r) => r.kind === "subset");
  const attention = s.assistants.filter((a) => a.status === "pending" && a.proof?.ready).length;
  return (
    <>
      <Header title="Swarm" sub={s.live === "live" ? "Live" : s.live === "connecting" ? "Connecting…" : "Reconnecting…"} />
      {attention > 0 && (
        <a class="banner" href="#/assistants">
          {attention === 1 ? "An assistant is" : `${attention} assistants are`} waiting for your approval →
        </a>
      )}
      <Section title="Channels">
        {channels.map((r) => <RoomRow key={r.room_id} id={r.room_id} />)}
      </Section>
      <Section
        title="Direct messages"
        action={
          <button class="link" onClick={() => setPicking(!picking)}>
            {picking ? "Cancel" : "New"}
          </button>
        }
      >
        {picking && (
          <div class="chips pad">
            {s.agents.map((a) => (
              <button
                key={a.agent_id}
                class="chip"
                onClick={async () => {
                  setPicking(false);
                  go(`/room/${encodeURIComponent(await openDm(a.agent_id))}`);
                }}
              >
                {a.agent_id}
              </button>
            ))}
          </div>
        )}
        {dms.length ? dms.map((r) => <RoomRow key={r.room_id} id={r.room_id} />) : <div class="empty">No DMs yet.</div>}
      </Section>
    </>
  );
}

function Section(p: { title: string; action?: preact.ComponentChildren; children: preact.ComponentChildren }) {
  return (
    <section class="sec">
      <div class="sec-h">
        <h2>{p.title}</h2>
        {p.action}
      </div>
      <div class="list">{p.children}</div>
    </section>
  );
}

function RoomRow({ id }: { id: string }) {
  const r = roomById(id)!;
  return (
    <a class={`row ${r.unread ? "unread" : ""}`} href={`#/room/${encodeURIComponent(id)}`}>
      <div class="row-main">
        <div class="row-t">
          <span class="name">{roomTitle(r)}</span>
          <span class="time">{r.last ? ago(r.last.created_at) : ""}</span>
        </div>
        <div class="row-s">{r.last ? `${r.last.sender_id}: ${r.last.body}` : <span class="muted">No messages</span>}</div>
      </div>
      {r.unread > 0 && <span class="badge">{r.unread > 99 ? "99+" : r.unread}</span>}
    </a>
  );
}

// ------------------------------------------------------------------ room + threads

function useRoomMsgs(room: string): Msg[] | undefined {
  const s = useStore();
  useEffect(() => {
    if (!s.msgs[room]) void loadRoom(room).catch(() => {});
  }, [room]);
  return s.msgs[room];
}

function threadIndex(list: Msg[]) {
  const byId = new Map(list.map((m) => [m.msg_id, m]));
  const rootOf = (m: Msg): string => {
    let cur = m;
    for (let i = 0; i < 50 && cur.in_reply_to && byId.has(cur.in_reply_to); i++) cur = byId.get(cur.in_reply_to)!;
    return cur.msg_id;
  };
  const roots = new Map<string, Msg[]>();
  for (const m of list) {
    const r = rootOf(m);
    roots.set(r, [...(roots.get(r) ?? []), m]);
  }
  return { byId, roots };
}

function RoomView({ room }: { room: string }) {
  const list = useRoomMsgs(room);
  const r = roomById(room);
  const end = useRef<HTMLDivElement>(null);
  const idx = useMemo(() => threadIndex(list ?? []), [list]);
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [list?.length]);
  return (
    <div class="room">
      <Header title={roomTitle(r, room)} back="#/home" sub={r ? `${r.members.length} member${r.members.length === 1 ? "" : "s"} · ${r.members.join(", ")}` : ""} />
      <div class="msgs">
        {!list && <div class="center muted">Loading…</div>}
        {list?.length === 0 && <div class="empty">No messages yet.</div>}
        {list &&
          [...idx.roots.entries()]
            .sort((a, b) => idx.byId.get(a[0])!.seq - idx.byId.get(b[0])!.seq)
            .map(([rootId, items]) => {
              const root = idx.byId.get(rootId)!;
              const replies = items.filter((m) => m.msg_id !== rootId);
              return (
                <div key={rootId}>
                  <Bubble m={root} />
                  {replies.length > 0 && (
                    <a class="thread-link" href={`#/room/${encodeURIComponent(room)}/thread/${encodeURIComponent(rootId)}`}>
                      {replies.length} repl{replies.length === 1 ? "y" : "ies"} · last from {replies[replies.length - 1].sender_id} {ago(replies[replies.length - 1].created_at)} →
                    </a>
                  )}
                </div>
              );
            })}
        <div ref={end} />
      </div>
      <Composer room={room} members={r?.members ?? []} />
    </div>
  );
}

function Thread({ room, root }: { room: string; root: string }) {
  const list = useRoomMsgs(room);
  const r = roomById(room);
  const idx = useMemo(() => threadIndex(list ?? []), [list]);
  const items = (idx.roots.get(root) ?? []).slice().sort((a, b) => a.seq - b.seq);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [items.length]);
  return (
    <div class="room">
      <Header title="Thread" back={`#/room/${encodeURIComponent(room)}`} sub={roomTitle(r, room)} />
      <div class="msgs">
        {!list && <div class="center muted">Loading…</div>}
        {list && !items.length && <div class="empty">This thread isn't loaded (it may be older than the last 300 messages).</div>}
        {items.map((m, i) => (
          <Bubble key={m.msg_id} m={m} indent={i > 0} />
        ))}
        <div ref={end} />
      </div>
      <Composer room={room} members={r?.members ?? []} replyTo={root} />
    </div>
  );
}

function Receipts({ deliveries }: { deliveries: Delivery[] }) {
  const [open, setOpen] = useState(false);
  const agg = aggregateTick(deliveries.map((d) => d.receipt ?? tickFor(d).tone));
  return (
    <div class="ticks" aria-label="Delivery">
      <button type="button" class={`tick-btn tick t-${agg.tone}`} aria-expanded={open} title={agg.label} onClick={() => setOpen(!open)}>
        {agg.mark}
      </button>
      {open &&
        deliveries.map((d) => {
          const t = tickFor(d);
          return (
            <span key={d.agent_id} class={`tick t-${t.tone}`} title={`${d.agent_id}: ${t.label}`}>
              {d.agent_id} {t.mark}
            </span>
          );
        })}
    </div>
  );
}

function Bubble({ m, indent }: { m: Msg; indent?: boolean }) {
  const mine = m.sender_type === "human";
  const hub = m.trust === "hub_system";
  return (
    <div class={`msg ${mine ? "mine" : ""} ${hub ? "hub" : ""} ${indent ? "indent" : ""}`} id={`m-${m.msg_id}`}>
      <div class="msg-h">
        <span class="who">{mine ? "You" : m.sender_id}</span>
        {m.kind !== "message" && <span class={`kind k-${m.kind}`}>{m.kind === "task_open" ? `task${m.task_status && m.task_status !== "open" ? ` · ${m.task_status}` : m.claimed_by ? ` · ${m.claimed_by}` : ""}` : m.kind}</span>}
        {m.notify && <span class="muted small">→ {m.notify.join(", ")}</span>}
        <span class="time">{m.local ? "" : ago(m.created_at)}</span>
      </div>
      <div class="body">{m.body}</div>
      {m.local === "sending" && <div class="ticks muted small">Sending…</div>}
      {m.local === "failed" && (
        <div class="ticks small">
          <span class="err">Not sent.</span> <button class="link" onClick={() => retrySend(m)}>Retry</button>
        </div>
      )}
      {!m.local && !!m.deliveries?.length && <Receipts deliveries={m.deliveries} />}
    </div>
  );
}

function Composer({ room, members, replyTo }: { room: string; members: string[]; replyTo?: string }) {
  const [text, setText] = useState("");
  const [kind, setKind] = useState<"message" | "question" | "task_open">("message");
  const [notify, setNotify] = useState<string[]>([]);
  const [more, setMore] = useState(false);
  const submit = (e: Event) => {
    e.preventDefault();
    const body = text.trim();
    if (!body) return;
    setText("");
    void send(room, body, { kind, expect_reply: kind !== "message", in_reply_to: replyTo ?? null, notify });
  };
  return (
    <form class="composer" onSubmit={submit}>
      {more && (
        <div class="comp-opts">
          <div class="seg">
            {(["message", "question", "task_open"] as const).map((k) => (
              <button type="button" key={k} class={kind === k ? "on" : ""} onClick={() => setKind(k)}>
                {k === "task_open" ? "Task" : k === "question" ? "Ask" : "Say"}
              </button>
            ))}
          </div>
          {members.length > 1 && (
            <div class="chips">
              {members.map((a) => (
                <button type="button" key={a} class={`chip ${notify.includes(a) ? "on" : ""}`} onClick={() => setNotify(notify.includes(a) ? notify.filter((x) => x !== a) : [...notify, a])}>
                  @{a}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <div class="comp-row">
        <button type="button" class={`icon-btn ${more ? "on" : ""}`} onClick={() => setMore(!more)} aria-label="Options">
          {kind === "message" ? "+" : kind === "question" ? "?" : "☐"}
        </button>
        <textarea
          rows={1}
          value={text}
          placeholder={replyTo ? "Reply in thread" : kind === "task_open" ? "Describe a task" : kind === "question" ? "Ask (wakes recipients)" : "Message"}
          onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !("ontouchstart" in window)) submit(e);
          }}
        />
        <button class="send" disabled={!text.trim()} aria-label="Send">↑</button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ tasks

function Tasks() {
  const s = useStore();
  const now = Date.now();
  const open = s.tasks.filter((t) => !t.task_status || t.task_status === "open");
  const unclaimed = open.filter((t) => !t.claimed_by || (t.claimed_until ?? 0) < now);
  const working = open.filter((t) => t.claimed_by && (t.claimed_until ?? 0) >= now);
  const closed = s.tasks.filter((t) => t.task_status === "done" || t.task_status === "conflict");
  useEffect(() => {
    void api<{ tasks: typeof s.tasks }>("/api/tasks").then((r) => {
      state.tasks = r.tasks;
      changed();
    }).catch(() => {});
  }, []);
  const row = (t: (typeof s.tasks)[number]) => (
    <a key={t.msg_id} class="row" href={`#/room/${encodeURIComponent(t.room_id)}/thread/${encodeURIComponent(t.msg_id)}`}>
      <div class="row-main">
        <div class="row-t">
          <span class="name">{t.body.split("\n")[0].slice(0, 80)}</span>
          <span class="time">{ago(t.created_at)}</span>
        </div>
        <div class="row-s">
          {t.sender_id} · {roomTitle(roomById(t.room_id), t.room_id)}
          {t.task_status === "conflict" && <span class="pill bad">conflict</span>}
          {t.task_status === "done" && <span class="pill ok">done</span>}
          {t.claimed_by && (!t.task_status || t.task_status === "open") && (t.claimed_until ?? 0) >= now && <span class="pill">{t.claimed_by}</span>}
        </div>
      </div>
    </a>
  );
  return (
    <>
      <Header title="Tasks" />
      <Section title={`Open (${unclaimed.length})`}>{unclaimed.length ? unclaimed.map(row) : <div class="empty">Nothing waiting.</div>}</Section>
      <Section title={`In progress (${working.length})`}>{working.length ? working.map(row) : <div class="empty">No claimed tasks.</div>}</Section>
      <Section title="Closed this week">{closed.length ? closed.map(row) : <div class="empty">None.</div>}</Section>
    </>
  );
}

export { Header, Section };
