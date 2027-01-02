/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The drawing half of gdi32: typedefs and the semantics they imply.
 *
 * The bookkeeping half (`win32/gdi32/`) owns what is drawn *with* -- the object
 * table, the pens, brushes, fonts and bitmaps, and the struct offsets they are
 * read from. This half owns what happens to pixels, and it reaches the other
 * half's objects through the same table rather than keeping a second copy of
 * them.
 *
 * Decisions made here, which the functions below must not relitigate:
 *
 * - **Colours are 32-bit BGRX, a surface is as deep as it is.** What a pen, a
 *   brush or a source shows is a pixel, the little-endian DWORD `0x00RRGGBB`, which
 *   is the byte order (B, G, R, X) a 32bpp DIB has on disk; a COLORREF is
 *   `0x00BBGGRR`, so the two differ by a red/blue swap. A surface turns a pixel into
 *   its own word -- an index, sixteen bits -- and a raster operation combines words,
 *   as Windows' own pictures show in every format (Wine's dib.c); blending, HALFTONE
 *   and text's edges mix colours, and stay on pixels (`words.js`).
 * - **Two pitch rules, and the caller says which.** A DIB pads each row to a
 *   four-byte boundary; a device-dependent bitmap pads to two. Both are
 *   `pitchFor()`, and a surface handed to us by something that already chose a
 *   stride keeps that stride instead. One pixel per row of error is invisible
 *   at the first row and unmistakable by the last.
 * - **Row order is a property of the surface, not of the drawing.** Every
 *   drawing coordinate has its origin at the top-left. A bottom-up surface --
 *   which is what a DIB with a positive height is -- reverses only in the one
 *   function that turns a y into a byte offset.
 * - **Raster operations are decoded, not enumerated.** The high byte of a ROP3
 *   index *is* its truth table over (pattern, source, destination); the fifteen
 *   named codes are entries in a table of 256 and get no special handling. The
 *   operation is bitwise over the whole of the surface's word, which is why
 *   NOTSRCCOPY sets a 32-bit pixel's unused byte as well.
 * - **The filling convention is Windows': leading edge in, trailing edge out.**
 *   A filled rectangle covers `[left, right)` by `[top, bottom)`. A shape drawn
 *   with a pen outlines that same half-open rectangle, so its border sits on
 *   `right - 1` and `bottom - 1` and the figure never writes a pixel the next
 *   tile along would also write. `LineTo` draws from the current position up to
 *   but not including its endpoint, for the same reason.
 * - **Clipping is one rectangle.** Regions are a separate piece of work; a
 *   rectangle is what a DirectDraw clipper and an `ETO_CLIPPED` call need.
 *
 * @typedef {Object} Surface
 * @property {number} width
 * @property {number} height
 * @property {number} pitch          Bytes between the starts of two rows.
 * @property {boolean} topDown       False when row zero is the bottom row.
 * @property {Uint8Array} bytes      The whole allocation the rows live in.
 * @property {number} offset         Where row zero starts inside `bytes`.
 * @property {(x: number, y: number) => number} read     Raw 32-bit pixel.
 * @property {(x: number, y: number, pixel: number) => void} write
 * @property {(left: number, top: number, right: number, bottom: number, pixel: number) => void
 *     } [fill]  Every pixel of the half-open rectangle written as `write` writes one, in
 *     runs rather than a call a pixel.
 * @property {(y: number, x: number, count: number, into: Uint32Array, at: number) => void
 *     } [readRow]  A run of a row's pixels, each as `read` answers it, into `into` from `at`:
 *     what a blit from a source of any depth reads a row by.
 * @property {Uint32Array | null} [words]
 *           Its pixels as words, a row `pitch / 4` words apart from the first
 *           stored one, when each word is the pixel itself; null or absent
 *           when it is not.
 * @property {number} [depth]  How deep the picture is it was read from, where that is not its own.
 * @property {() => boolean} [stands]  Whether its bytes still are the pixels' (`rows.js`).
 * @property {(pixel: number) => number} [toWord]  The word the surface holds for a pixel.
 * @property {(y: number, x: number, count: number, into: Uint32Array, at: number) => void
 *     } [loadWords]  A run of a row's words, as they are held.
 * @property {(y: number, x: number, count: number, from: Uint32Array, at: number) => void
 *     } [storeWords]  The run put back.
 * @property {string} [layout]  How a word is made up: equal for surfaces that hold the same
 *           word for a colour, but for their colour tables.
 * @property {number[] | null} [palette]  What an index means, up to eight bits.
 * @property {(pixel: number) => number} [nearest]
 * @property {{ root: Surface, left: number, top: number, over: boolean }} [of]  The surface it is
 *           a view of, where on it, and whether it hangs past an edge of it.
 * @property {(into: Uint8Array, rect: Rect) => void} [gather]  Brings a rectangle's bytes to a
 *           copy of the whole, where the surface lies in no one piece (`rows.js`).
 * @property {(from: Uint8Array, rect: Rect) => void} [scatter]  Takes them back from it.
 * @property {number[] | null} [masks]  Its channels, for a layout of its own.
 * @property {string} [format]  Which of the two a 16-bit surface is.
 *           What a write of `pixel` reads back as: the entry an indexed
 *           surface would store, the colour sixteen bits keep. A 32-bit
 *           surface keeps the pixel whole, its unused byte included.
 * @property {number} [bitCount]     How deep its own pixels are, 32 where it does not say.
 * @property {boolean} [alpha]
 *           False for a 32-bit surface whose unused byte is no alpha: a BI_BITFIELDS DIB
 *           names three channels, and a gradient writes no fourth.
 * @property {boolean} [mono]
 *           A monochrome device-dependent bitmap, which a blit converts to and
 *           from other kinds by the device context's colours rather than by
 *           nearest colour: its 0 bits become the destination's text colour
 *           and its 1 bits the background colour, and a source pixel equal to
 *           the source's background colour becomes 1 in it and every other
 *           pixel 0. A one-bit DIB is not one of these: its bits index a
 *           colour table like any indexed DIB's.
 */

/**
 * A rectangle in the half-open convention above: the pixel at `right` is the
 * first one *not* covered.
 *
 * @typedef {Object} Rect
 * @property {number} left
 * @property {number} top
 * @property {number} right
 * @property {number} bottom
 */

/**
 * What a brush contributes at a given surface coordinate. Solid brushes ignore
 * both, hatched ones fold in the brush origin, and a pattern brush tiles.
 *
 * The raw 32-bit pixel the pattern shows at a point; `solid` is that pixel
 * when it is the same everywhere.
 *
 * @typedef {((x: number, y: number) => number) & { solid?: number }} PatternSource
 */

/**
 * The font measurements text positioning is driven by. They arrive injected
 * because the bookkeeping half is what a program asks for them, and a second
 * estimator here would be a second answer to the same question.
 *
 * @typedef {Object} TextMetrics
 * @property {number} cellWidth    Advance from one character origin to the next.
 * @property {number} cellHeight   Full line height, ascent plus descent.
 * @property {number} ascent       Baseline offset from the top of the cell.
 * @property {<A>(text: string, read: (glyph: import("./fonts.js").Glyph, arg: A) => void,
 *     arg: A) => void} [glyphs]
 *           The font engine's glyphs of a string in the selected font, one after another, read
 *           in place (`fonts.js` `StringReader`), when there is an engine: each carries
 *           its own advance, and `cellWidth` is then only an average.
 */

/**
 * A device context, as far as drawing is concerned: pixels, the objects
 * selected into it, and the state that says how they are applied.
 *
 * @typedef {Object} DrawingContext
 * @property {Surface} surface
 * @property {Rect} clip
 * @property {number} pen
 * @property {number} brush
 * @property {number} font
 * @property {number} textColor
 * @property {number} bkColor
 * @property {number} bkMode
 * @property {number} rop2
 * @property {number} textAlign
 * @property {number} stretchMode
 * @property {{ x: number, y: number }} position
 * @property {{ x: number, y: number }} brushOrigin
 */

// Intentionally no runtime exports: types are used through JSDoc-import.

/**
 * Reads `length` bytes of a supplied row from byte `from`, where they lie, into `into`.
 *
 * @typedef {(row: number, from: number, length: number, into: Uint8Array, at: number) => void}
 *     DibRows
 */

/**
 * @typedef {{ rows?: DibRows, inPlace?: () => Uint8Array | null } & DibParts} DibImage
 *     Read where the program has it, if that is one piece (`inPlace`); else, uncompressed, by its
 *     `rows`, where it has them, instead of its `bits`.
 */

/**
 * @typedef {Object} DibParts
 * @property {import("../../win32/gdi32/structs.js").BitmapInfoHeaderFields} header
 * @property {Uint8Array} bits
 * @property {number} [offset]     Where the first supplied row starts inside `bits`.
 * @property {number[]} [colors]   The colour table, as 32-bit pixels.
 * @property {number[]} [masks]    A BI_BITFIELDS DIB's red, green and blue masks.
 * @property {number} [startScan]  Which DIB row the supplied rows begin at.
 * @property {number} [scanLines]  How many rows are supplied; the whole image by default.
 */

/**
 * A TRIVERTEX: a point, in the surface's coordinates, and its colour, each
 * channel sixteen bits.
 *
 * @typedef {{ x: number, y: number, red: number, green: number, blue: number,
 *     alpha: number }} Vertex
 */
