#!/bin/sh
# Applies a new image or new settings from .env without a gap in search: ./update.sh
#
# A second server starts beside the first, on the same index. Once it is ready it gets the requests.
# The first one answers those it has, finishes its step and stops. It starts again as the new
# version, gets the requests back, and the second one stops the same way. A server that does not get
# ready gets no request: the one that answers goes on.
set -eu
cd "$(dirname "$0")"

compose() { docker compose --profile update "$@"; }
in_proxy() { compose exec -T proxy "$@"; }
start() { compose up --detach --no-deps --wait "$1"; }
logs() { compose logs --no-log-prefix --tail 20 "$1" >&2; }

# Waits until the proxy has an answer to every request it gave this server.
answered() {
  while in_proxy wget -qO- http://127.0.0.1:2019/reverse_proxy/upstreams |
    grep -Eq "\"address\":\"$1:7700\",\"num_requests\":[1-9]"; do sleep 1; done
}

remove_next() { compose rm --stop --force groveindex-next; }

# Set already when an earlier update was interrupted after the switch: this one goes on from there.
if ! in_proxy test -e /run/groveindex/next; then
  trap remove_next EXIT
  trap 'exit 1' HUP INT TERM
  if ! start groveindex-next; then
    logs groveindex-next
    echo "The new version did not get ready. Nothing changed: the server before it goes on answering." >&2
    exit 1
  fi
  in_proxy touch /run/groveindex/next
  trap - EXIT HUP INT TERM
fi

answered groveindex
if ! start groveindex; then
  logs groveindex
  echo "The second server goes on answering. Correct .env, then run this again." >&2
  exit 1
fi
in_proxy rm /run/groveindex/next
answered groveindex-next
remove_next
echo "Updated."
