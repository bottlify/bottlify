# GDI raster in Rust

Off by default. There is no import from the live GDI path. Activation and the run's reporting
hook belong to integration. A command runs entirely here. The JavaScript in the parent directory
is the gate's reference.

## Call boundary

The entry takes device coordinates after DC lookup and mapping. Its references are
[blit.js](../blit.js), [dib.js](../dib.js), [shapes.js](../shapes.js),
[regions.js](../../../win32/gdi32/regions.js), [paths.js](../../../win32/gdi32/paths.js)
and the handlers in [drawing.js](../../../win32/gdi32/drawing.js).
All places refer to one shared run memory.
The drawing thread owns the command and scratch exclusively and holds both surfaces and
palettes stable until completion.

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
| `operation` | `BIT_BLT`, `STRETCH_BLT`, `ALPHA_BLEND`, `TRANSPARENT_BLT`, DIB or figure code |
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
| `format` | 1, 4, 8, 16 (555), `RGB_565`, 24, 32, `MONO_DDB` or a returned decode format |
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

## DIB rows

Use the same `clear()`, `set()` and `draw()`. The DIB fields share the command's ROP and brush
words. The command version, size, surface slots and all blit offsets are unchanged. Rust exports
the new field offsets and operations through `layout` at open.

| Operation | `src` | `dest` | Return |
| --- | --- | --- | --- |
| `DECODE_DIB` | DIB | 32-bit surface at least as large as the image | 1 on success, 0 for null |
| `ENCODE_DIB` | Surface | DIB | Number of rows written |
| `SET_DIBITS_TO_DEVICE` | DIB | Surface | Scan count as in `setDIBitsToDevice` |

Supply the parsed header on the DIB side. Set `columns` to biWidth, **signed** `rows` to
biHeight (negative for top-down), and `format` to biBitCount. Leave `matches` and `bottom_up`
zero there. Set `id lo hi bytes ready` as for a surface. The DIB range begins at the start of
the bits buffer. `bits_offset` skips a prefix inside it. Set `palette_lo palette_hi entries`
to a live table of up to 256 pixel words. An empty table decodes as black. Indexed export
without a table returns zero. The opposite side uses the ordinary surface fields above.
An indexed source for export can omit `matches` since reading never changes it.

| Command field | Meaning |
| --- | --- |
| `compression` | BI_RGB (0), BI_RLE8 (1), BI_RLE4 (2) or BI_BITFIELDS (3) |
| `red_mask green_mask blue_mask` | BITFIELDS channel masks for 16- or 32-bit DIBs |
| `bits_offset` | Byte offset of the first supplied row or first RLE pair |
| `start_scan scan_lines` | First scan and explicit count. Use 0 and absolute height for all |
| `no_alpha` | 1 for an export source with `alpha === false`. Default 0 keeps BI_RGB32 alpha |
| `surface_masked` | 1 for custom masks on a 16- or 32-bit surface during export or device copy |
| `surface_red surface_green surface_blue` | Such a surface's three channel masks |

Rust computes the DWORD-aligned DIB pitch. Leave the DIB's `pitch` zero or give that exact size.
For import and export, scans start at the first stored row and stop at the image edge. Decode
writes top-down picture coordinates and clears unsupplied rows. For the packed result of
`decodeDib` give a top-down destination of pitch `columns * 4`. A pitched destination and a
rectangular `clipped` window are also accepted.

On successful decode Rust returns the binding in `dest`. The only command word that can
change is `dest.format`. It becomes `DECODED + biBitCount` for uncompressed pictures below
32 bits, and 32 for 32-bit or RLE pictures. All hold 32-bit pixels. Keep that returned format
when binding the result as a source. BitBlt and StretchBlt use the picture depth for an
eight-bit destination's colour lookup. Addressing and alpha use the storage depth.

Export limits the width to the source and skips missing rows without shifting the rest.
At 1 and 4 bits export clears the written row including any padding present. At other depths
padding and any unwritten columns stay as they were.

Device copies use `x y width height`, `src_x src_y` and the optional clip. The source rectangle
and scan numbers count from the picture's bottom in either storage order. Only the supplied
part lands. Top-down answers the supplied count, bottom-up counts supplied rows through the
rectangle's upper edge, even if the clip hides them. RLE4 and RLE8 import a whole bottom-up
stream bounded by `bytes`. A run's holes stay untouched on a device and clear on decode.
For indexed destinations Rust indexes the first run in each visible row and visits those rows
top-down. This preserves the order of misses and exact matches in the live palette cache.
RLE export and nonconvertible headers return zero, as in the reference.

## Lines and figures

These commands keep `dest`, the clip and the brush fields. The source slot holds the array
bindings and position. All field names below are absolute command indices exported in
`layout`. Clear the command before setting them. The size, version and blit offsets stay
the same. Use `rop2` from 1 through 16, including 13 for a copy. Coordinates are signed.

| Operation | Geometry |
| --- | --- |
| `LINE_TO` | From `current_x current_y` to `x y` |
| `POLYLINE`, `POLYLINE_TO` | POINT array, the latter prepends the current position |
| `POLYGON` | POINT array, closed |
| `POLY_POLYLINE`, `POLY_POLYGON` | Consecutive runs in one POINT array, with a counts array |
| `RECTANGLE`, `ELLIPSE` | Two corners `x y end_x end_y` in either order |
| `FILL_RECT`, `FRAME_RECT` | Same fields, ordered RECT, brush only |
| `ROUND_RECT` | Box plus signed corner diameters `src_x src_y` |
| `ARC`, `ARC_TO`, `CHORD`, `PIE` | Box plus radials `src_x src_y` and `src_width src_height` |
| `ANGLE_ARC` | Centre `x y`, radius `end_x`, start and sweep in `src_x src_y` (FLOAT degrees) |

The box excludes its right and bottom edges. `end_x end_y` alias `width height` and hold
coordinates. A null pen leaves a rectangle's last column and row untouched. A thin ellipse
has a solid four-neighbour border even when its pen is dashed. FrameRect paints four strips
in order, including repeated corners. The brush fills before the outline.

For polygon fills set `fill_mode` to ALTERNATE (1, also the zero default) or WINDING (2).
Count all rings together at pixel centres, then stroke each separately. For radial arcs
that word is `direction`, counterclockwise (1 or zero) or clockwise (2). Chord, Pie and
RoundRect use the default polygon rule as in [drawing.js](../../../win32/gdi32/drawing.js).
ArcTo and AngleArc draw a connecting segment from the current position. Those two, LineTo
and PolylineTo replace `current_x current_y` on success, even for an invisible stroke.
The other commands leave those words alone. The result is BOOL, including zero for an
absent destination, a null required point array or invalid Win32 counts.

| Command fields | Contents |
| --- | --- |
| `points_lo points_hi points_bytes point_count` | Pairs of i32 coordinates, count in points |
| `counts_lo counts_hi counts_bytes ring_count` | One u32 point count per run, multi calls only |
| `dashes_lo dashes_hi dashes_bytes dash_count` | Geometric PS_USERSTYLE runs in device pixels |
| `inputs_ready` | 1 when the arrays and any tile descriptors are resident |
| `pen_style pen_width pen_color` | Style bits, nonnegative device width, COLORREF or tile word |
| `pen_hatch` | Solid 0, hatch index plus one, or `BITMAP_INK` for a geometric bitmap pen |
| `miter_limit` | FLOAT bits, finite and at least 1, zero selects 10 |

Array bindings give low and high byte addresses and declared lengths in bytes. Leave unused
bindings zero. Hold all arrays stable, separate from one another, command, scratch and
surfaces. Polygon and Polyline need two points. PolylineTo accepts an empty array at a
nonzero address. Multi calls take 1 to 65536 runs, each 2 to 1048576 points. Their lengths
must sum to `point_count`. A short array or missing `inputs_ready` answers `NEED_SRC`, also
from the size query. Supply it and repeat. No input arrays are copied.

Use CreatePen's resolved style 0 through 6 or ExtCreatePen's flags. Width zero means one.
Cosmetic dashes 1 through 4 continue through bends and clipped pixels. A transparent gap
skips ROP2 entirely. Cosmetic styles 7 and 8 draw whole as in the reference. Ordinary wide
pens are round and whole. Geometric pens take round, square or flat caps and round, bevel
or miter joins. Their standard dashes scale by width. A custom table takes 1 to 16
nonnegative i32 runs, at least one positive. Odd tables alternate on their second pass.
Use style 5 for a null pen and 6 for inside-frame boxes. The scan converter combines
bands, joins and caps by winding so an XOR stroke crosses itself only once.

For `brush = BITMAP_BRUSH` put a descriptor **word number** in `color`. For
`pen_hatch = BITMAP_INK` put one in `pen_color`. The two can share a tile. Place
`TILE_BYTES` aligned to four bytes, with a read-only surface at offset zero and a text
COLORREF at word `TILE_TEXT`. Leave `matches` zero. Set the tile's own `ready` when its
pixels and any palette are present, otherwise the query and draw return `NEED_SRC`.
Keep descriptors and storage clear of writable ranges and arrays. Tile coordinates
wrap from the brush origin. A monochrome tile uses the text and background colors on
a color surface even when gaps are transparent. Both tile dimensions must be positive.

Pass DIBINDEX shape colors unchanged. For direct ink on an indexed DIB, Rust keeps the
requested index even past a short table, or takes index zero if it exceeds the depth.
For an RGB lookup, a missing entry or absent table means black. A monochrome DDB uses
its implicit black and white table. An inexact one-bit pen contrasts with the nearest
bit of the resolved background unless the original COLORREFs match, flags included.
The DC owner must resolve PALETTEINDEX before submission because the command carries
the bitmap table only. The raster never reads a logical palette or a DC object.

The scratch query includes 16 bytes per generated curve vertex and four bytes per
clipped column for up to 32 scanlines when filling polygons or widening strokes.
Thin lines and plain brush boxes need no scratch. The curve code uses a wasm square
root and local angle reduction. Floating-point ties near a pixel or step boundary
can depend on the JavaScript engine's trigonometric rounding.

## Region and path commands

Open `createVectorRaster(run, capacity, report)` for these operations. The original owner
still uses `WORDS` and `VERSION`. The new one uses `VECTOR_WORDS` and `VECTOR_VERSION`.
All the old commands and indices work in the longer record. The added fields follow the
original command. Both owners use the same Rust `draw` and `room_bytes` entries.
The new `output_bytes(word)` query is available as `outputBytes()`.

The five bindings are `path`, `area`, `other`, `result`, `clip`. Each has suffixes
`_lo`, `_hi`, `_bytes`, `_ready` for the split byte address, allocation size and
residency flag. Leave all four zero for an unused binding. The owner places the storage
once, retains it across `clear()` and frees it separately. The path must be four-byte
aligned. RGNDATA, POINT, type, vertex and mesh arrays can start on any byte.

Use distinct ranges, clear of the command, scratch, arrays, tiles, pixels, palettes and
match tables. Identical read-only regions can share a range. Combine, offset and clip
operations may replace `area` or `other` at its exact address and allocation length.
They stage the entire result first. A drawing clip is always read-only. GetPath writes
the POINTs before the types, including when those two output buffers overlap.

### Regions

The stored form is GetRegionData's little-endian RGNDATA. The `REGION_BYTES` header
holds 32, 1, count, count times `RECT_BYTES` and the bounding RECT. Each RECT is four
signed words in left, top, right, bottom order. The empty box is all zeros. A band has
one vertical range and disjoint, strictly separated horizontal spans. Vertically adjacent
bands with identical runs coalesce. Rust checks this order, the extent and the exact box
on each read. A region can be passed directly as `clip` for blits, SetDIBitsToDevice,
shapes, path drawing, region painting, flood and gradients. With `clipped = 1` the
rectangle applies too. An absent region lets everything through, an empty one nothing.

Builders write `result` and answer the kind, 1 empty, 2 simple, 3 complex. No handle is
created. The caller retains its own object number. Use `x y end_x end_y` for opposite
corners in either order. Modes `RGN_AND OR XOR DIFF COPY` have values 1 through 5.

| Operation | Arguments and exceptions |
| --- | --- |
| `RECT_RGN`, `SET_RECT_RGN` | Two corners. Set returns BOOL |
| `ELLIPTIC_RGN`, `ROUND_RGN` | Box, plus signed corner diameters `src_x src_y` for Round |
| `POLYGON_RGN` | Shape POINTs, optional runs, `fill_mode` 1 or 2 |
| `AREA_OF` | Unordered RGNDATA in `area`. Discard empty and inverted rectangles |
| `IMPORT_RGN` | Same input, order each pair of corners first as in ExtCreateRegion |
| `COMBINE_RGN` | `area` and `other` under `combine`. COPY takes `area` alone |
| `OFFSET_RGN` | `area` moved by `x y`, wrapping i32, then normalized |
| `SELECT_CLIP` | Current `area` combined with `other`. COPY takes `other` alone |
| `INTERSECT_CLIP`, `EXCLUDE_CLIP` | Current `area` intersected with or less the box |
| `EQUAL_RGN` | BOOL comparing `area` and `other` |
| `PT_IN_RGN`, `RECT_IN_RGN` | BOOL for point `x y` or any overlap with the box in `area` |
| `RGN_BOX` | Kind of `area` and 16 bytes at `result` |
| `REGION_DATA` | Required size of `area`. Copy only with `result` and sufficient guest `width` bytes |
| `FILL_RGN`, `PAINT_RGN` | Paint `area` with the supplied brush under ROP2 |
| `FRAME_RGN` | Paint the inner border using absolute `width height` |
| `INVERT_RGN` | Invert native words in `area` once each |

Supply the full surface region as the starting clip. COPY with no `other` makes it
from `dest.columns rows`. The caller distinguishes no selection from a selected region
of that size. The selected bytes are independent of later edits to the source object.
Combine can also intersect the selected, meta and visible regions before drawing.

`FRAME_RGN` subtracts the intersection with four translated copies. Each translated
RECT wraps its endpoints to signed 32 bits. A copy loses a run when the translated
endpoints invert. For a thickness of INT_MIN both directions have the same low word.

Raw input uses the header size and count only. A short raw RGNDATA answers zero.
An incomplete resident binding for an already built region asks for its missing bytes.
For an optional ExtCreateRegion transform, bind `points` to six little-endian FLOATs
in XFORM order (m11, m12, m21, m22, dx, dy) and set `inputs_ready`. Nonfinite coefficients
give `BAD_RECORD`. Pure scale and translation round and reorder the opposite corners.
Rotation and shear round four corners and union the resulting polygons independently.
In `POLYGON_RGN` and path fills all rings share one crossing count. Use `ALTERNATE` (1)
for parity or `WINDING` (2) for signed count. As in regions.js, non-horizontal edges
or rounded boxes reaching absolute coordinate 2^27 give an empty region. Region crossings
multiply before dividing. Pixel fills divide first as in shapes.js.

### Paths and curves

Bind a private `path` per DC and send `INIT_PATH` with the initial `current_x current_y`.
Keep binding that path on subsequent calls. Its header of `PATH_BYTES` holds
`path_version` (= `PATH_VERSION`), `path_state` (0 absent, 1 open, 2 ended), `path_count`,
`phase` (0 pending, 1 active, 2 restart), `start_index` and `position_x position_y`.
Path offsets are relative to its start. Each `NODE_BYTES` entry holds signed x, signed y
and a type word. Types are `PT_MOVE` (6), `PT_LINE` (2), triples of `PT_CURVE` (4) and
`PT_CLOSE` (1) on the last line or cubic endpoint. Unused tail bytes are unspecified.
Rust owns all these words. The position survives beginning, ending and consuming a path.
With a path bound the header supplies the position even for immediate *To commands.

- `COPY_PATH` writes the header and live nodes to `result`, including the current position.
  The copy can be bound independently. `MOVE_TO` takes `x y` and optionally writes the
  previous POINT to `result`. It postpones the move until a line or curve starts.
- `BEGIN_PATH` replaces any path. `CLOSE_FIGURE` marks the active figure and restarts the
  next at that figure's start without moving the position. `END_PATH` ends recording.
  `ABORT_PATH` discards either state.
- While open, lines, polygons, polylines, the boxes, arcs and Beziers record instead of
  painting. Use `direction` for boxes and arcs. Set `advanced` to 1 for GM_ADVANCED boxes.
  The compatible box excludes the far edges and omits zero extents. RoundRect, ellipse
  and arc controls remain cubics. Brush-only rectangles and blits still paint.
- `POLY_BEZIER` takes 1 + 3k POINTs. `POLY_BEZIER_TO` takes 3k with k positive.
  `POLY_DRAW` uses `point_count` POINTs and that many type bytes in the counts binding
  (`types_lo hi bytes` aliases), with `ring_count` zero. These three also draw directly
  outside recording. A malformed PolyDraw returns zero, retains its valid prefix and
  restores the incoming position and any pending restart.
- `GET_PATH` takes the same two bindings as outputs. Zero `point_count` queries the count.
  A short guest count or null output fails. A sufficient count with short resident
  ranges asks for `NEED_DEST`. The count query and output require an ended path.
- `FLATTEN_PATH` replaces cubics with rounded samples at one step per two pixels of
  control polygon, omitting consecutive duplicates within each curve. `WIDEN_PATH`
  uses the resolved nib and replaces the path with one closed figure per stroke RECT.
- `FILL_PATH`, `STROKE_PATH`, `STROKE_AND_FILL_PATH` take the existing shape ink fields.
  Fill all rings together, then outline figures separately, joining closed figures.
  Each consumes the ended path. `PATH_TO_REGION` writes its fill to `result` and answers
  BOOL for creation. `SELECT_CLIP_PATH` combines that fill with `area` under `combine`,
  returning BOOL. COPY needs no previous clip. Both consume a zero-point path and
  return zero. Invalid clip modes leave it available. A nonempty path whose region
  has no edges or exceeds the coordinate limit succeeds with an empty area. This
  produces a 32-byte RGNDATA for PathToRegion or a COPY clip.

### Flood and gradient

`FLOOD_FILL` takes the seed `x y`, COLORREF `flood_color`, brush and ROP2. Mode 0 stops at
the color and 1 fills that color. A four-connected queue visits the original image
before any paint. It uses four bytes per pixel of the rectangular clip.

`GRADIENT_FILL` takes TRIVERTEX records in `points` and little-endian u32 mesh indices
in `counts`. Set `point_count` to the guest vertex count and `ring_count` to the number
of mesh entries. Set `inputs_ready` as for shapes. Mode 0 shades horizontally, 1 vertically
and 2 uses triangles. Each entry takes two indices or three for triangles. Supply bytes
through the highest referenced vertex. Set `no_alpha` to 1 to discard alpha. ROP2 is
ignored. A monochrome DDB stays unchanged. Sixteen-bit surfaces dither in five bits.

## Answers and retry

- 1 and 0 are the reference's true and false, including empty rectangles and source misses.
- `NEED_SRC` and `NEED_DEST` identify the surface holding the id, place and length to supply.
  Reserve valid address ranges before submitting. Supply the bytes, set that surface's
  `ready` to 1 and repeat. A source-free ROP can still use a supplied source's bounds.
  A short DIB also asks for its side. Include the prefix, full strides before the last
  accessed row and the bytes through its last accessed pixel. Trailing padding is optional.
  Update `bytes` and the address if needed, then retry. For RLE withhold `ready` until the
  full stream arrives. A declared end inside a run terminates it like the reference.
- `NEED_ROOM` means the scratch is short. On the cold path call
  `raster.reserve(raster.roomBytes())`, then repeat `draw()` with the original command.
  The owner can reserve at open. Neither a draw nor a query allocates.
  Indexed export uses up to 4093 scratch words for RGB to index lookups during one draw.
  An RLE device copy into an indexed surface needs two scratch words per visible row when
  more than one row is visible. Each holds a stream offset and an initial column.
- `BAD_RECORD` rejects a malformed layout, range, pitch, alias with control words or writable
  overlap with a palette. `UNSUPPORTED` rejects unknown operations, modes, formats and brushes.
  DIB calls require disjoint pixel buffers, both clear of the palettes. A separate export
  clip and a device scan count past positive i32 are unsupported.

Every delivery or validation refusal leaves the command, scratch, matches, path, regions
and surface bytes untouched. Rust checks declared ranges against the actual memory size.
The owner must also ensure the ranges belong
to those objects, and provide contiguous resident memory. Bytes per bitmap fit u32. Scratch
sizes fit positive i32. A larger snapshot is unsupported.

`NEED_PATH`, `NEED_AREA`, `NEED_OTHER`, `NEED_RESULT` and `NEED_CLIP` identify the tail
binding to supply. Neither size query writes. For recording, flattening and widening
`outputBytes()` sizes the path allocation including its header. Preserve its live prefix
when growing it. For region creation and copying it sizes `result`. GetPath reports the
combined byte count of both outputs, eight per point and one per type. A zero size can
also mean the draw will return a guest error. Region sweeps reserve up to one rectangle
per pair of crossings before merging, with one event array for the busiest band.
For path regions the read-only pass counts rounded samples and measures the vertical
range of non-horizontal edges, including each figure's implicit closing edge. It
checks the coordinate limit before sizing the sweep. Horizontal figures add no rows.
An empty edge range needs no flattened storage. Widen reserves up to
one span per two columns rounded up on each row of the expanded hull. These are
conservative reservations. Only the actual header and live output are published.

Start `last_error` at zero. A path state error stores 1003. Invalid GetPath arguments,
invalid polygon region parameters, invalid clip path mode and missing gradient arguments
store 87. GetPath guest failure is signed -1 with the error set. `BAD_RECORD` is -1 with
no error written. These guest errors, partial PolyDraw and empty-path consumption are
completed calls and must not be replayed as requests for storage.

## Gate

The central runner regenerates bytes first and schedules one test at a time across both
machines outside measurement windows. From the repository root the commands are

```sh
env CARGO_NET_OFFLINE=true node modules/core/scripts/build-rust-bytes.mjs --changed
node --test --test-concurrency=1 --test-isolation=none \
    modules/core/src/layers/graphics/gdi/raster-rust/*.itest.js
```

The gate checks the source digest, imports, layout and both real widths. The wide run places
pixels and palettes above 4 GiB with canaries at the corresponding low addresses. Seeded programs
cover all 64 format pairs. They compare answers, both allocations including padding, and the
command after every draw. They repeat with the bytes withheld and scratch one byte short. Directed
cases include all ROP3 tables, signed extrema, rejected records and delivery of missing bytes.
The gate also reuses a released Cellar placement, checks the two orders of aliased rows, and
compares stored indices after real gdi32 `SetDIBColorTable` and `PatBlt` calls.

The DIB gate compares all three operations against [dib.js](../dib.js). It covers both
directions, offsets, short palettes, masks from empty to full-width, clipped transfers,
packed padding, RLE skips and truncation, scratch collisions and index 255. It withholds
each side's bytes and palettes, retries and compares command, scratch, matches and buffers.
Directed cases blit a decoded binding into an eight-bit palette, end a buffer on the final
packed byte and draw RLE onto a full match table after introducing a duplicate entry.

[shapes.itest.js](shapes.itest.js) drives real gdi32 handlers on selected DIB sections
at 1, 4, 8, 555, 565, 24 and 32 bits. It compares BOOL, GetCurrentPositionEx, command
words and all pixel bytes including padding after each step. The wide run also places
POINTs, counts, custom dashes, tile descriptors and match state above 4 GiB. Retries
compare scratch and the persistent match map with the uninterrupted draw. Separate
context calls cover monochrome brush boxes and bitmap ink. Directed cases check the
first packed bit against a DIBINDEX background and a DIBINDEX pen on a 32-bit section
without a table. They also cover invalid tile dimensions, a truncated palette, zero
sweep and the AngleArc segment limit. The signed-extreme line
uses explicit expected bytes to avoid walking four billion steps in JavaScript.

[vectors.itest.js](vectors.itest.js) is the separate region and path gate. It uses the
real gdi32 handlers on DIB sections, checks RGNDATA and GetPath bytes, position, errors,
live path nodes and pixels, then repeats calls after withholding each binding and
shortening scratch. It covers in-place region replacement, XFORM, touching runs,
reversed corners, both axes of signed overflow in FrameRgn, clipped moving blits,
path regions at ±2^27, horizontal figures, sampled curves, empty path clips,
closed and open strokes, invalid PolyDraw prefixes, overlapping GetPath
outputs, disconnected flood areas, clipped DIB copies and both gradient mesh sizes.
The memory64 run puts the arrays, path, regions and pixels above 4 GiB. Keep the raster
builder's per-part `-Zmerge-functions=disabled` setting when regenerating aliases.

## НЕ НАПИСАНО

- Source-dependent transfers between distinct views with overlapping allocations. BitBlt and
  equal-size stretches using its row path also reject same-view overlaps without common rows.
  These return `UNSUPPORTED` before writes. Some JS traversals read overwritten pixels.
- Integration, HDC and object tables, DC mapping and StretchBlt origin and single-pixel fold
  adjustments from [context.js](../context.js), Win32 argument checks and error reporting.
- Discontiguous guest frames and out-of-bounds parent views. Region and path arguments
  are device coordinates. GetPath inverse mapping, SaveDC stack,
  meta and system clip ownership, window visibility and handle creation remain outside.
- Raw DIB header and color-table parsing, StretchDIBits, palette realization, MaskBlt and
  custom conversion callbacks. Blits still lack DIBINDEX and bitmap brushes. Blits and
  figures lack custom surface masks. Tile palettes must already contain pixels.
- Figure DC transforms, logical pen scaling, bounds accumulation, glyph outlines, text
  and presentation. Curves requiring over 1048576 generated vertices or cubic steps,
  paths over 1048576 nodes, wider WidenPath reservations and AngleArc with absolute
  start plus absolute sweep over 1000000 radians return `UNSUPPORTED`. Widen also
  refuses expanded hulls reaching absolute coordinate 2^27. Trigonometric ties can
  differ by one pixel from the JS engine. Dashes and miter limits use device units.
- No region clip on whole-image decode or export. A device copy preflights the
  rectangular source extent even where the region hides pixels. DIB and shape palette
  lookups under a multi-piece clip follow raster order. Flood visits in queue order.
  Exact-match cache eviction order can differ from per-piece or scanline JS traversal.
  Gradients at eight bits and below share the reference's undithered approximation.
