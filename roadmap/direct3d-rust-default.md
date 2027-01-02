# Direct3D 7, 8 and 9 drawn in Rust by default: what was measured

Status: decided, 2027-01-01. The owner has graphics go to Rust without waiting for more comparisons:
what is wanted of it is no garbage, and modules of wasm that talk to each other, not a race with
JavaScript. Since 2027-01-02 Direct3D 7 to 9 have no other renderer: the one in JavaScript is in no
package, and stays in the tree as what the gates hold the Rust to (decisions.md A385). The
table stays as it stood, with its empty cells; the pairs are no more asked for. The measure from here
is the graphics thread's garbage, KB a frame, and its aim is none.

A cell is one arm's runs, each value given, of the same scene by the same person's or script's steps.
`-` is not measured. A value of another build than the row's is not put in it.

## By program

JavaScript | Rust.

| Program | API | Machine | Build | Runs | Frames a second | p99, ms | Graphics process, MB | Losses | Picture |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Call of Duty 4 | 9 | stand | 093b045086 | 2 \| 2 | 28.2 29.1 \| 29.4 27.9 | 67.0 66.6 \| 73.1 61.4 | 127 123 \| 162 159 | none | whole, by one shot of the Rust arm on 145cdc481 |
| Warcraft 3 | 8 | stand | 093b045086 | 2 \| 2 | 30.3 29.5 \| 33.9 33.3 | 43.9 42.4 \| 37.4 39.1 | 90 94 \| 84 84 | none | the same |
| Call of Duty 4 | 9 | stand | 3847f1208 | - \| 1 | - \| 29.1 | - \| 62.7 | - | not told | the movie and the fight whole |
| Warcraft 3 | 8 | stand | 3847f1208 | 3 \| 3 | 32.5 32.6 31.9 \| 35.5 35.3 36.2 | 39.6 39.2 39.6 \| 36.8 36.5 35.5 | 88 90 93 \| 86 85 86 | none | the same |
| Dead Space | 9 | Mac | - | - | - | - | - | - | - |
| The Sims 2 | 9 | Mac | - | - | - | - | - | - | - |
| Don't Starve | - | Mac | - | - | - | - | - | - | - |

The stand: Chrome 159.0.8154.112, an NVIDIA L4, driver 620.73.04, the test page, Cellar 483f578; the
power plan not recorded. Call of Duty 4 is `bog_a` for 240 s with 1024 MB, frames a second after the
75th. Its graphics thread was busy 70 71 | 48 46 %. No program of Direct3D 7 is in the list, and none
was measured.

**Warcraft 3 on 3847f1208 has its three runs an arm**, by turns, with Cellar 7dcf5c2 and the rest of the
stand as above. JavaScript | Rust: p50 30.8 30.6 31.1 | 27.6 27.8 27.1 ms; the graphics thread 41 41 40 |
29 29 29 % busy; the most the GPU was held for 40.4 40.4 41.0 | 35.6 35.7 35.2 MB; the tab 678 697 675 |
689 679 687 MB; 2.0 passes and 4.0 submits a frame in both. Against Rust: the engine's thread 72 | 79 %
busy and the GPU 17 16 17 | 19 19 21 %, with 10 % more frames drawn. Nearly all of the gain is less
waiting for the back buffer, 9.1 | 6.1 ms a frame, so it is to be run again once a lock waits only for
what is touched.

## What was behind, and stands now

| What | JavaScript | Rust then | Rust now |
| --- | --- | --- | --- |
| Call of Duty 4, passes a frame | 4.98 5.00 | 10.25 10.09 (093b045086) | 4.81 (145cdc481) |
| Call of Duty 4, first frame of a fight, ms | 1457 1422 | 1762 1894 (093b045086) | 1732 (3847f1208) |
| Call of Duty 4, textures of the movies, MB | 14 | 42 (093b045086) | 42 (3847f1208); 6f80e6685 not run in the game |
| Call of Duty 4, fences of a level's load, ms | 340 331 | 807 808 (093b045086), 686 (145cdc481) | 454 (3847f1208) |
| Warcraft 3, a lock of the back buffer, ms | 9.8 10.7 10.8 (3847f1208) | 8.6-9.3 (093b045086) | 6.8 7.0 7.8 (3847f1208) |

## What stands in the way beside the table

- **64 bits: in Rust since 2027-01-01.** The core read nothing by an address: it names a buffer's storages
  by one and compares those of a texture's levels, which now holds past 32 bits. Two programs that draw from
  memory past 4 GiB are the tests (`d3d9-64.itest.js`, `d3d7-64.itest.js`); no game was run, and a 64-bit
  program has no d3d8.dll.

## Not looked at

- Safari with the core drawing: only the probe of its index rules ran there
  (`tools/run/webkit-probe/index-order.html`).
- The pixels of `d3d9-compare` on a real card since 2026-12-31's changes: on SwiftShader alone.
- A long run: whether anything grows in an hour.
