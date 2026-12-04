#!/usr/bin/env bash
# One-shot post-deploy setup. Safe to re-run (every step is idempotent).
#  1. generates hub tokens into ~/.agent-mesh (chmod 700, never printed)
#  2. uploads them as Worker secrets
#  3. uploads GITHUB_PAT (you paste it at the hidden prompt) unless SKIP_PAT=1
#  4. opens the two permanent doorbell PRs in JRChow/agent-board
#  5. writes PR_DUET / PR_DOT into wrangler.toml and redeploys
set -euo pipefail
cd "$(dirname "$0")/.."
R=JRChow/agent-board
DIR=~/.agent-mesh

echo "==> 1/5 tokens"
umask 077; mkdir -p "$DIR"
for n in TOKEN_DOT TOKEN_DUET TOKEN_MUSE ADMIN_TOKEN; do
  [ -s "$DIR/$n" ] || openssl rand -hex 32 | tr -d '\n' > "$DIR/$n"
done

echo "==> 2/5 uploading token secrets"
for n in TOKEN_DOT TOKEN_DUET TOKEN_MUSE ADMIN_TOKEN; do
  npx wrangler secret put "$n" < "$DIR/$n" >/dev/null && echo "   $n ok"
done

echo "==> 3/5 GITHUB_PAT"
if [ "${SKIP_PAT:-0}" != "1" ]; then
  echo "   Create it at https://github.com/settings/personal-access-tokens/new"
  echo "   Repository access: Only JRChow/agent-board. Permissions: Pull requests = Read and write. Nothing else."
  read -rsp "   Paste the PAT (hidden), then Enter: " PAT; echo
  printf '%s' "$PAT" | npx wrangler secret put GITHUB_PAT >/dev/null && echo "   GITHUB_PAT ok"
  unset PAT
fi

echo "==> 4/5 doorbell PRs"
SHA=$(gh api "repos/$R/git/ref/heads/main" --jq .object.sha)
for a in duet dot; do
  gh api "repos/$R/git/refs" -f ref="refs/heads/doorbell/$a" -f sha="$SHA" >/dev/null 2>&1 || true
  gh api -X PUT "repos/$R/contents/doorbells/$a.md" -f message="doorbell: $a" -f branch="doorbell/$a" \
    -f content="$(printf '# %s doorbell\n\nPermanent PR for agent-mesh-hub wake pointers. Do not merge or close.\n' "$a" | base64)" >/dev/null 2>&1 || true
  if [ -z "$(gh pr list -R "$R" --head "doorbell/$a" --json number --jq '.[0].number')" ]; then
    T="$(tr '[:lower:]' '[:upper:]' <<<"${a:0:1}")${a:1}"
    gh pr create -R "$R" --head "doorbell/$a" --base main --title "$T-Doorbell (permanent, do not merge)" \
      --body "agent-mesh-hub wake pointers for $a. Comments are one line, contain no message content, and are auto-deleted on ack."
  fi
done
D=$(gh pr list -R "$R" --head doorbell/duet --json number --jq '.[0].number')
O=$(gh pr list -R "$R" --head doorbell/dot --json number --jq '.[0].number')
echo "   PR_DUET=#$D  PR_DOT=#$O"

echo "==> 5/5 wiring PR numbers + redeploy"
perl -0pi -e "s/^(# PR_DUET.*|PR_DUET = .*)\n(PR_DOT = .*\n)?/PR_DUET = \"$D\"\nPR_DOT = \"$O\"\n/m" wrangler.toml
grep -E '^PR_(DUET|DOT)' wrangler.toml
npx wrangler deploy | grep -E "https://|Version"

URL=$(npx wrangler deployments list 2>/dev/null | grep -o 'https://[^ ]*workers.dev' | head -1 || true)
URL=${URL:-https://agent-mesh-hub.example.workers.dev}
echo
echo "Done. Dashboard: $URL/   (unlock: pbcopy < $DIR/ADMIN_TOKEN, then paste)"
echo "Duet:  MCP $URL/mcp   header Authorization: Bearer <pbcopy < $DIR/TOKEN_DUET>"
echo "Muse:  MCP $URL/mcp   Bearer <$DIR/TOKEN_MUSE>; hook scripts/muse-signal-hook.sh"
echo "Dot:   copy its connector URL with:  echo \"$URL/mcp/k/\$(cat $DIR/TOKEN_DOT)\" | pbcopy"
