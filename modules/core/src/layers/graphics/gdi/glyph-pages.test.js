/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the glyphs kept as pages of the run's cache (`fonts.js`):
 * seeded programs of strings in several faces, sizes, weights, styles and
 * qualities - codes of the program's ANSI bytes and wide ones, several pages
 * of a face - measured and drawn through an engine that keeps its pages in
 * the run's cache and through one over a space that keeps nothing, which
 * draws every page again at each read. The cache is now and then left idle
 * long enough to let pages go, and one is too small to take them all, so a
 * page is drawn again glyph by glyph and refused room. Everything a program can observe must be the
 * same:
 * every glyph's advance, box and coverage (what GetGlyphOutline and
 * GetCharABCWidths answer from), each string's extent (what DrawText and
 * GetTextExtentPoint measure) and every pixel TextOut leaves on the DC.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NONANTIALIASED_QUALITY } from '../../win32/gdi32/faces.js';
import { PAGE_CODES, createFontEngine } from './fonts.js';
import { createGdiDrawing, letGo } from './drawing.fixture.js';
import { textExtent } from './glyphs.js';
import { clearSurface, createSurface } from './surface.js';
import { testCache, testScratch } from '../../cache/testing.fixture.js';

const [OPAQUE, TRANSPARENT] = [2, 1];
const [HDC, FONT] = [0x1000, 8];

/** @param {number} seed @returns {() => number} 0 up to 2^32 */
function random(seed){
    let state = seed >>> 0 || 1;
    return ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    };
}

/**
 * A 2D context that draws a glyph of its own for every character: its width,
 * ink box and coverage follow from the character and the font, so two codes
 * or two fonts never draw alike, and the same code and font always do.
 */
function fakeCanvas(){
    let width = 0;
    let height = 0;
    /** @type {Uint8ClampedArray} */
    let pixels = new Uint8ClampedArray(0);
    let font = '';
    let dx = 0;
    let dy = 0;
    let fine = 1;
    const em = ()=>Number(/(\d+)px/.exec(font)?.[1] ?? 0);
    const salt = ()=>[...font].reduce((sum, c)=>(sum * 31 + c.charCodeAt(0)) >>> 0, 7);
    /** @param {string} text */
    const advance = text=>[...text].reduce((sum, c)=>sum + em() * (0.3 + (c.charCodeAt(0) % 7)
        / 10), 0);
    /** @param {number} x @param {number} y @param {number} alpha */
    const plot = (x, y, alpha)=>{
        if (x >= 0 && y >= 0 && x < width && y < height)
        {
            pixels[(y * width + x) * 4 + 3] = alpha;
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
            const inked = text.trim() !== '';
            const code = text.charCodeAt(0) || 0;
            return {
                width: advance(text),
                actualBoundingBoxLeft: inked ? code % 3 : 0,
                actualBoundingBoxRight: inked ? advance(text) + (code % 2) : 0,
                actualBoundingBoxAscent: inked ? Math.round(em() * 0.7) - (code % 4) : 0,
                actualBoundingBoxDescent: inked ? code % 3 : 0,
                fontBoundingBoxAscent: em() * 0.9,
                fontBoundingBoxDescent: em() * 0.25,
            };
        },
        /** @param {number} a @param {number} b @param {number} c @param {number} d
         *  @param {number} e @param {number} f */
        setTransform(a, b, c, d, e, f){
            dx = e;
            dy = f;
            fine = d;
        },
        /** @param {number} x @param {number} y @param {number} w @param {number} h */
        clearRect(x, y, w, h){
            for (let row = y; row < y + h; row++)
            {
                for (let column = x; column < x + w; column++)
                {
                    plot(column, row, 0);
                }
            }
        },
        /** @param {number} x @param {number} y @param {number} w @param {number} h */
        fillRect(x, y, w, h){
            for (let row = Math.round(y); row < y + h; row++)
            {
                for (let column = Math.round(x); column < x + w; column++)
                {
                    plot(column, row, 255);
                }
            }
        },
        /** @param {string} text @param {number} x @param {number} y */
        fillText(text, x, y){
            const code = text.charCodeAt(0);
            const box = context.measureText(text);
            const left = Math.round(x + dx - box.actualBoundingBoxLeft * fine);
            const top = Math.round(y + dy - box.actualBoundingBoxAscent * fine);
            const w = Math.ceil(box.actualBoundingBoxLeft + box.actualBoundingBoxRight);
            const h = Math.ceil(box.actualBoundingBoxAscent + box.actualBoundingBoxDescent);
            const mix = salt() ^ Math.imul(code, 2654435761);
            for (let row = 0; row < h * fine; row++)
            {
                for (let column = 0; column < w * fine; column++)
                {
                    const value = (Math.imul(mix ^ (Math.floor(row / fine) * 131
                        + Math.floor(column / fine) * 17), 2246822519) >>> 24);
                    plot(left + column, top + row, value < 64 ? 0 : value);
                }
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
    return (/** @type {number} */ w, /** @type {number} */ h)=>{
        width = w;
        height = h;
        pixels = new Uint8ClampedArray(w * h * 4);
        return { width: w, height: h, getContext: ()=>context };
    };
}

const FACE_NAMES = ['Tahoma', 'Arial', 'MS Sans Serif', 'Courier New', 'Some Unknown Face'];

/**
 * A glyph taken out of its read.
 *
 * @param {import('./fonts.js').Glyph} glyph
 */
const taken = glyph=>[glyph.advance, glyph.left, glyph.top, glyph.width, glyph.height,
    [...glyph.bytes.subarray(glyph.offset, glyph.offset + glyph.width * glyph.height)].join(',')]
    .join(':');

/**
 * A string's glyphs asked for one at a time, which is what `string` has to equal.
 *
 * @param {import('./fonts.js').FontEngine} engine @param {any} font
 */
const oneByOne = (engine, font)=>(/** @type {string} */ text, /** @type {any} */ read,
    /** @type {any} */ arg)=>[...text].forEach(one=>engine.glyph(one.charCodeAt(0), font, read,
    arg));

/**
 * One seeded program: everything it observed, in order.
 *
 * @param {number} seed @param {'none' | 'cache' | 'small'} where  pages kept nowhere, in
 *     the run's cache, or in a cache too small for them
 * @param {{ mutate?: boolean }} [options]  `mutate`: the cache's read of a page is wrong in
 *     one byte of coverage, which the gate must see
 */
async function run(seed, where, { mutate = false } = {}){
    const next = random(seed);
    const cache = where === 'none' ? null
        : await testCache(where === 'small' ? { budget: 8 << 10, segmentBytes: 4 << 10 } : {});
    let space = cache ? cache.space('glyphs') : (await testCache({ budget: 0 })).space('glyphs');
    if (cache && mutate)
    {
        const inner = space;
        space = { ...inner, with: (key, read, options)=>inner.with(key, page=>{
            const wrong = page.slice();
            wrong[wrong.length - 1] ^= 0x5a;
            return read(wrong);
        }, options) };
    }
    const engine = createFontEngine({ scratch: testScratch('gdi/glyph-page'),
        canvas: fakeCanvas(), space });
    /** @type {string[]} */
    const seen = [];
    let drew = 0;
    const fonts = Array.from({ length: 3 + next() % 3 }, ()=>({
        faceName: FACE_NAMES[next() % FACE_NAMES.length],
        // Now and then a large face, whose pages outgrow the small cache's segments.
        height: next() % 4 === 0 ? 10 + next() % 20
            : -(8 + next() % (next() % 6 === 0 ? 56 : 24)),
        weight: next() % 3 === 0 ? 700 : 0,
        italic: next() % 5 === 0 ? 1 : 0,
        underline: next() % 6 === 0 ? 1 : 0,
        strikeOut: next() % 7 === 0 ? 1 : 0,
        quality: next() % 4 === 0 ? NONANTIALIASED_QUALITY : 0,
    }));
    /** @type {any} */
    let font = null;
    /** @type {any} */
    let metrics = null;
    const drawing = createGdiDrawing({ metrics: ()=>metrics,
        objects: { get: (/** @type {number} */ handle)=>
            (handle === FONT ? { type: 'font', attributes: font } : null) },
        fonts: where !== 'none' ? engine : { ...engine,
            string: (/** @type {string} */ text, /** @type {any} */ of, /** @type {any} */ read,
                /** @type {any} */ arg)=>oneByOne(engine, of)(text, read, arg) } });
    for (let line = 0; line < 30; line++)
    {
        font = fonts[next() % fonts.length];
        // Mostly the program's printable bytes, some of its high ones and
        // now and then a wide code, from a page of its own.
        const text = Array.from({ length: 1 + next() % 24 }, ()=>{
            const pick = next() % 10;
            return String.fromCharCode(pick < 7 ? 0x20 + next() % 0x5f
                : pick < 9 ? 0x80 + next() % 0x80 : 0x400 + next() % (PAGE_CODES * 8));
        }).join('');
        seen.push(JSON.stringify(engine.metrics(font)));
        for (const character of text)
        {
            seen.push(engine.glyph(character.charCodeAt(0), font, taken) ?? 'none');
        }
        const measured = /** @type {import('./fonts.js').FontMetrics} */ (engine.metrics(font));
        metrics = { cellWidth: measured.aveCharWidth, cellHeight: measured.height,
            ascent: measured.ascent,
            glyphs: where === 'none' ? oneByOne(engine, font)
                : (/** @type {string} */ string, /** @type {any} */ read, /** @type {any} */ arg)=>
                    engine.string(string, font, read, arg) };
        // Advances of the program's own: none, for all of it, or for its beginning.
        const given = next() % 3;
        const dx = given === 0 ? undefined : Array.from({ length: given === 1 ? text.length
            : next() % text.length }, ()=>next() % 20);
        seen.push(`extent ${textExtent(text, metrics)}, ${textExtent(text, metrics, dx)}`);
        const surface = createSurface({ width: 160, height: 48 });
        clearSurface(surface, 0x00203040);
        const clipped = next() % 3 === 0;
        const context = /** @type {any} */ (drawing.bind(HDC, surface));
        const [x, y] = [next() % 40 - 8, next() % 16 - 4];
        Object.assign(context.state, { font: FONT, textColor: next() & 0xffffff,
            bkColor: next() & 0xffffff, bkMode: next() % 2 === 0 ? OPAQUE : TRANSPARENT,
            textAlign: [0, 2, 6][next() % 3] | [0, 8, 24][next() % 3] });
        const result = drawing.extTextOutA(HDC, x, y, clipped ? [2, 4, 6][next() % 3] : 0,
            clipped ? { left: 10, top: 4, right: 120, bottom: 40 } : null, text, dx);
        drew += Number(surface.bytes.some((byte, at)=>byte !== surface.bytes[at % 4]));
        seen.push(JSON.stringify(result), [...surface.bytes].join(','));
        // Idle long enough for the cache to let pages go: drawn again later.
        const idle = next() % 4 === 0;
        if (cache && idle)
        {
            cache.idle(5000);
        }
    }
    letGo(drawing);
    return { seen, drew, figures: /** @type {NonNullable<import('./fonts.js').FontEngine['figures']>} */ (
        engine.figures)() };
}

test('glyphs kept as pages of the run\'s cache answer and draw as glyphs drawn afresh',
    { timeout: 300_000 }, async()=>{
        let put = 0;
        let drawnAgain = 0;
        let refused = 0;
        for (const where of /** @type {const} */ (['cache', 'small']))
        {
            for (const seed of [1, 2, 3, 4, 5, 6, 7, 8])
            {
                const plain = await run(seed, 'none');
                const cached = await run(seed, where);
                const at = `${where}, seed ${seed}`;
                assert.equal(cached.seen.length, plain.seen.length, at);
                for (let index = 0; index < plain.seen.length; index++)
                {
                    assert.equal(cached.seen[index], plain.seen[index], `${at}: answer ${index}`);
                }
                assert.equal(plain.figures.pagesPut, 0, at);
                assert.ok(cached.drew > 15, `${at}: ${cached.drew} lines left a mark of 30`);
                put += cached.figures.pagesPut;
                drawnAgain += plain.figures.drawn - cached.figures.drawn;
                refused += cached.figures.pagesRefused;
            }
        }
        assert.ok(put > 0, 'pages went into the cache');
        assert.ok(drawnAgain > 0, 'pages the cache kept were not drawn again');
        assert.ok(refused > 0, 'pages the cache had no room for were refused, counted');
    });

test('the gate sees a wrong read of a page in the run\'s cache', { timeout: 300_000 }, async()=>{
    let differed = 0;
    for (const seed of [1, 2, 3])
    {
        const plain = await run(seed, 'none');
        const wrong = await run(seed, 'cache', { mutate: true });
        differed += wrong.seen.some((answer, at)=>answer !== plain.seen[at]) ? 1 : 0;
    }
    assert.equal(differed, 3, 'every program reads a page wrong');
});

test('a string looks a page up once for as many characters in a row as it has', async()=>{
    const cache = await testCache({});
    const inner = cache.space('glyphs');
    let looks = 0;
    const engine = createFontEngine({ scratch: testScratch('gdi/glyph-page'), canvas: fakeCanvas(),
        space: { ...inner, put: inner.put.bind(inner), with: (key, read, options)=>{
            looks++;
            return inner.with(key, read, options);
        } } });
    const font = { faceName: 'Tahoma', height: -11, weight: 0, italic: 0, underline: 0,
        strikeOut: 0 };
    /** @param {string} text */
    const count = text=>{
        /** @type {number[]} */
        const read = [];
        engine.string(text, font, (glyph, into)=>into.push(glyph.advance), read);
        looks = 0;
        const again = /** @type {number[]} */ ([]);
        engine.string(text, font, (glyph, into)=>into.push(glyph.advance), again);
        assert.deepEqual(again, read);
        assert.equal(read.length, text.length);
        return looks;
    };
    assert.equal(count(''), 0);
    assert.equal(count('lowercase'), 1, 'one page');
    assert.equal(count('1234.50'), 1);
    // The capital, its word, a space, a word: four stretches.
    assert.equal(count('Save changes'), 4);
    assert.equal(count('ABCabc'), 2);
});

test('a page let go of before its glyph is read is read where it was built', async()=>{
    const inner = (await testCache({})).space('glyphs');
    // Every page is gone as soon as it is put.
    const engine = createFontEngine({ scratch: testScratch('gdi/glyph-page'), canvas: fakeCanvas(),
        space: { ...inner, put: ()=>true, with: ()=>undefined } });
    const plain = createFontEngine({ scratch: testScratch('gdi/glyph-page'), canvas: fakeCanvas(),
        space: inner });
    const font = { faceName: 'Tahoma', height: -11, weight: 0, italic: 0, underline: 0,
        strikeOut: 0 };
    const read = [engine, plain].map(each=>{
        /** @type {string[]} */
        const seen = [];
        each.string('Save it', font, (glyph, into)=>into.push(taken(glyph)), seen);
        return seen;
    });
    assert.equal(read[0].length, 7);
    assert.deepEqual(read[0], read[1]);
});

test('an unsmoothed glyph advances as the smoothed one, its line where the line was', async()=>{
    const engine = createFontEngine({ space: (await testCache({})).space('glyphs'),
        scratch: testScratch('gdi/glyph-page'), canvas: fakeCanvas() });
    for (const faceName of FACE_NAMES)
    {
        const font = { faceName, height: -11, weight: 0, italic: 0, underline: 1, strikeOut: 0 };
        for (const code of [0x20, 0x41, 0x69, 0x6c])
        {
            const [smooth, sharp] = [0, NONANTIALIASED_QUALITY].map(quality=>engine.glyph(code,
                { ...font, quality }, glyph=>{
                    const { advance, left, top, width, height, bytes, offset } = glyph;
                    const ascent = /** @type {any} */ (engine.metrics(font)).ascent;
                    // The first row of the line, from the pen to the advance.
                    const line = (ascent + 1 - top) * width - left + offset;
                    return { advance, under: [...bytes.subarray(line, line + advance)],
                        partly: bytes.subarray(offset, offset + width * height)
                            .some(alpha=>alpha > 0 && alpha < 255) };
                }, null));
            assert.equal(sharp?.advance, smooth?.advance);
            assert.deepEqual(sharp?.under, Array(sharp?.advance).fill(255));
            assert.deepEqual(sharp?.under, smooth?.under);
            assert.equal(sharp?.partly, false);
        }
    }
});
