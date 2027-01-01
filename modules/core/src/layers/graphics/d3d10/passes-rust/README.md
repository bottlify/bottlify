# D3D10 and D3D11 pass recording

Off. Part of the same feature as [resources](../resources-rust/README.md) and
[the shader translator](../../d3d10-core/README.md). Nothing in the runtime selects this
entry. The references are [geometry](../geometry.js), [stream output](../streamout.js),
[geometry passes](../geometry-wgsl.js), [tessellation](../tessellation.js),
[fixed passes](../tessellator-wgsl.js), [linked passes](../linked-passes.js),
[device](../device.js) and [renderer](../render.js).

## One owner

`createPasses(run, storage = 134217728, groups = 65535)` in [passes.js](passes.js) loads
the builds for the run and opens private places named `passes` and `ptess`. Storage is the largest
binding in bytes, 16 through 128 MiB. Groups is the largest grid dimension, 1 through
65535. The result gives `word`, `bytes`, `api` (the wasm exports themselves) and
`cpu`, `linkBytes` and `release()`. Call release after all acknowledgements. A busy or
damaged room throws.
Release twice is harmless. Raw exports, word and records expire with the owner.
Never retain a word across reuse of the place.

The entry instantiates [tessellator-rust](../tessellator-rust/README.md) over the
same Cellar memory first. Its raw Wasm export is the only function import,
`env.tessellate(i32 × 13) -> i32`. The loader also supplies the shared memory and
the two immutable bases. Both builds must agree on address width. No global
feature selection changes. The device's existing declaration reader still sees
the same table, tag, seal, pin offsets and record prefix.

Setup opens the tessellator once at the **word** `cpu`. `link_bytes()` gives the
whole second allocation. `attach(word,cpu,linkBytes,roomBytes,countsOffset)` checks
the 132-byte room, tag 0x54450001 and counts at byte 4 before the first record.
Only the emitter writes those 33 words. The remaining 4096 six-word rows keep
counter mappings. Header words 13..15 are cpu, resource owner word and mapping count.
The original raw `open` still works alone for the original API. Release returns
both places once. Never open a second owner over either allocation.

Use one writer. Every argument and answer is i32. A span below expands to three arguments
`lo, hi, bytes`, a split byte address, low word first, and a u32 byte length. High is zero
on memory32. Zero address is legal only for an empty span. Words are little endian and may
be unaligned. Lend the full declared ranges, stable, exclusively, pairwise disjoint and
outside the entire owner and all pinned record prefixes. Rust checks this and linear bounds.
The caller owns Cellar placement and page residency. Only the owner writes the table.
The header checksum, record checksums and counter checks detect accidental damage.
They do not authenticate the caller.

- `api.room_bytes()` sizes the table. Setup uses `open(word, bytes, storage, groups)`.
  The word is the place's **word index**. Only open a fresh, dedicated place.
- `api.request_words()` gives the fixed request prefix. `required(word, request)` gives
  the byte reservation, or zero for a malformed span or row count. This is a conservative
  bound including room for cache misses. The writer touches only the used prefix.
- `record(word, request, source, output)` validates, plans and seals one draw piece or
  operation. Source is the resident indirect arguments starting at the requested offset,
  or an empty span. Supply the same arguments on a retry. On success retire the input
  spans immediately. The record contains the request by value, consumed arguments,
  uniforms, component mapping, attribute offsets, link keys, commands and object generations.
- Submit records in order. A reader uses only the record and the numbered objects it
  names. Hold every named object and backing generation through playback. Rename on write
  or wait. `held(word, id, revision)` counts outstanding records naming this resource
  generation in their fixed buffer fields or binding rows, once per record. Zero unused
  fields. View, shader and layout IDs must stay unique and live separately.
- `ack(word, generation, commandCount, points, indices, patches)` retires exactly that
  record, even out of order. Give the requested counts from its reads, zero for absent
  reads. Growth doubles each room separately from 65536 points, 262144 indices and 1024
  indirect patches to at most 8388608, 16777216 and 65536. The caller reports losses by
  comparing replies with the record's original room. Never write into a pinned record.
- `end_frame(word)` resets the three slot cursors after encoding. It releases no pins.
  `evict(word)` drops cached links, leaving the serial allocator monotone. Neither
  invalidates records. `close(word)` belongs to release.

## Request version 0x50530001

Offsets below count u32 words. Fill the prefix with zeros before setting fields. Buffer
triples are `resourceId revision ByteWidth`, from the numerical resource owner. IDs are
1 through 0x7fffffff and revisions nonzero. Three zeros mean unbound. Immutable shader and
layout IDs are their creator's numbers. Supply the actual translated stage shape.

| Word | Meaning |
| --- | --- |
| 0 | 1 draw, 2 dispatch, 3 SOSetTargets, 4 DrawAuto, 5 statistics read, 6 validate and map SO declaration |
| 1 | Flags below |
| 2 | D3D primitive topology, including patches 33 through 64 |
| 3..7 | Count, instances, start vertex or index, signed base vertex bits, start instance. For dispatch use 3..5 for X Y Z |
| 8..13 | VS GS HS DS CS and input layout IDs, zero when absent |
| 14, 15 | Rasterized stream or 0xffffffff, zero-based piece |
| 16..20 | Index buffer triple, DXGI format 57 or 42, byte offset |
| 21..27 | Arguments triple, byte offset, D3D11 MiscFlags, count bound, instance bound |
| 28..33 | GS input vertices, output vertices per primitive, maximum emitted per stream, instances, input and output registers |
| 34..38 | GS stream count and up to four distinct stream numbers in declaration order |
| 39..45 | HS input points, output points, input registers, output registers, constant registers, domain, partition |
| 46..50 | Supplied SO stride count, then up to four byte strides |
| 51..55 | Counts of the five trailing tables, each at most 512 |
| 56, 57 | HS output primitive, VS input register count |
| 58..63 | Reserved |
| 64..79 | Four SO buffer triples each followed by a byte offset. All ones appends |
| 80..239 | 32 vertex buffer triples each followed by stride and offset in bytes |

Flags add 1 indexed, 2 host indirect, 4 GPU indirect, 8 pass-through bytecode, 16 feature
level 11, 32 D3D10 single-stride call, 64 non-null declaration, 128 no raster position,
256 count bound present, 512 instance bound present. Host and GPU are exclusive.
Use the renderer's GPU path for GPU-written argument buffers with DRAWINDIRECT_ARGS
(0x10). Host arguments have 3, 4 or 5 words for dispatch, draw or indexed draw. GPU GS
also needs the last host words for starts, base and unbounded instances. The actual count
and instance count are copied on the GPU. An unbounded count sizes 16384 input primitives.
GPU patches and GPU dispatch take no host words.

Append the following tables tightly at word 240, in this order. A semantic ID interns the
uppercase name, zero for a gap. This avoids comparing hashes of names. A GS made from VS
or DS bytecode derives its input, output and maximum vertices from topology and uses one
stream, one instance and the output register count on both sides.

| Words per row | Values |
| --- | --- |
| 5 | GS signature stream, semantic, index, component mask, register |
| 6 | SO entry stream, semantic, index, start component, component count, output slot |
| 4 | VS signature semantic, index, register, system value |
| 7 | IA semantic, index, DXGI format, slot, aligned offset or 0xffffffff, classification, step rate |
| 10 | Own binding stage (word 8..12), binding, kind, backing triple, offset, size, view ID, storage format |

Use binding numbers from [wgsl.js](../wgsl.js). Kinds 1..6 are read storage, writable
storage, uniform, texture, storage texture and sampler. For nonbuffers give a nonzero
extent in the triple and zero range. Pass resolved storage format numbers for texture
UAVs at bindings 288..351. The CS key orders these by slot, independent of binding row
order. A view's range uniform and counter are separate rows at 352+slot and 416+slot.
For `record` the resource owner supplies resolved backings and any initial UAV counter upload.
Buffer ranges start on 256-byte boundaries, are nonempty whole words and fit the backing
and binding limits. Use materialized offsets. Multiple writable aliases in one stage
are refused. Use `record_bound` below for subresource resolution and auxiliary writes.

## Snapshot

| Word | Meaning |
| --- | --- |
| 0..5 | Tag, generation, occupied words, command count, first command word, request words |
| 6..9 | Piece, pieces, diagnostic bits, link misses |
| 10..15 | Patches, per instance, point and index capacities, point and index maxima per patch |
| 16..22 | GS invocations, primitives per instance, room per stream, draw topology, rasterized GS stream or all ones, output vertices, used IA mask |
| 23..27 | SO component writes and four resolved strides |
| 28..31 | Tess and GS argument offsets, tess and GS uniform offsets, all in bytes |
| 32..35 | Point, index and indirect patch room at recording, indirect patch flag |
| 36..39 | Used attributes, first attribute word, instance mask and zero-step mask |
| 40..46 | Resolved count, instances, first, base vertex, first instance, primitive and instance bases |
| 47..52 | Effective tess uniform byte offset and up to five original host argument words |
| 53..58 | CPU count plus one, XY, indices, offsets and args word positions, kept points |
| 59 | One for a resource-checked record |
| 64..383 | Five tessellation uniform slots |
| 384..767 | Six geometry uniform slots, also used for counter calls |
| 768 onward | Request, then SO rows of five words, then IA rows of four words, then commands |

A SO row gives slot, stream, register, component and destination word. An IA row gives
slot, shader location, resolved offset and format. The stream order is ascending IA slot.
Diagnostic bits 1, 2 and 4 indicate unbounded indirect count, step rate above one and
DrawAuto through an unsupported stage. A zero draw topology with a GS can still have
stream output. Submit pieces 0 through pieces minus one with unchanged original inputs.
A list can split within one instance. A strip can split only between instances.
A GS after tessellation and a pass-through stay whole.

### Reservation bound

The maximum `record` reservation is **151488 bytes**. Each of the five counts is
at most 512 before sizing. The request copy needs at most
`240 + 512 * (5 + 6 + 4 + 7 + 10) = 16624` words. Each named SO entry adds at most
four five-word rows, gaps add none and each IA element adds at most four words.
Each shader binding adds eight command words at most once. The VS runs either before
the HS or directly before the GS. HS, DS and GS each have at most one binding group
of their own. A CS dispatch is a separate operation.

The remaining 4096 words cover the following upper bounds, including cache misses.

| Commands | Words |
| --- | ---: |
| Up to six tessellation and six geometry dispatches including SO | 12 × 243 |
| Vertex streams on the single VS dispatch | 30 × 8 |
| Local buffer makes, one per name, with 32 names budgeted | 32 × 7 |
| Two uniform uploads, five argument copies and two reads | 14 + 50 + 14 |
| One raster group, one index binding and one draw | 53 + 7 + 8 |
| Total | 3526 |

Each dispatch allows 74 words for a pipeline make, 4 for begin, 74 for pipeline
selection, 10 for two group headers, 72 for nine fixed bindings, 6 for the grid
and 3 for end. The temporary link key fits inside the make or the begin and selection
on a hit. The bounds include mutually exclusive paths. With the prefix the total is
`768 + 16624 + 512 * (20 + 4 + 8) + 4096 = 37872` words. Declarations omit both the
4096 fixed words and the extra eight per shader binding.

### Commands

Successful records can have **zero commands**. Declarations always do. SOSetTargets
with only absent or append targets can register counters without a GPU call. An
ordinary draw without raster position emits nothing if the zero buffer already exists.
In each case word 2 equals word 4 and the generation still needs acknowledgement with
count zero. No command has opcode or length zero. Direct and host dispatch with a zero
dimension return EMPTY before recording. An ordinary direct draw can carry count zero,
and GPU indirect counts are known only at execution.

Each command starts with `code totalWords` including both header words. Addresses into
the snapshot are relative word offsets. GPU buffer offsets and lengths are bytes.
An object pair below is ID and generation. Local buffer IDs have bit 31 set.
The [roadmap](../../../../../../../roadmap/gpu-calls.md) names calls without assigning
opcodes. This ABI numbers the outer calls from 1 in that table's order. No shared
`gpu-core` registry exists in this checkout. For run operations the existing numbers
are from [kept-commands.mjs](../../d3d9-core/kept-commands.mjs). Codes 20..24 extend them.

| Outer code | Payload |
| --- | --- |
| 1 make | 1, buffer pair, allocation size, usage bits. Or 7, pipeline serial, 70 key words |
| 3 write | Buffer pair, offset, first uniform word, bytes |
| 5 run | One operation below with its arguments |
| 7 read | Buffer pair, offset, bytes, record generation |

Collect makes and uniform writes before submitting the run. Writes use distinct frame
slots, including a new backing generation on first uniform use after frame reset. Copies
remain in order inside the run. Attach the reads to completion of their producing work.
A SO statistics read is at its precise position in the stream. The graphics core must
stage it there if later commands can change the counters.

| Run code | Payload |
| --- | --- |
| 2 copy | Source pair, source offset, destination pair, destination offset, bytes |
| 5 end | None |
| 6 pipeline | Serial, 70 key words |
| 10 group | Group number, count, eight words per entry |
| 13 indices | Pair, DXGI format, byte offset |
| 14 draw | Count, instances, first vertex, first instance |
| 15 draw indexed | Count, instances, first index, base vertex, first instance |
| 20 begin compute | Program selector |
| 21 dispatch | X Y Z |
| 22 dispatch indirect, 23 draw indirect, 24 draw indexed indirect | Pair, offset |
| 25 ordered upload | Pair, destination byte offset, record word, byte length |
| 26 synchronize image | Mode and direction followed by the image and range described below |
| 27 range upload | Pair, offset, view, format, first element, element count, element bytes |
| 28 counter mapping | View, view revision, pair, offset, upload flag, value or zero |

Entries are `binding kind id generation offset size view format`. The draw suffix
assumes the ordinary renderer supplies the render pass and pipeline. Group 2 carries GS
places or the domain group. Groups 0 and 1 of compute are the shader's own and the stage's
bindings. A fixed pass uses just group 0.

Key word zero selects the program. The rest are zero beyond these fields.

| Selector | Program and further key words |
| --- | --- |
| 1 | computeMain, CS, 64 slot formats, two 32-bit mirror slot masks for checked bindings |
| 2, 12 | vertexPatches before GS or HS, VS, next shader, vertices, layout, slot and instance masks, 32 effective strides |
| 3 | domainPositions, DS HS GS and input vertices |
| 4 | geometryMain, GS, input vertices, limit mode 0 direct, 1 tess, 2 GPU indirect |
| 5, 6 | scanGeometry, listGeometry. List adds stream count, maximum output, vertices per primitive |
| 7, 8 | streamOut and streamOutDone, GS and input vertices |
| 9, 10 | setFilled and drawAuto |
| 11, 13, 14, 15 | indirectPatches, hullMain with HS ID, tessellatePatches, scanPatches |

The 128-entry cache compares all words and replaces the first probe if full. The
supplied immutable IDs must identify the whole program including its SO declaration.
Scratch storage grows in powers of two starting at 256. Local numbers 1 and 2 are zeros
and counters, 3..11 GS uniforms, arguments, limits, inputs, places, starts, counts,
offsets and lists. 12..15 are separate unbound SO targets. 16..26 are tess uniforms,
arguments, indirect block, inputs, control points, constants, patches, counts, offsets,
domain and lists. 27 is ordinary indirect scratch. 28 is a CPU draw's argument slot.

## Resident operations

`resolve(word, generation, operation, a, b, input, output)` acts on the exact pinned
record on the owner's thread. Supply zero for unused scalars. Input bytes are the
named backing at that generation or a result from the corresponding GPU pass.

1. Expand 4 or 5 indirect words into the 1536-byte tess block. Words 320 and 324
   start the grids, 328 the copied arguments and 336 the saturated patch demand.
2. Scan `a` 48-byte hull records. Direct draws require the full count. Indirect draws
   take the kept count. Output is eight argument words, then 16 words per patch.
   Each job contains the original 12 words, two counts and two exclusive offsets.
   Over-capacity jobs have their first four factors zeroed. Words 4 and 5 of the
   arguments count all demand. Words 6 and 7 are untouched. Pass this table and
   the original hull grant to `cpu_batch`, or let it scan the hull grant itself.
3. Assemble GS input. Supply the entire index buffer when indexed. For limited draws
   `a` and `b` are actual positions and instances. Ten words per invocation give
   active, primitive ID, draw instance, GS instance and six vertex numbers. A restart
   leaves inactive windows in place. Winding restarts after the cut.
4. Scan GS counts and list strips. Input is eight words per invocation (four primitive
   and four emitted counts), then starts in invocation, stream slot and vertex order.
   Output is 32 argument words, four offsets per invocation and the full list room
   of each stream. Unused indices and argument words 6 and 7 stay intact.
5. Turn one filled byte count into four DrawAuto words.
6. Apply stream output. Input is the 32 argument words, full index lists and places
   in 16-byte registers. Output starts with prior statistics (written, needed per
   stream), four prior filled byte counts and each bound target in slot order with
   size rounded down to whole words. Writes stop at the first whole primitive that
   cannot fit all bound targets for that stream. Gaps and unwritten bytes survive.

## CPU patch completion on the engine

`cpu_batch(word,generation,count,phase,hull,jobs,out)` takes three spans. Call
on the single writer before handing the draw to any reader. The original record
must still be pinned and unpublished. Its shader shape and scratch generations
are authoritative, including after growth, eviction and frame changes.

1. Supply the actual hull rows, 48 bytes each. Direct and host draws require
   exactly snapshot word 10 rows. For GPU indirect supply the kept count from
   the indirect block, at most word 10. Zero is legal there. A zero direct patch
   draw returns EMPTY from `record` itself. The scheduler must supply matching
   indirect arguments, hull factors, control points and constants for the draw.
2. Jobs may be three zeros. Otherwise supply resolver 2's complete 32 + 64 × count
   bytes. Rust compares every mode, factor and preserved word, job counts, offsets,
   erased factors and the six argument words against the hull rows. Original factors
   are necessary to verify the over-capacity suffix. The two unused argument words
   remain immaterial. Invalid modes return E_INVALIDARG, stale jobs return -4.
3. Phase 0 returns the exact positive byte count on success, without writes.
   Check for 1 or 3 first. Phase 1 consumes the same grants with a separate
   destination. Short jobs, output or hull return 1, 2 or 3. Retry the same
   generation. A shortage consumes no pin, serial, room contents or output bytes.
4. The engine probes each nonempty retained patch with insufficient XY then
   insufficient index space. These two read-only answers verify both exact sizes
   before any emission. The writing call uses the domain, partition and output in
   words 0..2, factors at byte 16 for 8, 16 or 24 bytes, XY advanced by 8 bytes
   per point and indices by 4 per entry. All addresses split **after** addition.
   It checks status and both returned counts. A disagreement after both probes
   under exclusive ownership is a broken module contract and traps. Culled and
   over-capacity rows never invoke the emitter. Its private counts describe the
   last nonempty emission, never the whole batch.
5. On success the new sealed record replaces the pin, with the same generation.
   Release the old span. A second completion returns -4. Submit only the new
   record and ack its command count once. Header word 53 distinguishes an empty
   completed batch (one) from an uncompleted record (zero). The payload between
   IA and commands is eight draw words, two exclusive offsets per patch, packed
   f32 UV pairs and patch-local u32 indices. Draw words are kept indices, one,
   two zeros, total points and indices including overflow, then two zeros.
   Ack the demand and, for indirect work, the original patch demand.

The command list retains VS, hull, optional indirect setup, domain, GS, SO,
rasterization and reads. It replaces the fixed count, scan and write dispatches.
Makes survive because later cache hits may need them. Ordered uploads at the
fixed stage populate the original offsets, domain and index generations. Empty
copies are absent. The old argument buffer lacks COPY_DST. A separate 256-byte
buffer 28 at this record's generation, usage 0x18c, receives the six draw words
at offset zero. Domain/GS limits, draw and read use that pair. Stage uploads
inside run through a transfer buffer, preserving command order. No later draw
may overwrite the same scratch before the earlier commands consume it.

## W10 bindings on the engine

`record_bound(word,resourcesWord,request,source,out)` accepts draws and dispatches
from [linked_request](../device-rust/README.md). Call after validating the current
replay step and before committing its receipt or first counter change. Keep the
same [resource owner](../resources-rust/README.md) alive through pass release.
Its word is fixed by the first successful recording. Rust reads version 0x52310002,
40 header words, 38 per object and 7 per lease, with address-dependent checksums.
No device or resource pointer enters the graphics record. Keep the independent
device, packet, shader storage and reader loans disjoint and live externally.

With zero output length this entry returns a conservative positive reservation
after validation. Check for input and lease waits first. Add 8 words and 56 per
binding to the original reservation, at most **266208 bytes** total. This covers
two 21-word syncs and one extra eight-word mirror entry per image, or a range
or counter command and a repeated raster group. With capacity, success is zero.
Complete all pieces before giving the device its single receipt. W10 replay owns
resource mutations, including marking each counter as GPU-newer.

- Buffer triples, view parents, CB windows, stage classes and auxiliary generations
  must agree. As in the device, a writable buffer conflicts at backing granularity.
  SO, vertex, index and indirect reads participate. Texture hazards intersect mip
  ranges and slices, volumes by mip. Sampler identities are separately held.
  The checked raster suffix includes the shader's own group for VS or DS when
  binding rows exist. Pass-through GS owns no shader group.
- Each auxiliary must name its primary slot and view. Supply dedicated, held
  16-byte range uniforms at 160+SRV or 352+UAV and four-byte append/count
  storage at 416+UAV. Use the actual backing extent and aligned offset. Run 27
  stages the four view words. Run 28 stages an initial value only when flagged.
  First use includes initial zero. A reset requires a different backing pair.
  A GPU-newer value requires the prior pair and offset. A fresh pair cannot
  overwrite any pinned record's resource. Each mapping stores view, pre-dispatch
  revision, buffer ID and revision, offset and checksum. Keep that backing through
  the last use of the count, including after pass ack.
- `counter_binding(word,view,revision,out)` serves CopyStructureCount after device
  replay. Use the current view revision. The four output words are ID, revision,
  offset and length 4. A CPU-resident value returns EMPTY. A stale mapping returns
  -4. The caller still owns the ordered copy and any readback grant to W10.
- For image rows alone, word 6 selects ordinary view resolution (0), depth read
  as floats (1) or packed/atomic texture UAV (2). The translator's consumer supplies
  that numeric choice before recording. Leave word 7 zero. Keep the resolved
  storage code in word 9 for UAVs. Group kinds 7, 8 and 9 select depth floats,
  words and their generated uniform. The last two share the image pair and view.
  Kind 9 at 352+slot is added automatically. Use the sealed image identities and
  run 26 to resolve those GPU objects.

Run 26 carries 18 payload words. Mode 1 reinterprets equal-size texels, 2 fills
depth floats, 3 copies texels to padded words. Direction 0 precedes the operation,
1 returns writable data afterwards. Next come the backing pair, view, twin format,
mip, levels, first, count, first-level width and height, resource dimension and
texel bytes. The last four are zero or the mirror uniform in texels (padded width,
height, width, count). Copy all listed mips, shrinking each dimension to at least
one, with 256-byte rows for mirrors. Volumes reinterpret whole levels. Identical
uses coalesce by backing, format and range within an operation. Depth fills cover
the full array and chain once per operation. The reference can skip a fill across
operations when no write intervenes. This recorder has no such device write epoch.

## Refusals and differences

Status zero succeeds. Every nonzero status leaves all spans and owner bytes untouched.
Size and hold queries return values instead. D3D void calls remain void at the device.
The owner must distinguish empty work, a reported loss and a retry.

| Answer | Meaning |
| --- | --- |
| 1, 2, 3 | More request, output or source bytes respectively. Supply and repeat |
| 4 | No pin available, close with live pins or open over a live owner |
| 5 | No work, including zero dispatch or absent shader |
| -1 | Unsupported stage, indirect storage or resolver operation |
| -2 | Invalid span, overlap or setup limits |
| -3 | Invalid owner or damaged record at retirement |
| -4 | Stale generation, wrong command count or unusable resolver record |
| -5 | Storage, grid, counter, row, serial or representation limit |
| -6 | Checked binding hazard or unsafe counter rename |
| 7, 8, 9 | Checked binding waits for readback, reader retirement or unmap |
| E_INVALIDARG | Malformed request, stage, declaration or binding |

A maximum of 32 records can be outstanding. Each trailing table has at most 512 rows.
The two vertex slots hold 30 active streams. Counter indices 8..16383 persist by resource
ID across backing changes. Exhaustion refuses the operation instead of skipping a target.
GS sizing also bounds count storage and dispatch dimensions. Direct oversized patch
work and overflowing sums are refused. GS triangle strips with adjacency and GPU indirect
patches followed by GS are unsupported as in the reference. DrawAuto with GS
or patches records the counter operation and flags the missing stage. Pass-through
DrawAuto still records ordinary rasterization when enabled. The JS renderer reuses
its result object and reads demand at frame end. Here demand is attached to each
generation and growth happens at acknowledgement. Defer those replies until frame end
to preserve the sizing sequence.

## Gate

[passes.itest.js](passes.itest.js) needs the workspace preload, the registry entry
`PARTS.passes` and generated passes, resources and tessellator bytes. Only [lib.rs](lib.rs)
is hashed. The builder checks imports and data. Use one test at a time. Cellar memory64
reserves 4 GiB and reaches a window around the carry. The request straddles it and
the records, indirect words and patch jobs lie above it. No physical GPU is required.

Per width the gate generates 160 declarations and 40 linked draws, observes real
JS service calls and dynamic buffer writes, compares dispatch grids through the immediate
context and checked device and compares 432 patches with JS and the existing Rust emitter.
It checks two disjoint D3D10 writes in slot 2 with and without a third write in slot 3.
A synthetic draw fills all five tables to 512 rows, checks the reservation and guards,
and retries a short output. It tests the recorder independently of GPU shader limits.
The gate also exercises resource revisions, pressure, cache eviction, short spans, retry,
corruption, cuts, restarts, multistream lists and counters. The fixture captures link
requests at the service boundary. The fixed compute results are word fixtures and
CPU comparisons, without executing WGSL.

### Independent CPU and binding gate

[batch.itest.js](batch.itest.js) and [binding.fixture.js](binding.fixture.js) need
current passes, tessellator, device10 and resources bytes. Register `PARTS.passes`
with `asks: 'tessellate'` alongside its existing build options. The gate checks
the precise function type, import set and absence of tables, elements and data.
Run separately with Node memory64 support and workspace preload, from `modules/core`.

```sh
gate=src/layers/graphics/d3d10/passes-rust/batch.itest.js
node --import ../cork/src/testing/workspace.preload.js --test --test-concurrency=1 "$gate"
```

Each width exercises actual JS tessellation in all 48 modes, seeded uneven
factors, half steps, subnormals, infinities, NaNs, a capacity cutoff, growth,
zero patches and linked JS draws with and without GS and SO. On memory64 the
first factor crosses 4 GiB. Schedules, unaligned output and W10 packets lie
above it. Refusals repeat with byte snapshots of both pass places, the arena
and live W10 tables. The JS checked device supplies counter renames, initial
values and mirror pitch/order. Image ranges, GPU fills and command encodings
use numeric expectations. No GPU or shader execution is needed.

Two independent negative controls for central verification, rebuilding each time.
Change the index base in `cpu_batch` from `list + k` to `list`. Later patches
overwrite the first patch and the index bytes differ. Separately change the
initial count in `prepare_bindings` from `v.get(HIDDEN)` to zero. Run 28 then
disagrees with the JS counter initialized to 37.

## НЕ НАПИСАНО

- Runtime activation, COM, guest or Cellar ring transport, doorbells,
  ownership of actual retained resources, eviction notifications and journal reporting.
- Automatic W10 scheduling, translator metadata and provenance of supplied hull
  results. CPU completion assumes stable matching factors and the same indirect
  count during playback. No GPU-to-CPU hull delivery, shader execution or rollback
  of prior device receipts. GPU indirect patches followed by GS remain unsupported.
- Allocation of actual counter backings, automatic reuse of mapping slots after
  view destruction, placeholder views, sample-type and sampler adaptation, CB
  growth, compressed or converted reinterpretation and optional adapter feature
  checks. The ordinary renderer still owns targets, PS state, vertex pulls and
  indirect first-instance copies to pulled stream uniforms.
- Connection to the shader core, compilation of linked and fixed modules, GPU object
  creation and retirement, command encoding, readback delivery and frame loss reporting.
  Outer codes and the compute and indirect extensions need agreement with the GPU core.
- GPU execution, device-specific resource counts, shader limits and pixel equality
  require the integrating graphics gate.
- Central generation, builds, tests and mutation checks. Generated bytes unchanged here.
