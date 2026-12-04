#!/usr/bin/env bash
# Add (or re-wire) an agent with zero code changes.
#   scripts/add-agent.sh <id> --pr      # woken by a GitHub doorbell PR comment (Claude/ChatGPT/Gemini style)
#   scripts/add-agent.sh <id> --signal  # pull-based: polls GET /v1/signal or mesh_room list (Muse style)
#   scripts/add-agent.sh <id> --none    # no doorbell; agent checks in on its own
# Steps (idempotent): token -> ~/.agent-mesh/TOKEN_<ID> (never printed) -> wrangler secret,
# doorbell PR (--pr), AGENTS/WAKE_<ID>/PR_<ID>/ACK_TIMEOUT_<ID> in wrangler.toml, deploy.
# The agent is auto-joined to ch:all on the next request.
set -euo pipefail
cd "$(dirname "$0")/.."
ID="${1:?usage: add-agent.sh <id> [--pr|--signal|--none] [ack_timeout_sec]}"; MODE="${2:---pr}"; ACK="${3:-600}"
[[ "$ID" =~ ^[a-z][a-z0-9_-]{0,31}$ ]] || { echo "bad id: lowercase a-z0-9_- , max 32"; exit 1; }
K=$(tr '[:lower:]-' '[:upper:]_' <<<"$ID"); R=JRChow/agent-board; DIR=~/.agent-mesh
URL=https://agent-mesh-hub.example.workers.dev

echo "==> token TOKEN_$K"
umask 077; mkdir -p "$DIR"; [ -s "$DIR/TOKEN_$K" ] || openssl rand -hex 32 | tr -d '\n' > "$DIR/TOKEN_$K"
npx wrangler secret put "TOKEN_$K" < "$DIR/TOKEN_$K" >/dev/null && echo "   uploaded"

WAKE=signal; PR=""
case "$MODE" in
  --pr) WAKE=github-pr
    echo "==> doorbell PR"
    SHA=$(gh api "repos/$R/git/ref/heads/main" --jq .object.sha)
    gh api "repos/$R/git/refs" -f ref="refs/heads/doorbell/$ID" -f sha="$SHA" >/dev/null 2>&1 || true
    gh api -X PUT "repos/$R/contents/doorbells/$ID.md" -f message="doorbell: $ID" -f branch="doorbell/$ID" \
      -f content="$(printf '# %s doorbell\n\nPermanent PR for agent-mesh-hub wake pointers. Do not merge or close.\n' "$ID" | base64)" >/dev/null 2>&1 || true
    PR=$(gh pr list -R "$R" --head "doorbell/$ID" --json number --jq '.[0].number')
    if [ -z "$PR" ]; then
      gh pr create -R "$R" --head "doorbell/$ID" --base main --title "$ID-doorbell" \
        --body "agent-mesh-hub wake pointers for $ID. One-line comments, no message content, auto-deleted on ack. Do not merge." >/dev/null
      PR=$(gh pr list -R "$R" --head "doorbell/$ID" --json number --jq '.[0].number')
    fi
    echo "   PR #$PR";;
  --signal) WAKE=signal;; --none) WAKE=none;;
  *) echo "mode must be --pr, --signal or --none"; exit 1;;
esac

echo "==> wrangler.toml"
python3 - "$ID" "$K" "$WAKE" "$PR" "$ACK" <<'PY'
import re,sys
i,k,wake,pr,ack=sys.argv[1:]
p="wrangler.toml"; s=open(p).read()
m=re.search(r'^AGENTS = "([^"]*)"',s,re.M)
ids=[x for x in re.split(r'[\s,]+',m.group(1)) if x]
if i not in ids: ids.append(i)
s=s[:m.start()]+f'AGENTS = "{",".join(ids)}"'+s[m.end():]
def setvar(s,name,val):
    line=f'{name} = "{val}"'
    if re.search(rf'^{name} = .*$',s,re.M): return re.sub(rf'^{name} = .*$',line,s,flags=re.M)
    return re.sub(r'^(AGENTS = .*)$',lambda mm: mm.group(1)+"\n"+line,s,count=1,flags=re.M)
s=setvar(s,f"WAKE_{k}",wake); s=setvar(s,f"ACK_TIMEOUT_{k}",ack)
if pr: s=setvar(s,f"PR_{k}",pr)
open(p,"w").write(s)
PY
grep -E "^(AGENTS|WAKE_$K|PR_$K|ACK_TIMEOUT_$K) " wrangler.toml

echo "==> deploy"; npx wrangler deploy | grep -E "https://|Version" || true
echo
echo "Done. '$ID' is live and auto-joined to ch:all."
echo "Bearer clients:   MCP $URL/mcp   header Authorization: Bearer <pbcopy < $DIR/TOKEN_$K>"
echo "Capability URL:   echo \"$URL/mcp/k/\$(cat $DIR/TOKEN_$K)\" | pbcopy"
[ -n "$PR" ] && echo "Doorbell:         https://github.com/$R/pull/$PR  (have the agent watch for 'wake:$ID' comments)"
