# DirectDraw in Rust

Status: joined (2027-01-02). Every surface, chain, palette and clipper of a process is a row of the crate's
table (`dd_*`, wave 8 of [`d3d-device-rust`](../modules/core/src/layers/graphics/d3d-device-rust/README.md)),
and every pixel of Blt and BltFast is its. The crate's own plan is [`d3d-device-in-rust.md`](d3d-device-in-rust.md).

## Who does what

| | |
| --- | --- |
| the crate, `dd_*` | the objects, their counts, chains, locks, keys, modes, and the blits |
| `ddraw/table.js`, `surface.js` | an object as this thread holds it: a number, its row read in place, its calls; where its pixels lie for a blit |
| `ddraw/objects.js` | a root: its window and the application's activation, which interface shares whose count, whose memory a surface gets, who is told of what |
| `seam/ddraw.js` | a program's calls, COM, windows and display modes |

The JavaScript it took the place of stays in the tests as the reference (`ddraw/*.reference.fixture.js`). Two gates
hold the crate to it: `ddraw/objects.itest.js`, seeded programs of calls through the objects, both widths of a program
and of the memory, pixels in place and apart; and the crate's own `ddraw.itest.js`.

## Where the two part

The reference was wrong, and the gates go round it:

1. A flip between the program's own memory and the runtime's left each surface saying whose its old memory was: the
   program's was given to the heap, the runtime's never.
2. A flip between surfaces of two sizes had one drawn past its end: it is refused.
3. A surface, palette or clipper whose last reference the program took back while another object held it stayed there,
   gone, and was released again with its holder: it is let go of.
4. The clipper a surface has, set on it again, ended if the surface's was its last reference.
5. A blit into DXTn blocks at an address past 4 GiB took the blocks for the texels it had decoded them into.

Said as a loss, once, where there was no bound before: 16,384 objects, and 16 locks of one surface at once.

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

In the engine: `tools/fixtures/ddraw-frames-program.mjs`, 640x480, node 24.24.0, a stand-in for the GPU, the same
machine, three runs of each by turns. A frame of it took 9.9 to 10.1 ms and takes 3.0; one with Direct3D 7 drawing on
the surface 11.1 to 11.5, and takes 5.9 to 6.4. The process's memory is the same or less. Not measured in a browser or
a game.

Still by a pixel: a destination key, a depth fill, a change of format, DXTn.

## What is left

1. Direct3D 7 keeps its surfaces by the same numbers (`join7`) when its device is joined; until then it reads the
   objects as it read the JavaScript ones.
2. The count of references is the crate's for each generation of the interface, not the word a program's AddRef moves:
   what the guest moved by itself is brought to it by the bridge, as it was to the JavaScript.
