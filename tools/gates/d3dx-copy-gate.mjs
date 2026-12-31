#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether D3DXLoadSurfaceFromSurface between render targets leaves the texels it would by the
 * program's memory, where the device makes the copy: seeded targets drawn into by clears, which
 * only the GPU then holds, and loads between them - one format or two, whole or a rectangle, two
 * surfaces, two levels or faces of one texture, one surface onto itself and over its own source -
 * played twice on the engine's own Direct3D 9 device on the page's GPU, the second time with the
 * device refusing the copy. After every load the destination's bytes are the same.
 *
 *     node tools/gates/d3dx-copy-gate.mjs [--count 40] [--seed 1] [--headed]
 *
 * Exits 1 on any difference, on a load refused, and where a kind of load was never made or was
 * made by the way it should not be.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { generator } from './shader-cases.mjs';
import { isMain } from '../lib/common.mjs';

const FORMATS = ['X8R8G8B8', 'A8R8G8B8', 'R5G6B5', 'A16B16G16R16F'];
const SIDE = 32;
const LOADS = 6;
/** What a load is of, and whether the device copies it. @type {Record<string, boolean>} */
export const KINDS = { 'one format': true, 'two formats': false, 'another size': false,
    'levels of one texture': true, 'faces of one cube': true, 'onto itself': true,
    'over its own source': true };

/**
 * @param {number} seed
 * @returns {{ plan: import('./d3dx-copy-draw.mjs').Plan, kinds: string[] }}
 */
export function buildCase(seed){
    const random = generator(seed);
    const below = (/** @type {number} */ n)=>Math.floor(random() * n);
    const format = FORMATS[below(FORMATS.length)];
    // A8 and X8, whose bytes differ in what the alpha says, as often as any two.
    const other = below(2) === 0 ? { X8R8G8B8: 'A8R8G8B8', A8R8G8B8: 'X8R8G8B8' }[format]
        ?? 'A8R8G8B8' : FORMATS[(FORMATS.indexOf(format) + 1 + below(3)) % 4];
    const plain = { width: SIDE, height: SIDE };
    /** @type {import('./d3dx-copy-draw.mjs').Shape[]} */
    const shapes = [{ format, ...plain }, { format, ...plain }, { format: other, ...plain },
        { format, ...plain, levels: 3 }, { format, ...plain, cube: true }];
    /** @param {number} side @param {number} width @param {number} height */
    const rectOf = (side, width, height)=>{
        const [left, top] = [below(side - width + 1), below(side - height + 1)];
        return { left, top, right: left + width, bottom: top + height };
    };
    const ends = shapes.flatMap(({ levels = 1, cube = false }, shape)=>
        Array.from({ length: levels }, (_, level)=>Array.from({ length: cube ? 6 : 1 },
            (_none, face)=>({ shape, level, face, side: SIDE >> level }))).flat());
    const clears = ends.flatMap(({ side, ...end })=>[
        { ...end, rect: { left: 0, top: 0, right: side, bottom: side } },
        ...Array.from({ length: 5 }, ()=>({ ...end,
            rect: rectOf(side, 1 + below(side), 1 + below(side)) }))]
        .map(clear=>({ ...clear, colour: below(2 ** 32) })));
    const names = Object.keys(KINDS);
    // Floats are not a format the loader converts: a load of them is a copy or is refused.
    const converts = format !== 'A16B16G16R16F' && other !== 'A16B16G16R16F';
    const kinds = Array.from({ length: LOADS }, (_, k)=>names[(seed * LOADS + k) % names.length])
        .map(kind=>(converts || (kind !== 'two formats' && kind !== 'another size') ? kind
            : 'one format'));
    const copies = kinds.map(kind=>{
        const at = (/** @type {number} */ shape, level = 0, face = 0)=>({ shape, level, face });
        const levels = [below(3), 1 + below(2)];
        const [from, to] = kind === 'two formats' ? [at(0), at(2)]
            : kind === 'levels of one texture'
                ? [at(3, levels[0]), at(3, (levels[0] + levels[1]) % 3)]
                : kind === 'faces of one cube'
                    ? [at(4, 0, levels[0]), at(4, 0, (levels[0] + levels[1]) % 3)]
                    : kind === 'onto itself' || kind === 'over its own source' ? [at(1), at(1)]
                        : [at(below(2)), at(3)];
        const sides = [SIDE >> from.level, SIDE >> to.level];
        const least = Math.min(...sides);
        const [width, height] = [1 + below(least), 1 + below(least)];
        if (kind === 'over its own source')
        {
            // One texel aside at least, and over most of itself.
            const [w, h] = [8 + below(16), 8 + below(16)];
            const [left, top] = [below(SIDE - w - 4), below(SIDE - h - 4)];
            const [x, y] = [left + 1 + below(4), top + below(4)];
            const rects = [{ left, top, right: left + w, bottom: top + h },
                { left: x, top: y, right: x + w, bottom: y + h }];
            below(2) === 0 && rects.reverse();
            return { from: { ...from, rect: rects[0] }, to: { ...to, rect: rects[1] } };
        }
        const whole = sides[0] === sides[1] && below(3) === 0;
        return { from: { ...from, rect: whole ? null : rectOf(sides[0], width, height) },
            to: { ...to, rect: whole ? null : kind === 'another size'
                ? rectOf(sides[1], width === least ? 1 : width + 1, height)
                : rectOf(sides[1], width, height) } };
    });
    // A whole surface onto one of another size would be of the kind it is not.
    kinds.forEach((kind, k)=>{
        if (kind === 'another size' && copies[k].from.rect === null)
        {
            copies[k].from.rect = { left: 0, top: 0, right: SIDE / 2, bottom: SIDE };
        }
    });
    return { plan: { shapes, clears, copies }, kinds };
}

/**
 * What of a case's two plays is not as it should be, a line each.
 *
 * @param {string[]} kinds @param {string[]} formats  the destinations'
 * @param {any} straight  the device copying @param {any} through
 */
export function differences(kinds, formats, straight, through){
    /** @type {string[]} */
    const wrong = [];
    kinds.forEach((kind, k)=>{
        const [one, other] = [straight.loads[k], through.loads[k]];
        // X8's fourth byte is no part of a texel: Direct3D leaves it undefined.
        const unsaid = formats[k] === 'X8R8G8B8';
        const first = one.bytes.findIndex((/** @type {number} */ value, /** @type {number} */ at)=>
            value !== other.bytes[at] && !(unsaid && at % 4 === 3));
        first >= 0 && wrong.push(`${kind}: byte ${first} is ${one.bytes[first]}, by the program's`
            + ` memory ${other.bytes[first]}`);
        one.bytes.length !== other.bytes.length && wrong.push(`${kind}: the bytes are not as many`);
        new Set(other.bytes).size < 2 && wrong.push(`${kind}: every byte is one, nothing drawn`);
        [one, other].forEach(({ answer })=>answer !== 0
            && wrong.push(`${kind}: answered 0x${answer.toString(16)}`));
        const copied = !one.calls.includes('GetRenderTargetData');
        copied !== KINDS[kind] && wrong.push(`${kind}: ${copied ? 'copied by the device'
            : `by the program's memory: ${one.calls.join(' ')}`}`);
        other.calls.includes('GetRenderTargetData')
            || wrong.push(`${kind}: the way through memory was not taken`);
    });
    return wrong;
}

/** What runs in the page: every case both ways, each play on a device of its own. */
function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {any[]} plans */
    page.d3dxCopyRun = async plans=>{
        const { play } = await import('/sandbox/d3dx-copy-draw.mjs');
        const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
        if (!adapter)
        {
            return { error: 'no adapter' };
        }
        const gpu = await adapter.requestDevice();
        /** @type {any[]} */
        const results = [];
        for (const plan of plans)
        {
            gpu.pushErrorScope('validation');
            const plays = [await play(gpu, plan, true), await play(gpu, plan, false)];
            results.push({ plays, refused: (await gpu.popErrorScope())?.message ?? null });
        }
        return { results };
    };
}

async function main(){
    const flag = (/** @type {string} */ name, /** @type {number} */ fallback)=>{
        const at = process.argv.indexOf(name);
        return at < 0 ? fallback : Number(process.argv[at + 1]);
    };
    const [count, seed] = [flag('--count', 40), flag('--seed', 1)];
    const cases = Array.from({ length: count }, (_, k)=>buildCase(seed * 100003 + k));
    let failed = 0;
    /** @type {Record<string, number>} */
    const made = Object.fromEntries(Object.keys(KINDS).map(kind=>[kind, 0]));
    await onGatePage([pageRunner], async call=>{
        const { results } = sound(await call('d3dxCopyRun', cases.map(({ plan })=>plan)));
        cases.forEach(({ kinds, plan }, k)=>{
            const { plays: [straight, through], refused } = results[k];
            const wrong = differences(kinds,
                plan.copies.map(({ to })=>plan.shapes[to.shape].format), straight, through);
            refused && wrong.push(`the GPU refused: ${refused}`);
            straight.said.length + through.said.length > 0
                && wrong.push(`said: ${[...straight.said, ...through.said].slice(0, 3)
                    .join(' | ')}`);
            kinds.forEach(kind=>made[kind]++);
            if (wrong.length > 0)
            {
                failed++;
                console.log(`case ${k}, ${plan.shapes[0].format} and ${plan.shapes[2].format}:`
                    + `\n  ${wrong.join('\n  ')}`);
            }
        });
    });
    const missing = Object.keys(made).filter(kind=>made[kind] === 0);
    missing.length > 0 && console.log(`never made: ${missing.join(', ')}`);
    console.log(`${count - failed} of ${count} programs leave the same texels both ways; loads: ${
        Object.entries(made).map(([kind, times])=>`${kind} ${times}`).join(', ')}`);
    process.exitCode = failed === 0 && count > 0 && missing.length === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
