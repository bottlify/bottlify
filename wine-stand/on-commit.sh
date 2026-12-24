#!/usr/bin/env bash
# Runs the stand on the engine of a commit, in a worktree of its own beside this checkout.
#
#   CELLAR=<checkout of bottlify/cellar> WINETEST=<winetest.exe or winetest64.exe> \
#       wine-stand/on-commit.sh <commit> <out folder> <stand.mjs options and tests>
#
# The Cellar linked is $CELLAR as it stands. For a commit of before 22 December take the Cellar of
# its own day (CELLAR_BY_DATE=1): the interface moved. Nothing starts from 14 to 17 December.
# A commit of before 24 November has no Cellar and ignores the link.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd -P)
commit=$(git -C "$here" rev-parse --short=9 "$1"); out=$2; shift 2
tree="$(dirname "$here")/stand-$commit"
if [ ! -d "$tree" ]; then
    git -C "$here" worktree add -q --detach "$tree" "$commit"
    mkdir -p "$tree/node_modules/@bottlify"
    for module in core cork installer networking; do
        ln -s "../../modules/$module" "$tree/node_modules/@bottlify/$module"
    done
    cellar=$(cd "$CELLAR" && pwd -P)
    if [ -n "${CELLAR_BY_DATE:-}" ]; then
        day=$(git -C "$here" log -1 --format=%cI "$commit")
        then=$(git -C "$cellar" rev-list -1 --before="$day" HEAD)
        [ -d "$cellar-$then" ] || git -C "$cellar" worktree add -q --detach "$cellar-$then" "$then"
        cellar="$cellar-$then"
    fi
    ln -s "$cellar" "$tree/node_modules/@bottlify/cellar"
fi
exec node "$here/wine-stand/stand.mjs" "$tree" "$WINETEST" "$out" "$@"
