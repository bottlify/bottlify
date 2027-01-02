# DirectDraw in Rust

Status: plan, nothing joined (2027-01-02). The crate is there, off: wave 8 of
[`d3d-device-rust`](../modules/core/src/layers/graphics/d3d-device-rust/README.md). This page says what it takes the
place of and what it waits for; the crate's own plan is [`d3d-device-in-rust.md`](d3d-device-in-rust.md).

## What is there

| today, JavaScript | lines | in the crate |
| --- | --- | --- |
| `ddraw/blit.js`: every pixel of Blt and BltFast | 885 | `dd_blt` |
| `ddraw/objects.js`: surfaces, chains, palettes, clippers, counts | 3,250 | `dd_root`, `dd_create`, `dd_surface`, `dd_palette`, `dd_clip`, `dd_ref` |
| `ddraw/caps.js`, `structs.js` | 611 | in the same calls |
| `seam/ddraw.js`: a program's calls, COM, windows, modes | 2,803 | not there: it stays, and calls the crate in place of the objects |

Its gate compares it with those files, both widths. GDI's crate is no part of this: a key there is one colour and here a
range, and it has no depth fill and no DXTn. What a program draws by a surface's GetDC is GDI's, over the same bytes.

## How fast it blits

Microseconds a blit, onto 640x480, one device, node 24.24.0, memory of 32 bits, a cloud machine of 4 cores with nothing
beside; each the median of 9, two runs, the second given. `blit.js` was given a plain memory, not the guest's port, which
costs it more in the engine. Not measured in a browser or a game.

| | 8 bits: JavaScript, Rust before, Rust | 16 bits | 32 bits |
| --- | --- | --- | --- |
| copy | 50, 3,456, 11 | 107, 3,634, 28 | 216, 3,505, 87 |
| fill | 32, 2,361, 9 | 113, 2,367, 21 | 118, 2,346, 40 |
| stretched from 320x240 | 3,696, 4,097, 335 | 4,517, 4,112, 337 | 7,076, 4,079, 354 |
| sprite, 32x32 | 2.9, 13, 1.0 | 2.6, 13, 1.2 | 2.9, 13, 1.4 |
| the same with a source key | 4.9, 14, 3.4 | 7.8, 14, 3.8 | 10, 14, 3.7 |

It went by a pixel, each through every question a blit can ask. Joined so, a screen copied each frame would have cost 3.5 ms
more. Now a copy or a fill goes by rows, and a stretch and a key by a loop of the pixel's size. Still by a pixel: a
destination key, a depth fill, a change of format, DXTn.

## What it waits for

`dd_blt` takes the crate's own surfaces, so the blit cannot be joined alone: two owners of a surface would part. What is
missing is what the crate's plan lists for Direct3D, and is done once for both:

1. **The count of references** in the word the program's AddRef moves. There for devices (`countAt`); DirectDraw's objects
   have a count for each generation of the interface, and `dd_ref` keeps them itself.
2. **Storage as we have it**: a surface whose pages are away or apart. The crate takes one window of the program's memory.
3. **Room**: 4,096 objects at most, fixed as it is opened.

## How it is joined

1. The three above, in the crate, each with a test.
2. `seam/ddraw.js` over the crate, the whole of it in one change, with no way back; its tests and `ddraw-widths.itest.js`
   run over it. `objects.js`, `blit.js` and `caps.js` leave the package and stay as the gate's reference.
3. Direct3D 7 keeps its surfaces by the same numbers (`join7`), when its device is joined; until then the seam tells it of
   a surface as it does today.
