#!/bin/sh
# POSIX shell, curl >= 7.55, stat, sed. Keep the bearer token out of argv and logs.
set -eu
umask 077

fail() {
    echo "$*" >&2
    exit 1
}

usage() {
    fail "Usage: $0 apply https://CENTER {ws|wss}://NODE/ws /absolute/NEW_DIR | $0 run /absolute/DIR | $0 once /absolute/DIR"
}

request() {
    protocol=$1
    shift
    curl -q --globoff --silent --show-error --max-time 12 --proto "=$protocol" "$@"
}

check_urls() {
    case "$center" in https://*) ;; *) usage ;; esac
    case "$node" in
        ws://*/ws) health_protocol=http ;;
        wss://*/ws) health_protocol=https ;;
        *) usage ;;
    esac
    host=${node#*://}
    host=${host%/ws}
    for authority in "${center#https://}" "$host"; do
        case "$authority" in ''|*[!][a-z0-9.:-]*) usage ;; esac
    done
}

case "${1-}" in
    apply|ensure)
        [ "$#" -eq 4 ] || usage
        center=$2
        node=$3
        dir=$4
        case "$dir" in /*) ;; *) usage ;; esac
        check_urls
        if [ "$1" = ensure ] && [ -d "$dir" ]; then
            [ "$(stat -c '%a' "$dir")" = 700 ] && [ "$(stat -c '%a' "$dir/header")" = 600 ] &&
                [ -s "$dir/header" ] && [ "$(cat "$dir/center")" = "$center" ] &&
                [ "$(cat "$dir/node")" = "$node" ] || fail "Check saved registration and permissions"
            id=$(cat "$dir/id")
            case "$id" in *[!0-9a-f]*) fail "Invalid registration ID" ;; esac
            [ "${#id}" -eq 16 ] || fail "Invalid registration ID"
            echo "Reusing registration: $id"
            exit 0
        fi
        mkdir -m 700 "$dir" || fail "Choose a new private directory"
        trap 'rm -f "$dir/reply"; rmdir "$dir" 2>/dev/null || :' EXIT
        status=$(request https --max-filesize 1024 -o "$dir/reply" -w '%{http_code}' \
            -H 'Content-Type: text/plain' --data-raw "$node" "$center/v1/register")
        [ "$status" = 201 ] || fail "Registration failed (HTTP $status)"
        # The registry sends one compact JSON object. Only extract exact hex fields.
        id=$(sed -n 's/^{"id":"\([0-9a-f]\{16\}\)","token":"[0-9a-f]\{64\}"}$/\1/p' "$dir/reply")
        [ "${#id}" -eq 16 ] || fail "Invalid registry response"
        sed -n 's/^{"id":"[0-9a-f]\{16\}","token":"\([0-9a-f]\{64\}\)"}$/Authorization: Bearer \1/p' \
            "$dir/reply" > "$dir/header"
        printf '*\n' > "$dir/.gitignore"
        printf '%s\n' "$id" > "$dir/id"
        printf '%s\n' "$center" > "$dir/center"
        printf '%s\n' "$node" > "$dir/node"
        echo "Pending approval: $id"
        exit 0
        ;;
    once|run)
        [ "$#" -eq 2 ] || usage
        dir=$2
        case "$dir" in /*) ;; *) usage ;; esac
        [ "$(stat -c '%a' "$dir")" = 700 ] && [ "$(stat -c '%a' "$dir/header")" = 600 ] ||
            fail "Registration directory and header must be private (0700 and 0600)"
        IFS= read -r center < "$dir/center"
        IFS= read -r node < "$dir/node"
        check_urls
        ;;
    *) usage ;;
esac

heartbeat() {
    # Only the credential-free node probe may use HTTP. Never follow redirects.
    health=$(request "$health_protocol" -o /dev/null -w '%{http_code}' "$health_protocol://$host/healthz") || return 1
    [ "$health" = 204 ] || { echo "Node health check failed (HTTP $health)" >&2; return 1; }
    status=$(request https -o /dev/null -w '%{http_code}' -H "@$dir/header" -X POST "$center/v1/heartbeat") || return 1
    case "$status" in
        204) echo online ;;
        202) echo pending ;;
        403) fail 'Registration rejected, expired or revoked. Check with the center operator.' ;;
        *) echo "Heartbeat failed (HTTP $status)" >&2; return 1 ;;
    esac
}
if [ "$1" = once ]; then
    heartbeat
else
    while :; do
        heartbeat || :
        sleep 30
    done
fi
