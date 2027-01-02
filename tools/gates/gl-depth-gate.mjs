/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Depths as textures in the OpenGL renderer in Rust: given by the program in each of its formats,
 * whole and in part, between two draws of a frame, a stencil beside it; copied and blitted from
 * the window and a framebuffer object; compared with a coordinate by each of the eight functions;
 * read back (4.3.2 and 6.1.4) from both and from an image, in each type, and shown as it was read.
 * Every pixel is held against the answer computed here from OpenGL 2.1 (3.8.5, 3.8.14):
 * JavaScript's renderer copies no depth and compares none outside GLSL.
 *
 *     node tools/gates/gl-depth-gate.mjs [--headed]
 *
 * Exits 1 on any difference, an error of OpenGL's, one of the GPU's, or anything said.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { isMain } from '../lib/common.mjs';

const SIZE = 16;
/** A component of eight bits passes within this. */
const TOLERANCE = 1;
const [TEXTURE_2D, QUADS, DEPTH_TEST] = [0xde1, 7, 0xb71];
const [DEPTH_COMPONENT, DEPTH_STENCIL, FRAMEBUFFER] = [0x1902, 0x84f9, 0x8d40];
const [COLOUR_BIT, DEPTH_BIT] = [0x4000, 0x100];
const [COMPARE_MODE, COMPARE_FUNC, COMPARE_R] = [0x884c, 0x884d, 0x884e];

/** A depth for each texel, rows from the bottom, none the same. */
const RAMP = Array.from({ length: SIZE * SIZE }, (_, k)=>k / 255);
/** @param {number} value */
const f = value=>({ f: value });
/** @param {ArrayLike<number> & { buffer: ArrayBufferLike }} values */
const bytesOf = values=>({ bytes: [...new Uint8Array(values.buffer)] });

/** What each format is given as. @type {[string, number, number, number, any][]} */
const GIVEN = [
    ['bytes', DEPTH_COMPONENT, DEPTH_COMPONENT, 0x1401,
        bytesOf(Uint8Array.from(RAMP, d=>Math.round(d * 255)))],
    ['16 bits', 0x81a5, DEPTH_COMPONENT, 0x1403,
        bytesOf(Uint16Array.from(RAMP, d=>Math.round(d * 65535)))],
    ['24 bits of 32', 0x81a6, DEPTH_COMPONENT, 0x1405,
        bytesOf(Uint32Array.from(RAMP, d=>Math.round(d * 0xffffffff)))],
    ['floats', 0x8cac, DEPTH_COMPONENT, 0x1406, bytesOf(Float32Array.from(RAMP))],
    ['with a stencil', 0x88f0, DEPTH_STENCIL, 0x84fa,
        bytesOf(Uint32Array.from(RAMP, d=>(Math.round(d * 0xffffff) << 8 | 7) >>> 0))],
];

/** A rectangle from -1 to 1, its texture's coordinate `r` the same everywhere.
 * @param {number[]} box  left, bottom, right, top @param {number} z @param {number} [r] */
const quad = ([left, bottom, right, top], z, r = 0)=>[
    ['glBegin', QUADS],
    ...[[left, bottom], [right, bottom], [right, top], [left, top]].flatMap(([x, y])=>[
        ['glTexCoord3f', f((x + 1) / 2), f((y + 1) / 2), f(r)],
        ['glVertex3f', f(x), f(y), f(z)]]),
    ['glEnd'],
];
const WHOLE = [-1, -1, 1, 1];
/** What every case begins with. */
const FRESH = [
    ['glBindFramebuffer', FRAMEBUFFER, 0], ['glDisable', DEPTH_TEST], ['glDisable', TEXTURE_2D],
    ['glTexEnvi', 0x2300, 0x2200, 0x1e01], ['glClearColor', f(0), f(0), f(0), f(0)],
    ['glPixelStorei', 0xcf5, 1], ['glClear', COLOUR_BIT | DEPTH_BIT],
];
/** @param {number} name */
const bound = name=>[['glBindTexture', TEXTURE_2D, name],
    ['glTexParameteri', TEXTURE_2D, 0x2801, 0x2600],
    ['glTexParameteri', TEXTURE_2D, 0x2800, 0x2600]];
const SHOWN = [['glEnable', TEXTURE_2D], ...quad(WHOLE, 0)];
/** @param {number} internal @param {number} format @param {number} type @param {any} texels */
const image = (internal, format, type, texels)=>
    ['glTexImage2D', TEXTURE_2D, 0, internal, SIZE, SIZE, 0, format, type, texels];
const [, INTERNAL, FORMAT, TYPE, TEXELS] = GIVEN[2];
const RAMP_IMAGE = image(INTERNAL, FORMAT, TYPE, TEXELS);

/** The depths a scene leaves: unlike each way up and each way round. */
const STEPS = [['glEnable', DEPTH_TEST], ...quad([-1, -1, 0, 1], -0.5),
    ...quad([0, -1, 1, 0], 0.5)];
/** @param {number} x @param {number} y */
const stepAt = (x, y)=>(x < SIZE / 2 ? 0.25 : y < SIZE / 2 ? 0.75 : 1);
/** A framebuffer object of a colour and a depth, 3 and `depth`, drawn into.
 * @param {number} depth @param {any[]} made  the depth's image */
const offscreen = (depth, made)=>[
    ...bound(3), ['glTexImage2D', TEXTURE_2D, 0, 0x8058, SIZE, SIZE, 0, 0x1908, 0x1401, 0],
    ...bound(depth), made, ['glGenFramebuffers', 1, { bytes: [0, 0, 0, 0] }],
    ['glBindFramebuffer', FRAMEBUFFER, 1],
    ['glFramebufferTexture2D', FRAMEBUFFER, 0x8ce0, TEXTURE_2D, 3, 0],
    ['glFramebufferTexture2D', FRAMEBUFFER, 0x821a, TEXTURE_2D, 0, 0],
    ['glFramebufferTexture2D', FRAMEBUFFER, made[3] === 0x88f0 ? 0x821a : 0x8d00, TEXTURE_2D,
        depth, 0], ['glBindTexture', TEXTURE_2D, 0],
];
const COPIED = [['glClear', COLOUR_BIT], ['glDisable', DEPTH_TEST]];

const [PACK, UNPACK] = [0x88eb, 0x88ec];
/** A depth read into a buffer, which is then given as an image of greys and shown.
 * @param {any[]} read  the call, its place in the buffer last @param {number} type */
const readBack = (read, type)=>[
    ['glPixelStorei', 0xd05, 1], ['glGenBuffersARB', 1, { bytes: [0, 0, 0, 0] }],
    ['glBindBufferARB', PACK, 9], ['glBufferDataARB', PACK, SIZE * SIZE * 4,
        { bytes: new Array(SIZE * SIZE * 4).fill(0) }, 0x88e1], read,
    ['glBindBufferARB', PACK, 0], ['glBindFramebuffer', FRAMEBUFFER, 0], ...COPIED,
    ['glBindBufferARB', UNPACK, 9], ...bound(8),
    ['glTexImage2D', TEXTURE_2D, 0, 0x1909, SIZE, SIZE, 0, 0x1909, type, 0],
    ['glBindBufferARB', UNPACK, 0], ...SHOWN];
const TYPES = { bytes: 0x1401, shorts: 0x1403, integers: 0x1405, floats: 0x1406 };

/** What GL_NEVER and the seven after it say of a coordinate beside a depth. */
const COMPARISONS = [()=>false, (/** @type {number} */ r, /** @type {number} */ d)=>r < d,
    (/** @type {number} */ r, /** @type {number} */ d)=>r === d,
    (/** @type {number} */ r, /** @type {number} */ d)=>r <= d,
    (/** @type {number} */ r, /** @type {number} */ d)=>r > d,
    (/** @type {number} */ r, /** @type {number} */ d)=>r !== d,
    (/** @type {number} */ r, /** @type {number} */ d)=>r >= d, ()=>true];

/** @typedef {{ name: string, calls: any[][], at: (x: number, y: number) => number }} Case
 *     `at`: the grey a pixel is, rows from the bottom */

/** @returns {Case[]} */
export function cases(){
    const ramp = (/** @type {number} */ x, /** @type {number} */ y)=>RAMP[y * SIZE + x];
    const inside = (/** @type {number} */ x, /** @type {number} */ y)=>
        x >= 3 && x < 8 && y >= 2 && y < 5;
    const half = bytesOf(new Uint32Array(SIZE * SIZE).fill(0x80000000));
    const quarter = bytesOf(new Uint32Array(SIZE * SIZE).fill(0x40000000));
    return [
        ...GIVEN.map(([name, internal, format, type, texels])=>({
            name: `given as ${name}`, at: ramp,
            calls: [...FRESH, ...bound(1), image(internal, format, type, texels), ...SHOWN] })),
        { name: 'given in part', at: (x, y)=>(inside(x, y) ? 0.5 : ramp(x, y)),
            calls: [...FRESH, ...bound(1), RAMP_IMAGE, ['glTexSubImage2D', TEXTURE_2D, 0, 3, 2, 5,
                3, FORMAT, TYPE, half], ...SHOWN] },
        { name: 'given again between two draws', at: x=>(x < SIZE / 2 ? 0.5 : 0.25),
            calls: [...FRESH, ...bound(1), image(INTERNAL, FORMAT, TYPE, half),
                ['glEnable', TEXTURE_2D], ...quad([-1, -1, 0, 1], 0),
                ['glTexSubImage2D', TEXTURE_2D, 0, 0, 0, SIZE, SIZE, FORMAT, TYPE, quarter],
                ...quad([0, -1, 1, 1], 0)] },
        { name: 'copied from the window', at: stepAt,
            calls: [...FRESH, ...STEPS, ...bound(2), ['glCopyTexImage2D', TEXTURE_2D, 0, 0x81a6,
                0, 0, SIZE, SIZE, 0], ...COPIED, ...SHOWN] },
        { name: 'copied from the window into a part',
            at: (x, y)=>(inside(x, y) ? stepAt(x + 4, y + 5) : ramp(x, y)),
            calls: [...FRESH, ...STEPS, ...bound(1), RAMP_IMAGE, ['glCopyTexSubImage2D', TEXTURE_2D,
                0, 3, 2, 7, 7, 5, 3], ...COPIED, ...SHOWN] },
        { name: 'copied from a framebuffer object', at: stepAt,
            calls: [...FRESH, ...offscreen(4, image(INTERNAL, FORMAT, TYPE, 0)),
                ['glClear', COLOUR_BIT | DEPTH_BIT], ...STEPS, ...bound(2),
                ['glCopyTexImage2D', TEXTURE_2D, 0, 0x81a6, 0, 0, SIZE, SIZE, 0],
                ['glBindFramebuffer', FRAMEBUFFER, 0], ...COPIED, ...SHOWN] },
        { name: 'blitted from the window, turned over', at: (x, y)=>stepAt(SIZE - 1 - x, y),
            calls: [...FRESH, ...STEPS, ...offscreen(6, image(0x88f0, DEPTH_STENCIL, 0x84fa, 0)),
                ['glBindFramebuffer', 0x8ca8, 0], ['glBlitFramebuffer', 0, 0, SIZE, SIZE, SIZE, 0,
                    0, SIZE, DEPTH_BIT, 0x2600], ['glBindFramebuffer', FRAMEBUFFER, 0], ...bound(6),
                ...COPIED, ...SHOWN] },
        { name: 'blitted to the window, half its size', at: (x, y)=>(x < 8 && y < 8
            ? stepAt(x * 2, y * 2) : 1),
        calls: [...FRESH, ...offscreen(4, image(INTERNAL, FORMAT, TYPE, 0)),
            ['glClear', COLOUR_BIT | DEPTH_BIT], ...STEPS, ['glBindFramebuffer', 0x8ca9, 0],
            ['glBlitFramebuffer', 0, 0, SIZE, SIZE, 0, 0, 8, 8, DEPTH_BIT, 0x2600],
            ['glBindFramebuffer', FRAMEBUFFER, 0], ...bound(2), ['glCopyTexImage2D', TEXTURE_2D, 0,
                0x81a6, 0, 0, SIZE, SIZE, 0], ...COPIED, ...SHOWN] },
        { name: 'a stencil given with it', at: x=>(x % 2 ? 1 : 0),
            calls: [...FRESH, ...offscreen(7, image(0x88f0, DEPTH_STENCIL, 0x84fa, bytesOf(
                Uint32Array.from(RAMP, (_, k)=>k % 2 ? 7 : 3)))), ['glClear', COLOUR_BIT],
            ['glEnable', 0xb90], ['glStencilFunc', 0x202, 7, 255], ...quad(WHOLE, 0),
            ['glDisable', 0xb90], ['glBindFramebuffer', FRAMEBUFFER, 0], ...bound(3), ...SHOWN] },
        ...Object.entries(TYPES).flatMap(([name, type])=>[
            { name: `read from the window as ${name}`, at: stepAt,
                calls: [...FRESH, ...STEPS, ...readBack(['glReadPixels', 0, 0, SIZE, SIZE,
                    DEPTH_COMPONENT, type, 0], type)] },
            { name: `an image read as ${name}`, at: ramp,
                calls: [...FRESH, ...bound(1), RAMP_IMAGE, ...readBack(['glGetTexImage', TEXTURE_2D,
                    0, DEPTH_COMPONENT, type, 0], type)] }]),
        { name: 'read from a framebuffer object', at: stepAt,
            calls: [...FRESH, ...offscreen(4, image(INTERNAL, FORMAT, TYPE, 0)),
                ['glClear', COLOUR_BIT | DEPTH_BIT], ...STEPS, ...readBack(['glReadPixels', 0, 0,
                    SIZE, SIZE, DEPTH_COMPONENT, TYPE, 0], TYPE)] },
        { name: 'read from a part past the window\'s corner',
            at: (x, y)=>(x < 5 && y < 4 ? stepAt(x + 11, y + 12) : 0),
            calls: [...FRESH, ...STEPS, ...readBack(['glReadPixels', 11, 12, SIZE, SIZE,
                DEPTH_COMPONENT, 0x1401, 0], 0x1401)] },
        ...COMPARISONS.map((holds, k)=>({ name: `compared by 0x${(0x200 + k).toString(16)}`,
            at: (/** @type {number} */ x, /** @type {number} */ y)=>
                Number(holds(100 / 255, ramp(x, y))),
            calls: [...FRESH, ...bound(1), image(0x8cac, DEPTH_COMPONENT, 0x1406,
                bytesOf(Float32Array.from(RAMP))),
            ['glTexParameteri', TEXTURE_2D, COMPARE_MODE, COMPARE_R],
            ['glTexParameteri', TEXTURE_2D, COMPARE_FUNC, 0x200 + k], ['glEnable', TEXTURE_2D],
            ...quad(WHOLE, 0, 100 / 255), ['glTexParameteri', TEXTURE_2D, COMPARE_MODE, 0]] })),
    ];
}

/**
 * The pixels that are not what a case asks for, the first of them said.
 *
 * @param {Case} one @param {number[]} pixels  rows from the bottom, RGBA
 */
export function differing(one, pixels){
    let count = 0;
    let first = '';
    for (let k = 0; k < SIZE * SIZE; k++)
    {
        const wanted = one.at(k % SIZE, Math.floor(k / SIZE)) * 255;
        const got = pixels.slice(k * 4, k * 4 + 3);
        if (got.length < 3 || got.some(v=>Math.abs(v - wanted) > TOLERANCE))
        {
            first ||= `${k % SIZE},${Math.floor(k / SIZE)}: ${got} for ${Math.round(wanted)}`;
            count++;
        }
    }
    return { count, first };
}

function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {any[][][]} lists @param {number} size @param {boolean} whole */
    page.depthRun = async(lists, size, whole)=>{
        const { openGl, lateOf } = await import('/sandbox/gl-depth-draw.mjs');
        const adapter = await /** @type {any} */ (navigator).gpu.requestAdapter();
        const device = await adapter.requestDevice();
        const draw = await openGl(device, size, whole);
        const results = [];
        for (const calls of lists)
        {
            device.pushErrorScope('validation');
            const drawn = await draw(calls);
            const refused = await device.popErrorScope();
            results.push({ ...drawn, refused: refused?.message ?? null });
        }
        return { results, late: lateOf(device) };
    };
}

async function main(){
    const all = cases();
    let failed = 0;
    // Answered by the context that draws, and by one of its own, as a program is.
    for (const whole of [false, true])
    {
        await onGatePage([pageRunner], async call=>{
            const { results, late } = sound(await call('depthRun', all.map(one=>one.calls), SIZE,
                whole));
            if (late === 0)
            {
                failed++;
                console.log('no pipeline came late, as a program\'s do');
            }
            all.forEach((one, k)=>{
                const { pixels, error, said, refused } = results[k];
                const { count, first } = differing(one, pixels);
                if (count || error || refused || said.length)
                {
                    failed++;
                    console.log(`${one.name}${whole ? ', answered apart' : ''}: ${
                        JSON.stringify({ count, first, error, refused, said })}`);
                }
            });
        });
    }
    const asked = all.length * 2;
    console.log(`depths as textures in Rust: ${asked - failed} of ${asked} as OpenGL`
        + ' has them');
    process.exitCode = failed === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
