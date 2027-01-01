# GDI raster in Rust

Off by default. There is no import from the live GDI path. Activation and the run's reporting
hook belong to integration. A command runs entirely here. The JavaScript in the parent directory
is the gate's reference.

## Call boundary

The entry is at the level of [blit.js](../blit.js), after DC lookup and mapping to device
coordinates. All places refer to one shared run memory. The drawing thread owns the command
and scratch exclusively and holds both surfaces and palettes stable until completion.

Open `createRaster(run, capacity, report)` from [raster.js](raster.js) once. The command and
scratch have separate placements. Scratch defaults to zero. `dispose()` releases both once.
All other methods and place getters reject use after release, including saved methods.

Use `f = raster.layout` for Rust's field offsets and constants. `clear()` zeros the reusable
command and sets its version. Fill it by word index with `set(index, value)`, inspect fields
with `get(index)` and call `draw()`. Signed fields use two's complement. Pass addresses as
unsigned low and high words. The optional `report(operation)` records an unsupported call as
a loss. Without a reporter an unsupported draw or room query throws.

A wasm caller links `draw(word, room, capacity)` and `room_bytes(word)` directly. Both places
are u32 word numbers. The getters `word` and `room` borrow those places while live. Reacquire
`room` after reserving scratch. No addresses cross as i64. The module has no data segment,
stack in linear memory, heap or callbacks.

| Field in the command | Meaning |
| --- | --- |
| `operation` | `BIT_BLT`, `STRETCH_BLT`, `ALPHA_BLEND` or `TRANSPARENT_BLT` |
| `dest`, `src` | First word of an inline surface, e.g. `get(f.dest + f.pitch)` for layout `f` |
| `x y width height` | Signed destination rectangle, also the source extents for BitBlt |
| `src_x src_y src_width src_height` | Signed source rectangle |
| `clipped` | 1 applies `left top right bottom`, exclusive right and bottom. 0 uses surface bounds |
| `rop` | Win32 ROP3, truth table in bits 16 through 23. BitBlt with no source covers PatBlt |
| `mode` | StretchBlt modes 1 through 4, AND, OR, first pixel, rounded box mean |
| `constant_alpha per_pixel` | Source constant byte and AC_SRC_ALPHA as 0 or 1 |
| `key` | TransparentBlt source pixel, RGB only |
| `brush color` | Solid 0, null 1, hatched 2. `color` and DC colors are COLORREFs |
| `hatch origin_x origin_y opaque` | Hatches 0 through 5, brush origin, fill gaps when opaque |
| `text background src_background` | Destination text and background, source background for mono |

| Field relative to either surface | Meaning |
| --- | --- |
| `id` | Owner's object number, zero for absent |
| `view` | Identity of the bytes view, shared exactly when `src.bytes === dest.bytes`. 0 uses id |
| `lo hi bytes` | Byte address of first stored row, low word first, and allocation length |
| `ready` | 1 when the caller has supplied all the bitmap and palette bytes, else 0 |
| `columns rows pitch bottom_up` | Positive dimensions, pitch in bytes, row order flag 0 or 1 |
| `format` | 1, 4, 8, 16 (555), `RGB_565`, 24, 32 or `MONO_DDB` |
| `palette_lo palette_hi entries` | Indexed DIB's pixel array and count. Zero entries otherwise |
| `matches` | Word of this bound indexed surface's exact matches, zero for all other formats |

For each indexed surface, place a zeroed match table at bind time with
`run.place(f.MATCH_BYTES, { name: 'raster' })`. Set `matches` to that byte address divided by
four. Keep the table separate from the palette, pixels, scratch, command and other surfaces'
tables. Use the same table in both roles for one surface. Give it back at unbind. Rust owns
these 32,772 bytes. An in-place palette update keeps the remembered index of an exact match
while that entry still has the requested value, including when a duplicate appears earlier.
A fresh binding starts empty, as in [surface.js](../surface.js).

Pixels are little-endian 0xAARRGGBB. A palette may be short. Its absent entries read as black.
ROPs combine the destination's native words. Equal layouts and palettes keep raw indices and
spare bits in BitBlt. Same-view moves on one layout walk in displacement order. A stretch,
blend or horizontal subview can require scratch for the visible source box, four bytes per
pixel. A row move between differing layouts must keep corresponding rows in a common stride.
The source and destination need the same row order, count and pitch. The overlap check uses
addresses independently of view identity. Empty rectangles retain the reference's return
order. Ordinary draws use the surfaces in place. No per-call allocation.

## Answers and retry

- 1 and 0 are the reference's true and false, including empty rectangles and source misses.
- `NEED_SRC` and `NEED_DEST` identify the surface holding the id, place and length to supply.
  Reserve valid address ranges before submitting. Supply the bytes, set that surface's
  `ready` to 1 and repeat. A source-free ROP can still use a supplied source's bounds.
- `NEED_ROOM` means the scratch is short. On the cold path call
  `raster.reserve(raster.roomBytes())`, then repeat `draw()` with the original command.
  The owner can reserve at open. Neither a draw nor a query allocates.
- `BAD_RECORD` rejects a malformed layout, range, pitch, alias with control words or writable
  overlap with a palette. `UNSUPPORTED` rejects unknown operations, modes, formats and brushes.

Every refusal leaves the command, scratch, matches and surface bytes untouched. Rust checks the
declared ranges against the actual memory size. The owner must also ensure the ranges belong
to those objects, and provide contiguous resident memory. Bytes per bitmap fit u32. Scratch
sizes fit positive i32. A larger snapshot is unsupported.

## Gate

From the repository root, build and run with the shared machine's scheduling rules.

```sh
raster_check() {
    while [ -e /tmp/bottlify-measure ]; do sleep 15; done; nice -n 19 flock /tmp/bottlify-heavy "$@"
}
raster_check node modules/core/scripts/build-rust-bytes.mjs --changed
raster_check node --test --test-concurrency=2 --test-isolation=none \
    modules/core/src/layers/graphics/gdi/raster-rust/raster.itest.js
```

The gate checks the source digest, imports, layout and both real widths. The wide run places
pixels and palettes above 4 GiB with canaries at the corresponding low addresses. Seeded programs
cover all 64 format pairs. They compare answers, both allocations including padding, and the
command after every draw. They repeat with the bytes withheld and scratch one byte short. Directed
cases include all ROP3 tables, signed extrema, rejected records and delivery of missing bytes.
The gate also reuses a released Cellar placement, checks the two orders of aliased rows, and
compares stored indices after real gdi32 `SetDIBColorTable` and `PatBlt` calls.

## НЕ НАПИСАНО

- Source-dependent transfers between distinct views with overlapping allocations. BitBlt and
  equal-size stretches using its row path also reject same-view overlaps without common rows.
  These return `UNSUPPORTED` before writes. Some JS traversals read overwritten pixels.
- Integration, HDC and object tables, DC mapping and StretchBlt origin and single-pixel fold
  adjustments from [context.js](../context.js), Win32 argument checks and error reporting.
- Discontiguous guest frames, out-of-bounds parent views, multi-rectangle regions and clipping.
- DIB headers, compression, arbitrary channel masks, explicit DIBINDEX colors, palette
  realization, bitmap brushes and MaskBlt. No custom conversion or mask callbacks.
- Lines, shapes, paths, fills beyond block transfers, gradients, glyphs and presentation.
