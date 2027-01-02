/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program of Direct3D 11's shaders that write, run by the core in Rust on whatever device it is
 * given: words written by where each invocation is, structures appended and their count, texels
 * stored, counted atomically and packed, clears of each, and a draw that writes alone. What it then
 * reads back is told beside what it should be. The gate is `tools/gates/d3d10-core-gate.mjs`.
 */

import { utf8 } from '../../../system/text.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    assemble, atomicIadd, colouredVertexShader, dclGsInputPrimitive, dclGsOutputTopology, dclInput,
    dclInputPs, dclInputSiv, dclMaxOutputVertexCount, dclOutput, dclOutputSiv, dclTemps,
    dclThreadGroup, dclUavRaw, dclUavStructured, dclUavTyped, emit, immAtomicAlloc, ishl, l, lu,
    mov, o, r, ret, storeRaw, storeStructured, storeUavTyped, u, v, vThreadID, vgs,
} from '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { COMPUTE, HOLDS_COUNTS, OBJECT, createDrawing } from './drawing.mjs';

const PLACE = 256, SIDE = 8;
const WRITTEN = 0x80, R32_UINT = 42, RGBA8 = 28, TYPELESS = 39, TEN_BITS = 24, FLOATS = 2;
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
const atomic = ()=>shader([dclUavTyped(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.UINT),
    dclThreadGroup(4, 4, 1), atomicIadd(u(0), vThreadID(), lu(3))]);
const packed = ()=>shader([dclUavTyped(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
    dclThreadGroup(4, 4, 1), storeUavTyped(u(0), vThreadID(), l(1, 0, 0, 1))]);
/** A draw's counts past a word, and a run's. */
const counts = ()=>shader([dclUavRaw(0), dclThreadGroup(1, 1, 1), storeRaw(u(0), lu(4),
    lu(3, 1, 0, 2)), storeRaw(u(0), lu(32), lu(1, 1, 1, 0))]);
/** Each triangle as it is. */
const handsOn = ()=>{
    const both = [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
        { name: 'COLOR', register: 1 }];
    return assemble({ kind: SHADER_KIND.GEOMETRY, inputs: both, outputs: both, instructions: [
        dclGsInputPrimitive(3), dclGsOutputTopology(5), dclMaxOutputVertexCount(3),
        dclInputSiv(vgs(3, 0), SYSTEM_VALUE.POSITION), dclInput(vgs(3, 1)),
        dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), ...[0, 1, 2].flatMap(at=>[
            mov(o(0), vgs(at, 0)), mov(o(1), vgs(at, 1)), emit()]), ret()] });
};
/** The colour of its vertices, past the first word. */
const pixelWords = ()=>assemble({ kind: SHADER_KIND.PIXEL, major: 5,
    inputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
        { name: 'COLOR', register: 1 }], outputs: [],
    instructions: [dclUavRaw(1), dclInputPs(v(1)), storeRaw(u(1), lu(4), v(1)), ret()] });

/**
 * @param {WebAssembly.Module} module  `drawing.wasm` @param {any} device  a GPUDevice
 * @returns {Promise<string[]>}  what came out otherwise
 */
export async function compute(module, device){
    const memory = new Uint8Array(PLACE + 4096);
    /** @type {string[]} */
    const said = [];
    const drawing = createDrawing(module, device, {
        guest: /** @type {any} */ ({ memory: {
            setBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>
                memory.set(bytes, at) } }),
        say(detail){
            said.push(detail);
        },
    });
    const [RAW, STRUCTURES, IMAGE, COLOUR, STAGED, STAGED_IMAGE, RAW_VIEW, APPEND, STORE, CLEARED,
        WORDS, ADDS, TEXELS, ATOMIC, PACKED, TENS, TEN_VIEW, CORNERS, VERTEX, PIXEL, LAYOUT,
        DRAWS, DRAWS_VIEW, COUNTS, COLOURS, STEPPED, THROUGH]
        = Array.from({ length: 27 }, (_, at)=>at + 1);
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
    drawing.make(OBJECT.SHADER, ATOMIC, atomic());
    drawing.make(OBJECT.SHADER, PACKED, packed());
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

    // As words: an atomic operation twice, and a format no GPU stores.
    drawing.clearWritten(STORE, [9, 0, 0, 0], false);
    run(ATOMIC, STORE, -1, 1, 2);
    run(ATOMIC, STORE, -1, 1, 2);
    await found('atomic operations', IMAGE, Array.from({ length: SIDE * SIDE }, (_, at)=>(
        at % SIDE < 4 ? 15 : 9)), true);
    drawing.make(OBJECT.TEXTURE, TENS, 3, SIDE, SIDE, 1, 1, 1, TEN_BITS, 1, WRITTEN);
    drawing.make(OBJECT.WRITTEN, TEN_VIEW, TENS, 1, TEN_BITS, 0, 0, 1);
    run(PACKED, TEN_VIEW, -1, 2, 2);
    await found('a packed format', TENS, new Array(SIDE * SIDE).fill(0xc00003ff), true);

    // A draw into no target: what its pixel shader writes is all there is of it.
    drawing.update(RAW, 0, new Uint8Array(256));
    drawing.make(OBJECT.BUFFER, CORNERS, 96, 0, 1);
    drawing.update(CORNERS, 0, new Uint8Array(Float32Array.from([[-1, 1], [1, -1], [-1, -1]]
        .flatMap(corner=>[...corner, 0.5, 1, 1, 2, 3, 4])).buffer));
    drawing.make(OBJECT.SHADER, VERTEX, colouredVertexShader());
    drawing.make(OBJECT.SHADER, PIXEL, pixelWords());
    drawing.make(OBJECT.LAYOUT, LAYOUT, 2, utf8.encode('POSITION'), 0, FLOATS, 0, 0, 0, 0,
        utf8.encode('COLOR'), 0, FLOATS, 0, 16, 0, 0);
    /** @param {[string, ...number[]][]} calls */
    const play = (...calls)=>drawing.play(Uint32Array.from(calls.flatMap(([name, ...of])=>
        [D3D10_COMMANDS.commandSlot(name), (of.length + 2) * 4, ...of])));
    const [ONE] = new Uint32Array(Float32Array.of(1).buffer);
    play(['VSSetShader', VERTEX], ['PSSetShader', PIXEL], ['IASetInputLayout', LAYOUT],
        ['IASetPrimitiveTopology', 4], ['IASetVertexBuffers', 0, 1, CORNERS, 32, 0],
        ['RSSetViewports', 1, 0, 0, SIDE, SIDE, 0, ONE]);
    drawing.setWritten(1, 1, [RAW_VIEW], [-1]);
    play(['Draw', 3, 0]);
    const colour = [...new Uint32Array(Float32Array.of(1, 2, 3, 4).buffer)];
    await found('a draw with no target', RAW, [0, 0, 0, 0, 0, ...colour, 0]);

    // By counts a shader wrote, past a word: three vertices of one instance, which is the
    // third of a stream by instance.
    drawing.update(RAW, 0, new Uint8Array(256));
    drawing.make(OBJECT.BUFFER, DRAWS, 64, 0, WRITTEN | HOLDS_COUNTS);
    drawing.make(OBJECT.WRITTEN, DRAWS_VIEW, DRAWS, 0, TYPELESS, 0, 16, 4);
    drawing.make(OBJECT.SHADER, COUNTS, counts());
    run(COUNTS, DRAWS_VIEW, -1, 1, 1);
    drawing.make(OBJECT.BUFFER, COLOURS, 48, 0, 1);
    drawing.update(COLOURS, 0, new Uint8Array(Float32Array.of(9, 9, 9, 9, 9, 9, 9, 9, 1, 2, 3, 4)
        .buffer));
    drawing.make(OBJECT.LAYOUT, STEPPED, 2, utf8.encode('POSITION'), 0, FLOATS, 0, 0, 0, 0,
        utf8.encode('COLOR'), 0, FLOATS, 1, 0, 1, 1);
    play(['IASetInputLayout', STEPPED], ['IASetVertexBuffers', 0, 2, CORNERS, COLOURS, 32, 16, 0,
        0]);
    drawing.setWritten(1, 1, [RAW_VIEW], [-1]);
    drawing.drawIndirect(false, DRAWS, 4);
    await found('a draw by counts a shader wrote', RAW, [0, 0, 0, 0, 0, ...colour, 0]);

    // The same through a geometry shader, which stops at them, and begins where the program says.
    drawing.make(OBJECT.SHADER, THROUGH, handsOn());
    play(['IASetInputLayout', LAYOUT], ['GSSetShader', THROUGH]);
    drawing.update(RAW, 0, new Uint8Array(256));
    drawing.setWritten(1, 1, [RAW_VIEW], [-1]);
    drawing.drawIndirect(false, DRAWS, 4);
    await found('through a geometry shader by counts a shader wrote', RAW,
        [0, 0, 0, 0, 0, ...colour, 0]);

    // And runs by them.
    drawing.clearWritten(RAW_VIEW, [5, 0, 0, 0], false);
    drawing.setCompute(COMPUTE.SHADER, 0, [WORDS]);
    drawing.setWritten(3, 0, [RAW_VIEW], [-1]);
    drawing.dispatchIndirect(DRAWS, 32);
    await found('a run by counts a shader wrote', RAW, [0, 0, 0, 0, ...[0, 1, 2, 3, 5].flatMap(
        of=>[of, of, of, of])]);
    // Once: the draw through a geometry shader had no more to be sized by.
    (said.length === 1 && /at most 16384 primitives an instance/.test(said[0]))
        || wrong.push(`said: ${said.join('; ')}`);
    return wrong;
}
