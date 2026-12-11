#!/usr/bin/env bash
# Smoke test against a running hub. Usage: HUB_URL=... DOT=... DUET=... MUSE=... scripts/smoke.sh
set -euo pipefail
HUB="${HUB_URL:-http://127.0.0.1:8787}"
call() { # token tool json-args
  curl -sS "$HUB/mcp" -H "authorization: Bearer $1" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' -H 'mcp-protocol-version: 2025-06-18' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$2\",\"arguments\":$3}}" \
    | python3 -c 'import sys,json; r=json.load(sys.stdin)["result"]; print(("ERR " if r.get("isError") else "")+r["content"][0]["text"])'
}
echo "--- tools/list"
curl -sS "$HUB/mcp" -H "authorization: Bearer $DUET" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | python3 -c 'import sys,json; print([t["name"] for t in json.load(sys.stdin)["result"]["tools"]])'
echo "--- capability URL (dot)"
curl -sS "$HUB/mcp/k/$DOT" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"mesh_room","arguments":{"action":"list"}}}' | head -c 200; echo
echo "--- mesh_room open"; call "$DOT" mesh_room '{"action":"open","members":["muse"]}'
K="smoke-$(date +%s)"
echo "--- mesh_post (dot -> muse, question)"; OUT=$(call "$DOT" mesh_post "{\"members\":[\"muse\"],\"body\":\"smoke ping\",\"kind\":\"question\",\"expect_reply\":true,\"idempotency_key\":\"$K\"}"); echo "$OUT"
MSG=$(echo "$OUT" | python3 -c 'import sys,json; print(json.load(sys.stdin)["message"]["msg_id"])')
echo "--- duplicate"; call "$DOT" mesh_post "{\"members\":[\"muse\"],\"body\":\"smoke ping\",\"kind\":\"question\",\"expect_reply\":true,\"idempotency_key\":\"$K\"}" | head -c 60; echo
echo "--- /v1/signal (muse)"; curl -sS -o /dev/stderr -w "HTTP %{http_code}\n" "$HUB/v1/signal" -H "authorization: Bearer $MUSE"
echo "--- mesh_read (muse)"; call "$MUSE" mesh_read '{}' | head -c 300; echo
echo "--- mesh_ack (muse)"; call "$MUSE" mesh_ack "{\"msg_id\":\"$MSG\",\"status\":\"acked\"}"
echo "--- /v1/signal again"; curl -sS -o /dev/null -w "HTTP %{http_code}\n" "$HUB/v1/signal" -H "authorization: Bearer $MUSE"
echo "--- mesh_claim race"; T=$(call "$MUSE" mesh_post "{\"room_id\":\"ch:all\",\"body\":\"smoke task\",\"kind\":\"task_open\",\"expect_reply\":false,\"idempotency_key\":\"$K-task\"}" | python3 -c 'import sys,json; print(json.load(sys.stdin)["message"]["msg_id"])')
for t in "$DOT" "$DUET"; do call "$t" mesh_claim "{\"msg_id\":\"$T\"}" & done; wait
echo "--- no auth"; curl -sS -o /dev/null -w "HTTP %{http_code}\n" -X POST "$HUB/mcp"
