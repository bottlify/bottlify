# Live OpenGL on Rust/WASM for the Doom 3 demo

Run from the checkout with a local game bundle and WebGPU. The repository includes
the compiled wasm32 module. Set BOTTLIFY_BUNDLES to the parent of the bundle directory.
No game files are included.

```sh
node tools/run/game.mjs 3f84befac918afe335547b36 --adapter hardware \
    --worker --coi --memory 512 --rust-gl-direct --rust-gl-page \
    --cork-config '{"emitRust":"alone","timings":false}' \
    --graphics-config '{"compressedTextures":true}' \
    --args '+set com_skipIntroVideos 1 +set r_fullscreen 0 +set in_mouse 1 +set com_showFPS 1 +map game/demo_mc_underground'
```

For Mars City with the opening cinematic, replace the map with
`game/demo_mars_city1` and set `com_skipIntroVideos 0`. Use `--executors 1`
in both browsers for comparable memory measurements.

The page server opens no browser window. A headless Chrome client can load
the URL with hardware WebGPU and observe every frame. For interactive use,
open the printed loopback address in Safari or Chrome. Each page starts a separate
game. Click the canvas or the mouse button to capture input, F2 to recapture when
focused and Esc to release. Doom draws its own FPS counter in the upper right.
Reload to restart. Ctrl+C stops the page server. This mode serves the launch
arguments locally and does not use a Chrome debugger or collect a CDP report.

Omit `--rust-gl-page` for the Chrome driver, which defaults to headless. Headed direct runs have no test
deadline unless you specify `--turns` or `--run-seconds`. For automated reports
use e.g. `--run-seconds 90 --shots-every 14`. For the remote worker replace
`--rust-gl-direct --rust-gl-page` with `--graphics-worker --rust-gl`. Omit both
Rust flags to use the standard in-thread JS renderer.

## Execution

The remote mode is the product's `graphics.rust` (`remote/plays-opengl-rust.js`), which `--rust-gl`
sets; the direct mode is the test server's alone. Both disable the JS GL renderer.
Direct mode installs a Rust context at the Win32 OpenGL boundary on the engine
worker. It does not create a remote graphics worker or a second GL state machine.
The normal guest ABI, window system, Cellar allocations and browser device remain.
The remote mode retains the original transport and game-thread query model.

* `direct.mjs` reads pinned command ranges in Cellar memory. If the ring spans
  non-contiguous frames, the direct context pins the needed parts on demand
  until its reader closes. Rust reads records at their mapped offsets. Only a
  record crossing a physical gap needs scratch. A refused pin or a foreign
  memory makes the batch use the ordinary guest snapshot instead. The extra
  pagedBytes counter is a subset of directBytes. splitBatches counts calls to
  the scattered reader and pageMisses counts batches that could not be pinned.
  The adapter exposes Rust query results and buffer metadata to the guest wrappers.
  In the server log, directBytes and stagedBytes refer to ring input only. For two
  samples in a visible, steady scene, divide the change in playMs by the change in
  swaps to estimate ms/frame inside synchronous wasm.play, including WebGPU imports.
  The change in atMs per swap also includes the rest of the engine and waits.
  Neither counter measures GPU completion, JavaScript allocations or GC.
* Smooth point, line and triangle lists from `glDrawArrays` use non-indexed
  WebGPU draws. For smooth lists from `glDrawElements` and
  `glDrawRangeElements`, aligned unsigned 16/32-bit element buffers bind to
  the pass directly. Client indices are streamed as u32, widening 8/16-bit
  values in place. On Chromium the encoder tracks the highest referenced
  byte across draw lists and passes. It writes the new suffix once before
  queue submission. Retained indices stay resident across swaps. Wrapping
  submits the old interval before any offset is reused. WebKit validates
  indices at encode time, so it and unrecognised adapters use the earlier
  upload order, submitting before another write into a used index buffer.
  On every adapter, an update to a native element buffer already read by
  pending draws requires submission first, even through another target.
  Byte and unaligned element ranges, legacy topologies, and element draws
  with client attributes instead read the GL store and stream converted indices.
  No synchronous GPU readback is needed.
* `encoder.rs` plans render passes, bindings, draw submission, adjacent buffer
  writes, texture storage, framebuffer copies and readback packing. Subimage
  updates reuse existing mip storage and check the destination rectangle in WASM.
  The device submits earlier draws before overwriting pixels used by those draws.
* `shader.rs` generates WGSL and a uniform gather layout for fixed-function,
  ARB and GLSL stages. `shaders.mjs` remains a test reference.
* `glsl.rs` owns the shared shader/program namespace of one context. Source,
  compiled units and linked programs use Cellar on demand. A successful
  link gets a new pipeline key and initializes a fresh uniform store.
  Program pipelines have a separate namespace of 4095 nonzero names per
  context. A bind, query or active program assignment creates a reserved
  object. Deleting the bound object clears `GL_PROGRAM_PIPELINE_BINDING`.
  With no current program, `glUniform*` writes to the bound pipeline's
  `glActiveShaderProgram` selection. `glGetProgramPipelineiv` reports that
  program, attached vertex and fragment programs, validation status and log
  length. Pipelines retain the executable after program deletion and follow
  successful relinks. `glValidateProgramPipeline` uses the draw linker without
  binding the pipeline. `glGetProgramPipelineInfoLog` returns the last link
  diagnostic. The Rust linker supports vertex and fragment stages only and
  can report different wording or fewer errors than the JS linker.
  `glShaderBinary` checks SPIR-V module structure and shares one retained
  copy across the supplied shaders. A new source drops the association.
  `glSpecializeShader` and its ARB alias select a vertex or fragment entry
  and lower a single straight-line block into the existing typed shader
  instructions. This subset supports float32 constants and specialization
  overrides, float vectors, construction, basic arithmetic, vertex attributes,
  position, default uniforms and named fragment outputs. Operand IDs used
  for types and values must be below 1024. Unsupported operations fail
  compilation and leave the module available for another attempt. There
  is no general SPIR-V validator. Interstage varyings, resources beyond
  default uniforms and control flow in binary shaders remain unsupported.
  Shader deletion is deferred while attached, and program deletion while
  selected. After a failed relink, uniform index lookup reports no matches.
  Active names and properties still reflect the last executable until the
  next successful link or program deletion.
  The command reader handles core and ARB use-program and uniform records.
  Queries return the source, logs, attributes, typed uniform values and
  uniform indices, names and properties. Active uniform blocks expose
  sizes, member indices, stage references and per-executable bindings.
  Draws gather the referenced values from indexed uniform buffers.
  Flat scalar, vector and matrix members support std140 layout, matrix
  order qualifiers, one-dimensional arrays and constant indices.
  Block arrays share member indices and have separate binding points.
  Fragment shaders can read fixed-size std140 and std430 storage blocks
  with constant indices. glShaderStorageBlockBinding selects one of eight
  indexed storage buffers per block. Draws snapshot CPU-visible values
  from that range. Storage writes, runtime arrays and compute remain unsupported.
  Program interface queries enumerate uniforms, inputs, outputs and
  transform feedback varyings and buffers from the current successful link. After a failed relink those
  lists are empty and resource location queries report INVALID_OPERATION.
  Fragment atomic counter buffer queries reflect one binding and up to
  eight counters, including arrays with constant indices. Draws requiring
  atomic counter execution return INVALID_OPERATION. The separate
  UNIFORM_BLOCK program interface and subroutine resource enumeration
  remain unsupported. `glGetProgramStageiv` reports linked vertex and
  fragment subroutine counts, location spans and maximum name lengths.
  `glGetSubroutineIndex` looks up linked functions by stage and exact name,
  including unused implementations and explicit indices.
  `glGetSubroutineUniformLocation` resolves active uniforms by stage and
  exact name, including explicit locations and implicitly filled gaps.
  `glGetActiveSubroutineUniformiv` reports size, name length, compatible
  function count and function indices in declaration order.
  The compiler accepts one signature per implementation, zero or one
  parameter and a single return expression using constants and the argument.
  Calls use the first compatible implementation. Runtime subroutine
  selection remains unsupported.
  `glsl_syntax.rs` compiles a bounded subset into typed instructions.
  `glsl_wgsl.rs` lowers those instructions on a pipeline miss. Sampler
  unit selection changes the binding layout and shader. Numeric updates
  reuse the pipeline and are gathered at each draw.
* The GLSL path accepts one vertex and/or fragment main. With a single
  stage, the other stage uses the existing Rust fixed pipeline. It handles
  straight-line expressions, scalar and vector constructors, constant
  indices, swizzles, arithmetic, matrix products, selection, dot, normalize,
  mix, clamp, 2D and cube samples, and simple literal uniform initializers.
  Scalar `double` uniforms and their arrays in GLSL 4.00 and later retain
  their declared type for reflection and writes. Queries and draws use
  float32 precision as in JS. Double vectors, matrices and block members
  remain unsupported.
  Limits per context are 255 shader/program names, 16 attachments and
  32 attribute and 32 fragment bindings per program. Named fragment
  outputs support four draw buffers, including constant-index arrays.
  Literal indices 0 through 3 select individual `gl_FragData` slots.
  `gl_FragColor` broadcasts to all active draw buffers.
  Link reserves explicit locations and active bindings before assigning
  free ranges. Draws retain GL slot numbers across missing attachments.
  Limits per stage are 64 KiB ASCII
  source, 63-byte names, 64 symbols and 511 instructions. There are eight
  shared varying vectors and eight sample units. The uniform store has
  128 vectors, and the final gather limit of 128 includes built-ins.
  The guest may store sampler numbers 8 through 15, but validation and
  drawing reject those units. Unsupported syntax fails compilation.
  Full preprocessing, version-specific rules, functions beyond main,
  general control flow, dynamically indexed arrays, struct members,
  dual-source blending and other programmable stages are still open. Neither
  a successful link nor a ring slot test establishes full API coverage.
* `bridge.mjs` forwards ring records and normalises direct calls, including calls made
  when the guest ring fills. Aligned batches in the same linear memory are read in place
  for the lifetime of the call. Other batches use scratch. A rejected record stops this path.
* `texture.rs` maps arbitrary 32-bit names to slots for 2D and cube objects.
  Direct contexts own reservation, target checks, residency, priority and
  deletion. The transport worker retains the game-side query model. Deletion
  drains pending reads before the adapter retires images. Priority is a hint.
  Wrapping supports repeat, mirrored repeat and edge clamping. Legacy clamp
  and clamp-to-border sample the edge even when a border colour is stored.
  Anisotropy is limited to 16 with linear min, mag and mip filtering.
  Integer texture queries preserve raw and normalised border colours. Depth
  mode, comparison settings, swizzles and GENERATE_MIPMAP are stored for
  queries only. Sampling and image generation do not use them yet.
  Eight separate image units support single and multi-bind and indexed
  binding queries. Shader image loads and stores remain open.
  Texture views retain immutable storage and share mip and layer ranges
  across nested views. Transfers support RGBA8 and raw RGBA8UI byte aliases.
  General format reinterpretation and nonzero LOD bias remain open. Array
  mips have separate GPU allocations, so a 2D or cube view of an array
  samples only its selected base mip.
* `framebuffer.rs` owns the draw and read bindings, the state of up to
  1024 framebuffers and 1024 renderbuffers, and retained image references.
  The tables use a single Cellar allocation on first use. Status checks
  use defined mip levels. Bound targets release deleted attachments, while
  unbound objects keep the old allocation through name reuse. Render passes
  can address RGBA8 textures, cube faces, colour renderbuffers or a packed
  depth/stencil renderbuffer. The fixed pipeline broadcasts colour to up to
  four active outputs. RGBA8 array attachments address a single layer
  or cube-array face at a selected mip. For whole arrays and cube maps,
  clears reach every layer and draws and reads use the first layer.
  1D arrays, depth/stencil array views and true multisampling remain open.
  Colour blits and mip generation use a Rust-defined shader and a shared
  64 KiB uniform buffer created on demand. Offscreen targets keep GL row
  order, including for scissoring, winding, texture sampling and readback.
  The adapter presents only the window surface. As in the JS reference,
  multisample storage renders at one sample and depth/stencil blits skip
  those planes. `unsupportedBlits` counts calls that requested those planes.
  Sized renderbuffer formats use RGBA8 or depth24plus-stencil8 storage.
  Depth textures, separate depth and stencil images and compressed render
  targets are outside the current device path.
* `renderer.rs` owns the GL draw state, program registers, matrices, masks, texture
  selectors, sampler state, exact pipeline and binding keys, vertex and index selection,
  colour conversion, BC decompression and uniform packing. The worker shares Cellar memory
  with the engine. Each context has a 1 MiB state block plus stack, input scratch and
  two 8 MiB staging areas for uniforms and indices. An indexed draw is 48 words. Up to 512 draws share one list.
  Resource operations, clears, copies, reads and presentation drain pending draws in order.
* `device.mjs` maps numeric commands to native WebGPU resources, draws and copies.
  The root keeps index spans in shared linear memory using the transport's 32 MiB
  limit and 60-frame aging policy. A GPU offset stays valid on its own index buffer
  until replaced or the arena wraps. A context recycles up to 128 vertex buffers
  (8 MiB total) after submission, only for complete overwrites of matching size.
  Draws and presentation share the backend frame. A nonzero stencil reference
  starts a fresh pass after 480 draws to preserve stencil state on Apple GPUs.
  Interleaved attributes can share one vertex stream. Framebuffer copies sample the
  current surface with integer coordinates in a separate pass, flipping Y. Consecutive
  copies into the same mip level use one pass, including the edge strips.
  `status.mjs` samples the worker's device counters through the test harness and forwards input.

## Scope and checks

This experimental path implements the calls and formats exercised by the demo.
It expects 32-bit addresses, a fixed drawable size, up to 8191 nonzero texture names
plus the default 2D and cube objects and 512 pipeline
layouts per context. It does not implement the complete OpenGL specification. It has no
performance or allocation guarantee. Do not compare benchmark numbers while collecting screenshots.

```sh
node --test modules/core/scripts/build-opengl-live.test.js
node modules/core/scripts/build-opengl-live.mjs --check
```

To rebuild, use rustc 1.100.1 with the wasm32-unknown-unknown target and run the second
command without `--check`. The build derives the opcode table from the current ring and
records the source, compiler and module fingerprints in `renderer.json`.

## Comparing against the JS implementation

Run `node modules/core/scripts/opengl-live-inventory.mjs` to enumerate the guest
entry points, aliases and command slots. A Rust symbol is a search hint only.
It says nothing about supported modes or pixels. The standalone JS context
remains the reference used by the live tests.

* `matrix.rs` maintains independent modelview, projection and texture stacks
  (eight vertex units), multiplies in double precision and updates the float
  shader inputs. Invalid transforms and stack errors leave the top intact.
* `read_state.rs` writes typed replies in a reusable part of each context.
  Current colours, normals and coordinates retain query precision independently
  of the f32 shader values. As with other replies, consume them before the
  next query. The test drives the guest overloads with two sets of inputs
  and checks the guest bytes for boolean, integer, float and double queries.
* Ring tests drive the same records through the JS command runner and the
  live WASM. They exercise argument layout, matrix order, limits, errors and
  independent texture units. The host tests cover direct double arguments.
  These tests do not establish completeness of immediate-mode draws, GLSL,
  framebuffer objects or the other command families outside the demo.
* Direct contexts retain pending draw lists across successive ring segments.
  A readback, swap, explicit flush or conflicting resource change drains them.
  Intermediate submissions upload the new uniform interval only.
* `immediate.rs` captures the vertex position, normal, colour and eight texture
  coordinates between Begin and End. The interleaved stream grows on demand
  with a ceiling of 44 MiB per frame (262144 immediate vertices when used alone).
  `glGetMap*` and `glGetnMap*` read packed curve and surface coefficients,
  orders and domains directly into guest memory. The scalar and vector
  `glEvalCoord2` forms evaluate surface maps in double precision, including
  automatic normals and texture coordinates for unit zero. `glEvalPoint2`
  samples the surface grid set by `glMapGrid2f` or `glMapGrid2d`.
  `glEvalMesh2` draws grid points, line strips along each row and column,
  or quad strips between adjacent rows.
  `glEvalMesh1` samples the current curve grid over an inclusive range and
  emits points or a line strip through the same stream. Each vertex uses
  the current fog coordinate or its evaluated position for eye depth.
  Arrays, immediate mode and client indices expand loops, strips, fans, quads
  and polygons into the same order as the JS reference. Per-vertex
  material changes and polygon tessellation are outside this path.
* `polygon.rs` keeps triangle, quad and convex polygon boundaries intact
  for per-face line and point modes. Rust clips against the six clip-space
  boundaries and enabled user planes, classifies winding and emits runs of
  like faces in submission order. Scratch grows on demand up to 32 MiB.
  Two filled faces retain the ordinary draw path. Boundary modes require
  fixed positions or ARB_position_invariant. Intersections interpolate
  attributes before lighting. The GPU uses its own one-pixel edge rules.
  Edge flags and depth offset on boundaries remain open.
* Polygon stipple uses 16 uniform vectors per filled draw while enabled.
  The pattern is stored as exact 16-bit halves. Its origin is the lower
  left of the current target. Pixel pack and unpack support guest memory
  and buffer offsets, including partial bytes and reversed bit order.
* Single-pixel points use native vertex fetch. Larger points use one instance
  per point and two triangles generated by the vertex shader. Non-indexed
  arrays retain their original streams. Indexed draws gather each referenced
  vertex once per index into the shared transient stream, in GL order.
  The shader clips the centre, evaluates fixed-function distance attenuation
  or ARB result.pointsize, then limits the square to 1 through 64 pixels.
  Sizes, limits and attenuation are uniforms. The default point and line
  size is one pixel. Lines always use the device's one-pixel rasterizer.
  limitedRasterDraws counts draws with a non-unit line width, line stipple,
  smoothing, point sprites or additional sample controls. Those settings are
  queryable. They do not change coverage. Targets have one sample and
  glGetMultisamplefv returns the centre of that pixel.
* `vao.rs` keeps 16 attribute records and 16 binding points inline. The
  compatibility aliases share one format, pointer and enable. The last writer
  wins. Buffer offsets, literal strides, relative offsets and divisors resolve
  when their bindings change. For ordinary draws a nonzero divisor reads
  element zero. Native aligned constant inputs use zero-stride WebGPU streams.
  Generic current values remain per context and feed GLSL and the unaliased
  ARB inputs. The vertex and pixel client stack supports 16 pushes. The
  array lock tracks its range and errors without caching client memory.
  A context using named VAOs acquires a 16 KiB name table on demand and a
  1,072-byte image per visited object including the default. Up to 4,095
  nonzero names can be reserved. Deleting a buffer detaches it from saved
  images as well, so a recycled name cannot silently change a saved source.
  Retaining deleted stores in inactive VAOs remains open. Integer and
  double fetches convert to f32 as in the JS renderer.
  Edge-flag and colour-index arrays carry client state for queries only.
  The separate current colour index retains double precision across display
  lists and GL_CURRENT_BIT saves. As in JS, it has no effect on RGBA draws.
  Indexed queries here cover the four vertex binding parameters.
* `instances.rs` accepts direct, multi-draw and indirect variants of array
  and element draws. The signed base vertex applies after primitive restart.
  Aligned uint16/uint32 element buffers use native nonnegative base vertices.
  Negative bases use private indices. All four adjacency modes drop adjacent
  vertices when there is no geometry shader. Restart runs use one reusable
  allocation per context, at most 8 MiB, acquired only on encountering a marker.
  The command reader accepts padded indirect records, parameter buffers and
  the compatibility guest pointer path. It reads CPU-visible command data.
  GPU-written indirect commands remain open.
* An aligned unit-rate instance VBO uses WebGPU instance stepping. Other
  formats and divided streams reuse the transient arena. Attributes with
  different rates never share a pipeline stream. Each extended draw records
  two extra words in the encoder (4 KiB total across 512 draws). Large points,
  polygon boundary conversion and stencil-enabled triangle draws use serial
  instances to preserve order. Indexed large points reading gl_VertexID submit
  one point at a time. The GLSL subset handles vertex, instance and draw IDs,
  base vertex and base instance, scalar comparisons and vector equality.
* `far.mjs` splits a pointer of a 64-bit program into an origin and an offset the module's
  32-bit words hold. `FAR` has the origin of the call's pointer, a client array's lies in its
  binding's record, a map's in its own; only the host adds the two.
* The sender lends a client list of indices once and names it until it is written, so the list
  is kept whether or not its draw is made (`leave_elements`). Client vertices are lent at every
  draw (`keepsVertices`), as they are copied at every one.
* `client.rs` snapshots client array memory when the guest draws. A single
  tightly packed float array with 2 to 4 components goes into the transient
  stream in one read. Other inputs are converted to interleaved float4 fields
  in WASM using a 64 KiB window in the same allocation. Mixed VBO and client
  attributes share the same vertex range. Each submission uploads only the
  new stream suffix. Indexed draws need a readable span between the smallest
  and largest referenced vertices. A shifted range uses rebased indices to
  avoid negative baseVertex on WebKit. Expanded and original indices must
  fit together in the 8 MiB index arena.
* `buffer.rs` holds mutable GL buffer bytes in Cellar, independent of the target
  used to upload them. A null allocation defers CPU storage until first access.
  A replacement with data can reuse the existing CPU allocation even when
  the new size differs. Unused capacity across all names is limited to
  256 KiB per context. Native buffers and GL bounds still use the requested
  length with the usual four-byte GPU padding. The initialized prefix is
  reset on replacement. Zeroes fill gaps so reads never expose old bytes.
  Adjacent and overlapping sub-data writes share one queue write. Partial
  words preserve their neighbours. A pending draw keeps its original GPU
  buffer until submit, including across deletion and name reuse.
  The counter bufferBytes sums allocated payload capacities on the CPU
  (padded to four bytes), excluding object metadata and native GPU resources.
  Targets currently include array, element, copy-read and copy-write.
  The direct context implements mutable buffer queries, reads, deletion,
  bound and named copies, creation and direct state access for mutable
  uploads and reads. Named operations restore the copy-write binding.
  Shared object namespaces, buffer clears, GPU-written contents and other
  binding targets remain separate features.
* `mapped.rs` validates immutable storage and the permissions on whole
  and range maps, including the named variants. A guest allocation exposes
  an aligned address with the requested offset modulo 64. Closing a map,
  deleting the object or closing the context returns its guest allocation.
  The runtime supplies the allocator and the guest memory accessors.
  A nonpersistent explicit map writes only flushed regions. As in the JS
  renderer, array draws, indirect command reads, buffer readback, sub-data,
  copies and clears refresh every writable persistent map, including maps
  of unrelated buffers. Explicit unmap retains those snapshots and discards
  later unflushed changes. A reusable 16 KiB window
  handles noncontiguous guest pages. The first changed byte triggers an
  ordering check for earlier draws. Only changed spans, rounded to whole
  WebGPU words, go to the queue. An unchanged draw needs no new upload.
  Sub-data and buffer copies also update the intersection with a live map.
  Scans cost time proportional to the total writable persistent range.
* All fifteen buffer targets support generic binding, binding
  queries and the same byte store. This covers data management only.
  Transform feedback objects reserve up to 4095 nonzero names per context.
  Each object, including object zero, owns four indexed buffer points.
  Switching objects preserves the general binding. Named buffer operations
  update the same points without binding the object. The GLSL linker resolves
  glTransformFeedbackVaryings for scalar and vector vertex outputs, including
  gl_Position, interleaved skips and buffer separators. For GLSL 4.40 and
  later, vertex outputs with xfb_offset override the API list. Program and
  pipeline links order them by xfb_buffer and byte offset, check overlap
  and alignment, and use xfb_stride or the end of each buffer's last output.
  This covers decimal layout values and the live grammar's standalone float
  and vector outputs. Output blocks and arrays remain unsupported.
  Legacy varying queries keep the last executable after a failed link.
  Begin, pause, resume and end
  track session state per object. Begin checks the linked output strides
  against the bound buffers. Running sessions restrict program changes,
  indexed buffer updates and draw modes. Begin reports a divergence because
  the device does not write captured vertices. For glDrawTransformFeedback
  and its stream and instanced forms, Rust counts complete primitives that
  fit the active ranges before rasterizer discard. Stream zero draws that
  many vertices from the current VAO. Other streams are empty. Reading
  captured attributes from output buffers still requires device writes.
* `queries.rs` owns the query namespace, active targets and streams,
  availability, conditional rendering and 64-bit results. The table grows
  to 1,048,576 entries, including measurements awaiting readback after reuse.
  Both live paths use the host monotonic clock in nanoseconds for timers.
  Worker completions use the recorded context’s measurement numbers.
  When the live root is used as a recording model, `countWaited` identifies
  the pending measurement and `countTold` completes it by end number.
  Reads already waiting keep their measurement across name reuse and deletion.
  Bound and named query writes update Rust buffer storage and persistent
  mappings. An unavailable no-wait result leaves the destination unchanged.
* Occlusion measures WebGPU render passes containing draw lists. Each
  measured list starts a pass and resolves up to two slots if stencil state
  splits the pass. Ending a query submits outstanding resolves. Rust sums
  the returned samples and converts either any-samples target to a boolean.
  Empty queries finish immediately. The JS reference without a GPU uses
  viewport area instead. Device tests use the JS GPU path for comparison.
  Conditional draws and clears use the completed result, including inverted
  modes. If readback is pending, the synchronous encoder draws until the
  count arrives and reports a divergence, including for wait modes.
* Generated primitives count assembled lists, including instance repetitions
  and primitive restart runs, before clipping and rasterization. Live has
  no geometry or tessellation output, secondary stream emission or transform
  feedback capture. Secondary streams and feedback writes therefore count
  zero. The non-device JS context also counts zero generated primitives.
  Like JS, generated primitive queries exclude feedback replay draws.
  Live rejects blocking reads and simultaneous reuse of an active stream’s
  name. For higher streams JS can instead leave a blocking read pending
  or allow stream zero to reuse the name.
* `pixels.rs` computes two-dimensional layouts for pixel pack and unpack.
  An offset of zero selects the first byte of a bound store. RGBA8 uploads
  without conversion pass the store and row stride to WebGPU. Conversions
  read the store directly and write to reusable scratch. S3TC level and
  rectangle uploads use BC where available, with Rust decompression for
  devices without BC.
* `glGetTexImage` packs byte-backed colour levels into RGB, RGBA and BGRA
  words in guest memory, including reversed fields, R11F_G11F_B10 and
  RGB9_E5. RGBA8UI views clamp integer components to the field widths.
  As in JS, legacy levels read with legacy packed types ignore byte
  swapping and image skips. Array levels and newer packed types use the
  full pack layout. Packed reads through named and robust getters and
  uncompressed texture reads into pack buffers remain unsupported.
* `glGetCompressedTexImageARB` (also the core alias),
  `glGetCompressedTextureImage` and `glGetCompressedTextureSubImage` read
  S3TC levels and cube faces on both live paths. Rust checks the box,
  byte limit and pack store. Origins must start on 4×4 blocks. Partial
  blocks are allowed at the right and bottom edges. WebGPU copies native
  BC1–3 blocks in texture order and Rust removes row padding before writing
  tightly packed bytes to guest memory or a pixel pack buffer. Recorded
  calls wait for the played device and refresh the model’s pack store.
  Once an upload has been decoded to RGBA, the original blocks are gone.
  As in the JS device path with released blocks, the bound getter raises
  INVALID_OPERATION and the named getters return zero-filled blocks.
* `glPixelZoom` and `glPixelTransferf` share the pixel mode attribute group.
  Rust applies RGBA scale and bias after unpacking byte textures and before
  packing `glReadPixels` and legacy `glGetTexImage` results. Named and robust
  texture getters read storage directly, as in JS.
  Stencil mapping, index shift and offset, and depth scale and bias remain
  queryable. Setting any of them to a non-identity value reports one shared
  divergence per context. Stencil-index reads return `GL_INVALID_OPERATION`
  without writing the destination. JS has no `glIndexMask` implementation.
* `glDrawPixels` receives unpacked RGBA bytes from the guest adapter. Rust
  applies pixel transfer, alpha testing and signed zoom at the saved raster
  position. The device draws clipped rectangles with raster depth and fog.
  Depth, stencil and colour-index images are skipped as in JS. `glBitmap`
  advances a valid raster position only. The guest adapter supplies no glyph
  bits.
* `glCopyPixels` snapshots the read framebuffer's colour rectangle before
  drawing, so overlapping copies see the original pixels. Rust maps visible
  rows and columns through signed zoom and prepares the transfer and alpha
  tables. The shader treats out-of-bounds samples as transparent black before
  transfer. Depth and stencil copies report a divergence and draw nothing,
  matching JS.
* `glPixelMapfv` and `glGetPixelMapfv` handle all ten maps, including the
  unsigned integer and short forms, bounded getters and pixel buffers.
  With `GL_MAP_COLOR` enabled, RGBA byte transfers look up the nearest
  entry in each channel's map after scale, bias and clamping. The maps
  themselves survive a pixel mode attribute restore.
* A colour read holds the transfer settings, layout and pack name until
  mapAsync completes. Replacing the store invalidates that pending write.
  Only pixel bytes are changed in a pack buffer, preserving row padding.
  The common guest entry point passes the offset to direct contexts.
  The JS reference keeps its original read path. Direct GL supports one
  pending read per context. Depth and stencil readback, index and stencil lookup,
  bitmap bit order and three-dimensional image transfers are still open.
* `clear_buffer.rs` validates the 33 internal buffer formats. A clear
  reads at most one client pixel from the guest before writing. Conversion
  and repetition run in WASM with fixed scratch space. A buffer clear also
  updates a live mapping. Memory barriers validate global and regional masks
  and order pending work at a queue boundary. This does not implement GPU
  storage writes or shader image access. These paths require direct mode.
* The live backend handles separate RGB and alpha factors and equations,
  including min/max, constant colour or constant alpha, and winding changes.
  Each draw buffer can select its own factors and equations through
  `glBlendFunci`, `glBlendFuncSeparatei`, `glBlendEquationi` and
  `glBlendEquationSeparatei`, including their ARB aliases.
  The blend constant is dynamic. Dual-source blending and simultaneous use
  of both constant colour and constant alpha as RGB factors are rejected
  when a draw needs them.
* `raster.rs` separates the core back-face stencil state from the back face
  selected through EXT_stencil_two_side. Only device state is reduced to eight
  bits. If WebGPU cannot share stencil masks or references, each triangle
  is issued in place with opposite culling and a common uniform allocation.
  Only one of the two calls can rasterize it. This costs two calls per triangle
  in that case. Matching states keep a single draw for the entire list.
  Partial colour, depth and stencil clears honour masks and scissoring.
  Polygon offset including the optional clamp only applies to triangles.
* `assembly.rs` owns the ARB assembly program names, bindings, source
  revisions and parameters. The 510 named slots and two default objects
  reuse space in the existing context. Each stage has 96 environment vectors.
  A program only allocates its 256 local vectors on the first write. Draws
  gather only the vectors used by the linked stages. Reloading a name assigns
  a fresh pipeline key. Deletion frees the source and local vectors even if a
  previous draw is waiting to be encoded. The adapter lends Cellar storage and
  copies guest program text on upload.
  This is a per-context table. Cross-context object sharing, instruction count
  queries and the full ARB grammar are still open. Headers are checked at
  upload. The compiler checks supported instructions when the pipeline is
  built, so a syntax error may still stop a draw instead of being reported
  at upload. Both stages retain the compiler's 64 KiB source limit.
* `fog.rs` keeps the query precision of the guest values and packs two
  vectors for the fixed shader. Fog is computed per vertex from eye depth
  or an explicit coordinate. Immediate vertices only grow when explicit
  coordinates are needed. Client and bound half, float and double arrays
  share the existing transient stream. The supported pointer queries cover
  position, normal, colour, texture and fog arrays. The eight hint targets
  are stored and queried as in the JS renderer.
  An ARB vertex program can pass result.fogcoord to fixed fog or to
  fragment.fogcoord. A fragment program reads the raw interpolated value.
  An ARB vertex stage with no fog output gives fixed fog full visibility and
  supplies the current coordinate to a fragment program. ARB_fog_linear,
  ARB_fog_exp and ARB_fog_exp2 use this interpolated coordinate per fragment
  independently of GL_FOG, after colour clamping and before alpha testing.
* The fixed fragment stage and ARB fragment programs use all eight alpha
  comparisons. Changing the reference uses the same pipeline. The comparison
  changes the shader, as do the fog equation and coordinate source.
* `glLogicOp` stores all sixteen modes for queries and the colour buffer
  attribute stack. Both WebGPU renderers report the limitation on the first
  draw with `GL_COLOR_LOGIC_OP` enabled and write fragments without
  applying the bitwise operation.
* `environment.rs` validates per-unit texture environments. The fixed shader
  samples enabled units first so a combine source may name a later enabled
  unit. In this case the JS reference currently reads the previous result.
  A source naming a disabled unit rejects that shader. LOD bias and point
  coordinate replacement are stored for queries only, as in the reference.
  The six environment modes use the selected base format. The colour and
  bias stay out of the pipeline key. Legacy, RGBA8 and S3TC level formats
  are the focus of this path.

* With FLAT shading and the default last-vertex convention, immediate, array
  and element draws put the GL provoking vertex first in each WebGPU primitive.
  glProvokingVertex can select first-vertex order instead. Triangles keep
  their winding. Both triangles of a quad use its fourth vertex, and a
  polygon uses its first. Only the primary colour is flat. Texture
  coordinates and fog retain their interpolation. Smooth lists keep their
  original order and native aligned element buffers.
* Fixed lighting keeps eight sources, both materials and the light model in
  4 KiB of extra context space. Position and spot direction are transformed
  at specification time. A modelview edit invalidates the inverse transpose
  for the next lit draw. Only the active lights are gathered into uniforms.
  A vertex program bypasses fixed lighting. A fixed vertex stage computes
  front and optionally back colours. Separate highlights are added after
  texturing, before fog, when the fragment stage is fixed. Lighting and
  material parameters use doubles for guest replies and floats on the GPU.
  Like the reference, material changes inside one begin/end group use the
  last material for that draw. Colour indexes retain their RGBA defaults.
  The existing 128-vec4 uniform limit applies to the complete shader.
* EXT secondary colours and the core aliases support current values,
  immediate vertices and array pointers. The fixed colour sum adds RGB
  after texturing and before fog. Separate lighting supplies the highlight
  instead when selected. The extra immediate field is enabled on demand.
  VBO formats without a native device binding are expanded in Rust from
  the CPU buffer store. This includes three-byte RGB and unaligned doubles.
* `generation.rs` stores per-unit modes, object and eye planes, and six user
  clip equations. Eye and clip equations are transformed by the inverse
  transpose at specification time. The key includes three bits per active
  coordinate and six independent clip enables. Changes to plane coefficients
  reuse the pipeline. Texture coordinates support object and eye linear,
  sphere, normal and reflection mapping. Query values retain f64 precision.
  The fixed vertex stage and position-invariant ARB vertex programs compute
  signed distances. The fragment stage rejects negative distances using
  the portable path. Native WebGPU clip-distances are not requested here.
  The extra context storage costs 4 KiB per context.
* glEdgeFlag and glEdgeFlagv are legal inside glBegin/glEnd in compatibility
  contexts. Display lists copy the flag value. As in the JS renderer, line
  mode draws all polygon edges regardless of the flag. Core profiles reject
  these calls, legacy client array enables and the edge and index pointers.
* glArrayElement snapshots enabled conventional inputs, updates the current
  attributes and emits a vertex when the vertex array and immediate mode are
  active. It reads VBO offsets from Rust stores and copies only the requested
  components from client memory. glInterleavedArrays derives the fields of
  all fourteen layouts on the current client texture unit. Both immediate
  and array draws accept signed and unsigned 2_10_10_10_REV words. The
  element path uses the JS compatibility formula for signed normalisation.
