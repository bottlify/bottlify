# The WebKitGTK stand

What a Safari tab holds and makes, looked at in WebKitGTK 2.52.6 on Linux, where a page's process can
be read from outside. Working scripts of one investigation, put here so that a check in Safari can be
run again; not linted, no catalog entry, not to be landed on `dev` or `main` as they are.

## Setting it up

`STAND` is a folder outside the repository (some 6 GB free), `REPO` the checkout. The scripts read each
other and write their runs there, so they are copied into it:

    export STAND=/path/to/stand REPO=/path/to/bottlify
    mkdir -p $STAND/out && cp -r $REPO/tools/run/webkit-stand/{m,sum,pasr,walk} $STAND/ && cd $STAND/pasr
    gcc -O1 -o pasread pasread.c -ldl; for t in snap bottle fullgc; do gcc -O2 -o $t $t.c; done

Beside them it needs:

- WebKitGTK 2.52.6 (`2.52.6-0ubuntu0.24.04.2`) with its MiniBrowser, and Xvfb. `capture.sh`, `snap.c` and
  `fullgc.c` hold offsets of that one library: another version needs them found again.
- `$STAND/dbg/x`: the two `-dbgsym` packages of it, unpacked by `dpkg -x`; `$STAND/out/nm-all.txt`:
  `nm -C` of the JavaScriptCore `.debug` file among them.
- `$STAND/named`: a checkout after `npm ci` and a build, whose `node_modules` each tree is given.
- `$STAND/c80/repo`: a clone of Cellar.
- `$STAND/bn/doom3`: the bundle of the Doom 3 demo (`BOTTLIFY_BUNDLES`), never in the repository. The
  round is walked over the places of `walk/round.json`.

`bash m/build.sh HASH` makes a commit's two trees (`zHASH`, and `zHASHm` with the names of its source) over
the Cellar it pins. Each run ends by a line `NAME-done` in `out/r7.done`; its files lie in `pasr/NAME`.

## What answers what

| Question | Run | Read |
| --- | --- | --- |
| What lives in the tab after a round of Doom 3 | `m/one.sh NAME HASH CELLAR 230 '{}'` | `c/table.txt` |
| What lies uncollected: looks at the load's end, the round's end, after two full collections | `m/left.sh`, same words | `b`, `u`, `c`: `table`, `blocks`, `sizes`, `shapes`; `unmet.mjs` |
| The same through three level changes | `m/levels.sh` | |
| Who makes the garbage of the round, by function | `m/made-round.sh HASH doom3 NAME WAITMARK` (WAITMARK: a line of `r7.done` to wait for) | `siteround.py NAME` |
| Buffers and textures made and released (`churn9.exe`) | `m/churn-plain.sh HASH NAME SECONDS` | `plain.py NAME` |
| What of them still lives | `m/churn-gc.sh HASH NAME 266 246` with `EXE=.../churn9.exe` | `u/shapes.txt`, then `whostrong.mjs` |
| Frames that stand, and what each thread did meanwhile | `m/long.sh NAME HASH ROUNDS SECONDS` | `longs.py`, `stood.jsonl` |

`SOUND=1` adds the speaker, `CORK='{"emitRust":"alone"}'` the translator's options.

## What misled us

- An option a build does not know passes unsaid: look for `emitRust` in the tree before writing that a
  run used the Rust translator.
- A level's load ends 87 to 132 s into a run. Count the round from its end (`siteround.py`), never by the
  run's clock.
- The machine's speed swings threefold between runs: frame rates of two runs are not comparable. Two
  runs of one build differ by about 1 MB in what the graphics thread makes in 76 s.
- The card is a stand-in inside the tab: no GPU process, and its own timers may hide a wake WebKit lost.
  A clean result on such a stall proves nothing.
- The snapshots (`snap.pages`, `pieces`) take about 1 GB a look: delete them once read.
