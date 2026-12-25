/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program reads out of a texture, by its format's own components: a format without alpha
 * reads 1 there whatever its bytes say (OpenGL 2.1, table 3.21), above all a DXT1 texture
 * declared RGB, whose fourth colour is black and opaque where the RGBA one's is transparent
 * (EXT_texture_compression_s3tc). Every texture goes up by each road the page's GPU has - as BC
 * blocks, as ASTC, decoded - and is read by the fixed stage, a combiner, an ARB program and a
 * GLSL shader, each pixel held against the answer computed here from the specification.
 *
 *     node tools/gates/gl-texel-gate.mjs [--count 12] [--seed 1] [--headed]
 *
 * Exits 1 on any difference, and where a road the GPU has did not take its blocks.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { generator } from './shader-cases.mjs';
import { isMain } from '../lib/common.mjs';

const SIDE = 8;
const STAGES = ['fixed', 'combined', 'program', 'shader'];
const RGB_DXT1 = 0x83f0;
const RGBA_DXT1 = 0x83f1;
const SRGB_DXT1 = 0x8c4c;
/** What a device's own decoding of a block, and ASTC's steps, may be off by. */
const TOLERANCE = 5;
const [UNSIGNED_BYTE, FLOAT] = [0x1401, 0x1406];
const [RED, ALPHA, RGB, RGBA, LUMINANCE, LUMINANCE_ALPHA] = [0x1903, 0x1906, 0x1907, 0x1908,
    0x1909, 0x190a];

/**
 * One block's sixteen texels, RGBA of 0 to 255, by EXT_texture_compression_s3tc.
 *
 * @param {readonly number[]} block @param {number} format
 */
export function texelsOf(block, format){
    const word = (/** @type {number} */ at)=>block[at] | block[at + 1] << 8;
    const [c0, c1] = [word(0), word(2)];
    const [a, b] = [c0, c1].map(c=>[(c >> 11) / 31, (c >> 5 & 63) / 63, (c & 31) / 31]);
    const mixed = (/** @type {number} */ p, /** @type {number} */ q)=>
        a.map((v, k)=>(v * p + b[k] * q) / (p + q));
    const palette = c0 > c1 ? [[...a, 1], [...b, 1], [...mixed(2, 1), 1], [...mixed(1, 2), 1]]
        : [[...a, 1], [...b, 1], [...mixed(1, 1), 1], [0, 0, 0, format === RGBA_DXT1 ? 0 : 1]];
    return Array.from({ length: 16 }, (_, k)=>
        palette[block[4 + (k >> 2)] >> (k % 4) * 2 & 3].map(v=>v * 255));
}

/** The components of an sRGB texel made linear. @param {number[]} texel */
const linear = texel=>texel.map((v, k)=>(k === 3 ? v : 255 * (v / 255 <= 0.04045
    ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)));

/**
 * A level's texels, row by row, out of its blocks.
 *
 * @param {readonly number[]} blocks @param {number} side @param {number} format
 */
function levelOf(blocks, side, format){
    const across = Math.ceil(side / 4);
    return Array.from({ length: side * side }, (_, k)=>{
        const [x, y] = [k % side, Math.floor(k / side)];
        const at = ((y >> 2) * across + (x >> 2)) * 8;
        const texel = texelsOf(blocks.slice(at, at + 8), format)[(y % 4) * 4 + x % 4];
        return format === SRGB_DXT1 ? linear(texel) : texel;
    });
}

/**
 * A random block: `four` colours, `three` of them, or three and the `fourth`, which is black.
 *
 * @param {() => number} random @param {'four' | 'three' | 'fourth'} kind @returns {number[]}
 */
function blockOf(random, kind){
    const [low, high] = [0, 1].map(()=>Math.floor(random() * 65536)).sort((p, q)=>p - q);
    const [c0, c1] = kind === 'four' ? [Math.min(high + 1, 65535), low] : [low, high];
    const indices = Array.from({ length: 16 }, (_, k)=>(kind === 'fourth' && k % 5 === 0 ? 3
        : Math.floor(random() * (kind === 'four' ? 4 : 3))));
    return [c0 & 255, c0 >> 8, c1 & 255, c1 >> 8, ...[0, 1, 2, 3].map(row=>
        indices.slice(row * 4, row * 4 + 4).reduce((sum, v, k)=>sum | v << k * 2, 0))];
}

/** @typedef {{ name: string, levels: number, steps: any[], expected: number[][][],
 *     blocks: boolean, packs: boolean, cube?: boolean }} Case
 *     `blocks`, it stays blocks as BC; `packs`, and as ASTC, which has no room for a block's
 *     fourth colour; `expected`, each level's texels, or each face's of a `cube` */

/**
 * The DXT1 cases of one seed: each format, the fourth colour coming by each way in.
 *
 * @param {number} seed @returns {Case[]}
 */
export function blockCases(seed){
    const random = generator(seed);
    /** @param {('four' | 'three' | 'fourth')[]} kinds */
    const level = kinds=>kinds.flatMap(kind=>blockOf(random, kind));
    const plain = ()=>level(['four', 'three', 'three', 'four']);
    /** @type {Case[]} */
    const cases = [];
    for (const [format, word] of /** @type {[number, string][]} */ ([[RGB_DXT1, 'RGB'],
        [RGBA_DXT1, 'RGBA'], [SRGB_DXT1, 'sRGB']]))
    {
        const whole = (/** @type {number[]} */ blocks, at = 0, into = 0)=>({ kind: 'blocks',
            level: at, format, bytes: blocks, into });
        const sub = (/** @type {number[]} */ bytes)=>({ kind: 'some blocks', level: 0, x: 4,
            y: 4, width: 4, height: 4, format, bytes });
        const base = plain();
        const black = level(['four', 'fourth', 'fourth', 'three']);
        const one = level(['fourth']);
        const patched = [...base.slice(0, 24), ...one];
        const chain = [plain(), level(['four']), level(['fourth']), level(['fourth'])];
        const add = (/** @type {string} */ name, /** @type {any[]} */ steps,
            /** @type {number[][]} */ levels, packs = false)=>
            cases.push({ name: `${word} DXT1, ${name}, seed ${seed}`, levels: levels.length, steps,
                blocks: true, packs: packs && format !== SRGB_DXT1,
                expected: levels.map((blocks, k)=>levelOf(blocks, SIDE >> k, format)) });
        add('no fourth colour', [whole(base)], [base], true);
        const packed = [plain(), level(['four']), level(['three']), level(['four'])];
        add('no fourth colour in any of its levels', packed.map((blocks, k)=>whole(blocks, k)),
            packed, true);
        const other = level(['four']);
        const mended = [...base.slice(0, 24), ...other];
        add('a block written into it before it is drawn', [whole(base), sub(other)], [mended],
            true);
        add('a block written into it after it is drawn', [whole(base), { kind: 'look' },
            sub(other)], [mended], true);
        // A small level is less than the block that is written.
        const last = level(['three']);
        add('a small level written after it is drawn', [...packed.map((blocks, k)=>
            whole(blocks, k)), { kind: 'look' }, { ...sub(last), level: 2, x: 0, y: 0, width: 2,
            height: 2 }], [packed[0], packed[1], last, packed[3]], true);
        // Every face of a cube its own blocks, the fourth colour in the last alone or in none.
        for (const ends of /** @type {const} */ (['three', 'fourth']))
        {
            const faces = Array.from({ length: 6 }, (_, k)=>(k < 5 ? plain()
                : level(['four', ends, 'three', 'four'])));
            cases.push({ name: `${word} DXT1, a cube, ${ends === 'three' ? 'no fourth colour'
                : 'the fourth colour in its last face'}, seed ${seed}`, levels: 1, cube: true,
            blocks: true, packs: ends === 'three' && format !== SRGB_DXT1,
            steps: faces.map((bytes, face)=>({ ...whole(bytes), face })),
            expected: faces.map(bytes=>levelOf(bytes, SIDE, format)) });
        }
        add('the fourth colour in it', [whole(black)], [black]);
        add('the fourth colour in its small levels alone',
            chain.map((blocks, k)=>whole(blocks, k)), chain);
        add('the fourth colour written into it before it is drawn', [whole(base), sub(one)],
            [patched]);
        add('the fourth colour written into it after it is drawn',
            [whole(base), { kind: 'look' }, sub(one)], [patched]);
        add('a block of three colours written into it after it is drawn',
            [whole(patched), { kind: 'look' }, sub(base.slice(24))], [base]);
        // A copy between the format with alpha and the one without is an error (18.3.2 of 4.5).
        for (const [from, into, name] of /** @type {[number[], number[], string][]} */ ([
            [black, base, 'the fourth colour copied into it'],
            [base, black, 'copied out of one with no fourth colour, itself with one'],
            [black, patched, 'the fourth colour copied over its own'],
            [mended, base, 'no fourth colour copied into it']]))
        {
            // Of 2 by 2 blocks: all of them, and the upper left one's place in the lower right.
            for (const part of [false, true])
            {
                const box = part ? { from: 0, into: 4, side: 4 } : { from: 0, into: 0, side: 8 };
                add(`${name}, ${part ? 'a block' : 'whole'}`, [whole(into), whole(from, 0, 1),
                    { kind: 'look', both: true }, { kind: 'copied', ...box }],
                [part ? [...into.slice(0, 24), ...from.slice(0, 8)] : from]);
            }
        }
    }
    return cases;
}

/** Each uncompressed format: what a texel of given bytes reads as (table 3.21). */
const TEXEL = [51, 102, 153, 77];
/** @type {[string, number, number, number, number[], number[]][]} */
const PLAIN = [
    ['RGB', RGB, RGB, UNSIGNED_BYTE, TEXEL.slice(0, 3), [51, 102, 153, 255]],
    ['RGB of RGBA', RGB, RGBA, UNSIGNED_BYTE, TEXEL, [51, 102, 153, 255]],
    ['RGB8 of RGBA', 0x8051, RGBA, UNSIGNED_BYTE, TEXEL, [51, 102, 153, 255]],
    ['LUMINANCE', LUMINANCE, LUMINANCE, UNSIGNED_BYTE, [51], [51, 51, 51, 255]],
    ['LUMINANCE8 of RGBA', 0x8040, RGBA, UNSIGNED_BYTE, TEXEL, [51, 51, 51, 255]],
    ['LUMINANCE_ALPHA', LUMINANCE_ALPHA, LUMINANCE_ALPHA, UNSIGNED_BYTE, [51, 77],
        [51, 51, 51, 77]],
    ['ALPHA', ALPHA, ALPHA, UNSIGNED_BYTE, [77], [0, 0, 0, 77]],
    ['INTENSITY of LUMINANCE', 0x8049, LUMINANCE, UNSIGNED_BYTE, [51], [51, 51, 51, 51]],
    ['RGBA', RGBA, RGBA, UNSIGNED_BYTE, TEXEL, TEXEL],
    ['R8', 0x8229, RED, UNSIGNED_BYTE, [51], [51, 0, 0, 255]],
    ['RG8 of RGBA', 0x822b, RGBA, UNSIGNED_BYTE, TEXEL, [51, 102, 0, 255]],
    ['SRGB8 of RGBA', 0x8c41, RGBA, UNSIGNED_BYTE, TEXEL, linear([51, 102, 153, 255])],
    ['RGB16F of RGBA', 0x881b, RGBA, UNSIGNED_BYTE, TEXEL, [51, 102, 153, 255]],
    ['RGB32F', 0x8815, RGB, FLOAT, [...new Uint8Array(Float32Array.of(0.2, 0.4, 0.6).buffer)],
        [51, 102, 153, 255]],
    ['R11F_G11F_B10F of RGBA', 0x8c3a, RGBA, UNSIGNED_BYTE, TEXEL, [51, 102, 153, 255]],
];

/** The base format of a texel's parts the fixed stages leave to the fragment: ALPHA's colour. */
const CLEAR = [0.2, 0.4, 0.6, 0.3];

/** @returns {Case[]} */
export function plainCases(){
    const flat = (/** @type {number[]} */ texel)=>
        [Array.from({ length: SIDE * SIDE }, ()=>texel)];
    /** @type {Case[]} */
    const cases = PLAIN.map(([name, format, given, type, bytes, reads])=>({ name, levels: 1,
        blocks: false, packs: false, expected: flat(reads), steps: [{ kind: 'texels', format,
            given, type, bytes: Array.from({ length: SIDE * SIDE }, ()=>bytes).flat() }] }));
    for (const [name, format, reads] of /** @type {[string, number, number[]][]} */ ([
        ['RGB', RGB, [51, 102, 153, 255]], ['RGB8', 0x8051, [51, 102, 153, 255]],
        ['RGB16F', 0x881b, [51, 102, 153, 255]], ['R11F_G11F_B10F', 0x8c3a, [51, 102, 153, 255]],
        ['RGBA', RGBA, [51, 102, 153, 76.5]]]))
    {
        cases.push({ name: `${name}, drawn into`, levels: 1, blocks: false, packs: false,
            expected: flat(reads), steps: [{ kind: 'target', format,
                given: format === RGBA ? RGBA : RGB, type: UNSIGNED_BYTE, clear: CLEAR }] });
    }
    return cases;
}

/**
 * What one stage shows of a texel. GL_REPLACE of ALPHA leaves the fragment's own colour, white
 * here (table 3.22); a combiner and a program read the texel's (table 3.21).
 *
 * @param {Case} c @param {string} stage @param {number[]} texel
 */
const shownBy = (c, stage, texel)=>(stage === 'fixed' && c.name === 'ALPHA'
    ? [255, 255, 255, texel[3]] : texel);

/**
 * The first pixel of a case that is not as the specification has it, or null.
 *
 * @param {Case} c @param {Record<string, number[][]>} seen
 */
export function wrongIn(c, seen){
    for (const stage of STAGES)
    {
        for (let level = 0; level < c.expected.length; level++)
        {
            const got = seen[stage][level];
            const at = c.expected[level].findIndex((texel, k)=>shownBy(c, stage, texel)
                .some((v, n)=>!(Math.abs(v - got[k * 4 + n]) <= TOLERANCE)));
            if (at >= 0)
            {
                return { stage, level, texel: at, got: got.slice(at * 4, at * 4 + 4),
                    wanted: shownBy(c, stage, c.expected[level][at]).map(Math.round) };
            }
        }
    }
    return null;
}

/** What runs in the page: every case by one road. */
function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {any[]} cases @param {string[]} stages @param {string} road */
    page.texelsRun = async(cases, stages, road)=>{
        const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
        if (!adapter)
        {
            return { error: 'no adapter' };
        }
        const feature = { BC: 'texture-compression-bc', ASTC: 'texture-compression-astc' }[road];
        if (feature && !adapter.features.has(feature))
        {
            return { absent: true };
        }
        const device = await adapter.requestDevice({ requiredFeatures: [
            ...feature ? [feature] : [],
            ...['rg11b10ufloat-renderable'].filter(name=>adapter.features.has(name))] });
        const { openTexels } = await import('/sandbox/gl-texel-draw.mjs');
        const results = [];
        for (const c of cases)
        {
            // A context a case: what one left cannot help or harm the next.
            const { run, uploaded, close } = openTexels(device, { compressedTextures: road === 'BC',
                astcTextures: road === 'ASTC' });
            device.pushErrorScope('validation');
            const answer = await run(c, stages);
            const refused = await device.popErrorScope();
            const { decoded, transcoded } = uploaded();
            close();
            results.push({ ...answer, refused: refused?.message ?? null,
                decoded: decoded.levels, transcoded: transcoded.levels });
        }
        return { results };
    };
}

async function main(){
    const flag = (/** @type {string} */ name, /** @type {number} */ fallback)=>{
        const at = process.argv.indexOf(name);
        return at < 0 ? fallback : Number(process.argv[at + 1]);
    };
    const seed = flag('--seed', 1);
    const cases = [...plainCases(), ...Array.from({ length: flag('--count', 12) }, (_, k)=>
        blockCases(seed * 1000003 + k)).flat()];
    let failed = 0;
    await onGatePage([pageRunner], async call=>{
        for (const road of ['BC', 'ASTC', 'decoded'])
        {
            const { results, absent } = sound(await call('texelsRun', cases, STAGES, road));
            if (absent)
            {
                console.log(`${road}: not measured, the page's GPU has no such blocks`);
                continue;
            }
            let wrong = 0;
            /** @type {Set<string>} */
            const told = new Set();
            cases.forEach((c, k)=>{
                const { seen, error, said, refused, decoded, transcoded } = results[k];
                const differs = wrongIn(c, seen);
                // A road that quietly went by another would prove nothing.
                const left = road === 'BC' && c.blocks && decoded > 0 ? 'its blocks were decoded'
                    : road === 'ASTC' && c.packs && transcoded === 0 ? 'its blocks were not packed'
                        : null;
                if (differs || error !== 0 || refused || said.length > 0 || left)
                {
                    wrong++;
                    const kind = c.name.replace(/, seed .*/, '');
                    if (!told.has(kind))
                    {
                        told.add(kind);
                        console.log(`${road}: ${c.name}: ${JSON.stringify({ ...differs, error,
                            refused, said, left })}`);
                    }
                }
            });
            const right = cases.length - wrong;
            console.log(`${road}: ${right} of ${cases.length} textures read as the`
                + ` specification has them, by ${STAGES.length} stages each`);
            failed += wrong;
        }
    });
    process.exitCode = failed === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
