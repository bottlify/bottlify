# D3D10 and D3D11 resident resources

Off by default. [resources.js](resources.js) loads [lib.rs](lib.rs) through
[system/rust-module.js](../../../../system/rust-module.js). Nothing in the runtime selects it.
The reference is [resources.js](../resources.js), [validity.js](../validity.js),
[device.js](../device.js), [gpuformats.js](../gpuformats.js), [held-bytes.js](../held-bytes.js)
and the resource operations in [render.js](../render.js) and [uavclear.js](../uavclear.js).

## Ownership and memory

```js
const pool = run.place(size, { name: 'dxpool' });
const owner = createResources(run, { slots, api: 11, level: 0xb000, pool, size });
```

One owner per device on its engine thread. The caller lends a dedicated contiguous pool for
the owner's life and chooses a byte offset and capacity in that pool for each create. Rust
checks for collisions with all live resources. It takes only the exact prefix it needs,
zeros it, and owns those bytes until the last hold goes away. Freed bytes are left alone.
Rust places no allocator in the pool. CPU-backed storage is resident from creation, so the
held counters include even untouched resources that the reference can back lazily.

The cold entry places the table under `dxres`. Its size is Rust's `room_bytes(slots)`.
Resources and views share the slots. The header includes a layout tag, capacity, pool
bounds, creation rules, last ID, device holds and held-byte counters. Each record keeps
its native descriptor, counts, ownership and range. The header and occupied slots carry
integrity checks. Layout 0x52310002 adds a separate tail with room for `slots` simultaneous
maps, DCs, readers and deferred buffers combined. Removing an entry may move another entry.
Only Rust writes this table. It must stay private to the engine thread.
A check detects damage and does not authenticate memory supplied by another party.

Call `owner.dispose()` at teardown, then `run.give(pool)`. Disposal gives the table back
once and zeroes the word supplied by saved entries. Object numbers and addresses expire
with their owner. No graphics worker may read these live records.

- `api` is 10 or 11. `level` is 0xa000, 0xa100 or 0xb000. Use 0xa000 for 10.
- `options` defaults to 0. Bits 1 and 2 enable BC and ASTC sampling. BC wins. Bit 4
  substitutes D24S8 for D32S8. Bit 8 uses floats for normalized 16-bit formats. Bit 16
  permits compressed volumes. Without it volumes use texels. Shared textures with ASTC
  selected use texels. These options describe storage, without issuing GPU commands.
- All wasm arguments and results are i32 except for the f32 minimum LOD. A span
  below expands to three arguments `lo, hi, bytes`. Addresses are **byte** offsets, low
  word first, high word zero on memory32. Lengths, pool offsets and capacities are u32.
  All descriptor and output words are little endian and may be unaligned.
- The raw stateful exports use snake case and take `owner.word` first, the table's
  32-bit word index. The JS methods supply it. `open` takes word, table bytes, slots, API,
  level, options and the pool span. `desc_bytes` takes kind and API.
- Keep every declared span live, stable and exclusively lent for the whole call.
  Rust checks linear bounds and rejects overlap with the whole table or pool. A box and
  its source must be disjoint, as must the descriptor, initial record table and source
  data. Read-only initial sources may share bytes with one another. Only empty spans
  may have a zero address. Rust cannot infer Cellar ownership or reach pages itself.

## Calls

`create(dim, descriptor, base, capacity, initial, count)` accepts a native D3D10 or
D3D11 descriptor. Dimension numbers 1 through 4 mean buffer, Texture1D, Texture2D and
Texture3D. `descBytes(dim)` gives the size. D3D11 uses its own MiscFlags numbers and
a sixth buffer word for StructureByteStride. GetDesc resolves zero mip counts to the
full chain and clears the stride of an unstructured buffer.

Omit the last four arguments for no initial data. Otherwise `initial` is a span of
`count` consecutive 20-byte records, each `lo, hi, bytes, SysMemPitch, SysMemSlicePitch`.
This replaces the guest pointer with a bounded span. Records are in subresource order.
An omitted tail stays zero. Creation substitutes tight pitch for zero and pitch times
block rows for a zero slice pitch. All records are checked before the first write.
`required(dim, descriptor)` gives the pool bytes. Add `index, pitch, slicePitch` for the
source length of one initial record. A size query alone does not validate usage or binds.

`view(id, kind, descriptor)` takes the resource ID and the view bind bit. Use 8 for SRV,
32 for RTV, 64 for DSV or 128 for UAV. Omit the span for the default view. Explicit
descriptors use the native unions and sizes in [structs.js](../structs.js). The first mip,
count and array or depth range are resolved at creation. All ones means all remaining.
Cube arrays count whole cubes starting at the requested face. Buffer ranges are elements.
Typed, typeless, structured and raw views have separate format rules.

After either successful create, `lastId()` gives the new positive number. IDs increase
until 0x7fffffff and skip occupied slots. Slot `(id - 1) % slots` also checks the entire
ID. A release followed by reuse cannot revive an old number. Refusal consumes no number.

| Call | Answer |
| --- | --- |
| `reference(id, 1)`, `reference(id, 2)` | Public count after AddRef or Release |
| `reference(id, 3)`, `reference(id, 4)` | Internal hold count after pin or unpin |
| `reference(view, 5)` | GetResource, returning its ID with a new public reference |
| `children()` | Device references due to children with a nonzero public count |
| `setPriority(id, value)`, `priority(id)` | Store and read the u32 eviction priority |
| `setMinLod(id, value)`, `minLod(id)` | D3D11 resource minimum LOD |
| `revision(id)` | Current version, zero for an unknown ID |
| `held(kind, field)` | Fields 0, 1, 2 give count, bytes and peak bytes |

A view retains the backing without raising the resource's public count. A binding can
keep either object alive at zero. GetResource can revive the resource while the view
lives. Releasing at zero returns zero if the record is still live. The final unpin or
release retires an unreachable view and may retire its resource at the same time.
A pin protects lifetime only. It does not freeze the bytes against later writes.

Held kinds 0 through 8 in order are `mapped-buffer`, `mapped-texture`, `buffer-later`,
`buffer-given`, `texture-undrawn`, `texture-depth`, `texture-converted`, `texture-later`,
`texture-given`. Each backing is counted once, independent of how many views hold it.
Deferred storage and each old allocation still held after DISCARD count separately.
Maps, DCs, readers, deferred storage and pending readbacks keep a released object alive.
Tickets increase from 1 to 0x7fffffff per owner. Resource revisions start at 1 and
advance on nonempty writes and writable Unmap. Counter changes advance the view version.

### Reading a descriptor or layout

`describe(id, what, index, output)` writes only the selected structure. For `what = 0`
it writes the resolved native descriptor, unused union words zero. For 1 it writes
`layoutBytes` for a resource subresource. Its index is `slice * levels + mip`. A volume
has one chain and a shrinking depth. Rows are tight, including each partial edge block.

| Words | Resource layout |
| --- | --- |
| 0-3 | Resource base low and high, total bytes, subresource byte offset from base |
| 4-6 | Width, height, depth in texels |
| 7-10 | Row bytes, block rows, depth pitch, bytes per array slice |
| 11-14 | Mip levels, array slices, bytes per unit, unit edge (1 or 4) |
| 15-18 | Typed DXGI choice, storage code, conversion DXGI code or 0, twin code or 0 |
| 19-23 | Held kind, DXGI usage, priority, public count, pins |
| 24-26 | Resource dimension, IDXGISurface eligibility, force opaque X8 alpha |

For `what = 2` a view writes `rangeBytes`. The twelve words are resource ID, bind bit,
mip, levels, first, count, element bytes, public count, pins, view storage, aspect
(0 whole, 1 depth, 2 stencil), reinterpretation flag. First and count are faces for cube
views, planes for a volume, elements for buffers. Only a resource layout uses `index`.

`family(format)`, `unitBytes(format)`, `qualityLevels(format, samples)` and
`storage(format, bind, options)` are pure queries. Storage codes use the DXGI number
with that GPU spelling, canonicalizing X8 to A8 and XR bias to ordinary RGB10A2.
0 means no texture storage. 256 and 257 name ASTC 4x4 linear and sRGB. For BC4, BC5
and BC6H the reference's additional sRGB spelling has code 512 plus the BC code.
The conversion word names the resolved input for [blocks-rust](../blocks-rust/README.md).
Give that decoder one plane at a time, using base plus offset plus plane times depth
pitch, and the indicated row pitch. ASTC storage keeps the S3TC kind for a future
transcoder. No conversion runs inside a resident copy.

`renderable(code, tierOne, rg11b10)`, `resolvable(code)` and `copyCompatible(a, b)`
take storage codes and answer 0 or 1. Use 0 or 1 for the capability flags. Tier 2 in
this argument means the reference's unspecified `formatsTier1` option. Compatibility
here compares GPU spellings. D3D transfers use their own family and block rules.

`viewFormat(format, requested, swap)` returns a typed DXGI choice or zero. Swap 1
allows the linear and sRGB pairs on swap-chain resources. `vertexBytes` and `indexBytes`
take DXGI numbers. `gpuFilter(code)` answers whether the GPU mip path accepts a storage
code. `texelBytes(code)` gives the GPU's uncompressed texel size or zero.
`checkQuality(format, samples, output)` and `checkFormat(format, tier, rg11b10,
output)` return the device HRESULT and write one u32 result.

### Mapping and shipping bytes

`map(id, index, mode, flags, output, base = 0, capacity = 0, face = 0)` returns the
address inside the pool. Use `mappedBytes(face, dim)` with the actual API number for
the touched prefix. Pointers use the run width, even on a call through the other API.

- Face 0 selects the owner's API. Face 10 is also available on D3D11. D3D10 writes a
  pointer, then row pitch for 2D and 3D and depth pitch for 3D. A null output is allowed.
  D3D11 always writes both pitches, each ByteWidth for a buffer.
- Face 1 is DXGI Map on a single 1D or 2D level. The mode bits are read 1, write 2,
  discard 4. Discard with read is invalid. The output has pitch at byte zero and a
  pointer at one pointer width. Padding stays intact.
- D3D modes are READ 1 (CPU read), WRITE 2 (CPU write, non-dynamic), READ_WRITE 3
  (both), WRITE_DISCARD 4 (dynamic) and WRITE_NO_OVERWRITE 5 (dynamic buffer).
  Flag 0x100000 changes a pending readback or reader wait into WAS_STILL_DRAWING.
  Other flags have no effect. Mapping the same index again replaces its mode.
- For DISCARD, a supplied spare pool range moves the entire backing. Its capacity
  must cover the resource. The move preserves unwritten bytes and other levels.
  Readers of the old allocation keep their addresses. Any open map blocks a move.
  Without a spare, a reader of this level blocks even NO_OVERWRITE. The owner has
  no proof of which bytes the guest will touch.
- `mapped(id, index)` gives the mode or zero. `openDC(id, discard, output)` requires
  a GDI-compatible single-sample surface and gives the DXGI layout with mode 6.
  Discard still waits for outstanding work. `closeDC(id, output, lend)` publishes
  the surface as a write.

Call `writeSpans(id, index, pairs, count, output)` during a writable map. Supply sorted
disjoint nonempty [start, end) byte pairs relative to that level, aligned to its unit.
The output starts with a u32 count then that many 40-byte records
`lo hi bytes rowPitch left top front right bottom back`. Each describes part of a row
or whole rows of one plane. Edge blocks are clipped to texels. Keep the pairs stable
through both passes. The records borrow the map's bytes.

`unmap(id, index, output = null, lend = 0)` closes the map. A read or absent map
publishes nothing. A write with output emits `spanBytes` (40) bytes, ten u32 words
`lo hi bytes rowPitch depthPitch mode revision ticket id index`. A zero ticket gives
no lifetime after return. Use lend 1 with output for a reader that survives until
`done(ticket)`. `hold(id, index, output)` creates the same reader with mode zero.
Pass immutable records and tickets to the consumer. Retire tickets on the engine
thread only after the consumer is finished. Drain all work before disposal.

`mapDeferred(context, id, mode, output, base, capacity)` uses a nonzero D3D11 context
and a buffer. DISCARD takes a fresh spare, initially zero. NO_OVERWRITE reuses the
context's last spare for this buffer or returns 0x887c0004. `unmapDeferred(context,
id, output, release = 0)` snapshots the entire buffer for the command list. Release 1
also drops the spare and permits null output. `writeMapped(id, source)` replays a snapshot.

### Sharing

`attachShare(id, key)` associates a nonzero registry number, unique among live objects
of this owner. `shareKey(id, nt, output)` checks the handle kind and writes a pointer-sized
zero-extended key, zero for an unshared legacy request. The creating owner serializes
`syncKey(id, device, op, lo, hi, milliseconds = 0)` for all devices. Device numbers
exclude zero and all ones. Operations 1, 2 and 3 acquire, release with the next key
and abandon. The initial key is zero. Both words compare exactly, including values
outside JS's safe integer range. Repeat waits with the remaining timeout. Abandonment
returns 0x80 and timeout 0x102.

### Resident transfers

- `update(id, index, box, source, pitch, slicePitch)` takes a default-usage resource.
  A box is six u32 words in left, top, front, right, bottom, back order. Three zero
  arguments mean the whole level. Empty boxes succeed without writing. A box outside
  the level is refused. Zero pitch repeats the same source row or plane. Overlapping
  source rows are valid. No padding after the last row is needed.
  `updateBytes(id, index, box, pitch, slicePitch)` gives the needed length.
- `copyResource(dst, src)` checks kind and extents in units, including levels and slices,
  then copies the common byte prefix. `copyRegion(dst, to, x, y, z, src, from, box)`
  takes subresource indices and an optional source box. It clips both sides in their
  own units. Compressed origins round down and ends round up. Different subresources
  of one texture may copy between themselves. The version and feature level govern
  depth copies, BC to plain copies and shared exponent copies.
- `generateMips(srv)` filters the view's resident RGBA8 or BGRA8 chain by the CPU box
  filter, including X8 and volume planes. Unsupported filtering throws unless setup
  supplies `onUnsupported(view)`, in which case the method reports and returns -1.

### Readback and GPU replies

The engine supplies stable request arguments, pins source objects and orders replies.
Use original program bytes except for the storage image supplied to `copyFromGpu`.
Rust never calls a backend. Keep the same IDs, versions, box and tickets across retries.

- `beginReadback(id, index)` reserves one destination and blocks the whole resource.
  Get the ticket from `pending(id)`. `cancelReadback(id, ticket)` releases it.
  `readback(id, index, box, source, pitch, slicePitch, ticket)` delivers a nonempty
  region with the same pitch rules as update. Only successful delivery consumes the
  ticket. `readRows(id, index, box, output, pitch, slicePitch)` exports resident bytes
  for any usage. Rows and planes must fit without overlapping. Padding stays intact.
- `uploadRows` takes the same arguments as `readRows` with pitches in storage bytes.
  It expands A8, RGB32 and normalized 16-bit stand-ins, sets X8 alpha to one in the
  output and copies native BC as blocks. It returns -1 for multisampling, absent
  storage, depth with a substituted texel size and BC requiring decoding or transcoding.
  Use the conversion word and the separate Rust decoder for decoded BC.
- `copyFromGpu(dst, to, x, y, z, src, from, box, ticket, srcRevision, result, pitch,
  slicePitch)` takes the destination reservation. Supply the entire single-sample
  source level in GPU storage format on 16. Zero strides mean tight rows and pitch
  times block rows. The last row needs no trailing padding. The copy applies the
  resident clipping rules. A8 takes the fourth channel, RGB32 drops the fourth word,
  and float stand-ins convert back to normalized 16-bit codes. Native BC uses block
  rows. Decoded BC, ASTC and depth with a substituted texel size return -1. Depth
  needs a packed reply. For an in-place refresh use identical IDs and indices,
  zero offsets and no box. The external image must still be disjoint.
- `resolve(dst, to, src, from, format, dstRevision, srcRevision, result, pitch)`
  checks multisampled source, single-sample default destination, extents, typed
  compatibility and actual GPU storage. On 10 supply the resolved level with row
  padding or zero pitch for tight rows. No samples are inferred from resident bytes.
- `gpuMips(srv, resourceRevision, result)` requests all lower levels of the view on
  11. Pack tight levels in increasing order for each selected slice. A volume has
  one shrinking chain. A one-level view needs no delivery.

### Clears and counters

`clearValue(format, float, texel, values, output)` consumes four u32 or four f32
values. Texel 0 emits a packed element and 1 emits four shader words.
`clearUav(view, float, values)` writes only the resolved elements, array slices or
volume planes. Raw and structured Uint clears repeat the first u32. Unsupported
patterns and Float on integer formats return 12 without writing.

`counter(view)` returns 0 initially, 1 for a CPU count and 2 for a newer GPU count.
`counter(view, 1, value)` sets an initial count unless it is all ones.
`counter(view, 2)` marks a dispatch. `hiddenCount(view)` gives the last CPU value.
`copyCount(dst, offset, view, viewRevision, result)` copies an append or counter
value in little-endian order. A STAGING destination takes the first
`min(4, ByteWidth - offset)` bytes at any offset inside the buffer. A six-byte
buffer at offset 4 thus takes 44 33 from 0x11223344. Other writable buffers require
a four-byte aligned offset with room for all four bytes. An offset at or beyond
the end gives E_INVALIDARG and leaves the destination unchanged.

On 13 supply at least the number of bytes the destination takes. A short reply
returns 6. A later dispatch or counter change invalidates the old view revision
and its reply returns -4. The caller must keep destination writes ordered while
awaiting the reply. A successful copy advances only the destination revision.

### Answers and replay

Status calls return 0 on success. HRESULTs use signed i32 bits. Compare with
`E_INVALIDARG | 0` or `E_OUTOFMEMORY | 0`. The owner uses E_INVALIDARG for invalid
objects or descriptors and for rejected transfers that the device reports and ignores.
D3D void methods remain void at the reference device. The owner exposes the rejection
to its future caller. Out of slots, IDs, count space or a representable resource size
returns E_OUTOFMEMORY. Counts are limited to 0x7fffffff. Invalid spans, overlapping
storage and pitch overflow give -2. Bad or closed tables give -3. Size queries return
unsigned bytes or zero. `lastId()` and `held` give zero without a live owner.

Retries leave all bytes unchanged. A stale ticket or revision returns -4. Unsupported
GPU operations return -1. There are intentional writes on some HRESULTs. D3D11 Map
with a valid resource and output clears just pData on invalid index or mode, busy
DO_NOT_WAIT or map capacity failure. Deferred mode errors also clear pData.
CheckFormatSupport writes zero on E_FAIL. CheckMultisampleQualityLevels writes zero
on E_FAIL for sample counts outside 1 through 32. D3D10 Map leaves failed output alone.

| Status | Needed |
| --- | --- |
| 1 | Pool capacity from `required` |
| 2 | Native descriptor from `descBytes` |
| 3 | 24 bytes for a box |
| 4 | Longer output for the selected operation |
| 5 | Initial table of 20 times count bytes or watched pairs of 8 times count bytes |
| 6 + i | Only during create, initial source i from `required` |
| 6 | Longer input for other operations |
| 7, 8, 9 | Finish the readback, retire readers or close the conflicting map |
| 10, 11 | Supply resolved pixels or filtered levels |
| 12 | Terminal no-op clear |
| 13, 14 | Supply a GPU count or attach a share key |
| 15, 16 | Wait for the mutex or supply a source image |

## Gate

[resources.itest.js](resources.itest.js) needs locally generated resource and block
bytes and the workspace preload. Only [lib.rs](lib.rs) is hashed. The builder checks
both widths for imports and data. The gate uses real Cellar memory32 and memory64.
The latter reserves 4 GiB of address space with two pages reached around the carry.
It compares the JS devices at D3D10 level 10.0 and D3D11 levels 10.1 and 11.0,
including native view unions, reference transitions, all format numbers through 101
and 56 seeded resident programs per configuration. It observes the actual JS renderer's
held bytes. It snapshots the table, pool and external spans across repeated refusals.
A 2x2x2 R8 volume checks tight initial data and repeated update rows at zero pitch.
A 12-face cube array checks the default view and all remaining cubes from faces 1 and 7.

[traffic.itest.js](traffic.itest.js) is a separate gate using the same preload and
locally regenerated resource bytes. Per width and API it runs 40 seeded map programs
against the JS device. It compares format queries, clear patterns, shared keys and
renderer bytes, exercises delayed readiness and checks repeated refusals against
snapshots of the table, pool, outputs and guards. Memory64 places the pool 29 bytes
below 4 GiB. Buffer clears and CopyStructureCount run through the JS renderer,
the WebGPU backend and the checked fake device. The gate maps the JS staging
bytes and compares them with the Rust output, including one to four bytes of
a count. GPU count retries, resolves and mip replies use fixtures. A separate
D3D11 owner with float stand-ins checks padded uploads and readbacks against
[blocks.js](../blocks.js). No physical graphics adapter is needed.

## НЕ НАПИСАНО

- Runtime activation, COM identity and private data, device and context linkage, command
  records, journal reporting, custom sample caps and swap-chain or implicit resources.
- Kernel handles, opening resources across devices, wait queues, notifications and
  HDC creation. The owner implements only their numerical resource state.
- Guest page watches and page commitment, JS storage allocation failures, detecting
  external draws, GPU scheduling, uploads, sample storage, fetching GPU replies,
  depth packing, BC and ASTC encoding, actual GPU views and binding effects. Start a readback
  explicitly before mapping GPU-dirty bytes. Whole-resource operations can wait for
  unrelated levels. Renaming needs a spare for the entire allocation.
- The resident buffer clear applies the pattern the backend would write. The reference
  without a backend can skip this write. A volume uses one chain throughout instead
  of treating depth as an array count in the reference mip loop.
- Pool placement policy, eviction, lazy residency and held-byte report text. This owner
  needs a fully resident CPU copy and contiguous spans whose lengths fit in u32.
