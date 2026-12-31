# A small OpenGL worker for comparison

This experiment lives outside the engine. A and B consume the same little-endian ring
records (slot, byte count, arguments). The first cut has a persistent interleaved
position/UV vertex buffer, one 2D texture, a depth/stencil attachment and a full clear.
Only the frame changes. Unsupported commands stop the experiment.

## Ownership and layout

Cellar owns one allocation per context. The caller passes disjoint ranges to the module.
The input ring is immutable while a frame is being lowered. Only the worker writes the
state and the command list. It plays the list before either range can be reused. No view
crosses a thread. Addresses of ranges are native pointers (32 or 64 bits), handles and
offsets within each range are u32. Guest uploads have a single base and offset in the
player, so a held range can replace this window later.

| Region | Budget | Contents |
| --- | ---: | --- |
| State | 1 KiB | 256 little-endian words, see below |
| Ring | 128 KiB | Calls from the producer, bounded by the supplied size |
| Output | 128 KiB | Commands to the GPU, bounded independently |
| Upload | 4 KiB | Vertex and texture bytes in the probe |

State words 0–3 are the first error, enabled tests, depth comparison and stencil
comparison. Words 4–5 hold stencil reference and pass operation. Words 6–9 are the
scissor box in GL coordinates, 10–11 the drawable dimensions. Words 12–15 hold the active texture selector, array and element
buffers, and a flag preventing draws in the state-only projection. Words 16–21 contain
the vertex array (size, type, stride, pointer, latched buffer and normalization). Words
32–63 hold 2D and cube map bindings for 16 units. Words 64–191 give 16 generic
attributes the same six words as the vertex array, padded to eight. All other words
are reserved. Projections replay selected records in order from a new context. They
are measured separately from the draw test.
Each draw compares its packed pipeline key, stencil reference and effective scissor
with the last values sent in this pass. A new pass invalidates all three. Shader code,
descriptor templates and actual GPU objects stay on the JS side, by handle. A pipeline
must be ready before use. Unprepared combinations are errors.

## Beyond this cut

The next state blocks can be allocated independently. Two stacks of 32 matrices and
eight texture stacks of 10 matrices would cost 9 KiB at 64 B per matrix. Two banks of
256 vec4 constants cost 8 KiB. Six shader stages with 128 view handles, 16 samplers
and 16 constant buffers per stage cost 3,840 B. Give each block a generation counter,
with a bit per changed register or binding. Keep a separate range of reserved GL names
for the producer to return without a round trip, refreshed in batches.

D3D9 can use these handles and constants, with a separate fixed-function front end.
D3D11 needs stage-indexed bindings, input layouts and immutable pipeline state handles.
Hazard tracking and resource lifetime belong to those front ends. Neither API is
implemented here. This is a provisional layout for an isolated comparison.

## Reproducing the probe

Use `node tools/gates/gl-core-gate.mjs --adapter hardware`. Chrome needs WebGPU.
The command uses the checked-in wasm. Rebuild with
`node modules/core/scripts/build-opengl-core.mjs` using rustc 1.100.1, the
wasm32-unknown-unknown target and rust-src. The memory64 build uses Cargo to build
core, as Cork does. Check fingerprints with the same command plus `--check`.
Run `node --test tools/gates/gl-core-gate.test.js` to exercise both address widths,
bounds, unchanged surrounding memory, bindings and player lifetime.

The gate checks 1000 seeds against queries and the first GL error. It compares all
RGBA bytes of six 64×64 textures. The last scene changes scissor, stencil reference
and depth test over 256 draws. Times cover 32 frames per observation, one warm-up
batch per path followed by six alternating paired observations. Completion waits
for the WebGPU queue. Submission includes the current renderer's settlement.
Both contexts share the page. GPU resources, shader preparation, pixel readback
and allocation profiling are outside the timed windows. Heap samples include the
WebGPU objects seen by JS. A separate path reuses all return values to isolate
the command loop. A zero sample cannot prove zero allocations.

Add `--capture FILE` for a local marked recording. Only ring calls to select a
texture unit, bind a texture or buffer, set vertex or attribute pointers, depth
comparison and scissor are retained. The projection uses groups of 512 complete
calls, checks state after each, then times six passes after two warm-ups. It uses
fresh contexts with no prior resource contents. It does not measure draws, vertex
fetches, transmission, capture decoding or a full game frame. Unsupported inputs
fail the gate. This prototype neither models all GL validation nor manages arbitrary
resources. The measured difference includes specialization as well as language.
