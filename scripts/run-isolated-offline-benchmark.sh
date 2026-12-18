#!/usr/bin/env bash
set -euo pipefail
current=$1 legacy=$2 results=$3 host_ns=$4 uid=$5 gid=$6
[[ $(readlink /proc/self/ns/net) != "$host_ns" ]]
ip link set lo up
[[ $(ip -o link show | wc -l) -eq 1 ]]
[[ $(ip -o link show | cut -d: -f2 | tr -d " ") == lo ]]
[[ -z $(ip route show) && -z $(ip -6 route show default) ]]
# Drop root before running repository code. No inherited secrets.
exec setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs bash -s -- "$current" "$legacy" "$results" <<'INNER'
set -euo pipefail
current=$1 legacy=$2 results=$3
pids=()
cleanup(){ for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done; }
trap cleanup EXIT
redis-server --bind 127.0.0.1 --port 16379 --save '' --appendonly no > /dev/null 2>&1 &
pids+=("$!")
(cd "$legacy" && exec env PORT=13001 REDIS_URL=redis://127.0.0.1:16379 NODE_ENV=test node server.js) > /dev/null 2>&1 &
pids+=("$!")
key=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')
(cd "$current" && exec env PORT=13002 NODE_ENV=test SKSK_API_KEYS="$key" SKSK_SHOP_KEY_BINDINGS="{\"$key\":\"benchmark_shop\"}" AI_RATE_LIMIT_MAX=1000 node api/server.js) > /dev/null 2>&1 &
pids+=("$!")
for port in 13001 13002; do
  health_path=/health
  headers=()
  if [[ "$port" == 13002 ]]; then health_path=/health/details; headers=(-H "X-SKSK-API-Key: $key"); fi
  for attempt in $(seq 1 30); do
    if curl --noproxy '*' -fsS "${headers[@]}" "http://127.0.0.1:$port$health_path" > "$results/health-$port.json"; then break; fi
    sleep 1
  done
  node -e 'const h=require(process.argv[1]); if(h.ok!==true||h.db!=="not configured"||h.groq!=="not configured")process.exit(1)' "$results/health-$port.json"
done
cd "$current"
node scripts/stress-sksk-50.js --engine legacy --mode fixed --runs 50 --url http://127.0.0.1:13001 --timeout-ms 15000 --output "$results/legacy.json" || test -s "$results/legacy.json"
SKSK_BENCHMARK_API_KEY="$key" node scripts/stress-sksk-50.js --engine current --mode fixed --runs 50 --url http://127.0.0.1:13002 --timeout-ms 15000 --output "$results/current.json" || test -s "$results/current.json"
SKSK_BENCHMARK_API_KEY="$key" node scripts/benchmark-offline-safety.js "$results/offline-safety.json"
INNER
