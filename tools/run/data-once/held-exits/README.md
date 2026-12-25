# Regions that leave held at their own entry, by the phone's settings

2026-12-25, dev 5a6e91e1b, Cellar f466fa2, Doom 3, 512 MB, Chrome 159. For reading, not to be landed.

- `forced-steps.txt`: the report's line of the run with 76,100 forced steps in 120 s, a row an
  address, whole; what the report keeps (its ten busiest).
- `looks-of-another-run.txt`: a run with 1,138 in 40 s of the level: the registers before the step,
  the frame table's entry of each one's frame (low half: 1 CHECK, 2 SEAM, 4 CLOSED) and the flags
  of the 16 pages of that frame, and 60 bytes of the code.
- `counters.patch`: the counters, over 5a6e91e1b. `why.mjs`: what runs the game and asks for them.

    node tools/run/game.mjs doom3-demo --worker --graphics-worker --coi --fake-gpu --memory 512 \
        --executors 1 --args '+set com_skipIntroVideos 1 +set r_fullscreen 0 +set s_noSound 1
        +map game/demo_mc_underground' --run-seconds 120 --cork-config '{"timings":true,
        "engine":"JavaScriptCore","codeByBytes":false,"flatSpace":false,"maxRegionBlocks":16,
        "relinkAfter":0,"callDepth":64}'

`looks-and-tries.txt`: another run, 4,856 steps in 35 s of the level, with how each `stopAtSeam`
ended, by address (the last lines). The two busiest are loops whose first block has one access:
`mov ecx, [esi+240h]`, then in later blocks `[esi+0c0h]` and `[esi+254h]`, esi 1089ff34h: the
window of the loop spans 1089fff4h to 108a0188h over a seam, and the look plans the first block
alone, where one access makes no window.
