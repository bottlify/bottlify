#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a draw shows the textures bound at it, in pixels: what a draw keeps of the one before
 * (its textures found once, its bindings one kept set) is never an old picture. Seeded frames of
 * many draws, each into a cell of its own out of up to three one-texel textures, with one thing
 * changed between two draws or nothing: one stage's texture, a texture's texel, another texture in
 * its place, the shader. Played by the engine's own devices on the page's GPU
 * (`kept-textures-draw.mjs`) through Direct3D 8 and 9 and OpenGL with ARB programs and with GLSL,
 * every cell held against the colour worked out here.
 *
 *     node tools/gates/kept-textures-gate.mjs [--count 6] [--seed 1] [--headed]
 *
 * Exits 1 on any difference and on anything the engine said it lost.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { generator } from './shader-cases.mjs';
import { isMain } from '../lib/common.mjs';

const CELLS = 16;
/** A cell's side in pixels: its middle is no edge's, however an API places a pixel's centre. */
const CELL = 4;
const SIZE = CELLS * CELL;
const SLOTS = 6;
const FRAMES = 3;

/**
 * A program's steps, frame by frame, and the colour each draw leaves in its cell.
 *
 * @param {number} seed
 * @returns {{ frames: any[][][], wanted: number[][][] }}
 */
export function buildCase(seed){
    const random = generator(seed);
    const below = (/** @type {number} */ n)=>Math.floor(random() * n);
    const rgb = ()=>[below(256), below(256), below(256)];
    const colours = Array.from({ length: SLOTS }, rgb);
    const stages = [0, 1, 2];
    let shader = 0;
    /** @type {any[][]} */
    let steps = [...colours.map((colour, slot)=>['make', slot, colour]),
        ...stages.map((slot, stage)=>['bind', stage, slot]), ['shader', shader]];
    const change = ()=>{
        const kind = random();
        const slot = below(SLOTS);
        if (kind < 0.25)
        {
            return;
        }
        if (kind < 0.75)
        {
            const stage = below(3);
            stages[stage] = slot;
            steps.push(['bind', stage, slot]);
        }
        else if (kind < 0.85)
        {
            colours[slot] = rgb();
            steps.push(['texel', slot, colours[slot]]);
        }
        else if (kind < 0.9)
        {
            // What was bound is let go of, and the new one bound where it was: Direct3D would
            // go on sampling the old one, OpenGL none.
            colours[slot] = rgb();
            steps.push(['make', slot, colours[slot]]);
            stages.forEach((held, stage)=>held === slot && steps.push(['bind', stage, slot]));
        }
        else
        {
            shader = 1 - shader;
            steps.push(['shader', shader]);
        }
    };
    /** @type {any[][][]} */
    const frames = [];
    /** @type {number[][][]} */
    const wanted = [];
    for (let frame = 0; frame < FRAMES; frame++)
    {
        const cells = [];
        for (let cell = 0; cell < CELLS * CELLS; cell++)
        {
            change();
            steps.push(['draw', cell]);
            cells.push(shader === 1 ? [...colours[stages[0]]]
                : stages.map((slot, channel)=>colours[slot][channel]));
        }
        frames.push(steps);
        wanted.push(cells);
        steps = [];
    }
    return { frames, wanted };
}

/**
 * The first cell that is not as it should be, of a frame's pixels.
 *
 * @param {number[][]} wanted @param {number[]} pixels  rows from the top, RGBA
 */
export function wrongCell(wanted, pixels){
    for (let cell = 0; cell < wanted.length; cell++)
    {
        const x = cell % CELLS * CELL + CELL / 2;
        const y = Math.floor(cell / CELLS) * CELL + CELL / 2;
        const at = (y * SIZE + x) * 4;
        const got = pixels.slice(at, at + 3);
        if (got.length !== 3 || got.some((value, k)=>Math.abs(value - wanted[cell][k]) > 1))
        {
            return { cell, got, wanted: wanted[cell] };
        }
    }
    return null;
}

/** What runs in the page: every case through every road, each on a device of its own. */
function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {any[]} plans */
    page.keptTexturesRun = async plans=>{
        const { ROADS, play } = await import('/sandbox/kept-textures-draw.mjs');
        /** @type {any[]} */
        const runs = [];
        for (const road of Object.keys(ROADS))
        {
            const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
            if (!adapter)
            {
                return { error: 'no adapter' };
            }
            const device = await adapter.requestDevice();
            const results = [];
            for (const plan of plans)
            {
                device.pushErrorScope('validation');
                const played = await play(road, device, plan);
                const refused = await device.popErrorScope();
                results.push({ ...played, refused: refused?.message ?? null });
            }
            runs.push({ road, results });
        }
        return { runs };
    };
}

async function main(){
    const flag = (/** @type {string} */ name, /** @type {number} */ fallback)=>{
        const at = process.argv.indexOf(name);
        return at < 0 ? fallback : Number(process.argv[at + 1]);
    };
    const [count, seed] = [flag('--count', 6), flag('--seed', 1)];
    const cases = Array.from({ length: count }, (_, k)=>buildCase(seed * 1000003 + k));
    let failed = 0;
    await onGatePage([pageRunner], async call=>{
        const { runs } = sound(await call('keptTexturesRun',
            cases.map(({ frames })=>({ size: SIZE, cells: CELLS, frames }))));
        for (const { road, results } of runs)
        {
            let wrong = 0;
            cases.forEach(({ wanted }, k)=>{
                const { pixels, said, refused } = results[k];
                const bad = wanted.map((cells, frame)=>({ frame,
                    ...wrongCell(cells, pixels[frame]) })).find(one=>'cell' in one);
                if (bad || refused || said.length > 0)
                {
                    wrong++;
                    console.log(`${road}, case ${k}: ${JSON.stringify({ bad, refused,
                        said: said.slice(0, 3) })}`);
                }
            });
            console.log(`${road}: ${count - wrong} of ${count} programs show every draw's own`
                + ` textures, ${FRAMES * CELLS * CELLS} draws each`);
            failed += wrong;
        }
    });
    process.exitCode = failed === 0 && count > 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
