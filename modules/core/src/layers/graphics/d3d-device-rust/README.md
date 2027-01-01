# Direct3D device state on the engine thread

Off by default. No runtime registration or change to the JavaScript device. Use one
`createD3DDevices(run, { devices, blocks, divergence })` from `device.js` per engine thread.
Both capacities must be positive. They reserve space up front for all live devices and their
shared block pool. `dispose()` returns the placement once and sets the public head to zero.
All numbers and views expire with it. Saved methods reject calls even if a new engine gets
the same place and numbers. This guard applies to the bound methods. Raw imports require
the current head and must be disconnected before disposal.

The cold entry links the appropriate width through `system/rust-module.js`. Rust's `bytes` sizes
the placement, `open` initializes its versioned header, and subsequent calls check that header.
The raw wasm entries take the placement's first **word** as their first argument. The JS entry
supplies that word. All state, recording masks, object numbers and counts live in that placement.
The engine thread alone may access it. A future graphics record must carry its own values.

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
combined capacity. With one of each the step is two. Layout 0x44334407 reserves bit 31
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

The arena owns IDs and both counts. It has 4096 object rows shared by devices. Bits 0..11
select the row. Bits 12..30 are its generation. Zero unbinds. An ID has one device and one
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
system memory. Both return E_NOTIMPL in wasm, preserve storage and state, and raise
an unsupported-call error through the JS entry. PreLoad otherwise does nothing.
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
surface, a standalone surface or a volume. A render target must be lockable, a depth
stencil never is. A default-pool texture requires DYNAMIC except for ATI1 and ATI2.
The D3D8 cube option `strictFaces` is absent from D3D9. Its malformed rectangle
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
according to memory width. The caller supplies measured dimensions for zero extents and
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
| 5 | EvictManagedResources | Headless success, no upload cache |
| 7 | GetDeviceCaps | 304 bytes, including shader limits and device type |
| 8 | GetDisplayMode | Chain 0, 16 bytes |
| 9 | GetCreationParameters | 16 or 24 bytes, signed HWND extension, padding preserved |
| 10 | SetCursorProperties | Hot x, y, view. A8R8G8B8, powers of two within display |
| 11 | SetCursorPosition | x, y, observed, old x, old y. Optional POINT for a move |
| 12 | ShowCursor | BOOL, returns previous visibility |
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

## Gates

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
- Limit per allocation or readback is 0x3fffffff bytes. Image widths are at most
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
- Every resource number belongs to one device. Bindings, views and both endpoints
  of a transfer must belong to the calling device. The interval table covers every
  device in this arena. Separate engine placements cannot see one another's tables.
  Their caller must provide disjoint storage.
- The cursor keeps a historical view number where JS keeps the surface object.
  The engine requires an image owned by this device. The cursor seam has no explicit
  foreign-device check. No bitmap notification, actual cursor or gamma service runs in Rust.
  Capacity is 64 distinct palette keys per device. A further key gives E_OUTOFMEMORY.
  The mode table holds 256 triples per arena. Object IDs are always DWORDs. Surface
  outputs add face and mip when needed, even for memory64 callers.
- Implicit surface creation reserves identities and shape. Storage is attached on
  demand, so a failed pixel allocation is observed separately from Create or Reset.
  W4 creation still preserves its output on invalid formats where the COM seam
  clears a pointer. The Ex output clear requires structurally valid storage options,
  depth and levels of one, and a valid range for any supplied capacity.
- Detached implicit surfaces with surviving references keep attached bytes here.
  The reference returns their storage on Reset and keeps the old JS objects.

## НЕ НАПИСАНО

- Direct3D 7 and 8 method translation, defaults and recording rules, including D3D8
  strict cube faces. DirectDraw surfaces, palettes, blits, execution buffers and CPU
  vertex processing.
- D3D9 and 9Ex root slots 0..2 and device 0 and 6 require COM identity, publication
  and root lifetime. Slot 13 CreateAdditionalSwapChain is outstanding. Device 17 and
  121 and chain 3 lack renderer presents, flip, pacing and window effects. Chain 4
  GetFrontBufferData lacks a renderer. Device 5 lacks managed GPU eviction. Device
  19 and chain 6 use the separate clock entry. Slot 124 has no display wait.
- Device 34 StretchRect, 43 Clear, 81..85 draw calls and ProcessVertices, 115..117
  DrawRectPatch, DrawTriPatch and DeletePatch, Ex 119 SetConvolutionMonoKernel
  and 120 ComposeRects. Drawing, mixed-device draw guards and renderer version marks.
- COM slot 0 on child interfaces, publication of view triples, IID lookup, private
  data, GetDC and ReleaseDC. Eager Reset storage and memory pressure. Shared handles,
  cross-device resource access, copies, synchronization and shared lifetime tracking.
- Renderer PreLoad uploads, hidden mip generation, surface stretching, GPU conversion,
  asynchronous readback and target writeback. Upload notifications for locks and dirt,
  including forgiven unlocks, buffer strip invalidation and divergence reporting.
  Storage in flight needs command records, completion fences, automatic rename
  scheduling and retirement callbacks. Display, windows and the presentation chain.
- Growth beyond fixed table and payload capacities. Shader translation and declaration
  layouts for drawing. Renderer query submission, polling and completion transport.
- COM and guest address translation, device activation, command recording for the graphics
  thread and run report wiring.
