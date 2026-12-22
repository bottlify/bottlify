# Unlanded work

Not to be merged: work stopped halfway on 2026-12-22, kept so that it can be taken up again. The commit that
holds this folder is reverted once its parts have landed. The scripts are scratch: terse, unlinted, untested.

They read one variable, `S`, a work folder: `$S/m` holds the scripts, `$S/c6` a clone with
`node_modules` and the probes applied, `$S/bn` the bundles, `$S/dl` the unpacked game, `$S/prof` the
player profile (`config.cfg`, and `active.txt` with the three letters `abc`), `$S/out` the logs, `$S/tl` the
captures.

## frame-timeline: who holds a frame

`probes.patch` applies to ae8db0f8a. It records into a ring, between two messages on a BroadcastChannel:
each run of a guest thread on the engine's thread, each placement on an executor, sleeps, wakes and by
whom, traps by name and where they were answered, presents, and the controller's phases between turns.

Order of use: `codp.sh` starts Call of Duty 4 on its level, `no.py` answers its settings box, `con.py` waits
for its "Load time" line, `cap.sh <name> <seconds>` takes a capture (some 100 s after the load: code
is still being optimised before that), then

- `blame.mjs <capture> <thread,...>`: a frame as that thread lives it, its waits split by what the waker did
- `ceil.mjs`: the ceilings and the answers waited for, by function; `slices.mjs`: places and calls of each thread
- `rate.mjs`: instructions a second; `path.mjs`: the engine's thread and every thread's shares
- `crit.mjs`: the critical path walked back from Present. It also follows a poller's own sleeps, so
  `blame.mjs` is the one to read
- `sched.py`: time the kernel kept a thread waiting for a processor; `pro.mjs`, `mix.mjs`: CPU profiles
- `arm.sh`: one whole run with given flags, for comparing two

To be whole: one probe module behind a switch in place of the patch; a test on a small program whose
waits are known; one tool with a catalog entry and a sample. Known faults: `cap.sh` piped into `head`
leaves its receiver on port 8155, and the next capture then lands in the old folder; `ceil.mjs` hung on a
capture taken 45 s after the load, cause not looked for; `mix.mjs` counts instructions statically.

## signature.patch: signatures read without garbage

Applies to 062db7af3 (com-wide). 21.16 to 2.47 MiB allocated at a Direct3D 9 program's start, 10.14 to 1.22
for a console one (Chromium). `sigsame.mjs` compared 168 498 answers with the old module's, none different; it
wants that module as `$S/out/signature-old.js` and the new tree as `$S/gw`. To be whole: com-wide on
`cork`, then the full suite, which was not run (113 test files were).

## assemble.patch: the seam's assembler without garbage

Applies to 4990e8414. 248 routines 8.83 to 4.05 MiB, the bytes of all 355 the same (`rdig.mjs <tree> <out.json>`
prints their digest, d8eb15f07ca19a6b before the change). To be whole: made once in `system/x86.js`, where the assembler has moved, for the seam
and kernel32; `relaid` (`volatile.js`) measured beside it; `check-guest-access` told apart from a write into
the routine's own array.
