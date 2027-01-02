/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs of GLSL and of ARB's assembly (`gl-language-programs.mjs`) drawn by the renderer in Rust
 * on a page's GPU and by an OpenGL nobody here wrote, the system's own (`lib/system-gl.mjs`): each
 * pixel, each word of a buffer and each texel of an image is the same. Two of our own renderers
 * with one mistake say nothing of it. Where the other and the specification part, the
 * specification is right, and it is said here (`KNOWN`).
 *
 *     npm run cdp:reference [-- language|embedded|functions|lookups|assembled ...]
 */

import { isMain } from '../lib/common.mjs';
import { systemGl } from '../lib/system-gl.mjs';
import { onGatePage } from './gate-page.mjs';
import * as programs from './gl-language-programs.mjs';
import { drawn, prepare } from './gl-program-draw.mjs';

/** @typedef {import('./gl-program-draw.mjs').Program} Program */
/** @typedef {import('./gl-program-draw.mjs').Drawn} Drawn */

/** The programs by what they are of. */
const SETS = { language: programs.language, embedded: programs.embedded,
    functions: programs.functions, lookups: programs.lookups, assembled: programs.assembled };
/** Programs a page is handed at once. */
const AT_ONCE = 50;
/** How far a number may be, of itself; one a tessellator places is as far as a pixel's sixteenth. */
const NEAR = 1e-3;
const PLACED = 1e-2;

/** What comes out otherwise and is no mistake of the renderer's, or one that is known: a name of
 * programs, and why. One that no program needs fails the gate. @type {[RegExp, string][]} */
const KNOWN = [
    [/^gl_PrimitiveID /, 'the software adapter has no primitive-index, which is said'],
    [/^uniform block ( |layout\((shared|packed|column_major)\) )\d/,
        'a shared block is laid out as each likes, and the numbers are given as std140'],
    [/^(storage block|atomics of a storage block|atomic counter) \d/,
        'every pixel writes the same word, in no order'],
    [/^compute: (images|formats of images) /,
        'an image of more than one 32-bit number is not read and written at once, which is said'],
    [/^between stages: array of blocks /, 'not done, and the program is refused with the reason'],
    [/^vertex: storage block /, 'not in a vertex shader, as GL_MAX_VERTEX_SHADER_STORAGE_BLOCKS has'],
    [/^compatibility: light state /,
        'the other has nought for gl_LightSource[0].spotCosCutoff, the cosine of 180 degrees'],
    [/^geometry: invocations /, 'the other reads another vertex\'s input by gl_InvocationID'],
    [/^geometry: gl_ClipDistance /, 'the other clips by a distance that is not enabled'],
    [/^unpackDouble2x32\(/, 'a double is carried as a float (docs/core/limits/graphics.md)'],
    [/^textureQueryLod\([iu]?samplerCube(Shadow)?,/,
        'the other works a cube\'s level out roughly: by the specification it is -1.059 there'],
    [/\(sampler1DShadow,/, 'no depth of one dimension is kept, which is said as it is given'],
    [/\((samplerCubeShadow|[iu]samplerCube(Array)?),/,
        'a smaller level of a cube of depths compared, or of whole numbers, is not, which is said'],
];

/** @param {number} one @param {number} other @param {number} near */
const same = (one, other, near)=>one === other || Object.is(one, other)
    // What is no number is null over the page's wire, and so is what has no end.
    || (one === null || !Number.isFinite(one)) && !Number.isFinite(other)
    || Math.abs(one - other) <= near * Math.max(1, Math.abs(other));

/** @param {Program} program @param {Drawn & { said: string[] }} ours @param {Drawn} theirs
 * @returns {string} nothing where they are alike */
function apart({ name }, ours, theirs){
    if (ours.refused || ours.said.length > 0)
    {
        return ours.refused ?? ours.said.join('; ');
    }
    if (ours.error !== theirs.error)
    {
        return `the error 0x${ours.error?.toString(16)} for 0x${theirs.error?.toString(16)}`;
    }
    const near = name.startsWith('tessellation') ? PLACED : NEAR;
    const at = theirs.numbers.findIndex((number, k)=>!same(ours.numbers[k], number, near));
    const four = (/** @type {number[]} */ of)=>of.slice(at & ~3, (at & ~3) + 4)
        .map(number=>Number(number).toPrecision(6)).join(' ');
    return at < 0 ? '' : `the numbers from ${at & ~3}: ${four(ours.numbers)} for ${
        four(theirs.numbers)}`;
}

/** All of them by the system's. A driver that ends under one is begun again.
 * @param {Program[]} all @returns {Promise<{ drawn: Drawn[], named: string } | null>} */
async function byTheSystem(all){
    let gl = await systemGl();
    if (!gl)
    {
        return null;
    }
    const { named } = gl;
    await prepare(gl);
    const found = [];
    for (const program of all)
    {
        try
        {
            found.push(await drawn(/** @type {any} */ (gl), program));
        }
        catch (e){
            found.push({ refused: `${e}`, numbers: [] });
            gl?.end();
            gl = await systemGl();
            gl && await prepare(gl);
        }
    }
    gl?.end();
    return { drawn: found, named };
}

function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    page.drawPrograms = async(/** @type {any[]} */ all)=>{
        const { values } = await import('/sandbox/gl-values-draw.mjs');
        return values(all);
    };
}

/** @param {Program[]} all @param {Drawn[]} theirs @returns {Promise<number>}  how many are apart */
async function compared(all, theirs){
    let [alike, wrong, left, known] = [0, 0, 0, 0];
    /** @type {Set<RegExp>} */
    const needed = new Set();
    await onGatePage([pageRunner], async call=>{
        for (let at = 0; at < all.length; at += AT_ONCE)
        {
            const some = all.slice(at, at + AT_ONCE);
            const ours = await call('drawPrograms', some);
            some.forEach((program, k)=>{
                if (theirs[at + k].refused)
                {
                    left++;
                    return;
                }
                const why = apart(program, ours[k], theirs[at + k]);
                const reason = why && KNOWN.find(([of])=>of.test(program.name));
                if (reason)
                {
                    known++;
                    needed.add(reason[0]);
                }
                else if (why)
                {
                    wrong++;
                    console.log(`${program.name}: ${why.replace(/\s+/g, ' ').slice(0, 300)}`);
                }
                else
                {
                    alike++;
                }
            });
        }
    });
    for (const [of] of KNOWN.filter(one=>!needed.has(one[0])
        && all.some(({ name })=>one[0].test(name))))
    {
        wrong++;
        console.log(`${of} is known to differ and does not: take it out of KNOWN`);
    }
    console.log(`against another OpenGL: ${alike} of ${all.length} alike, ${wrong} not, ${known}`
        + ` known to differ, ${left} the other does not take`);
    return wrong + Number(alike === 0);
}

async function main(){
    const asked = process.argv.slice(2).filter(one=>one in SETS);
    const all = Object.entries(SETS).filter(([name])=>asked.length === 0 || asked.includes(name))
        .flatMap(([, of])=>of());
    const theirs = await byTheSystem(all);
    if (!theirs)
    {
        // Nothing drawn is nothing measured, and no gate passed.
        console.log('not measured: no OpenGL of the system\'s (Mesa\'s libEGL and its software'
            + ' driver, and python3)');
        process.exitCode = 2;
        return;
    }
    console.log(`the other: ${theirs.named}`);
    process.exitCode = await compared(all, theirs.drawn) === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
