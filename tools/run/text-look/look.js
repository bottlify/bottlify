/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page of `text-look.mjs`: a dialog's text drawn by the engine's own font engine and
 * ExtTextOut on a 32-bit and an 8-bit surface, as it is and in each variant. Leaves the
 * pictures, each letter's ink and what drawing the glyphs cost in `globalThis.__result`.
 */

import { createFontEngine } from '/src/layers/graphics/gdi/fonts.js';
import { createPainter } from '/src/layers/graphics/gdi/reference/shapes.js';
import { createSurface } from '/src/layers/graphics/gdi/surface.js';
import { extTextOut } from '/src/layers/graphics/gdi/reference/text.js';
import { laidWhole } from '/src/layers/graphics/gdi/whole-pixels.js';
import { unsmoothed } from '/src/layers/win32/gdi32/faces.js';

/** How much larger the smoothed glyph laid whole is drawn, as the engine draws one it cuts. */
const FINE = 8;

/** Coverage cut at half: ink or nothing. @param {number} alpha */
const cut = alpha=>(alpha >= 128 ? 255 : 0);

/** Points as a LOGFONT says them at 96 DPI. @param {number} points */
const height = points=>-Math.round(points * 96 / 72);
const FONTS = [['Tahoma', 8], ['Tahoma', 10], ['MS Sans Serif', 8], ['MS Sans Serif', 10],
    ['Arial', 9], ['Courier New', 10]].flatMap(([faceName, points])=>[0, 700].map(weight=>({
    faceName: String(faceName), height: height(Number(points)), weight, italic: 0, underline: 0,
    strikeOut: 0, name: `${faceName} ${points}${weight ? ' bold' : ''}` })));
const LINES = ['Illegal filling, Ill1|', 'Setup will copy the files of 1 program.'];
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** Text and background, as COLORREFs: black on white, white on blue, grey on a button's face. */
const SCHEMES = [[0x000000, 0xffffff], [0xffffff, 0x800000], [0x808080, 0xc8d0d4]];
const [COLUMN, LINE] = [330, 18];
const WIDTH = COLUMN * SCHEMES.length;
const HEIGHT = LINE * LINES.length * FONTS.length;
/** An 8-bit display's table: the system's twenty, and a cube of 6 by 6 by 6 between them. */
const SYSTEM = [0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0xc0c0c0,
    0xc0dcc0, 0xa6caf0, 0xfffbf0, 0xa0a0a4, 0x808080, 0xff0000, 0x00ff00, 0xffff00, 0x0000ff,
    0xff00ff, 0x00ffff, 0xffffff];
const PALETTE = [...SYSTEM, ...Array.from({ length: 216 }, (_, index)=>[index % 6,
    Math.floor(index / 6) % 6, Math.floor(index / 36)].reduce((pixel, level, channel)=>pixel
    | level * 51 << channel * 8, 0)), ...Array(20).fill(0)];

/** A space of the run's cache that keeps what it is given. */
function keeping(){
    /** @type {Map<string, Uint8Array>} */
    const kept = new Map();
    return {
        /** @param {string} name @param {(page: Uint8Array) => any} read */
        with: (name, read)=>(kept.has(name) ? read(/** @type {any} */ (kept.get(name)))
            : undefined),
        /** @param {string} name @param {Uint8Array} page */
        put: (name, page)=>Boolean(kept.set(name, page.slice())),
    };
}

/**
 * A canvas whose glyphs are laid on whole pixels and stay smoothed.
 *
 * @param {number} width @param {number} tall
 */
const wholePixelCanvas = (width, tall)=>{
    const ctx = /** @type {any} */ (new OffscreenCanvas(width, tall).getContext('2d'));
    const large = /** @type {any} */ (new OffscreenCanvas(1024, 1024).getContext('2d',
        { willReadFrequently: true }));
    let place = [1, 0, 0];
    /** @type {{ text: string, x: number, y: number, scale: number } | null} */
    let drawn = null;
    const drawing = {
        font: '',
        clearRect: ()=>{
            drawn = null;
        },
        // A pixel of room at each side for the glyph to move in.
        measureText(/** @type {string} */ text){
            ctx.font = drawing.font;
            const box = ctx.measureText(text);
            const inked = text.trim() !== '' ? 1 : 0;
            return { width: box.width, fontBoundingBoxAscent: box.fontBoundingBoxAscent,
                fontBoundingBoxDescent: box.fontBoundingBoxDescent,
                actualBoundingBoxLeft: box.actualBoundingBoxLeft + inked,
                actualBoundingBoxRight: box.actualBoundingBoxRight + inked,
                actualBoundingBoxAscent: box.actualBoundingBoxAscent + inked,
                actualBoundingBoxDescent: box.actualBoundingBoxDescent + inked };
        },
        /** @param {number[]} matrix */
        setTransform(...matrix){
            const [scale, , , , x, y] = matrix;
            place = [scale, x, y];
        },
        fillText(/** @type {string} */ text, /** @type {number} */ x, /** @type {number} */ y){
            drawn = { text, scale: place[0], x: place[1] + x, y: place[2] + y };
        },
        /** @param {number[]} area */
        getImageData(...area){
            const [, , wide, high] = area;
            const data = new Uint8ClampedArray(wide * high * 4);
            if (drawn)
            {
                large.setTransform(1, 0, 0, 1, 0, 0);
                large.clearRect(0, 0, 1024, 1024);
                large.font = drawing.font;
                large.fillStyle = '#ffffff';
                large.setTransform(FINE * drawn.scale, 0, 0, FINE, FINE * drawn.x,
                    FINE * drawn.y);
                large.fillText(drawn.text, 0, 0);
                const fine = large.getImageData(0, 0, wide * FINE, high * FINE).data;
                const coverage = new Uint8Array(wide * high);
                laidWhole(fine, FINE, wide, high, coverage, 0);
                coverage.forEach((alpha, index)=>{
                    data[index * 4 + 3] = alpha;
                });
            }
            return { data };
        },
    };
    return { getContext: ()=>drawing };
};

/** @param {any} canvas */
const engineOver = canvas=>{
    let room = new Uint8Array(1 << 16);
    return createFontEngine(/** @type {any} */ ({ canvas, space: keeping(), scratch: {
        bytes: (/** @type {number} */ size)=>{
            room = size > room.length ? new Uint8Array(size * 2) : room;
            return room.subarray(0, size);
        } } }));
};
const engines = { browser: engineOver(undefined), whole: engineOver(wholePixelCanvas) };

/**
 * @typedef {{ name: string, depth: number, engine?: keyof typeof engines, sharp?: boolean,
 *     shape?: (alpha: number) => number }} Variant
 */
/** @type {Variant[]} */
const VARIANTS = [
    { name: '32-today', depth: 32 },
    { name: '32-whole', depth: 32, engine: 'whole' },
    { name: '8-today', depth: 8, sharp: true },
    { name: '8-smoothed', depth: 8 },
    { name: '8-cut', depth: 8, shape: cut },
];

/** @param {Variant} variant */
function picture({ depth, engine = 'browser', sharp = false, shape = alpha=>alpha }){
    const surface = createSurface({ width: WIDTH, height: HEIGHT, bitCount: depth,
        palette: depth === 8 ? PALETTE : undefined });
    const painter = createPainter(surface);
    const fonts = engines[engine];
    FONTS.forEach((named, row)=>SCHEMES.forEach(([textColor, bkColor], column)=>{
        const font = sharp ? unsmoothed(named) : named;
        const measured = /** @type {any} */ (fonts.metrics(font));
        const left = column * COLUMN;
        const top = row * LINE * LINES.length;
        LINES.forEach((text, line)=>{
            const y = top + line * LINE;
            const metrics = { cellWidth: measured.aveCharWidth, cellHeight: measured.height,
                ascent: measured.ascent, glyphs: (/** @type {string} */ string,
                    /** @type {any} */ read, /** @type {any} */ arg)=>
                    fonts.string(string, font, (glyph, pen)=>{
                        const { width, offset } = glyph;
                        const bytes = glyph.bytes.slice(offset, offset + width * glyph.height)
                            .map(shape);
                        read({ ...glyph, bytes, offset: 0 }, pen);
                    }, arg) };
            extTextOut(painter, { x: left + 4, y: y + 1, text, metrics, textColor, bkColor,
                bkMode: 1, flags: 2, rect: { left, top: y, right: left + COLUMN,
                    bottom: y + LINE } });
        });
    }));
    const pixels = new Uint8Array(WIDTH * HEIGHT * 4);
    for (let y = 0; y < HEIGHT; y++)
    {
        for (let x = 0; x < WIDTH; x++)
        {
            const pixel = surface.read(x, y);
            pixels.set([pixel & 0xff, (pixel >>> 8) & 0xff, (pixel >>> 16) & 0xff, 255],
                (y * WIDTH + x) * 4);
        }
    }
    let text = '';
    for (let at = 0; at < pixels.length; at += 0x8000)
    {
        text += String.fromCharCode(...pixels.subarray(at, at + 0x8000));
    }
    return btoa(text);
}

/**
 * A letter's ink: the coverage of its glyph, summed.
 *
 * @param {any} font @param {string} letter @param {(alpha: number) => number} [shape]
 */
const inkOf = (font, letter, shape = alpha=>alpha)=>engines.browser.glyph(letter.charCodeAt(0),
    font, glyph=>glyph.bytes.subarray(glyph.offset, glyph.offset + glyph.width * glyph.height)
        .reduce((sum, alpha)=>sum + shape(alpha), 0), null) ?? 0;

/** What the dialog's glyphs take to draw the first time, in milliseconds. @param {boolean} sharp */
const cost = sharp=>{
    const fonts = engineOver(undefined);
    const from = performance.now();
    for (const font of FONTS)
    {
        for (const letter of new Set(LINES.join('')))
        {
            fonts.glyph(letter.charCodeAt(0), sharp ? unsmoothed(font) : font, ()=>0, null);
        }
    }
    return performance.now() - from;
};
/** Rounds of both, alternated, the first not counted. */
const rounds = Array.from({ length: 10 }, ()=>cost(true) / cost(false)).slice(1);

globalThis.__result = { width: WIDTH, height: HEIGHT,
    pictures: VARIANTS.map(variant=>({ name: variant.name, bgra: picture(variant) })),
    glyphs: FONTS.length * new Set(LINES.join('')).size, rounds,
    left: FONTS.map(font=>({ font: font.name, letters: [...LETTERS].map(letter=>{
        const whole = inkOf(font, letter);
        return { letter, today: inkOf(unsmoothed(font), letter) / whole,
            cut: inkOf(font, letter, cut) / whole };
    }) })) };
