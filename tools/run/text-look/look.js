/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page of `text-look.mjs`: a dialog's text drawn by the engine's own font engine and
 * ExtTextOut on a 32-bit and an 8-bit surface, beside the same with each glyph where the browser
 * draws it. Leaves the pictures, each letter's ink and what drawing the glyphs cost in
 * `globalThis.__result`, and a line of text in each font on the page, for who asks its faces.
 */

import { createFontEngine, familyOf } from '/src/layers/graphics/gdi/fonts.js';
import { createPainter } from '/src/layers/graphics/gdi/shapes.js';
import { createSurface } from '/src/layers/graphics/gdi/surface.js';
import { extTextOut } from '/src/layers/graphics/gdi/text.js';
import { unsmoothed } from '/src/layers/win32/gdi32/faces.js';

/** Coverage cut at half: ink or nothing. @param {number} alpha */
const cut = alpha=>(alpha >= 128 ? 255 : 0);

/** Points as a LOGFONT says them at 96 DPI. @param {number} points */
const emOf = points=>-Math.round(points * 96 / 72);
const FONTS = [['Tahoma', 8], ['Tahoma', 10], ['MS Sans Serif', 8], ['MS Sans Serif', 10],
    ['Arial', 9], ['Courier New', 10]].flatMap(([faceName, points])=>[0, 700].map(weight=>({
    faceName: String(faceName), height: emOf(Number(points)), weight, italic: 0, underline: 0,
    strikeOut: 0, name: `${faceName} ${points}${weight ? ' bold' : ''}` })));
const LINES = ['Illegal filling, Ill1|', 'Setup will copy the files of 1 program.'];
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** Text and background, as COLORREFs: black on white, white on blue, grey on a button's face. */
const SCHEMES = [[0x000000, 0xffffff], [0xffffff, 0x800000], [0x808080, 0xc8d0d4]];
const [COLUMN, LINE] = [330, 18];
const WIDTH = COLUMN * SCHEMES.length;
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
 * A canvas that gives a glyph drawn larger as half covered everywhere, so that no place of it is
 * better and the engine keeps the glyph as the browser draws it.
 *
 * @param {number} width @param {number} tall
 */
const browserCanvas = (width, tall)=>{
    const ctx = /** @type {any} */ (new OffscreenCanvas(width, tall).getContext('2d',
        { willReadFrequently: true }));
    let larger = false;
    const own = {
        clearRect: (/** @type {number[]} */ ...box)=>{
            larger = false;
            ctx.clearRect(...box);
        },
        setTransform: (/** @type {number[]} */ ...matrix)=>{
            larger ||= matrix[3] !== 1;
            ctx.setTransform(...matrix);
        },
        getImageData: (/** @type {number[]} */ ...box)=>(larger
            ? { data: new Uint8ClampedArray(box[2] * box[3] * 4).fill(128) }
            : ctx.getImageData(...box)),
    };
    return { getContext: ()=>new Proxy(ctx, {
        get: (_, name)=>{
            const value = /** @type {any} */ (own)[name] ?? ctx[name];
            return typeof value === 'function' ? value.bind(ctx) : value;
        },
        set: (_, name, value)=>{
            ctx[name] = value;
            return true;
        },
    }) };
};

/** A canvas on which the engine tries no other place at all, for what trying costs. */
const placelessCanvas = (/** @type {number} */ width, /** @type {number} */ tall)=>{
    const ctx = /** @type {any} */ (new OffscreenCanvas(width, tall).getContext('2d',
        { willReadFrequently: true }));
    ctx.setTransform = undefined;
    return { getContext: ()=>ctx };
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
const engines = { own: engineOver(undefined), browser: engineOver(browserCanvas) };

/**
 * A line of a picture: whose glyphs, and what is done to their coverage.
 *
 * @typedef {{ text: string, engine?: keyof typeof engines, sharp?: boolean,
 *     shape?: (alpha: number) => number }} Line
 */
/** @type {{ name: string, depth: number, lines: Line[] }[]} */
const PICTURES = [
    { name: '32', depth: 32, lines: LINES.map(text=>({ text })) },
    { name: '32-browser', depth: 32, lines: LINES.map(text=>({ text, engine: 'browser' })) },
    { name: '32-both', depth: 32, lines: LINES.flatMap(text=>[{ text, engine: 'browser' },
        { text }]) },
    { name: '8', depth: 8, lines: LINES.map(text=>({ text, sharp: true })) },
    { name: '8-cut', depth: 8, lines: LINES.map(text=>({ text, engine: 'browser',
        shape: cut })) },
];

/** @param {typeof PICTURES[number]} picture */
function drawn({ name, depth, lines }){
    const height = LINE * lines.length * FONTS.length;
    const surface = createSurface({ width: WIDTH, height, bitCount: depth,
        palette: depth === 8 ? PALETTE : undefined });
    const painter = createPainter(surface);
    FONTS.forEach((named, row)=>SCHEMES.forEach(([textColor, bkColor], column)=>{
        const left = column * COLUMN;
        lines.forEach(({ text, engine = 'own', sharp = false, shape = alpha=>alpha }, line)=>{
            const fonts = engines[engine];
            const font = sharp ? unsmoothed(named) : named;
            const measured = /** @type {any} */ (fonts.metrics(font));
            const y = (row * lines.length + line) * LINE;
            const metrics = { cellWidth: measured.aveCharWidth, cellHeight: measured.height,
                ascent: measured.ascent, glyphs: (/** @type {string} */ string,
                    /** @type {any} */ read, /** @type {any} */ arg)=>
                    fonts.string(string, font, (glyph, pen)=>{
                        const { width: wide, offset } = glyph;
                        const bytes = glyph.bytes.slice(offset, offset + wide * glyph.height)
                            .map(shape);
                        read({ ...glyph, bytes, offset: 0 }, pen);
                    }, arg) };
            extTextOut(painter, { x: left + 4, y: y + 1, text, metrics, textColor, bkColor,
                bkMode: 1, flags: 2, rect: { left, top: y, right: left + COLUMN,
                    bottom: y + LINE } });
        });
    }));
    const pixels = new Uint8Array(WIDTH * height * 4);
    for (let y = 0; y < height; y++)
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
    return { name, width: WIDTH, height, bgra: btoa(text) };
}

/**
 * A letter's ink: the coverage of its glyph, summed.
 *
 * @param {any} font @param {string} letter @param {keyof typeof engines} engine
 * @param {(alpha: number) => number} [shape]
 */
const inkOf = (font, letter, engine, shape = alpha=>alpha)=>engines[engine].glyph(
    letter.charCodeAt(0), font, glyph=>glyph.bytes.subarray(glyph.offset,
        glyph.offset + glyph.width * glyph.height).reduce((sum, alpha)=>sum + shape(alpha), 0),
    null) ?? 0;

const CHARACTERS = [...new Set(LINES.join(''))];
/**
 * What the dialog's glyphs take to draw the first time, in milliseconds, and how many moved.
 *
 * @param {any} canvas
 */
const cost = canvas=>{
    const fonts = engineOver(canvas);
    const from = performance.now();
    FONTS.forEach(font=>CHARACTERS.forEach(letter=>{
        fonts.glyph(letter.charCodeAt(0), font, ()=>0, null);
    }));
    return { took: performance.now() - from, moved: /** @type {any} */ (fonts.figures)()
        .laidWhole };
};
/** Rounds of both, alternated, the first not counted. */
const rounds = Array.from({ length: 10 }, ()=>cost(undefined).took / cost(placelessCanvas).took)
    .slice(1);

for (const { name, faceName, weight } of FONTS)
{
    const line = document.body.appendChild(document.createElement('p'));
    line.title = name;
    line.textContent = LINES[0];
    line.style.fontFamily = familyOf(faceName);
    line.style.fontWeight = String(weight || 400);
}
/** @type {any} */ (globalThis).__result = { system: navigator.userAgent,
    pictures: PICTURES.map(drawn), glyphs: FONTS.length * CHARACTERS.length,
    moved: cost(undefined).moved, rounds,
    left: FONTS.map(font=>({ font: font.name, letters: [...LETTERS].map(letter=>{
        const whole = inkOf(font, letter, 'browser');
        return { letter, own: inkOf(unsmoothed(font), letter, 'own') / whole,
            cut: inkOf(font, letter, 'browser', cut) / whole };
    }) })) };
