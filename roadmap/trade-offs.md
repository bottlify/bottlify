# Trade-offs

Ideas that were measured and gave something at the price of something else: less memory or
garbage for some speed, speed for weight, one workload for another. They are not negative
results, which gave no positive signal; a trade-off is kept here until the owner weighs it,
one line each, grouped by area: when, the idea, what it gave and what it cost (each one number
with its conditions), its status, and what would settle it. "open" is waiting to be weighed,
"taken" went in (the commit says how), "declined" was weighed and left out (the line says why),
"stale" stands on code or conditions that have changed. A new entry is one line here, plus at
most five lines below its table of conditions the line cannot carry.

## Translator (cork)

| Date | Idea | Gain | Cost | Status | Settled by / revisit when |
| --- | --- | --- | --- | --- | --- |
| 2026-12-21 | no relink at all (`relinkAfter` 0), so no region is emitted twice | `tools/translator/live-modules.mjs` 32-bit, one executor: functions made 13 340 -> 7 723 (-42 %), peak alive before a collection 6 544 -> 4 362 (-33 %); Doom 3 512 MB, Electron, 110 s: allocated 3 767 -> 3 055 MiB (-19 %) | Doom 3 the same run: fps over the last 15 s 23.0 -> 6.3, guest instructions 55.6 -> 48.7 G; Safari 26.6.2: game reached at ~165 s against ~95 s, footprint after load 2 866 MB, not below the 2 7xx-2 9xx MB with relinks | declined: calls between small batch modules cost every frame what the relink removes once | a relink that reuses a batch's compiled code instead of emitting it again |

Doom 3 runs: dev bd4c47c4a, `--route --worker --graphics-worker --coi --memory 512`, compressed
textures, one run an arm, quiet M-series Mac (8 GB); Safari footprint of the WebContent process
every 15 s for 180 s.
