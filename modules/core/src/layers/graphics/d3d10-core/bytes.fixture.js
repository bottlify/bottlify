/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Any bytes written into buffers and copied between them by the core in Rust, on whatever device it
 * is given, beside the same in plain memory. A GPU copies whole words alone: the rest is the core's
 * own shader (`helpers/copyBytes.wgsl`), which a device that only records runs nothing of. The gate
 * is `tools/gates/d3d10-core-gate.mjs`.
 */

import { diceOf } from './random-shaders.fixture.js';
import { OBJECT, createDrawing } from './drawing.mjs';

/** Where the program keeps what it reads back. */
const PLACE = 256;
/** Their bytes: a large one, whose copies take several runs of no more than they need, and one that
 * ends inside a word. */
const SIZES = [70000, 870, 1024];

/**
 * @param {WebAssembly.Module} module  `drawing.wasm` @param {any} device  a GPUDevice
 * @param {number} rounds @returns {Promise<string[]>}  what came out otherwise
 */
export async function copyBytes(module, device, rounds){
    const memory = new Uint8Array(PLACE + SIZES[0]);
    const drawing = createDrawing(module, device, {
        guest: /** @type {any} */ ({ memory: {
            setBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>
                memory.set(bytes, at) } }),
        say(detail){
            throw new Error(detail);
        },
    });
    /** @type {string[]} */
    const wrong = [];
    for (let seed = 1; seed <= rounds; seed++)
    {
        const { roll, once } = diceOf(seed);
        const some = (/** @type {number} */ length)=>Uint8Array.from({ length }, ()=>roll(256));
        const held = SIZES.map((size, at)=>{
            const bytes = some(size);
            drawing.make(OBJECT.BUFFER, at + 1, size, 0, 1);
            drawing.update(at + 1, 0, bytes);
            return bytes;
        });
        /** @type {string[]} */
        const calls = [];
        /** @param {number} to @param {number} at @param {number} from @param {number} left
         * @param {number} count */
        const copy = (to, at, from, left, count)=>{
            calls.push(`${count} bytes at ${left} of ${SIZES[from]} to ${at} of ${SIZES[to]}`);
            drawing.copy(to + 1, 0, [at, 0, 0], from + 1, 0,
                { left, right: left + count, top: 0, bottom: 1, front: 0, back: 1 });
            held[to].set(held[from].slice(left, left + count), at);
        };
        copy(1, 0, 0, 832, 870);
        for (let call = 0; call < 8; call++)
        {
            const to = roll(SIZES.length);
            const at = roll(SIZES[to]);
            if (once(3))
            {
                const bytes = some(Math.min(1 + roll(300), SIZES[to] - at));
                calls.push(`${bytes.length} bytes written to ${at} of ${SIZES[to]}`);
                drawing.update(to + 1, at, bytes);
                held[to].set(bytes, at);
                continue;
            }
            // Of a buffer into itself the device above makes none.
            const from = (to + 1 + roll(SIZES.length - 1)) % SIZES.length;
            const left = roll(SIZES[from]);
            copy(to, at, from, left, Math.min(1 + roll(once(3) ? 60000 : 40), SIZES[to] - at,
                SIZES[from] - left));
        }
        for (const [at, bytes] of held.entries())
        {
            const staged = SIZES.length + 1;
            // D3D10_RESOURCE_DIMENSION_BUFFER.
            drawing.make(OBJECT.STAGED, staged, 1, SIZES[at], 1, 1, 1, 1, 0, PLACE, 0);
            drawing.copyAll(staged, at + 1);
            await drawing.landed(staged);
            const first = bytes.findIndex((one, byte)=>memory[PLACE + byte] !== one);
            first < 0 || wrong.push(`seed ${seed}: byte ${first} of ${SIZES[at]}, after ${
                calls.join('; ')}`);
        }
    }
    return wrong;
}
