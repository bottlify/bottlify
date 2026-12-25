# Regions the Rust emitter refuses for room, in Doom 3

2026-12-25, 2918c478f with `{"timings":true,"emitRust":"alone"}`, Cellar f466fa2, Doom 3's demo,
map game/demo_mc_underground, 512 MB, one executor, Chrome 159: four runs from an empty store.
For reading, not to be landed.

`room.tsv`: every entry the journal names as left for `room`, in how many of the four runs, and
its bytes, blocks and instructions. The sizes were NOT taken in the run: `room.mjs` forms each
entry anew from Doom3.exe with no options, so without what ran, and may be larger than the
region that was refused. Those the game's DLL has are only named: it lies elsewhere each time
its image is not at hand to form from.
