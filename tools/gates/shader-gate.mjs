/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shader gate: seeded random Direct3D 9 shaders down both paths -- the
 * reference machine written from the documentation, and the device a program has,
 * the core in Rust on a real GPU -- with every output component the program wrote
 * compared.
 *
 *   node tools/gates/shader-gate.mjs [--count 40] [--seed 1] [--length 10]
 *       [--profiles vs_1_1,ps_2_0,...] [--headed] [--chrome-flag FLAG]...
 *
 * Each shader is drawn over a small target of floats, with each vertex input or
 * varying the same at the three corners and each texture of known bytes, so
 * interpolation and filtering give back exactly what the machine was told. A pixel
 * shader's colour is what is read; of a vertex shader each output is, by a draw
 * with a pixel shader that hands it on. Its position is a constant of the case,
 * since a draw has to cover the pixel, and the value a program computes for it goes
 * to a texture coordinate.
 *
 * The machine is exact and the GPU is not: WGSL allows a few ulp on rsq and
 * the transcendentals and more on a chain of them, so a component passes
 * within a relative tolerance. Where the reference itself is not a number,
 * or beyond any float the GPU could answer with, Direct3D leaves the answer
 * to the hardware and the component is counted apart, not compared.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onGatePage, sound } from './gate-page.mjs';
// reference: the page's rooms are of a fixture that holds the old renderer; the core draws.
import { bundlePage } from '../lib/bundle-page.mjs';
import { DRAWN_PIXEL, PROFILES, buildCase } from './shader-cases.mjs';
import { assemble } from '../../modules/core/src/layers/win32/d3dx9/d3d9-machine.fixture.js';
import { D3DFMT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { isMain } from '../lib/common.mjs';

const TOOL_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPORTS_DIR = join(TOOL_ROOT, 'reports');

/** A component passes within this share of its size, or of one below one. */
export const TOLERANCE = 2e-3;
/** Beyond this the reference is an infinity in all but name. */
const HUGE = 1e30;

/** The vertex shaders that hand constants to a pixel shader, by its model, and what each is. */
const FEEDS = {
    old: { inputs: ['v0', 'v1', 't0', 't1', 't2', 't3'], text: ['vs_2_0', 'dcl_position v0',
        'mov oPos, v0', 'mov oD0, c0', 'mov oD1, c1', 'mov oT0, c2', 'mov oT1, c3', 'mov oT2, c4',
        'mov oT3, c5'] },
    third: { inputs: ['v0', 'v1', 'v2'], text: ['vs_3_0', 'dcl_position v0', 'dcl_position o0',
        'dcl_texcoord0 o1', 'dcl_texcoord1 o2', 'dcl_color0 o3', 'mov o0, v0', 'mov o1, c0',
        'mov o2, c1', 'mov o3, c2'] },
};

/** @param {string[]} lines */
const tokensOf = lines=>Array.from(assemble(lines.join('\n')));

/** A pixel shader that hands on an output of a vertex shader.
 * @param {string} name @param {{ usage: string, index: number } | undefined} semantic */
function probeOf(name, semantic){
    if (semantic)
    {
        return ['ps_3_0', `dcl_${semantic.usage}${semantic.index} v0`, 'mov oC0, v0'];
    }
    const register = name.replace('oT', 't').replace('oD', 'v');
    return ['ps_2_0', `dcl ${register}`, `mov oC0, ${register}`];
}

/** The outputs of a case that are read: a vertex shader's but where it is drawn.
 * @param {import('./shader-cases.mjs').GateCase} c */
const readOf = c=>(c.vertex ? Object.keys(c.written).filter(name=>name !== 'oPos'
    && c.semantics[name]?.usage !== 'position') : ['oC0']);

/**
 * What the page draws for one case: what the vertices and both stages' constants hold, and the
 * pairs of shaders, one read of the target each.
 *
 * @param {import('./shader-cases.mjs').GateCase} c
 */
export function pagePlan(c){
    // As many float constants as the model has, past which a call is refused.
    const floats = c.constants.slice(0, 4 * (c.profile.startsWith('ps_1') ? 8
        : c.profile.startsWith('ps_2') ? 32 : 64));
    const third = c.profile.includes('s_3_0');
    const own = { floats, ...c.profile.startsWith('ps_1') || c.profile.startsWith('vs_1') ? {}
        : { ints: c.ints, bools: c.bools } };
    const common = { texels: c.texels, bump: c.profile.startsWith('ps_1') ? c.bump : [],
        planes: c.planes, pixel: DRAWN_PIXEL, own: c.tokens };
    if (c.vertex)
    {
        return { ...common, samplersFrom: 257, constants: { Vertex: own },
            // The corner last, as DRAWN_AT is in the machine's inputs.
            vertex: [c.inputs.v0, c.inputs.v1, c.inputs.v2, null],
            draws: readOf(c).map(name=>[c.tokens,
                tokensOf(probeOf(name, third ? c.semantics[name] : undefined))]) };
    }
    const feed = third ? FEEDS.third : FEEDS.old;
    return { ...common, samplersFrom: 0, constants: { Pixel: own,
        Vertex: { floats: feed.inputs.flatMap(name=>c.inputs[name]) } },
    vertex: [null, [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]],
    draws: [[tokensOf(feed.text), c.tokens]] };
}

/**
 * The verdict on one output component.
 *
 * @param {number} expected @param {number} got
 * @returns {'pass' | 'fail' | 'undefined'}
 */
export function judge(expected, got){
    if (!Number.isFinite(expected) || Math.abs(expected) > HUGE)
    {
        return 'undefined';
    }
    if (!Number.isFinite(got))
    {
        return 'fail';
    }
    // At FLT_MAX the GPU and the machine round apart and both mean "too large".
    if (Math.abs(expected) > 1e37 && Math.sign(expected) === Math.sign(got) && Math.abs(got) > 1e37)
    {
        return 'pass';
    }
    const allowed = TOLERANCE * Math.max(1, Math.abs(expected));
    return Math.abs(expected - got) <= allowed ? 'pass' : 'fail';
}

/**
 * What Direct3D hands on for an output component: below model 3 the colour
 * outputs oD# are held to [0, 1] on their way to the rasteriser, which the
 * machine, reporting the register, does not do.
 *
 * @param {import('./shader-cases.mjs').GateCase} c @param {string} name @param {number} component
 */
function expectedOf(c, name, component){
    const value = c.expected[name][component];
    return c.vertex && /^oD\d$/.test(name) && !c.profile.startsWith('vs_3')
        ? Math.min(1, Math.max(0, value)) : value;
}

/**
 * @param {import('./shader-cases.mjs').GateCase} c
 * @param {{ error?: string, read?: (number[] | null)[] }} result  null where nothing was drawn
 */
export function compare(c, result){
    if (!result.read)
    {
        return { ok: false, error: result.error ?? 'nothing was read', mismatches: [],
            undefinedCount: 0 };
    }
    // A read the GPU's rounding decides is not the machine's to say.
    if (c.unsettled)
    {
        return { ok: true, error: null, mismatches: [], undefinedCount: 1, unsettled: true };
    }
    const dropped = result.read.every(one=>one === null);
    if (c.killed || dropped)
    {
        return { ok: c.killed === dropped, mismatches: [], undefinedCount: 0,
            error: c.killed === dropped ? null : c.killed ? 'the machine cut the pixel, the GPU'
                + ' drew it' : 'the GPU dropped a pixel the machine kept' };
    }
    const values = Object.fromEntries(readOf(c).map((name, at)=>[name, result.read?.[at]]));
    /** @type {{ output: string, component: number, expected: number, got: number }[]} */
    const mismatches = [];
    let undefinedCount = 0;
    for (const [name, mask] of Object.entries(c.written))
    {
        const got = values[name];
        if (!got)
        {
            continue;
        }
        for (let component = 0; component < 4; component++)
        {
            if (!(mask & (1 << component)))
            {
                continue;
            }
            const verdict = judge(expectedOf(c, name, component), got[component]);
            if (verdict === 'undefined')
            {
                undefinedCount++;
            }
            else if (verdict === 'fail')
            {
                mismatches.push({ output: name, component, expected: c.expected[name][component],
                    got: got[component] });
            }
        }
    }
    return { ok: mismatches.length === 0, error: null, mismatches, undefinedCount };
}

/** @param {string} name @param {string} fallback */
const flag = (name, fallback)=>{
    const at = process.argv.indexOf(name);
    return at >= 0 ? process.argv[at + 1] : fallback;
};

async function main(){
    const count = Number(flag('--count', '40'));
    const seed = Number(flag('--seed', '1'));
    const length = Number(flag('--length', '10'));
    const profiles = flag('--profiles', Object.keys(PROFILES).join(',')).split(',');
    /** @type {any[]} */
    const failures = [];
    /** @type {Record<string, { cases: number, passed: number, undefinedComponents: number,
        filled: number, unsettled: number }>} */
    const byProfile = {};
    let adapter = null;
    const { outputFiles } = await bundlePage(new URL('./shader-gate-page.mjs', import.meta.url));
    await onGatePage([outputFiles[0].text], async call=>{
        for (const profile of profiles)
        {
            const cases = Array.from({ length: count },
                (_, k)=>buildCase(profile, seed * 1000003 + k, length));
            const ran = sound(await call('runShaders', cases.map(pagePlan)));
            adapter = ran.adapter;
            const stats = { cases: cases.length, passed: 0, undefinedComponents: 0, filled: 0,
                unsettled: 0 };
            cases.forEach((c, at)=>{
                // A case that may read a texture of fewer than four channels.
                stats.filled += Number(c.texels.some(texel=>texel.format !== D3DFMT.A8R8G8B8));
                const verdict = compare(c, ran.results[at]);
                if ('unsettled' in verdict)
                {
                    stats.unsettled++;
                }
                else
                {
                    stats.undefinedComponents += verdict.undefinedCount;
                }
                if (verdict.ok)
                {
                    stats.passed++;
                }
                else
                {
                    failures.push({ profile, seed: c.seed, text: c.text, ...verdict,
                        inputs: c.inputs, constants: c.constants.slice(0, 40),
                        expected: c.expected, got: ran.results[at].read ?? null });
                }
            });
            byProfile[profile] = stats;
            console.log(`${profile}: ${stats.passed}/${stats.cases} pass`
                + `${stats.filled ? `, ${stats.filled} sampling a texture of one or two channels`
                    : ''}`
                + `${stats.undefinedComponents ? `, ${stats.undefinedComponents} components`
                    + ' undefined by Direct3D not compared' : ''}`
                + `${stats.unsettled ? `, ${stats.unsettled} reading where the GPU's rounding`
                    + ' decides, not compared' : ''}`);
        }
    });
    mkdirSync(REPORTS_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const reportPath = join(REPORTS_DIR, `shader-gate-${stamp}.json`);
    writeFileSync(reportPath, JSON.stringify({ adapter, seed, count, length, tolerance: TOLERANCE,
        byProfile, failures }, null, 1));
    console.log(`adapter: ${JSON.stringify(adapter)}`);
    console.log(`report: ${reportPath}`);
    return failures.length === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    main().then(code=>process.exit(code), error=>{
        console.error(error);
        process.exit(2);
    });
}
