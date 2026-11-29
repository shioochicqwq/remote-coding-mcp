#!/bin/bash
# Renew the TLS certificate for one MCP hostname and reload the proxy safely.
#
# Usage: renew-mcp-certificate.sh <hostname>
# Environment: RCM_DOMAIN (alternative to the argument), RCM_ACME_ROOT,
# RCM_LIVE_DIR, RCM_CADDYFILE, RCM_CERTBOT.
set -euo pipefail
readonly domain="${1:-${RCM_DOMAIN:-}}"
readonly root="${RCM_ACME_ROOT:-/var/lib/remote-coding-mcp-acme}"
readonly live="${RCM_LIVE_DIR:-/etc/caddy/remote-coding-mcp}"
readonly caddyfile="${RCM_CADDYFILE:-/etc/caddy/Caddyfile}"
readonly certbot="${RCM_CERTBOT:-/opt/remote-coding-mcp/acme/bin/certbot}"
readonly source="$root/config/live/$domain"

if [[ -z "$domain" || "$domain" != *.* || "$domain" == */* ]]; then
  echo "usage: $0 <hostname>" >&2
  exit 2
fi
umask 077

"$certbot" renew --non-interactive --cert-name "$domain" \
  --config-dir "$root/config" --work-dir "$root/work" --logs-dir "$root/log"
/usr/bin/openssl x509 -in "$source/fullchain.pem" -noout -checkhost "$domain"
/usr/bin/openssl x509 -in "$source/fullchain.pem" -noout -checkend 86400
if /usr/bin/cmp -s "$source/fullchain.pem" "$live/fullchain.pem"; then
  exit 0
fi

backup=$(mktemp -d "$root/rollback.XXXXXXXX")
cp -a -- "$live/fullchain.pem" "$live/privkey.pem" "$backup/"
rollback() {
  cp -a -- "$backup/fullchain.pem" "$backup/privkey.pem" "$live/"
  caddy reload --force --config "$caddyfile" --adapter caddyfile || true
}
trap rollback ERR

install -o root -g caddy -m 0640 "$source/fullchain.pem" "$live/fullchain.pem"
install -o root -g caddy -m 0640 "$source/privkey.pem" "$live/privkey.pem"
caddy validate --config "$caddyfile" --adapter caddyfile
caddy reload --force --config "$caddyfile" --adapter caddyfile
curl --fail --silent --show-error --max-time 10 --resolve "$domain:443:127.0.0.1" "https://$domain/healthz" >/dev/null
trap - ERR
