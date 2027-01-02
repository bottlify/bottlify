/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { freshSpace, testScratch } from '../../cache/testing.fixture.js';
import { NONANTIALIASED_QUALITY } from '../../win32/gdi32/faces.js';
import { createFontEngine, familyOf } from './fonts.js';
import { extTextOut } from './reference/text.js';
import { textExtent } from './glyphs.js';
import { createGdiDrawing } from './drawing.fixture.js';
import { TRANSPARENT } from './reference/brush.js';
import { createPainter } from './reference/shapes.js';
import { clearSurface, colorToPixel, createSurface } from './surface.js';

/**
 * A 2D context that behaves like a font: every character is half an em
 * wide, the face's box is 0.9 em up and 0.25 em down, and a letter is
 * painted as a solid box seven rows tall whose first column is half
 * covered -- so the composite has a fully inked pixel and a mixed one to
 * be checked against.
 */
function fakeCanvas(){
    const calls = { fillText: 0, measureText: 0 };
    let width = 0;
    let height = 0;
    /** @type {Uint8ClampedArray} */
    let pixels = new Uint8ClampedArray(0);
    /** @type {string} */
    let font = '';
    const em = ()=>Number(/(\d+)px/.exec(font)?.[1] ?? 0);
    /** @param {string} text */
    const advance = text=>text.length * em() / 2;
    /** @param {number} x @param {number} y @param {number} w @param {number} h @param {number} alpha */
    const paint = (x, y, w, h, alpha)=>{
        for (let row = Math.max(0, y); row < Math.min(height, y + h); row++)
        {
            for (let column = Math.max(0, x); column < Math.min(width, x + w); column++)
            {
                pixels[(row * width + column) * 4 + 3] = alpha;
            }
        }
    };
    const context = {
        get font(){
            return font;
        },
        set font(value){
            font = value;
        },
        textBaseline: '',
        fillStyle: '',
        /** @param {string} text */
        measureText(text){
            calls.measureText++;
            const inked = text.trim() !== '';
            return {
                width: advance(text),
                actualBoundingBoxLeft: 0,
                actualBoundingBoxRight: inked ? advance(text) : 0,
                actualBoundingBoxAscent: inked ? 7 : 0,
                actualBoundingBoxDescent: 0,
                fontBoundingBoxAscent: em() * 0.9,
                fontBoundingBoxDescent: em() * 0.25,
            };
        },
        /** @param {number} x @param {number} y @param {number} w @param {number} h */
        clearRect(x, y, w, h){
            paint(x, y, w, h, 0);
        },
        /** @param {number} x @param {number} y @param {number} w @param {number} h */
        fillRect(x, y, w, h){
            paint(x, y, w, h, 255);
        },
        /** @param {string} text @param {number} x @param {number} y */
        fillText(text, x, y){
            calls.fillText++;
            if (text.trim() !== '')
            {
                paint(x, y - 7, advance(text), 7, 255);
                paint(x, y - 7, 1, 7, 128);
            }
        },
        /** @param {number} x @param {number} y @param {number} w @param {number} h */
        getImageData(x, y, w, h){
            const data = new Uint8ClampedArray(w * h * 4);
            for (let row = 0; row < h; row++)
            {
                const from = ((y + row) * width + x) * 4;
                data.set(pixels.subarray(from, from + w * 4), row * w * 4);
            }
            return { data };
        },
    };
    return {
        calls,
        context,
        /** @param {number} w @param {number} h */
        canvas: (w, h)=>{
            width = w;
            height = h;
            pixels = new Uint8ClampedArray(w * h * 4);
            return { width: w, height: h, getContext: ()=>context };
        },
    };
}

/**
 * A glyph taken out of its read: its fields and a copy of its coverage.
 *
 * @param {import('./fonts.js').FontEngine} engine @param {number} code @param {any} request
 */
const copied = (engine, code, request)=>engine.glyph(code, request, glyph=>({
    advance: glyph.advance, left: glyph.left, top: glyph.top, width: glyph.width,
    height: glyph.height,
    coverage: glyph.bytes.slice(glyph.offset, glyph.offset + glyph.width * glyph.height) }));

/** Where an engine keeps its pages: names of its own in a real cache, and its scratch. */
const glyphRooms = ()=>({ space: freshSpace('glyphs'),
    scratch: testScratch('gdi/glyph-page') });

/** @param {Partial<import('./fonts.js').FontRequest>} fields */
const font = fields=>({
    height: -10, weight: 0, italic: 0, underline: 0, strikeOut: 0, faceName: 'Tahoma', ...fields,
});

test('without a canvas the engine says so and answers nothing', ()=>{
    const engine = createFontEngine(glyphRooms());
    assert.equal(engine.available, false);
    assert.equal(engine.metrics(font({})), null);
    assert.equal(copied(engine, 0x41, font({})), null);
});

test('a face name maps to a family stack with a generic family behind it', ()=>{
    assert.equal(familyOf('Tahoma'), '"Tahoma", sans-serif');
    assert.equal(familyOf('MS Sans Serif'), '"MS Sans Serif", sans-serif');
    assert.equal(familyOf('Times New Roman'), '"Times New Roman", serif');
    assert.equal(familyOf('Courier New'), '"Courier New", monospace');
    assert.equal(familyOf('Fixedsys'), '"Fixedsys", monospace');
    assert.equal(familyOf('Some Unknown Face'), '"Some Unknown Face", sans-serif');
    assert.equal(familyOf(''), 'sans-serif');
});

test('a negative height is the character height and a positive one the cell', ()=>{
    const engine = createFontEngine({ ...glyphRooms(), canvas: fakeCanvas().canvas });
    const character = engine.metrics(font({ height: -10 }));
    assert.deepEqual(character, {
        height: 12, ascent: 9, descent: 3, internalLeading: 2, externalLeading: 0,
        aveCharWidth: 5, maxCharWidth: 5,
    });
    // A cell of 16 at 1.15 cell per em is nearest a 14-pixel em: 12.5 up, the rest down.
    const cell = engine.metrics(font({ height: 16 }));
    assert.equal(cell?.height, 16);
    assert.equal(cell?.ascent, 13);
    assert.equal(cell?.internalLeading, 2);
});

test('a font asked for by its cell has that cell, at every height', ()=>{
    const engine = createFontEngine({ ...glyphRooms(), canvas: fakeCanvas().canvas });
    for (let height = 1; height <= 255; height++)
    {
        const got = engine.metrics(font({ height }));
        assert.equal(got?.height, height);
        assert.equal((got?.ascent ?? 0) + (got?.descent ?? 0), height);
        assert.ok((got?.descent ?? -1) >= 0 && (got?.internalLeading ?? -1) >= 0, `${height}`);
    }
});

test('a glyph is the canvas coverage, placed against the pen and the cell top', ()=>{
    const fake = fakeCanvas();
    const engine = createFontEngine({ ...glyphRooms(), canvas: fake.canvas });
    const glyph = copied(engine, 0x41, font({ height: -10 }));
    assert.ok(glyph);
    assert.equal(glyph.advance, 5);
    assert.equal(glyph.left, 0);
    assert.equal(glyph.top, 9 - 7, 'the glyph box sits on the baseline');
    assert.equal(glyph.width, 5);
    assert.equal(glyph.height, 7);
    assert.equal(glyph.coverage[0], 128);
    assert.equal(glyph.coverage[1], 255);
    assert.equal(glyph.coverage.length, 35);

    const space = copied(engine, 0x20, font({ height: -10 }));
    assert.equal(space?.advance, 5);
    assert.equal(space?.width, 0, 'a space covers nothing but still advances');
});

test('a font asked for with NONANTIALIASED_QUALITY has no partly covered pixel', ()=>{
    // LOGFONT's lfQuality: "Font is never antialiased." The fake paints the
    // glyph's first column half covered, which a smoothed glyph keeps.
    const fake = fakeCanvas();
    const engine = createFontEngine({ ...glyphRooms(), canvas: fake.canvas });
    const smooth = copied(engine, 0x41, font({ height: -10 }));
    const sharp = copied(engine, 0x41, font({ height: -10, quality: NONANTIALIASED_QUALITY }));
    assert.ok(smooth && sharp);
    assert.equal(smooth.coverage[0], 128);
    assert.equal(sharp.coverage[0], 255, 'half covered or more is inked');
    assert.deepEqual([...new Set(sharp.coverage)].sort((a, b)=>a - b), [255],
        'nothing in between');
    assert.equal(fake.calls.fillText, 2, 'the two are different glyphs');
    copied(engine, 0x41, font({ height: -10, quality: 4 }));
    assert.equal(fake.calls.fillText, 2, 'every smoothed quality shares one');
});

test('a glyph is rasterised once per font and served from the cache after', ()=>{
    const fake = fakeCanvas();
    const engine = createFontEngine({ ...glyphRooms(), canvas: fake.canvas });
    const first = copied(engine, 0x41, font({}));
    const again = copied(engine, 0x41, font({}));
    assert.deepEqual(again, first);
    assert.equal(fake.calls.fillText, 1);
    copied(engine, 0x41, font({ weight: 700 }));
    assert.equal(fake.calls.fillText, 2, 'a different weight is a different glyph');
    copied(engine, 0x41, font({ faceName: 'Arial' }));
    assert.equal(fake.calls.fillText, 3, 'a different face is a different glyph');
});

test('the program\'s bytes are drawn as Windows-1252', ()=>{
    const fake = fakeCanvas();
    const engine = createFontEngine({ ...glyphRooms(), canvas: fake.canvas });
    let drawn = '';
    const original = fake.context.fillText;
    fake.context.fillText = (text, x, y)=>{
        drawn = text;
        original(text, x, y);
    };
    copied(engine, 0x80, font({}));
    assert.equal(drawn, '€', 'byte 0x80 is the euro sign, not a control');
});

const BACKGROUND = 0x00303030;
const INK_COLOR = 0x000000ff;
const INK = colorToPixel(INK_COLOR);

test('text is composited from the glyph coverage in the text colour', ()=>{
    const engine = createFontEngine({ ...glyphRooms(), canvas: fakeCanvas().canvas });
    const request = font({ height: -10 });
    const measured = engine.metrics(request);
    assert.ok(measured);
    const metrics = {
        cellWidth: measured.aveCharWidth, cellHeight: measured.height, ascent: measured.ascent,
        glyphs: (/** @type {string} */ text, /** @type {any} */ read, /** @type {any} */ arg)=>
            engine.string(text, request, read, arg),
    };
    assert.equal(textExtent('AB', metrics), 10, 'the extent is the sum of the advances');
    assert.equal(textExtent('AB', metrics, [7, 7]), 14, 'unless the program supplied them');

    const surface = createSurface({ width: 20, height: 14 });
    clearSurface(surface, BACKGROUND);
    const result = extTextOut(createPainter(surface), {
        x: 2, y: 1, text: 'AB', metrics, textColor: INK_COLOR, bkColor: 0, bkMode: TRANSPARENT,
    });
    assert.equal(result.width, 10);
    // The glyph box is rows 2..8 of the cell: fully inked pixels are the
    // pure text colour, the half-covered column is mixed with the ground.
    assert.equal(surface.read(3, 3), INK);
    assert.equal(surface.read(3, 9), INK);
    assert.equal(surface.read(3, 2), BACKGROUND, 'above the glyph box');
    assert.equal(surface.read(3, 10), BACKGROUND, 'below the baseline');
    assert.equal(surface.read(8, 3), INK, 'the second glyph at its advance');
    const mixed = surface.read(2, 3);
    assert.equal((mixed >>> 16) & 0xff, Math.round((0xff * 128 + 0x30 * 127) / 255), 'red: ink');
    assert.equal(mixed & 0xff, Math.round((0x30 * 127) / 255), 'blue: the ground, faded');
    assert.equal(surface.read(12, 3), BACKGROUND, 'nothing past the run');
});

test('a drawing with an engine that has no canvas draws exactly as one without', ()=>{
    /** @param {import('./fonts.js').FontEngine | undefined} fonts */
    const paint = fonts=>{
        const surface = createSurface({ width: 40, height: 16 });
        clearSurface(surface, BACKGROUND);
        const drawing = createGdiDrawing({ fonts });
        drawing.bind(1, surface);
        drawing.textOutA(1, 0, 0, 'Hi');
        return surface.bytes.slice();
    };
    assert.deepEqual(paint(createFontEngine(glyphRooms())), paint(undefined));
});

test('a drawing with an engine draws its glyphs for the selected font', ()=>{
    const fake = fakeCanvas();
    const engine = createFontEngine({ ...glyphRooms(), canvas: fake.canvas });
    /** @type {import('./reference/context.js').GdiObjectTable} */
    const objects = {
        get: handle=>(handle === 7
            ? { handle, type: 'font', attributes: font({ height: -10 }), selectCount: 0,
                stock: false }
            : null),
    };
    const surface = createSurface({ width: 40, height: 16 });
    clearSurface(surface, BACKGROUND);
    const drawing = createGdiDrawing({ objects, fonts: engine });
    drawing.bind(1, surface, { font: 7, textColor: INK_COLOR, bkColor: 0, bkMode: TRANSPARENT,
        rop2: 13, position: { x: 0, y: 0 } });
    drawing.textOutA(1, 0, 0, 'AB');
    assert.equal(fake.calls.fillText, 2);
    assert.equal(surface.read(1, 5), INK);
});

test('on eight bits a pixel and fewer the font\'s unsmoothed glyphs are drawn', ()=>{
    /** @type {any[]} */
    const asked = [];
    const engine = createFontEngine({ ...glyphRooms(), canvas: fakeCanvas().canvas });
    const watched = { ...engine, string: (/** @type {any[]} */ ...args)=>{
        asked.push(args[1]);
        return /** @type {any} */ (engine).string(...args);
    } };
    const attributes = font({ height: -10 });
    const drawing = createGdiDrawing({ fonts: watched, objects: { get: (/** @type {number} */ handle)=>(handle === 7
        ? { handle, type: 'font', attributes, selectCount: 0, stock: false } : null) } });
    const palette = Array.from({ length: 256 }, (_, index)=>index * 0x010101);
    for (const [bitCount, quality] of [[32, undefined], [16, undefined], [8, 3], [4, 3], [1, 3]])
    {
        asked.length = 0;
        drawing.bind(1, createSurface({ width: 40, height: 16, bitCount,
            palette: Number(bitCount) <= 8 ? palette.slice(0, 2 ** Number(bitCount)) : undefined }),
        { font: 7, textColor: INK_COLOR, bkColor: 0, bkMode: TRANSPARENT,
            rop2: 13, position: { x: 0, y: 0 } });
        drawing.textOutA(1, 0, 0, 'A');
        drawing.textOutA(1, 9, 0, 'B');
        assert.equal(asked.at(-1).quality, quality, `${bitCount} bits`);
        assert.equal(asked[0], asked.at(-1), 'one request for as long as the font lives');
    }
});

test('a glyph or the metrics of a font measured before make nothing: no key a character', async()=>{
    // Every character a control lays out or draws asks for its glyph: a key
    // string built from the request each time was garbage per character.
    const engine = createFontEngine({ ...glyphRooms(), canvas: fakeCanvas().canvas });
    const selected = font({ height: -10 });
    const first = copied(engine, 0x41, selected);
    /** @param {import('./fonts.js').Glyph} glyph */
    const advance = glyph=>glyph.advance;
    /** @type {any} */
    let kept = null;
    // A read of the run's cache reads the body through the view it read it
    // through before (Cellar's `with`): nothing made.
    assert.ok(await bytesPerCall(()=>{
        kept = engine.glyph(0x41, selected, advance);
    }) < 8, 'a glyph of a font seen');
    assert.equal(kept, first?.advance);
    assert.ok(await bytesPerCall(()=>{
        kept = engine.metrics(selected);
    }) < 8, 'its metrics');
    // The same font asked for by another object of the same fields is the
    // same face and the same glyphs.
    assert.deepEqual(copied(engine, 0x41, font({ height: -10 })), first);
    assert.equal(engine.metrics(font({ height: -10 })), engine.metrics(selected));
});
