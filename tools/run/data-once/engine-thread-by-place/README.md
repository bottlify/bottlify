# What the engine's thread makes and keeps, by function

Measured 2026-12-25 on 5043988b6 (Cellar f466fa2), Chrome 159, a 4-core VM with nothing beside,
one executor, `--fake-gpu`. For reading, not for a gate; not to be landed.

Each `.tsv`: thread, bytes, of them boxed numbers, samples, the function and its first line;
functions under 64 KiB left out, `ALL` the thread's sum. `worker.js` is the engine's thread,
`translator.worker.js` the translator's.

- `*-garbage-*`: all that was allocated, collected or not, a sample each 32 KiB. Doom 3 from the
  start for 95 s (load and level), System Shock for 155 s (mostly load). `doom3-phone-*`: cork as
  it runs on JavaScriptCore.
- `*-kept-*`: of what was allocated since the start, what outlived a full collection at the end, a
  sample each 8 KiB. The tool has no switch for it yet: `HeapProfiler.startSampling` was asked
  without `includeObjectsCollectedByMajorGC` and `...ByMinorGC`, and `collectGarbage` before
  `stopSampling` (`tools/lib/profile.mjs`).

The command, for a hash of its own checkout:

    BOTTLIFY_BUNDLES=<dir> node tools/run/game.mjs doom3-demo --worker --graphics-worker --coi \
        --memory 512 --executors 1 --fake-gpu --args '+set com_skipIntroVideos 1
        +set r_fullscreen 0 +set s_noSound 1 +map game/demo_mc_underground' \
        --cork-config '{"timings":true,"emitRust":false}' \
        --run-seconds 100 --cpu-profile 95 --heap-profile
    node tools/read/heap-sites.mjs tools/run/reports/game-<stamp>-heap-0.heapprofile --json

The kept runs and System Shock's ran without `timings`. Two runs of one hash differ by up to 7 %
in a thread's sum.
