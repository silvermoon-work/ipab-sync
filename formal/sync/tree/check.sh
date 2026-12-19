#!/bin/sh
set -eu
jar=${1:?usage: sh check.sh /absolute/path/to/tla2tools.jar}
case "$jar" in /*) ;; *) jar="$PWD/$jar" ;; esac
sha=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
printf '%s  %s\n' "$sha" "$jar" | shasum -a 256 -c -
cd "$(dirname "$0")"
work=.tree-tlc-$$
mkdir "$work"
trap 'rm -rf "$work"' EXIT
run() {
    echo "=== $1 ==="
    rc=0
    java -Djava.io.tmpdir="$PWD/$work" -Xmx640m -cp "$jar" tlc2.TLC \
        -workers 1 -fp 0 -metadir "$work/states" -config "$1" Tree > "$work/log" 2>&1 || rc=$?
    cat "$work/log"
    test "$rc" -eq "$2"
    grep -Fq "$3" "$work/log"
}
run Ack 13 'Error: Action property CheckPush is violated.'
run Equal 12 'Error: Invariant Safe is violated.'
run Split 12 'Error: Invariant Safe is violated.'
run Cover 13 'Error: Action property NoSibling is violated.'
run Tree 0 'Model checking completed. No error has been found.'
echo "Tree: three counterexamples, sibling witness and positive checks confirmed."
