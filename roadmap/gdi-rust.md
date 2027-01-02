# GDI drawn in Rust

Status: plan, agreed to in substance (the owner, 2027-01-02: all of the graphics in Rust), no code joined yet. By
reading, over cloud/cork-quality 2fc1ba2ef2; what was not measured is marked.

## What is there

| | JavaScript, `graphics/gdi` | Rust, `graphics/gdi/raster-rust` |
| --- | --- | --- |
| What it is | drawing for gdi32: 5,258 lines of copies, brushes, shapes, DIB rows, gradients, floods, text; 2,193 of surfaces, fonts and the screen | one function, `draw`, over a command of 182 words; 6,938 lines, off, with a gate of its own against the JavaScript |
| Its face | `createGdiDrawing`: some forty methods by HDC, in device pixels | an operation for each of them, device or logical |
| Who calls | gdi32 (`drawing.js`) and the window painter, by nothing else | nobody |

gdi32 keeps what it has: handles, selection, mapping, regions, paths, metafiles. The crate can do regions, paths and
mapping too; they move in a later step, once the pixels have.

## Where the data is

- **Pixels: in the run's memory already.** A DIB section is the program's own, a device bitmap is held in the guest's
  arena (`hold`), the screen and each window lie in guest memory (`gdi/screen.js`). The crate takes a place in that
  memory, which a view has (`byteOffset`): nothing is copied.
- **Glyphs**: made by the browser's canvas in `fonts.js`, kept in a page of the run's. Rust is given coverage.
- **The crate's own**: the command, 728 bytes a process; scratch, taken as a stretch or a flood asks for it and kept at
  its largest; 32,772 bytes of remembered colours for each palette bitmap a context has selected. The module is 221 KB
  of wasm. The process's heap has none of it.

## What is missing

1. **Who opens it**: an adapter with `createGdiDrawing`'s face that fills the command (new, some 600 lines, a guess).
2. **Memory that lies apart.** A surface whose frames are not in a row has no place (`gdi/rows.js`). It is gathered into
   a place of the run's, drawn on and put back. How often a program has one: not measured.
3. **Text before it is pixels**: decoding, the font chosen, spacing, and the five-by-seven face where there is no canvas.
   That stays in JavaScript, as the canvas is the browser's.
4. **Refusals**: coordinates past 2^52, an area past 238 million pixels in one flood, a mask lying across its
   destination in part. Each is a loss by name (`divergence(api, detail, 'loss')`), never another way.

## How it is joined

1. The adapter, in `gdi/`, chosen by the one word `graphics.rust`, with no way back: what has no operation is said.
2. The gate: gdi32's own handlers over both, seeded, each depth and both widths; the answers, the current position and
   every byte of every surface, padding too, are equal. The tests of `gdi/*.test.js` run over the adapter as well.
3. In the same change the package loses `context.js`, `blit.js`, `brush.js`, `dib.js`, `flood.js`, `gradient.js`,
   `rop.js`, `shapes.js`, `whole-pixels.js`, `words.js` and the drawing half of `text.js`. They stay as the tests'
   reference.
4. Then `images-rust`, the same way.
