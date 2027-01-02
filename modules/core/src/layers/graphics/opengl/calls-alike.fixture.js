/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded programs over OPENGL32's own entry points, each call made on two sides of the rings'
 * fixture (`two-sides.fixture.js`) and held alike by what a program can see: the answer, the
 * error and its memory. A call's arguments come of its signature (`registry.js`); those that
 * JavaScript took without an error are kept and varied, so that the state they leave is reached.
 */

import { utf8 } from '../../../system/text.js';
import { GL } from './constants.js';
import { TEX } from './formats.js';
import { GL_SIGNATURES } from './registry.js';
import { HDC, side } from './two-sides.fixture.js';

/** The program's memory its pointers lead to, and where the text of a shader goes. */
const [AREA, AREA_BYTES, TEXT] = [0x10000, 0x8000, 0x9000];
const ENUMS = [...new Set([...Object.values(GL), ...Object.values(TEX)].filter(value=>
    typeof value === 'number' && value >= 0 && value < 0x10000))];
/** Those with no part in this: they answer an address, take a callback or text, or wait. */
const APART = new RegExp(['^glFinish$', '^glFlush$', 'Callback', 'ShaderSource',
    'Map(Named)?Buffer',
    'Unmap', 'FlushMapped', 'ClientWait', 'WaitSync', 'Pointerv', 'BufferPointer', 'GetSynciv',
    'ObjectPtr', 'Semaphore', 'Memory.*EXT', 'DebugMessage', 'Binary', 'Specialize',
    'Handle.*(ARB|NV)$', 'Sparse', 'Dispatch'].join('|'));
/** The text before a name's number of dimensions, and what each argument is: a target `t`, a
 * texture `x`, a level `l`, a format kept `n`, one given `f`, a type `y`, a size `s`, an offset
 * `o`, a border `b`, bytes `z`, another enumerant `e`. */
const SHAPES = Object.freeze({
    glTexImage1D: 'tlnsbfyp', glTexImage2D: 'tlnssbfyp', glTexImage3D: 'tlnsssbfyp',
    glTexSubImage1D: 'tlosfyp', glTexSubImage2D: 'tloossfyp', glTexSubImage3D: 'tlooosssfyp',
    glTextureSubImage1D: 'xlosfyp', glTextureSubImage2D: 'xloossfyp',
    glTextureSubImage3D: 'xlooosssfyp',
    glCompressedTexImage2D: 'tlnssbzp', glCompressedTexSubImage2D: 'tloossnzp',
    glCompressedTextureSubImage2D: 'xloossnzp',
    glCopyTexImage1D: 'tlnoosb', glCopyTexImage2D: 'tlnoossb', glCopyTexSubImage1D: 'tlooos',
    glCopyTexSubImage2D: 'tlooooss', glCopyTexSubImage3D: 'tloooooss',
    glCopyTextureSubImage2D: 'xlooooss', glCopyImageSubData: 'xtloooxtlooosss',
    glCopyPixels: 'oosse', glDrawPixels: 'ssfyp', glReadPixels: 'oossfyp',
    glReadnPixels: 'oossfyzp', glBitmap: 'ssffffp',
    glGetTexImage: 'tlfyp', glGetnTexImage: 'tlfyzp', glGetTextureImage: 'xlfyzp',
    glGetTextureSubImage: 'xlooosssfyzp', glGetCompressedTexImageARB: 'tlp',
    glGetCompressedTextureImage: 'xlzp',
    glClearTexImage: 'xlfyp', glClearTexSubImage: 'xlooosssfyp',
    glInvalidateTexImage: 'xl', glInvalidateTexSubImage: 'xlooosss',
    glTexStorage1D: 'tlns', glTexStorage2D: 'tlnss', glTexStorage3D: 'tlnsss',
    glTextureStorage1D: 'xlns', glTextureStorage2D: 'xlnss', glTextureStorage3D: 'xlnsss',
    glRenderbufferStorage: 'enss', glRenderbufferStorageMultisample: 'elnss',
    glNamedRenderbufferStorage: 'xnss', glNamedRenderbufferStorageMultisample: 'xlnss',
    glBufferStorage: 'bzpe', glNamedBufferStorage: 'xzpe',
    glPixelMapfv: 'msp', glPixelMapuiv: 'msp', glPixelMapusv: 'msp', glGetPixelMapfv: 'mp',
    glGetPixelMapuiv: 'mp', glGetPixelMapusv: 'mp', glAccum: 'ef',
    glMapGrid1f: 'sff', glMapGrid2f: 'sffsff', glEvalMesh1: 'eoo', glEvalMesh2: 'eoooo',
    glMap1f: 'vffosp', glMap2f: 'vffosffosp',
});
const POOLS = Object.freeze({
    t: [GL.TEXTURE_2D, GL.TEXTURE_2D, GL.TEXTURE_2D, GL.TEXTURE_1D, GL.TEXTURE_3D, 0x8515, 0x84f5,
        0x8c1a, GL.TEXTURE_CUBE_MAP],
    n: [GL.RGBA, GL.RGBA, GL.RGB, GL.RGBA8, GL.LUMINANCE, GL.ALPHA, GL.LUMINANCE_ALPHA, TEX.R8,
        TEX.RG8, TEX.R16F, TEX.RGBA16F, TEX.R32F, TEX.RGBA32F, TEX.R8UI, TEX.RGBA8UI, 0x8c43,
        0x83f1, 0x83f3, GL.DEPTH_COMPONENT, 0x81a6, 0x88f0, 3, 4],
    f: [GL.RGBA, GL.RGBA, GL.RGB, 0x80e1, GL.LUMINANCE, GL.ALPHA, GL.RED, TEX.RG, TEX.RGBA_INTEGER,
        GL.DEPTH_COMPONENT, 0x84f9],
    y: [GL.UNSIGNED_BYTE, GL.UNSIGNED_BYTE, GL.FLOAT, GL.UNSIGNED_SHORT, GL.BYTE,
        GL.UNSIGNED_SHORT_5_6_5, GL.UNSIGNED_INT_8_8_8_8_REV, GL.UNSIGNED_INT, 0x84fa],
    l: [0, 0, 0, 0, 1, 2, 3, 0xffffffff], s: [0, 1, 2, 3, 4, 4, 8, 8, 9, 0xffffffff],
    o: [0, 0, 0, 1, 2, 4, 0xffffffff], b: [0], x: [1, 1, 2, 3, 0, 9],
    z: [0, 16, 64, 256, 1024], m: [0xc70, 0xc71, 0xc72, 0xc73, 0xc74, 0xc75, 0xc76, 0xc79],
    v: [0xd90, 0xd92, 0xd97, 0xdb0, 0xdb2, 0xdb7],
});
/** @param {ArrayBufferView} values */
const wordsOf = values=>new Uint32Array(values.buffer);
const FLOATS = wordsOf(Float32Array.of(0, 1, -1, 0.5, 0.25, 2, 10, -0.25, 100, 1e10, 0.1));
const DOUBLES = wordsOf(Float64Array.of(0, 1, -1, 0.5, 0.25, 2, 10, -0.25, 100));
/** What the last words of a range are for: how many, not what. */
const COUNTED = /^gl(Gen|Delete|Create|AreTex|Prior|Draw|MultiDraw|BufferData|NamedBuffer)/;
const KEYED = /Get|Parameter|Light|Material|Fog|TexEnv|TexGen|ClipPlane/;
const LISTED = /Uniform|v(ARB|EXT|NV)?$|Call|Programs|Textures|Buffers|Arrays|Elements|String/;
/** As many kept of what each took, and how often a program lets the other side catch up. */
const [KEPT, CATCH_UP] = [24, 16];
const STAGES = Object.freeze({
    [GL.VERTEX_SHADER]: 'attribute vec4 a; uniform mat4 m; uniform vec4 v[3]; varying vec4 c;'
        + 'void main(){ c = v[1]*a.x; gl_Position = m*a; }',
    [GL.FRAGMENT_SHADER]: 'uniform sampler2D s; uniform float f; uniform ivec2 k; varying vec4 c;'
        + 'void main(){ gl_FragColor = c*f + texture2D(s, c.xy) + vec4(k.x); }',
});

/** @param {number} seed @returns {(n: number) => number} */
const randomOf = seed=>n=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
};

/** What every program starts from: a program of two stages in use, buffers, a texture, lists.
 * @param {import('./two-sides.fixture.js').Side} on */
async function begun(on){
    await on.gl('wglSetPixelFormat', HDC, 9, 0);
    await on.gl('wglMakeCurrent', HDC, await on.gl('wglCreateContext', HDC));
    const program = await on.gl('glCreateProgram');
    for (const [stage, text] of Object.entries(STAGES))
    {
        const shader = await on.gl('glCreateShader', Number(stage));
        on.write(TEXT, utf8.encode(`${text}\0`));
        on.write(TEXT - 16, new Uint8Array(Uint32Array.of(TEXT).buffer));
        await on.gl('glShaderSource', shader, 1, TEXT - 16, 0);
        await on.gl('glCompileShader', shader);
        await on.gl('glAttachShader', program, shader);
    }
    await on.gl('glLinkProgram', program);
    await on.gl('glUseProgram', program);
    await on.gl('glGenTextures', 3, TEXT - 16);
    await on.gl('glGenBuffersARB', 3, TEXT - 16);
    for (const [target, name] of [[GL.ARRAY_BUFFER, 1], [GL.ELEMENT_ARRAY_BUFFER, 2]])
    {
        await on.gl('glBindBufferARB', target, name);
        await on.gl('glBufferDataARB', target, 256, 0, GL.DYNAMIC_DRAW);
    }
    await on.gl('glBindBufferARB', GL.ELEMENT_ARRAY_BUFFER, 0);
    await on.gl('glBindTexture', GL.TEXTURE_2D, 1);
    await on.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    // The core keeps no rectangle texture of the name 0, which no program draws with.
    await on.gl('glBindTexture', GL.TEXTURE_RECTANGLE ?? 0x84f5, 3);
    await on.gl('glGenLists', 3);
}

/** A call's words, by what JavaScript took of it before.
 * @param {string} name @param {(n: number) => number} random @param {number[][]} taken */
function wordsFor(name, random, taken){
    const letters = GL_SIGNATURES[name].split(':')[1];
    const shape = SHAPES[/** @type {keyof typeof SHAPES} */ (name)];
    /** @param {ArrayLike<number>} pool */
    const one = pool=>pool[random(pool.length)];
    const base = /** @type {number[] | null} */ (taken.length > 0 && random(3) > 0
        ? taken[random(taken.length)] : null);
    /** @type {number[]} */
    const words = [];
    for (let k = 0; k < letters.length; k++)
    {
        const letter = letters[k];
        const wide = letter === 'd' || letter === 'l';
        if (base && random(4) > 0)
        {
            words.push(...base.slice(words.length, words.length + (wide ? 2 : 1)));
            continue;
        }
        const pool = POOLS[/** @type {keyof typeof POOLS} */ (shape?.[k])];
        if (pool && letter !== 'f' && letter !== 'p')
        {
            // Blocks nobody gave are anything.
            const word = one(pool);
            words.push(word >> 4 === 0x83f && /Storage/.test(name) ? GL.RGBA8 : word);
        }
        else if (letter === 'f')
        {
            words.push(one(FLOATS));
        }
        else if (letter === 'd')
        {
            const at = random(DOUBLES.length / 2) * 2;
            words.push(DOUBLES[at], DOUBLES[at + 1]);
        }
        else if (letter === 'l')
        {
            words.push(random(8), 0);
        }
        else if (letter === 'p')
        {
            // Of these a null is no image, or no memory to read.
            words.push(random(12) > 0 || /^gl(Compressed|PixelMap|PolygonSt)/.test(name)
                ? AREA + random(16) * 0x400 + (random(5) > 0 ? 0 : random(8) * 4) : 0);
        }
        else if (letter === 'z')
        {
            words.push(one([0, 4, 16, 64, random(256)]));
        }
        else
        {
            // A great count is a great read, and no other program than one that is wrong.
            const few = COUNTED.test(name) || (!KEYED.test(name) && LISTED.test(name)
                && /^i*[pz]/.test(letters.slice(k)));
            const kind = random(20);
            words.push(kind < (few ? 0 : 11) ? one(ENUMS) : kind < 19
                ? random(random(2) > 0 ? 4 : 12)
                : one(few ? [0xffffffff, 16, 20, 32] : [0xffffffff, 0x100, 255, 32]));
        }
    }
    return words;
}

/**
 * Programs by their seeds, one after another: what one learns the next has.
 *
 * @param {{ from?: number, programs: number, calls: number,
 *     allowed?: readonly (readonly [RegExp, string])[] }} how  `allowed`, by a call and how it was
 *     unlike, the reason it may be: the program ends there all the same
 */
export async function calledAlike({ from = 0, programs, calls, allowed = [] }){
    const table = await side(false);
    const names = Object.keys(table.opengl.table).filter(name=>name.startsWith('gl')
        && GL_SIGNATURES[name] && !APART.test(name)
        && (!/Image|Storage|Bitmap|Pixels|PixelMap|^glMap[12G]|EvalMesh|Accum/.test(name)
            || name in SHAPES));
    table.end();
    /** @type {Map<string, number[][]>} */
    const taken = new Map();
    /** @type {string[]} */
    const unlike = [];
    /** How many programs ended so, by the reason. @type {Map<string, number>} */
    const ended = new Map(allowed.map(([, reason])=>[reason, 0]));
    let [made, good] = [0, 0];
    for (let seed = from; seed < from + programs; seed++)
    {
        const random = randomOf(seed * 7919 + 1);
        const [js, rust] = [await side(false), await side(true)];
        const filled = Uint8Array.from({ length: AREA_BYTES }, (_, i)=>(i % 4 ? 0 : random(8)));
        for (const on of [js, rust])
        {
            await begun(on);
            on.write(AREA, filled);
        }
        /** @type {string[]} */
        const told = [];
        for (let k = 0; k < calls; k++)
        {
            const name = names[random(names.length)];
            const words = wordsFor(name, random, taken.get(name) ?? []);
            told.push(`${name}(${words.map(word=>`0x${(word >>> 0).toString(16)}`).join(', ')})`);
            if (k % CATCH_UP === 0)
            {
                await rust.settled();
            }
            /** @type {any[][]} */
            const gave = [];
            for (const on of [js, rust])
            {
                const answer = await on.gl(name, ...words).catch((/** @type {any} */ e)=>`${e}`);
                gave.push([answer ?? 0,
                    typeof answer === 'string' ? 0 : await on.gl('glGetError')]);
            }
            made++;
            const [[answer, error], [other, otherError]] = gave;
            if (error === 0 && typeof answer !== 'string')
            {
                good++;
                const kept = taken.get(name) ?? [];
                kept[kept.length < KEPT ? kept.length : random(KEPT)] = words;
                taken.set(name, kept);
            }
            const [mine, its] = [js, rust].map(on=>on.shared.ram.subarray(AREA, AREA + AREA_BYTES));
            // Of a call wrong in more than one way either error may be told (4.6 section 2.3.1).
            const what = (error === 0) !== (otherError === 0)
                ? `error 0x${error.toString(16)} | 0x${otherError.toString(16)}`
                : answer !== other ? `answer ${answer} | ${other}`
                    : Buffer.compare(mine, its) === 0 ? ''
                        : `memory at +0x${mine.findIndex((v, i)=>v !== its[i]).toString(16)}`;
            if (what !== '')
            {
                const reason = allowed.find(([of])=>of.test(`${told.at(-1)}: ${what}`))?.[1];
                reason ? ended.set(reason, (ended.get(reason) ?? 0) + 1)
                    : unlike.push(`seed ${seed}, call ${k}: ${told.at(-1)}: ${what}\n    after ${
                        told.slice(-5, -1).join('\n              ')}`);
                break;
            }
        }
        js.end();
        rust.end();
    }
    return { unlike, made, good, names: names.length, taken: taken.size, ended };
}
