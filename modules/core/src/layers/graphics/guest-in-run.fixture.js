/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A program's memory for a test of the whole layer, and what draws its Direct3D on this thread. */

import { lendingOver } from './remote/lending.fixture.js';
import { withPointers } from '../memory/pointers.fixture.js';

/**
 * The guest's memory in a run's memory, as a process in a space has it: a guest
 * address is a place of the run's memory (a frame table of no moves), the RAM
 * lent to a graphics worker where it lies.
 */
export async function guestInRun(){
    const lent = await lendingOver(4 << 20, 0x10000, 8);
    const whole = new Uint8Array(lent.run.memory.buffer);
    // Past the frame table, which lies in the RAM's second 64 KiB.
    let heap = lent.ram.byteOffset + 0x60000;
    const memory = withPointers({
        outsideFrames: (/** @type {() => any} */ wait)=>wait(),
        readBytes: (/** @type {number} */ at, /** @type {number} */ length)=>
            whole.slice(at, at + length),
        window: (/** @type {number} */ at, /** @type {number} */ length)=>
            whole.subarray(at, at + length),
        writeBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>
            whole.set(bytes, at),
        shared: ()=>lent.ram,
        framesAt: ()=>lent.frames,
        frameCount: ()=>0x10000,
        ramStart: ()=>0,
        ramInRun: ()=>true,
        holdPages: ()=>({ lend: -1 }),
        // Not watched: what a draw reads is read at each.
        watchWrites: ()=>null,
        onGrow: ()=>{},
        adopt: ()=>{},
    });
    return {
        lent, memory, whole,
        /** @param {number} bytes */
        allocate: bytes=>{
            const at = heap;
            heap += (bytes + 0xfff) & ~0xfff;
            return at;
        },
    };
}

/** The renderers of Direct3D here, as a program that loads its libraries has them.
 * @param {any} api  the layer's */
export const bringDirect3D = api=>Promise.all([api.bring('D3D9.dll'), api.bring('D3D11.dll')]);
