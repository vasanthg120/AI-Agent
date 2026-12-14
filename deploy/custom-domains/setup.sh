#!/usr/bin/env bash
# HTTPS for customer domains: puts an SNI router on :443 in front of the existing
# Nginx site, and Caddy (on-demand TLS) behind it for every non-platform name.
# See docs/white-label-branding.md, "Serving customer domains".
#
#   sudo ./setup.sh install  --platform-host pollen.haive.tech [--platform-host www.example.com] [--email ops@example.com]
#   sudo ./setup.sh status
#   sudo ./setup.sh rollback            # back to exactly the Nginx config saved by the last install
#
# Safe by construction:
#   * everything under /etc/nginx is archived first; any failed check restores it
#   * nginx -t and caddy validate run before anything is (re)started
#   * after the switch, the platform hostname must still serve its own certificate
#     and a healthy app over the real :443 path, or the install is rolled back
#   * no DNS record, certificate or container is touched
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE=/var/lib/haive-custom-domains
NGINX=/etc/nginx
STREAM_CONF=$NGINX/haive-stream.conf
HTTP_CONF=$NGINX/conf.d/haive-custom-domains.conf
INCLUDE_LINE="include $STREAM_CONF;  # haive custom domains (SNI router)"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }
need_root() { [ "$(id -u)" -eq 0 ] || die "Run with sudo."; }

# ---- checks -------------------------------------------------------------------------

nginx_has() { nginx -V 2>&1 | grep -q -- "$1"; }

preflight() {
  command -v nginx >/dev/null || die "Nginx isn't installed."
  if ! nginx_has 'with-stream'; then
    log "Nginx has no stream module; installing it (Ubuntu package libnginx-mod-stream)"
    apt-get install -y libnginx-mod-stream || die "Install an Nginx build with the stream module, then run again."
  fi
  # A dynamic stream module ships its own ssl_preread; a static build lists it in nginx -V.
  if nginx_has 'with-stream=dynamic'; then
    ls /usr/lib/nginx/modules/ngx_stream_module.so >/dev/null 2>&1 || die "The dynamic stream module isn't installed."
  elif ! nginx_has 'with-stream_ssl_preread_module'; then
    die "This Nginx build lacks ngx_stream_ssl_preread_module."
  fi
  nginx_has 'with-http_realip_module' || die "This Nginx build lacks ngx_http_realip_module (needed to keep visitors' addresses)."
  nginx -t >/dev/null 2>&1 || die "nginx -t fails BEFORE any change; fix the current config first."
  curl -fsS -m 5 http://127.0.0.1:3000/health >/dev/null || die "The backend isn't healthy on 127.0.0.1:3000; deploy it first."
  # The backend must already answer the approval call (it predates this change otherwise).
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://127.0.0.1:3000/v1/branding/tls-ask?domain=probe.invalid")
  [ "$code" = 404 ] || die "GET /v1/branding/tls-ask answered $code, expected 404 for an unknown name. Deploy the backend with custom-domain support first."
}

install_caddy() {
  if command -v caddy >/dev/null; then
    log "Caddy $(caddy version | awk '{print $1}') already installed"
    return
  fi
  log "Installing Caddy from its official apt repository"
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get install -y caddy
  # The package starts Caddy on :80 with a demo site; stop it until configured.
  systemctl stop caddy || true
}

# The live site file(s) that certbot gave a `listen 443 ssl` to.
https_site_files() {
  grep -rlE '^\s*listen\s+(\[::\]:)?443\b' "$NGINX/sites-enabled" "$NGINX/conf.d" 2>/dev/null | grep -v "$HTTP_CONF" || true
}

# ---- install ------------------------------------------------------------------------

install() {
  need_root
  local hosts=() email=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --platform-host) hosts+=("$2"); shift 2 ;;
      --email) email="$2"; shift 2 ;;
      *) die "Unknown option $1" ;;
    esac
  done
  [ ${#hosts[@]} -gt 0 ] || die "Give the platform's hostname: --platform-host pollen.haive.tech"
  [ -f "$STREAM_CONF" ] && die "Already installed. Run '$0 rollback' first to reinstall."

  preflight
  local sites
  sites=$(https_site_files)
  [ -n "$sites" ] || die "No Nginx site listens on 443. Set up the platform's HTTPS with certbot first (docs/deployment/AWS-EC2.md step 10)."
  for h in "${hosts[@]}"; do
    grep -rqE "server_name[^;]*\b${h//./\\.}\b" $sites || die "No HTTPS Nginx site has server_name $h."
  done

  log "Backing up $NGINX and /etc/caddy"
  mkdir -p "$STATE"
  local stamp; stamp=$(date +%Y%m%d-%H%M%S)
  tar -czf "$STATE/nginx-$stamp.tgz" -C / etc/nginx
  [ -d /etc/caddy ] && tar -czf "$STATE/caddy-$stamp.tgz" -C / etc/caddy
  echo "$stamp" > "$STATE/last-backup"
  printf '%s\n' "${hosts[@]}" > "$STATE/platform-hosts"

  install_caddy

  log "Configuring Caddy"
  install -d -o caddy -g caddy /var/log/caddy
  install -m 0644 "$HERE/Caddyfile" /etc/caddy/Caddyfile
  if [ -n "$email" ]; then
    # ACME account e-mail, for expiry and policy notices.
    sed -i "0,/^{/s//{\n\temail $email/" /etc/caddy/Caddyfile
  fi
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile || { restore; die "Caddyfile invalid; nothing changed."; }

  log "Moving the platform's HTTPS server behind the SNI router (127.0.0.1:8443)"
  for f in $sites; do
    # certbot writes:  listen 443 ssl; # managed by Certbot
    #                  listen [::]:443 ssl ipv6only=on; # managed by Certbot
    sed -i -E \
      -e 's/^(\s*)listen\s+443\s+ssl\b([^;]*);/\1listen 127.0.0.1:8443 ssl proxy_protocol\2;  # was: listen 443 ssl (haive custom domains)/' \
      -e 's/^(\s*)listen\s+\[::\]:443\b[^;]*;.*$/\1# listen [::]:443 is served by the SNI router (haive custom domains)/' \
      "$f"
  done

  log "Installing the SNI router and port-80 default"
  local lines=""
  for h in "${hosts[@]}"; do lines+="        ${h}  127.0.0.1:8443;"$'\n'; done
  awk -v repl="${lines%$'\n'}" '{ if ($0 == "__PLATFORM_HOST_LINES__") print repl; else print }' "$HERE/nginx-stream.conf.template" > "$STREAM_CONF"
  install -m 0644 "$HERE/nginx-http.conf" "$HTTP_CONF"
  grep -qF "$STREAM_CONF" $NGINX/nginx.conf || printf '\n%s\n' "$INCLUDE_LINE" >> $NGINX/nginx.conf
  if nginx_has 'with-stream=dynamic' && ! grep -rq 'ngx_stream_module' $NGINX/nginx.conf $NGINX/modules-enabled 2>/dev/null; then
    sed -i '1i load_module modules/ngx_stream_module.so;' $NGINX/nginx.conf
  fi
  # The stock default sites would clash with the new port-80 default server.
  [ -L $NGINX/sites-enabled/default ] && rm -f $NGINX/sites-enabled/default
  [ -f $NGINX/conf.d/default.conf ] && mv $NGINX/conf.d/default.conf $NGINX/conf.d/default.conf.disabled-by-haive

  nginx -t || { restore; die "nginx -t failed; the previous config is restored."; }

  log "Starting Caddy, then restarting Nginx (a second or two of reconnects)"
  systemctl enable --now caddy
  systemctl reload caddy || true
  systemctl restart nginx

  log "Checking the platform still works"
  if ! check_platform "${hosts[0]}"; then
    restore
    die "The platform check failed after the switch; everything is rolled back."
  fi
  log "Installed. Now verify a customer domain: $HERE/verify.sh <custom-domain> ${hosts[0]}"
}

# The platform host, over the real public path (SNI router → Nginx :8443).
check_platform() {
  local host="$1" subject
  sleep 1
  subject=$(echo | openssl s_client -connect 127.0.0.1:443 -servername "$host" -verify_hostname "$host" -verify_return_error 2>/dev/null | grep -E 'Verify return code: 0 \(ok\)' || true)
  [ -n "$subject" ] || { echo "  ✗ $host no longer presents a valid certificate for itself on :443"; return 1; }
  echo "  ✓ $host presents its own trusted certificate"
  curl -fsS -m 10 --resolve "$host:443:127.0.0.1" "https://$host/" -o /dev/null || { echo "  ✗ https://$host/ failed"; return 1; }
  echo "  ✓ https://$host/ answers"
  curl -fsS -m 10 --resolve "$host:443:127.0.0.1" "https://$host/api/health" -o /dev/null || { echo "  ✗ https://$host/api/health failed"; return 1; }
  echo "  ✓ https://$host/api/health answers"
}

# ---- rollback -----------------------------------------------------------------------

restore() {
  local stamp; stamp=$(cat "$STATE/last-backup" 2>/dev/null || true)
  [ -n "$stamp" ] && [ -f "$STATE/nginx-$stamp.tgz" ] || die "No backup to restore."
  log "Restoring /etc/nginx from $STATE/nginx-$stamp.tgz"
  rm -rf "$NGINX"
  tar -xzf "$STATE/nginx-$stamp.tgz" -C /
  nginx -t && systemctl restart nginx
  if systemctl is-active --quiet caddy; then systemctl stop caddy; fi
  systemctl disable caddy >/dev/null 2>&1 || true
}

rollback() {
  need_root
  restore
  rm -f "$STATE/platform-hosts"
  log "Rolled back. Customer domains are back to the platform's certificate (not valid for them); the platform is unaffected."
}

status() {
  echo "SNI router:   $([ -f "$STREAM_CONF" ] && echo installed || echo 'not installed')"
  echo "Platform:     $(tr '\n' ' ' < "$STATE/platform-hosts" 2>/dev/null || echo '-')"
  echo "Caddy:        $(systemctl is-active caddy 2>/dev/null || echo 'not installed')"
  echo "Nginx:        $(systemctl is-active nginx)"
  echo "Last backup:  $(cat "$STATE/last-backup" 2>/dev/null || echo none)"
  if [ -d /var/lib/caddy/.local/share/caddy/certificates ]; then
    echo "Certificates issued by Caddy:"
    find /var/lib/caddy/.local/share/caddy/certificates -name '*.crt' -printf '  %f\n' 2>/dev/null | sed 's/\.crt$//'
  fi
}

case "${1:-}" in
  install) shift; install "$@" ;;
  rollback) rollback ;;
  status) status ;;
  *) echo "Usage: sudo $0 install --platform-host HOST [--platform-host HOST2] [--email EMAIL] | rollback | status"; exit 2 ;;
esac
