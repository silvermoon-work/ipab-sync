#!/bin/sh
set -eu
jar=${1:?usage: sh check.sh /absolute/path/to/tla2tools.jar}
cd "$(dirname "$0")"
work=.sync-tlc-$$
mkdir "$work"
trap 'rm -rf "$work"' EXIT
run() {
    echo "=== $1 ==="
    rc=0
    java -Xmx1G -cp "$jar" tlc2.TLC -workers 1 -fp 0 -metadir "$work" \
        -config "$1" Sync > "$work/log" 2>&1 || rc=$?
    cat "$work/log"
    if [ "$#" = 2 ]; then
        test "$rc" -eq 12
        grep -Fq "Error: Invariant $2 is violated." "$work/log"
    else
        test "$rc" -eq 0
        grep -Fq 'Model checking completed. No error has been found.' "$work/log"
    fi
}
run Negative Safe
run Shortest Safe
run Cover NoWitness
run Replay
run Sync
run Unattended
run Live
echo "All expected counterexamples and positive checks confirmed."
