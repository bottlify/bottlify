# D3D10 and D3D11 resident resources

Off by default. [resources.js](resources.js) loads [lib.rs](lib.rs) through
[system/rust-module.js](../../../../system/rust-module.js). Nothing in the runtime selects it.
The reference is [resources.js](../resources.js), [validity.js](../validity.js),
[device.js](../device.js), [gpuformats.js](../gpuformats.js), [held-bytes.js](../held-bytes.js)
and the CPU operations in [render.js](../render.js).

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
integrity checks. Only Rust writes this table. It must stay private to the engine thread.
A check detects damage and does not authenticate memory supplied by another party.

Call `owner.dispose()` at teardown, then `run.give(pool)`. Disposal gives the table back
once and zeroes the word supplied by saved entries. Object numbers and addresses expire
with their owner. No graphics worker may read these live records.

- `api` is 10 or 11. `level` is 0xa000, 0xa100 or 0xb000. Use 0xa000 for 10.
- `options` defaults to 0. Bits 1 and 2 enable BC and ASTC sampling. BC wins. Bit 4
  substitutes D24S8 for D32S8. Bit 8 uses floats for normalized 16-bit formats. Bit 16
  permits compressed volumes. Without it volumes use texels. Shared textures with ASTC
  selected use texels. These options describe storage, without issuing GPU commands.
- All wasm arguments and results are i32. Pass integer words to the JS methods. A span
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
| `setPriority(id, value)` | Store the resource eviction priority |
| `held(kind, field)` | Fields 0, 1, 2 give count, bytes and peak bytes |

A view retains the backing without raising the resource's public count. A binding can
keep either object alive at zero. GetResource can revive the resource while the view
lives. Releasing at zero returns zero if the record is still live. The final unpin or
release retires an unreachable view and may retire its resource at the same time.
A pin protects lifetime only. It does not freeze the bytes against later writes.

Held kinds 0 through 8 in order are `mapped-buffer`, `mapped-texture`, `buffer-later`,
`buffer-given`, `texture-undrawn`, `texture-depth`, `texture-converted`, `texture-later`,
`texture-given`. Each backing is counted once, independent of how many views hold it.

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

### Answers and replay

Status calls return 0 on success. HRESULTs use signed i32 bits. Compare with
`E_INVALIDARG | 0` or `E_OUTOFMEMORY | 0`. The owner uses E_INVALIDARG for invalid
objects or descriptors and for rejected transfers that the device reports and ignores.
D3D void methods remain void at the reference device. The owner exposes the rejection
to its future caller. Out of slots, IDs, count space or a representable resource size
returns E_OUTOFMEMORY. Counts are limited to 0x7fffffff. Invalid spans, overlapping
storage and pitch overflow give -2. Bad or closed tables give -3. Size queries return
unsigned bytes or zero. `lastId()` and `held` give zero without a live owner.

Every nonzero status leaves all memory unchanged. Positive statuses ask for a longer
resident span. Extend the indicated span and repeat the same call.

| Status | Needed |
| --- | --- |
| 1 | Pool capacity from `required` |
| 2 | Native descriptor from `descBytes` |
| 3 | 24 bytes for a box |
| 4 | Output bytes from `descBytes`, `layoutBytes` or `rangeBytes` |
| 5 | Initial table of 20 times count bytes |
| 6 + i | Initial source i from `required`, or 6 for the source of `update` from `updateBytes` |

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

## НЕ НАПИСАНО

- Runtime activation, COM identity and private data, device and context linkage, command
  records, journal reporting, custom sample caps and swap-chain or implicit resources.
- Shared handles, cross-device ownership, keyed mutexes and DCs. Descriptor rules alone
  do not implement those operations.
- Map and Unmap, deferred writes, guest storage, renaming, readback, waits, uploads,
  GPU hazards, GPU copies, resolves, GPU mip generation, ASTC encoding and GPU views.
- UAV clears, counters and binding effects. Only the descriptor and range are resolved.
- Pool placement policy, eviction, lazy residency and held-byte report text. This owner
  needs a fully resident CPU copy and contiguous spans whose lengths fit in u32.
