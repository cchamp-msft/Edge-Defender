#!/usr/bin/env bash
# One-shot setup of a public Edge Defender URL through the Cloudflare API (idempotent; rerun to change hostname/origin).
# Needs an API token with: Account > Cloudflare Tunnel: Edit, Zone > DNS: Edit on the hostname's zone.
# Usage: CF_API_TOKEN=... CF_ACCOUNT_ID=... scripts/cloudflare-tunnel.sh <hostname, e.g. edge-defender.example.com> [origin]
# The tunnel token is written to ${TUNNEL_TOKEN_FILE:-.local/edge-defender-tunnel-token} (gitignored) and never printed.
# /api/recon is answered 403 at the edge (the bridge also refuses it for tunnel visitors, and redacts their stream:
# see "Sharing it" in the README).
set -euo pipefail
HOST=${1:?usage: scripts/cloudflare-tunnel.sh <hostname> [origin]}
ORIGIN=${2:-http://bridge:8123}            # the compose service (compose.yaml)
ZONE_NAME=${HOST#*.}
NAME=edge-defender
T=${CF_API_TOKEN:?set CF_API_TOKEN}
A=${CF_ACCOUNT_ID:?set CF_ACCOUNT_ID}
OUT=${TUNNEL_TOKEN_FILE:-.local/edge-defender-tunnel-token}
api() { curl -sS "https://api.cloudflare.com/client/v4$1" -H "Authorization: Bearer $T" -H 'Content-Type: application/json' "${@:2}"; }
ok() { jq -e '.success' >/dev/null <<<"$1" || { echo "$1" | jq -c '.errors' >&2; exit 1; }; }

r=$(api "/accounts/$A/cfd_tunnel?is_deleted=false&name=$NAME"); ok "$r"
TUN=$(jq -r '.result[0].id // empty' <<<"$r")
if [ -z "$TUN" ]; then
  r=$(api "/accounts/$A/cfd_tunnel" -X POST -d "{\"name\":\"$NAME\",\"config_src\":\"cloudflare\"}"); ok "$r"
  TUN=$(jq -r '.result.id' <<<"$r"); echo "created tunnel $TUN"
else echo "tunnel exists: $TUN"; fi

cfg=$(jq -n --arg h "$HOST" --arg o "$ORIGIN" '{config:{ingress:[
  {hostname:$h, path:"^/api/recon", service:"http_status:403"},
  {hostname:$h, service:$o},
  {service:"http_status:404"}]}}')
r=$(api "/accounts/$A/cfd_tunnel/$TUN/configurations" -X PUT -d "$cfg"); ok "$r"; echo "ingress set ($HOST -> $ORIGIN, /api/recon 403)"

r=$(api "/zones?name=$ZONE_NAME"); ok "$r"; Z=$(jq -r '.result[0].id' <<<"$r")
r=$(api "/zones/$Z/dns_records?type=CNAME&name=$HOST"); ok "$r"
REC=$(jq -r '.result[0].id // empty' <<<"$r")
body=$(jq -n --arg n "$HOST" --arg c "$TUN.cfargotunnel.com" '{type:"CNAME",name:$n,content:$c,proxied:true,ttl:1,comment:"edge-defender tunnel"}')
if [ -z "$REC" ]; then r=$(api "/zones/$Z/dns_records" -X POST -d "$body"); ok "$r"; echo "dns created $HOST"
else r=$(api "/zones/$Z/dns_records/$REC" -X PUT -d "$body"); ok "$r"; echo "dns updated $HOST"; fi

r=$(api "/accounts/$A/cfd_tunnel/$TUN/token"); ok "$r"
mkdir -p "$(dirname "$OUT")"; (umask 077; jq -r '.result' <<<"$r" > "$OUT")
echo "tunnel token written to $OUT (not printed)"
echo "next: npm run demo:up"
