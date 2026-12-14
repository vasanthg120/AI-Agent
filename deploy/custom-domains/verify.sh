#!/usr/bin/env bash
# End-to-end check of one customer domain over the public internet, exactly as a
# browser sees it. Run from anywhere with dig, openssl and curl (the server, or a laptop).
#
#   ./verify.sh voltech.pantheras.io pollen.haive.tech [another-tenant.example.com …]
#
# Exit code 0 only when every check passes. Certificate verification is never
# relaxed: curl and openssl both check the chain and the name.
set -uo pipefail

DOMAIN="${1:?usage: verify.sh <custom-domain> <platform-host> [other-tenant-domain …]}"
PLATFORM="${2:?usage: verify.sh <custom-domain> <platform-host> [other-tenant-domain …]}"
shift 2
OTHERS=("$@")
FAILED=0

pass() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
fail() { printf '  \033[31m✗\033[0m %s\n' "$*"; FAILED=1; }
section() { printf '\n%s\n' "$*"; }

resolve() { dig +short A "$1" @1.1.1.1 | grep -E '^[0-9.]+$' | sort; }

section "1. DNS: $DOMAIN resolves to the platform endpoint"
mine=$(resolve "$DOMAIN"); theirs=$(resolve "$PLATFORM")
cname=$(dig +short CNAME "$DOMAIN" @1.1.1.1)
[ -n "$cname" ] && pass "CNAME → $cname" || echo "  · no CNAME (an A/ALIAS record is fine if it reaches the same address)"
if [ -n "$mine" ] && [ "$mine" = "$theirs" ]; then pass "resolves to $(echo $mine) — same as $PLATFORM"; else fail "$DOMAIN → [$(echo $mine)], $PLATFORM → [$(echo $theirs)]"; fi
txt=$(dig +short TXT "_haive-verification.$DOMAIN" @1.1.1.1)
[ -n "$txt" ] && pass "ownership TXT record present" || fail "no _haive-verification TXT record"

cert_info() { # host sni → prints the certificate's subject/SAN/issuer/dates, and the verify result
  echo | openssl s_client -connect "$1:443" -servername "$2" -verify_hostname "$2" 2>/dev/null \
    | tee >(grep -E 'Verify return code' >&2) \
    | openssl x509 -noout -subject -issuer -enddate -ext subjectAltName 2>/dev/null
}

section "2. TLS: SNI $DOMAIN gets a certificate whose SAN covers $DOMAIN"
out=$(cert_info "$DOMAIN" "$DOMAIN" 2>"${TMPDIR:-/tmp}/verify.$$")
verdict=$(cat "${TMPDIR:-/tmp}/verify.$$"); rm -f "${TMPDIR:-/tmp}/verify.$$"
echo "$out" | sed 's/^/    /'
if echo "$out" | grep -qE "DNS:${DOMAIN//./\\.}(,|$)"; then pass "SAN contains DNS:$DOMAIN"; else fail "SAN does not contain $DOMAIN"; fi
if echo "$verdict" | grep -q 'Verify return code: 0 (ok)'; then pass "chain and hostname verify ($verdict)"; else fail "verification failed: ${verdict:-no handshake}"; fi
if echo "$out" | grep -qE "DNS:${PLATFORM//./\\.}(,|$)"; then fail "still the platform's certificate"; fi

section "3. SNI selection: the platform keeps its own certificate"
pout=$(cert_info "$PLATFORM" "$PLATFORM" 2>/dev/null)
if echo "$pout" | grep -qE "DNS:${PLATFORM//./\\.}(,|$)"; then pass "$PLATFORM still serves its own certificate"; else fail "$PLATFORM certificate changed:"; echo "$pout" | sed 's/^/    /'; fi

section "4. HTTPS: https://$DOMAIN answers (full verification)"
code=$(curl -sS -o /dev/null -w '%{http_code}' -m 20 "https://$DOMAIN/")
[ "$code" = 200 ] && pass "GET / → 200" || fail "GET / → $code"
code=$(curl -sS -o /dev/null -w '%{http_code}' -m 20 "https://$DOMAIN/api/health")
[ "$code" = 200 ] && pass "GET /api/health → 200" || fail "GET /api/health → $code"
redir=$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' -m 20 "http://$DOMAIN/")
[[ "$redir" == 301\ https://$DOMAIN/* ]] && pass "http:// redirects to https:// ($redir)" || fail "http:// → $redir"

section "5. Tenant branding loads for $DOMAIN"
pub=$(curl -sS -m 20 "https://$PLATFORM/api/v1/branding/public?host=$DOMAIN")
if echo "$pub" | grep -q '"source":"custom_domain"'; then pass "branding resolves to the tenant (source=custom_domain)"; else fail "branding not resolved for the host: $(echo "$pub" | head -c 200)"; fi
ask=$(curl -sS -o /dev/null -w '%{http_code}' -m 20 "https://$PLATFORM/api/v1/branding/tls-ask?domain=$DOMAIN")
[ "$ask" = 200 ] && pass "tls-ask approves $DOMAIN" || fail "tls-ask → $ask (the domain isn't verified, is suspended, or its plan/partner lacks custom domains)"

section "6. Host-header spoofing is refused"
spoof=$(curl -sS -o /dev/null -w '%{http_code}' -m 20 --connect-to "$DOMAIN:443:$PLATFORM:443" -H "Host: $PLATFORM" "https://$DOMAIN/")
[ "$spoof" = 421 ] && pass "SNI $DOMAIN with Host $PLATFORM → 421" || fail "SNI/Host mismatch answered $spoof (expected 421)"

section "7. Other tenants and the platform keep working"
code=$(curl -sS -o /dev/null -w '%{http_code}' -m 20 "https://$PLATFORM/api/health")
[ "$code" = 200 ] && pass "https://$PLATFORM/api/health → 200" || fail "https://$PLATFORM/api/health → $code"
for other in "${OTHERS[@]}"; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' -m 20 "https://$other/")
  [ "$code" = 200 ] && pass "https://$other/ → 200" || fail "https://$other/ → $code"
done

section "Renewal"
echo "  · Caddy renews about 30 days before expiry on its own. On the server:"
echo "      sudo journalctl -u caddy | grep -iE 'renew|obtain' | tail"
echo "  · The certificate monitor in the backend re-checks every active domain daily and flags one"
echo "    that is within 14 days of expiry without renewal (Super Admin → Partner → Domains)."

echo
if [ "$FAILED" = 0 ]; then echo "ALL CHECKS PASSED for $DOMAIN"; else echo "SOME CHECKS FAILED for $DOMAIN"; fi
exit "$FAILED"
