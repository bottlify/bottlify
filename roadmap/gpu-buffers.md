# Buffers on the GPU, for the Rust OpenGL and Direct3D 9

Status: plan; of its steps the first is built, nothing else. 2026-12-30. What is marked "measured" was; the rest is read off the code, of
this tree at 5fe7b3cebe with 34086c4bfb merged, and of WebKit's main branch that day.

## The path of a byte today

| Path | Where the bytes are kept | Our copies before the queue | When they go |
| --- | --- | --- | --- |
| JS, Direct3D 8/9, not dynamic | the program's memory alone (A302) | 0: lent and read in place | `writeBuffer` as the unlock is played |
| JS, Direct3D 8/9, dynamic | the program's memory, and a copy in the run's cache from the first lock | 1 | one `writeBuffer` a buffer at the frame's end, from the first written byte to the last |
| Rust, Direct3D 9 | the program's memory, and a mirror of every buffer in the module's own wasm memory, up to 256 MiB and 16,384 buffers | 1, and 1 more into a 2 MiB array of JavaScript's where a waiting draw reads the buffer | at the draw or unlock, or copied in the encoder between two passes |
| JS, OpenGL | the object's store in the run's cache: GL takes the bytes at the call, so one copy is the contract's | 1 | at the frame's end |
| Rust, OpenGL | the same store, in the run's cache | 1 | `glBufferData` at once; `glBufferSubData` gathered for one buffer at a time |

Below the queue neither browser has a way without copies. `writeBuffer` copies the bytes into memory
shared with the GPU process, and that process into a staging buffer, and the GPU into the buffer.

- The Direct3D 9 module exports its memory and grows it; the OpenGL one is built with
  `--import-memory` over the run's. The mirror follows from that, not from Direct3D.
- It scans the indices of an indexed draw for their extrema on the processor, which needs them there.
- It finds a buffer by walking a list of them all (`Resources::lookup`), at each binding.
- Each OpenGL context places 8 MiB for uniforms and 8 MiB for indices. A draw writes its uniforms
  whole, in steps of 256 bytes, though the draw before had the same.
- An update of a buffer a waiting draw reads ends the pass in Direct3D 9, whatever range that draw
  reads if it is indexed, and in OpenGL submits the frame so far.

## What the browsers do with it

WebKit, by its source (`RemoteQueueProxy.cpp`, `Queue.mm`, `Queue.swift`, `RemoteBufferProxy.cpp`):
- Each `writeBuffer` is a message. Past a limit (its value not found) its bytes go in shared memory
  made for that call.
- Only a queue with nothing under way is written straight into the buffer. In a game it is a staging
  buffer and a dispatch or a blit for each call.
- An index buffer written with 16 KB or more loses what WebKit knew of its indices; a smaller write
  is scanned for the largest.
- A mapped buffer saves nothing: its range is memory of the page's process, sent whole at `unmap` as
  `writeBuffer` sends its own, and `mapAsync` is a trip besides.

So Safari wants few calls, each large. Playwright's WebKit for Linux was not tried: these paths are
Metal's, and only a Mac answers for them. **Nothing here was measured on Safari.**

Chrome 159.0.8154.112, headless, software adapter (SwiftShader), a 4-core Linux VM; from shared
memory, milliseconds of the calling thread, the median of 50, three rounds (measured):

| Pieces | `writeBuffer` each | one `writeBuffer`, a copy each | mapped ring, a copy each |
| --- | --- | --- | --- |
| 1 of 1 MiB | 0.41-0.43 | 0.41-0.43 | 0.22-0.23 |
| 128 of 8 KiB | 0.44-0.48 | 0.40-0.43 | 0.24-0.25 |
| 1,024 of 1 KiB | 0.61-0.64 | 0.49 | 0.32-0.35 |
| 1,024 of 64 B | 0.20-0.21 | 0.13-0.15 | 0.19-0.22 |

It says what the page's thread pays, not what a graphics card does.

## The decision

One scheme for both, in one Rust file each module includes.

1. **The bytes lie once.** Direct3D 9's are the program's memory; the module is built over the run's
   memory as OpenGL's is, and has none of its own. OpenGL's are the object's store in the run's cache.
   What the processor needs of indices (a negative base vertex, a fan) it reads there, for the draw
   that needs it; other draws are not scanned.
2. **An upload ring instead of copies of buffers.** What changed is copied once, as its call is
   played and while its lend holds, into pages in the run's memory. At the submit they go up by one
   `writeBuffer` a page, with the uniforms and streamed indices, and one encoder ahead of the
   frame's copies each piece to its place. What is held is what a frame writes, not what the program
   has. The queue orders a write after the submits before it, so one staging buffer a page serves
   every submit and nobody waits for a map.
3. **Large pieces go straight** from where they lie to the buffer, as the JavaScript does, where no
   waiting draw reads the range and no piece waiting in the ring lies over it. The size is chosen by
   measurement.
4. **Only what was written:** the written pages within the lock, the ranges a call brought, the range
   of a `glBufferSubData`. A list of pieces, near ones joined; never one span over a gap.
5. **Order without ending a pass.** A submit's passes are encoded once its uploads are all known, and
   go after them: one submit a frame, as the JavaScript has. Safari 26 loses a frame's draws over
   indices written after a draw of them is encoded, though WebGPU allows it. Uploads go before every draw of the submit, so a write may not
   reach a range a waiting draw reads. That is looked up by range. Where it does, whatever the flags,
   the buffer takes another GPU buffer and the rest of its contents are copied over on the GPU, as
   the JavaScript renames and carries. NOOVERWRITE over other bytes goes in place; DISCARD over a
   buffer nobody waits for keeps the one it has. The spare buffers are a pool with a limit: so many
   renames and bytes a frame, so long kept after it. Past it the write is a submit of its own, and
   counted: a program that writes one buffer between its draws may not grow the card's memory. The
   copy of the rest is encoded before the pass begins, from a buffer with no write still to come.
6. **Life.** A GPU buffer is destroyed, or taken again, once the submit that names it last has gone.
   A program's block goes to its heap once its lends are read (34086c4bfb). Who is alive the COM
   device says for both renderers (`destroyed`), bindings and state blocks among it (abd37a49bd).
7. **The module's room.** Its stack, data and ring are places of the run's memory, placed for as long
   as the device lives, never pages borrowed. Two devices, or two threads, are two instances, each
   with a stack of its own. No room at the bottle's limit is a refusal the caller is told of. The
   ring's bounds are checked in Rust at every write.
   Safari counts the run's memory whole for each JavaScript object that wraps it (Cork Master's
   measurement, WebKitGTK), so the graphics thread is to hold one: the instance. `writeBuffer` takes
   a buffer source and nothing else, so sending from the run's memory needs a second, one view over
   the ring made once. Without it the ring would lie in a small memory of its own, a second memory of
   the module; whether Safari runs such a module is to be checked before the ring is written.
8. **A frame larger than the ring goes in portions.** The ring does not grow: a level's hundreds of
   megabytes of textures pass through it. Its size is chosen for Safari, whose calls cost most.
9. **Mapped staging is not taken now.** Chrome's thread pays half for it; Safari would pay more. The
   sending is one function, so Chrome may get its own once a real card has been measured.

## The steps, each with its gate against the JavaScript device

1. **Built.** Bytes and calls a frame by kind, counted at the browser's own queue by what the buffer
   may be bound as (`webgpu/ledger.js` `sentByKind`, in the run's report), so neither renderer counts
   itself; `tools/run/d3d9-capture-compare.mjs` prints both sides of one recording. OpenGL's
   surplus over the JavaScript (1.00 MB a frame against 0.71 below; Cork Master had 1.24 against 0.73
   in another scene) was its uniforms: a block of its own for every draw, though the draw
   before had the same bits. The module compares them now, and sends less than the JavaScript.
2. **Built.** The guest machine's twin may be the Rust device. `released-buffers.itest.js` (two
   writes in a row to other places of one buffer, between three draws, among its orders),
   `device-memory.itest.js` and `unbound-contract.itest.js` play it beside the JavaScript, and
   `frames-contract-9-rust.itest.js` plays 40 seeded programs that stream through dynamic buffers:
   every draw reads the same bytes. `block-holds.test.js` is of the COM device, one for both.
3. **Built, ahead of the memory: the order.** The Direct3D 9 module keeps a submit's commands
   (`d3d9-core/kept-commands.mjs`) and encodes them after its uploads, in the submit of the frame that
   shows them. A buffer written after a kept draw reads it goes on in another one
   (`renamed-buffers.mjs`: 16 MiB copied a submit, 32 MiB of old ones kept, `renamedPast` counts what
   was past it), texels a kept draw reads are written by a copy after it. The gate holds: no index
   written late, no more submits than the JavaScript's. Its bytes may be 1.4 times the JavaScript's
   there (1.33 measured, 2.0 before equal uniform blocks were laid once): a run's uniforms are laid
   anew though the run before had the same, until step 5.
   An occlusion query still costs a submit as it ends, for its count to be read: a program with five
   a pass (`d3d9-scene-program.mjs`) has 10 submits and 22 passes a frame.
4. **Next.** The Direct3D 9 module over the run's memory, its mirror unchanged: same pictures, same
   calls. Its buffers (`d3d9-core/buffers.rs`, up to 256 MiB of a wasm memory of its own) lie outside
   the bottle today. All it keeps for good - stack, uniforms, ring - is one place taken once as the
   device opens: a room taken as the game goes lands among the game's pages (Cork Master: a flat
   process left flat addressing over one, and lost 10 to 15 % of its frames).
5. The ring, with a test of its own order and overlap rules; Direct3D 9 on it, the mirror removed.
6. OpenGL on it: the two 8 MiB arenas and the submit at an update removed.
7. What is held, counted before it is cut: the graphics thread's allocator and what the WebGPU side
   in JavaScript (`device.mjs`, `adapter.mjs`, `backend.js`) makes a frame, by function; and what lies
   on the card, by whose it is - the program's live textures and buffers, our copies, the spare and
   the old. Safari counts the card's memory to the tab: in Don't Starve 247 MB, of which 126 are named
   (Cork Master, one run on a Mac). JavaScript OpenGL in Doom 3 holds 8.7 MiB of the run's memory for
   good and 1 MiB in reserve (`demo_mc_underground`, graphics worker).
8. The stand: a game on each, memory, uploads and frame time against the step before. Safari on a Mac.

`tools/run/game.mjs --rust-graphics` is the one switch: this server puts both renderers in as it
serves the sources. A build holds neither, and no page loads a byte of them.

## Measured side by side

### Doom 3 demo, OpenGL

`demo_mc_underground` as it starts, the player standing; the graphics worker, `--rust-gl` for Rust;
Chrome 159.0.8154.112 on SwiftShader, 4-core Linux VM; 40 s a point, 53 to 68 frames, two points a
run. Calls and KB a frame, textures apart (none were sent). Frame times are not compared here.

| Kind | JavaScript, 2 runs | Rust as it was, 2 runs | Rust, equal uniforms once, 1 run |
| --- | --- | --- | --- |
| uniforms | 1.2 / 174-180 | 1.0 / 449-457 | 1.0 / 132 |
| indices | 2.3 / 318-336 | 1.0 / 338-353 | 1.0 / 337 |
| buffer objects | 18-19 / 200-209 | 20 / 200-203 | 20 / 203-205 |
| all | 700-715 | 987-1,012 | 671-673 |
| submits | 2.3-2.4 | 2.2 | 2.2 |

The picture is the JavaScript's but for what moves in it: 0.11 % of the pixels differ by more than 16,
where two runs of the JavaScript differ in 0.07 %.

### Direct3D 9, a bench's scene

One recording on both, what a frame sends the GPU process, calls and KB.

`d3d9-ring-draws --draws 40 --frames 24` recorded, frames 1 to 20 (their loading among them), Chrome
159.0.8154.112 on SwiftShader, one run, tree 051cbec812 with the counter. Every pixel's RGB the same.

| Kind | JavaScript | Rust |
| --- | --- | --- |
| uniforms | 1 / 25.0 | in `shared` |
| indices | 0.5 / 2.9 | 0.45 / 2.6 |
| vertices | 1.4 / 72.0 | 1.4 / 72.0 |
| shared arena | - | 1 / 21.5 |
| textures | 1.4 / 22.4 | 1.4 / 22.4 |
| submits | 1 | 2.85, and 1 since step 3 |

A bench's scene, not a game's: a game's recording is to be measured on the stand.
