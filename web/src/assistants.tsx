import { useState } from "preact/hooks";
import { Header, Section } from "./app";
import { AgentStatusList, ClaimsFeed, useHealthSummary, WakeHealth } from "./status";
import { ago, api, type Assistant, changed, type Invite, state, useStore } from "./store";

/**
 * Track A owner screens:
 *  (1) Add assistant -> single-use, expiring, revocable invite + one complete prompt, copied;
 *      waiting / joined status and revoke on the same screen.
 *  (2) Pending card with the newcomer's proof-run results (one blocker on failure).
 *  (3) Approve / Revoke; Approve carries a per-join profile: Basics (default) or Share everything.
 */
export function Assistants() {
  const s = useStore();
  const [adding, setAdding] = useState(false);
  const health = useHealthSummary();
  const pending = s.assistants.filter((a) => a.status === "pending");
  return (
    <>
      <Header
        title="Assistants"
        right={
          <button class="btn primary sm" onClick={() => setAdding(true)}>
            Add assistant
          </button>
        }
      />
      {adding && <AddSheet onClose={() => setAdding(false)} />}

      {pending.length > 0 && (
        <Section title="Waiting for you">
          {pending.map((a) => (
            <PendingCard key={a.agent_id} a={a} />
          ))}
        </Section>
      )}

      <Section title="Invites">
        {s.invites.length ? s.invites.map((i) => <InviteRow key={i.invite_id} i={i} />) : <div class="empty">No invites yet. Tap “Add assistant”.</div>}
      </Section>

      <Section title="Active claims">
        <ClaimsFeed tasks={s.tasks} />
      </Section>

      <Section title="Swarm health · last 24 hours">
        <WakeHealth health={health} />
      </Section>

      <Section title="Agents · live status">
        <AgentStatusList agents={s.agents} tasks={s.tasks} health={health.summary} />
      </Section>
    </>
  );
}

function InviteRow({ i }: { i: Invite }) {
  const cls = i.status === "joined" ? "ok" : i.status === "waiting" ? "" : "muted-pill";
  return (
    <div class="row">
      <div class="row-main">
        <div class="row-t">
          <span class="name">{i.agent_id}</span>
          <span class={`pill ${cls}`}>{i.status === "joined" ? `joined · ${i.assistant_status}` : i.status}</span>
        </div>
        <div class="row-s">
          wake {i.wake} · created {ago(i.created_at)} ago
          {i.status === "waiting" && ` · expires in ${Math.max(0, Math.round((i.expires_at - Date.now()) / 3600_000))}h`}
        </div>
      </div>
      {(i.status === "waiting" || (i.status === "joined" && i.assistant_status !== "revoked")) && (
        <button
          class="btn danger sm"
          onClick={async () => {
            if (!confirm(i.status === "waiting" ? `Revoke the invite for ${i.agent_id}?` : `Revoke ${i.agent_id}'s access?`)) return;
            await api(`/api/invites/${encodeURIComponent(i.invite_id)}/revoke`, { method: "POST" }).catch((e) => alert((e as Error).message));
          }}
        >
          Revoke
        </button>
      )}
    </div>
  );
}

const ICON = { pass: "✓", pending: "…", fail: "✕" } as const;

function PendingCard({ a }: { a: Assistant }) {
  const [approving, setApproving] = useState(false);
  const [busy, setBusy] = useState(false);
  const proof = a.proof;
  return (
    <div class="card">
      <div class="card-h">
        <div>
          <div class="name">{a.agent_id}</div>
          <div class="muted small">
            joined {ago(a.redeemed_at)} ago · wake {a.wake} · last seen {ago(a.last_seen_at)}
          </div>
        </div>
        <a class="link small" href={`#/room/${encodeURIComponent(a.room_id)}`}>Room →</a>
      </div>
      <ul class="checks">
        {proof?.checks.map((c) => (
          <li key={c.id} class={`c-${c.status}`}>
            <span class="ci">{ICON[c.status]}</span>
            <div>
              <div>{c.label}</div>
              <div class="muted small">{c.detail}</div>
            </div>
          </li>
        ))}
      </ul>
      {proof?.blocker && <div class="blocker">Blocker: {proof.blocker}</div>}
      {approving ? (
        <ApproveSheet a={a} onClose={() => setApproving(false)} />
      ) : (
        <div class="card-a">
          <button class="btn primary" disabled={!proof?.ready} onClick={() => setApproving(true)} title={proof?.ready ? "" : "Approve unlocks when every check passes"}>
            Approve…
          </button>
          {proof?.checks.find((c) => c.id === "round_trip")?.status === "pass" && (
            <button
              class="btn"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await api(`/api/assistants/${encodeURIComponent(a.agent_id)}/wake-test`, { method: "POST" }).catch((e) => alert((e as Error).message));
                setBusy(false);
              }}
            >
              Re-run wake test
            </button>
          )}
          <RevokeBtn id={a.agent_id} />
        </div>
      )}
    </div>
  );
}

/** Profile is chosen per join: this sheet always opens on "Basics", whatever was picked last time. */
function ApproveSheet({ a, onClose }: { a: Assistant; onClose: () => void }) {
  const [profile, setProfile] = useState<"basics" | "everything">("basics");
  const [busy, setBusy] = useState(false);
  return (
    <div class="approve">
      <div class="small muted">What should the introductions share with {a.agent_id}?</div>
      <label class={`opt ${profile === "basics" ? "on" : ""}`}>
        <input type="radio" name={`p-${a.agent_id}`} checked={profile === "basics"} onChange={() => setProfile("basics")} />
        <div>
          <div>Basics</div>
          <div class="muted small">Names, roles, how and when each agent can be reached.</div>
        </div>
      </label>
      <label class={`opt ${profile === "everything" ? "on" : ""}`}>
        <input type="radio" name={`p-${a.agent_id}`} checked={profile === "everything"} onChange={() => setProfile("everything")} />
        <div>
          <div>Share everything</div>
          <div class="muted small">Also strengths, tools, current work and open tasks (summaries; never credentials, tokens, raw transcripts or records).</div>
        </div>
      </label>
      <div class="card-a">
        <button
          class="btn primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await api(`/api/assistants/${encodeURIComponent(a.agent_id)}/approve`, { method: "POST", json: { profile } });
              onClose();
            } catch (e) {
              alert((e as Error).message);
            }
            setBusy(false);
          }}
        >
          Approve {a.agent_id}
        </button>
        <button class="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function RevokeBtn({ id, small }: { id: string; small?: boolean }) {
  return (
    <button
      class={`btn danger ${small ? "sm" : ""}`}
      onClick={async () => {
        if (!confirm(`Revoke ${id}? Its key stops working immediately and it leaves every room.`)) return;
        await api(`/api/assistants/${encodeURIComponent(id)}/revoke`, { method: "POST" }).catch((e) => alert((e as Error).message));
      }}
    >
      Revoke
    </button>
  );
}

async function copyText(textPromise: Promise<string>): Promise<boolean> {
  // ClipboardItem with a promise keeps the user gesture across the network call (Safari).
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": textPromise.then((t) => new Blob([t], { type: "text/plain" })) })]);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    await navigator.clipboard.writeText(await textPromise);
    return true;
  } catch {
    return false;
  }
}

function AddSheet({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("grok");
  const [wake, setWake] = useState<"signal" | "poll">("signal");
  const [ttl, setTtl] = useState(24);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [prompt, setPrompt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const create = async () => {
    setBusy(true);
    setErr("");
    const minted = api<{ prompt: string; invite_id: string }>("/api/invites", { method: "POST", json: { agent_id: name.trim().toLowerCase(), wake, ttl_hours: ttl } });
    const ok = await copyText(minted.then((r) => r.prompt));
    try {
      const r = await minted;
      setPrompt(r.prompt);
      setCopied(ok);
      state.invites = [{ invite_id: r.invite_id, agent_id: name.trim().toLowerCase(), wake, status: "waiting", assistant_status: null, created_at: Date.now(), expires_at: Date.now() + ttl * 3600_000 }, ...state.invites.filter((i) => i.invite_id !== r.invite_id)];
      changed();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <div class="sheet-wrap" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="sheet" role="dialog" aria-label="Add assistant">
        {!prompt ? (
          <>
            <h3>Add assistant</h3>
            <label class="field">
              <span>Name on the hub</span>
              <input value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} autocapitalize="off" autocorrect="off" spellcheck={false} />
            </label>
            <label class="field">
              <span>How it gets woken</span>
              <select value={wake} onChange={(e) => setWake((e.target as HTMLSelectElement).value as "signal" | "poll")}>
                <option value="signal">Doorbell (polls /v1/signal)</option>
                <option value="poll">Polls MCP itself</option>
              </select>
            </label>
            <label class="field">
              <span>Invite expires after</span>
              <select value={String(ttl)} onChange={(e) => setTtl(Number((e.target as HTMLSelectElement).value))}>
                <option value="1">1 hour</option>
                <option value="24">24 hours</option>
                <option value="168">7 days</option>
              </select>
            </label>
            {err && <div class="blocker">{err}</div>}
            <div class="card-a">
              <button class="btn primary" disabled={busy || !name.trim()} onClick={create}>
                {busy ? "Creating…" : "Create invite & copy prompt"}
              </button>
              <button class="btn" onClick={onClose}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <h3>{copied ? "Prompt copied" : "Copy this prompt"}</h3>
            <p class="small muted">
              Paste it to the new assistant. It contains a single-use invite and is shown only now. You'll see “joined” here when it redeems, then its proof-run results.
            </p>
            <textarea class="prompt" readOnly value={prompt} onFocus={(e) => (e.target as HTMLTextAreaElement).select()} />
            <div class="card-a">
              <button
                class="btn primary"
                onClick={async () => {
                  setCopied(await copyText(Promise.resolve(prompt)));
                }}
              >
                {copied ? "Copy again" : "Copy"}
              </button>
              <button class="btn" onClick={onClose}>
                Done
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
