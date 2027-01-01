# Direct3D 7, 8 and 9 drawn in Rust by default: what the owner decides by

Status: an unfinished table, 2026-12-31. The core is in the package and off (`graphics.rust`). It is
drawn by default once a frame of it is no worse than JavaScript's in the programs below; then the
renderer in JavaScript leaves the package and stays the tests' reference.

A cell is one arm's runs, each value given, of the same scene by the same person's or script's steps.
`-` is not measured. A value of another build than the row's is not put in it.

## By program

Each wants three runs an arm. JavaScript | Rust.

| Program | API | Machine | Build | Runs | Frames a second | p99, ms | Graphics process, MB | Losses | Picture |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Call of Duty 4 | 9 | stand | 093b045086 | 2 \| 2 | 28.2 29.1 \| 29.4 27.9 | 67.0 66.6 \| 73.1 61.4 | 127 123 \| 162 159 | none | whole, by one shot of the Rust arm on 145cdc481 |
| Warcraft 3 | 8 | stand | 093b045086 | 2 \| 2 | 30.3 29.5 \| 33.9 33.3 | 43.9 42.4 \| 37.4 39.1 | 90 94 \| 84 84 | none | the same |
| Call of Duty 4 | 9 | stand | 3847f1208 | - \| 1 | - \| 29.1 | - \| 62.7 | - | not told | the movie and the fight whole |
| Warcraft 3 | 8 | stand | 3847f1208 | - \| 1 | - \| 35.5 | - \| 36.8 | - \| 86 | none | portrait, panel and selection as JavaScript's |
| Dead Space | 9 | Mac | - | - | - | - | - | - | - |
| The Sims 2 | 9 | Mac | - | - | - | - | - | - | - |
| Don't Starve | - | Mac | - | - | - | - | - | - | - |

The stand: Chrome 159.0.8154.112, an NVIDIA L4, driver 620.73.04, the test page, Cellar 483f578; the
power plan not recorded. Call of Duty 4 is `bog_a` for 240 s with 1024 MB, frames a second after the
75th. Its graphics thread was busy 70 71 | 48 46 %. No program of Direct3D 7 is in the list, and none
was measured.

## What was behind, and stands now

| What | JavaScript | Rust then | Rust now |
| --- | --- | --- | --- |
| Call of Duty 4, passes a frame | 4.98 5.00 | 10.25 10.09 (093b045086) | 4.81 (145cdc481) |
| Call of Duty 4, first frame of a fight, ms | 1457 1422 | 1762 1894 (093b045086) | 1732 (3847f1208) |
| Call of Duty 4, textures of the movies, MB | 14 | 42 (093b045086) | 42 (3847f1208); 6f80e6685 not run in the game |
| Call of Duty 4, fences of a level's load, ms | 340 331 | 807 808 (093b045086), 686 (145cdc481) | 454 (3847f1208) |
| Warcraft 3, a lock of the back buffer, ms | 11.6 | 8.6-9.3 (093b045086) | 6.8 (3847f1208) |

## What stands in the way beside the table

- **64 bits: JavaScript.** A 64-bit program is drawn by it whatever is asked for: the core addresses 32 bits
  (`drawnInRust` in `remote/apis.js`). The renderer in JavaScript cannot leave the package before the
  core takes a pointer of 64, as OpenGL's does in two parts (`opengl-core/live/far.mjs`).

## Not looked at

- Safari with the core drawing: only the probe of its index rules ran there
  (`tools/run/webkit-probe/index-order.html`).
- The pixels of `d3d9-compare` on a real card since 2026-12-31's changes: on SwiftShader alone.
- A long run: whether anything grows in an hour.
