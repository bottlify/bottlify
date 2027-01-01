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

- `create(9, autoDepth, maxPointSize, lo, hi, width, height, planes, ready)` writes a device
  number. Pass the resolved back buffer extent and MaxUserClipPlanes. Defaults are 640 by 480
  and six planes. Zero extents and plane counts above 32 are refused.
- `device(id, slot, a, b, c, lo, hi, ready)` takes an IDirect3DDevice9 slot including IUnknown.
- `block(id, number, slot, lo, hi, ready)` takes the owner and an IDirect3DStateBlock9 slot.

The corresponding wasm entries are `create_sized`, `device_span` and `block_span`. The original
wasm `create`, `device` and `block` signatures still work with the defaults and resident bytes.
The table gives scalar arguments from `a` onward. A pointer argument always goes in `lo, hi`.
All structures use the D3D9 guest layout on both widths, input on Set or Multiply and output
on Get.

| Device slot | Method | Scalars in order | Memory argument |
| --- | --- | --- | --- |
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
| 66, 67 | Get, SetTextureStageState | stage, type, value on Set | DWORD on Get |
| 68, 69 | Get, SetSamplerState | sampler, type, value on Set | DWORD on Get |
| 75, 76 | Set, GetScissorRect | | RECT (16 bytes) |

Both interfaces take slots 1 and 2 for AddRef and Release. Block slots 3, 4 and 5 are
GetDevice (writes the retained device number), Capture and Apply. A block holds one device
reference until its own last Release. A repeated Release returns zero until the slot is reused.
Stale numbers after reuse, foreign owners and wrong-kind numbers return D3DERR_INVALIDCALL.
Counts wrap as ULONG. A wrap to zero on AddRef leaves the object alive. Rust distinguishes
counts that share bits with diagnostic codes through `count_result`.

Object numbers belong to one arena. In `number - 1` the low bits select a row, devices first,
then blocks. The generation step is the next power of two covering the combined capacity.
With one of each the step is two. A row retires when its next number would exceed UINT32_MAX.
API versions share this numbering. Add new row kinds after existing ranges and bump the
layout version when changing offsets or numbering. Existing arenas keep their original sizes.

`lo, hi` name the low and high halves of a **byte** address in the run's linear memory.
The caller supplies stable contiguous memory outside the placement, writable for outputs.
Object numbers occupy four bytes even on memory64 and go to the COM owner for wrapping.
Scalar state getters and GetLightEnable accept null and skip the store. A missing light still
fails. Structures and object outputs require a non-null address. A range past memory or
overlapping this arena is refused before any write. Unknown stage types on a valid stage
succeed without touching the result.

Omitting `ready` promises the complete argument is resident. Otherwise pass the available
prefix length in bytes. For a valid range with too few bytes Rust returns
`engine.needBytes + requiredLength` (wasm `need_bytes()` gives the base). This is a request
to the caller, separate from the HRESULT. Supply the entire range at the same address for
that object and repeat with the new length. No output, reference, recording or other state
changes on shortage. Only pointer methods can ask for bytes. Reference counts can take any
value, including these codes.

## Recording and defaults

Ordinary setters during recording change only the pending block. Even an equal Set names a cell.
Capture replaces values within the original mask. Apply touches only that mask. Predefined
blocks omit the displacement map sampler and DEBUGMONITORTOKEN. Explicit recordings can name
both. E_OUTOFMEMORY on a full pool leaves the output and recording untouched. Release a block
and retry End.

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

## Gates

`device.itest.js` compares the real D3D9 device on all 520 state cells and interleaved seeded
programs. A one-slot pool exercises 65,537 block creations, stale IDs, overlap and End retry.
The count tests seed the actual JS and Rust counters just before ULONG boundaries.
`abi.itest.js` checks the source digest, imports, bounds, placement reuse and hot allocation.
`fixed.itest.js` compares the new families with the real device and seam codecs, including
nonfinite values, sparse masks and interleaved seeded programs. Each pointer method is also
run with zero bytes and one byte short, then retried against a direct call in another arena.
The gates use shared Cellar runs. The wide run reads and writes unaligned structures above
4 GiB and a matrix spanning the boundary. From the repository root on the shared machine
use the measurement guard for each command.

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
    --test-concurrency=2 --test-isolation=none "$dir"/*.itest.js
d3d_check node_modules/.bin/eslint --max-warnings 0 "$dir"
```

## НЕ НАПИСАНО

- Direct3D 7 and 8 method translation, defaults and recording rules. DirectDraw surfaces,
  palettes, blits, execution buffers and CPU vertex processing.
- All other D3D9 device methods and state, including reset, render target changes and their
  viewport and scissor effects, caps, validation, shaders, constants, streams, declaration,
  textures, resource references and their corresponding state block fields.
- Growth beyond the fixed sparse table capacities. Renderer version marks and draw preparation.
- Resources, locks, dirty regions, formats and mips. Drawing, queries and presentation.
- COM and guest address translation, device activation, command recording for the graphics
  thread and run report wiring.
