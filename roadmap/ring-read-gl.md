# The worker reads OpenGL's ring where it lies, and what the engine still does of it

Status: step 1 done, of 2 the walk, the rest and 3 a plan. 2027-01-02. The words, the places and the order between the two
threads are [`ring-read-in-place.md`](ring-read-in-place.md)'s, which Direct3D 7 to 9 follow already; here
is only what OpenGL adds. The aim is less JavaScript and less garbage on the engine's thread, not frames.

## What the engine does of a frame

`tools/bench/gl-ring-draws.mjs --rust --dynamic --models 8`: a frame of Doom 3's shape, 690 draws of 300
indices. It is 17,459 records of 1.31 MB, read in 35 runs. Node 24.24, one run of 200 frames, V8's
profiler each 100 us, a cloud machine with nothing else on it: shares of the engine's time, not times.

| of the engine's thread | share | of what |
| --- | --- | --- |
| the record of a call for the worker (`replay.js`, `wire.js`, `channel.js`) | 28 % | a call, a run |
| the run's bytes copied into the ring of calls | 22 % | a byte |
| the core in Rust, which goes over the run too | 17 % | a record |
| calls that cross (`exports.js`), 24 draws of client arrays a frame most of them | 9 % | a call |
| the core's bridge | 9 % | a call, a run |
| `markRing`: every record, for long lists of indices and what the run writes | 6 % | a record |
| lends, and looking for what was written | 7 % | a call |

So of JavaScript **one loop goes over every record**, `markRing`; all else is once a run or a call. Here the
bench reads the ring through the memory layer, a copy dearer than a game's, whose ring is pinned.

The same frame with the ring pinned as a game's (`--ring copy`, `--ring place`), two runs of 120 frames an arm
by turns, medians: the engine 1.28 and 1.36 us a draw | 0.92 and 0.76, the worker 3.46 and 3.58 | 3.27 and
2.63, sent 1906 bytes a draw | 5, garbage of the engine 16 KB a frame both ways, most of it the bench's and
the 24 draws of client arrays. In a browser and in a game: not measured.

## What the engine needs of a run

| of a record | who needs it | from where now |
| --- | --- | --- |
| what is bound, the arrays, their pointers | a draw's checks, the getters | the routines keep it in the block (`GL_BOUND`), and `takeBound` takes it over: the run's own calls are not made |
| draws, clears, uniforms, programs' parameters, texels | the worker alone (`knownFrom: 'twin'`) | not made here |
| every other state: blend, depth, stencil, matrices, lights, current values | `glGet*`, `glPushAttrib`, a list being compiled | the core here makes those calls |
| errors | `glGetError` | the routines raise a doubt; with none there is no error in the run |
| names and sizes of objects | `glIs*`, `glGenTextures`, sharing | the core here; no ring carries a deletion |
| a long list of indices whose bytes are still the program's | the worker, which binds the list it has | `markRing` and the kept ranges |
| `wglSwapBuffers` | the frame's pace | a call of its own, never in the ring |

## In what order

1. **In place.** Done, 2027-01-02. The run is told of by where it lies with its cuts and marks; no byte of it is copied, and
   the worker clears the ring behind itself. The ring is 2 MB then, as Direct3D 9's; the ring of
   calls stays at 2, as what a program draws from its own arrays goes there whole. `graphics.ringReads` is
   the same switch: `'compare'`, `'place'`, `'copy'`. *Gate:* `gl-threads-contract.itest.js`
   and its kin, 40 seeded programs compared and 40 played in place, to the GPU's every read; `gl64.itest.js`,
   a worker of its own with the ring written over twenty times.
2. **One pass of the core, no walk of JavaScript.** Done for the walk, 2027-01-02: the core finds the long
   lists and what the run writes into as it plays the run here (`play_ring`), and the worker is told of the
   lists after it. Four pairs of runs of the frame above by turns, medians: the engine 0.82, 0.90, 0.84 and
   0.80 us a draw before, 0.76, 0.69, 0.79 and 0.74 after. Rust by itself before the play was no faster
   ([`negative-results.md`](negative-results.md)). The lists of indices still the program's are kept by
   the core too (`kept_ranges.rs`), on both sides: JavaScript is asked for the number of a range's last write
   and nothing else. Five pairs of two runs by turns of `gl-ring-draws.mjs --rust --indices 3000` (node 24, the
   GPU faked, a container of a cloud), medians of a draw: the engine 4.30 us before and 3.87 after, the worker
   4.88 and 4.61; at 300 indices, where no list is kept, 1.20 and 1.16, inside the noise. *Gate:* the walk in
   JavaScript, kept for the tests (`mark-run.fixture.js`), the lists beside JavaScript's over seeded draws
   (`kept-ranges.itest.js`), and binds left and made late, over seeded runs.
3. **The core here goes over the run only when something is asked of it.** What the worker read is cleared,
   so what is skipped has to be had otherwise: the block for what the routines keep, and for the rest either
   more words of it (each a store in the guest at every call) or the worker's answer (a wait at every
   getter). Which of them, or none, is for a count of a game's getters. At most 17 % of the thread in this
   frame, and in Rust already: no garbage and no JavaScript go with it.
