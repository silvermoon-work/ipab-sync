#!/bin/sh
set -eu
jar=${1:?usage: sh check.sh /absolute/path/to/tla2tools.jar}
cd "$(dirname "$0")"
work=.recovery-tlc-$$
mkdir "$work"
trap 'rm -rf "$work"' EXIT
run() {
    echo "=== $1 ==="
    rc=0
    java -Xmx384m -Djava.io.tmpdir="$PWD/$work" -cp "$jar" tlc2.TLC -workers 1 -fp 0 -metadir "$work/$1" \
        -config "$1" Recovery > "$work/log" 2>&1 || rc=$?
    cat "$work/log"
    test "$rc" -eq "$2"
    grep -Fq "${3:-Model checking completed. No error has been found.}" "$work/log"
}
run Guess 12 'Error: Invariant Baseline is violated.'
run Forget 13 'Error: Action property NoLateContent is violated.'
run Rollback 13 'Error: Action property NoLateContent is violated.'
run Reuse 12 'Error: Invariant NoLate is violated.'
run BlindSafe 0
run Blind 12 'Error: Invariant FailureWitness is violated.'
run Guarded 0
run Unreliable 13 'Error: Temporal properties were violated.'
run Live 0
echo 'All recovery checks matched.'
