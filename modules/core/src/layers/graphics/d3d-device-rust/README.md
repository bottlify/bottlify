# Direct3D device state on the engine thread

A program's Direct3D 9 device keeps what it is set to here, one placement a device
(`../d3d9/values-in-crate.js`: `reset_values`, `whole_view` and `cancel_block` are its own), and DirectDraw
its objects; the rest is off. Use one
`createD3DDevices(run, { devices, blocks, pointerSize, guestRange, divergence, receipts })`
from `device.js` per process on the engine thread.
Both capacities must be positive. They reserve space up front for all live devices and their
shared block pool. `dispose()` returns the placement once and sets the public head to zero.
All numbers and views expire with it. Saved methods reject calls even if a new engine gets
the same place and numbers. This guard applies to the bound methods. Raw imports require
the current head and must be disconnected before disposal.

The cold entry links the appropriate width through `system/rust-module.js`. Rust's `bytes` sizes
the placement, `open` initializes its versioned header, and subsequent calls check that header.
The raw wasm entries take the placement's first **word** as their first argument. The JS entry
supplies that word. All state, recording masks, object numbers and counts live in that placement.
The engine thread owns this placement. Wave 10 adds retained submissions across versions.

## Guest pointers and Cellar storage

Pass the process's `pointerSize` (4 or 8) at creation. It is fixed for this placement.
An x86 guest on memory64 needs 4. Omitting it keeps the original matched-width
`open(head, bytes, devices, blocks)` default, 4 on wasm32 and 8 on wasm64.
The explicit raw initializer is
`open_guest(head, bytes, devices, blocks, pointerSize, hostLo, hostHi, guestLo,
guestHi, sizeLo, sizeHi)`. Use a fresh placement for either initializer. Layout
0x4433440b appends 25,227 words for receipt cursors, hold masks and protected
generations after the Wave 9 share counters, 0x4433440c a word in every row for where its count is, 0x4433440d the words of the
tables that grow, and 0x4433440e the blocks as long as what they hold. Payload storage is separate.
Obtain the size from `bytes` again. Reopen fresh placements with matching module bytes.

All grants, stream tables, resource storage, `resourceInfo` bases and command
addresses retain Cellar coordinates, including high words. Published Lock pointers and
the input pointers in D3DTRANSFORMDATA use the guest mapping. Without a mapping, backing addresses must already
be guest addresses. A high backing can be registered and processed internally but
cannot be published in a four-byte field by discarding its high word.

For a contiguous mapping also pass `guestRange: { backing, address, bytes }` with
explicit `pointerSize`. The process owner guarantees that bytes at `backing + i`
in Cellar are visible at `address + i` in the guest. The raw entry takes each
of those numbers split low then high, or six zeros for identity. The JS options
take positive safe integers. Both ranges must fit, including the final byte.
The backing must be outside the arena. Only this window is publishable when set.
Rust checks the complete VB or execute buffer for 7, requested buffer subrange
including any rename for 8/9, or complete image level for a rectangle or box.
An inaccessible range fails with DDERR_INVALIDPARAMS or D3DERR_INVALIDCALL before
lock, rename or output changes. No page mapping or byte copy takes place here.

| Guest data | x86 | x64 |
| --- | --- | --- |
| D3D7 VB and D3D8/9 buffer pointer | 4 | 8 |
| Execute lock descriptor including pointer at 16 | 20 | 24 |
| Locked rectangle, pBits offset | 8, 4 | 16, 8 |
| Locked box, pBits offset | 12, 8 | 16, 8 |
| D3D9 creation parameters, flags offset | 16, 12 | 24, 16 |
| D3D9 presentation parameters, HWND and Windowed offsets | 56, 28, 32 | 64, 32, 40 |

These are byte counts. D3D8 uses fixed 16-byte creation and 52-byte presentation
records. Its packed image flag (view bit 1) forces four-byte pBits even on x64.
The D3D9 HWND is still a DWORD handle sign-extended on x64. Padding is preserved.
Object IDs, handles, flags and optional VB size outputs remain DWORDs.

## Calls

Pass i32 words except for the f32 point size and f64 raster time. Results are unsigned
HRESULTs at the JS entry,
reference counts for AddRef and Release, and 0 or 1 for `recording(id)`. The raw wasm result is
the same bits in an i32. JS takes unsigned object numbers, slots and address halves, and
accepts either signed or unsigned words for scalar state. Unused arguments default to zero.

- `create(9, autoDepth, maxPointSize, lo, hi, width, height, planes, ready, flags, ex,
  extended, vs, ps)` writes a device number. Defaults are 640 by 480, six planes, zero
  D3DCREATE flags, plain 9, hardware register limits and shader versions 0x0300. Zero
  extents and plane counts above 32 are refused. Pass 0 or 1 for each of `ex` and
  `extended`. The latter enables the larger vertex float bank for software or mixed
  processing. Versions have the major in the high byte and minor in the low byte.
- `device(id, slot, a, b, c, lo, hi, ready, outReady)` takes an IDirect3DDevice9 slot.
- `block(id, number, slot, lo, hi, ready)` takes the owner and an IDirect3DStateBlock9 slot.

The corresponding wasm entries are `create_configured`, `device_args` and `block_span`.
The original wasm `create`, `create_sized`, `device`, `device_span` and `block` still work
with their original signatures and the defaults for omitted arguments. Method numbers
include IUnknown. Scalars start at `a`. The memory column describes `lo, hi`.

| Device slot | Method | Scalars in order | Memory argument |
| --- | --- | --- | --- |
| 3 | TestCooperativeLevel | | |
| 4 | GetAvailableTextureMem | | rounded byte count returned directly |
| 16 | Reset | measured width, height, mode refused (0 or 1) | D3DPRESENT_PARAMETERS |
| 44, 45, 46 | Set, Get, MultiplyTransform | type | D3DMATRIX (64 bytes) |
| 47, 48 | Set, GetViewport | | D3DVIEWPORT9 (24 bytes) |
| 49, 50 | Set, GetMaterial | | D3DMATERIAL9 (68 bytes) |
| 51, 52 | Set, GetLight | index | D3DLIGHT9 (104 bytes) |
| 53, 54 | LightEnable, GetLightEnable | index, BOOL on enable | DWORD 0 or 128 |
| 55, 56 | Set, GetClipPlane | index | four floats |
| 57, 58 | Set, GetRenderState | state, value on Set | DWORD on Get |
| 59 | CreateStateBlock | ALL 1, PIXELSTATE 2, VERTEXSTATE 3 | block number |
| 60, 61 | Begin, EndStateBlock | | block number on End |
| 62, 63 | Set, GetClipStatus | | two DWORDs |
| 64, 65 | Get, SetTexture | sampler, number on Set | number on Get |
| 66, 67 | Get, SetTextureStageState | stage, type, value on Set | DWORD on Get |
| 68, 69 | Get, SetSamplerState | sampler, type, value on Set | DWORD on Get |
| 75, 76 | Set, GetScissorRect | | RECT (16 bytes) |
| 77, 78 | Set, GetSoftwareVertexProcessing | BOOL on Set | Get returns 0 or 1 directly |
| 79, 80 | Set, GetNPatchMode | f32 bits on Set | f32 bits on Get |
| 86 | CreateVertexDeclaration | word count, output low, output high | elements with end |
| 87, 88 | Set, GetVertexDeclaration | number on Set | number on Get |
| 89, 90 | Set, GetFVF | format on Set | DWORD on Get |
| 91, 106 | CreateVertexShader, CreatePixelShader | as slot 86 | shader DWORDs with END |
| 92, 93 | Set, GetVertexShader | number on Set | number on Get |
| 94..99 | Set, GetVertexShaderConstant F, I, B | first register, count | register array |
| 100 | SetStreamSource | index, number, offset, stride in `lo` | none |
| 101 | GetStreamSource | index | number, offset, stride in three DWORDs |
| 102, 103 | Set, GetStreamSourceFreq | index, frequency on Set | DWORD on Get |
| 104, 105 | Set, GetIndices | number on Set | number on Get |
| 107, 108 | Set, GetPixelShader | number on Set | number on Get |
| 109..114 | Set, GetPixelShaderConstant F, I, B | first register, count | register array |

Both interfaces take slots 1 and 2 for AddRef and Release. Block slots 3, 4 and 5 are
GetDevice (writes the retained device number), Capture and Apply. A block holds one device
reference until its own last Release. A call that would destroy a device while a block
still owns it returns D3DERR_INVALIDCALL without dropping any bindings. The last block
can release the device, including during recording. A repeated Release returns zero
until the slot is reused.
Stale numbers after reuse, foreign owners and wrong-kind numbers return D3DERR_INVALIDCALL.
Counts wrap as ULONG. A wrap to zero on AddRef leaves the object alive. Rust distinguishes
counts that share bits with diagnostic codes through `count_result`.

Numbers belong to one arena. Device and block numbers keep the low bits of `number - 1`
as a row index, devices first. The generation step is the next power of two covering the
combined capacity. With one of each the step is two. Layout 0x4433440b reserves bit 31
for bindable objects and includes two cursor dimension words per device. A row retires
before its generation would leave its range.

`lo, hi` name the low and high halves of a **byte** address in the run's linear memory.
The caller supplies stable contiguous memory outside the placement, writable for outputs.
Object numbers occupy four bytes even on memory64 and go to the COM owner for wrapping.
GetRenderState, GetTextureStageState, GetSamplerState and GetLightEnable accept null and
skip the store. A missing light still fails. Other pointer arguments are mandatory unless
marked optional. A range past memory, overlapping this arena or overlapping another argument
is refused before any write. Unknown stage types on a valid stage leave the result untouched.

Omitting `ready` promises the complete argument is resident. Otherwise pass the available
prefix length in bytes. For a valid range with too few bytes Rust returns
`engine.needBytes + requiredLength` (wasm `need_bytes()` gives the base). This is a request
to the caller, separate from the HRESULT. Supply the entire range at the same address for
that object and repeat with the new length. No output, reference, recording or other state
changes on shortage. Only pointer methods can ask for bytes. Reference counts can take any
value, including these codes.

## Bindable object numbers

The arena owns IDs and both counts. It has 4096 object rows at first, shared by devices
([more](#the-tables-grow) as they fill). Bits 0..15
select the row. Bits 16..30 are its generation. Zero unbinds. An ID has one device and one
kind for its lifetime. A program reference crossing from zero to one takes a device reference.
The reverse crossing returns it. Each live binding, recorded binding and saved block slot
keeps a separate hold, invisible to AddRef. End transfers holds to the block. Replacement,
Capture, Apply, cancelled recording and final Release drop what they displace. An explicit
object expires when both counts reach zero. A getter takes one public reference, even if
the only thing keeping the object alive was a binding.

- `resource(id, kind, pool, lo, hi, ready)` issues an identity alone, as in the earlier gates.
  Use the D3DRTYPE values 3..5 for 2D, volume and cube
  textures, 6 for vertex buffers and 7 for index buffers. Pools are D3DPOOL 0..3. Managed
  is refused on Ex, scratch on buffers. It has no body and refuses payload methods.
  Use `makeResource` for creation with backing storage. Both paths use the same IDs.
- `counts(id, number, lo, hi, ready)` writes the public count and hold count, in that order.
  An expired number returns INVALIDCALL without writing. Do not infer death from Release
  returning zero. The same number can still come back through a binding.
- `object(id, number, slot, lo, hi, ready, dataLo, dataHi, dataReady)` implements AddRef,
  Release and GetDevice in slots 1..3 and resource GetType in slot 10. For declarations
  and shaders slot 4 writes a required DWORD count at `lo, hi` and accepts an optional
  independent data range. GetDeclaration counts elements including the sentinel and
  ignores the incoming count. GetFunction counts bytes. With data supplied, an incoming
  size too small gets INVALIDCALL and the required size. A short resident prefix with
  adequate declared size requests bytes and leaves even the size unchanged.
- `getStream(id, index, lo, hi, offLo, offHi, strideLo, strideHi, ready)` (wasm
  `get_stream`) accepts separate number, offset and stride outputs. The two scalar
  pointers are optional. Count ready bytes over the supplied outputs in order.

Slots 86, 91 and 106 take the input length in DWORDs including the terminator. The first
prefix is for that range. The second, `outReady`, defaults to four bytes for the ID at
`b, c`. GetFunction and GetDeclaration check the count prefix before the data prefix.
On a shortage supply the first incomplete argument and retry. Both addresses and the full
lengths must be valid even on the first attempt.

Rust keeps immutable copies through END or D3DDECL_END. The object table starts after
the last reserved block row. The page map follows the table, then 4096 contiguous
128-byte pages shared across devices. Rust derives each base by walking forward from
the validated header. A payload needs consecutive free pages. Missing
rows or pages give E_OUTOFMEMORY without consuming an ID. The input limits are 65536
shader words or 64 elements plus a sentinel. The shader walk handles comments, model 1
operand counts, relative addressing, predicates, literals, version and register limits.
Malformed code clears the number as the shader seam does. Bad declarations preserve it.
A misaligned element offset or type >= 17 gives E_FAIL. SetFVF caches a declaration per
nonzero format for the device lifetime, including across Reset. These implicit objects
start at zero references and need no binding holds. A lone explicit XYZ or XYZRHW also
reports its position format. SetFVF(0) leaves the current declaration alone.

### One count, in the program's word

`count_at(head, id, number, lo, hi)`, `countAt` at the entry, keeps the count of an object, or of the device
for number 0, in a word of the program's from then on: the one its AddRef and Release move in the guest
(`bridge/internal/vtable.js`). The word is given what the count is, and every step of the crate's own is a
compare and exchange there. Holds stay in the row. An address of zero takes the count back into the row. The
word has to be whole, outside the placement, and in memory until then. `count.itest.js` has another thread
take and give back references meanwhile.

### A run of the ring

`play(head, id, pointers, run, words, told)`, `play` at the entry, makes the calls of a Direct3D 7, 8 or 9
device's command ring (`commands.js` of each) at once: states, transforms, lights, constants, bindings, scenes, and a
state block captured or applied. A record names an object by its pointer, whose number is beside it in a
table: 8,192 pointers as `remote/walk-rust/lib.rs` looks them up, then as many numbers. A draw is passed
over, and one by pointer unbinds stream zero and the indices. It answers the place of the first record that
is the host's, with all before it done: a method it has not (targets, StretchRect, dirty rectangles, a
buffer's other storage), a pointer with no number, or no whole record. `told` is four words: draws passed
over, calls refused, and the slot and result of the last of those.

What a record holds is one table for the three versions (`record` in `lib.rs`); a device of an interface
before Direct3D 7's is the host's whole.

`play.itest.js` and `play-old.itest.js` hold it to the JavaScript devices' own `runCommands`. 76 runs of the ring's bench, 420
records each of which 61 are draws, take 11.9 us a run, 28 ns a record (node 24.24.0, 32 bits, the median
of nine processes' medians of 40; 10.9 to 12.0 among them).

### The tables grow

Objects' rows, the pages of shaders and descriptions, and the storages' ranges begin with room for 4,096,
512 KB and 4,096, inside the arena. `larger(head)` says how many bytes tables of twice that want, of rows
where under a quarter is free, of pages where that is so or no run is left for the longest shader; 0 where
neither is short, they are as large as they go (65,536 rows, 2^20 pages), or a queue of receipts is open.
`grow(head, at, bytes)` lays them out there and answers the place to give back. No number, page or range
changes, and the arena stays where it is. `device.js` asks for it where a creation answered E_OUTOFMEMORY,
and makes the call again. A number has 16 bits for its row and 15 for how often the row was had before.

`growth.itest.js`: 20,000 objects with 2,000 shaders, both widths. A creation and a release with 4,000
objects alive took 4.7 us while the free row was looked for from the first, and take 0.2. The number of
devices and of blocks is the placement's, and DirectDraw's own table (`dd_open`) does not grow.

A state block is a row of seven words, and its record lies packed in the same pages, as long as what it
holds: the groups of its mask that name anything, the values named, and the rows of its matrices and
lights. It is laid out whole at the arena's end (`working_bytes`) while it is made, captured or applied,
which is nothing between two calls. 1,500 blocks, one in 50 of everything, take 1.6 MB, where each took
107 KB whatever it held. Apply of 12 states: 0.74 us for 0.65; of everything 6.4 for 5.0 (node 24.24.0,
medians of 400, three runs by turns).

## Resources and storage

`makeResource(id, slot, width, height, depth, levels, usage, format, pool, options,
baseLo, baseHi, capacity, lo, hi, ready, resident)` creates a body and writes one DWORD
number. The new JS methods supply the leading head to their snake_case wasm entries.
D3D9 method numbers include IUnknown. These are numeric engine
entries. The existing public JS and COM interfaces are unchanged.

| Device slot | Resource | Arguments |
| --- | --- | --- |
| 23 | Texture | depth 1, option 1 for tight user memory |
| 24 | Volume texture | all three extents, options 0 |
| 25 | Cube texture | equal width and height, depth 1, options 0 |
| 26, 27 | Vertex, index buffer | width in bytes, height, depth and levels 1, FVF or index format |
| 28 | Render target | depth and levels 1, default pool, option 2 for lockable |
| 29 | Depth stencil | depth and levels 1, default pool, options 0 |
| 36 | Offscreen plain surface | depth and levels 1, option 1 for tight user memory |
| 129 | CreateRenderTargetEx | as 28, Ex usage bits only |
| 130 | CreateOffscreenPlainSurfaceEx | as 36, Ex usage bits only |
| 131 | CreateDepthStencilSurfaceEx | as 29, Ex usage bits only |

Pass zero for unused options. Slots 28 and 29 add their usage bits. Pools 0..3 mean
default, managed, system and scratch. Creation follows the reference default caps
(volume sides through 256, depth textures in 2D, INTZ and NULL, no plain or cube depth).
An Ex device refuses managed resources. Levels zero requests the complete chain.
Automatic generation exposes one level. A buffer can set option 4 for D3D8 vertex
format 100 and D3D8 failed Lock output semantics. Bits 4..5 count dynamic spares, 0..2.

The caller supplies stable storage in the run at the split byte address `baseLo, baseHi`.
Pass both halves and capacity zero to query the size. With a valid number output this
returns `needBytes + size`. Supply at least that many writable bytes and repeat. Rust
claims exactly that prefix. Allocation by the caller is outside the transaction.
Creation clears the prefix except for tight user memory, which requires system memory
and one explicit level. A nonzero address must admit the complete range even on retry.
An undersized capacity or resident prefix consumes no number or pages and clears nothing.
Tight memory stays exclusive for the same lifetime as runtime storage. A one-byte
overlap with the number output or another live allocation fails even on a short
prefix. Exact adjacency is allowed. Unused capacity after the claimed prefix stays free.

The arena page pool holds descriptors, per-face dirt and per-level locks alongside
declarations and shaders. A sorted interval table after it excludes all live payloads
from argument spans and new placements, across devices of this engine. The last public
reference and last hold together retire the range and its metadata. The caller owns the
placement and must keep it through retirement and any outstanding renderer reads.
Use `counts` to distinguish a held number at zero from a retired one. Slot 4 accounts
for default-pool logical bytes at the default 256 MiB budget, rounded down to whole MiB.
Cube padding and buffer spares cost no extra reported bytes. Ex reports the full budget.

### Resource calls

`payload(id, number, slot, a, b, c, lo, hi, ready, areaLo, areaHi, available, resident,
view, rename)` takes an output at `lo, hi` and an optional RECT or D3DBOX at
`areaLo, areaHi`. Scalars default to zero. For images use face, level and flags in
`a, b, c` except for setters taking one value in `a`. Face is zero outside a cube.
For buffers use byte offset, size and flags. Pass `view = 1` for the interface of a
texture level. A level's stable identity is the triple (number, face, level).
Use `object` slots 1..3 on its number for AddRef, Release and GetDevice.

| Interface | Slots | Result |
| --- | --- | --- |
| Resource | 7, 8, 9, 10 | SetPriority returns old, GetPriority, PreLoad, GetType |
| Base texture | 11..13 | SetLOD returns old, GetLOD, level count |
| Base texture | 14..16 | Set/GetAutoGenFilterType, GenerateMipSubLevels |
| All textures | 17, 18 | D3D9 level descriptor, retained number for the requested level |
| All textures | 19, 20 | LockRect or LockBox, UnlockRect or UnlockBox |
| All textures | 21 | AddDirtyRect or AddDirtyBox at level zero |
| Surface | 11, 12, 13, 14 | retained container, GetDesc, LockRect, UnlockRect |
| Volume level | 7, 8, 9, 10 | retained container, GetDesc, LockBox, UnlockBox |
| Vertex or index buffer | 11, 12, 13 | Lock, Unlock, GetDesc |

Only managed textures and buffers keep priority, only managed textures keep LOD.
Surface priority is zero. Filter starts at linear and rejects NONE.
GenerateMipSubLevels is a no-op without a hidden chain. The reference creates one
for AUTOGENMIPMAP with a side above one and a format that is neither compressed,
depth nor signed. That case needs the renderer. So does PreLoad on textures outside
system memory. Both preserve the E_NOTIMPL contract on the original `payload`
entry. Use `upload89` for the engine records. PreLoad otherwise does nothing.
Slots 1 and 2 on `payload` also raise that error. Only `device`, `block` and
`object` can return a reference count with the same bits.

Descriptors use D3D9 field order, 32 bytes for surfaces, 28 for volumes, 24 and 20
for vertex and index buffers. A null descriptor output skips the write.

Locks require a writable output. Pointers are four or eight bytes. The pointer follows
Pitch at offset 4 or 8 in a locked rectangle, and RowPitch and SlicePitch at offset 8
in a locked box. Leave x64 padding intact. A refused D3D9 box or buffer lock with
valid arguments clears just the pointer. A refused rectangle or D3D8 buffer lock
preserves the output. Invalid memory, invalid identity and shortage write nothing.
Image locks are exclusive per face and level. A second unlock succeeds on lockable
2D levels and through a valid cube texture slot, but fails through the cube face
surface, a standalone surface or a volume. A forgiven unlock repeats the JS
whole-level upload notice with the last lock flags. If that upload is already
pending, the revision and all other bytes stay unchanged. Once consumed, a
new notice can mark the level dirty again. A render target must be lockable, a depth
stencil never is. A default-pool texture requires DYNAMIC except for ATI1 and ATI2.
For the D3D9 slots, the D3D8 cube option `strictFaces` is absent from D3D9. Its malformed rectangle
checks in every pool and its cleared failure output do not apply here.

Rows start at multiples of four except in tight storage. DXT1 and ATI1 use eight
bytes per 4 by 4 block, DXT2..5 and ATI2 use sixteen. DXT levels occupy whole blocks.
Cube face chains have 16-byte aligned strides. Ordinary ATI texture locks and mip
spacing use one byte per pixel while block moves use block pitch. For tight ATI
textures each pixel row has block pitch as in the JS lock. Rust reserves that pitch
times height, including the last row's padding. A 4 by 4 tight ATI2 texture needs
64 bytes and its last pixel is at offset 51. A volume uses block rows even for ATI.
Compressed volume boxes and default-pool DXT rectangles require aligned starts and aligned
ends or the mip edge. Volumes always validate bounds. As in JS, a non-default RECT
can be malformed and then dirties the whole image. Rust additionally refuses a first
byte outside that level. All other lock flags pass through. READONLY or NO_DIRTY_UPDATE
suppresses image dirt. A null area dirties the entire top level. A partial write scales
up by the level and unions into that face's bounding box.

Buffer size zero extends to the end. Nested locks count separately. The first writer
replaces a read span. A later write extending it takes their union with NOOVERWRITE.
DISCARD keeps the current storage unless the caller supplies `rename` on an outer
writable dynamic DISCARD. Values 1..3 select the original or a reserved spare.
The caller must know that storage is free for writing. The selection, pointer and
nesting count change together after validation.

`resourceInfo(id, number, face, level, what, lo, hi, ready)` writes DWORDs.

- 0 writes the level base low and high, storage pitch, slice bytes, level bytes and
  total reserved bytes. A buffer reports its active base and length for each stride.
- 1 takes and clears one face's dirty region at level zero. Order is left, top, right,
  bottom, front, back. Empty gives six zeros. A flat region has depth interval [0, 1).
- 2 on an image writes lock state (0 free, 1 whole, 2 partial), flags and six edges.
  On a buffer it writes nesting, start, end, flags and the two edges a final Unlock
  would send. Those last two are zero without a pending final write.

### Transfers

- `updateSurface(id, src, sf, sl, dst, df, dl, rectLo, rectHi, pointLo, pointHi,
  ready, read, write)` implements slot 30. Each number is followed by face and level.
  The optional RECT and POINT default to the whole source and origin. Count ready
  bytes over the supplied structures in order. A locked source level is refused.
  A partial block must end at both edges. Row padding is preserved.
- `updateTexture(id, src, dst, read, write)` implements slot 31. Both updates need
  system memory into default. Match by largest side, skip larger levels, round
  dirt outward per mip and copy only overlapping rows and slices. Cube dirt is
  independent per face. Different uncompressed formats of equal width transfer raw
  bytes. Unequal widths consume dirt without copying, as in JS. Different compressed
  formats fail. A successful update consumes source dirt once.
- `targetData(id, src, sf, sl, dst, df, dl, read, write)` is slot 32 for current
  guest bytes. `frontPixels(id, number, face, level, lo, hi, width, height, ready,
  resident)` takes completed tight BGRA pixels for slot 33, cropping or padding
  with opaque black. Zero address and dimensions mean no picture yet.
- `colorFill(id, number, face, level, colour, lo, hi, ready, resident)` is slot 35,
  a D3DCOLOR and optional RECT. Includes solid DXT blocks, half and float channels,
  16-bit fractions and the small packed colour, alpha and luminance layouts.
- `writePixels(id, number, face, level, lo, hi, length, ready, resident)` packs
  a complete tight readback into pitched rows, zeroing padding. Supply BGRA bytes
  for ordinary colour, native halves or floats for floating formats, or half
  channels for 16-bit fractions. L16 takes red from RGBA halves. Input stays intact.
  `formatConversion(from, to)` answers the root's CheckDeviceFormatConversion.

All prefix counts are bytes and default to complete. Supply output `ready`, then
area `available`, then storage `resident` for locks. Buffer residency runs through
the end of the selected range from the allocation base. Image residency covers the
whole allocation. Transfers check argument bytes first, source `read` then destination
`write`. Supply the first incomplete prefix and retry on `needBytes + required`.
No partial copy or dirty consumption occurs on shortage.

## Recording and defaults

Ordinary setters during recording change only the pending block. Even an equal Set names a cell.
Capture replaces values within the original mask. Apply touches only that mask. Predefined
blocks omit the displacement map sampler and DEBUGMONITORTOKEN. Explicit recordings can name
both. E_OUTOFMEMORY on a full pool leaves the output and recording untouched. Release a block
and retry End.

- Each stage has 16 int4 and 16 BOOL registers. The pixel stage has 224 float4 registers
  and the vertex stage 256 or 2048. Count zero is legal through the end with non-null
  data. Set and Get preserve raw words, including NaNs and BOOLs. Only a recorded BOOL
  setter normalizes nonzero to one. Each predefined half names its own shader and all
  its constants. The vertex half also names the declaration and N-patch mode. Applying
  a null declaration leaves the live declaration alone. Software processing changes
  immediately, only on a mixed device, and bypasses blocks.
- ALL alone names indices, all 16 sources and frequencies and textures 0..7. Explicit
  recording can name any texture sampler (0..15 and 256..260). A null stream keeps
  offset and stride from the last pending source or the live one. Initial capture takes
  all three fields. Later Capture keeps the block's offset. Frequencies start at one.
  Zero alone, both high flags together and instance data on stream zero are refused.

- A transform reads as identity until written. MultiplyTransform computes input times live
  in row-major order with f64 sums and one f32 rounding per element. It changes live state
  even during recording, leaving any pending SetTransform alone. Of the predefined blocks
  only ALL names transforms, and only the keys present at creation.
- ALL includes viewport, scissor, material and every supported plane. The rectangles start
  at the full target. A viewport needs positive width and height and may extend past it.
  Depth words are preserved exactly. The material starts with white diffuse and ambient.
  Planes start at zero, and high indices alias the last plane. With zero planes either call
  fails. Clip status starts at zero and bypasses blocks, including during recording.
- ALL and VERTEXSTATE name existing light indices. An untouched index fails both getters.
  LightEnable, even with zero, creates a white directional light pointing along positive Z.
  Recorded SetLight starts disabled unless an enable was recorded. An enable alone keeps
  the light at Apply time or creates the default. Capture takes both fields when present.
  Material and light float fields quiet signalling NaNs. Matrices and planes retain their
  raw words on Set. Repeating an otherwise equal plane, material or light with another NaN
  payload keeps the original live payload.

Transform and light keys can be any DWORD. Each device, recording and block reserves room for
512 distinct transform keys and 256 light indices. A new key past the limit returns
E_OUTOFMEMORY. Apply checks both capacities before changing even one render state.

An unsupported version or slot returns E_NOTIMPL in wasm. The JS entry reports a loss through
`divergence` when supplied and throws. A wrong layout is a fatal error.

## Device loss and Reset

`loss(id, restorable)` injects permanent loss (0) or a reset required (1). Ex always
answers OK to TestCooperativeLevel. Slot 16 takes the 56-byte or 64-byte guest structure
according to guest width. The caller supplies measured dimensions for zero extents and
the display mode refusal bit.

Reset first checks the guest range and resident prefix. A null pointer returns INVALIDCALL
without changing state. An unmatched fullscreen mode (refused = 1) returns INVALIDCALL
even during permanent loss. It moves only a plain device without permanent loss to
DEVICENOTRESET. For a matched mode, permanent loss returns DEVICELOST or DEVICEREMOVED
on Ex before checking swap effect, count, interval or lockable multisampling. A plain
device with public default-pool resources goes to DEVICENOTRESET on an otherwise valid
reset attempt.

Success fills in width, height, format and count, cancels recording and resets viewport
and scissor. Plain Reset restores creation defaults with the new auto-depth choice, keeping
clip status and software processing. Ex keeps state including viewport depth. Saved blocks
survive either reset. Plain Reset ends the scene. Ex preserves it. Both replace all
targets with the first new back buffer and optional automatic depth surface. A public
reference on either implicit surface blocks a plain Reset. The chain itself and queries
can stay referenced. On Ex the old surfaces with public references keep their IDs and
descriptors until released. The old back buffer loses the chain as its container.
Reset reserves enough rows alongside the old surfaces before releasing anything. On
exhaustion it sets DEVICENOTRESET and returns E_OUTOFMEMORY. Pixel storage is separate.

## D3D9 and 9Ex state entries

`engine.native` is the wasm export object. Supply `head` explicitly. There is no JS
dispatcher for these entries. The old `device` entry keeps its original slot set, including
its unsupported-slot diagnostics. The tables here follow `d3d9/interfaces.js` and the
published handlers in `seam/d3d9.js`. An argument called a span below takes three i32
words, byte address low then high and resident byte count. Use 0xffffffff for complete.
Inspect unsigned results. A wrong layout gives -1 and an unimplemented call E_NOTIMPL.
Use the count conventions above for reference methods. Raw callers own the diagnostics.

`state9(head, id, slot, a, b, c, d, e, span, otherSpan)` also accepts the original
`device_args` slots. For these keep the old argument positions, including the output
address in b and c on shader and declaration creation. The last prefix is outReady.
Unused words are zero. A surface view consists of the W4 number, face and level.
Standalone surfaces use two zeros after the number.

| Device slot | Method | Inputs and result |
| --- | --- | --- |
| 5 | EvictManagedResources | Invalidate managed uploads and keep guest bytes |
| 6 | GetDirect3D | Retained DWORD after root association |
| 7 | GetDeviceCaps | 304 bytes, including shader limits and device type |
| 8 | GetDisplayMode | Chain 0, 16 bytes |
| 9 | GetCreationParameters | 16 or 24 bytes, signed HWND extension, padding preserved |
| 10 | SetCursorProperties | Hot x, y, view. A8R8G8B8, powers of two within display |
| 11 | SetCursorPosition | x, y, observed, old x, old y. Optional POINT for a move |
| 12 | ShowCursor | BOOL, returns previous visibility |
| 13 | CreateAdditionalSwapChain | Measured width, height, parameters then output ID |
| 14, 15 | GetSwapChain, GetNumberOfSwapChains | Chain 0 retained, count one |
| 16, 132 | Reset, ResetEx | As above. Ex takes a second span for the mode |
| 17, 121 | Present, PresentEx | Loss response or explicit headless present |
| 18 | GetBackBuffer | Chain, index. Stereo type ignored. Retained number |
| 19 | GetRasterStatus | Separate raster9 entry, below |
| 20 | SetDialogBoxMode | BOOL |
| 21, 22 | SetGammaRamp, GetGammaRamp | 1536 bytes, null skips, chain and flags ignored |
| 37, 38 | SetRenderTarget, GetRenderTarget | Index 0..3, view on Set, 12 bytes on Get |
| 39, 40 | SetDepthStencilSurface, GetDepthStencilSurface | View on Set, 12 bytes on Get |
| 41, 42 | BeginScene, EndScene | Duplicate transition fails |
| 70 | ValidateDevice | Optional pass DWORD written only on success |
| 71, 72 | SetPaletteEntries, GetPaletteEntries | Key, 256 DWORDs, alpha must be 255 |
| 73, 74 | SetCurrentTexturePalette, GetCurrentTexturePalette | Any DWORD key |
| 118 | CreateQuery | Type 8 or 9. Null output probes, otherwise a retained number |
| 122, 123 | GetGPUThreadPriority, SetGPUThreadPriority | Signed DWORD, -7 through 7 |
| 124 | WaitForVBlank | Accepts chain 0, no timing service |
| 125 | CheckResourceResidency | Count in a, through 65535. List ignored by seam |
| 126, 127 | SetMaximumFrameLatency, GetMaximumFrameLatency | 0 restores 3, max 30 |
| 128 | CheckDeviceState | Window. Occluded only with a window, removal takes priority |
| 133 | GetDisplayModeEx | Chain 0, Size 24, optional rotation in second span |

Slots 119..133 require Ex. Slots 129..131 use `make_resource`, as in the resource table.
Slots 129 and 131 pass usage to the seam's initial check. Bits outside 0x3800
return INVALIDCALL before output access, even with an invalid format. Slot 130
passes usage only to the device. Bad usage there and format refusals after the
initial check clear the result. Rust checks the four-byte result before clearing
it, including an overlap check against any offered storage. A short valid span
requests four bytes and can be retried. Prior W4 creation keeps its failure rules.
The setters in this table operate outside state blocks. Target 0 requires a non-null
render target and always resets both rectangles and depth range, even on a repeat.
Targets 1..3 and depth accept null and leave both rectangles intact. A missing view
clears just the number and returns NOTFOUND. An out-of-range target index preserves
all bytes. Invalid chain and back buffer indices clear the number on the device.
Device GetBackBuffer with null output still takes a reference on success.
ValidateDevice follows the fixed-function cascade through the first disabled colour
operation, checks only arguments in use, rejects bump operations for alpha and checks
all eight filter triples. A pixel shader bypasses the cascade. Success is one pass.

### Adapter and creation

`adapter9(head, id, slot, adapter, a, b, c, d, span)` accepts adapter zero.
ID zero selects the root caps before creation. Current display reads need a device.
Root interface selection belongs to the publisher. Use only its published slots.

| Root slot | Method | Inputs and result |
| --- | --- | --- |
| 3, 4 | RegisterSoftwareDevice, GetAdapterCount | Success, count one |
| 5 | GetAdapterIdentifier | Flags, 1100 bytes through WHQLLevel, skip final padding |
| 6, 7 | GetAdapterModeCount, EnumAdapterModes | Format, index for enum, 16 bytes |
| 8 | GetAdapterDisplayMode | Current mode |
| 9 | CheckDeviceType | Display format, back format, windowed |
| 10 | CheckDeviceFormat | Display, usage, resource type, format |
| 11 | CheckDeviceMultiSampleType | Sample type, optional quality count DWORD |
| 12 | CheckDepthStencilMatch | Target format, depth format |
| 13 | CheckDeviceFormatConversion | Source, destination format |
| 14, 15 | GetDeviceCaps, GetAdapterMonitor | Type for caps, primary monitor or zero |
| 16, 20 | CreateDevice, CreateDeviceEx | Separate create9 entry |
| 17, 18 | GetAdapterModeCountEx, EnumAdapterModesEx | Format, index, scan order |
| 19 | GetAdapterDisplayModeEx | Rotation span in a..c, mode span requires Size 24 |
| 21 | GetAdapterLUID | Eight bytes |

`modes9(head, lo, hi, count, ready)` installs 1..256 ordered triples of nonzero width,
height and Hz for this arena. Enumeration starts empty. Once supplied, the table also
checks fullscreen extents on Create and Reset. Use format 22 and order 0 for a null
Ex filter. Ex enumeration writes 24 bytes including Size. `card9(head, low, high,
vendor, device, subsystem, revision)` supplies the driver version halves and PCI words.
The default card uses driver 1.0.0.0 with zero PCI fields.

`limits9(head, formats, vs, ps, planes, maxPointSize, volumeExtent, budgetBytes)`
configures the root before creation. A live device forbids changes. Format bits are
1 INTZ, 2 NULL, 4 depth textures, 8 depth cubes and 16 depth plain surfaces. Bit 32
enables fullscreen gamma and 64 enables extended software vertex registers. Default
mask 7. Versions are major and minor bytes, point size is f32. Root creation inherits
these settings. The old configured creator still uses its own explicit arguments.
Adapter checks and W4 resource validation use the same format and volume limits.

`create9(head, slot, ex, adapter, type, focus, flags, width, height, refused, paramsSpan,
modeSpan, numberSpan)` uses the root's Ex bit even on slot 16. Select exactly one
vertex processing flag. Width and height are measured defaults. Pass the same mode
refusal bit as Reset. Ex requires no mode in a window and matching nonzero extents
in fullscreen. API failure clears the number. Bad ranges, overlap and byte requests
leave all spans and the arena intact. The original configured creator synthesizes
one windowed X8R8G8B8 back buffer and D24S8 for requested auto depth.

`profile9(head, id, width, height, Hz, features, budgetBytes)` supplies the display,
services and video memory limit. Feature bits are 1 for a cursor service, 2 for
fullscreen gamma, 4 for intentional no-draw occlusion counts, 8 for asynchronous
counts and 16 for headless presents. Bit 8 excludes 4 and 16. With the default root
only mask 1 is set, display size matches the initial back buffer, 60 Hz and 256 MiB.
For seam parity supply its current screen width and height and clear mask 1 when
there is no cursor callback. Slot 10 checks the callback and screen bounds as
`seam/d3d9.js` does, including equality at the edge. The device checks the format,
power-of-two dimensions and hot spot strictly inside the image. Only a successful
set replaces the saved view, dimensions and hot spot. Visibility survives replacement.
`occlude9(head, id, covered)` supplies a 0 or 1 observation.
`inspect9(head, id, 0, span)` writes twelve DWORDs without taking references. Order
is cursor view, hot x and y, shown, scene, dialog, occlusion, loss HRESULT, device
count and whether fullscreen gamma applies to a supplied ramp. The cursor view
identifies the last accepted image. It takes no reference or binding. Release may
retire that generation and reclaim all its storage and video memory. Show, move,
inspect and Reset use the saved state without reading through the number. Reusing
it as input requires the same live generation as any other view.

### Chain, implicit surfaces and queries

The implicit chain and its surfaces use the same object rows, generations and public
reference transitions as W4. They remain reachable at zero references. Replacing
target 0 or depth does not retire them. Public getters retain the number, including
for texture levels. The face and level distinguish views with the same parent ID.
`backing9(head, id, number, lo, hi, capacity, resident)` attaches pixel storage to
an implicit surface once. Query the required length with zero address and capacity.
Before attachment, payload slots 7..12 already work, including GetContainer and
GetDesc. Attach before a lock or transfer.

Surface GetContainer uses `payload` slot 11. With view 0 and zero face and level,
current back buffers return the chain before and after attachment. Automatic depth,
detached implicit surfaces and ordinary surfaces from 28, 29, 36 and 129..131 return
their device. With view 1 a valid texture face and level return the texture number.
Each successful write of a DWORD takes one public reference on that owner. Release
via device slot 2 or object slot 2 as appropriate. The numeric call assumes a
supported IID. IID matching, clearing a guest pointer on E_NOINTERFACE and publishing
the requested interface remain with the COM owner.

`chain9(head, id, number, slot, index, span, otherSpan)` handles 1 and 2 AddRef and
Release, 3 Present, 5 GetBackBuffer (invalid index preserves output), 7 GetDisplayMode,
8 GetDevice, 9 GetPresentParameters, Ex 10 GetLastPresentCount, 11 GetPresentStats
(INVALIDCALL) and 12 GetDisplayModeEx. Present parameters report zero samples, quality
and fullscreen refresh. Use `raster9(head, id, chainIndex, nowMs, span)` for device 19
or implicit chain 6. Time is finite f64 in milliseconds, including negative and
fractional times. Frequency must be positive with a finite positive period. Scan
height rounding and line truncation use bounded nonnegative scalar conversions.
Output is InVBlank and ScanLine.

`query9(head, id, number, slot, a, flags, span)` handles 1..3 AddRef, Release and
GetDevice, 4 GetType, 5 GetDataSize (four), 6 Issue (flags in a) and 7 GetData
(byte count in a). An event rejects BEGIN and nonempty short buffers. Occlusion
starts at 0xdddddddd, returns S_FALSE during BEGIN and writes up to eight bytes of
the saturated count with zero high word. With no renderer the count is zero or the
current target area for feature 4. In asynchronous mode poll gives S_FALSE and flush
requests a count with 0x30000000. `inspect9(head, id, number, span)` writes sequence,
phase (0 new, 1 building, 2 ended, 3 waiting, 4 counted) and count. Each accepted
Issue increments the sequence. Supply `counted9(head, id, number, sequence, low, high)`
once for that END and repeat GetData. Stale and duplicate completions are refused.

## Direct3D 8

Use the typed raw exports on `engine.native`. No second owner, JS dispatch loop or
runtime switch was added. Every call starts with `engine.head`, a word offset.
Each span below occupies three i32 arguments (byte address low, high, resident bytes).
Use both halves even for memory32. Zero an absent span. Pass unused scalar slots as
zero and interpret results unsigned. Unsupported entries return E_NOTIMPL. A caller
must stop and report that result. The old `create(8, ...)` still rejects the version.
Create the device through the D3D8 root slot below. D3D9 device and COM block entries
reject a D3D8 owner. The four device words introduced in layout 0x44334408 hold the block token,
next shader handle, adapter ordinal and a written-plane mask.

### Root, presentation and device

`adapter8(head, id, slot, adapter, a, b, c, d, span)` shares the configuration supplied
by `limits9`, `card9`, `modes9` and `profile9`. Pass id zero for root queries independent
of a device. Root slots 3..12 use the D3D9 table above with these differences.

- Slot 5 writes 1068 bytes including WHQLLevel. There is no DeviceName.
  The adapter ordinal matters for 5 and 14 only.
- Slot 6 counts both formats together. Slot 7 takes the global index in a, format
  22 before 23. Slot 8 needs a device for its current display observation.
- Slots 9..12 check display/back format and windowed, display/usage/kind/format,
  sample type alone and target/depth. There is no conversion or quality-level output.
  The display accepts 22, 23 and windowed 24 with the matching alpha twins for 22
  and 24. Format zero as the display and a buffer type on a valid display are invalid.
- Slot 13 returns the 212-byte HAL D3DCAPS8. Slot 14 returns the primary monitor or zero.
  Both shader versions are bounded by the root and by vs_1_1 and ps_1_4.
- Slot 15 is `create8(head, adapter, type, focus, flags, width, height, parameters, out)`.
  Supply the measured fallback extents. Both guest widths have a 52-byte parameter
  record with a DWORD window, no quality and no extra pointer padding. Effects 1 and
  2 allow three buffers, 3 and 4 allow one. Intervals are zero, one or immediate.
  Samples are ignored. Only the count is normalized in place on success. A rejected
  parameter value clears the output number. The creation inputs survive for slot 9.

`state8(head, id, slot, a, b, c, d, e, f, first, second)` takes six scalars then two
spans. This table includes the slots with dedicated entries. Scalars are in order.
A view is three DWORDs (resource number, face, level). A null view is three zeroes.

| Device slots | Arguments and outputs |
| --- | --- |
| 1..5 | AddRef, Release, cooperative HRESULT, available bytes, managed discard |
| 6 | GetDirect3D returns a retained root number after association |
| 7..9 | Caps, display mode or 16-byte creation parameters in first |
| 10 | Cursor hot x, y, bitmap view. Keeps the shape and ID without a binding hold |
| 11, 12 | Move x, y, known, observed x, y with optional POINT output. Show returns prior BOOL |
| 13 | Additional chain, measured width and height, parameters in first, ID in second |
| 14 | Reset with measured width, height and mode refusal bit, parameters in first |
| 15, 16 | Headless Present or back buffer by index, one ID in first |
| 17 | GetRasterStatus via `raster9(head, id, 0, milliseconds, first)` |
| 18, 19 | Set or Get gamma, 1536 bytes in first, flags ignored |
| 20..28 | Resource creation and CopyRects through the dedicated entries below |
| 29 | UpdateTexture, source and destination IDs, both resident sizes in the span lengths |
| 30 | GetFrontBuffer refuses with INVALIDCALL on a headless device |
| 31..33 | Set both views or Get colour or depth view in first |
| 34, 35 | BeginScene and EndScene |
| 36 | Clear preparation, count, flags, colour, depth bits, stencil, rectangles then output |
| 37..39 | Set, Get, Multiply transform by type, 64 bytes |
| 40..43 | Set, Get viewport or material, 24 or 68 bytes |
| 44..47 | Set, Get light or enable by index, 104 bytes or scalar BOOL input and DWORD output |
| 48, 49 | Set, Get clip plane by index 0..31, 16 bytes |
| 50, 51 | Set render state by key and value, Get by key into first |
| 52..57 | Begin, End, Apply, Capture, Delete, Create block. End and Create return DWORDs |
| 58, 59 | Set, Get clip status, eight bytes, immediate during recording |
| 60, 61 | Get texture by stage into first or Set by stage and number |
| 62, 63 | Get stage state by stage and type into first or Set with value in c |
| 64, 65 | ValidateDevice, optional passes DWORD. GetInfo by ID gives E_FAIL below 4 else S_FALSE |
| 66..69 | Set, Get palette by key (1024 bytes), Set current key, Get key in first |
| 70..73 | Draw preparation via `prepare8` |
| 74 | ProcessVertices, start, destination index, count, destination VB number, flags |
| 75, 87 | Vertex and pixel creation via `program8` |
| 76..78, 88..90 | Set, Get, Delete shader handle. Get writes one DWORD |
| 79, 80, 91, 92 | Set, Get vertex or pixel constants, first register, count, 16 bytes each |
| 81, 82, 93 | Vertex declaration, vertex or pixel function by handle, size then optional data |
| 83, 84 | Set stream, VB number, stride. Get by stream into number and optional stride |
| 85, 86 | Set IB number and base vertex. Get into number and optional base |

A null colour retains the bound target. A null depth unbinds depth. Check both views,
usage and depth extent before changing either. Successful calls reset the viewport to
the entire colour target. A viewport must fit it. Missing depth and a bad device back
buffer index clear just the number. The additional chain instead preserves the output
on a bad index. `chain8(head, id, number, slot, index, out)` takes 1, 2, 3 and 4 for
AddRef, Release, headless Present and GetBackBuffer. The device and added chain
must both be windowed.
A chain has one hold on each child independent of the child's public count.
Use `backing9` to attach bytes to an implicit or additional buffer.

Feature 16 in `profile9` selects headless operation. In this mode D3D8 slot 5
returns D3D_OK without changing upload state. Otherwise it uses the shared
managed eviction path. The byte count is ignored in both modes. Use `loss` for
restorable or permanent loss. Reset checks the supplied fullscreen modes.
It keeps pending recording, handles, blocks, palettes, cursor and ramp
and recreates the views.
Outstanding public default-pool references make Reset return DEVICELOST and leave
DEVICENOTRESET. A device already lost stays lost. There is no IDirect3DQuery8.
GetInfo does not write query bytes. `inspect9(head, id, 0, out)` reads device observations.

### Recording, programs and fixed function

Render states end at 173. The six added keys are 10, 30, 40, 47, 153 and 164.
Software processing follows creation bit 0x20. Patch segments start at float one.
172 and 173 are position and normal order. Eight texture stages own their sampler
state directly (types 1..11 and 13..28). Validation accepts TEMP, rejects CONSTANT,
skips filters and bypasses the cascade for a bound pixel shader. Valid transforms are
2, 3, 16..23 and 256..511. Multiply updates live state even inside a recording.

Block tokens start at one per device, with no COM reference. Only Apply outside
recording accepts zero. Create takes type 1, 2 or 3. Apply and Capture use the saved
mask. Pixel blocks include the stages and eight pixel registers. Vertex blocks include
material, lights and 256 vertex registers. ALL adds the written matrices and planes,
viewport, textures, streams and index/base pair. Predefined blocks omit 165. Recorded
light parameters and enables can travel independently. Capturing an absent light
leaves it absent on apply. Null stream bindings retain the previous stride, starting
at zero in a fresh recording. UP draws clear stride, and indexed UP clears base too.

`program8(head, id, slot, declarationWords, declaration, functionWords, code, out)`
bounds both walks in DWORDs. Pass zero words and a null span for the absent declaration
of a pixel shader or the absent function of a fixed vertex declaration. Declarations
allow up to 4096 words including payloads, functions 65536. The shared odd sequence
starts at 3. Even vertex values are FVFs. Delete unbinds a live handle. Recorded
handles can outlive their programs. Setting a live vertex handle loads declaration
constants even on rebinding. Recording and applying the handle alone do not load them.
The three byte getters return a size in bytes and leave size and data intact on a
small caller buffer. `elements8(head, id, handle, out)` expands an FVF or token
declaration to eight-byte elements followed by DWORDs 255 and 17. The source walk
accounts for skipped DWORDs, extensions and embedded constants including END bits.
Program validation checks version, constant bounds and direct vertex input reads.

### Resource differences

Use `make_resource` with the previous argument order and the actual D3D8 slot.
20..26 correspond to 9 slots 23..29. Slot 27 creates a system-memory image surface.
Pass zero options except lockable target bit 2 and optional dynamic buffer spares.
Buffers automatically select format-100 VB descriptors and preserve refused Lock
outputs. No hidden 2D mip chain is created for bit 0x400. No driver-format rows
participate in the surface table. Volumes use the common volume rules. On invalid
creation, format zero preserves the output for 20..22 and 25..26. Other ordinary
refusals clear one DWORD. Bad addresses, overlap and incomplete bytes never clear it.

Use `object` slots 1..3 on a resource. Use `payload` slots 7..10 for priority, PreLoad
and type, buffer 11..13 for Lock, Unlock, GetDesc, texture 11..13 for LOD and count,
14..18 for GetLevelDesc, Get level, Lock, Unlock and AddDirty. Scalars for image
calls are face, level and flags. Get level retains the shared resource number.
For a surface or volume use 7..10 for numeric container, desc, Lock and Unlock.
Set view bit 0 for a level interface. Descriptions are 32 bytes including Size.
The device owns standalone and back buffer containers. Texture and level share
one lock. Cube faces and image surfaces validate rectangles in every pool and clear
pitch and pointer on failure for an existing surface. Invalid face or mip leaves
a cube reply alone. Volume failure clears only pBits. Only lockable 2D textures
forgive a second unlock. Buffer locks nest.

The D3D8 seam uses 32-bit pBits for both locked image structures even on memory64.
Set view bit 1 for that packed output. A guest address above 4 GiB requires the
x64 layout. The packed request refuses truncation before taking the lock.
Buffer pointers always use the configured guest width.

`dirty8(head, id, number, face, level, action, out)` keeps five additional words
per level separate from the top-face dirty region consumed by UpdateTexture.
Action 0 returns seven DWORDs. These are dirty count, next dirty place at or after
this one (all ones for none), state and four edges (zero outside a partial region).
Places are face-major. States 0..3 mean clean, partial, whole, fresh. Bit 2 means
unsent. Actions 1..4 implement sent, given, clear and addAll. Unlock suppresses
top-face dirt for READONLY or NO_DIRTY_UPDATE. Only managed textures also suppress
upload dirt for these flags. AddDirtyRect scales outwards through the mip chain.

`copy_rects8(head, id, src, face, mip, dst, face, mip, count, rects, points, read, write)`
checks the complete arrays before the first move. Count zero copies matching whole
levels including padding. Otherwise each rectangle has a point and cannot stretch.
Both grants must cover the respective full allocations, even for one resource.
The source view must be unlocked. Distinct resource allocations and the two input
arrays must be disjoint. One number may name both views, including the same surface
or different cube faces and mips. Execute rectangles in order. When both pitches
equal the row byte count, use one memmove across all rows. Otherwise move one row
at a time in increasing order, so a later row sees earlier writes.

The original `copy_rects8` keeps E_NOTIMPL for DXT1..5 and ATI1..2. Use
`copy_blocks8` with exactly the same arguments for these formats. Both starts
must be block aligned. Ends may also be at the level edge. Rows are counted
in groups of four, including the last partial group. Whole copies move the
encoded level. The reference uses zero bytes per pixel for explicit rectangles and
pixel height times block pitch for whole levels. The latter can exceed the allocation.
UpdateTexture uses its separate transfer rules. It takes the overlap after aligning
by largest extent. For identical compressed formats it rounds the dirty area out
to blocks at every mip. Different compressed formats or incompatible texel widths
consume source dirt and transfer no bytes, as in the JS device. Its one-time
format diagnostic still needs guest-side reporting.

### Preparation and CPU vertices

Clear writes 17 DWORDs and the copied rectangles to second. The header contains
the five scalar inputs (zero count for a null list), both views and the viewport.
A supplied list with zero count is a no-op. Depth and stencil requests require
depth, and stencil requires D24S8.

`prepare8(head, id, slot, type, count, start, min, vertices, stride, format, current,
vertexData, indexData, out)` validates scene, topology, stages and the two UP byte
ranges before the 96-byte result or any unbind. Current 0 suppresses PS 1.0..1.3
with a plain FVF. Current 1 selects the newer driver rule. The 24 result DWORDs are

- 0..5 slot, primitive type, expanded vertex or index count, start, minimum, range
- 6..10 stream zero, stride, IB, base vertex, index format
- 11..15 FVF, programmed VS, effective PS, fixed declaration, drawable flag
- 16..21 vertex and index spans as low, high, byte count
- 22..23 raw vertex binding and fixed vertex flag

Zero-count UP leaves output and bindings intact. Missing indexed bindings give success
with drawable zero. Neither preparation submits GPU work or pins a resource.

Slot 74 uses the first length as the common resident prefix for each input buffer
and the second for the destination. It reads FVF or fixed declaration streams, uses
world, view, projection and viewport, supports copying normals, colours and texture
coordinates, DONOTCOPYDATA, ambient and directional diffuse lighting, and the final
reciprocal w after XYZ. Wave 9 shares the D3D7 CPU arithmetic, including inverse
normals, point and spot lights, blending, highlights and fog. Every member must fit
its stride. Pass scratch in the first address with byte length in f for in-place use.

## Wave 7 · Direct3D 7

These are raw exports on `engine.native`. The bound `create` entry keeps its previous
version checks. No change to existing entry signatures or the Cellar
placement named `device`. Pass `head` in words first, followed by the arguments below.
An address span is three i32s, low byte address, high byte address and available bytes.
Pass zeros for unused arguments. All object numbers and handles are DWORDs. Interpret
raw return values as unsigned. A pointer written by Lock has the configured guest width.
Float arguments in scalar slots use their IEEE bits.

The caller supplies stable storage in this memory for the whole call, including both
passes of execution. A buffer or attached level stays reserved until its final release.
The registered storage must stay accessible. External ranges exclude the placement and
live storage. Aliases between outputs, inputs or descriptor tables are refused. Read-only
attribute streams may interleave. A prefix is measured from the beginning of its span,
including any skipped vertices. In wide draws, depth, spheres and streams, 0xffffffff
means the entire span. Execute uses a separate pair of output length words.

Invalid regions, identities and operands give DDERR_INVALIDPARAMS (0x80070057).
An invalid placement gives 0xffffffff. An unimplemented call gives E_NOTIMPL.
An otherwise valid operation short of resident bytes returns 0x40000000 plus the
required prefix below 1 GiB, or 0x40000000 alone for a larger shortage. Supply the
full span and retry. Shortages never consume a handle, open or close a lock, start
execution or change the output. The pool is the existing 4096 object rows and 4096
pages shared with 8 and 9. Each light, legacy handle object, surface and buffer uses
one row and one page. Texture numbering also uses one persistent row and page on
first request. State blocks use the shared block pool. Exhaustion can give E_OUTOFMEMORY.

### Identity and device slots

- `enumerate7(id, slot, index, out)` writes one zero-based record or returns S_FALSE
  at the end. Use id zero for root 3 (236-byte caps), 6 (32-byte depth format)
  and 7 (EvictManagedTextures, success). Device 4 writes a 32-byte texture format.
  `format7(input, out)` maps DDPIXELFORMAT to a D3DFMT DWORD, zero for JS null.
- `surface7(number, slot, width, height, caps, format, flags, out)` registers a surface
  for number and slot zero. Pass DDSCAPS, pixel format flags, bit 0 for palette presence
  and bit 1 for an attached depth surface. Returns a DWORD number through out. Slots 1
  and 2 add or release a reference. Slot 3 writes a weak legacy texture handle. Slot 4
  swaps two existing handles, with the other surface number in width.
- `create7(version, target, guid, out)` checks the 16 GUID bytes and target properties.
  Version 7 accepts RGB, HAL and T&L HAL. Versions 1, 2 and 3 select legacy behaviour
  and accept RGB and HAL. A success writes a retained device number. A failure leaves
  out alone, including cases where the COM wrapper would clear a pointer.
- `state7(id, slot, a, b, c, data)` takes device slots including IUnknown. Scalar inputs
  start at a, in API order. Data is one span. A returned target or texture number carries
  a reference. The depth-target case of SetRenderTarget changes the binding even though
  the call returns DDERR_INVALIDPIXELFORMAT. Render/stage states and SetTransform record
  until End. MultiplyTransform acts immediately. Predefined blocks remember which
  transforms were present. Scalar getters and EndStateBlock allow a null result.

| Slot | Operation | Data bytes |
| --- | --- | --- |
| 1, 2 | AddRef, Release | count returned directly |
| 3 | GetCaps by GUID | D3DDEVICEDESC7, 236 |
| 5, 6 | BeginScene, EndScene | none |
| 7 | GetDirect3D with a joined root | 4 on Get |
| 8, 9 | Set, GetRenderTarget | 4 on Get |
| 11, 12, 14 | Set, Get, MultiplyTransform | 64 |
| 13, 15 | Set, GetViewport | 24 |
| 16, 17 | Set, GetMaterial | 68 |
| 18, 19 | Set, GetLight | 104 |
| 20, 21 | Set, GetRenderState | 4 on Get |
| 22, 23 | Begin, EndStateBlock | 4 on End |
| 24 | PreLoad | success |
| 27, 28 | Set, GetClipStatus | 32 |
| 34, 35 | Get, SetTexture | 4 on Get |
| 36, 37 | Get, SetTextureStageState | 4 on Get |
| 38 | ValidateDevice | 4 on success |
| 39..42 | Apply, Capture, Delete, CreateStateBlock | 4 on Create |
| 44, 45 | LightEnable, GetLightEnable | 4 on Get, zero or one |
| 46, 47 | Set, GetClipPlane | 16 |
| 48 | GetInfo | S_FALSE |

### Geometry, storage and records

- `spheres7(id, count, visibility, centers, radii, out)` is slot 33. Supply float triples
  and floats. Read one DWORD per sphere, D3DSTATUS for 0 or legacy D3DVIS for 1.
- `make_buffer7(id, execute, caps, fvf, count, storage, out)` takes a fixed FVF and
  1..65536 vertices for execute 0. For execute 1 pass FVF zero and a positive DWORD
  byte count. Storage is granted by the caller and preserved. A zero base requests
  the size. Out takes a DWORD number. Standalone buffers retain the device.
  Joined VBs retain the DirectDraw root and can be used by any device of that
  root. Execute buffers stay local.
- `buffer7(id, number, slot, flags, data, size)` handles 1 and 2 for both kinds. VB
  slots 3, 4, 6 and 7 lock, unlock, return the 16-byte descriptor and optimize.
  Lock returns a pointer and an optional DWORD size in separate spans. Repeated lock
  keeps the first flags. Slot 9 reads lock, clip and translated flags as three words.
  The flags start at zero and ProcessVertices leaves them alone. Only execute
  buffers initialize the overlapping execute-data size word to 48.
  Execute slots 3..7 answer AlreadyInitialized, Lock (16 bytes plus pointer), Unlock,
  SetExecuteData and GetExecuteData (48 bytes each). Descriptor writes preserve dwSize.
- `process7(id, dest, op, destIndex, count, source, start, flags, input, writable)`
  covers VB slots 5 and 8. For a VB source, start is its vertex index and input is
  (0, 0, resident). Source zero takes FVF in start and a stream table as input.
  Each entry is four DWORDs, low address, high address, stride and resident prefix.
  Supply position with weights, normal, diffuse, specular and one entry per coordinate
  set, including placeholders. Self copies traverse backwards when necessary.
  Writable includes the extra RHW at the next vertex for an untransformed destination.
  Weights inferred past the position must still fit in backing storage. Clip state
  changes on success only. The seam may set it before a rejected operation.
- CPU processing uses f64 world-view products, full pivoted inverse for normals,
  legacy normal transforms, blend weights, three light types, material sources,
  last nonzero power, range and depth fog, viewport mapping and selective byte copies.
  Square root uses wasm SIMD. The local exponential, power, cosine and scaled norm
  can differ from JS Math at rounding boundaries. NaN payloads can vary by engine.
- `prepare7(id, slot, type, source, start, vertices, indices, flags, input, index, out)`
  covers 25/26 UP, 29/30 strided and 31/32 VB, indexed for even slots. Source is
  FVF or VB number. Start applies to VB only. VB uses input's byte count. Strided
  draws follow the seam's 65535 limit and use the stream table above. A draw record
  contains five DWORDs (type, FVF, vertex count, index count, clipped), interleaved
  vertices and packed u16 indices, with no tail padding. Empty draws write nothing.
- `clear7(id, count, flags, colour, z, stencil, rects, out)` covers slot 10. Output
  is target, effective rectangle count, flags, colour, depth bits, stencil, six
  viewport words and 16 bytes per rectangle. A null array means the whole target.
- `immediate7(id, op, arg, fvf, flags, count, input, out)` assembles a legacy draw.
  Ops 1..5 are Begin, BeginIndexed, Vertex, Index and End. Arg is type or index.
  BeginIndexed copies count vertices. The used prefix including the 20-byte header
  is reserved through End. Append or End can move it to a new disjoint span.
  Prefixes beyond one DWORD of bytes occupy consecutive interval entries. Use
  0xffffffff to grant a whole wide input or output. A guest primitive error
  consumes End. A storage refusal leaves the primitive open.

### Legacy and execute

`legacy7(id, op, key, value, data)` uses these operations on a legacy device.
Creation writes a DWORD key. Matrix and material counters start independently at
one per placement. The objects and counters survive device release and row reuse,
even with no legacy device left. A matrix update changes shared data and refreshes
the calling device's bindings. Bindings, viewports and light lists are device-local.
Op 20 allocates the first material handle for this device. Op 24 uses any live
handle in key to get the same material's handle for the calling device. Each new
device identity consumes one token, row and page. Repeated requests reuse that
token and all aliases read and update the same material. Op 23 represents final
material release and removes every alias. Op 13 deletes a matrix for all devices.

| Op | Operation | Data |
| --- | --- | --- |
| 1, 2 | Set, GetLightState | DWORD on Get |
| 3 | GetStats | 24 bytes including input size |
| 10..14 | Create, Set, Get, Delete, BindMatrix | 16 floats, value is transform for Bind |
| 20..23 | Create, Set, Get, Delete material | 19 words without dwSize |
| 24 | Material GetHandle for the calling device | DWORD result |
| 30..33 | Create attached viewport, Set, Get, Delete | VIEWPORT2, 44 bytes |
| 34 | NextViewport | key is previous, value is D3DNEXT, DWORD result |
| 35, 36 | Set, GetCurrentViewport | DWORD on Get |
| 37..39 | Add, update, delete viewport light | key is viewport, value is light index |
| 40, 41 | Set, GetViewport | first-generation D3DVIEWPORT, 44 bytes |
| 42 | World through viewport clip volume | 16 floats |
| 43, 44 | Set, GetBackground | value is material, Get returns handle and BOOL |
| 45 | NextLight | key is viewport, value is D3DNEXT, previous/result index in data |

Lights take D3DLIGHT or D3DLIGHT2 (76 or 80 bytes) on add/update. Execution selects
the viewport, composes its clip volume with projection and restores current selection.
The first eight active nonblack legacy lights contribute in insertion order.

`execute7(id, number, viewport, resident, measure, lo, hi, readyLo, readyHi)` requires
the full execute buffer resident. Measure 1 writes only the exact byte count, low then
high, with no device effects. Measure 0 writes the same two words, draw count, high-water
vertex count, all 32-byte transformed vertices up to that count including zero gaps, then
the draw records above. Each record contains the bytes at the time of its draw.
PROCESSVERTICES can grow the array beyond dwVertexCount through index 65535.

Preflight follows SETSTATUS and BRANCHFORWARD from the header, including negation
and a zero-distance stop. Repeat and size govern stepping. A header beyond the declared
instructions, an operand run extending beyond backing or EXIT stops decoding. An operand
stride shorter than the fields read, or a branch without an operand, gives DDERR_INVALIDPARAMS
before execution instead of a JS field read exception. Out-of-buffer vertex reads skip
the copy after extending the zeroed array. SPAN and unknown opcodes skip their payload.
UPDATEEXTENTS and NOCOLOR add no effects in the reference. Invalid draw reach returns
the first draw failure after executing later instructions. State, status, texture
copies, successful draws and stats then remain committed.

### CPU surfaces

- `pixels7(number, pitch, unit, next, entries, storage)` attaches resident rows once,
  followed by up to 256 palette DWORDs. Attach the smallest level first. Next is a
  weak link to a halved level. Pitches are DWORDs. Use 0xffffffff for the whole
  level and palette when the total crosses 4 GiB.
- `colour_key7(number, set, enabled, low, high, out)` writes source-blit key state
  for set 1. Set 0 returns enabled, low, high and the level's copy count.
- `load7(id, dst, src, keep, point, rect)` implements slot 43 on registered levels.
  Null point/rect select origin/full source. Keep 1 preserves an absent source key's
  destination counterpart as TEXTURELOAD does. Missing CPU storage gives E_NOTIMPL.
- `depth7(pack, width, height, pitch, unit, bits, green, blue, pixels, depths, stencils)`
  converts 1..4 byte little-endian depth rows with the two masks. Pack 1 reads floats
  and optional stencil bytes. Pack 0 writes floats and optional stencil DWORDs.
  All spans must be disjoint, including when a renderer could pack in place.

## Wave 8 · DirectDraw

`direct-draw.js` exports `createDirectDrawState(run, { rows, pointerSize, guestRange })`.
`apart` opens it for surfaces that lie by the program's addresses (below), which is how the engine
has it (`ddraw/table.js`). Use one per process on the engine thread. This is a separate Cellar placement named
`ddraw` in the same memory, using the same two device builds. Use `join7` below
to enable direct cross-placement access. No runtime registration. Setup returns
`head`, `bytes`, `native` and `dispose()`. All calls below are direct wasm exports on
`native`. Pass the current **word** head first. Disconnect imports before disposal.
The object numbers are valid only within this placement and never reused here.

The guest pointer size is mandatory. The optional mapping has the same
`{ backing, address, bytes }` convention as the D3D entry. Only pointers inside
descriptors are guest addresses. A span below means three i32 arguments, Cellar byte
address low then high, then resident bytes. Use three zeros for an absent span.
The caller supplies stable, contiguous spans, exclusive across the entire call.
The placement is private and resident. Argument and result spans exclude it and all
live pixel allocations. Independent placements cannot check each other's reservations.
The owner must keep those disjoint. Control inputs may coincide with other read-only
inputs. Scratch and outputs may never overlap inputs or each other.

Interpret results as unsigned HRESULTs except for counts, booleans and sizes. Invalid
numbers or ranges give E_INVALIDARG. A damaged placement gives 0xffffffff. A short
grant returns 0x40000000 plus the required byte count of that span. Advance the
short prefix and retry the same call. No number, reference, lock, palette entry,
pixel, scratch or output changes on a shortage. For Lock the four-byte size is read
first. For Blt the order is destination RECT, source RECT, effects, source pixels,
destination pixels, scratch. Each surface grant covers the whole current allocation
from its lowest byte. Geometry, mode, flip and metadata calls need no pixel grant.
The caller keeps storage reserved until released or replaced, even on mode loss.
All slots and scalar operands are i32. Pass zero for unused fields.

### Placement, roots and references

- `dd_grow(head, at)` takes a piece of `dd_piece()` bytes at word `at` into the table: 64
  rows more, up to 16384, or 4096 once joined, where a creation answered 0x40000000. At the
  most it answers E_OUTOFMEMORY. Rows never move. `dd_whole`
  tells a test whether every row, count and link is as the calls leave it; a call itself
  looks at the placement's mark alone.
- `dd_bytes(rows)` accepts 1..16384 object rows, rounded up to pieces of 64. `dd_open(head, bytes, rows, width,
  hostLo, hostHi, guestLo, guestHi, sizeLo, sizeHi)` takes a fresh placement. Layout
  0x44440004 has a header of 272 words, which names the pieces, and a piece 64 rows of
  537 words with three words more of each after them. The original rows include locks and gamma for a
  surface, both palette representations for a palette, or the clip list for a clipper.
  A surface holds the low and high base at words 26..27, byte length at 28 and
  exclusive end at 530..531. The three must agree before a call uses the row.
  A number is the row's place and how often the row was taken, which comes round after
  131071 times: one is given again only then. There is no global allocator.
- **Apart** (`width` with 256 added to `dd_open`, no guest range): a surface's base is the
  program's own address, which the crate does not follow. `dd_create` takes no storage and
  leaves each surface without, but what a descriptor names; the caller gives each its own by
  `dd_place(head, id, 0, lo, hi)`. Before a blit it says where the pixels are in the memory,
  `dd_place(head, id, 1, lo, hi)`. Results are checked against the memory's end alone. What
  has gone stays in its row until `dd_left(head, heard)` has told its number, in the order it
  went, and `heard` 1 forgets the one told.
- `dd_named(head, id, field)` is the number of what a surface's row names by a field: a
  chain's next, a level, a palette.
- `dd_root(head, id, op, a, b, c, d, out)` op 0 with id zero creates a root and
  writes its DWORD number. Pass generation 1, 2, 4 or 7, native width, height,
  options. Bit 0 selects emulation, bit 1 enables the signed-pitch extension below.
  Op 1 applies cooperative flags in a and a puts-mode-back boolean in b. Op 2 sets
  width, height, bits (8, 16 or 32). Op 3 restores the initial 32-bit mode. Op 4
  sets inactive (0/1), with b 1 losing nothing by it. Op 5 restores all eligible surfaces, reporting WRONGMODE
  even when other surfaces came back. A size or depth change, acquiring exclusive
  mode or losing activation while exclusive takes video memory away. System and
  managed surfaces survive. Activation alone does not restore lost memory.
- Root op 6 writes eight DWORDs, surface count, first primary number, video byte
  count low and high, mode width, height, depth and total root references. Op 7
  writes the first live surface number after a in creation order, or DDERR_NOTFOUND.
  Start at zero. These numbers are borrowed.
- `dd_ref(head, id, op, via)` uses op 0 for count, 1 for AddRef, 2 for Release,
  3 to transfer an existing creation-group reference to another interface, 4 for
  the total count. Zero selects the creation group. Surface count groups are 1..7
  supplied by the interface owner. A surface made by 2 starts in group 1. Roots
  keep groups 1, 2, 4 and 7. Palettes and clippers each have one count. Counts
  stop at 0x7fffffff. Only generations 4 and 7 retain a root on creation of a
  palette or an explicit surface. Root storage remains while children exist.
  Release drains the graph iteratively. Mips and faces go with their top regardless
  of enumeration references. A retained back buffer survives its front.

### Surface construction, descriptors and locks

`dd_create(head, root, version, outer, unsupportedFormat, descriptor, storage, out)`
takes a nonzero aggregation indicator for CLASS_E_NOAGGREGATION and a 0/1 result
of the device's texture format check (one for unsupported). Pass the exact
DDSURFACEDESC for 1/2 or DDSURFACEDESC2 for 4/7. The sizes are 108/124 on x86,
120/136 on x64. A success writes the front or top DWORD number. The creation first
checks the caps, dimensions, keys, format, placement, chain, count and complete
byte requirement. A null storage span requests that requirement. A non-null
span supplies the complete grant, already initialized by its owner. No pixels
are cleared here. Allocation order is first face and all its levels, other requested
faces in ascending bit order each with all its levels, then back buffers. There is
no inter-surface padding. An implicit level or buffer has its own row and range.

Pitch is rounded up to eight bytes, four for x64 system memory. DXT1 uses eight
bytes per 4 by 4 block, DXT2..5 sixteen. A runtime DXT allocation reserves pitch
times height as in objects.js. The reported linear size uses block rows. Supplied
DXT memory needs only the blocks and reports 0xffffffff. Mips halve both extents
with a minimum of one, stopping by the shorter side before 7 and the longer side
on 7. An x64 generation 7 texture returns E_NOINTERFACE. A primary takes its
shape and format from the mode. Its chain remembers the creation mode for Restore.

`dd_desc(head, surface, op, version, flags, descriptor, areaOrStorage, resident)`
uses op 0 for GetSurfaceDesc, 1 Lock, 2 Unlock and 3 SetSurfaceDesc. Here and in
`dd_blt`, interface 3 also works and takes the older layout. RECT is four
signed DWORDs, left, top, right, bottom. Null means whole for Lock and latest for
Unlock. Lock accepts either layout by size and checks the full selected span even
for the generation 7 system texture size exception. Descriptor padding, unreported
fields and the supplied size survive. The lock pointer is the mapped corner.
Busy and malformed rectangle errors clear only lpSurface. SURFACELOST leaves the
descriptor alone. Storage or mapping errors leave it alone too. A DC blocks Lock.
Distinct rectangles may coexist up to 16. A duplicate is busy. Unlock increments
uniqueness even for read-only access. Only writable releases advance the write count.
Op 3 requires zero call flags and a new memory span in place of the RECT.

For DDSD_LPSURFACE the descriptor must name the mapped origin of the supplied
span. Only program-owned pixel spans can alias each other. Ordinary creation and
replacement reject negative pitches as JS does. With root option 2 a negative
DWORD-aligned pitch is accepted for unpacked program memory. Supply the lowest
address as storage and the highest row's address as lpSurface. Every row must fit.
The same option check applies to stored strides. A negative stride on an ordinary
root invalidates the placement even if the absolute stride still fits its grant.

### Surface methods

`dd_surface(head, surface, op, a, b, c, d, data)` uses the operations below.
Object outputs are DWORD numbers. Gets take a reference except inspection and enumeration.

| Op | Method | Arguments or output |
| --- | --- | --- |
| 0 | Inspect | 28 DWORDs listed below |
| 1 | AddAttachedSurface | other number, calling count group, held count group |
| 2 | DeleteAttachedSurface | other number or zero for all explicit links, calling group |
| 3 | GetAttachedSurface | wanted caps, caps2 (pass zero for old calls), output number |
| 4 | EnumAttachedSurfaces | zero-based index, borrowed output number |
| 5, 7 | SetPalette, SetClipper | number or zero to clear |
| 6, 8 | GetPalette, GetClipper | output number |
| 9 | SetColorKey | DDCKEY flags, present (0/1), low, high |
| 10, 11 | GetColorKey, last key | direction, output low and high |
| 12 | Flip | target number or zero, flags ignored |
| 13, 14 | IsLost, Restore | no data |
| 15 | Acquire DC | supplied handle, resident bytes, optional 1028-byte palette snapshot |
| 16 | ReleaseDC | releases the held handle |
| 17, 18 | GetPriority, SetPriority | DWORD output or value in a |
| 19, 20 | GetGammaRamp, SetGammaRamp | 768 consecutive 16-bit values |
| 21, 22, 23 | ChangeUniquenessValue, GetPixelFormat, mark lost | 22 takes a sized 32-byte output |

Inspection words in order are total refs, caps, caps2, width, height, signed pitch,
Cellar row-zero low and high, allocation bytes, program memory, implicit, levels,
back count, lock count, DC handle, lost, uniqueness, write count, visible presentation
count, palette, clipper, mip successor, flip successor, flip predecessor, depth,
creation version, root and link kind (0 ordinary, 1 implicit, 2 reversed).
Indexed DC acquisition writes a count and that many RGB DWORDs from the current
palette or the primary's palette. Missing or non-indexed palettes write a zero count.
Subsequent palette changes leave this snapshot alone.

The implicit flip chain is a line. GetAttachedSurface wraps at its tail. Enumeration
visits other faces in reverse order then mip, flip and depth. Detaching an inserted
member splices through its successor. Untargeted Flip rotates allocations by one.
A targeted Flip exchanges just that member and the front. Flip follows objects.js
for locked members. Blt and BltFast refuse either locked or DC-held endpoint.
Restore follows implicit mip and flip links. RestoreAll visits every live member.

### Palettes, clip lists and transfers

- `dd_palette(head, id, op, a, count, version, outer, data, out)` op 0 takes a
  root, caps in a, up to count PALETTEENTRY DWORDs in data and a number output.
  Missing entries start at zero. Other ops take a palette. Op 1 sets entries,
  2 gets entries, 3 gets RGB pixels, all at start a for count DWORDs in data.
  Op 4 writes caps to data. Widths are 2, 4, 16 and 256 entries. Unless ALLOW256,
  endpoints of the 256-entry palette stay black and white. Binding a primary sets
  its palette's primary bit. Entry changes reach every bound primary immediately.
  A final Release clears remaining associations even after an extra Release.
- `dd_clip(head, id, op, a, data)` op 0 creates a clipper, taking outer in a and a
  number output. Op 1 sets a RECTs (each 128 past the first take a row), null for no list, non-null with zero
  count for a listed empty region. Op 2 writes listed, count and those RECTs. Op 3
  returns and clears changed. Op 4 sets HWND in a. Op 5 supplies the window owner's
  already visible client RECT (a = 1) or none (a = 0). The explicit list survives.
- `dd_blt(head, dst, src, version, fast, flags, x, y, destRect, srcRect, effects,
  readable, writable, scratch)` uses zero source for a fill. Blt takes fast 0,
  DDBLT flags and optional RECTs. Effects is an optional seven-DWORD record holding
  fill color or depth, ROP, DDFX, source low/high, destination low/high. BltFast
  takes fast 1, DDBLTFAST flags, signed destination x/y and optional source RECT.
  Pass current source and destination allocation grants in readable and writable.
  Supply scratch only for overlapping allocations (four bytes per pixel of the
  cut source rectangle) and DXT destinations (64 further bytes for one tile).
  A null scratch requests the size. Scratch contents after success are unspecified.

SetColorKey keeps separate directions 2, 4, 8 and 16. Without COLORSPACE high
is ignored. With it an unequal range gives NOCOLORKEYHW and changes the historical
low value only. Interfaces 1/2/3 Blt check the destination binding then use the
source's historical destination key. Other Blt and all BltFast use the actual
destination. Blt rejects conflicting or missing keys. BltFast ignores absent
bindings. Overrides compare both endpoints inclusively after masking each by the
RGB union, or all bits without RGB masks. Source matches skip and destination
matches allow the write. Depth fill keeps stencil bits. BLACKNESS, WHITENESS and
SRCCOPY follow the JS order of checks.

A nonempty destination clip list allows cutting to the surface. The source loses
the corresponding margins, each floored separately using the JS binary64 ratio.
The cut source must then fit. Sampling floors the scaled index before horizontal
or vertical reflection. Only pixels in the union of destination RECTs land. A
source clipper has no effect. BltFast refuses any destination clipper. RGB copies
convert channel widths and preserve unused bits on same-color copies without
source alpha. DXT1..5 Blt decodes on demand and refits only intersected blocks,
including partial ones. BltFast between two zero-byte DXT formats has the JS
empty-row success. Other compressed BltFast pairs are refused.

### DirectDraw differences and limits

- Grants are supplied by the caller. The JS allocator takes separate allocations.
  Each creation and scratch request is limited to 0x3fffffff bytes, width to
  0x07ffffff and height to 0x3fffffff. At most 32 bits per pixel. SetSurfaceDesc
  rejects pitches shorter than one row and malformed block strides. A Lock origin
  escaping the grant is refused even for an empty or otherwise forgiven RECT.
- Flips move allocation lengths and ownership with addresses. The JS object only
  exchanges addresses. An incoming allocation too small for a member is refused.
  Foreign-root attachments and palette bindings are refused. Cross-root Blt needs
  identical formats. Read-only inputs may alias, unlike output and scratch grants.
- Stored keys are single colors. Range comparisons apply to Blt overrides. Sub-byte
  blits, 24-bit destinations, source keys on converted copies and DDFX rotations
  beyond the two mirrors are unsupported as in the reference. The generation 7
  sublevel refuses SetPalette and SetColorKey. Its getters report its own bindings.
  The counters in inspection stand for write and present notifications only.

## Wave 9 · Joined devices and independent records

These are direct exports of the same two modules. Every signature below starts with
the D3D word head. The device JS entry adds only types for the raw exports. Spans are
low, high and resident bytes. Use three zeros for absence. A shortage is 0x40000000
plus the required size. Keep state, grants, inputs and outputs stable during a call.
Commands are bounded by 0x3fffffff bytes. Storage for the result belongs to the
caller until the command has played. The engine neither reserves nor reuses that space.

### DirectDraw and D3D7

- `join7(head, drawHead)` pairs two live placements once. Both guest widths and
  all six mapping words must agree. Neither placement nor its live allocations
  may intersect the other's. Each side checks the reciprocal link and excludes
  the other side's intervals on subsequent calls. Disconnect both at teardown.
- Pass the original `dd_create` number straight to `create7`, SetRenderTarget,
  SetTexture, GetHandle, SwapTextureHandles, Load and colour key calls. No
  registration, second pixel binding or palette copy at bind time. Low numbers
  address DD rows. High-bit numbers keep the standalone registration API. A
  texture load cannot mix the two kinds. Slot 7 on a joined device returns its
  creating DD root. Use `dd_ref` via 7 to drop this public reference.
- Strong target and texture bindings retain the surface's creation group
  (1 for DD1 or DD2, 4 for DD4, 7 for DD7). GetRenderTarget and GetTexture
  publish one additional Surface7 reference as the seam does via `handedAs`.
  With one explicit Surface7 reference on a DD4 surface, releasing the getter
  returns 1 regardless of how many bindings retain it through group 4. Public
  releases and transfers cannot consume protected counts. Device teardown
  drops targets, textures and the DirectDraw7 root reference. Mips or faces
  losing their parent keep binding pins. The DD footer holds the D3D head,
  then a handle and storage epoch per row. Flip, replacement and loss
  invalidate pixel grants.
  Lock, current palette, source key, mip and depth links come from the DD row.
  A joined VB keeps its original number, bytes and lock state. It holds the DD
  root via group 7 until its final release. A device on any joined root can
  use or release it after the first device dies. DD has no separate VB row.
  Use `make_root_buffer7(head,root,caps,fvf,count,storage,out)` without a device.
  With a joined device, `make_buffer7` uses that same allocator. Device ID zero
  on `buffer7` selects device-independent operations on a root-owned VB only.
  Standalone VBs and execute buffers retain the original creating device.
- `image_record7(head,id,n,epoch,storage,out)` with absent storage writes 96
  bytes. Words 0..7 are ID, epoch, low, high, length, width, height, pitch.
  Words 8..15 are DDPIXELFORMAT. Words 16..23 are palette ID, entry count,
  next mip, depth attachment, source-key bit, key value, uniqueness and caps.
  Repeat with the matching base, epoch and resident prefix to append palette
  DWORDs and the full physical pixel interval. The image may have changed since
  the probe. A stale base or epoch fails, even after Restore at the same address.
- `load_granted7(head,id,dst,src,keep,point,rect,reads,writes)` takes a table
  of five DWORDs per mip on each side, in chain order. These are ID, epoch,
  low, high and resident length. The original `load7` assumes resident storage.
  Both validate all participating levels before the first move. DD copies raw
  byte-addressable rows with signed pitch and propagates palette entries when
  both surfaces have palettes. Different overlapping DD allocations are refused.
- `record7(head,id,slot,a,b,c,x,y,z,input,index,grants,out)` uses the arguments
  of `prepare7` for 25, 26, 29..32, or count, flags, colour, depth bits, stencil,
  zero and a RECT span for 10. Only joined version 7 with DD surfaces. Absent
  grants write the five-word rows above to out, in target, bound texture stages
  then depth order, skipping empty stages and including each mip. Clear skips
  textures. A short probe gives the table size. Supply that table to record.
  For VB draws input must give the original VB allocation base and a resident
  prefix covering the requested vertices including the start offset.
  Header words are 0x44370001, bytes, device, slot, geometry offset in bytes,
  state word count, enabled light count, image count, then nine binding IDs.
  Next come state through the lighting power, enabled 29-word light rows, image
  records with packet-relative byte offsets, and the original draw or clear
  record. No mutable device, palette, VB or pixel storage is needed for replay.

### D3D8 and D3D9 resource entries

- `root89(head,n,op,value)` registers a creator-assigned number with op 0,
  value 8, 9 or 19 for Ex. Ops 1 and 2 change public references. Op 3 takes a
  matching device ID once, retaining the root until device destruction.
  Use state slot 6 to retrieve a retained root number. The old unassociated
  device keeps E_NOTIMPL. The register has 64 rows. Supply fresh numbers.
- `reset_storage89(head,id,width,height,refused,parameters,storage)` uses
  Reset arguments. The second span must cover all new back buffers followed
  by optional automatic depth. Zero address and zero length price the allocation.
  The old and new ranges must be disjoint, including on Ex. Reserve one free
  page and one interval per surface before the old state is dropped. It checks
  formats as `backing9` does. The original Reset calls retain deferred attachment.
  Normal Reset HRESULTs that change cooperative status retain those effects.
  Short grants leave status, parameters, references and all bytes unchanged.
- `state9` slot 13 uses the same measured size and two spans as `state8` 13.
  An additional chain retains its own children. It does not enter the device's
  indexed swap chains. Its back buffers can return that chain until detached.
  Both widths preserve Win32 padding in the returned parameter structure.
- `private89(head,id,n,view,face,level,slot,flags,length,guid,data,size)`
  implements 4 Set, 5 Get and 6 Free for ordinary byte values, keyed separately
  by resource or face and level. GUID is 16 bytes. Get takes a DWORD size and
  optional data. Small declared capacity updates size and returns MOREDATA.
  Short residency changes neither. Replacement needs room beside the old value.
  Data and size must be disjoint from each other and the GUID.
- `dc9(head,id,n,face,level,slot,handle,resident,out)` takes a nonzero external
  GDI handle. Slot 15 returns it at guest width after checking format, lockability,
  all sibling locks and residency. Slot 16 requires the matching handle and level
  and runs writable unlock semantics. The DC excludes all locks in this family.
- `lock89(head,id,n,a,b,c,view,rename,revision,storage,out,area)` routes to
  the matching Lock, LockRect or LockBox. Scalars and view bits follow `payload`.
  Supply the exact base and revision returned by `upload89` op 0. Buffer lock
  residency and explicit renaming follow the original contract.
- `share9(head,id,n,rootOrdinal,out)` publishes a default-pool object's legacy
  handle using the reference namespace 0xc0000100 + 4 × ((rootOrdinal mod 255)
  × 1048576 + serial). One share per object. The counter refuses exhaustion.
  `open_share9(head,id,key,width,height,levels,usage,format,target,storage,out)`
  opens a matching 2D texture or target on a device in this placement. Target
  is 0 for texture, 1 for render target. As in JS, each open has its own object,
  count and guest bytes. Its GPU identity is the common key carried in packets.
  The last public holder reaching zero closes the key even with a binding hold.
- `stretch9(head,id,src,sf,sl,dst,df,dl,filter,rect,to,read,write,out)` accepts
  default-pool views. Equal extents in RAM use row moves or packed colour conversion
  between 21..26 and 30. Contiguous in-place copies move once. Narrower copies
  run top to bottom. Depth, scaling and renderer copies use a value record with
  magic, byte length, device, version, 34, filter, both view triples, both RECTs
  then two resource items. This entry has no GPU side effects.
- `process_vertices(head,id,start,index,count,dst,declaration,flags,read,write,scratch)`
  handles 8 slot 74 and 9 slot 85. Pass a zero declaration for the destination
  buffer FVF. Read and write cover complete allocations. Aliased input requires
  a disjoint scratch span of count times destination stride plus the trailing RHW
  if written. Unwritten destination fields survive. The short state9 form uses
  a..e through declaration, flags in lo, and both span lengths for residency.
  Use the full form when scratch is required.

### Value packets for 8 and 9

`upload89(head,id,n,op,revision,resident,out)` op 0 returns six words, current
revision, last sent revision, low and high base, allocation bytes and active spare.
Ops 1, 9 and 16 record explicit upload, PreLoad and GenerateMipSubLevels. Supply
the current revision and full resident byte count. PreLoad skips nontextures
and system memory. Generation only records an eligible hidden chain on 9. A
no-op writes nothing. The six-word header contains 0x44390001, byte length,
device, D3D version, op and palette key. One resource item follows. Recording
consumes upload dirt separately from UpdateTexture dirt. `dirty8` works on both
versions. Managed eviction invalidates revisions without overwriting storage.

`record89(head,id,slot,type,count,start,min,vertices,base,stride,format,current,
vertex,index,resident,out)` records draw slots 70..73 or 81..84. UP data uses
the two input spans. Other draws use bound resources. Resident is a common
prefix available for each referenced allocation. As for `prepare8`, current
selects the pixel shader rule. For Clear 36 or 43 use flags, count, colour,
depth bits and stencil in the first five scalars and optional rectangles in
vertex. Present uses 15, 17 or 121, or chain slot 3 with chain ID in type.
Vertex and index then carry optional source and destination RECTs.

- Header DWORDs 0..7 are magic, bytes, ID, version, slot, type, count and start.
  Words 8..15 are min, vertices, base, stride, index format, element count,
  drawable and effective pixel shader. Words 16..23 are software processing,
  state words, palette key, palette present, item count, offset of inline data,
  vertex bytes and index bytes.
- Five target triples precede state through the last light row. Present captures
  the actual first back buffer, 14 presentation words, gamma flag and 384 ramp
  words. An existing current palette adds 256 DWORDs. Inline data and all items
  follow, with no padding. Data offsets are in bytes from the packet start.
- Each item has 15 DWORDs, byte length, number, kind, format, pool, revision,
  sent revision, body words, storage bytes, four detail words, hidden level count
  and share key. The body contains metadata, declaration elements or program words.
  Resource bases become packet offsets. Only the active buffer copy is serialized.
  An unattached implicit surface has shape and identity alone. The values in a
  record remain valid after unbinding, resource destruction or another Reset.
- UP success unbinds stream zero and indexed UP also unbinds indices. D3D9
  invalid UP calls can drop bindings as in JS. A grant shortage never does.
  A missing stream or index can yield a nondrawing packet. The first draw through
  a software-only mixed vertex shader in hardware mode returns INVALIDCALL.

### Method support checklist

The earlier slot tables specify arguments per method. This index covers the union
of the old and new entry points. **Record** means an engine output for later work.
**External** means a caller must supply data or perform the platform operation.
**Open** means there is no corresponding implementation here.

| Interface | Slots | Engine support |
| --- | --- | --- |
| All | 0 QueryInterface | Open, COM-owned |
| Roots 8, 9, Ex | 1..2 | Numeric lifetime via root89 |
| Root 8 | 3..14, 15 | adapter8, create8 |
| Root 9 and Ex | 3..15, 17..19, 21, 16 and 20 | adapter9, create9 |
| Devices 8 and 9 | 1..9 | Counts, status, budget, managed eviction, root, caps and creation |
| Both | 10..12 | Cursor state and move result, external cursor |
| Device 8 | 13..19 | Chain, Reset, Present record, back buffer, clock and ramp |
| Device 9 | 13..22 | Chains, Reset, Present record, buffers, clock, dialog and ramp |
| Device 8 | 20..27 | make_resource |
| Device 8 | 28, 29, 30 | copy_blocks8, update_texture, external pixels via front_pixels |
| Device 9 | 23..29, 36 | make_resource |
| Device 9 | 30..35 | update_surface, update_texture, target_data, front_pixels, stretch9, color_fill |
| Device 8 | 31..35, 36 | Targets, scene and Clear record |
| Device 9 | 37..42, 43 | Targets, scene and Clear record |
| Device 8 | 37..69 | State, blocks, validation, GetInfo and palettes as listed above |
| Device 9 | 44..80 | State, blocks, validation, palettes, software processing and patches mode |
| Devices 8 and 9 | 70..73 or 81..84 | Four draw records each |
| Devices 8 and 9 | 74 or 85 | Fixed-function ProcessVertices |
| Device 8 | 75..93 | Shader handles, constants, streams, indices and program reads |
| Device 8 | 94..96 | Open, no patch handlers in the JS device |
| Device 9 | 86..114 | Declarations, FVF, shaders, constants, streams and indices |
| Device 9 | 115..117, 118 | Three INVALIDCALL patch stubs as in JS, CreateQuery |
| Ex | 119, 120 | Open, no convolution or ComposeRects handlers in the JS device |
| Ex | 121..128 | Present record, priority, vblank answer, residency count, latency and state |
| Ex | 129..133 | Ex surfaces, ResetEx and display |
| Chain 8 | 1..4 | Counts, Present record, GetBackBuffer |
| Chain 9 and Ex | 1..12 | chain9, Present record, external front pixels and clock |
| Block 9 | 1..5 | Counts, GetDevice, Capture and Apply |
| Query 9 | 1..7 | query9, external completion via counted9 |
| Shaders and declaration 9 | 1..4 | Counts, GetDevice and function or element bytes |
| Resources and levels | 1..6 | Counts, GetDevice, plain private data |
| Resources | 7..10 | Priority, PreLoad record and type where published |
| Buffers | 11..13 | Lock, Unlock and descriptor |
| Texture families 8 | 11..18 | LOD, levels, descriptors, views, locks and dirt |
| Texture families 9 | 11..21 | Same plus filter and generation record |
| Surfaces 8 and volume levels | 7..10 | Container, descriptor, Lock and Unlock |
| Surfaces 9 | 11..16 | Container, descriptor, Lock, Unlock and external DC association |

## Wave 10 · Shared submissions and old interfaces

All new calls are raw numeric exports in `engine.native`. A span below is
`low, high, residentBytes` in Cellar. Null is three zeroes. Object returns in
memory are DWORD generation numbers even when guest pointers are eight bytes.
Take the device and DD placements from the same run and join them before use.
The original immediate calls and packet signatures remain available.

### Legacy methods

- `old_root7(head,root,version,slot,outer,out)` uses a joined DD root. Versions
  1, 2 and 3 supply reference slots 1 and 2, Initialize where present and
  CreateLight, CreateMaterial and CreateViewport at slots 4..6 (5..7 on 1).
  Version 3 slot 10 takes the depth format index in outer, slot 11 answers
  EvictManagedTextures. Use `create7` and `make_root_buffer7` for creation.
- `descriptions7(head,id,version,slot,index,left,right)` on a device handles
  GetCaps with two sized descriptions of 172, 204 or 252 bytes. On a DD root
  it writes one EnumDevices result by index or accepts a 92-byte FindDevice
  search at left and sized result at right. Result sizes are 364, 428 and 524,
  including size, GUID and two descriptions. EnumDevices takes the version's
  size. No match returns DDERR_NOTFOUND. The slots are 3 and 7, plus one on 1.
- `old_device7(head,id,slot,a,b,c,data)` selects the creation table.
  `via7(head,id,version,slot,a,b,c,data)` also accepts an earlier published
  table. Slots include scene, matrix, light and render states, transforms,
  texture and render target, GetStats, SwapTextureHandles, GetDirect3D,
  viewport list and selection. EnumTextureFormats takes the index in a and
  returns DDSURFACEDESC on 1/2 or DDPIXELFORMAT on 3. Use `spheres7` for
  ComputeSphereVisibility and `make_buffer7` for CreateExecuteBuffer.
  GetRenderTarget hands back group 4 on 3 and group 1 on 2. GetTexture uses
  group 1. A Device2 depth target consumes one available creation-group
  reference on replacement even though the set returns INVALIDPIXELFORMAT.
  Until then Rust protects that reference from a competing Release.
- `old_object7(head,n,version,slot,a,b,data)` addresses an independent viewport,
  light or material. Slots 1/2 change public counts. Viewport 4/5 and 16/17
  take 44-byte structures. 8/9 use a material handle, 10/11 and 18/19 a surface.
  These getters return two words, number and valid. 13/14 attach or detach
  light a. NextLight and NextViewport take from and D3DNEXT in a,b. They
  and GetCurrentViewport add a caller reference. Removing a viewport leaves
  its data, background and list intact while it has owners. Device2 preserves
  the leaked selection count of JS. Light 4/5 accept 76 or 80 bytes. Material
  3/4 use 80 bytes, 5 takes a device in a and returns its handle. Add one
  to material slots on version 1. Final Release removes all material aliases.
- `old_texture7(head,n,version,slot,source,data)` uses DD identity for
  Texture1/2. Slot 3 on 2 takes a device and returns the shared texture handle.
  Slot 5 loads source with destination-key preservation and checks for a
  missing destination palette. Add one to those slots on version 1.
  DD Load uses the rounded byte width from the reference. A zero-byte FourCC
  transfer still changes uniqueness. Packed rows exceeding pitch are refused.
  VBs keep their creating root even when used on another joined device.
- `transform7(head,id,viewport,count,flags,descriptor,srcBytes,dstBytes,
  homogeneousBytes,offscreen)` implements viewport slot 6. D3DTRANSFORMDATA
  occupies 52/80 bytes, including mapped guest pointers. Strides must cover
  32 bytes. Clipping writes one 16-byte homogeneous result per point and
  intersects the six plane bits. Outside points retain the destination tail.
  Inside and unclipped points carry the last four source words unchanged.
  The optional offscreen output, descriptor and arrays must be disjoint.
- `viewport_clear7(head,id,viewport,slot,count,flags,argb,zBits,stencil,
  rects,resident,out)` handles Clear (12) and Clear2 (20). Null or zero
  rectangles succeed without a packet. Clear uses the material's diffuse ARGB.
  When both DD depth pictures exist, it copies intersecting rows, clips to
  the viewport, and removes that bit from the remaining clear. The packet
  includes both pictures before the copy. A zero remaining mask schedules
  only the copy. CPU copies require equal byte widths and current CPU pixels.

### Draw values

`complete7(head,id,slot,a,b,c,x,y,z,vertices,indices,resident,out)` uses
actual method slots. `complete_as7` inserts the published version after id.
A zero version selects the creation table. The image grant resident applies
to each participating allocation. For split per-level grants use W9
`record7` or `load_granted7`. All independent outputs must be disjoint.

- Device7 10 uses count, flags, colour, depth bits, stencil and rects in vertices.
  Draws use type, FVF or VB number, start, vertex count, index count, flags.
  Slots 25/26, 29/30 and 31/32 are packed, strided and VB pairs. Device3
  uses 28/29, 32/33 and 34/35. Device2 29/30 takes vertex type 1..3.
  VB vertices must name the registered base. Device3 indexed VB uses all vertices.
- Device3 16..19 (17..20 on 2) build an immediate primitive using the grant
  in out. Begin takes type, format, flags in a,b,z. BeginIndexed also takes
  vertices and x. Vertex reads vertices and Index takes a. End at 20/21
  consumes the current builder named in vertices. Supply its full used length.
- Each packet starts with 20 words. They are 0x44370002, bytes, device,
  slot, geometry offset in bytes, state words, light count, image count,
  target, eight stage IDs, depth, background depth and creation version.
  State through POWER7 follows, then 29 words per active light and W9 images
  with packet-relative byte offsets. The tail has the existing 20-byte draw
  or 48-byte clear header and its data. Image-only standalone registrations
  without backing contribute shape and identity. They contain no pixel bytes.
- Device1 slot 8 uses execute buffer a, viewport b and the exact storage
  grant in vertices. A 16-byte header gives total bytes low/high, draw count
  and workspace vertex count. After those 32-byte transformed vertices comes
  one full packet per draw, in instruction order. Each captures state at that
  instruction. A guest execution error can commit an earlier prefix and return
  DDERR_INVALIDPARAMS. A storage shortage commits nothing.

### Receipt protocol

Provide optional `receipts: { epoch, count, payload }` to the cold factory,
or call `receipts(head,epoch,count,payload,storage)` once. The cold placement
is named `dqueue` and returned at disposal. Raw storage remains caller-owned
and reserved for the arena lifetime. Use a fresh nonzero epoch for each arena.
`receipt_bytes(count,payload)` is zero for invalid limits. Otherwise it returns
count × (192 + payload), with 1..64 slots, positive payload and a total of at
most 0x3fffffff bytes. Registration consumes one interval. The engine is the
sole writer and serializes these calls, including completion. There is no
cross-thread synchronization primitive here.

`submit(head,epoch,sequence,id,kind,slot,a,b,c,x,y,z,stride,format,current,
vertices,indices,resident,scratch)` takes the next sequence starting at 1.
All versions share it. A full queue returns E_OUTOFMEMORY. There is no wrap
past 0xffffffff. Scratch is a disjoint, writable span for one encoder result,
limited by payload. A NEED_BYTES answer larger than the fixed payload for
the output requires a larger setup. The entry invokes the actual Rust method,
copies the value packet to private storage, records holds and publishes the
sequence last. No caller-supplied encoded commands are accepted. Structural
refusal, short spans, wrong order and stale IDs leave the cursor unchanged.
A successful no-op emits nothing. Guest replies include counts and HRESULTs.
Invalid UP and first mixed-shader refusal retain their JS binding effects.

| Kind | Slot and arguments | Work |
| --- | --- | --- |
| 1 | record89 arguments after slot | Draw, Clear, Present or PresentEx |
| 2 | upload89 op 1, 9 or 16, a number, b revision | Upload, PreLoad or mip generation |
| 3 | 34, src/face/level, dst/face/level, filter in stride, two RECT spans | StretchRect |
| 4 | 6, query a, Issue flags b | Begin or end a measurement |
| 5 | complete7 arguments, optional published version in format | Draw, clear, End or Execute |
| 6 | 12/20, viewport, count, flags, colour, depth, stencil, rects in vertices | Viewport clear |
| 7 | 30 on 8, 33 on 9, 4 on chain 9, destination/face/level, chain in x for 4 | Front pixels |
| 8 | DD root as id, caller's method slot, surface a and storage epoch b | Retain one DD picture |
| 9 | 10..12, 18 on 8, 21 on 9 or Ex 124 | Cursor, gamma or vblank work |
| 10 | 2, object a or zero for device | D3D8/9 public Release and child IDs |
| 11 | 43, 5 or 6, dst/src IDs then their DD epochs, point and rect for 43 | Load and retain mips |
| 12 | 28/29/74 on 8 or 30/31/32/35/85 on 9 | CPU copy, fill or ProcessVertices |
| 13 | Resource Unlock slot, number, face, level, view, expected revision | Finish a CPU write |
| 14 | Binding setter, scalars in state8 or state9 order | Old and new numbers and counts |

Kind 3 runs the CPU effects of the direct method where applicable and records
the two pre-copy items. Kind 7 validates the destination before scheduling.
Kind 8 snapshots the current picture after the caller's DD operation. It
does not run that operation. Kind 9 uses state slots' scalar order and takes
a ramp in vertices. Its payload is slot, bytes, reply, a through y (ShowCursor
uses the resulting visibility for a), then ramp or cursor image if applicable.
Kind 10 writes number, bytes, remaining count, kind, binding count, active,
share key, child count and child IDs. The device form lists its implicit chain,
back buffers and optional depth. Kind 11 writes 0x44440004, bytes, dst, src,
their epochs and the resulting destination images. The point and rect spans
are vertices and indices. A texture Load uses two null spans.

Kind 12 uses source, face, level, destination, face, level for CopyRects,
UpdateSurface and GetRenderTargetData. CopyRects takes count in stride.
Rectangles and points use vertices and indices. UpdateTexture takes only
source and destination in a and x. ColorFill takes destination, face, level,
ARGB and a rectangle in vertices. ProcessVertices takes start, destination
index, count, destination VB, output declaration or zero, flags. Its packet
space doubles as scratch for overlapping streams. These are CPU operations
and require current CPU data. The destination must be unlocked.

Kind 13 uses slots 12 on buffers, 10 on D3D8 images and volume views, 14
on D3D9 surfaces, 17/20 on textures. View is 1 for a texture's surface or
volume level. Use the revision from upload89 op 0. No other level may
remain locked. A nested buffer unlock or an unlock that leaves the revision
unchanged emits nothing. Kinds 12 and 13 store magic 0x44390002, length,
slot, destination number, prior revision, a through z and stride in twelve
words, then one complete resulting item using the W9 layout. This is a
snapshot of CPU results. It does not mark the resource uploaded.

Kind 14 covers D3D8 slots 31, 61, 83, 85 and D3D9 slots 37, 39, 65, 87,
89, 92, 100, 104 and 107. Use x for the D3D9 stream stride. The first ten
words are slot, bytes, pending-block flag, transition count and a,b,c,x,y,z.
Each transition is old number, new number, then references, binding holds
and active bit for each, sampled after the setter. D3D8 SetRenderTarget
returns two transitions, colour then depth. Both generations stay reserved
until confirmation, including the last unbind at public count zero.

`receipt(head,epoch,sequence,id,out)` copies an outstanding packet any number
of times. A null span requests the size. Sequence zero writes six DWORDs,
epoch, issued, confirmed, last result, low and high. `retained` with the same
positive sequence arguments lists the distinct protected object and DD numbers
after a count word. Object numbers precede DD numbers in row order. Device
and parent are in the envelope. Holds prevent row reuse and leave public
counts alone. The payload owns its bytes after unbind, reuse of guest storage,
reset or destruction. Never mutate the private queue or share scratch with it.

The envelope is 48 DWORDs. Words 0..11 are 0x44520001, total bytes, epoch,
sequence, id, creation version (0 for DD), root, kind, slot, reply, 192, a.
Word 17 selects the table. The original packet starts at byte 192 and keeps
its own offset origin. For Present, words 12..16 give chain ID, present count,
rotation by one, buffer count and shown. The ordered IDs begin at word 18.
Only an implicit multi-buffer chain rotates contents. Identities stay fixed.
An occluded Ex Present counts on the implicit chain. Additional chains count
synchronous success only. Rust has no asynchronous JS promise path.
An additional D3D8 chain now stores its own parameters like D3D9. Query
words 12..13 give measurement and state. Its payload is number, bytes, type,
flags, state and measurement. DD picture payload starts with 0x44440003 and
length, followed by one image.

`confirm(head,epoch,sequence,id,result,low,high)` consumes the oldest pending
sequence exactly once. It saves the numeric reply and drops that slot's holds.
Successful counted query completion applies only to its still-live measurement.
An obsolete reply retires in order without answering a newer END. A successful
front read instead requires `confirm_pixels(head,epoch,sequence,id,width,height,
pixels,resident)`. It checks destination revision and lock state before using
`front_pixels`. A short grant preserves the request. A nonzero result through
ordinary confirm explicitly cancels it. Only the last completion is exposed by
the zero-sequence cursor. Copy it before confirming the following submission.

## Gates

`receipt.itest.js` uses a 1 MiB frame and the same three-slot queue at both
widths. On memory64 the queue, storage, transform pointers and both packet
copies are above 4 GiB. It publishes the actual legacy tables through
`processAt`, compares caps, list references, light data, background, clear
colour, immediate statistics, Texture2 Load and seeded TransformVertices.
It compares two distinct Execute draws with the live JS device, uses a VB
from another DD root and continues the same sequence on D3D8 and D3D9.
It compares Present, UP input, additional-chain count, gamma and release,
reissued queries with an injected counting service, and pixel writes with
`writeFrontBuffer`. A LockRect, UnlockRect, UpdateSurface and partial
ColorFill sequence compares pitches, pointers, guest pixels and three
independently retained revisions. SetTexture, Release and unbind check
three successive lifetimes for one ID. The real GPU read is external. Retry checks include
the device arena, DD placement, scratch, input, output and queue. Generate
fresh device bytes for both widths before running this gate. No backend
or runtime switch is needed.

Two targeted mutations should fail this gate. In transform7 replace
`all &= planes` with `all |= planes`. In submit force Present word 14
to zero on an implicit two-buffer chain. The first changes the guest
offscreen DWORD. The second loses the required rotation in the receipt.

`wave.itest.js` is separate from all earlier gates. It uses `world` and real Cellar
at both widths with a 256 KiB frame at the end of the reached 4 GiB reservation
on memory64. It compares seeded palettes, in-place ProcessVertices, locks and
StretchRect with the JS devices. It checks chain navigation, sharing, stale
revisions, private bytes, DC exclusion, eager Reset, Win32 padding, DD lifetimes,
cross-device VB use and packet isolation. Short grants are repeated against
snapshots of both arenas and the frame. The compressed gate compares aligned
CopyRects HRESULTs with JS. It uses encoded block expectations and canaries
for bytes because the JS whole-copy length exceeds storage. LockRect and
LockBox comparisons cover both D3D8 and D3D9. DrawPrimitiveUP packets are
checked on both versions, including D3D8 scene transitions. The gate checks
slot 5 with feature 16 set and clear and repeated D3D9 cube unlocks before
and after upload. The joined cases compare per-interface counts against
`ddraw/objects.js` and `d3d7/device.js` with two devices and explicit Surface7
references. They also create a VB without a device and drop the public root
before the VB.
Two expected failures are using pixel rows for the DXT1 move in `rects8` and
removing the epoch comparison in `image_record7` after same-address Restore.
Regenerate the two device modules centrally before running. The generated
file has not been changed or tested for this wave.

The separate wave 8 gate `ddraw.itest.js` requires regenerated `PARTS.d3dDevice`
bytes and the workspace preload. It uses real Cellar memory32 and memory64, with
both guest widths on memory64 and nonzero high words. It compares objects.js,
structs.js and blit.js, including seeded creation, flip and pixel programs. It
checks bytes around descriptors and every pixel allocation, nested locks, palette
snapshots, partial DXT blocks, stale IDs, aliases, capacity and interrupted grants.
Directed block cases check DXT1 with zero or one contributing texel, a flat DXT5
colour whose endpoint fit is singular, and mirrored sampling into a single pixel.
Keep the integer divisors positive in `endpoints`, `refine` and `sample`. A panic
path can retain source locations in the wasm data section even for valid blits.
The BGR24 cases use nine pixel bytes per row and distinct padding on each row.
Blt and BltFast refuse a three-byte destination with DDERR_UNSUPPORTED, including
an out-of-bounds source RECT. Both convert unkeyed BGR24 input to RGB565 and ARGB32.
The gate compares complete rows and checks selected encoded colors independently.
Ordinary creation rejects a negative pitch both as a signed JS value and through
the packed generation 4 and 7 descriptors. SetSurfaceDesc also rejects it. For the
opt-in extension the oracle reverses complete guarded rows before and after JS.
Two mutations expected to fail are changing the inclusive upper bound in `keyed`
to strict less-than and replacing `change(p, get(slot + 4) == 0)` in Unlock with
`change(p, true)`. No build, test or mutation run here.

`guest.itest.js` keeps x86 and x64 owners live in one real memory64 run. It compares
the x86 D3D9 seam's creation, reset and swap-chain structures with high Cellar
destinations, including 15, 16 and 32 bytes offered for GetCreationParameters.
It checks D3D7, 8 and 9 locks, adjacent outputs, nulls, retries, preserved padding,
mapped and unmapped high backing, and the final addressable x86 byte.
The new `seven.itest.js` cases share one JS texture handle table across versions
and check cross-device reads and writes, release, material aliases, deletion,
counter continuity and all three unlocked VB state words after ProcessVertices.

The separate wave 7 gate `seven.itest.js` needs fresh `PARTS.d3dDevice` bytes for
both widths, the workspace preload and serialized execution as below. The checkout
retains the previous generated bytes. No local build or gate run for this wave.
The gate uses real Cellar memory32 and memory64 with split high addresses, a caps
record crossing 4 GiB, a 4 GiB level shortage without reading its pixels, the D3D7
seam, process.js and legacy executeBuffer. It compares seeded vertex frames, the
transformed array and per-draw bytes, HRESULTs, structure contents, status, statistics
and guards. Refusals repeat against copies of the arena and external frame.
Changing the degenerate depth range in `project7` from 0.001 to 1 should change z
bytes. Advancing a taken branch from `at + 4` instead of `at` in `execute7` should
change the seeded commands or their resulting state. Neither mutation was run here.

The separate wave 6 gate `eight.itest.js` uses real Cellar memory32 and memory64,
including nonzero high words and a ramp crossing 4 GiB. It publishes the D3D8 JS device
through the guest seam, uses seeded format, stage, block, register and lock programs,
and checks responses, guarded outputs, backing bytes and reference counts. Numeric
IDs replace interface pointers. Successful image locks compare displacements and
padding, refused locks compare packed bytes. A separate DirtyLevels oracle checks
upload state. Shortages and unsafe aliases are repeated against arena and frame copies.
The CopyRects cases check both downward moves on a 4 by 4 A8R8G8B8 surface, horizontal
overlap, locked sources, invalid later rectangles, distinct grants and cube copies
between faces and levels. DXT1 checks refusal and unchanged storage without executing
the unsafe JS CopyRects transfer. Separate UpdateTexture comparisons cover DXT1 and
DXT5 with a partial dirty rectangle, a second mip and a format mismatch.
Run this gate separately after central byte generation, with the same workspace preload
and serialization as the earlier gates. This wave has not been built or run here.

Two mutations expected to fail this gate are removing `(clears && !within)` in
`lock_image` (the managed cube accepts a rectangle ending at x=9 on an 8-wide face)
and removing `get(row + RECORDING) == 0` from the vertex constant reload guard in
`shader_state8` (the recorded bind overwrites c3 before EndStateBlock).

For CopyRects, replacing the contiguous branch with the row loop repeats source row
zero in the full-width downward copy. Reversing the row loop preserves the original
second and third source rows in the three-pixel copy. Both mutations should fail.

`device.itest.js` compares the real D3D9 device on all 520 state cells and interleaved seeded
programs. A one-slot pool exercises 65,537 block creations, stale IDs, overlap and End retry.
The count tests seed the actual JS and Rust counters just before ULONG boundaries.
`abi.itest.js` checks the source digest, imports, bounds, placement reuse and hot allocation.
`fixed.itest.js` compares the new families with the real device and seam codecs, including
nonfinite values, sparse masks and interleaved seeded programs. Each pointer method is also
run with zero bytes and one byte short, then retried against a direct call in another arena.
`program.itest.js` runs real JS devices, declarations, shaders, buffers, textures and
blocks, comparing complete register banks, returned bytes, public counts, holds and
identity across seeded programs and plain and Ex resets. It repeatedly replaces a shader
beside a live declaration, checking both payloads and stale IDs across more than a full
store of allocations. It checks fullscreen refusal during loss and teardown by the last
saved block. `binding-spans.itest.js` compares
retries against a second placement and covers aliases, damaged live and saved bindings,
frequencies, duplicate holds, stale IDs, a full shader store and a full block pool.
Both widths use shared Cellar runs.
The wide cases use unaligned addresses above 4 GiB and ranges crossing that boundary.

`resources.itest.js` is a separate gate against headless D3D9 and real D3D8 buffers.
Seeded sequences compare answers, output bytes including padding, addresses relative
to the allocation, dirty state, reference counts and complete guest storage. Short
prefixes are repeated against snapshots of the arena and frame before retry. The
wide tight L8 case starts 17 bytes below 4 GiB and returns a pointer above it.
The `aliases` program covers invalid pools, caller memory, two owners, one-byte
overlaps, exact adjacency and reuse. `locks` compares refusals through both views,
the still-held box or rectangle and the dirt after a second unlock. `generation`
separates the JS no-ops from methods that the renderer replaces. The latter must
fail loudly twice without changing the arena or the guest frame.
Two mutations to try independently in the central build are removing the front-slice
term in `lock_image` (the 8 by 4 by 3 box in `refusal`) and replacing NOOVERWRITE
with DISCARD in the nested write union (the span [4, 35) in `buffers`).

`state.itest.js` creates both interfaces through the real vtables and D3D9 seam.
Each side has a guarded guest frame. COM pointers are paired by object identity
with wasm numbers and view triples. Other calls compare unsigned results and full
packed frames, including untouched padding. The adapter, validation, palette and
query programs include seeded inputs. A second adapter profile changes the PCI and
driver fields, budget, gamma, shader versions, point, plane and volume limits and
depth formats. It exercises a refused fullscreen size, a successful mode change and
restoring the window, including the display's gamma callback. Raster samples straddle
scan line and frame boundaries. Targets compare all viewport and scissor words after
slots 1..3, 0 and repeated 0, release and reacquire implicit surfaces, bind a texture
mip and damage a target ID. Reset runs through loss, public implicit references,
scene and recording transitions, GetContainer and Ex retention. Container tests
check each owner and balance the returned reference. Ex creation checks early and
late refusals with usage 1 and unknown formats. On memory64 a late refusal clears
eight guest bytes and four engine bytes. Cursor checks moves, visibility, absent service, screen
edges and reuse of a released 8 by 8 target whose charge falls to zero. The palette
gate fills the table, refuses a new key and replaces an old one. Event and occlusion
queries survive a reset between Issue and GetData.
Shortages and invalid ranges are repeated against snapshots of the frame and arena.
The wide gamma output crosses 4 GiB. Pending count completion uses synthetic engine
observations after comparison with the two real headless query paths.

Two independent mutations for this gate are changing the last argument of
`whole_target` in `set_view` to true (the target 0 viewport retains the wrong depth
words) and stopping the filter loop of `validate9` before sampler 7 (the disabled
colour stage case would report success and overwrite the passes DWORD).

For the lifetime regression, remove the `role != 5` guard around `rebind` in
`set_view`. The 8 by 8 target would show one hold and leave only 255 MiB available
after release. For the Ex output regression, replace `bad_usage && slot != 130`
with `bad_usage` in the early check in `make_resource`. Slot 130 would skip its
four-byte request and fail to clear the output on retry.

Regenerate both widths centrally before the gates. The digest covers only `lib.rs`.
Schedule one test at a time across both machines, outside measurement periods.
Include Node 24 memory32 with `--no-liftoff` to exercise optimized Capture, Apply and
Release as well as the normal tiered runs.

```sh
d3d_check() {
    while [ -e /tmp/bottlify-measure ]; do sleep 15; done; nice -n 19 flock /tmp/bottlify-heavy "$@"
}
dir=modules/core/src/layers/graphics/d3d-device-rust
d3d_check env CARGO_NET_OFFLINE=true TMPDIR="$PWD/$dir" node --input-type=module -e '
    import { PARTS, buildPart } from "./modules/core/scripts/build-rust-bytes.mjs";
    import { writeFileSync } from "node:fs";
    const part = PARTS.d3dDevice;
    writeFileSync("modules/core/src/" + part.target, buildPart(part));
'
d3d_check node --import ./modules/cork/src/testing/workspace.preload.js --test \
    --test-concurrency=1 --test-isolation=none "$dir"/*.itest.js
d3d_check node_modules/.bin/eslint --max-warnings 0 "$dir"
```

## Differences and limits

- The placement format changed. Reopen with matching bytes. Earlier exported signatures
  and identity-only objects remain available. No JS reference or activation path changed.
- A body uses one contiguous external allocation, including all volume levels and any
  spares. JS can allocate volume levels and spares separately. Explicit images have
  storage, including unexposed NULL targets and default textures normally sent straight
  from a source. ATI reserves through the farthest block end, which can exceed the
  JS allocation on narrow odd chains. The JS lock offsets remain the same.
- D3D8/9 limit per allocation or readback is 0x3fffffff bytes. Image widths are at most
  0x03ffffff. Flat chains are capped at 32 levels. Positive buffer lengths only,
  including for the D3D8 mode. Rust rejects unknown pools even where JS checks
  only individual forbidden values. The engine entry
  requires lock outputs even where the JS seam can replay with no output. It refuses
  aliasing arguments and pointers into another level or outside the allocation.
- Card words update the identifier only. Set driver formats through `limits9`.
  Limits outside that entry, including texture dimensions, anisotropy, light and
  stage counts, retain the reference defaults. The display owner supplies modes,
  observed size, integer Hz and budget.
  GetAvailableTextureMem charges explicit default-pool bodies, excluding implicit storage.
  Target reads assume the caller has supplied current guest bytes. A readback source
  is separate, never packed over itself as JS may do. GPU-only operations remain off.
- Every D3D8/9 resource number belongs to one device. Bindings, views and both endpoints
  of a transfer must belong to the calling device. The interval table covers every
  device in this arena. Separate engine placements cannot see one another's tables.
  Their caller must provide disjoint storage.
- The cursor keeps a historical view number where JS keeps the surface object.
  The engine requires an image owned by this device. The cursor seam has no explicit
  foreign-device check. No bitmap notification, actual cursor or gamma service runs in Rust.
  Capacity is 64 distinct palette keys per device. A further key gives E_OUTOFMEMORY.
  The mode table holds 256 triples per arena. Object IDs are always DWORDs. Surface
  outputs add face and mip when needed, even for memory64 callers.
- Implicit surface creation reserves identities and shape. The original Create and
  Reset attach storage on demand. Use `reset_storage89` for eager allocation on Reset.
  W4 creation still preserves its output on invalid formats where the COM seam
  clears a pointer. The Ex output clear requires structurally valid storage options,
  depth and levels of one, and a valid range for any supplied capacity.
- Detached implicit surfaces with surviving references keep attached bytes here.
  The reference returns their storage on Reset and keeps the old JS objects.

## НЕ НАПИСАНО

- Process setup must supply the actual guest pointer size and backing mapping.
  No VM page lookup, discontiguous guest mappings, automatic mapping updates,
  allocation of low aliases, or integration with the COM and memory owners.
  The legacy namespace is shared within one placement only. Standalone
  normalized material op 23 takes a live device. Independent materials use
  old_object7 Release without that restriction.

- DirectDraw COM creation, IID mapping, identity and vtables, aggregation plumbing,
  callback enumeration, DD private data, guest routines and dispatch. No guest
  heap grant provider, page faults, pinning, write
  watch, freeing or return notifications. No decoding the guest DDBLTFX union,
  RGNDATA, COM pointer outputs or legacy pointer-based Unlock by the guest seam.
- DirectDraw window and focus management, cooperative level planning and arbitration,
  registry and desktop mode tracking, HWND client clipping, DC and DIB creation,
  gamma service, raster timing, presentation and frame pacing. No GPU format
  discovery, render-target readback, accelerated fills, depth or pixel watchers,
  automatic publication on Flip, Blt or BltFast, wait scheduling or activation.
  A picture receipt is explicit. No window implementation of SetCooperativeLevel,
  EnumDisplayModes callbacks, GetDeviceIdentifier, WaitForVerticalBlank,
  GetScanLine, GetVerticalBlankStatus or GetDC creation. No DD SetPrivateData,
  GetPrivateData, FreePrivateData, UpdateOverlay or UpdateOverlayZOrder service.
- IDirect3D7 root 0 COM identity, 3 EnumDevices strings and
  callbacks, 4..5 guest creation/publication, 6 EnumZBufferFormats callbacks and
  7 actual GPU eviction. Device 0 QueryInterface, 4 EnumTextureFormats callbacks
  and 7 GetDirect3D on standalone registrations. VB and execute
  buffer 0 QueryInterface, execute 8 Validate and 9 Optimize. No COM pointer lookup,
  guest method dispatch or binding of the raw exports to old or new interfaces.
- Old tables still require external COM identity, QueryInterface, pointer
  publication, allocation and callbacks for EnumDevices, EnumTextureFormats and
  EnumZBufferFormats. CreateDevice, CreateVertexBuffer and CreateExecuteBuffer
  use separate grants. Device1 Pick/GetPickRecords, Viewport LightElements and
  ExecuteBuffer Validate/Optimize have no handlers in the JS reference. Their
  declared guest slots return E_NOTIMPL. There is no invented lighting operation.
- TransformVertices refuses overlapping arrays and strides below 32. Device2
  SetRenderTarget with a depth target requires a spare reference. Full Execute
  refuses a TEXTUREHANDLE transition when the explicit stage-zero binding is
  its last reference. Background Clear cannot copy between incompatible pitches
  or units or convert depth formats. Standalone registrations cannot be mixed
  with DD in Load. Packed DD Load refuses an unsafe row width. No DD guest VB
  dispatch. Legacy normalized draw exports keep their original geometry format.
- D3D8 and 9 guest COM lookup and publication, QueryInterface, private IUnknown
  values, IID-dependent GetContainer results, aggregation, import binding, guest
  routines, dispatch, divergence reporting, shadow replacement and activation.
  A root must be registered and associated explicitly. No cross-process sharing,
  D3D10 interop, NT handles, GPU share synchronization or keyed mutex.
- D3D8 DrawRectPatch, DrawTriPatch, DeletePatch and Ex SetConvolutionMonoKernel
  and ComposeRects have no JS device implementations. D3D9 DrawRectPatch,
  DrawTriPatch and DeletePatch return INVALIDCALL as in the actual device. The old
  compressed CopyRects entry intentionally retains its refusal. Stale shaders
  restored by a block are readable but draw preparation refuses them. The JS
  headless device can accept a draw with no executable program. No guest shader
  interpreter, renderer shader compilation or full malformed instruction diagnosis.
  CPU processing accepts FVF-compatible layouts. It refuses fields crossing the
  stride and layouts outside the fixed-function decoder. The D3D7 math rounding
  differences also apply to 8 and 9.
- D3D8/9 platform work for SetCursorProperties, SetCursorPosition, ShowCursor,
  SetGammaRamp, WaitForVBlank, Present and PresentEx, HWND, focus and FPU
  handling, mode changes, pacing and GPU rotation. Measured dimensions
  and clock samples come from outside. No emergency allocations, automatic growth,
  automatic spares or buffer strip invalidation. Additional chain bytes survive
  through the last view or binding. JS can free them at final chain release.
  No present dirty-region or window dispatch. Release notifications cover
  explicit submissions, including last unbind via kind 14. Implicit retirement
  on Reset, block changes or final device teardown does not emit a separate
  notification per object.
- The records do not run GPU work. No GPU eviction, texture or view creation,
  hardware mip generation, asynchronous readback, depth transfer, target writeback,
  query submission, dynamic read tracking, renderer version tracking, completion
  fences, remote ring or GPU replay. Device8 GetFrontBuffer and Device9 and
  SwapChain9 GetFrontBufferData require external pixels. GetRenderTargetData
  and UpdateSurface, UpdateTexture, CopyRects, Lock, LockRect, LockBox and
  ProcessVertices have no autonomous GPU readback or automatic queue insertion.
  Use kind 12 or 13 for explicit CPU results and kind 2 for uploads. The caller must supply
  current CPU bytes for RAM copies, loads, locks and recorded inputs. Upload and
  draw records copy entire allocations and have no partial-stream transport.
  No graphics-side cache invalidation or command submission has been enabled.
