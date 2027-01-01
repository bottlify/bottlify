# Direct3D device state on the engine thread

Off by default. No runtime registration or change to the JavaScript device. Use one
`createD3DDevices(run, { devices, blocks, divergence })` from `device.js` per engine thread.
Both capacities must be positive. They reserve space up front for all live devices and their
shared block pool. `dispose()` returns the placement once and sets the public head to zero.
All numbers and views expire with it. Saved methods reject calls even if a new engine gets
the same place and numbers.

The cold entry links the appropriate width through `system/rust-module.js`. Rust's `bytes` sizes
the placement, `open` initializes its versioned header, and subsequent calls check that header.
The raw wasm entries take the placement's first **word** as their first argument. The JS entry
supplies that word. All state, recording masks, object numbers and counts live in that placement.
The engine thread alone may access it. A future graphics record must carry its own values.

## Calls

Pass i32 words except for the f32 point size. Results are unsigned HRESULTs at the JS entry,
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
combined capacity. With one of each the step is two. Layout 0x44334404 reserves bit 31
for bindable objects. A row retires before its generation would leave its range.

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

- `resource(id, kind, pool, lo, hi, ready)` issues the permanent number and first reference
  for the future resource creator. Use the D3DRTYPE values 3..5 for 2D, volume and cube
  textures, 6 for vertex buffers and 7 for index buffers. Pools are D3DPOOL 0..3. Managed
  is refused on Ex, scratch on buffers. This is the identity step of creation only. The
  backing store owner must validate its descriptor and secure storage before publication,
  use this number for its bytes, share a texture's count with its levels and keep storage
  through the last hold and any in-flight use. There is no JS count or resource body here.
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
survive either reset. This is the state transaction only. Surface creation and reservations
must be integrated before activation.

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

## НЕ НАПИСАНО

- Direct3D 7 and 8 method translation, defaults and recording rules. DirectDraw surfaces,
  palettes, blits, execution buffers and CPU vertex processing.
- D3D9 caps, ValidateDevice, remaining validity rules and device methods outside the table.
  Render target and depth surface changes, palettes, scenes, cursor, gamma and Ex methods.
- Resource descriptors and backing storage, shared level lifetimes, retirement notifications,
  locks, dirty regions, formats and mips. Reset surface allocation, implicit surface holds,
  display and window integration, memory pressure and the presentation chain.
- Growth beyond fixed table and payload capacities. Shader translation, mixed-device draw
  guards, declaration layouts for drawing, renderer version marks, draws, queries and presents.
- COM and guest address translation, device activation, command recording for the graphics
  thread and run report wiring.
