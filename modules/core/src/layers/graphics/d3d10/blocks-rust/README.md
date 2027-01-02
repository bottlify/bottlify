# D3D10 and D3D11 texture conversions

Off by default. No renderer imports this entry yet. The owner selects the subsystem once.
There is no JavaScript conversion path in this module.

## Calling it

Call `createBlocks(run, onUnsupported)` from [blocks.js](blocks.js) once per graphics thread.
It loads the build for the run's shared memory through `system/rust-module.js` and places
one private room with `run.place`, sized by Rust. Call `release()` after the last conversion.
It returns the room exactly once. Further releases do nothing. Even a saved `convert`
function returns -3 without accessing memory after release, including when a new decoder
occupies the same room.

The decoder accepts a typed numeric DXGI format. It expands BC1, BC2, BC3 and BC7 including
their sRGB variants, signed and unsigned BC4, BC5 and BC6H, and A8. It also converts in both
directions for RGB32 float, uint and sint and for R16, RG16 and RGBA16 UNORM and SNORM.
sRGB keeps the encoded bytes. Reserved BC7 modes produce zero, reserved BC6H modes produce
black with half-float alpha 1. The source remains in the caller's layout.

```js
const answer = decoder.convert(format, reverse, width, height,
    srcLo, srcHi, srcLength, srcPitch, dstLo, dstHi, dstLength, dstPitch);
```

All arguments are unsigned 32-bit words. Rust's `convert` export takes `decoder.word` first,
the index of the room's first 32-bit word. The JS entry supplies it. Rust owns the layout
and version tag. The room holds the endpoint scratch and BC6H/7 partition and fix-up tables.
The build rejects data segments and imported stack pointers.

- `reverse` is 0 for upload, 1 for readback. Width and height count texels.
- Each address is a **byte** offset into the shared memory, low word first. The high word is
  zero on memory32. A zero address is allowed only with zero length. No alignment is required.
- Pitches are in bytes per row, per block row on the compressed side. Zero means tight.
  Partial edge blocks need all their source bytes. Padding after the last row is optional.
  No destination padding is written. An empty shape succeeds with valid spans.
- Lend the complete source and destination exclusively for the call. Neither declared span
  may overlap the other or the room. Rust checks bounds in linear memory. The owner must
  keep the places live and ensure they belong to the caller.
- `programTexelBytes(format)` is zero for blocks. `blockBytes(format)` is zero for plain
  texels. `convertedTexelBytes(format)` gives the sampled texel size. All return zero for
  unsupported formats.

| Answer | Meaning |
| --- | --- |
| 0 | Complete |
| 1 | Need source bytes |
| 2 | Need destination room |
| -1 | Unsupported format or direction, returned only when the hook returns |
| -2 | Invalid span, overlap, pitch or arithmetic overflow |
| -3 | Released decoder, invalid room or wrong layout |

For an unsupported conversion, the entry calls the optional `onUnsupported(format, reverse)`
once. Without a hook it throws an error identifying the DXGI format and direction.
No other result calls the hook. Treat negative results as terminal for that call.

Only success can change memory. For 1 or 2, obtain the total needed with
`decoder.required(format, sampled, width, height, pitch)` for the indicated side.
Use `sampled = reverse` for source and `1 - reverse` for destination. Supply the missing
bytes and repeat the same conversion. With both spans short the source is requested first.
The result is an unsigned byte count. For example, `required(6, 1, 16384, 8192, 0)` returns
2147483648. A size query alone returns zero for empty, invalid or unknown shapes.

## Gate

[blocks.itest.js](blocks.itest.js) drives the production entry over real Cellar memories.
It enumerates the typed conversions selected by [gpuformats.js](../gpuformats.js), compares
with [blocks.js](../blocks.js), and checks the independent BC6H/7 corpus. Each width runs
64 seeds over 33 operations, all 16-bit normalized codes in both directions and 3,000
corpus blocks. Tests include unaligned rows, clipped blocks, padding, span overflow,
unchanged memory with both spans short or either span inside the other, replay,
unsupported reports and throws, room reuse, and addresses crossing 4 GiB.

Rebuild from the repository root with `node modules/core/scripts/build-rust-bytes.mjs --changed`.
Only [lib.rs](lib.rs) is hashed. Run the gate from `modules/core` with the workspace preload
and Node's test runner under the VM's measurement lock.

## НЕ НАПИСАНО

- Activation, resource ownership, typeless view resolution, upload scheduling and journal
  reporting belong to the integrating device.
- No BC encoding, A8 reverse conversion, ASTC transcoding or other DXGI formats. These
  operations are outside the conversion set in [blocks.js](../blocks.js).
- One call covers one 2D slice. The caller supplies complete texels or blocks and selects
  the slice. In-place conversion is refused. Callers must supply lengths that fit in u32.
