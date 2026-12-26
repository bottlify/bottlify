# Small buffers cut from one room

Status: plan, no code, 2026-12-26. Figures are from Doom 3's demo (`demo_mc_underground`, bundle
`dc0338c9a343`) on dev d51215313c: Chrome headless in a cloud container, `game.mjs --fake-gpu
--concurrency 1 --memory 512`, one core for the program, V8's trial `turbolev` off, sound off,
the CPU profiler on. The processor's model and power plan: not recorded.

## What happens

The player was put at each of the map's 23 `info_location`s for 4 s. Where he first sees many
things the graphics thread waits for room at each new buffer. Two places show it:

| Longest frame | dev | short rooms cut from a block (experiment) |
| --- | --- | --- |
| `2256 -1088 128`, inside the level, seen before the other | 141 ms (87 the wait) | 57, 59 ms |
| `528 -832 128`, most likely outside it | 534 ms (344 the wait), 521 | 149, 218 ms |

**The second is no hitch of play.** The game runs 49 to 54 million instructions a frame there,
against 2 to 10 at the rest: it draws the whole map, as from a place in no area of the level. It
shows what an ask costs, 740 at once, and not what a player meets. The first is one frame in one
run, and a jump: a player who walks there sees it by parts. No walk was measured.

At the second place the game defined some 740 vertex buffers in 4 s, 4 MB in all.
It read no file there, and uploaded no more than half a megabyte of texels (the first run).

Each `glBufferData` of a new buffer holds a room of its own in the run's cache (`storeFor`,
`cache/scratch.js` `roomOf`), and the graphics thread asks the cache's keeper for it and stands
until it answers: 740 asks, 454 ms, some 0.6 ms each. The keeper is the engine's thread, which
runs the game meanwhile, or waits for room in the ring the graphics thread is not reading. The
experiment asked 13 and 14 times instead, 8 and 9 ms.

## What is not known

- What it costs in play: a walk through rooms, by the same count of asks, comes before any code.
- The Mac's hitch of 744 to 976 ms was at a place that lies outside the level too, by its own check
  under way; it says nothing for this plan or against it.
- What the GPU adds: none here. The 100 ms frames that follow at the second place are the
  whole map's drawing.

## What to do

1. **Short rooms are cut from a block.** `createScratches` holds a block of 1 MiB and cuts holds of
   up to 64 KiB from it, by size class; one let go is the next of its class, and a block with
   nothing in it goes back. It is one mechanism for every caller of `hold` (OpenGL, Direct3D 8 to
   11, GDI), in the guest's memory as now. The spare rooms by name (`SPARE_BYTES`) then serve long
   rooms alone.
2. **The next block is asked before it is needed**, once the current one is three quarters full, so
   that no draw waits for it. Whether the keeper can be asked without a wait is to be looked at.
3. **Then measured again**, on a walk inside the level.

Price: at most a block ahead and what lies unused in part-filled ones; expected 1 to 4 MB, not
measured. It is well inside the 50 MB allowed.

## Tests, before the code

- The cause, by counting: 700 buffers of 3 KB defined in one frame ask the keeper no more than a
  few times. Red today, at 700.
- Two holds never share a byte; a hold not written whole reads as zero, also in a place used before.
- A block goes back once its last hold is let go, and the run's report counts what is held.
- No room for a block: the hold is asked alone, as today, and a refusal stays a loss said once.
- The memory grows while holds live: every view follows it (`onNow`).
- A seeded gate: random holds, refits and releases, through blocks and without, the same bytes.
