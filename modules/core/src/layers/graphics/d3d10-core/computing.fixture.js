/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program of Direct3D 11's compute shaders run by the core in Rust on whatever device it is
 * given: words written by where each invocation is, structures appended and their count, texels
 * stored, and clears of each. What it then reads back is told beside what it should be. The gate
 * is `tools/gates/d3d10-core-gate.mjs`.
 */

import { SHADER_KIND } from '../d3d10/dxbc.js';
import {
    assemble, dclTemps, dclThreadGroup, dclUavRaw, dclUavStructured, dclUavTyped, immAtomicAlloc,
    ishl, lu, mov, r, ret, storeRaw, storeStructured, storeUavTyped, u, vThreadID,
} from '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { COMPUTE, OBJECT, createDrawing } from './drawing.mjs';

const PLACE = 256, SIDE = 8;
const WRITTEN = 0x80, R32_UINT = 42, RGBA8 = 28, TYPELESS = 39;
/** @param {any[]} instructions */
const shader = instructions=>assemble({ kind: SHADER_KIND.COMPUTE, major: 5,
    instructions: [...instructions, ret()] });
/** Each invocation's number in four words of its own. */
const words = ()=>shader([dclUavRaw(0), dclTemps(1), dclThreadGroup(4, 1, 1),
    ishl(r(0, 'x'), vThreadID('xxxx'), lu(4)), storeRaw(u(0), r(0, 'xxxx'), vThreadID('xxxx'))]);
/** One appended by each. */
const appended = ()=>shader([dclUavStructured(0, 16, true), dclTemps(2), dclThreadGroup(3, 1, 1),
    immAtomicAlloc(r(0, 'x'), u(0)), mov(r(1), lu(7, 8, 9, 10)),
    storeStructured(u(0), r(0, 'xxxx'), lu(0), r(1))]);
const texels = ()=>shader([dclUavTyped(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.UINT),
    dclThreadGroup(4, 4, 1), storeUavTyped(u(0), vThreadID(), vThreadID('xxxx'))]);

/**
 * @param {WebAssembly.Module} module  `drawing.wasm` @param {any} device  a GPUDevice
 * @returns {Promise<string[]>}  what came out otherwise
 */
export async function compute(module, device){
    const memory = new Uint8Array(PLACE + 4096);
    const drawing = createDrawing(module, device, {
        guest: /** @type {any} */ ({ memory: {
            setBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>
                memory.set(bytes, at) } }),
        say(detail){
            throw new Error(detail);
        },
    });
    const [RAW, STRUCTURES, IMAGE, COLOUR, STAGED, STAGED_IMAGE, RAW_VIEW, APPEND, STORE, CLEARED,
        WORDS, ADDS, TEXELS] = Array.from({ length: 13 }, (_, at)=>at + 1);
    /** @type {string[]} */
    const wrong = [];
    /** @param {string} what @param {number} from  a resource @param {readonly number[]} expected
     * @param {boolean} [image] */
    const found = async(what, from, expected, image = false)=>{
        const staged = image ? STAGED_IMAGE : STAGED;
        image ? drawing.make(OBJECT.STAGED, staged, 3, SIDE, SIDE, 1, 1, 1, R32_UINT, PLACE, 0)
            : drawing.make(OBJECT.STAGED, staged, 1, 256, 1, 1, 1, 1, 0, PLACE, 0);
        drawing.copyAll(staged, from);
        await drawing.landed(staged);
        const held = [...new Uint32Array(memory.buffer, PLACE, expected.length)];
        held.join() === expected.join() || wrong.push(`${what}: ${held}, not ${expected}`);
    };
    for (const number of [RAW, STRUCTURES])
    {
        drawing.make(OBJECT.BUFFER, number, 256, 0, WRITTEN);
        drawing.update(number, 0, new Uint8Array(256));
    }
    drawing.make(OBJECT.TEXTURE, IMAGE, 3, SIDE, SIDE, 1, 1, 1, R32_UINT, 1, WRITTEN);
    drawing.make(OBJECT.TEXTURE, COLOUR, 3, SIDE, SIDE, 1, 1, 1, RGBA8, 1, WRITTEN);
    // A view of bytes from the fifth word on, one of structures from the second on, and textures'.
    drawing.make(OBJECT.WRITTEN, RAW_VIEW, RAW, 0, TYPELESS, 4, 32, 4);
    drawing.make(OBJECT.WRITTEN, APPEND, STRUCTURES, 0, 0, 1, 15, 16);
    drawing.make(OBJECT.WRITTEN, STORE, IMAGE, 1, R32_UINT, 0, 0, 1);
    drawing.make(OBJECT.WRITTEN, CLEARED, COLOUR, 1, RGBA8, 0, 0, 1);
    drawing.make(OBJECT.SHADER, WORDS, words());
    drawing.make(OBJECT.SHADER, ADDS, appended());
    drawing.make(OBJECT.SHADER, TEXELS, texels());
    /** @param {number} program @param {number} view @param {number} count @param {number} x
     * @param {number} y */
    const run = (program, view, count, x, y)=>{
        drawing.setCompute(COMPUTE.SHADER, 0, [program]);
        drawing.setWritten(3, 0, [view], [count]);
        drawing.dispatch(x, y, 1);
    };
    drawing.clearWritten(RAW_VIEW, [5, 0, 0, 0], false);
    run(WORDS, RAW_VIEW, -1, 1, 1);
    await found('words', RAW, [0, 0, 0, 0, ...[0, 1, 2, 3, 5, 5].flatMap(of=>[of, of, of, of])]);

    run(ADDS, APPEND, 1, 1, 1);
    run(ADDS, APPEND, -1, 1, 1);
    drawing.copyCount(STRUCTURES, 0, APPEND);
    const one = [7, 8, 9, 10];
    await found('appended', STRUCTURES, [7, 0, 0, 0, 0, 0, 0, 0, ...one, ...one, ...one, ...one,
        ...one, ...one, 0, 0]);

    drawing.clearWritten(STORE, [9, 0, 0, 0], false);
    run(TEXELS, STORE, -1, 1, 2);
    await found('texels', IMAGE, Array.from({ length: SIDE * SIDE }, (_, at)=>(at % SIDE < 4
        ? at % SIDE : 9)), true);

    drawing.clearWritten(CLEARED, [1, 0.5, 0, 1], true);
    await found('a clear of floats', COLOUR, new Array(SIDE * SIDE).fill(0xff0080ff), true);
    return wrong;
}
