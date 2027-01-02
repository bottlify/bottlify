# One OpenGL core in Rust, and what becomes of context-rust

Status: steps 1 to 4 and 6 done, 2027-01-02; 5 and 7 a plan. Of the tree at 7d811e49f3. It is step 3 of
[opengl-rust-default.md](opengl-rust-default.md), written out now that a second core exists. A number
without "not measured" beside it was read from the tree or a run that day, on one cloud machine.

## The answer

`opengl/context-rust` is not connected. The core that draws, `opengl-core/live`, answers the program
too: the same module a second time on the engine's thread, as a model without a device. From
context-rust come its gates and those of its parts the core lacks. It stays in the tree until the
owner says otherwise, which is asked once its gates are carried over.

Why not connect it: it would be a second owner of everything the core already owns - names, lists,
matrices, textures, programs - and the two would have to be kept equal for ever by hand, as the
JavaScript and the core are now. That is the state of things step 3 is there to end.

## Who owns what

With a graphics worker and OpenGL drawn in Rust. "Engine" is the thread that runs the program.

| State | Now | After |
| --- | --- | --- |
| Capabilities, matrices, lights, current values, both stacks | JavaScript on the engine, the core on the graphics thread | the core, on both |
| Errors and every `glGet` | JavaScript | the core on the engine |
| Names and share groups of every kind | both | the core, on both |
| Display lists | both, each with a list of its own | the core, on both |
| GLSL: compiled, linked, reflected | twice: JavaScript's front end and the core's | the core's, still twice; once is a later step |
| Texels | the device; the engine has sizes alone | the same |
| Bytes of buffers | the core; the engine asks for them when read | the same |
| Results of queries, pixels read | the graphics thread, over the link | the same |
| The command ring and the guest's routines (`seam/`) | guest code over a block of words the context fills | the same, the words filled from the core's state |
| WGL, the DLL's 1322 `gl*` calls, pointers of the program | `exports*.js` | the same glue, over the core; it shrinks in a step of its own |
| Who draws, and the way without a worker | `drawnInRust`, JavaScript | step 2 of the other page |

## The two beside each other

| | `opengl-core/live` | `opengl/context-rust` |
| --- | --- | --- |
| Draws | yes, the product's default for programs without GLSL | no device call at all |
| Called by | the DLL's calls as they are (`bridge.mjs`) | numbers and grants of memory; each DLL call needs an adapter that is not there |
| Held to | the JavaScript, 458 tests, each call down both; the pixels of 583 programs and 332 formats | the JavaScript, 92 tests in 13 files, all green |
| GLSL | compiles and links it itself | takes a compiler's answers from outside |
| What it refuses | says a loss and goes on | answers -3 and stops: an unlisted rotation, a list's subimage of another format, a draw under a condition |
| Lines, module | 26 724 and 14 323 of the language; 1.44 MB | 20 360; 0.72 MB, one for each width of memory |
| Memory | 1.33 MB a context; 17.4 MB of arenas a device has | 9.87 MB for its directory, 0.17 MB a context |

Counting names says little: 1145 of the DLL's 1322 calls have an entry of theirs in context-rust, and
some of the others (`glDrawArrays`, feedback, pipelines) are there under another name.

## How far the core is as a model

Tried, not guessed: for one run the recorded root (`remote/opengl.js`) was given the core for its
factory, with a made-up device, and the contract tests ran over it.

| Tests over a graphics worker | Passed |
| --- | --- |
| `last-context.itest.js` | 3 of 3 |
| `stores-away.itest.js` | 2 of 6 |
| `far-memory.itest.js` | 1 of 3 |
| `gl-threads-contract.itest.js`, the cases with a worker | 0 of 24, all at the first thing below |

`gl-ring-contract*.itest.js` pass as well and say nothing: no recorded root is in them. The other
page names them as this step's gate; `gl-threads-contract` is.

What is missing, all of it found by those runs or by looking up every member the engine's side asks
of a context:

1. A model with no device: made, 2027-01-02 (`model.mjs`).
2. The members the engine's side asks for: done, 2027-01-02 (`ring_words.rs`, `away.rs`).
3. Arrays of the program's memory lent for a draw, and its indices kept: done with it.
4. What the engine leaves out of a run (`PASSED`): done with it.
5. **Its memory in the run**, one place, without the device's arenas.
6. **Losses said once**: the model repeats what the graphics thread says too.

## What a call costs

Ten calls through the DLL's table, nanoseconds each, the JavaScript context as a model | the core as
one. Node 24.24, Xeon at 2.3 GHz, seven rounds of 200 000 after two to warm, the sides in turn, the
median; the rounds of one call lay within 8 % but for `glColor4f` in JavaScript (136 to 162).

| `glBindTexture` | `glEnable` | `glBlendFunc` | `glDepthFunc` | `glTexParameteri` |
| --- | --- | --- | --- | --- |
| 113, 155 | 193, 175 | 331, 196 | 133, 158 | 256, 154 |

| `glColor4f` | `glTranslatef` | `glGetError` | `glGetIntegerv` | `glBindBuffer` |
| --- | --- | --- | --- | --- |
| 138, 185 | 148, 255 | 247, 222 | 831, 550 | 129, 182 |

## What the second copy takes

Of a context made so, in the run: 1.27 MB of its words and 0.56 MB of its objects, 1.83 MB, all given
back with it; a device has two arenas of 8 MB besides. 500 textures and 200 buffers of no bytes add
nothing, nor do a buffer's bytes until a call asks for them. Not in it: the module's code on the engine's thread (1.45 MB of wasm).

Garbage of sixteen calls through the DLL's table (V8's heap over 20 000 calls each, node 24.24, the
median of five): the same as the JavaScript context's, 3 bytes for thirteen of them, which is the
measure's own; `glGetIntegerv` 339 for 395, `glTexParameteri` 59 and `glIsEnabled` 131 on both. So the
garbage is no reason for the change either: one code is.

What a device can do the model is not told: what a texture is kept in hangs on it, and no answer to
the program does.

## In a program

`glFramesProgram` of 1500 frames and 100 draws on a made-up device with a graphics worker, node 24.24,
4-core VM, the time from start to end by frame, four runs an arm by turns, JavaScript answering |
Rust: plain 0.485 0.487 0.487 0.505 | 0.440 0.455 0.463 0.482 ms; `lists` 0.485 0.486 0.490 0.528 |
0.450 0.458 0.463 0.480; `stream` 0.718 0.719 0.727 0.741 | 0.586 0.590 0.606 0.621. V8's heap after:
within 1 MB either way. Garbage of the engine's thread a frame, `gl`: 470 bytes and 287 of boxed
numbers | 485 and 145, none of it at a call of OpenGL's.

Games, one run an arm on the owner's machine (e159c5872a; browser, GPU and power plan: not recorded
here), JavaScript answering | Rust: Doom 3, 60 to 200 s, 57.9 | 60.4 frames a second, nothing lost, a
still picture the same to the pixel; Warcraft 3 with -opengl, 57.2 | 60.0, its tab 626 | 584 MiB.

## Order

Each piece is a change of its own with its gate, behind one word of `graphics.rust`, off until the last.
With the word on there is no JavaScript context to fall back to: what the core lacks is a loss.
A call of the program's is to reach the core with nothing made in JavaScript on the way, its numbers
given as they are: the garbage of the engine's thread is of that way, not of the context.

1. Done, 2027-01-02. The model without a device. *Gate:* `build-opengl-model.test.js`, every test of
   the core again with the core on the engine's side too.
2. Done, 2027-01-02. The block's words, `takeBound`, ranges lent, and what runs leave out. *Gates:*
   `gl-threads-model.itest.js`, 80 programs of two threads, the engine in Rust against every call made
   in JavaScript, to the GPU's every read; `gl-threads-rust.itest.js`, both sides in Rust, and
   `gl-threads-played.itest.js`, as it ships now, 29 cases each.
3. Done, 2027-01-02. A buffer's bytes are the graphics thread's until a call asks for them
   (`away.rs`). *Gate:* `model-gates.itest.js`: `stores-away`, `left-behind`, `thread-ended` and
   `far-memory` with the core there. Found by it: texels of the program's memory were lent by no one.
   Rust refuses a draw from a mapped buffer and an image from one, as OpenGL says; JavaScript makes
   them: each one refused is a loss in the journal, in words of its own.
4. Done, 2027-01-02. In a program (`parts/opengl-model.js`), behind a word of `graphics.rust` for
   the night it took to try. *Gates:* `graphics-told.itest.js`; `player-gate.mjs`, 23 programs, seven
   of them of OpenGL; `check-garbage` of `gl`, `gl-lists`, `gl-patches` and `gl-high`; `cdp:depths` and
   `cdp:formats`, each with the core on one side and on both; `cdp:glsl`.
5. context-rust's seeded programs (state, matrices, objects, pixels, programs) through the DLL's calls
   at the core. Each difference is the core's fault or a decision. Then its parts worth having come
   over: addresses of 64 bits, the debug log, WGL's windows - only where a gate shows the core wanting.
6. Done, 2027-01-02. On for all, and the word gone; JavaScript's renderer (`opengl/gpu.js` and what
   it alone brought) left the package with it. It draws for the tests, and the processor still draws
   a context on a bitmap, or with no GPU. A core that does not load stops the program, and says so.
7. The JavaScript context leaves the package, and stays for the tests.

## Not known

- What the JavaScript context takes of the heap, to set beside 1.83 MB.
- Whether compiling GLSL twice in Rust costs more than JavaScript once and Rust once.
