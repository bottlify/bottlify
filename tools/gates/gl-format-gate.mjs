/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the OpenGL renderer in Rust keeps of a texel, format by format: numbers past one and below
 * nought, given, read back as floats, sampled, drawn into, copied, blitted and averaged into mips.
 * Each is held against the answer computed here from OpenGL 3.0 (2.1, 3.9.1, 3.9.14, 4.3.2): a
 * gate that looks at eight bits of a window sees none of it.
 *
 *     node tools/gates/gl-format-gate.mjs [--headed]
 *
 * Exits 1 on any difference, an error of OpenGL's, one of the GPU's, or anything said.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { isMain } from '../lib/common.mjs';

/** The window's side, and a texture's. */
const SIZE = 16;
const SIDE = 4;
const [TEXTURE_2D, FRAMEBUFFER, COLOUR, FLOAT] = [0xde1, 0x8d40, 0x8ce0, 0x1406];
const [RED, RG, RGB, RGBA] = [0x1903, 0x8227, 0x1907, 0x1908];
/** @param {number} value */
const f = value=>({ f: value });
/** @param {number[]} values */
const floats = values=>({ bytes: [...new Uint8Array(new Float32Array(values).buffer)] });

/** A number as a float of `bits` of fraction holds it, five of exponent; nearest, ties to even.
 * @param {number} value @param {number} bits @param {boolean} [unsigned]  none below nought */
function small(value, bits, unsigned){
    if (value === 0 || (unsigned && value < 0))
    {
        return 0;
    }
    const power = Math.max(Math.floor(Math.log2(Math.abs(value))), -14);
    const step = 2 ** (power - bits);
    const whole = value / step;
    const low = Math.floor(whole);
    const up = whole - low > 0.5 || (whole - low === 0.5 && low % 2 !== 0);
    return Math.sign(value) * Math.min(Math.abs((low + Number(up)) * step), 65504);
}
/** @param {number} most */
const unorm = most=>(/** @type {number} */ v)=>
    Math.round(Math.min(Math.max(Math.fround(v), 0), 1) * most) / most;
const snorm = (/** @type {number} */ v)=>Math.round(Math.min(Math.max(v, -1), 1) * 127) / 127;
const half = (/** @type {number} */ v)=>small(v, 10);
const whole = Math.fround;
/** As a picture of sRGB's byte is seen (OpenGL 3.0, 3.9.15). @param {number} v */
const linear = v=>(v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** @typedef {{ name: string, internal: number, format: number, drawn?: boolean,
 *     keeps: (v: number, k: number, all: number[]) => number, seen?: (v: number) => number }} Kept
 *     `keeps`: a number as it is held, `seen` as it is sampled where that is another */
/** @type {Kept[]} */
const FORMATS = [
    { name: 'RGBA8', internal: 0x8058, format: RGBA, keeps: unorm(255), drawn: true },
    { name: 'RGB8', internal: 0x8051, format: RGB, keeps: unorm(255), drawn: true },
    { name: 'R8', internal: 0x8229, format: RED, keeps: unorm(255), drawn: true },
    { name: 'RG8', internal: 0x822b, format: RG, keeps: unorm(255), drawn: true },
    { name: 'RGBA8_SNORM', internal: 0x8f97, format: RGBA, keeps: snorm },
    { name: 'R8_SNORM', internal: 0x8f94, format: RED, keeps: snorm },
    { name: 'RGBA16F', internal: 0x881a, format: RGBA, keeps: half, drawn: true },
    { name: 'RGB16F', internal: 0x881b, format: RGB, keeps: half, drawn: true },
    { name: 'RG16F', internal: 0x822f, format: RG, keeps: half, drawn: true },
    { name: 'R16F', internal: 0x822d, format: RED, keeps: half, drawn: true },
    { name: 'RGBA32F', internal: 0x8814, format: RGBA, keeps: whole, drawn: true },
    { name: 'RG32F', internal: 0x8230, format: RG, keeps: whole, drawn: true },
    { name: 'R32F', internal: 0x822e, format: RED, keeps: whole, drawn: true },
    { name: 'R11F_G11F_B10F', internal: 0x8c3a, format: RGB,
        keeps: (v, k)=>small(v, k === 2 ? 5 : 6, true), drawn: true },
    // One exponent for the three: a channel's step is the largest one's.
    { name: 'RGB9_E5', internal: 0x8c3d, format: RGB, keeps: (v, k, all)=>{
        const step = 2 ** (Math.floor(Math.log2(Math.max(...all))) - 8);
        return Math.max(Math.round(v / step) * step, 0);
    } },
    { name: 'SRGB8_ALPHA8', internal: 0x8c43, format: RGBA, keeps: unorm(255),
        seen: v=>linear(unorm(255)(v)), drawn: true },
];
const RGBA8 = FORMATS[0];
const CHANNELS = { [RED]: 1, [RG]: 2, [RGB]: 3, [RGBA]: 4 };
/** Of whole numbers, those a float does not hold among them: name, format, sign, a colour. */
const WHOLE = /** @type {[string, number, string, number[]][]} */ ([
    ['RGBA8UI', 0x8d7c, 'u', [255, 1, 128, 77]], ['RGBA8I', 0x8d8e, '', [-128, 127, -1, 5]],
    ['RGBA16I', 0x8d88, '', [-32768, 32767, -7, 9]],
    ['RGBA32UI', 0x8d70, 'u', [4294967291, 16777217, 0, 12]],
    ['RGBA32I', 0x8d82, '', [-2147483647, 16777217, -1, 12]]]);
/** Arrays by name, target, format and the rows of a layer. */
const LAYERED = /** @type {[string, number, number, number][]} */ ([
    ['a 1D array of RGBA16F', 0x8c18, 0x881a, 1], ['a 1D array of RGBA32F', 0x8c18, 0x8814, 1],
    ['a 2D array of RGBA32F', 0x8c1a, 0x8814, 4]]);
/** One texel of each: past one, below nought, between two steps of eight bits. */
const TEXELS = [[5.5, -2.25, 0.1234, 1], [0.001, 1.5, 3.75, 0.5], [0, 1, 0.5, 0.25],
    [-0.75, 0.7, 100.5, 2]];
/** @param {Kept} kept @param {number} k  a texel's place, `SIDE` a row */
const texel = (kept, k)=>TEXELS[(k % SIDE + Math.floor(k / SIDE)) % 4].slice(0,
    CHANNELS[kept.format]);
/** What a shader and a read see of channels: those there are, then nought and a whole alpha.
 * @param {number[]} given @param {(v: number, k: number, all: number[]) => number} keeps */
const filled = (given, keeps)=>[0, 1, 2, 3].map(k=>(k < given.length ? keeps(given[k], k, given)
    : k === 3 ? 1 : 0));

const NEAREST = [['glTexParameteri', TEXTURE_2D, 0x2801, 0x2600],
    ['glTexParameteri', TEXTURE_2D, 0x2800, 0x2600]];
/** @param {Kept} kept @param {number} name @param {boolean} [empty] */
const made = (kept, name, empty)=>[['glBindTexture', TEXTURE_2D, name], ...NEAREST,
    ['glTexImage2D', TEXTURE_2D, 0, kept.internal, SIDE, SIDE, 0, kept.format, FLOAT, empty ? 0
        : floats(Array.from({ length: SIDE * SIDE }, (_, k)=>texel(kept, k)).flat())]];
/** @param {number} name @param {number} [target] */
const attached = (name, target = FRAMEBUFFER)=>[
    ['glGenFramebuffers', 2, { bytes: [0, 0, 0, 0, 0, 0, 0, 0] }],
    ['glBindFramebuffer', target, name],
    ['glFramebufferTexture2D', target, COLOUR, TEXTURE_2D, name, 0]];
const READ = ['glReadPixels', 0, 0, SIDE, SIDE, RGBA, FLOAT, { answer: SIDE * SIDE * 16 }];
const HELD = ['glGetTexImage', TEXTURE_2D, 0, RGBA, FLOAT, { answer: SIDE * SIDE * 16 }];
const FRESH = [['glBindFramebuffer', FRAMEBUFFER, 0], ['glDisable', TEXTURE_2D],
    ['glPixelStorei', 0xcf5, 1], ['glClearColor', f(0), f(0), f(0), f(0)], ['glClear', 0x4000]];
/** What a cleared target is given. */
const CLEAR = [2.5, -1.5, 0.31, 4];

/** @typedef {{ name: string, calls: any[][], within: number,
 *     side?: number, count?: number, words?: any, wanted: (k: number) => number[] }} Case
 *     `wanted`: four numbers, by the texel */

/** @returns {Case[]} */
export function cases(){
    /** @type {Case[]} */
    const all = [];
    for (const kept of FORMATS)
    {
        const within = 1e-6;
        const wanted = (/** @type {number} */ k)=>filled(texel(kept, k), kept.keeps);
        all.push({ name: `${kept.name} given`, within, wanted,
            calls: [...FRESH, ...made(kept, 1), HELD] });
        if (!kept.drawn)
        {
            continue;
        }
        const clear = CLEAR.slice(0, CHANNELS[kept.format]);
        all.push({ name: `${kept.name} cleared`, within, wanted: ()=>filled(clear, kept.keeps),
            calls: [...FRESH, ...made(kept, 1, true), ...attached(1),
                ['glClearColor', ...CLEAR.map(f)], ['glClear', 0x4000], READ] });
        all.push({ name: `${kept.name} copied into its like`, within, wanted,
            calls: [...FRESH, ...made(kept, 1), ...attached(1), ['glBindTexture', TEXTURE_2D, 2],
                ...NEAREST, ['glCopyTexImage2D', TEXTURE_2D, 0, kept.internal, 0, 0, SIDE, SIDE, 0],
                HELD] });
        all.push({ name: `${kept.name} copied into RGBA8`, within: 1 / 255,
            wanted: k=>filled(texel(kept, k), (...v)=>unorm(255)(kept.keeps(...v))),
            calls: [...FRESH, ...made(kept, 1), ...attached(1), ['glBindTexture', TEXTURE_2D, 2],
                ...NEAREST, ['glCopyTexImage2D', TEXTURE_2D, 0, 0x8058, 0, 0, SIDE, SIDE, 0],
                HELD] });
        all.push({ name: `${kept.name} blitted into its like`, within, wanted,
            calls: [...FRESH, ...made(kept, 1), ...made(kept, 2, true), ...attached(2, 0x8ca9),
                ...attached(1, 0x8ca8), ['glBlitFramebuffer', 0, 0, SIDE, SIDE, 0, 0, SIDE, SIDE,
                    0x4000, 0x2600], ['glBindFramebuffer', 0x8ca8, 2], READ] });
        // What has no alpha has one of one, whatever its storage was given.
        const bare = CHANNELS[kept.format] < 4;
        const pale = [...FRESH, ...made(kept, 1, true), ...attached(1),
            ['glClearColor', f(0.25), f(0.5), f(0.75), f(0.25)], ['glClear', 0x4000]];
        const held = filled([0.25, 0.5, 0.75].slice(0, CHANNELS[kept.format]), kept.keeps);
        bare && all.push({ name: `${kept.name} cleared and copied into RGBA8`, within: 1 / 255,
            wanted: ()=>held, calls: [...pale, ['glBindTexture', TEXTURE_2D, 2], ...NEAREST,
                ['glCopyTexImage2D', TEXTURE_2D, 0, 0x8058, 0, 0, SIDE, SIDE, 0], HELD] },
        // Through one more with no alpha, whose own storage is copied as it lies.
        { name: `${kept.name} cleared, copied into its like and that into RGBA8`, within: 1 / 255,
            wanted: ()=>held, calls: [...pale, ['glBindTexture', TEXTURE_2D, 2], ...NEAREST,
                ['glCopyTexImage2D', TEXTURE_2D, 0, kept.internal, 0, 0, SIDE, SIDE, 0],
                ['glBindFramebuffer', FRAMEBUFFER, 2], ['glFramebufferTexture2D', FRAMEBUFFER,
                    COLOUR, TEXTURE_2D, 2, 0], ['glBindTexture', TEXTURE_2D, 3], ...NEAREST,
                ['glCopyTexImage2D', TEXTURE_2D, 0, 0x8058, 0, 0, SIDE, SIDE, 0], HELD] },
        { name: `${kept.name} cleared and blitted into RGBA8`, within: 1 / 255, wanted: ()=>held,
            calls: [...pale, ...made(RGBA8, 2, true), ...attached(2, 0x8ca9),
                ['glBlitFramebuffer', 0, 0, SIDE, SIDE, 0, 0, SIDE, SIDE, 0x4000, 0x2600],
                ['glBindFramebuffer', 0x8ca8, 2], READ] });
        const source = [1, 0.5, 0.25, 0.5];
        // By DST_ALPHA and the rest of it, and by SRC_ALPHA_SATURATE, which is none of it then.
        kept.seen || /32F/.test(kept.name) || bare && [[0x304, 0x305, 1, 0], [0x308, 1, 0, 1]]
            .forEach(([from, to, a, b])=>all.push({ within: 2 ** -6,
                name: `${kept.name} blended by its alpha, 0x${from.toString(16)}`,
                wanted: ()=>filled(held.slice(0, CHANNELS[kept.format]).map((v, n)=>
                    source[n] * a + v * b), kept.keeps),
                calls: [...pale, ['glViewport', 0, 0, SIDE, SIDE], ['glEnable', 0xbe2],
                    ['glBlendFunc', from, to], ['glColor4f', ...source.map(f)], ['glRectf', f(-1),
                        f(-1), f(1), f(1)], ['glDisable', 0xbe2],
                    ['glViewport', 0, 0, SIZE, SIZE], READ] }));
        // A row of it alone, and two of its channels: a draw, where the whole is the pass's own.
        // A pass rounds to a packed float as the GPU likes: down, or to the nearest.
        const rounded = kept.name.startsWith('R11F') ? 2 ** -6 : within;
        all.push({ name: `${kept.name} cleared in part`, within: rounded, wanted: k=>{
            const had = filled(texel(kept, k), kept.keeps);
            const now = filled(clear, kept.keeps);
            return had.map((v, n)=>(k >> 2 === 1 && n % 2 === 0 ? now[n] : v));
        }, calls: [...FRESH, ...made(kept, 1), ...attached(1), ['glClearColor', ...CLEAR.map(f)],
            ['glEnable', 0xc11], ['glScissor', 0, 1, SIDE, 1], ['glColorMask', 1, 0, 1, 0],
            ['glClear', 0x4000], ['glDisable', 0xc11], ['glColorMask', 1, 1, 1, 1], READ] });
        const means = kept.seen ? null : [0, 1, 2, 3].map(at=>{
            const four = [0, 1, 4, 5].map(k=>filled(texel(kept,
                k + (at & 1) * 2 + (at >> 1) * 8), kept.keeps));
            return [0, 1, 2, 3].map(n=>four.reduce((sum, v)=>sum + v[n], 0) / 4);
        });
        means && all.push({ name: `${kept.name} averaged into its mip`, within: 0.02, side: 2,
            wanted: k=>means[k], calls: [...FRESH, ...made(kept, 1),
                ['glGenerateMipmap', TEXTURE_2D], ['glGetTexImage', TEXTURE_2D, 1, RGBA, FLOAT,
                    { answer: 64 }]] });
    }
    // Levels of an array's layers and a volume's slices, in floats the JavaScript makes none of.
    for (const [name, target, internal, tall] of LAYERED)
    {
        const at = (/** @type {number} */ layer, /** @type {number} */ k)=>layer * 10 + k - 3.5;
        const count = SIDE * tall;
        const given = floats(Array.from({ length: count * 2 }, (_, k)=>[0, 1, 2, 3].map(n=>
            at(k / count | 0, k % count) + n)).flat());
        const low = Math.max(tall / 2, 1);
        all.push({ name: `${name}, its level made`, within: 1e-6, count: 2 * low * 2, wanted: k=>{
            const x = k % 2, y = (k >> 1) % low;
            const layer = Math.floor(k / (2 * low));
            const mean = [0, 1].flatMap(dy=>[0, 1].map(dx=>at(layer, Math.min(y * 2 + dy, tall - 1)
                * SIDE + x * 2 + dx))).reduce((sum, v)=>sum + v, 0) / 4;
            return [0, 1, 2, 3].map(n=>mean + n);
        }, calls: [...FRESH, ['glBindTexture', target, target === 0x8c18 ? 7 : 8],
            ['glTexParameteri', target, 0x2801, 0x2600],
            tall === 1 ? ['glTexImage2D', target, 0, internal, SIDE, 2, 0, RGBA, FLOAT, given]
                : ['glTexImage3D', target, 0, internal, SIDE, tall, 2, 0, RGBA, FLOAT, given],
            ['glGenerateMipmap', target], ['glGetTexImage', target, 1, RGBA, FLOAT,
                { answer: 2 * low * 2 * 16 }]] });
    }
    for (const [name, internal] of [['RGBA16F', 0x881a], ['RGBA32F', 0x8814], ['R32F', 0x822e]])
    {
        const at = (/** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ z)=>
            x + y * 4 - z * 8 - 3.5;
        const corner = [0, 1, 2, 3, 4, 5, 6, 7];
        // Four slices into two: a level's storage of its own, and a slice of it each.
        all.push({ name: `a 3D texture of ${name}, its level made`, within: 1e-6, count: 8,
            wanted: k=>{
                const mean = corner.reduce((sum, c)=>sum + at((k & 1) * 2 + (c & 1),
                    (k >> 1 & 1) * 2 + (c >> 1 & 1), (k >> 2) * 2 + (c >> 2)), 0) / 8;
                return name === 'R32F' ? [mean, 0, 0, 1] : [0, 1, 2, 3].map(n=>mean + n);
            }, calls: [...FRESH, ['glBindTexture', 0x806f, 9], ['glTexParameteri', 0x806f, 0x2801,
                0x2600], ['glTexImage3D', 0x806f, 0, internal, SIDE, SIDE, 4, 0, RGBA, FLOAT,
                floats(Array.from({ length: 64 }, (_, k)=>[0, 1, 2, 3].map(n=>
                    at(k & 3, k >> 2 & 3, k >> 4) + n)).flat())], ['glGenerateMipmap', 0x806f],
            ['glGetTexImage', 0x806f, 1, RGBA, FLOAT, { answer: 128 }]] });
    }
    for (const [name, internal, sign, numbers] of WHOLE)
    {
        const clear = [`glClearBuffer${sign}iv`, 0x1800, 0, { bytes: [...new Uint8Array(
            Int32Array.from(numbers).buffer)] }];
        const calls = [...FRESH, ['glBindTexture', TEXTURE_2D, 1], ...NEAREST, ['glTexImage2D',
            TEXTURE_2D, 0, internal, SIDE, SIDE, 0, 0x8d99, sign ? 0x1405 : 0x1404, 0],
        ...attached(1), clear];
        const read = ['glGetTexImage', TEXTURE_2D, 0, 0x8d99, sign ? 0x1405 : 0x1404,
            { answer: SIDE * SIDE * 16 }];
        const words = sign ? Uint32Array : Int32Array;
        all.push({ name: `${name} cleared`, within: 0, words, wanted: ()=>numbers,
            calls: [...calls, read] },
        { name: `${name} cleared in part`, within: 0, words,
            wanted: k=>numbers.map((v, n)=>(k >> 2 === 1 && n % 2 === 0 ? 3 : v)),
            calls: [...calls, ['glEnable', 0xc11], ['glScissor', 0, 1, SIDE, 1],
                ['glColorMask', 1, 0, 1, 0], [clear[0], 0x1800, 0, { bytes: [3, 0, 0, 0, 3, 0, 0, 0,
                    3, 0, 0, 0, 3, 0, 0, 0] }], ['glDisable', 0xc11],
                ['glColorMask', 1, 1, 1, 1], read] });
    }
    return all;
}

/**
 * The texels that are not what a case asks for, the first of them said.
 *
 * @param {Case} one @param {number[]} bytes  four floats a texel
 */
export function differing(one, bytes){
    const held = new (one.words ?? Float32Array)(new Uint8Array(bytes).buffer);
    let count = 0;
    let first = '';
    for (let k = 0; k < (one.count ?? (one.side ?? SIDE) ** 2); k++)
    {
        const wanted = one.wanted(k);
        const got = [...held.subarray(k * 4, k * 4 + 4)];
        if (got.length < 4 || got.some((v, n)=>
            !(Math.abs(v - wanted[n]) <= one.within * Math.max(1, Math.abs(wanted[n])))))
        {
            first ||= `${k}: ${got} for ${wanted}`;
            count++;
        }
    }
    return { count, first };
}

/** The same textures seen by a draw into the window, an eighth of each number: past one they stay.
 * @returns {{ name: string, calls: any[][], seen: (x: number, y: number) => number[] }[]} */
export function sights(){
    return FORMATS.map(kept=>({ name: `${kept.name} sampled`,
        seen: (x, y)=>filled(texel(kept, Math.floor(y / SIZE * SIDE) * SIDE + Math.floor(
            x / SIZE * SIDE)), kept.seen ?? kept.keeps).slice(0, 3)
            .map(v=>Math.min(Math.max(v / 8, 0), 1) * 255),
        calls: [...FRESH, ...made(kept, 1), ['glEnable', TEXTURE_2D],
            ['glTexEnvi', 0x2300, 0x2200, 0x2100], ['glColor4f', ...[1, 1, 1, 8].map(v=>f(v / 8))],
            ['glBegin', 7], ...[[-1, -1], [1, -1], [1, 1], [-1, 1]].flatMap(([x, y])=>[
                ['glTexCoord2f', f((x + 1) / 2), f((y + 1) / 2)], ['glVertex2f', f(x), f(y)]]),
            ['glEnd']] }));
}

/** The same of the window's pixels. @param {{ seen: (x: number, y: number) => number[] }} one
 * @param {number[]} pixels */
function unlike(one, pixels){
    let count = 0;
    let first = '';
    for (let at = 0; at < SIZE * SIZE; at++)
    {
        const wanted = one.seen(at % SIZE, Math.floor(at / SIZE));
        const got = pixels.slice(at * 4, at * 4 + 3);
        if (wanted.some((v, n)=>!(Math.abs(v - got[n]) <= 1)))
        {
            first ||= `${at}: ${got} for ${wanted.map(Math.round)}`;
            count++;
        }
    }
    return { count, first };
}

function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {any[][][]} lists @param {number} size @param {boolean} able  of what the adapter
     *     has of features, or of none @param {boolean} apart */
    page.formatRun = async(lists, size, able, apart)=>{
        const { openGl } = await import('/sandbox/gl-depth-draw.mjs');
        const adapter = await /** @type {any} */ (navigator).gpu.requestAdapter();
        const device = await adapter.requestDevice({ requiredFeatures: able
            ? ['rg11b10ufloat-renderable', 'float32-filterable', 'float32-blendable'].filter(name=>
                adapter.features.has(name)) : [] });
        const draw = await openGl(device, size, apart);
        const results = [];
        for (const calls of lists)
        {
            device.pushErrorScope('validation');
            const drawn = await draw(calls);
            const refused = await device.popErrorScope();
            results.push({ ...drawn, refused: refused?.message ?? null });
        }
        return { results };
    };
}

async function main(){
    const [kept, seen] = [cases(), sights()];
    const all = [...kept, ...seen];
    let failed = 0;
    // A device that has all it may, and one that has the least there is; answered by the context
    // that draws, and by one of its own (`graphics.rust`'s whole).
    for (const [able, apart] of [[true, false], [false, false], [true, true], [false, true]])
    {
        await onGatePage([pageRunner], async call=>{
            const { results } = sound(await call('formatRun', all.map(one=>one.calls), SIZE, able,
                apart));
            for (const [k, { pixels, answer, error, said, refused }] of results.entries())
            {
                // In halves, which are finer, where no pass draws into packed floats.
                const finer = !able && all[k].name.startsWith('R11F');
                const { count, first } = finer ? { count: 0, first: '' }
                    : k < kept.length ? differing(kept[k], answer)
                        : unlike(seen[k - kept.length], pixels);
                if (count || error || refused || said.length)
                {
                    failed++;
                    console.log(`${all[k].name}${able ? '' : ', with no feature'}${
                        apart ? ', answered apart' : ''}: ${
                        JSON.stringify({ count, first, error, refused, said })}`);
                }
            }
        });
    }
    const asked = all.length * 4;
    console.log(`formats in Rust: ${asked - failed} of ${asked} as OpenGL has them`);
    process.exitCode = failed === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
