/** Shell scripts that ask the machine of a running server about it. */

/** The last lines of the server's log that match. Fails when the log cannot be read, not when none do. */
const logged = (
  pattern: string,
  log: string,
  most?: number,
) => `found=$(grep -E '${pattern}' ${log})
  status=$?
  [ $status -le 1 ] || exit $status
  printf '%s\\n' "$found"${most ? ` | tail -n ${most}` : ""}`;

const LOG = "/tmp/server.log";
/** The log's lines of upkeeps and slow publishes. */
export const work = (log = LOG) => logged('"event":"(upkeep|publish)"', log);
/** The last requests that failed, as the server logged them: request, id and reason. */
export const failures = (log = LOG) => logged('"failure":', log, 5);

/** The index folder's files, newest first, how many data files each table has, and those its newest version names in vain. */
export const FILES = `cd /data
  find . -name '*.lance' -type d | while read -r table; do
    newest=$(ls -t "$table"/_versions/*.manifest 2>/dev/null | head -1)
    [ -n "$newest" ] || continue
    echo "newest $newest"
    echo "holds $(grep -aoE '[01]{24}[0-9a-f]{26}\\.lance' "$newest" | sort -u | wc -l) $table"
    grep -aoE '[01]{24}[0-9a-f]{26}\\.lance' "$newest" | sort -u | while read -r file; do
      [ -e "$table/data/$file" ] || echo "missing $table/data/$file"
    done
  done
  find . -type f -printf '%TY-%Tm-%TdT%TT %s %p\\n' | sort -r`;

/** Where it runs, what it has of processors, memory and disk, what other machines took of the processors, and its server's age. */
export const MACHINE = `cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -E '^CLOUDFLARE_(REGION|LOCATION)=' | sort -u
  echo "processors $(nproc)"
  awk -F': ' '/model name/ { print "kind " $2; exit }' /proc/cpuinfo
  awk '/^cpu / { print "busy " int(($2 + $3 + $4) / 100) " s, stolen " int($9 / 100) " s, waiting for the disk " int($6 / 100) " s" }' /proc/stat
  awk '/MemTotal/ { print "memory " int($2 / 1024) " MiB" }' /proc/meminfo
  df -Pm /data | awk 'NR == 2 { print "disk " $2 " MiB, free " $4 " MiB" }'
  echo "index $(du -sm /data 2>/dev/null | cut -f1) MiB"
  for resource in cpu io; do
    file=/proc/pressure/$resource
    if [ -r "$file" ]; then
      awk -v r="$resource" '{print r " pressure " $0}' "$file"
    else
      echo "$resource pressure unavailable"
    fi
  done
  for p in $(grep -la 'gid[x]' /proc/[0-9]*/cmdline); do
    awk -v up="$(cut -d. -f1 /proc/uptime)" '{ print "server up " up - int($22 / 100) " s" }' "\${p%cmdline}stat"
  done 2>/dev/null | sort -k3 -n | tail -1`;
