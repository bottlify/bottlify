# D3D9 command replay in Rust and WebGPU

It consumes the same contiguous, little-endian records as `d3d9/commands.js`. A run asks for it with
`graphics.rust` (`remote/plays-d3d9-rust.js`, off by default); the JavaScript renderer is otherwise
what draws. The tools that play a capture put it in by tools/run/rust-d3d9-live.mjs.

From the repository root, with the development dependencies installed, run

```sh
node --test tools/run/d3d9-core.test.mjs tools/run/rust-d3d9-*.test.mjs
node tools/run/d3d9-compare.mjs --preview=d3d9.png
node tools/run/d3d9-compare.mjs --batch-submits
# On a machine with no graphics card: a minute, not seconds
node tools/run/d3d9-compare.mjs --batch-submits --software
# With safaridriver already listening on a local port, for example 56478
node tools/run/d3d9-compare.mjs --safari=56478 --preview=safari.png
```

The first command exercises the existing D3D9 device on its recording backend and
checks the compiled Wasm module's imports and rejection paths. The browser comparison
uses either headless Chrome with a hardware WebGPU adapter and a temporary profile, or
a new WebDriver session in Safari. It bundles the existing JS device, backend
and Cellar test fixture with esbuild and serves only the harness, bundle and Wasm
on a temporary loopback port. Each pair
in the optional preview shows JS on the left and Rust on the right, in scene order.
The test compares every RGBA byte read from both textures before drawing the preview.
A mismatch, a blank non-clear reference, a rejected call or a GPU validation error
fails the run, but for one known on this adapter and no larger
(`tools/lib/known-differences.mjs`). Three negative-base cases additionally check the equivalent unindexed
JS draw. In Safari 26.6.2 the indexed JS draw in these cases produced only the clear
color. Rust rebases the indices to draw them correctly. The report retains the original
differences and the independent result in `equivalent`. This still exits with code 1
on that Safari version. Chrome 159 passed both checks for all three cases.
The two descending viewport tests use identical commands on both devices.
When MaxZ is at or below MinZ, draws use MinZ + 0.001 as the upper limit
before clamping both endpoints to [0, 1]. All channel comparisons remain exact.
The report counts WebGPU uploads of the Rust path alone. The fixture
allocates a cache for the reference device, so process memory and timing here
cannot be used as performance measurements.

To regenerate the module with rustc 1.100.1 and the `wasm32-unknown-unknown` target, run

```sh
node modules/core/scripts/build-d3d9-core.mjs
node modules/core/scripts/build-d3d9-core.mjs --check
```

The build imports the actual JS command slots and render-state IDs. No crates are required.

## Boundary

Each `createProbe(device, wasmBytes, width, height)` owns a Wasm instance and two
offscreen attachments. For a compiled WebAssembly.Module use
`createProbeSync(device, compiledModule, width, height)`. Call
`probe.setDefaultSurfaces(colorId, depthId)` to alias the default attachments
to guest object IDs for SetRenderTarget and SetDepthStencilSurface. The synchronous
`probe.flush()` returns the COPY_SRC color texture. By default each batch submits during replay.
With a fifth argument of `{ batchSubmits: true }`, replay can pack several batches into one
aligned uniform upload and one submission. Flush before presenting or waiting for the GPU.
Live packets that exceed command or uniform staging space validate completely
before replaying in ordered parts. This reuses the same 2 MiB arena and the
original object list, with one final binding update. Normal packets still take
one pass. Single oversized draws, rename and COM limits and raw replay limits
are unchanged.
The live Rust worker groups up to four runs. A write to a buffer already
read by a pending draw uses an ordered copy from the shared arena when it
fits. The adapter tracks these as `stagedWrites` and `stagedBytes`.
Texture updates, queries, buffer destruction
and arena capacity can force a submission. The BGRA8 backbuffer supports direct
StretchRect copies to like-format targets of the same size.

A render pass tracks WebGPU bindings and dynamic offsets by value. Equivalent
shader handles share a source record. Pipeline caches use two nested weak maps
keyed by those records. A pipeline miss creates a native shader module on demand.
The adapter keeps up to 64 native modules in LRU order. Eviction preserves the
compiled pipelines. In `probe.stats`, `shaderHits` counts source reuse,
`shaderCreates` includes module recreation and `liveShaders` counts modules held
by the adapter. Chrome can retain internal resources beyond eviction.
Managed textures may start at the first visible mip. Newly exposed levels
grow the allocation and preserve resident levels. Texture view changes retire
only the affected bindings. The binding cache holds at most 2,048 groups.

A producer can write a run directly into `probe.input`, then
call `probe.replay(byteLength)` with object tokens embedded in the ring words,
or `probe.replay(byteLength, objectIds)` with one unsigned 32-bit token per object
argument in `runCommands` order, including zero for null. A supplied object list
must match exactly. The comparison copies the shared fixture there once.
The input area holds 1 MiB. Each staged part contains at most 4,096 operations
and the total input and generated data for that part must fit 2 MiB. The raw
replay API without an object list requires one part. Draws use the
inline UP record offsets for vertex and index bindings. Rust computes the pipeline
key, matrices, viewport constants and fan expansion. WebGPU receives one
`writeBuffer` for the consumed range of the shared upload, plus separate resource writes. No submission takes place for state alone.
The host only binds hardware objects and maps compact descriptors to WebGPU names.
The host calls are synchronous and must not re-enter the same instance.

State persists across runs. Unsupported and malformed records reject the entire run
before any GPU import or state change. Errors are reported as exceptions by the adapter.
Call `probe.destroy()` to release GPU buffers and textures.

## Vertex and index resources

Resources live in Rust. Object tokens are nonzero unsigned 32-bit numbers. Creation and
locking are synchronous device operations outside the command ring. Flush a run before
a CPU update that must follow its draws. The bindings, draws and Buffer.Rename themselves
are ring records. The GPU never reads the CPU mirror in parallel with a writer.

```js
probe.createVertexBuffer(vb, 393216, 520, 322, 0);
probe.createIndexBuffer(ib, 65536, 520, 101, 0);
probe.lock(vb, 0, vertices.length, 0).set(vertices);
probe.unlock(vb);
probe.lock(ib, 0, indices.length, 0x2000).set(indices);
probe.unlock(ib);
probe.input.set(records);
probe.replay(records.byteLength, objectIds);
probe.releaseBuffer(ib);
probe.releaseBuffer(vb);
```

- Creation arguments after the token follow CreateVertexBuffer or CreateIndexBuffer.
  The creation FVF can be zero. The active declaration determines the layout.
- `lock(id, offset = 0, size = 0, flags = 0, address = 0)` returns a live Uint8Array
  through the matching `unlock(id, address = 0)`. Zero size means to the end. Nested
  write ranges coalesce. READONLY suppresses writes. DISCARD and NOOVERWRITE are
  ordered after previously submitted work. Do not retain a lock view after unlock.
- `addStorage(id, guestAddress, true)` names the initial storage. A call without
  the final flag creates another storage for a dynamic resource. A supplied address
  directs locks to it even before the ring switches to it. Address zero always selects
  the active storage. Draws before and after a rename retain their own GPU bindings.
- `releaseBuffer(id)` releases the external reference. Bound resources remain alive
  through their last unbind. CPU allocations reuse holes. At most 4,096 live physical
  buffers share up to 256 MiB of Wasm pages, grown on demand. A growth request with
  a live lock fails explicitly. Obtain `probe.input` again after creating resources.
- `createVertexDeclaration(id, packedBytes)` takes an array of D3DVERTEXELEMENT9
  records as Uint8Array, with or without the END sentinel. Release the object with
  `releaseVertexDeclaration(id)`. The 1,024-entry table can hold declarations
  requiring shaders. Unsupported layouts fail at draw time.

## Shader state and programmable draws

The Wasm device recognises SetVertexShader, SetPixelShader, and float, integer and boolean
constant setters for both stages. Registers belong to the device and survive shader changes.
Each run commits its bindings and both files atomically. Invalid ranges and unknown shader
handles reject the run before GPU work. A single bound stage uses a fixed-function
counterpart for supported layouts. In the live bridge, releasing the last COM
reference to a bound shader or declaration defers disposal until it is unbound.

Pass Uint32Array programs directly to the Rust compiler. The FVF specifies the
typed vertex layout. Omit the FVF to specialize vertex inputs on demand from either the active
vertex declaration or the FVF bound at draw time. A new layout keeps all register values.
Pixel shader sampling is specialized for the stages bound by each draw.

```js
probe.createVertexShader(vsToken, vsWords, 0x42);
probe.createPixelShader(psToken, psWords);
```

A producer with compiled WGSL can register a pair using the float uniform convention
in `d3d9/wgsl.js`. Shader tokens are unsigned, nonzero 32-bit values local to a stage.

```js
probe.registerVertexShader(vsToken, vsWGSL, viewportRegister);
probe.registerPixelShader(psToken, psWGSL, pixelFloatCount);
```

The vertex entry point `vs_main` reads group 0, binding 0. Its array contains the
requested prefix of the 256 vertex float4 registers followed by the viewport register
`[2/width, -2/height, -x, -y]`. The fragment entry point `ps_main` reads group 1, binding 0,
with up to 224 registers. The supplied counts must match the modules. Inputs follow the
supported declaration order.
Release unbound shaders with `releaseVertexShader(id)` or `releasePixelShader(id)`.

The first draw snapshots each required prefix into the shared batch upload. Writes
invalidate only the affected stage if they change a consumed register. The vertex
prefix also changes on a viewport resize. This preserves earlier draws in the same
run and permits reuse between unchanged draws.

The test device advertises Shader Model 3. Rust and JS independently compile
the same SM1, SM2 and SM3 programs. Coverage includes matrix transforms, color
factors, partial writes, PS rebinding, signed loop steps, branching on external
boolean constants and explicit texture gradients.

## Shader coverage

```sh
node tools/run/d3d9-coverage.mjs /path/to/worker-capture.gz [--chrome]
```

This separate check translates the recorded shader creations. It keeps generated
source in memory for optional WebGPU validation. A nonzero exit indicates a rejected
program, GPU error or empty capture. It does not create render pipelines or draw the game.
The shared decoder in bytecode.rs supplies Shader Model 2/3 instructions. The compiler
handles the 37 operations in the Island capture, matrix instructions and a subset
of shader control flow including LOOP, REP, BREAK, IF and their conditional forms.
Unsupported operations and modifiers fail compilation. Partial precision uses f32.

The synchronous Wasm ABI takes up to 65,536 DWORDs at token_input(). Call
compile_shader(wordCount, layout). A negative result indicates failure. On success
read the returned number of bytes at wgsl() before the next compilation. A zero
layout requests generic float4 vertex inputs in declaration order. Other layouts
select typed XYZ, optional diffuse and UV inputs for the probe. wgsl_meta() points
to 72 DWORDs with the following fields.

- 0 through 3 hold the float count, sampler count, operation count and PS target
  mask (bit 16 for shader depth). On failure the first two identify word and opcode.
- 4 through 7 contain the 128 operation bits. Entries 8 through 23 give each
  texture register and dimension (2D, cube or 3D encoded as 2, 3 or 4 in bits 8..15)
  in group 2 binding order. Each texture precedes its sampler.
- 24 through 39 describe vertex inputs. Bit 31 marks valid entries, bits 0..7
  give D3DDECLUSAGE and bits 8..15 give the usage index.

- For generic modules, 40 carries the interstage location mask. The low byte of
  42 counts uploaded integer vectors, bits 8..11 count four-boolean groups
  and bits 12..15 count bump stages in legacy pixel shaders.
  The optional banks follow the float uniforms and vertex viewport data.
- For specialized vertex shaders, words 40 through 71 hold two words per input,
  giving the stream,
  offset and declaration type. Type 255 marks an input with no vertex element.

## Captured-frame comparison

```sh
node tools/run/d3d9-capture-compare.mjs path/to/capture.gz 370 pair.png
```

The optional live worker and bytecode modules are required for this check.
Replay starts at the beginning of the recording for both renderers, each in a
fresh headless Chrome process on a real WebGPU device. The first process exits
before Rust starts, so the two workers never compete for the same virtual
capture windows. Only the reference frame and its metrics cross this boundary.
Both roots receive a local Cellar owner on the replay thread. This keeps ordered
texture updates available until submission. The comparison fails if a queued
upload is lost. The number is a one-based Present and must end a batch. Readback compares RGBA exactly before making the opaque RGB
preview, JS on the left. The JSON includes RGB-only differences, maximum absolute
channel error and mean absolute RGB error on a 0 to 255 scale. The bin at index
`n` in `histogram` counts pixels whose largest absolute RGB channel error is
exactly `n`. The test reports
a nonzero exit on any difference, missing memory or WebGPU validation error.
The compressed input is streamed locally and only the requested preview is saved.
Add `--passes` to sample the central 64×64 pixels of each accessible color pass
in the last frame. Floating point targets retain their native range. Draw numbers
may differ between the two renderers due to pass merging, clears and blits.
This instrumented mode is for image diagnosis only.

## Capture audit

```sh
node tools/run/d3d9-audit.mjs /path/to/worker-capture.gz
```

The Node harness decompresses a Bottlify D3D9 recording incrementally, decodes its
wire envelopes and passes the unmodified command runs and object lists to Rust.
It normalises direct SetVertexShader, SetPixelShader, their float setters, DrawPrimitive
and DrawIndexedPrimitive into individual records in call order. Each captured device
has separate audit state. Reset clears that state. No GPU functions may run during
the audit and the report contains aggregate counts only.

Rust checks record boundaries, known slots, minimum argument counts and object-list
consumption. It applies the four shader state operations and counts draws that have
two non-null shader tokens. Resource creation and program validity are outside this
check. Other known ring slots are counted only, other direct calls appear separately.
Unknown slots reject a run. The report indicates whether the capture was closed.
The limits reported for the float files are exclusive. A changed write differs in at
least one bit of its destination range.

## Supported subset

- BeginScene, EndScene and whole-target, scissored or rectangular color, depth
  and stencil Clear. Direct nested BeginScene and unmatched EndScene return
  D3DERR_INVALIDCALL.
  The device accepts draws between scenes. An extended reset retains the current scene,
  bindings, depth range and shader constants.
- SetFVF and matching fixed declarations with XYZRHW or XYZ, optional DIFFUSE and
  an optional normal on XYZ. Supported combinations include multiple streams,
  per-vertex point size, fog, 2D, cube and volume sampling, texture operations
  at stage zero and two-stage bump mapping. An unbound texture preserves the
  current channel only for expressions that read that texture. Other arguments
  still participate in the cascade. SetTransform supports world 0, view, projection
  and texture matrices 0 through 7. Fixed vertex processing applies COUNT2 through
  COUNT4 to selected texture sets and puts the projected divisor in w. Fixed
  fragments and PS 1.1 through 1.3 TEX and TEXBEM reads divide by interpolated w,
  including when a vertex shader supplies it.
  Fixed lighting handles material and vertex diffuse, emissive,
  global ambient, specular highlights and up to 32 directional, point or spot lights.
  Highlights use the inverse view transform for a local or infinite viewer and
  are added after the texture cascade, before fog. Missing COLOR1 or COLOR2
  inputs fall back to the material.
- Shader Model 1 has basic VS 1.1 and PS 1.1 to 1.4 arithmetic, implicit color output
  through r0, 2D texture reads, TEXBEM, TEXDEPTH and co-issued CND. Mixed draws
  with a programmable pixel shader accept up to eight UV sets. Some texture
  operations and coissue forms remain unsupported.
- DrawPrimitiveUP and DrawIndexedPrimitiveUP with inline payloads up to 16 KiB,
  16-bit and 32-bit indices, lines, strips, triangle lists and triangle fans.
- Culling, depth comparison and writes, independent color masks, separate alpha
  blending, constant blend factors and two-sided stencil. Strides must be DWORD-aligned.
- SetStreamSource and SetStreamSourceFreq retain all 16 bindings. Fixed draws use
  the streams named by their declarations at unit frequency. DrawPrimitive and
  DrawIndexedPrimitive use the
  actual index range, signed base vertex, byte offset and start vertex or index.
  Rust checks the actual extrema before applying the signed base vertex. It scans
  eight 16-bit indices at a time with Wasm SIMD, plus any scalar remainder.
  Fans and negative bases use generated 32-bit indices.

- The programmable path supports multiple streams, instancing, point sprites,
  2D, cube and volume textures, render targets, depth textures, texture filtering,
  ColorFill, StretchRect, Reset and occlusion queries. The optional callbacks in
  the fifth argument of createProbeSync support deferred transfer from the game.
  `readTexture(id, level, face)` returns bytes with pitch and slicePitch. A partial
  update appends `x, y, width, height` and expects a view beginning at the first
  affected texel. The capture checks only the consumed bytes in each row.
  `readBuffer(id, address, offset, size, memory, base, length)` may return bytes,
  or fill the Wasm buffer at base and return a dirty interval {start, end}.
  Null means unchanged. Copies and sampling stay within the selected mip range.

The live buffer reader can also set `status.complete` in the optional eighth
argument after consuming all outstanding lends for a fully mirrored buffer.
The status object is borrowed for this call and starts with complete=false.
Only then may Rust skip subsequent checks of that physical slot during
the same synchronous command batch. The per-batch bitset costs 512 bytes
and expires even on failure. A new storage after Rename is a different
slot. Partial mirrors keep per-range checks. An adapter that merely returns
bytes, a dirty span or null without marking completion retains the original
behaviour. Every draw still checks its requested bounds.

Rust keeps the range of each buffer that the draws of the submit being gathered read, and tells
`write_buffer` whether a write is free of it. A free write goes ahead of the passes, gathered with
the ones it follows. One that is not has the host go on in another buffer (`rename`) or, past what
a submit may copy, write between two passes; its answer says which. Of a changed span only what the
batch's draws read is written, and bytes brought again unchanged are not (`merge_bytes`).

A buffer has the GPU's memory once something is written into it or drawn from it. A storage a program
discarded gives its own back (`idle_buffer`) for the next of that size, and one nobody asks for in
sixty submits goes; drawn from again, it is written from the mirror.

A texture the program let go of may still be held by a state block, for as long as the block is. The
GPU's copy of it goes once nothing read it for sixty submits (`giveUp`) and is made again from the
program's memory if the block is applied; one whose only copy is the GPU's stays.

The GPU is given no index past the vertices of a stream: Safari loses the draws after it in the pass
with it. The primitives that name one are left out and the others drawn as a list (`list` in lib.rs);
a draw of none but such is left out and said. Triangles filled as lines or points are drawn as lists of
their edges or corners.

Vertex Shader 3.0 TEXLDL reads s0..s3 from D3D9 stages 257..260. Rust maps
them to texture and sampler slots 16..19. WGSL uses bindings 32..39 in
declaration order, leaving bindings 0..31 for the pixel shader. Both stages
use group 2 for textures, or group 1 when a fixed fragment uses a texture.
The latter moves the vertex register bank to group 2. Vertex compilation
uses bit 3 of the points argument to opt into style_input, independently
of pixel variants. The initial compile_shader metadata word 41 carries
the stage-local explicit LOD mask. Linked vertex metadata still uses the
same words for vertex attributes.

This subset targets the observed Island command stream. It does not cover the
entire D3D9 API. Examples outside the subset are multisampling and general
multi-stage fixed-function texture combiners. The Rust core owns command decoding, shader translation, stage state, resource data
and draw preparation. JS still provides the live device bridge, WebGPU calls,
caches, binding descriptors and some surface and query handling.

## Island checkpoint and remaining work

The H11 experiment indexes shader handles by id and stage, retains the
4,096 live shader limit and recycles released slots. Draw and clear imports
borrow their binding snapshot for the duration of a synchronous call.
The adapter checks the full list of texture handles and sampler words on
cache hits. It reuses texture references only until a view changes or a
resource is released. Dirty visible mips still upload on the next use.

- The JS reference expands ATI2 to 8-bit pixels on the CPU. The Rust path keeps
  native BC5 blocks when available to save GPU memory. Interpolation and rounding
  can differ. The image comparison still reports every differing byte. A matching
  frame against an older Rust build only guards against a regression.
  Shader compilation and passing the small RGBA fixtures do not establish
  parity with the JS renderer on Island.
- The device bridge still uses JS for COM object wrappers, memory watches,
  live packet preparation, WebGPU objects, caches, queries and presentation.
  The experimental worker requires the test-server flag. There is no
  zero-allocation guarantee.
- Unsupported cases include general shader control flow and the API gaps listed above. The recording exercises a subset
  of D3D9. Other games, device loss and long sessions still need coverage.
- GPU process footprint includes driver and compiler memory. Neither it
  nor logical texture sizes measure dedicated VRAM. A faster worker in
  synchronized replay does not establish a higher in-game frame rate.

## Earlier command rings

In a 32-bit process, `graphics.rust: true` selects the Rust renderer for Direct3D 7, 8 and 9.
The narrower `direct3d9` option still selects only version 9. The default is off.
A missing module or declined root keeps the JS player and reports the reason. The choice is
fixed for the life of a root. A malformed record fails the batch before submission.

The build derives the on-wire slots from the device tables. `replay_legacy` reads each
record in the input arena. `Batch::legacy` adapts its arguments to `Batch::issue` in the
same transaction as the version 9 commands. Rust maintains render state, resolves layouts,
reads buffer ranges and prepares the GPU work. There is no host import for playing a record.
The worker owns the COM lifetimes, memory port and WebGPU objects. It receives the surviving
bindings once per batch. Immediate calls share the device and the GPU resources of the ring.

A texture of video memory nobody can lock has no storage in the program's memory. `takeFrom` takes
an update of it from the rows it comes from, lent for that call. A level nobody updated is drawn
with as zeros in its own format (`blank`). A copy within one level goes by way of a texture of its
own (`takenOut`): Rust tells by the parent, the level and the face, not by the handle.

For D3D9, a refused advance lend can precede a texture's first binding. The worker takes up
the affected faces and levels before releasing the writer. A later draw may have no lend.
Partial coverage updates only the handed blocks and leaves the other texels intact.

Run `node tools/run/d3d9-compare.mjs --legacy` with a hardware adapter to check seeded
programs. A blank image, a different pixel, different return values, state or memory,
a fallback or a validation error fails the comparison.

Direct3D 7 surfaces follow the address of their pixels across flips. The old address
remains presentable while the program draws into the next one.
Only opening Direct3D 7 with the flag set requests the separate `processor.wasm` on the
game thread. A synchronous call while loading, or a load failure, uses JS and reports it.
The guest port keys the processor shared with Direct3D 8's fixed-function vertex processing.

`execute` reads each header and branch when reached. It calls the existing device methods
in order, within the current viewport. A storage failure preserves completed operations.
`process` uses port reads and writes for individual words. The port resolves residency.
Overlapping ranges defer stores in the module until all source vertices have been read.
The JS side prepares matrices, material and lights and supplies the same fog function.
The module computes vertex blending, projection, lighting, attributes and the final RHW.
