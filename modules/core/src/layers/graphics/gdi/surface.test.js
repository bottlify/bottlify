/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    MONOCHROME,
    RGB_555,
    RGB_565,
    clearSurface,
    colorToPixel,
    createSurface,
    ddbPitch,
    dibPitch,
    expand16,
    intersectRect,
    isEmptyRect,
    narrow16,
    pixelToColor,
    surfaceBounds,
    surfaceForDdb,
    surfaceForDibSection,
    viewOf,
} from './surface.js';

test('a DIB row is padded to four bytes and a bitmap row to two', ()=>{
    // Three pixels of eight bits is three bytes of content: a DIB rounds that
    // to four and a device-dependent bitmap to four as well, but at 24 bits per
    // pixel the two part company.
    assert.equal(dibPitch(3, 8), 4);
    assert.equal(ddbPitch(3, 8), 4);
    assert.equal(dibPitch(3, 24), 12);
    assert.equal(ddbPitch(3, 24), 10);
    assert.equal(dibPitch(1, 1), 4);
    assert.equal(ddbPitch(1, 1), 2);
    assert.equal(dibPitch(17, 32), 68);
});

test('a red pixel and a red COLORREF are not the same number', ()=>{
    const red = 0x000000ff;
    assert.equal(colorToPixel(red), 0x00ff0000);
    assert.equal(pixelToColor(colorToPixel(red)), red);
    assert.equal(colorToPixel(0x00123456), 0x00563412);
});

test('a row lands where the pitch says, not where the width does', ()=>{
    // A pitch wider than the pixels is the case that catches a loop indexing by
    // width: the second row starts at byte 24, not at byte 12.
    const surface = createSurface({ width: 3, height: 2, pitch: 24 });
    surface.write(0, 1, 0x00abcdef);
    const bytes = surface.bytes;
    assert.equal(bytes[24], 0xef);
    assert.equal(bytes[25], 0xcd);
    assert.equal(bytes[26], 0xab);
    assert.equal(bytes[12], 0, 'nothing may be written in the padding of row zero');
    assert.equal(surface.read(0, 1), 0x00abcdef);
});

test('a bottom-up surface reverses rows and nothing else', ()=>{
    const bytes = new Uint8Array(dibPitch(2, 32) * 2);
    const up = createSurface({ width: 2, height: 2, bytes, topDown: false });
    up.write(1, 0, 0x00112233);
    // Drawing coordinates always have their origin top-left, so y = 0 is the
    // top row of the picture and the last row of the memory.
    assert.equal(bytes[dibPitch(2, 32) + 4], 0x33);
    assert.equal(up.read(1, 0), 0x00112233);
    assert.equal(up.read(1, 1), 0);

    const down = createSurface({ width: 2, height: 2, bytes: new Uint8Array(bytes.length) });
    down.write(1, 0, 0x00112233);
    assert.equal(down.bytes[4], 0x33);
});

test('an unaligned surface reads back exactly what it wrote', ()=>{
    // A byte offset of one makes the 32-bit fast path illegal; the fallback has
    // to agree with it pixel for pixel or the seam only appears on odd strides.
    const bytes = new Uint8Array(1 + (12 * 2));
    const surface = createSurface({ width: 3, height: 2, pitch: 12, bytes, offset: 1 });
    surface.write(2, 1, 0x00fedcba);
    assert.equal(surface.read(2, 1), 0x00fedcba);
    assert.equal(bytes[0], 0, 'the byte before the surface stays untouched');
    assert.equal(bytes[1 + 12 + 8], 0xba);
});

test('a surface refuses memory too small for its rows', ()=>{
    assert.throws(()=>createSurface({
        width: 4, height: 4, bytes: new Uint8Array(16),
    }), RangeError);
    assert.throws(()=>createSurface({ width: 0, height: 4 }), RangeError);
});

test('rectangles intersect and report emptiness the half-open way', ()=>{
    const a = { left: 0, top: 0, right: 10, bottom: 10 };
    const b = { left: 5, top: 5, right: 20, bottom: 6 };
    assert.deepEqual(intersectRect(a, b), { left: 5, top: 5, right: 10, bottom: 6 });
    assert.equal(isEmptyRect(intersectRect(a, { left: 10, top: 0, right: 20, bottom: 10 })), true);
    assert.equal(isEmptyRect({ left: 0, top: 0, right: 1, bottom: 1 }), false);
});

test('byte-exact: an eight-bit surface stores the nearest palette index', ()=>{
    // Entries chosen so that a metric on the wrong channels, or one that
    // compares the packed number rather than the colours, picks differently:
    // 0x00ff0000 is numerically nearer 0x00fe0000 than 0x00000010 is, but
    // 0x00200000 is nearer black than red by any colour distance.
    const palette = [0x00000000, 0x00ff0000, 0x0000ff00, 0x000000ff, 0x00fe0000];
    const surface = createSurface({ width: 4, height: 4, bitCount: 8, palette });
    assert.equal(surface.pitch, 4);
    assert.equal(surface.bitCount, 8);

    surface.write(0, 0, 0x00ff0000);
    assert.equal(surface.bytes[0], 1, 'an exact match wins over a nearer neighbour');
    surface.write(1, 0, 0x00200000);
    assert.equal(surface.bytes[1], 0, 'dark red is nearest black');
    surface.write(2, 0, 0x0010ff10);
    assert.equal(surface.bytes[2], 2, 'a green with a little red and blue is still green');
    surface.write(3, 3, 0x000000f0);
    assert.equal(surface.bytes[15], 3);
    // Red with a trace of blue: as far from black as from red on the other
    // two channels, so only a distance that counts red picks the red entry.
    surface.write(0, 1, 0x00ff0010);
    assert.equal(surface.bytes[4], 1);

    assert.equal(surface.read(0, 0), 0x00ff0000);
    assert.equal(surface.read(1, 0), 0, 'and reads back the entry, not what was asked for');
    assert.equal(surface.read(3, 3), 0x000000ff);
    assert.equal(Buffer.from(surface.bytes).toString('base64'), 'AQACAAEAAAAAAAAAAAAAAw==',
        'the whole buffer: row zero, the red at row one, the last corner, zeros elsewhere');

    assert.throws(()=>createSurface({ width: 1, height: 1, bitCount: 8 }), RangeError,
        'eight bits without a palette');
    assert.throws(()=>createSurface({ width: 1, height: 1, bitCount: 2 }), RangeError);
});

test('byte-exact: a four-bit surface packs its left pixel into the high nibble', ()=>{
    const palette = [0x00000000, 0x00ff0000, 0x0000ff00, 0x000000ff];
    const surface = createSurface({ width: 3, height: 2, bitCount: 4, palette });
    assert.equal(surface.pitch, 4);
    surface.write(0, 0, 0x00ff0000);
    surface.write(1, 0, 0x000000f0);
    surface.write(2, 1, 0x0000e000);
    assert.deepEqual([...surface.bytes], [0x13, 0x00, 0, 0, 0x00, 0x20, 0, 0]);
    assert.equal(surface.read(1, 0), 0x000000ff, 'the entry, not what was asked for');
    surface.write(0, 0, 0);
    assert.equal(surface.bytes[0], 0x03, 'a nibble written leaves its neighbour alone');
    assert.equal(surface.nearest(0x00f00000), 0x00ff0000);
});

test('byte-exact: a twenty-four-bit surface is three bytes a pixel, blue first', ()=>{
    const surface = createSurface({ width: 3, height: 1, bitCount: 24 });
    assert.equal(surface.pitch, 12, 'nine bytes of pixels, padded to a DWORD');
    surface.write(0, 0, 0x00abcdef);
    surface.write(2, 0, 0xff123456);
    assert.deepEqual([...surface.bytes], [0xef, 0xcd, 0xab, 0, 0, 0, 0x56, 0x34, 0x12, 0, 0, 0]);
    assert.equal(surface.read(2, 0), 0x00123456, 'there is no fourth byte to keep');
    assert.equal(surface.nearest(0xff123456), 0x00123456);
    assert.equal(createSurface({ width: 1, height: 1 }).nearest(0x0fffffff), 0x0fffffff,
        'thirty-two bits keep the whole pixel');
});

test('a write after the palette changed in place lands on the new entry', ()=>{
    // A palette-relative bitmap's colour table is refreshed in place when the
    // palette it indexes is filled or re-filled -- the array keeps its identity
    // and length, and only its entries change. A remembered answer from the
    // old table must not survive that.
    const palette = [0x00000000, 0x00ff0000];
    const surface = createSurface({ width: 2, height: 1, bitCount: 8, palette });
    surface.write(0, 0, 0x00ff0000);
    assert.equal(surface.bytes[0], 1, 'red is the red entry');
    palette[1] = 0x0000ff00;
    palette.push(0x00ff0000);
    surface.write(1, 0, 0x00ff0000);
    assert.equal(surface.bytes[1], 2, 'after the refresh, red is the third entry');
    assert.equal(surface.read(1, 0), 0x00ff0000, 'and reads back red, not green');
    assert.equal(surface.bytes[0], 1, 'the pixel written before the refresh keeps its index');
    assert.equal(surface.read(0, 0), 0x0000ff00, 'but now means what the table says it does');
});

test('byte-exact: a sixteen-bit surface narrows and widens with the top bits replicated', ()=>{
    for (const [pixel, packed] of [[0x00ff0000, 0xf800], [0x0000ff00, 0x07e0],
        [0x000000ff, 0x001f], [0x00ffffff, 0xffff]])
    {
        assert.equal(narrow16(pixel, RGB_565), packed);
        assert.equal(expand16(packed, RGB_565), pixel, 'full scale survives the round trip');
    }
    // 0x8410 is 10000 100000 10000: the midpoint of every channel widens to
    // 132, 130, 132, not to 128 -- the top bits are repeated into the low ones.
    assert.equal(expand16(0x8410, RGB_565), 0x00848284);
    assert.equal(narrow16(0x00848284, RGB_565), 0x8410);

    assert.equal(narrow16(0x00ff0000, RGB_555), 0x7c00);
    assert.equal(expand16(0x7c00, RGB_555), 0x00ff0000);
    assert.equal(expand16(0x4210, RGB_555), 0x00848484, 'five bits everywhere at 555');

    const surface = createSurface({ width: 3, height: 1, bitCount: 16, format: RGB_565 });
    assert.equal(surface.pitch, 8, 'six bytes of pixels, padded to a DWORD');
    surface.write(0, 0, 0x00ff0000);
    surface.write(1, 0, 0x00848284);
    surface.write(2, 0, 0x000000ff);
    assert.deepEqual([...surface.bytes], [0x00, 0xf8, 0x10, 0x84, 0x1f, 0x00, 0, 0],
        'little-endian words, the padding untouched');
    assert.equal(surface.read(1, 0), 0x00848284);

    const fifteen = createSurface({ width: 1, height: 1, bitCount: 16 });
    fifteen.write(0, 0, 0x00ff0000);
    assert.deepEqual([...fifteen.bytes], [0x00, 0x7c, 0, 0], '555 unless told otherwise');
});

test('a DIB section at any drawable depth is a surface, and the rest are not', ()=>{
    const memory = new Uint8Array(64);
    const bits = 0x1000;
    assert.equal(dibPitch(10, 8), 12);
    assert.equal(dibPitch(10, 16), 20);

    const eight = surfaceForDibSection(
        { width: 4, height: 2, bitCount: 8, bits, palette: [0, 0x00abcdef], topDown: true },
        memory, bits);
    assert.ok(eight);
    eight.write(1, 1, 0x00abcdef);
    assert.equal(memory[4 + 1], 1, 'row one at the pitch, index one for the second entry');
    assert.equal(surfaceForDibSection({ width: 4, height: 2, bitCount: 8, bits }, memory, bits),
        null, 'eight bits with no palette is not drawable');

    const sixteen = /** @type {any} */ (surfaceForDibSection(
        { width: 2, height: 2, bitCount: 16, bits, format: RGB_565 }, memory, bits));
    assert.ok(sixteen);
    assert.equal(sixteen.format, RGB_565);
    assert.equal(surfaceForDibSection({ width: 2, height: 2, bitCount: 32, bits: 0 }, memory),
        null);

    const twentyFour = surfaceForDibSection({ width: 2, height: 2, bitCount: 24, bits },
        memory, bits);
    assert.ok(twentyFour);
    twentyFour.write(1, 0, 0x00abcdef);
    assert.deepEqual([...memory.subarray(8 + 3, 8 + 6)], [0xef, 0xcd, 0xab],
        'bottom-up: row zero is the second row of eight bytes');

    // A one-bit section is two colours of its own, not black and white.
    const one = surfaceForDibSection(
        { width: 8, height: 1, bitCount: 1, bits, palette: [0x00ffffff, 0], topDown: true },
        memory, bits);
    assert.ok(one);
    assert.equal(/** @type {any} */ (one).mono, false);
    one.write(0, 0, 0x00101010);
    assert.equal(memory[0] & 0x80, 0x80, 'black is the second entry here');
    assert.equal(surfaceForDibSection({ width: 8, height: 1, bitCount: 4, bits }, memory, bits),
        null, 'an indexed depth with no table');
});

test('a sixteen-bit section made with BI_BITFIELDS is laid out by its masks', ()=>{
    const memory = new Uint8Array(16);
    const bits = 0x100;
    /** @param {number[]} bitfields */
    const section = bitfields=>surfaceForDibSection({
        width: 1, height: 1, bitCount: 16, bits, compression: 3, bitfields,
    }, memory, bits);

    const sixFive = section([0xf800, 0x07e0, 0x001f]);
    assert.ok(sixFive);
    sixFive.write(0, 0, 0x0000ff00);
    assert.deepEqual([...memory.subarray(0, 2)], [0xe0, 0x07], 'green has six bits here');
    assert.equal(sixFive.read(0, 0), 0x0000ff00);

    const fiveFive = section([0x7c00, 0x03e0, 0x001f]);
    assert.ok(fiveFive);
    fiveFive.write(0, 0, 0x0000ff00);
    assert.deepEqual([...memory.subarray(0, 2)], [0xe0, 0x03]);

    const fourFour = section([0x0f00, 0x00f0, 0x000f]);
    assert.ok(fourFour, 'any other masks are drawn by, not as 5-5-5');
    fourFour.write(0, 0, 0x0000ff00);
    assert.deepEqual([...memory.subarray(0, 2)], [0xf0, 0x00]);
    assert.equal(fourFour.read(0, 0), 0x0000ff00);
});

test('a thirty-two-bit section made with BI_BITFIELDS is laid out by its masks', ()=>{
    const memory = new Uint8Array(16);
    const bits = 0x100;
    /** @param {number[]} bitfields */
    const section = bitfields=>/** @type {import('./contract.js').Surface} */ (
        surfaceForDibSection({ width: 1, height: 1, bitCount: 32, bits, compression: 3,
            bitfields }, memory, bits));
    const view = new DataView(memory.buffer);

    section([0xff0000, 0x00ff00, 0x0000ff]).write(0, 0, 0x00123456);
    assert.equal(view.getUint32(0, true), 0x00123456, 'the native layout');
    const swapped = section([0x0000ff, 0x00ff00, 0xff0000]);
    swapped.write(0, 0, 0x00123456);
    assert.equal(view.getUint32(0, true), 0x00563412, 'red in the low byte');
    assert.equal(swapped.read(0, 0), 0x00123456);
    const wide = section([0x3ff00000, 0x000ffc00, 0x000003ff]);
    wide.write(0, 0, 0x00ff00ff);
    assert.equal(view.getUint32(0, true), 0x3fc003fc, 'each channel in its top bits');
    assert.equal(wide.read(0, 0), 0x00ff00ff);
});

test('byte-exact: a one-bit surface packs its leftmost pixel into the top bit', ()=>{
    const surface = createSurface({ width: 10, height: 2, bitCount: 1, palette: [...MONOCHROME],
        pitch: ddbPitch(10, 1) });
    assert.equal(surface.pitch, 2);
    surface.write(0, 0, 0x00ffffff);
    surface.write(9, 0, 0x00c0c0c0);
    surface.write(1, 1, 0x00404040);
    surface.write(2, 1, 0x00ff00ff);
    assert.deepEqual([...surface.bytes], [0x80, 0x40, 0x20, 0x00],
        'the nearer of black and white, bit by bit');
    assert.equal(surface.read(0, 0), 0x00ffffff);
    assert.equal(surface.read(1, 0), 0x00000000);
    surface.write(0, 0, 0);
    assert.equal(surface.bytes[0], 0, 'and a bit is cleared as well as set');
    assert.throws(()=>createSurface({ width: 1, height: 1, bitCount: 1 }), RangeError,
        'one bit without a palette');
});

test('a device-dependent bitmap\'s own bytes are a surface with WORD-padded rows', ()=>{
    const pixels = new Uint8Array(ddbPitch(3, 32) * 2);
    const colour = surfaceForDdb({ width: 3, height: 2, bitCount: 32, pixels });
    assert.ok(colour);
    colour.write(2, 1, 0x00abcdef);
    assert.deepEqual([...pixels.subarray(12 + 8, 12 + 12)], [0xef, 0xcd, 0xab, 0x00],
        'rows top-down, BGRX');

    const bits = new Uint8Array(ddbPitch(17, 1) * 2);
    const mono = surfaceForDdb({ width: 17, height: 2, bitCount: 1, pixels: bits });
    assert.ok(mono);
    mono.write(16, 1, 0x00ffffff);
    assert.equal(bits[4 + 2], 0x80, 'seventeen pixels take a WORD and a bit: four bytes a row');

    assert.equal(surfaceForDdb({ width: 3, height: 2, bitCount: 32 }), null,
        'a bitmap with no bytes of its own');
    assert.equal(surfaceForDdb({ width: 3, height: 2, bitCount: 8, pixels }), null,
        'eight bits would need a palette a device bitmap does not carry');
});

test('clearing a surface reaches every pixel including the last', ()=>{
    const surface = createSurface({ width: 5, height: 3 });
    clearSurface(surface, 0x00202020);
    assert.deepEqual(surfaceBounds(surface), { left: 0, top: 0, right: 5, bottom: 3 });
    assert.equal(surface.read(0, 0), 0x00202020);
    assert.equal(surface.read(4, 2), 0x00202020);
});

test('a view draws onto its parent at its own origin and drops what falls outside', ()=>{
    // A window's context is a view over the display: a pixel at the view's
    // origin lands at the client origin on the screen, and a window hanging
    // off the edge draws nothing where there is no screen.
    const screen = createSurface({ width: 6, height: 4 });
    clearSurface(screen, 0);
    const view = viewOf(screen, { left: 4, top: 2, right: 9, bottom: 5 });
    assert.equal(view.width, 5);
    assert.equal(view.height, 3);
    view.write(0, 0, 0x00ff0000);
    view.write(1, 1, 0x0000ff00);
    view.write(4, 2, 0x000000ff);
    assert.equal(screen.read(4, 2), 0x00ff0000);
    assert.equal(screen.read(5, 3), 0x0000ff00);
    assert.equal(view.read(0, 0), 0x00ff0000);
    assert.equal(view.read(4, 2), 0, 'off the screen reads as black');
    assert.equal(view.bytes, screen.bytes, 'the bytes are the parent\'s own');
});

test('a fill writes what a write a pixel would, at every depth and either way up', ()=>{
    // The run is the first pixel's bytes copied along the row, so it is only
    // right if the first pixel is written exactly as write writes it.
    const palette = [0x00000000, 0x00ff0000, 0x0000ff00, 0x000000ff, 0x00808080];
    /** @type {any[]} */
    const kinds = [
        { bitCount: 1, palette: [0, 0x00ffffff] },
        { bitCount: 4, palette },
        { bitCount: 8, palette },
        { bitCount: 16, format: RGB_555 },
        { bitCount: 16, format: RGB_565 },
        { bitCount: 16, masks: [0xf800, 0x07e0, 0x001f] },
        { bitCount: 24 },
        { bitCount: 32 },
        { bitCount: 32, masks: [0x00ff0000, 0x0000ff00, 0x000000ff] },
    ];
    for (const kind of kinds)
    {
        for (const topDown of [true, false])
        {
            const made = ()=>createSurface({ width: 13, height: 5, topDown, ...kind });
            const filled = made();
            const written = made();
            filled.fill?.(2, 1, 11, 4, 0x00808080);
            for (let y = 1; y < 4; y++)
            {
                for (let x = 2; x < 11; x++)
                {
                    written.write(x, y, 0x00808080);
                }
            }
            assert.deepEqual([...filled.bytes], [...written.bytes],
                `${kind.bitCount} bits ${kind.format ?? (kind.masks ? 'masks' : '')}, `
                + `${topDown ? 'top-down' : 'bottom-up'}`);
        }
    }
});

test('a view fills its part of the parent, clipped to the parent\'s edges', ()=>{
    const parent = createSurface({ width: 8, height: 6, bitCount: 32 });
    const view = viewOf(parent, { left: 5, top: 2, right: 12, bottom: 9 });
    view.fill?.(0, 0, 7, 7, 0x00123456);
    for (let y = 0; y < 6; y++)
    {
        for (let x = 0; x < 8; x++)
        {
            assert.equal(parent.read(x, y), x >= 5 && y >= 2 ? 0x00123456 : 0, `(${x},${y})`);
        }
    }
});

test('a view clips word runs at both edges and respects the array offset', ()=>{
    const screen = createSurface({ width: 3, height: 1 });
    const view = viewOf(screen, { left: -1, top: -1, right: 4, bottom: 2 });
    const source = Uint32Array.of(99, 11, 12, 13, 14, 15, 99);
    const into = new Uint32Array(7).fill(88);
    assert.ok(view.storeWords && view.loadWords);
    view.storeWords(1, 0, 5, source, 1);
    view.storeWords(0, 0, 5, source, 0);
    view.loadWords(1, 0, 5, into, 1);
    assert.deepEqual([...into], [88, 0, 12, 13, 14, 0, 88]);
    view.loadWords(2, 0, 5, into, 1);
    assert.deepEqual([...into], [88, 0, 0, 0, 0, 0, 88]);
});
