/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs of GLSL drawn by the renderer in Rust on the page's GPU into a target of floats, and one
 * pixel of each read back: its numbers as they are. A page loads this file (`gl-values-gate.mjs`).
 */

import { gpuFeaturesOf, gpuLimitsOf } from '/src/layers/graphics/webgpu/features.js';
import { openGl } from '/sandbox/gl-depth-draw.mjs';

const SIDE = 8;
const [TEXTURE_2D, FRAMEBUFFER, ARRAY_BUFFER, FLOAT, RGBA] =
    [0xde1, 0x8d40, 0x8892, 0x1406, 0x1908];
const [TEXTURE_2D_ARRAY, UNIFORM_BUFFER] = [0x8c1a, 0x8a11];
/** The pixel read, from the lower left: of neither middle nor diagonal. */
const [X, Y] = [3, 5];
/** What every uniform is given of its type, from the first on. */
const FLOATS = [0.75, 0.25, 0.5, 1.5, 0.1, 0.2, 0.3, 0.4, 0.6, 0.7, 0.8, 0.9, 1.1, 1.2, 1.3, 1.4];
const WHOLE = [1, 2, 3, 0];
const UNSIGNED = [7, 2, 3, 9];
/** How a uniform of a type is set: the call, its numbers and their kind. @type {Record<number,
 *     [string, number, readonly number[]]>} */
const SET = { 0x1406: ['glUniform1fv', 1, FLOATS], 0x8b50: ['glUniform2fv', 2, FLOATS],
    0x8b51: ['glUniform3fv', 3, FLOATS], 0x8b52: ['glUniform4fv', 4, FLOATS],
    0x1404: ['glUniform1iv', 1, WHOLE], 0x8b53: ['glUniform2iv', 2, WHOLE],
    0x8b54: ['glUniform3iv', 3, WHOLE], 0x8b55: ['glUniform4iv', 4, WHOLE],
    0x8b56: ['glUniform1iv', 1, WHOLE], 0x1405: ['glUniform1uiv', 1, UNSIGNED],
    0x8dc6: ['glUniform2uiv', 2, UNSIGNED], 0x8dc7: ['glUniform3uiv', 3, UNSIGNED],
    0x8dc8: ['glUniform4uiv', 4, UNSIGNED], 0x8b5a: ['glUniformMatrix2fv', 4, FLOATS],
    0x8b5b: ['glUniformMatrix3fv', 9, FLOATS], 0x8b5c: ['glUniformMatrix4fv', 16, FLOATS],
    0x8b65: ['glUniformMatrix2x3fv', 6, FLOATS], 0x8b66: ['glUniformMatrix2x4fv', 8, FLOATS],
    0x8b67: ['glUniformMatrix3x2fv', 6, FLOATS], 0x8b68: ['glUniformMatrix3x4fv', 12, FLOATS],
    0x8b69: ['glUniformMatrix4x2fv', 8, FLOATS], 0x8b6a: ['glUniformMatrix4x3fv', 12, FLOATS] };

const bytes = (/** @type {{ buffer: ArrayBufferLike }} */ of)=>({
    bytes: [...new Uint8Array(of.buffer)] });
const floats = (/** @type {readonly number[]} */ of)=>bytes(Float32Array.from(of));
const ints = (/** @type {readonly number[]} */ of)=>bytes(Int32Array.from(of));
const text = (/** @type {string} */ of)=>[...new TextEncoder().encode(of), 0];

/** @typedef {{ name: string, vertex: string, fragment: string }} Program  an attribute `p` is the
 *     place of a corner; each uniform is given the numbers above */
/** @typedef {{ name: string, pixel?: number[], refused?: string, said: string[] }} Drawn */

/** A context with a target of floats, its four corners and a texture on every unit. */
async function begin(){
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter)
    {
        throw new Error('no adapter');
    }
    const device = await adapter.requestDevice({ requiredFeatures: gpuFeaturesOf(adapter),
        requiredLimits: gpuLimitsOf(adapter) });
    const draw = await openGl(device, 16, true);
    const { call } = draw;
    call('glGenTextures', 2, { answer: 8 });
    call('glGenFramebuffers', 1, { answer: 4 });
    call('glBindFramebuffer', FRAMEBUFFER, 1);
    call('glBindTexture', TEXTURE_2D, 1);
    call('glTexParameteri', TEXTURE_2D, 0x2801, 0x2600);
    call('glTexImage2D', TEXTURE_2D, 0, 0x8814, SIDE, SIDE, 0, RGBA, FLOAT, 0);
    call('glFramebufferTexture2D', FRAMEBUFFER, 0x8ce0, TEXTURE_2D, 1, 0);
    call('glViewport', 0, 0, SIDE, SIDE);
    call('glBindBuffer', ARRAY_BUFFER, 1);
    call('glBufferData', ARRAY_BUFFER, 64,
        floats([-1, -1, 0, 1, 1, -1, 0, 1, -1, 1, 0, 1, 1, 1, 0, 1]), 0x88e4);
    for (let unit = 7; unit >= 0; unit--)
    {
        call('glActiveTexture', 0x84c0 + unit);
        call('glBindTexture', TEXTURE_2D, 2);
    }
    call('glTexParameteri', TEXTURE_2D, 0x2801, 0x2600);
    call('glTexParameteri', TEXTURE_2D, 0x2800, 0x2600);
    call('glTexImage2D', TEXTURE_2D, 0, 0x8058, 4, 4, 0, RGBA, 0x1401, { bytes: Array.from(
        { length: 16 }, (_, k)=>[k % 4 * 40 + 20, (k >> 2) * 50 + 10, k % 4 * (k >> 2) * 15 + 5,
            255]).flat() });
    // Layer k of an array is k tenths, and block k's numbers are ten times k and on.
    for (let unit = 7; unit >= 0; unit--)
    {
        call('glActiveTexture', 0x84c0 + unit);
        call('glBindTexture', TEXTURE_2D_ARRAY, 3);
    }
    call('glTexParameteri', TEXTURE_2D_ARRAY, 0x2801, 0x2600);
    call('glTexImage3D', TEXTURE_2D_ARRAY, 0, 0x8814, 1, 1, 4, 0, RGBA, FLOAT,
        floats([0, 1, 2, 3].flatMap(k=>[k / 10, 0, 0, 1])));
    for (let k = 0; k < 3; k++)
    {
        call('glBindBuffer', UNIFORM_BUFFER, 2 + k);
        call('glBufferData', UNIFORM_BUFFER, 64,
            floats(Array.from({ length: 16 }, (_, at)=>k * 10 + at)), 0x88e4);
        call('glBindBufferBase', UNIFORM_BUFFER, k, 2 + k);
    }
    call('glClearColor', 0, 0, 0, 0);
    const error = call('glGetError');
    if (error)
    {
        throw new Error(`the target: 0x${error.toString(16)}`);
    }
    return { device, draw };
}

/** @param {Awaited<ReturnType<typeof begin>>} opened @param {Program} program
 * @returns {Promise<Drawn>} */
async function drawn({ device, draw }, { name, vertex, fragment }){
    const { call } = draw;
    const word = ()=>new DataView(draw.answer().buffer).getInt32(0, true);
    const line = (from = 0)=>new TextDecoder().decode(draw.answer().slice(from)).split('\0')[0];
    const shaders = [[0x8b31, vertex], [0x8b30, fragment]].map(([kind, source])=>{
        const id = call('glCreateShader', kind);
        call('glShaderSource', id, 1, { pointers: [text(String(source))] }, 0);
        call('glCompileShader', id);
        return id;
    });
    const id = call('glCreateProgram');
    shaders.forEach(one=>call('glAttachShader', id, one));
    call('glLinkProgram', id);
    call('glGetProgramiv', id, 0x8b82, { answer: 4 });
    if (!word())
    {
        const logs = shaders.map(one=>{
            call('glGetShaderInfoLog', one, 300, 0, { answer: 300 });
            return line();
        });
        call('glGetProgramInfoLog', id, 300, 0, { answer: 300 });
        return { name, refused: [...logs, line()].filter(Boolean).join(' '), said: [] };
    }
    call('glUseProgram', id);
    call('glGetProgramiv', id, 0x8b86, { answer: 4 });
    for (let k = word() - 1; k >= 0; k--)
    {
        call('glGetActiveUniform', id, k, 100, { answer: 4 }, { answer: 4, at: 4 },
            { answer: 4, at: 8 }, { answer: 100, at: 12 });
        const view = new DataView(draw.answer().buffer);
        const [size, type] = [view.getInt32(4, true), view.getInt32(8, true)];
        const first = line(12);
        if (first.startsWith('kept'))
        {
            // Left as its text has it.
            continue;
        }
        for (let element = 0; element < size; element++)
        {
            const place = call('glGetUniformLocation', id, { bytes: text(size > 1
                ? first.replace(/\[0\]$/, `[${element}]`) : first) });
            const set = SET[type];
            if (place < 0 || !set)
            {
                continue;
            }
            const [how, count, numbers] = set;
            const given = (numbers === FLOATS ? floats : ints)(numbers.slice(0, count));
            how.includes('Matrix') ? call(how, place, 1, 0, given) : call(how, place, 1, given);
        }
    }
    const corner = call('glGetAttribLocation', id, { bytes: text('p') });
    if (corner >= 0)
    {
        call('glEnableVertexAttribArray', corner);
        call('glVertexAttribPointer', corner, 4, FLOAT, 0, 0, 0);
    }
    device.pushErrorScope('validation');
    const { error, said, answer } = await draw([['glClear', 0x4000], ['glDrawArrays', 5, 0, 4],
        ['glReadPixels', X, Y, 1, 1, RGBA, FLOAT, { answer: 16 }]]);
    const wrong = await device.popErrorScope();
    corner >= 0 && call('glDisableVertexAttribArray', corner);
    call('glUseProgram', 0);
    call('glDeleteProgram', id);
    shaders.forEach(one=>call('glDeleteShader', one));
    return { name, said: [error, wrong?.message, ...said].filter(Boolean),
        pixel: [...new Float32Array(Uint8Array.from(answer.slice(0, 16)).buffer)] };
}

/** @type {ReturnType<typeof begin> | null} */
let opened = null;

/** @param {Program[]} programs @returns {Promise<Drawn[]>} */
export async function values(programs){
    const at = await (opened ??= begin());
    const all = [];
    for (const one of programs)
    {
        all.push(await drawn(at, one));
    }
    return all;
}
