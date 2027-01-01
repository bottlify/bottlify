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
accepts either signed or unsigned words for scalar state. Trailing arguments default to zero.

- `create(9, autoDepth, maxPointSize, lo, hi)` initializes a device and writes its number.
- `device(id, slot, a, b, c, lo, hi)` takes an IDirect3DDevice9 slot including IUnknown.
- `block(id, number, slot, lo, hi)` takes the owning device and an IDirect3DStateBlock9 slot.

| Device slot | Method | Inputs in order | Output |
| --- | --- | --- | --- |
| 57, 58 | Set, GetRenderState | state, value on Set | DWORD on Get |
| 59 | CreateStateBlock | ALL 1, PIXELSTATE 2, VERTEXSTATE 3 | block number |
| 60, 61 | Begin, EndStateBlock | | block number on End |
| 66, 67 | Get, SetTextureStageState | stage, type, value on Set | DWORD on Get |
| 68, 69 | Get, SetSamplerState | sampler, type, value on Set | DWORD on Get |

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
The caller supplies writable, mapped memory outside the placement. Each output is four bytes
even on memory64. Object numbers go to the COM owner's result space for wrapping. They are
not guest interface pointers. State getters accept null and skip the store as the seam does.
Object outputs must be non-null. A range past memory or overlapping this arena is refused
before any write. Unknown stage types on a valid stage succeed without touching the result.

Recording changes only the pending block. Even a Set equal to the live value names the cell.
Capture replaces values within the original mask. Apply touches only that mask. Predefined
blocks omit the displacement map sampler and DEBUGMONITORTOKEN. Explicit recordings can name
both. E_OUTOFMEMORY on a full pool leaves the output and recording untouched. Release a block
and retry End. No operation here needs external bytes, GPU work or a JS fallback.

An unsupported version or slot returns E_NOTIMPL in wasm. The JS entry reports a loss through
`divergence` when supplied and throws. A wrong layout is a fatal error.

## Gates

`device.itest.js` compares the real D3D9 device on all 520 state cells and interleaved seeded
programs. A one-slot pool exercises 65,537 block creations, stale IDs, overlap and End retry.
The count tests seed the actual JS and Rust counters just before ULONG boundaries.
`abi.itest.js` checks the source digest, imports, bounds, placement reuse and hot allocation.
Both use shared Cellar runs. The wide run reaches a result above 4 GiB.
Build with `node modules/core/scripts/build-rust-bytes.mjs --changed`. Run the folder's
`*.itest.js` with the cork workspace preload and Node's test runner.

## НЕ НАПИСАНО

- Direct3D 7 and 8 method translation, defaults and recording rules. DirectDraw surfaces,
  palettes, blits, execution buffers and CPU vertex processing.
- All other D3D9 device methods and state, including reset, caps, validation, transforms,
  lights, materials, viewport, clip and scissor, shaders, constants, streams, declaration,
  textures, resource references and their corresponding state block fields.
- Resources, locks, dirty regions, formats and mips. Drawing, queries and presentation.
- COM and guest address translation, device activation, command recording for the graphics
  thread and run report wiring.
