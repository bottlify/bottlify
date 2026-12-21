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

| Date | Idea | Gain | Cost | Status | Settled by |
| --- | --- | --- | --- | --- | --- |
| 2026-12-21 | no relink at all (`relinkAfter` 0), so no region is emitted twice | `tools/translator/live-modules.mjs` 32-bit, one executor: functions made 13 340 -> 7 723 (-42 %), peak alive before a collection 6 544 -> 4 362 (-33 %); peak held 4 412 -> 4 361 | stand, 7 rounds, one run: calls4096-scatter-x87 102 -> 94 MIPS (noise ±3.6 %), lua-x87 1 574 -> 1 476 (±8.3 %), 64-bit within ±12 % | open | Doom 3 512 MB both ways: Electron allocation profile, Safari footprint at peak and after load, fps after load; or a relink that reuses a batch's compiled code |
