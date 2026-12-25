#!/bin/sh
# Applies a new image or new settings from .env without a gap in search: ./update.sh
#
# A second server starts beside the first, on the same index. Once it is ready it gets the requests.
# The first one answers those it has, finishes its step and stops. It starts again as the new
# version, gets the requests back, and the second one stops the same way. A server that does not get
# ready gets no request: the one that answers goes on.
set -eu
cd "$(dirname "$0")"

flag=/run/groveindex/next
lock=.update.lock
phase=before

say() { echo "$*" >&2; }
# With two servers that take the index over by themselves, the other one answers meanwhile.
if grep -q '^GROVEINDEX_TAKE_OVER=true' .env 2>/dev/null; then
  say "This index has a second server on another host. Update one host at a time instead:"
  say "docker compose up --detach, and the other host once this one answers /readyz."
  exit 1
fi
compose() { docker compose --profile update "$@"; }
# Before anything is changed.
images=$(compose config --images)
for image in $images; do ./image.sh "$image"; done
in_proxy() { compose exec -T proxy "$@"; }
container() { compose ps --all --quiet "$1" | head -n 1; }
healthy() {
  [ "$(docker inspect --format '{{.State.Health.Status}}' "$(container "$1")" 2>/dev/null)" = healthy ]
}
# Linux shows each process in /proc, also where `ps` is not installed.
runs() { [ -e "/proc/$1" ] || ps -p "$1" >/dev/null 2>&1; }

# The folder or volume of a server's index, and which index in it.
place() {
  docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}
{{range .Config.Env}}{{println .}}{{end}}' "$1" | grep -E '^/|^GROVEINDEX_(INDEX|COLLECTION)=.' | sort
}

# Starts a server with what .env says now, and waits until it is ready. It must open the index of
# the other server, which answers meanwhile.
start() {
  compose create "$1" || return 1
  new=$(container "$1")
  old=$(container "$2")
  if [ -n "$old" ] && [ "$(place "$new")" != "$(place "$old")" ]; then
    say "GROVEINDEX_DATA, GROVEINDEX_INDEX or GROVEINDEX_COLLECTION in .env names another index."
    say "An update keeps the index. docs/deploy.md says how to move one to another disk."
    return 1
  fi
  # The start period in nanoseconds, then three failed checks 30 s apart.
  period=$(docker inspect --format '{{printf "%d" .Config.Healthcheck.StartPeriod}}' "$new") || return 1
  if ! compose up --detach --no-deps --wait --wait-timeout $((period / 1000000000 + 120)) "$1"; then
    compose logs --no-log-prefix --tail 20 "$1" >&2
    return 1
  fi
}

# Waits until the proxy has an answer to every request it gave this server. Fails when the proxy
# does not say.
answered() {
  while :; do
    upstreams=$(in_proxy wget -qO- http://127.0.0.1:2019/reverse_proxy/upstreams) || return 1
    case $upstreams in
      *"\"address\":\"$1:7700\",\"num_requests\":"[1-9]*) sleep 1 ;;
      *) return 0 ;;
    esac
  done
}

# The requests go to the first server before the second one goes.
remove_next() {
  in_proxy rm -f $flag || true
  answered groveindex-next || true
  compose rm --stop --force groveindex-next
}

leave() {
  code=$?
  trap '' HUP INT TERM
  if [ $phase = starting ]; then remove_next || true; fi
  if [ $phase = switched ]; then
    say "The update is not finished: the second server answers. Run this again to finish it."
  fi
  rm -f $lock
  exit $code
}

# One update at a time. The lock names the process that holds it, so a killed one's is taken over.
if ! ln -s $$ $lock 2>/dev/null; then
  holder=$(readlink $lock || true)
  if [ -n "$holder" ] && runs "$holder"; then
    say "Another update runs, as process $holder. If that is another program, delete $lock."
    exit 1
  fi
  rm -f $lock
  ln -s $$ $lock
fi
trap leave EXIT
trap 'exit 1' HUP INT TERM

# An earlier update was interrupted after the switch. This one goes on from there. It begins again
# when only the first server is healthy, and never removes the second one while the first is not.
if in_proxy test -e $flag; then
  if ! healthy groveindex-next && healthy groveindex; then
    remove_next
  else
    phase=switched
  fi
fi

if [ $phase = before ]; then
  phase=starting
  if ! start groveindex-next groveindex; then
    say "The new version did not get ready. Nothing changed: the server before it goes on answering."
    exit 1
  fi
  in_proxy touch $flag
  phase=switched
fi

answered groveindex
start groveindex groveindex-next
remove_next
phase=done
echo "Updated."
