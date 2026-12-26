# Small buffers cut from one room

Status: plan, no code, 2026-12-26. Figures are from Doom 3's demo (`demo_mc_underground`, bundle
`dc0338c9a343`) on dev d51215313c: Chrome headless in a cloud container, `game.mjs --fake-gpu
--concurrency 1 --memory 512`, one core for the program, V8's trial `turbolev` off, sound off,
the CPU profiler on. The processor's model and power plan: not recorded.

## What happens

As the player first sees the place `528 -832 128`, one frame takes half a second and those after
it 100 ms. The place was found by walking the map's 23 `info_location`s, 4 s each; moved from the
first of the walk to the 13th, the long frame moved with it.

| Run | Longest frame there | Of it the engine waits for the graphics ring |
| --- | --- | --- |
| as dev has it, the place 1st | 521 ms | 178 ms |
| as dev has it, the place 13th | 534 ms | 344 ms |
| short rooms cut from a block (experiment) | 149 ms | under 3 ms |
| the same again | 218 ms | under 10 ms |

In the second of these runs the game defined some 740 vertex buffers in those 4 s, 4 MB in all.
It read no file there, and uploaded no more than half a megabyte of texels (the first run).

Each `glBufferData` of a new buffer holds a room of its own in the run's cache (`storeFor`,
`cache/scratch.js` `roomOf`), and the graphics thread asks the cache's keeper for it and stands
until it answers: 740 asks, 454 ms, some 0.6 ms each. The keeper is the engine's thread, which
runs the game meanwhile, or waits for room in the ring the graphics thread is not reading. The
experiment asked 13 and 14 times instead, 8 and 9 ms.

## What is not known

- That this is the Mac's hitch (744 to 976 ms in Safari, 183 to 291 ms in Chrome). It fits what
  was seen there: the store of translations changes nothing, one place of the lap, long frames in
  a row. Two figures decide it, read before and after the place: the graphics layer's rooms taken
  for `gl/buffer`, and its ring's `waitedMs` and `waitedMost`. If neither jumps, it is another.
- What the GPU adds: none here. The 100 ms frames that follow are the scene's own work on this
  machine, on the second visit too, and this plan does not shorten them.

## What to do

1. **Short rooms are cut from a block.** `createScratches` holds a block of 1 MiB and cuts holds of
   up to 64 KiB from it, by size class; one let go is the next of its class, and a block with
   nothing in it goes back. It is one mechanism for every caller of `hold` (OpenGL, Direct3D 8 to
   11, GDI), in the guest's memory as now. The spare rooms by name (`SPARE_BYTES`) then serve long
   rooms alone.
2. **The next block is asked before it is needed**, once the current one is three quarters full, so
   that no draw waits for it. Whether the keeper can be asked without a wait is to be looked at.
3. **Then measured again**, for what is left of the 149 to 218 ms: the game's own code and playing
   its commands.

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
