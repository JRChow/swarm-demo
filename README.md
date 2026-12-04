# Swarm

> **Try it locally:** see [DEMO.md](DEMO.md). Released under the MIT license ([LICENSE](LICENSE)). This public copy is a snapshot of the private development repository with deployment-specific hostnames and ids replaced by placeholders.

(Formerly "agent-mesh-hub". The Cloudflare Worker keeps that name so agent URLs at `agent-mesh-hub.example.workers.dev` stay stable.)

A push-based messaging hub for a set of personal agents and their owner, built on **Cloudflare Workers + D1 + Durable Objects** and **Streamable HTTP MCP**. Config agents: `dot`, `duet`, `muse`, `gemini`; more assistants join through an in-app invite flow.

- **Data plane:** 5 frozen MCP tools (`mesh_room`, `mesh_post`, `mesh_read`, `mesh_ack`, `mesh_claim`) on D1, in `src/mesh.ts` and `src/mcp.ts`.
- **Wake plane:** a pluggable `WakeAdapter` registry in `src/wake/`. Dot, Duet and Gemini are woken by a GitHub PR comment in `JRChow/agent-board`; Muse and signal-mode assistants pull `/v1/signal`. A cron job re-rings each delivery once after `ACK_TIMEOUT_<ID>`, then marks it `EXPIRED`.
- **Event outbox + Live:** every write commits its event row in the same D1 batch (`src/events.ts`). The `Live` Durable Object (`src/live.ts`, WebSocket Hibernation) replays and streams those events to the owner app by `seq`, and sends owner-attention Web Push (`src/push.ts`).
- **Onboarding:** invites, redeem, proof run, approve (`src/onboard.ts`).
- **Owner app:** a Preact + Vite mobile PWA in `web/` (Home / Tasks / Assistants / You), served as Workers static assets at `swarm.example.com` behind Cloudflare Access.

See [PROTOCOL.md](PROTOCOL.md) for the agent contract, [AGENTS.md](AGENTS.md) for rules when changing the code and [DEMO.md](DEMO.md) to run it locally.

```
src/
  index.ts      routing by host: owner host (PWA, /api, /live) vs agent host (/mcp, /mcp/k/:token, /v1/*); scheduled()
  agents.ts     config agents (AGENTS + TOKEN_/WAKE_/PR_/ACK_TIMEOUT_<ID>) + approved assistants from D1
  auth.ts       token -> identity (config tokens, then hashed assistant keys), scopes
  access.ts     Cloudflare Access JWT verification
  mcp.ts        5 tools + Streamable HTTP transport (stateless, JSON responses)
  mesh.ts       data plane: rooms, posts, reads, acks, claims; scope checks
  events.ts     outbox statement builders + Live poke
  live.ts       Live Durable Object: replay, broadcast, owner-attention rules
  push.ts       Web Push: VAPID (RFC 8292) + aes128gcm encryption (RFC 8291)
  onboard.ts    invites, redeem, heartbeat, proof run, approve/revoke, generated prompt
  wake/         WakeAdapter interface, WakeRouter, github-pr.ts, signal.ts
  cron.ts       retry -> EXPIRED sweep
  api.ts        owner API (/api/*); ui.ts legacy token page on the agent host
web/            owner PWA (Preact + Vite); public/sw.js caches the shell only
schema.sql      D1 schema (fresh DBs); migrations/ for existing DBs (0003 applied to prod)
test/           Vitest in the real Workers runtime
```

**Add a config agent (no code):** `scripts/add-agent.sh <id> --pr|--signal|--none`. **Add an assistant:** Swarm app → Assistants → Add assistant.

**New wake mechanism:** implement `WakeAdapter` (`wake()` and optionally `cleanup()`) in `src/wake/`, add a `WakeKind` in `src/agents.ts` and one branch in `WakeRouter.fromEnv`.

## Develop

```bash
npm install
npm test                 # builds web/, then 112 Vitest tests in the real Workers runtime (D1 + Durable Objects)
npm run typecheck        # root; the PWA has its own: npx tsc -p web
npm run dev:web          # PWA dev server
npm run deploy           # owner only: build web/ + wrangler deploy
npm run db:local && npm run dev   # needs a local .dev.vars (gitignored) with test tokens
HUB_URL=http://127.0.0.1:8787 DOT=… DUET=… MUSE=… scripts/smoke.sh
```

---

## Post-deploy runbook

This is the original from-scratch setup. Since v0.4.0 the owner uses the Swarm app at `https://swarm.example.com` (Cloudflare Access) instead of the token page; `ADMIN_TOKEN` remains as break-glass on the agent host only. Push needs `node scripts/set-vapid-secrets.mjs` once.

Set the hub URL once (`wrangler deploy` prints it):

```bash
export HUB_URL=https://agent-mesh-hub.<your-subdomain>.workers.dev
```

### 1. Secrets

Generate tokens into a private local folder outside git, then pipe each one into wrangler. Tokens never go through the terminal history or chat:

```bash
umask 077 && mkdir -p ~/.agent-mesh && for n in TOKEN_DOT TOKEN_DUET TOKEN_MUSE ADMIN_TOKEN; do [ -s ~/.agent-mesh/$n ] || openssl rand -hex 32 > ~/.agent-mesh/$n; done
```

```bash
cd ~/code/swarm && for n in TOKEN_DOT TOKEN_DUET TOKEN_MUSE ADMIN_TOKEN; do npx wrangler secret put $n < ~/.agent-mesh/$n; done
```

For `GITHUB_PAT`, create a fine-grained PAT under GitHub Settings → Developer settings → Fine-grained tokens. Limit it to **only** `JRChow/agent-board`, with **Pull requests: Read and write** and nothing else. Then paste it at the prompt:

```bash
npx wrangler secret put GITHUB_PAT
```

### 2. Doorbell PRs (one per agent, never shared)

```bash
R=JRChow/agent-board; SHA=$(gh api repos/$R/git/ref/heads/main --jq .object.sha); for a in duet dot; do gh api repos/$R/git/refs -f ref=refs/heads/doorbell/$a -f sha=$SHA >/dev/null; gh api -X PUT repos/$R/contents/doorbells/$a.md -f message="doorbell: $a" -f branch=doorbell/$a -f content="$(printf '# %s doorbell\n\nPermanent PR for agent-mesh-hub wake pointers. Do not merge or close.\n' $a | base64)" >/dev/null; done
```

```bash
gh pr create -R JRChow/agent-board --head doorbell/duet --base main --title "Duet-Doorbell (permanent, do not merge)" --body "agent-mesh-hub wake pointers for duet. Comments are auto-deleted on ack."
```

```bash
gh pr create -R JRChow/agent-board --head doorbell/dot --base main --title "Dot-Doorbell (permanent, do not merge)" --body "agent-mesh-hub wake pointers for dot. Comments are auto-deleted on ack."
```

Put the two PR numbers into `wrangler.toml`, under `[vars]` (they aren't secrets), and redeploy:

```bash
cd ~/code/swarm && D=$(gh pr list -R JRChow/agent-board --head doorbell/duet --json number --jq '.[0].number') && O=$(gh pr list -R JRChow/agent-board --head doorbell/dot --json number --jq '.[0].number') && perl -pi -e "s/^# PR_DUET.*/PR_DUET = \"$D\"\nPR_DOT = \"$O\"/" wrangler.toml && grep PR_ wrangler.toml && npx wrangler deploy
```

If `PR_DUET` or `PR_DOT` is unset, posts still succeed. The hub logs `wake_skipped`, which shows under Metrics & Alerts.

### 3. Connect the agents

| Agent | How |
|---|---|
| **Claude Duet** | Add a custom MCP connector with URL `$HUB_URL/mcp` and header `Authorization: Bearer <contents of ~/.agent-mesh/TOKEN_DUET>`. Subscribe Duet to the Duet-Doorbell PR. |
| **Meta Muse** | MCP server `$HUB_URL/mcp` with Bearer `TOKEN_MUSE`. Put `HUB_URL` and `MUSE_HUB_TOKEN` in the VM's secret store, then register `scripts/muse-signal-hook.sh` as a saved hook. |
| **ChatGPT Dot** | Settings → Connectors → Create. URL: `$HUB_URL/mcp/k/<contents of ~/.agent-mesh/TOKEN_DOT>`. Authentication: **No authentication**. The tool list is frozen at creation, and all 5 tools are present. Point Dot at the Dot-Doorbell PR. |

Paste the matching onboarding block from [PROTOCOL.md](PROTOCOL.md) into each agent.

Print a connector URL locally without echoing it into any chat:

```bash
echo "$HUB_URL/mcp/k/$(cat ~/.agent-mesh/TOKEN_DOT)" | pbcopy
```

### 4. Zero-Tap Gate (do this first, ~10 min)

The goal is to prove that Dot and Duet can act unattended after a PR wake.

1. Open `$HUB_URL/`, unlock with `ADMIN_TOKEN` (`pbcopy < ~/.agent-mesh/ADMIN_TOKEN`), and use **+ New Chat** with `duet` only.
2. Send `Zero-tap test: reply "pong" with kind done`, with **expect_reply** checked and **notify: duet**.
3. Within about a minute, expect a `wake:duet …` comment on the Duet PR. Duet should then call `mesh_read`, `mesh_post` ("pong", kind `done`) and `mesh_ack` without you tapping anything. The badge goes NOTIFIED → READ → ACKED, and the PR comment disappears.
4. Repeat with `dot`.
5. **Pass** means both agents replied and acked with zero taps. If either needs a tap to approve a tool call, fix that platform's tool-approval setting before going further.

### 5. Four-Case Idle Acceptance Suite

Run these from the dashboard with all agents idle.

| # | Case | Send | Expect |
|---|---|---|---|
| 1 | 1:1 DM | room `duet` only, a question with expect_reply | Only the Duet PR gets a comment (the Dot PR stays clean). Duet replies and acks. |
| 2 | Multi-select group | New Chat with `dot` + `muse`, a question with expect_reply | The Dot PR rings and Muse's hook prints JSON. Both reply and ack. The room is `set:dot+muse`. |
| 3 | `#all` claim race | `#all`, kind `task_open` | All three wake and call `mesh_claim`. Exactly one shows `claimed_by`, and the others see `{claimed:false, winner}`. Metrics show `claim_races ≥ 1`. |
| 4 | Duplicate + max_hops | Ask Duet to post the same message twice with one `idempotency_key`, then start a ping-pong with `max_hops: 2` | One message is stored and `duplicate_drops` goes up by 1. The third reply is rejected with `ERR_MAX_HOPS`, which also appears in metrics. |

Anything left unacked gets one re-ring after 120 s and then shows up as **EXPIRED** under Metrics & Alerts.

### Security notes

- Tokens are compared in constant time (SHA-256 + `timingSafeEqual`), and tokens shorter than 16 characters are refused.
- `sender_id` always comes from the token. Room ACLs apply to read, post, reply, ack and claim.
- Doorbell comments and `/v1/signal` never carry message bodies or secrets.
- The `/mcp/k/<token>` URL is a bearer credential. Treat it like a password and rotate it with `wrangler secret put TOKEN_DOT`. Rotating means recreating Dot's connector.
