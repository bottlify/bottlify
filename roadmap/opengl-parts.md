# What OpenGL is made of

2026-12-25, over cloud/graphics 7aa8550064. For the choice of what of it could go to Rust; no plan,
no code. Lines are counted by a script, comments and blank ones with them and then without, tests
and fixtures left out.

| Part | Files | Lines | Code | When it runs |
| --- | --- | --- | --- | --- |
| **The ring:** its records taken apart, doubts, kept client ranges (`opengl/commands.js`, `proofs.js`, `doubts.js`, `kept-ranges.js`, `draws-left.js`) | 5 | 2,207 | 1,432 | every call the guest's routines recorded, on both sides |
| The ring's own reader and block, shared with Direct3D (`seam/shadow.js`, `block.js`) | 2 | 3,968 | 2,434 | every run of a ring; most of it is Direct3D's |
| **State:** the contexts' calls, objects, matrices, defaults (`context*.js`, `state*.js`, `objects.js`, `root.js`) | 41 | 34,010 | 23,549 | every call, twice: on the engine's thread and on the graphics worker |
| Texture formats and transfers (`texture*.js`, `formats.js`) | 6 | 3,725 | 2,414 | when an image is given or read |
| **Choice of the pipeline, uniforms, uploads, passes** (`gpu*.js` and what they stand on) | 12 | 13,529 | 8,983 | every draw, on the worker alone |
| **Shaders:** ARB programs, GLSL 1.10 to 4.60, SPIR-V, all to WGSL | 21 | 25,893 | 19,673 | when a program is loaded or linked |
| Windows' side: exports, WGL, pixel formats, the registry of names | 10 | 10,091 | 7,620 | a call that no routine takes; the registry once |
| Drawing by the processor (`raster.js`, `pipeline.js`, `lighting.js`) | 4 | 1,900 | 1,056 | a memory DC's bitmap, no device |
| **OpenGL in all** (without the second row) | 99 | 91,355 | 64,727 | |
| WebGPU's backend, shared with Direct3D | | 16,091 | 9,818 | every draw and frame |
| The channel between the threads, shared with Direct3D | | 17,310 | 11,099 | every run, load and answer |

## What runs for a draw

Counted by V8's coverage on the drawing side, the same in three runs: node, a fake card, 100 frames
of 60 draws by the fixed pipeline and by ARB programs, state changed between them, everything
loaded before. Of the 30,953 lines of code the scene had loaded:

- **1,883 run for draws** (at one draw in four or oftener): 834 in `gpu.js`, 202 in
  `context-scene.js`, 144 in WebGPU's `bindings.js`, 107 in its `backend.js`, 95 in
  `context-arrays.js`, 67 in `context.js`; 1,657 of them in ten files.
- **2,917 run in a frame at all.** The rest, nine lines of ten, waits for a load, a rare call or an
  error.

Not counted: the engine's thread, which walks the same records and keeps the same state without
drawing, and Doom 3 itself, whose calls are of more kinds.

## What of it the browser is asked

| Call | A draw | A frame of 60 draws |
| --- | --- | --- |
| `draw` / `drawIndexed` | 1 | 62, a clear and the picture shown with them |
| `setBindGroup` | 1.2 | 73 |
| `setPipeline` | 0.45 | 27 |
| `setViewport`, `setScissorRect`, `setStencilReference`, `setVertexBuffer` | | 9 |
| `beginRenderPass`, `end`, `finish`, `submit`, `writeBuffer` | | 7 |

So fewer than three calls a draw have to be made by JavaScript, whoever decides them, and the
uniforms of a frame go in one `writeBuffer`. A standing frame makes no buffer, texture, pipeline or
bind group.

## Where it could be cut

- **What decides a draw is bytes and numbers:** the ring's records, the calls no routine takes, and
  the state they leave. Of the browser it asks one thing, whether a pipeline has been made. So it
  could end in a list of the calls above, which JavaScript makes.
- **The shaders' translators are a third of the code and a function of text to text.** Nothing of a
  frame waits for them, and nothing of them touches the browser. They are the easiest to take out
  and the least felt in play; they are felt in compiled size and in a load.
- **State is held twice**, once a thread, by the same code. The engine's half answers getters and
  errors and keeps what the ring's routines check.
- **What would tell the two apart** is there: `gl-ring-contract` and `gl-threads-contract` run
  seeded programs down the ring and by direct calls, the ring read by its address, in place, and
  both in turn, and compare all a program can read and the picture; `gpu-draw-state.itest.js` and
  `level-homes.itest.js` hold the drawing side.
