/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A five-by-seven pixel face for the printable ASCII characters: what text
 * is drawn with until there is a rasteriser and a real font behind it.
 *
 * The shapes are this project's own, drawn as pictures so a wrong dot is
 * visible where it is wrong. Every glyph is five columns wide and seven rows
 * tall; the metrics a program lays text out with are the font engine's,
 * not these, so a cell wider or taller than the glyph is padding around it
 * and never a different advance.
 */

const ROWS = 7;
const COLUMNS = 5;

/** @type {Record<string, string[]>} */
const PICTURES = {
    ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
    '!': ['..#..', '..#..', '..#..', '..#..', '..#..', '.....', '..#..'],
    '"': ['.#.#.', '.#.#.', '.#.#.', '.....', '.....', '.....', '.....'],
    '#': ['.#.#.', '.#.#.', '#####', '.#.#.', '#####', '.#.#.', '.#.#.'],
    $: ['..#..', '.####', '#.#..', '.###.', '..#.#', '####.', '..#..'],
    '%': ['##...', '##..#', '...#.', '..#..', '.#...', '#..##', '...##'],
    '&': ['.##..', '#..#.', '#.#..', '.#...', '#.#.#', '#..#.', '.##.#'],
    '\'': ['..#..', '..#..', '..#..', '.....', '.....', '.....', '.....'],
    '(': ['...#.', '..#..', '.#...', '.#...', '.#...', '..#..', '...#.'],
    ')': ['.#...', '..#..', '...#.', '...#.', '...#.', '..#..', '.#...'],
    '*': ['.....', '..#..', '#.#.#', '.###.', '#.#.#', '..#..', '.....'],
    '+': ['.....', '..#..', '..#..', '#####', '..#..', '..#..', '.....'],
    ',': ['.....', '.....', '.....', '.....', '.##..', '..#..', '.#...'],
    '-': ['.....', '.....', '.....', '#####', '.....', '.....', '.....'],
    '.': ['.....', '.....', '.....', '.....', '.....', '.##..', '.##..'],
    '/': ['.....', '....#', '...#.', '..#..', '.#...', '#....', '.....'],
    0: ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
    1: ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
    2: ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
    3: ['#####', '...#.', '..#..', '...#.', '....#', '#...#', '.###.'],
    4: ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
    5: ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
    6: ['..##.', '.#...', '#....', '####.', '#...#', '#...#', '.###.'],
    7: ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
    8: ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
    9: ['.###.', '#...#', '#...#', '.####', '....#', '...#.', '.##..'],
    ':': ['.....', '.##..', '.##..', '.....', '.##..', '.##..', '.....'],
    ';': ['.....', '.##..', '.##..', '.....', '.##..', '..#..', '.#...'],
    '<': ['...#.', '..#..', '.#...', '#....', '.#...', '..#..', '...#.'],
    '=': ['.....', '.....', '#####', '.....', '#####', '.....', '.....'],
    '>': ['.#...', '..#..', '...#.', '....#', '...#.', '..#..', '.#...'],
    '?': ['.###.', '#...#', '....#', '...#.', '..#..', '.....', '..#..'],
    '@': ['.###.', '#...#', '....#', '.##.#', '#.#.#', '#.#.#', '.###.'],
    A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
    B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
    C: ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
    D: ['###..', '#..#.', '#...#', '#...#', '#...#', '#..#.', '###..'],
    E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
    F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
    G: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.####'],
    H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
    I: ['.###.', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.'],
    J: ['..###', '...#.', '...#.', '...#.', '...#.', '#..#.', '.##..'],
    K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
    L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
    M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
    N: ['#...#', '#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#'],
    O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
    P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
    Q: ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
    R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
    S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
    T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
    U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
    V: ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
    W: ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '##.##', '#...#'],
    X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
    Y: ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
    Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
    '[': ['.###.', '.#...', '.#...', '.#...', '.#...', '.#...', '.###.'],
    '\\': ['.....', '#....', '.#...', '..#..', '...#.', '....#', '.....'],
    ']': ['.###.', '...#.', '...#.', '...#.', '...#.', '...#.', '.###.'],
    '^': ['..#..', '.#.#.', '#...#', '.....', '.....', '.....', '.....'],
    _: ['.....', '.....', '.....', '.....', '.....', '.....', '#####'],
    '`': ['.#...', '..#..', '...#.', '.....', '.....', '.....', '.....'],
    a: ['.....', '.....', '.###.', '....#', '.####', '#...#', '.####'],
    b: ['#....', '#....', '#.##.', '##..#', '#...#', '#...#', '####.'],
    c: ['.....', '.....', '.###.', '#....', '#....', '#...#', '.###.'],
    d: ['....#', '....#', '.##.#', '#..##', '#...#', '#...#', '.####'],
    e: ['.....', '.....', '.###.', '#...#', '#####', '#....', '.###.'],
    f: ['..##.', '.#..#', '.#...', '###..', '.#...', '.#...', '.#...'],
    g: ['.....', '.....', '.####', '#...#', '.####', '....#', '.###.'],
    h: ['#....', '#....', '#.##.', '##..#', '#...#', '#...#', '#...#'],
    i: ['..#..', '.....', '.##..', '..#..', '..#..', '..#..', '.###.'],
    j: ['...#.', '.....', '..##.', '...#.', '...#.', '#..#.', '.##..'],
    k: ['#....', '#....', '#..#.', '#.#..', '##...', '#.#..', '#..#.'],
    l: ['.##..', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.'],
    m: ['.....', '.....', '##.#.', '#.#.#', '#.#.#', '#...#', '#...#'],
    n: ['.....', '.....', '#.##.', '##..#', '#...#', '#...#', '#...#'],
    o: ['.....', '.....', '.###.', '#...#', '#...#', '#...#', '.###.'],
    p: ['.....', '.....', '####.', '#...#', '####.', '#....', '#....'],
    q: ['.....', '.....', '.####', '#...#', '.####', '....#', '....#'],
    r: ['.....', '.....', '#.##.', '##..#', '#....', '#....', '#....'],
    s: ['.....', '.....', '.####', '#....', '.###.', '....#', '####.'],
    t: ['.#...', '.#...', '###..', '.#...', '.#...', '.#..#', '..##.'],
    u: ['.....', '.....', '#...#', '#...#', '#...#', '#..##', '.##.#'],
    v: ['.....', '.....', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
    w: ['.....', '.....', '#...#', '#...#', '#.#.#', '#.#.#', '.#.#.'],
    x: ['.....', '.....', '#...#', '.#.#.', '..#..', '.#.#.', '#...#'],
    y: ['.....', '.....', '#...#', '#...#', '.####', '....#', '.###.'],
    z: ['.....', '.....', '#####', '...#.', '..#..', '.#...', '#####'],
    '{': ['...#.', '..#..', '..#..', '.#...', '..#..', '..#..', '...#.'],
    '|': ['..#..', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
    '}': ['.#...', '..#..', '..#..', '...#.', '..#..', '..#..', '.#...'],
    '~': ['.....', '.....', '.#..#', '#.#.#', '#..#.', '.....', '.....'],
};

/**
 * The glyph rows as bit masks, the leftmost column in the top bit, so a
 * draw tests a bit rather than a character. Built once from the pictures.
 *
 * @type {Map<number, number[]>}
 */
const MASKS = new Map();
function maskGlyphs(){
    for (const [character, rows] of Object.entries(PICTURES))
    {
        if (rows.length !== ROWS || rows.some(row=>row.length !== COLUMNS))
        {
            throw new Error(`The glyph for "${character}" is not ${COLUMNS} by ${ROWS}`);
        }
        MASKS.set(character.charCodeAt(0), rows.map(row=>[...row]
            .reduce((mask, dot)=>(mask << 1) | (dot === '#' ? 1 : 0), 0)));
    }
}
maskGlyphs();

/** The rows of a character's glyph as bit masks, or null for one with no picture. */
export const GLYPH_ROWS = ROWS;
export const GLYPH_COLUMNS = COLUMNS;

/**
 * @param {number} code  A character code.
 * @returns {number[] | null}
 */
export function glyphOf(code){
    return MASKS.get(code) ?? null;
}

/**
 * A character of this face as a font engine's glyph: its picture by the largest whole number that
 * keeps it inside the cell, its last row on the baseline, or a block for one it has no picture of.
 *
 * @param {number} code @param {import('./contract.js').TextMetrics} cell @param {number} advance
 * @returns {{ bytes: Uint8Array, offset: number, width: number, height: number, left: number,
 *     top: number, advance: number }}
 */
export function builtInGlyph(code, { cellWidth, ascent }, advance){
    const rows = glyphOf(code);
    if (!rows)
    {
        return blockOf(code === 0x20, cellWidth, ascent, advance);
    }
    const scale = Math.max(1, Math.min(Math.floor((cellWidth - 1) / COLUMNS),
        Math.floor((ascent - 1) / ROWS)));
    const glyph = drawn.get(scale * 0x10000 + code) ?? drawnOf(rows, scale, code);
    glyph.top = Math.max(1, ascent - glyph.height);
    glyph.advance = advance;
    return glyph;
}

/** The characters of this face already drawn, each size's by itself: read at once, as a font
 * engine's are. @type {Map<number, ReturnType<typeof builtInGlyph>>} */
const drawn = new Map();

/** A character drawn for the first time at a size.
 * @param {number[]} rows @param {number} scale @param {number} code */
function drawnOf(rows, scale, code){
    const width = COLUMNS * scale;
    const height = ROWS * scale;
    // cold: once for a character at a size.
    const glyph = { bytes: Uint8Array.from({ length: width * height }, (_, at)=>
        (rows[Math.floor(at / width / scale)] >> COLUMNS - 1 - Math.floor(at % width / scale)
            & 1) * 255), offset: 0, width, height, left: 0, top: 0, advance: 0 };
    drawn.set(scale * 0x10000 + code, glyph);
    return glyph;
}

/** What stands for a character of no picture. @param {boolean} blank @param {number} cellWidth
 * @param {number} ascent @param {number} advance */
function blockOf(blank, cellWidth, ascent, advance){
    const width = blank ? 0 : Math.max(0, Math.min(Math.max(1, cellWidth - 1), advance));
    const height = width === 0 ? 0 : Math.max(1, ascent - 1);
    // cold: a character this face has not, in a run with no canvas.
    return { bytes: new Uint8Array(width * height).fill(255), offset: 0, width, height,
        left: 0, top: 1, advance };
}

/**
 * @param {string} text
 * @param {import("./contract.js").TextMetrics} metrics
 * @param {number[]} [dx]   Per-character advances, as ExtTextOut takes them.
 * @returns {number} how wide the string is, in pixels
 */
export function textExtent(text, metrics, dx){
    if (!metrics.glyphs || (dx && dx.length >= text.length))
    {
        let total = 0;
        for (let index = 0; index < text.length; index++)
        {
            total += dx?.[index] ?? metrics.cellWidth;
        }
        return total;
    }
    extent.dx = dx;
    extent.index = 0;
    extent.total = 0;
    metrics.glyphs(text, addAdvance, extent);
    extent.dx = undefined;
    return extent.total;
}

/**
 * The string being measured, one object for all of them: a string is measured in one go.
 *
 * @type {{ dx: number[] | undefined, index: number, total: number }}
 */
const extent = { dx: undefined, index: 0, total: 0 };

/** @param {import("./fonts.js").Glyph} glyph @param {typeof extent} sum */
const addAdvance = (glyph, sum)=>{
    sum.total += sum.dx?.[sum.index++] ?? glyph.advance;
};
