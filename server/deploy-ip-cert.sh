#!/bin/sh
# Certbot deploy hook for the dedicated Caddy service. Run by root.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 077

# Ignore other Certbot lineages. Never grant Caddy access to the ACME account.
[ "${RENEWED_LINEAGE:-}" = /etc/letsencrypt/live/weavora-ip ] || exit 0
dest=/etc/caddy/weavora
install -d -o root -g caddy -m 0750 "$dest"
for file in fullchain.pem privkey.pem; do
    install -o root -g caddy -m 0640 "$RENEWED_LINEAGE/$file" "$dest/$file.new"
done
for file in fullchain.pem privkey.pem; do
    mv -f "$dest/$file.new" "$dest/$file"
done

runuser -u caddy -- caddy validate --config /etc/caddy/Caddyfile
if systemctl is-active --quiet caddy; then
    runuser -u caddy -- caddy reload --force --config /etc/caddy/Caddyfile
fi
