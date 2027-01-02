# GDI raster in Rust

What draws GDI's calls: [drawing.js](../drawing.js) fills a command for each and reports what is
refused. A command runs entirely here. The JavaScript in [reference](../reference) is what the gates
compare it with.

## Call boundary

Use [the GDI entry](#resolved-gdi-commands) for logical coordinates and resolved DC
bindings. The two older owners below take device coordinates. Their references include
[blit.js](../reference/blit.js), [dib.js](../reference/dib.js),
[shapes.js](../reference/shapes.js),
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
| `operation` | `BIT_BLT`, `PAT_BLT`, stretch, blend, DIB or figure code |
| `dest`, `src` | First word of an inline surface, e.g. `get(f.dest + f.pitch)` for layout `f` |
| `x y width height` | Signed destination rectangle, also the source extents for BitBlt |
| `src_x src_y src_width src_height` | Signed source rectangle |
| `clipped` | 1 applies `left top right bottom`, exclusive right and bottom. 0 uses surface bounds |
| `rop` | Win32 ROP3, truth table in bits 16 through 23. Use `PAT_BLT` for PatBlt |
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
For VERSION and VECTOR_VERSION resolve PALETTEINDEX before submission. Both GDI versions
also bind a logical palette.

The scratch query includes 16 bytes per generated curve vertex and four bytes per
clipped column for up to 32 scanlines when filling polygons or widening strokes.
Thin lines and plain brush boxes need no scratch. AngleArc converts FLOAT degrees to
radians before adding the sweep or dividing it among the steps. Large angles use the
significand and 192 fractional bits of 2/pi to retain the quadrant. Path recording
includes the terminal zero-length cubic at a quarter boundary. Floating-point ties
near a pixel or step boundary can depend on the JavaScript engine's trigonometric rounding.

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
| `REGION_DATA` | Size of `area`. Copy only if `result` is set and guest `width` covers that size |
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
An empty edge range needs no flattened storage.

WidenPath replays rounded curve samples and the device nib without a surface or clip.
It counts intersections at row centres. Scratch holds eight bytes per crossing, sorted
by row, column and winding direction. Each span consumes at least two crossings so the
merged RECTs fit in that same storage. The path grant covers four nodes per pair before
merging. Only live nodes and the header are published. A non-horizontal edge reaching
absolute coordinate 2^27 empties the widened path as in polygonArea. With no crossings
or an out-of-range edge, both queries return zero. Keep the resident path for the
empty result. WidenPath and mapped FrameRgn require a representable exclusive scratch
end, below 4 GiB on memory32.

On `NEED_PATH` with a resident, complete path, keep the old grant. Obtain the pending
operation's `outputBytes` and the live size from `COPY_PATH`'s `outputBytes`. Allocate
`run.place(Math.max(live, requested), { name: 'raster' })`. Submit `COPY_PATH` with
the old `path` and the new placement in `result`, using the full grants and both ready
flags. Only after success rebind `path`, clear the temporary result binding and
`run.give(old)`. Restore the pending operation and retry. A missing or truncated input
first needs the complete live path. Never copy a partial path or free it on refusal.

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

The DIB gate compares all three operations against [dib.js](../reference/dib.js). It covers both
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

## Resolved GDI commands

Call `createGdiRaster(run)` once. It returns frozen layout numbers in `layout` and the
wasm functions `draw(word, room, capacity)`, `roomBytes(word)` and `outputBytes(word)`.
The owner supplies and releases both places. Use aligned u32 word numbers for the
command and scratch and a byte count for capacity. A zero room is valid with zero
capacity. Clear `GDI_WORDS` words, set `version = GDI_VERSION` and populate the operation.
The first `VECTOR_WORDS` words preserve the earlier layouts. VERSION and VECTOR_VERSION keep
their earlier overlap refusals, device coordinates, flood queue and clip restrictions.

The current GDI command uses `GDI_VERSION` (0x47444902). The original tag is accepted
as `GDI_V1_VERSION` (0x47444901). Both use the same `GDI_WORDS`, offsets and tile size.
V2 reuses DIB-only fields on shapes and MaskBlt. Zero the entire command between calls.
Allocate `run.place(4 * f.GDI_WORDS, { name: 'raster' })` for the command. Allocate
`run.place(need, { name: 'raster' })` for nonzero `need = raster.roomBytes(word)`.
Divide those aligned byte addresses by four for `word` and `room`. On growth take the
new grant before giving back the old one. Scratch contents need no copy. Keep both word
numbers within u32. Use split byte addresses for the bindings inside the command.

The new tail follows [context.js](../reference/context.js), [text.js](../reference/text.js) and gdi32.
Offsets in Mapping, Masks, Surface and Glyph are relative to each record. Other command
offsets are absolute. Give `logical`, `source_pal` and `info` the same four suffixes as
`area`. Supply every address low word first, including unaligned byte addresses. Leave
unused bindings zero. Keep them disjoint from scratch, command, other arrays and surfaces.
The same read-only logical palette can serve both DCs. The `ready` flag includes all
palette words named by a surface. `NEED_MASK`, `NEED_PALETTE`, `NEED_INFO` and
`NEED_GLYPH` identify additional missing inputs. Supply the bytes and repeat the same
call. Delivery refusals leave all memory intact. GET_PATH can also return the guest
error -1 with a last-error update as described above. Report `UNSUPPORTED` at the owner.
Size queries are read-only. A completed guest failure can publish `last_error`, a header
or a valid path prefix. Preserve the incoming error word on submission.

### Mapping and drawing

- `dc` and `source_dc` are `MAP_WORDS` each. Zero selects identity. With `mapped_dc=1`,
  set signed `window_x/y`, `viewport_x/y` and nonzero `window_cx/cy`, `viewport_cx/cy`.
  `world=1` adds finite, invertible FLOAT `m11 m12 m21 m22 translate_x translate_y`.
  `rtl=1` mirrors against the bound surface width. Pen width and geometric dashes
  use horizontal device scale. `cosmetic=1` fixes the width at one device pixel.
  Supply the brush origin in device units. Current position stays logical. Immediate
  strokes add their device displacement, paths store device nodes and GET_PATH maps back.
- `clip` holds normalized effective device RGNDATA. INTERSECT_CLIP and EXCLUDE_CLIP
  map the logical box. CLIP_BOX, PT_VISIBLE and RECT_VISIBLE read that effective
  region in `area`. CLIP_BOX writes a logical RECT to `result` and returns complexity.
  Region painting takes logical RGNDATA. Mapped FRAME_RGN sweeps the region and its
  four translated copies in logical coordinates, removes runs inside all four, and
  merges adjacent equal bands in scratch. It maps each remaining RECT's two opposite
  corners, takes their signed words and orders them. Mapped pieces paint in band order
  even where their device rectangles overlap under shear. GRADIENT_FILL walks
  each clip piece in mesh order. FLOOD_FILL uses scanline seeds and a visited byte per
  cell, reserving 9 times the rectangular clip area plus 4 bytes. An empty clip
  still reserves the initial word. Areas above floor((INT_MAX - 4) / 9) cells
  return UNSUPPORTED before multiplying by the per-cell size.
- LINE_DDA takes `x y end_x end_y` with no DC. It writes consecutive POINTs to
  `result`, excluding the end, and returns BOOL. Divide outputBytes by eight for count.
- SET_PIXEL, GET_PIXEL, NEAREST_COLOR, NEAREST_INDEX and STRETCH_DIBITS return 1
  with their signed or unsigned guest answer in `value`. A rejected operation returning
  zero leaves `value` alone. SET_PIXEL takes `rop2` and `color`. GET_PIXEL reads through
  the clip. DIBINDEX preserves a representable index for direct ink. PALETTEINDEX
  looks up the selected logical palette and falls back to its first entry.

### Transfers

- Set `custom=1` and `red green blue` in `dest_masks`, `src_masks`, `tile_masks` or
  `pen_tile_masks` for non-native 16- or 32-bit channel masks. As in masksOf, use 32, 16 or
  RGB_565 for native layouts. Add each relative Masks offset to the chosen base.
  BITMAP_BRUSH and BITMAP_INK also need `tile_bytes tile_ready` and
  `pen_tile_bytes pen_tile_ready` respectively. The size covers the descriptor.
  `tile_indices=1` interprets the brush's indexed table as u32 logical palette indices.
  `pen_tile_indices` does the same for the pen. Zero means pixel words. The pen masks
  start at `dib_mode`, the pen flag aliases `dib_offset`. V1 uses the brush settings for
  both roles. V2 resolves the roles separately even when they name one descriptor.
  CHECKER_BRUSH alternates black and white from the origin for the gray invert brush.
- Select `BIT_BLT` for BitBlt even with `src.id=0`. It and `MASK_BLT` preserve signed
  mapped extents, including with a null mask. Negative device extents fail. Select
  `PAT_BLT` with no source for PatBlt. It orders mapped corners and applies the RTL
  edge adjustment. V1 retains the old source-free `BIT_BLT` spelling for PatBlt.
  In device coordinates the original owners also accept source-free `BIT_BLT`.
- BIT_BLT and MASK_BLT take a source origin. For a mask bind a one-bit surface at
  `mask_bitmap` with no match table and set `mask_x mask_y`. Its second color selects
  the foreground ROP3. Clear or missing pixels use the high byte of ROP4. An absent
  mask selects the foreground throughout. For a live one-bit destination used as its
  own mask, set V2 `mask_is_dest=1` (alias of `dib_size`). Copy the destination binding
  into `mask_bitmap` and clear just the mask's `matches`. The two must have identical
  pixel and palette ranges, layout and dimensions. Each run samples the first pixel
  of the next run before writing. Unmarked and partial overlaps remain BAD_RECORD.
  PLG_BLT takes three POINTs in `info`,
  signed source extents and an optional mask. DRAW_PICTURE takes straight BGRA in `src`.
- Use view identity independently of physical overlap. Matching views move rows away
  from the displacement, saving a row when layouts cross. Matching-view stretches
  snapshot their source per clip piece. Distinct views can observe earlier writes,
  including the aligned row reader's reuse of a sampled band. STRETCH_BLT adjusts
  negative origins and shortens forward AND/OR folds onto one pixel.
- ALPHA_BLEND takes a packed `blend_function` and `same_dc` for overlap checks.
  Invalid arguments can set error 87. TRANSPARENT_BLT takes a COLORREF in `key`.
  Both check the logical signs and the full mapped source span before narrowing for
  sampling. Alpha overlap also uses full device spans. As in deviceRect, the far
  corner is the sum of two signed inputs in Number precision. BitBlt's mappedView
  takes the signed low word of the destination sum before projection.
- A call whose bounds are the pixels it writes (`tracks_pixels`: the copies, blends, fills,
  polygons, GLYPHS, SET_DIBITS_TO_DEVICE, DRAW_PICTURE) can bind `result` to a resident 16-byte device RECT
  holding accumulated bounds. Start empty with four zero words. Each pixel write
  expands the RECT. Keyed skips and rejected calls leave it untouched.

### Ready text

GLYPHS and TEXT_EXTENT bind `point_count` descriptors in `points` with `inputs_ready=1`.
Each GLYPH_BYTES record has `coverage_lo hi bytes ready` (all prefixed `coverage_`),
`glyph_width glyph_height glyph_pitch glyph_left glyph_top advance`. Coverage is A8,
top down. Pitch is bytes. The last row needs only its active bytes. Empty glyphs can
omit coverage. Supply an optional prefix of signed device advances in `counts`,
length `ring_count`. TEXT_EXTENT reads descriptors and advances only. Both return 1
and publish `text_width`. GLYPHS uses `x y text background opaque rop2 cell_height
ascent text_align text_flags`. With `has_rect=1`, `src_x src_y src_width src_height`
are the logical RECT endpoints for ETO_OPAQUE and ETO_CLIPPED. Text takes the mapped
origin as signed words. Transformed edges keep Number precision through ordering,
the RTL column adjustment and intersection with each device clip piece. Only visible
spans become pixel indices. An empty run can still fill the requested rectangle.
Glyph metrics and coverage are already at device scale.
TA_UPDATECP uses and updates the current position. An open path acknowledges text
without recording an outline or publishing an advance.

### Palette and DIB calls

Bind raw PALETTEENTRY words in `logical` and `source_pal`, with live counts in
`logical_count` and `source_pal_count`. Capacity is in bytes. Use `stock=1` for
read-only stock entries. LOAD_PALETTE reads LOGPALETTE from `info` into `logical`
and publishes the version in `value` and the count in `logical_count`. The handle
owner assigns the object number. For ranges, `x` is the first slot and `width` the requested
count. SET_PALETTE and ANIMATE_PALETTE read `info`. GET_PALETTE and SYSTEM_PALETTE
write `result`. SYSTEM_PALETTE returns zero even after writing. RESIZE_PALETTE takes
the new count in `width`. It and HALFTONE_PALETTE publish `logical_count` on success.
REALIZE_PALETTE returns zero on the true-color display. DEFAULT_TABLE writes the
default pixel table for depth `width`. SET_TABLE and GET_TABLE use RGBQUADs at
`info` and `result` respectively against the indexed `dest` palette. REFRESH_TABLE
takes normalized WORD indices in `info` and updates that same live table.

- PARSE_DIB reads CORE or INFO headers from `info`. Set `usage` to 0 for RGBTRIPLE
  or RGBQUAD, 1 for WORD indices or 2 for implicit indices. It returns 1, publishing
  `src.columns rows format entries`, `dib_mode dib_red dib_green dib_blue dib_size`
  and pixel words in `result`. SECTION_TABLE enforces section rules and pads to full
  depth. For usage 1 it appends the normalized WORD indices and sets `value` to their
  count. Use a fresh command for the transfer, binding the table as the source palette.
- STRETCH_DIBITS uses the tail DIB fields and `dib_offset`, keeping ROP and brush
  available. Give RLE its exact stream length after the prefix. RLE scratch holds
  one u32 per image pixel. A top-down positive one-to-one SRCCOPY uses ySrc directly.
  Other requests count the source box from the bottom. The answer can be negative.
  A visible uncompressed transfer overlapping its destination snapshots all
  `src.bytes` in scratch, including any DIB prefix, before its first write.
- SET_DIBITS uses the earlier DIB fields including `compression`, masks, `start_scan`
  and `scan_lines`, plus `usage`. Supply only the given scans. Decode, encode, device
  copy and SET_DIBITS snapshot aliased input. DECODE_DIB and ENCODE_DIB also accept a
  region clip in surface coordinates. Clipped export preserves the unselected bits.
- GET_DIBITS takes the bitmap in `src`, the mutable header and table in `info`,
  first scan in `y`, count in `height` and raw output binding in `dest`. Zero count or
  absent destination describes the bitmap. Set `no_alpha` to drop the high byte and
  `mode=1` for a 16-bit DDB. outputBytes gives the bits length. Full strides include
  zero padding and out-of-bitmap rows. Only rows within the bitmap count. Overlapping
  output uses scratch for all supplied rows before publishing the bits.

[gdi.itest.js](gdi.itest.js) is a separate differential gate. Regenerate both byte
images centrally before running it. It compares seeded transfers, ready glyphs,
mapped geometry, scan exchange, tables, errors and retries with the graphics and
gdi32 implementations. The memory64 case addresses the command, scratch and bindings
above 4 GiB and guards the corresponding low bytes. Directed cases include mapped
ExtTextOutA edges beyond signed LONG, negative viewport extents, RTL, padded rows,
empty and single-column floods and an overlapping top-down StretchDIBits. The
long clipped line uses only its visible segment in JS to avoid billions of hidden steps.
The gate compares a full 1024-pixel diagonal through WidenPath and GetPath, with a
short path, relocation, scratch alias and retry. It covers reflected source-free ROPs,
mapped widths beyond 2^32, bounds, live masks, independent DIB pen and brush formats,
rotated and sheared frames, FLOAT AngleArc pixels and recorded cubics.

## НЕ НАПИСАНО

- Presentation. HDC, HBITMAP, HPEN,
  HBRUSH, HRGN, HFONT and HPALETTE ownership, object selection, DC defaults,
  SaveDC/RestoreDC, the bounds of a line, a box or a gradient, and guest last-error
  publication belong to the handle adapter. It must retain the selected, meta, visible
  and system regions, combine them into the effective clip and visit live palette links.
  LINE_DDA supplies arguments only. Guest callback invocation stays outside.
- Text decoding, font selection, spacing policy, shaping, rasterizing glyphs, the
  built-in five-by-seven face and outline construction. Only ready runs enter here.
- Discontiguous pages, borrowed mappings aliasing at distinct addresses, parent
  views outside their allocation, file-backed sections, writable overlaps with tiles,
  mask overlaps outside the explicit destination mode and custom callbacks.
- Immediate mapped shapes that need stroke centres or ellipse arithmetic can
  return UNSUPPORTED at absolute device coordinates of 2^52 or above. The check
  includes curve bounds and input vertices. It does not apply to GLYPHS, FILL_RECT
  or FRAME_RECT. The gate checks this refusal before a retry with a smaller scale.
- Scratch and reported output must fit a positive i32, including the path header and
  the pre-merge WidenPath grant. Immediate curve generation, individual cubic step
  counts and recorded POINT input counts still have a 1048576 limit. AngleArc path
  recording refuses quarter indices reaching 2^53 where adding one can stop advancing.
  Trigonometric ties can differ by one pixel.
- A device copy preflights the source rectangle even behind region holes. A visible
  DIB stretch requires the complete image through its last active byte. Shape and DIB
  palette lookups can follow raster order across multiple clip pieces. Cache eviction
  can differ at rollover. Indexed gradients share the reference's undithered
  approximation.
