# DirectDraw drawn in Rust

Status: plan, no code (2027-01-02). By reading, over 1f3ee2e3f5; nothing here was measured.

## What is there

| `graphics/ddraw` | Lines | What it is |
| --- | --- | --- |
| `blit.js` | 885 | every pixel DirectDraw writes: Blt and BltFast |
| `objects.js` | 3,250 | surfaces, flip chains, palettes, clippers: who owns whom, counts, error codes. No pixel |
| `caps.js`, `structs.js`, `constants.js` | 857 | which descriptions are taken, how structures lie, numbers. No pixel |

The methods a program calls are in `seam/ddraw.js` (2,803 lines), which reads the arguments and calls `blit.js`.

- **Surfaces** lie in guest memory, each bytes at an address with a pitch. A flip moves no pixels: the addresses change
  places. The screen is told of the visible primary after each Lock, Blt and Flip (`onPresent`), with its palette.
- **Direct3D 7** has the surfaces it draws into and its textures; before a blit reads or writes one, its pixels are
  brought back (`pixelsAwaited`). A colour fill of a render target may be made on the GPU (`colorFilled`).
- **GDI** draws into a surface by GetDC: that is gdi32 over the same bytes, and moves with GDI.

## Why GDI's operations do not do it

| | DirectDraw | `gdi/raster-rust` |
| --- | --- | --- |
| Source key | a range, over the bits that are colour | one RGB value |
| Destination key, depth fill by a mask, DXTn blocks | yes | no |
| Formats | any channel masks; channels rounded to the nearest level | 555, 565, 24, 32; masks on a DIB's side alone |
| Clip | a list of rectangles | one rectangle |
| Eight bits | the indices themselves; no palette asked | a colour looked up where palettes differ |

A plain copy, fill or stretch is the same in both, but one Blt may have any of these together, and a sprite is a few
hundred pixels: to choose between two modules and fill a command of 182 words costs a small blit more than its pixels (a
guess). So Blt is one operation of its own, small, and no rasterizer: no lines, text, brushes or raster operations.

## How

1. `ddraw/blit-rust/lib.rs`, some 500 lines (a guess): copy, fill, stretch by flooring, mirror, both keys, the clip list,
   conversion by masks, depth fill. DXTn blocks by the decoder that is in Rust already, had by its file, not copied.
   A surface is described once, as its format or address changes, in the run's memory; a call hands over two places, the
   rectangles and the keys.
2. The gate: seeded blits over `blit.js` and the Rust, both widths, surfaces that overlap; the answer and every byte of
   both surfaces equal, the pitch's padding too. Each refusal by its code.
3. Surfaces that do not lie in one piece are gathered and put back, as GDI's are; by one helper for both.
4. `blit.js` leaves the package in the same change and stays as the tests' reference.

## What is not in it

The object model stays in JavaScript: a program makes its surfaces as it starts, and nothing of it runs for a pixel. Lock,
Flip and GetDC run a few times a frame; whether they are worth guest code is to be measured first.
