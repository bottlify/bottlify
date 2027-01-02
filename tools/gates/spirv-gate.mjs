/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The SPIR-V gate: compute programs down both of OpenGL's shader paths, from
 * their GLSL source (glShaderSource) and from the SPIR-V glslang made of the
 * same source, plain and through `spirv-opt -O` (glShaderBinary and
 * glSpecializeShader, `shader-language/spirv_lift.rs` writing the module back as
 * GLSL), each dispatched by OpenGL's own calls and the renderer in Rust on a real
 * WebGPU device, and every word it wrote compared with the source's.
 *
 * The cases (`spirv-gate-fixtures.mjs`) cover integer and float arithmetic,
 * GLSL.std.450, matrices and composites, loops with breaks and continues,
 * switches with fall-through and a loop's break from inside one, shared
 * memory, barriers and atomics, conversions, values swapped round a loop
 * (phis that read each other), and specialization constants
 * (the source path given the specialized values as plain constants). The
 * optimized modules carry the phis, selects and merged blocks a driver's
 * input has in practice, which glslang alone does not write.
 *
 *   node tools/gates/spirv-gate.mjs [--headed] [--chrome-flag FLAG]...
 *
 * Exits 1 on any difference. A signed remainder of negative operands is left
 * out of the cases: GLSL's `%` leaves it undefined while SPIR-V's OpSMod
 * defines it, so the two paths may rightly differ there.
 */

import { GATE_FIXTURES } from './spirv-gate-fixtures.mjs';
import { onGatePage, sound } from './gate-page.mjs';
import { GL } from '../../modules/core/src/layers/graphics/opengl/constants.js';
import { isMain } from '../lib/common.mjs';
import { spirvBytes } from '../../modules/core/src/layers/graphics/opengl/spirv-fixtures.js';


/**
 * Each case's output words, whether they are floats, and the constants it is specialized with.
 *
 * @type {{ name: string, outWords: number, floats?: boolean, spec?: Record<number, number> }[]}
 */
const CASES = [
    { name: 'ints', outWords: 64 * 8 },
    { name: 'floats', outWords: 64 * 8, floats: true },
    { name: 'flow', outWords: 64 * 4, spec: { 4: 7 } },
    { name: 'loopswitch', outWords: 64 * 2 },
    { name: 'matrix', outWords: 64 * 8, floats: true },
    { name: 'shared', outWords: 64 * 2 },
    { name: 'conv', outWords: 64 * 4, floats: true, spec: { 1: 0x40400000, 2: 0, 3: 5 } },
    { name: 'swap', outWords: 64 * 2 },
];
const GROUPS = 4;

/** The words every case reads: a spread of values, some at the edges. */
const INPUT = (()=>{
    const words = Array.from({ length: 96 }, (_, k)=>((k * 2654435761) ^ (k << 7)) >>> 0);
    words[3] = 0xfffffff9;
    words[5] = 0;
    words[7] = 0x80000000;
    words[11] = 3;
    words[13] = 0x3f800000;
    return words;
})();

/**
 * The GLSL source path's program: the fixture's source with each
 * specialization constant a plain constant of its specialized value.
 *
 * @param {string} source @param {Record<number, number>} spec
 */
function sourceArm(source, spec){
    return source.replace(/layout\(constant_id = (\d+)\) const (\w+) (\w+) = ([^;]+);/g,
        (_, id, type, name, value)=>{
            const given = spec[Number(id)];
            if (given === undefined)
            {
                return `const ${type} ${name} = ${value};`;
            }
            const text = type === 'float'
                ? new Float32Array(new Uint32Array([given]).buffer)[0].toPrecision(9)
                : type === 'bool' ? (given ? 'true' : 'false') : `${type}(${given}u)`;
            return `const ${type} ${name} = ${text};`;
        });
}

const [STORAGE, STATIC_DRAW] = [GL.SHADER_STORAGE_BUFFER, 0x88e4];
/** What the first shader and the first program of a context are called. */
const [SHADER, PROGRAM] = [1, 2];
/** The most of a log that is read. */
const LOG_BYTES = 2000;

/** Makes the program of one arm. @param {typeof CASES[number]} c
 * @param {'source' | 'spirv' | 'optimized'} arm @returns {any[][]} */
function making(c, arm){
    const fixture = GATE_FIXTURES[`gate_${c.name}${arm === 'optimized' ? '_O' : ''}`];
    const spec = Object.entries(c.spec ?? {});
    const words = (/** @type {number[]} */ of)=>({ bytes: [...new Uint8Array(
        Uint32Array.from(of).buffer)] });
    const text = (/** @type {string} */ of)=>[...new TextEncoder().encode(of), 0];
    const binary = [...spirvBytes(fixture.binary)];
    return [['glCreateShader', GL.COMPUTE_SHADER], ...arm === 'source' ? [
        ['glShaderSource', SHADER, 1, { pointers: [text(sourceArm(fixture.source, c.spec ?? {}))] },
            0], ['glCompileShader', SHADER]] : [
        ['glShaderBinary', 1, words([SHADER]), GL.SHADER_BINARY_FORMAT_SPIR_V, { bytes: binary },
            binary.length],
        ['glSpecializeShader', SHADER, { bytes: text('main') }, spec.length,
            words(spec.map(([id])=>Number(id))), words(spec.map(([, value])=>value))]],
    ['glCreateProgram'], ['glAttachShader', PROGRAM, SHADER], ['glLinkProgram', PROGRAM]];
}

/** Dispatches it, and reads what it wrote. @param {typeof CASES[number]} c @returns {any[][]} */
const running = c=>[['glUseProgram', PROGRAM],
    ['glBindBuffer', STORAGE, 2], ['glBufferData', STORAGE, INPUT.length * 4,
        { bytes: [...new Uint8Array(Uint32Array.from(INPUT).buffer)] }, STATIC_DRAW],
    ['glBindBufferBase', STORAGE, 1, 2],
    ['glBindBuffer', STORAGE, 1], ['glBufferData', STORAGE, c.outWords * 4, 0, STATIC_DRAW],
    ['glBindBufferBase', STORAGE, 0, 1],
    ['glDispatchCompute', GROUPS, 1, 1], ['glMemoryBarrier', 0xffffffff | 0],
    ['glGetBufferSubData', STORAGE, 0, c.outWords * 4, { answer: c.outWords * 4 }]];

/** What runs in the page: the calls of each arm in a context of its own. */
function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {{ makes: any[][], runs: any[][], log: any[][] }[]} arms */
    page.spirvRun = async arms=>{
        const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
        if (!adapter)
        {
            return { error: 'no adapter' };
        }
        const { openGl } = await import('/sandbox/gl-depth-draw.mjs');
        const device = await adapter.requestDevice({ requiredLimits: {
            maxStorageBuffersPerShaderStage: adapter.limits.maxStorageBuffersPerShaderStage } });
        const results = [];
        for (const { makes, runs, log } of arms)
        {
            const draw = await openGl(device, 16, true);
            device.pushErrorScope('validation');
            const { error, said, answer } = await draw([...makes, ...runs]);
            const refused = await device.popErrorScope();
            if (error || refused || said.length > 0)
            {
                const told = await draw(log);
                results.push({ error: [error, refused?.message, ...said,
                    new TextDecoder().decode(Uint8Array.from(told.answer)).split('\0')[0]]
                    .filter(Boolean).join('; ') });
                continue;
            }
            results.push({ words: [...new Uint32Array(Uint8Array.from(answer).buffer)] });
        }
        const info = adapter.info ?? {};
        return { adapter: [info.vendor, info.architecture, info.device, info.description]
            .filter(Boolean).join(' '), results };
    };
}

/**
 * The words an arm wrote to its output against the source's: the same bits,
 * or, for a float case, within a part in ten thousand.
 *
 * @param {typeof CASES[number]} c @param {number[]} source @param {number[]} other
 */
function differences(c, source, other){
    const f = new Float32Array(2);
    const u = new Uint32Array(f.buffer);
    /** @type {number[]} */
    const at = [];
    for (let k = 0; k < c.outWords; k++)
    {
        if (source[k] === other[k])
        {
            continue;
        }
        u[0] = source[k];
        u[1] = other[k];
        if (c.floats && Math.abs(f[0] - f[1]) <= 1e-4 * Math.max(1, Math.abs(f[0])))
        {
            continue;
        }
        at.push(k);
    }
    return at;
}

async function main(){
    const arms = /** @type {const} */ (['source', 'spirv', 'optimized']);
    let bad = 0;
    await onGatePage([pageRunner], async call=>{
        const ran = sound(await call('spirvRun', CASES.flatMap(c=>arms.map(arm=>({
            makes: making(c, arm), runs: running(c),
            log: [['glGetShaderInfoLog', SHADER, LOG_BYTES, 0, { answer: LOG_BYTES }]] })))));
        console.log(`adapter: ${ran.adapter || 'not said'}`);
        CASES.forEach((c, k)=>{
            const [source, ...others] = ran.results.slice(k * arms.length, (k + 1) * arms.length);
            if (source.error)
            {
                console.log(`${c.name} source: ${source.error}`);
                bad++;
                return;
            }
            const written = source.words.filter((/** @type {number} */ w)=>w !== 0).length;
            others.forEach((/** @type {any} */ result, /** @type {number} */ at)=>{
                const arm = arms[at + 1];
                if (result.error)
                {
                    console.log(`${c.name} ${arm}: ${result.error}`);
                    bad++;
                    return;
                }
                const differ = differences(c, source.words, result.words);
                const verdict = differ.length === 0 ? 'the same'
                    : `${differ.length} words differ, the first at ${differ.slice(0, 4)
                        .join(', ')}`;
                console.log(`${c.name} ${arm}: ${verdict} (${written} of ${c.outWords} words`
                    + ' written)');
                bad += differ.length > 0 ? 1 : 0;
            });
        });
    });
    console.log(bad === 0 ? 'spirv gate: every arm the same' : `spirv gate: ${bad} failed`);
    process.exitCode = bad === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
