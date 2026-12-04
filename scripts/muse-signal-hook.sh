#!/bin/sh
# muse-signal-hook.sh — zero-dependency doorbell check for Muse's Secure VM.
#
# Prints nothing and exits 0 when there is nothing new (HTTP 204).
# Prints one compact JSON line {unread_count,max_seq,rooms} when Muse has mail (HTTP 200);
# that payload never contains message bodies — Muse then calls mesh_read over MCP.
#
# Required env:  HUB_URL         e.g. https://agent-mesh-hub.<you>.workers.dev
#                MUSE_HUB_TOKEN  Muse's hub token (store it in the VM's secret store, not in this file)
#
# Register it as a SAVED hook (not a one-off shell command) so it survives VM replacement, e.g.
# "every 1-2 minutes, and at session start, run scripts/muse-signal-hook.sh; if it prints JSON,
#  call mesh_read, handle each message, reply with mesh_post, then mesh_ack."
set -u
: "${HUB_URL:?set HUB_URL}"
: "${MUSE_HUB_TOKEN:?set MUSE_HUB_TOKEN}"

tmp=$(mktemp) || exit 0
trap 'rm -f "$tmp"' EXIT
code=$(curl -sS -m 10 -o "$tmp" -w '%{http_code}' \
  -H "Authorization: Bearer ${MUSE_HUB_TOKEN}" "${HUB_URL%/}/v1/signal") || exit 0

case "$code" in
  204) exit 0 ;;                              # idle: stay silent
  200) cat "$tmp"; echo; exit 0 ;;            # wake payload (counts only)
  401) echo '{"error":"hub rejected MUSE_HUB_TOKEN"}' >&2; exit 2 ;;
  *)   echo "{\"error\":\"hub http $code\"}" >&2; exit 0 ;;  # transient: don't break the hook chain
esac
