#!/bin/bash
# Starts the Photo Vote server and a temporary public tunnel. Ctrl-C stops both.
cd "$(dirname "$0")" || exit 1
PORT=8787
LOG=/tmp/photovote_tunnel.log

node server.js &
SERVER_PID=$!
sleep 1
if ! kill -0 "$SERVER_PID" 2>/dev/null; then echo "Server failed to start (port $PORT in use?)"; exit 1; fi

: > "$LOG"
cloudflared tunnel --no-autoupdate --url "http://localhost:$PORT" > "$LOG" 2>&1 &
TUNNEL_PID=$!

# Keep the Mac awake while this runs (display, idle, system).
caffeinate -dims -w $$ &
CAFF_PID=$!

cleanup() { kill "$SERVER_PID" "$TUNNEL_PID" "$CAFF_PID" 2>/dev/null; echo "Stopped."; }
trap cleanup EXIT INT TERM

URL=""
for _ in $(seq 1 40); do
  URL=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG" | head -1)
  [ -n "$URL" ] && break
  sleep 1
done
if [ -z "$URL" ]; then echo "No tunnel URL found. Last log lines:"; tail -n 20 "$LOG"; exit 1; fi

echo
echo "Phones (QR code goes to this): $URL/"
echo "iPad screen:                   $URL/screen"
echo "Admin (this Mac only):         http://localhost:$PORT/admin"
echo
echo "Running. Press Ctrl-C to stop."
wait "$SERVER_PID"
