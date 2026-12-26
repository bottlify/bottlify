# One transport: the guest's ring read by the graphics worker

Status: steps 1 and 2 done, the rest a plan. 2026-12-24, Direct3D 2026-12-26. Card cellar-move, item 25. The counts are from
`tools/bench/gl-ring-draws.mjs` (Doom 3's frame by its shape: 989 draws, lists of 100 indices, node
24, a fake GPU) and from Doom 3 on the test machine where said. What was not measured is marked so.

## What happens today

A program's OpenGL call that needs no answer is written by guest code into a ring in the guest's
memory (`seam/routines/command.js`). At the program's next call into the host, the engine's thread
plays the ring on its own copy of the context (`playRing`), and writes the same records into a
second ring, which the graphics worker plays on the context that draws.

| a draw of Doom 3's shape, on the engine's thread | |
| --- | --- |
| calls in the ring | 21: texture units and binds 6.6, program parameters 6.5, array pointers, enables and buffer binds 4.5, other state 2, draws 1 |
| bytes read from the first ring and written to the second | 0.87 KiB in all, half of it the list of indices |
| look-ups in maps and sets while it is played | 99: 73 `Map.get`, 12 `Map.set`, 14 `has` |

Where the thread's time in the ring goes, by samples: 90 % the playing on its own context (reading
records and calling methods a third of all, the draw itself another third, array pointers a tenth),
8 % writing the second ring, 2 % the look for long lists of indices.

So the second ring is not what is dear. The engine's own copy of the context is.

## What the engine must see of a call

**Of the calls in the ring, nothing but their effect on later answers.** No record there reads the
program's memory: a routine takes a draw only where it reads no client array, and copies up to
16 KiB of buffer data into the record; `ringArrays` says so aloud if a draw ever breaks that. What
is not in the ring crosses into the host by itself, and there the engine is needed:

| group | OpenGL | what the engine needs of the context |
| --- | --- | --- |
| memory to lend and hold | texels, buffer data past 16 KiB, programs' text, draws from client arrays | the call's own arguments; for texels the unpack state; for client arrays the pointers, which the block already mirrors |
| names made | `glGen*`, `glCreate*`, objects born of a bind | the tables of names |
| answers | `glGet*`, `glIs*`, `glGetError`, read-backs, queries | the state asked about |
| an end of frame | `SwapBuffers`, `glFinish`, fences | nothing: the wait is the transport's |
| memory handed out | `glMapBuffer*` | the buffer's size, flags and, for a map that reads, its bytes |

Direct3D 8 and 9 (to be checked by frame-played's session): state setters are the same case, and
their values lie in the device's block already. A draw is not: it takes what the program wrote
into dynamic buffers since, which the engine lends and holds, and the objects a record names are
pointers the engine turns into its own. In that session's Direct3D 9 program leaving the setters
out was worth 8 to 22 % of the engine's time. Direct3D 10 and 11's immediate context is as 9 in
this; a deferred context's list is a run of records already.

## Who reads the bytes the engine keeps of a buffer (card cellar-move, item 45)

`glBufferData` copies the program's bytes into the context's store on the engine's thread, lends
them to the worker, and the worker copies them again into a store of its own. Every reader of the
engine's store, gone through in `opengl/`:

- `glGetBufferSubData`, `glMapBuffer*` without an invalidate flag, `glCopyBufferSubData`: the program
  asks;
- the bounds of a bound element buffer's indices, where the vertices come from client arrays;
- a pixel unpack buffer: read here only for small tables and stipples, as no texels are kept;
- `glArrayElement` and display lists compiled from arrays;
- a pack buffer and a query buffer write into it, on both sides.

A draw from buffer objects never reads it, so the copy is for questions, and a program that never
asks has the bytes twice for nothing. **So the engine keeps none until something there asks**
(done 2026-12-24, `storesAsked` in `opengl/context-arrays.js`): the call that would read them waits
once for the worker's answer, and from then on the engine keeps that buffer as before. A map of a
store made with no data asks nothing, as its bytes are undefined. What a shader or transform
feedback may write is asked for each time.

The first plan was the other way round, one store of the engine's that the worker reads in place. It
needed a rule that bytes the worker has yet to read are never written, new rooms for a store
rewritten too soon, a budget for the old ones, and a way of its own for a small rewrite of a large
buffer. With the store at the one side that writes and reads it in the order of the calls there is
nothing to keep in order.

## The shape

One context, in the worker, and one ring from the guest to it.

- **Order.** A crossing call goes through the engine's ring as today, with the heads of the guest
  rings it comes after: its own context's, and those of contexts current on other threads that
  share objects, which are played first today for the same reason (`drain`). The worker plays each
  guest ring up to its head, then the call.
- **Room.** The worker frees the guest's ring: its place read is a word in the block, what it read
  it zeroes, and the start over is the same compare-and-swap of the head, from the other thread. A
  routine that finds the ring full crosses, and the engine waits until there is room. At 0.87 KiB a
  draw a megabyte holds some 1,200 draws, a frame of Doom 3's Underground (988), so the ring wants to
  be larger, or read while the frame is made.
- **Waking.** Little crosses while a frame is made, so the engine's turn between slices looks at
  the heads and rings the worker's bell, as it plays the rings itself now (`drainRings`).
  Whether playing OpenGL's ring between turns pays is not known: a Direct3D ring played sooner, from
  4 KiB on, gave Call of Duty 4 13 to 18 % fewer frames (`negative-results.md`, 2026-12-24).
- **Questions.** Three ways, by how often a call is made: the block's mirrors, for what a routine can
  keep (it keeps the array sources already; the texture units are next); the engine's own tables,
  for names; the worker, for the rest, which waits for everything before it. A program that asks
  the worker once a frame loses the frame's overlap: each such call has to be found, not guessed.
- **`glGetError`** decides whether this can be done well. A worker behind cannot say whether a call
  made just now failed. A routine that proves a call cannot fail may say "no error" by itself: an
  enum in a set, a size not negative, no begin open. A call it cannot prove marks the block, and
  `glGetError` then asks the worker. A bind of a texture name to another target than its own is one
  it cannot prove without the table of names.
- **What keeps the engine's copy.** A display list being compiled, a buffer mapped persistently
  (its bytes are read at each draw), and a run with no worker: played as today.
- **64 bits.** A 64-bit program has no OpenGL ring: a function's routine is i386 code only, so each
  call crosses. The shape does not change for it; the routines in long mode are a step of their own,
  and worth more there than here.

## The steps

1. **A draw is not made on the engine's copy** (done, `passedOn`; its time not measured yet). Where
   a draw of the ring can neither fail nor read the program's memory, the engine passes it on and
   makes nothing of it. A third of the playing by the samples; 73 `Map.get` a draw became 46. The mark is the one frame-played wants for Direct3D's setters. Small, and the
   shape needs it whatever comes after.
2. **One store for a buffer, the worker's** (item 45, done): for memory, not for time.
3. **Count the questions** on Doom 3, Call of Duty 4 and a program of each API: which crossing calls
   read state that the ring sets, and how often a frame. This says whether step 4 pays, and it
   changes nothing.
4. **The engine stops playing** what no question needs: binds and parameters first, all of it where
   step 3 allows.
5. **The worker reads the guest's ring**, and the second writing goes with it: 8 % of what the ring
   costs now, so last.

## Direct3D 8 and 9

Measured 2026-12-26 on dev d51215313c, nothing of it landed but the last paragraph. The ring goes to
the worker as its bytes; the engine besides makes every call on a device of its own that draws
nothing, and no command of these versions has a `knownFrom`, as OpenGL's have. What that is worth:
the calls left out there by a switch in the code, `d3d9-ring-draws.mjs`, 2,400 draws a frame, node
24.24.0, three runs an arm, the engine's thread, median ms a frame. In the bench's four frames, 8 of
each compared, what the GPU was asked stayed the same in every row; none of them has a getter, a
state block or two processes' memory, so that says nothing of those.

| left out on the engine's device | `--stream shader` | `--stream states` |
| --- | --- | --- |
| nothing | 4.0 | 7.5 |
| shader constants | 3.5 | 6.2 |
| and render, stage and sampler states, matrices | 3.3 | 4.8 |
| and textures | 3.3 | 4.6 |
| and streams, indices and draws: all of the frame | 1.7 | 3.1 |

What needs each of them there:

- **Draws, streams and indices** cannot go as they are: a draw says which bytes of a dynamic buffer
  the worker is lent, and that a target was drawn into. A draw whose streams and indices are all
  static asks for neither, so it could.
- **Render, sampler and stage states, matrices**: the block has them for the getters. A state block
  captures them from the device, and a draw processed in software reads some.
- **Shader constants**: `Get*ShaderConstant*` and state blocks. The worker could answer, but a program
  that asks in a frame would wait for it each time, where Windows answers at once: so the block has
  to hold them, or the questions be counted first (step 3).

States, matrices and constants are done (2026-12-26, `d3d8/owed-states.js`), and not from the block:
the block is where the ring ends, and a `Capture` in the middle of a run needs the state as it was
there. The engine's device lays each record's values down as it passes and hands them to its own
setters, one call a state, before anything that may read them; so a question is answered at once,
constants too. Left: how often games ask (`ringPlay` counts it), and draws over static buffers,
the largest part. The calls of numbers alone that are still made are read from the record where it
lies (`play`).

## Does it pay

Steps 1 and 4 do, if the questions are few: nine tenths of what the ring costs the program's thread
is the engine's own copy. On the test machine that ring is some 17 ms of a 63 ms frame on Underground,
by the report's estimate. Step 5 by itself does not: it saves a copy, and is worth its new
protocol only once nothing else reads the ring. Not known: how many questions Doom 3 asks a frame,
and whether the worker, busy 33 ms of those 63, still keeps up when frames come faster.
