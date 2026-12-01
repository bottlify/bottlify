/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The test machines' frames (`roadmap/mmu.md`): their reads and writes of guest
 * memory go through the frame table as the program's do, and a test may put
 * the RAM's frames in a seeded order (`scrambleFrames`, `emit/frames.itest.js`).
 */

import { PAGE, Tables, mmuAt } from '../runtime/layout.js';

const FRAME = 1 << Tables.MMU_SHIFT;

/**
 * Where a guest address lies in the RAM, as the frame table says now.
 *
 * @param {WebAssembly.Memory} memory
 * @param {{ ramBase: number, ramSize: number, tables: number, mmu?: number }} layout
 * @returns {(address: number) => number}
 */
export function placeFrames(memory, layout){
    const table = new Uint32Array(memory.buffer, mmuAt(layout), Tables.MMU_SIZE / 4);
    // A memory that grows has a new buffer: the view is taken again over it.
    let view = table;
    return address=>{
        if (view.buffer !== memory.buffer)
        {
            view = new Uint32Array(memory.buffer, mmuAt(layout), Tables.MMU_SIZE / 4);
        }
        return (address + view[address >>> Tables.MMU_SHIFT]) >>> 0;
    };
}

/**
 * Puts `layout`'s RAM frames in an order made from `seed`, every frame
 * elsewhere than its address but where the layout's RAM does not lie apart
 * from its tables (`ramBase` 0).
 *
 * @param {WebAssembly.Memory} memory
 * @param {{ ramBase: number, ramSize: number, tables: number, mmu?: number }} layout
 * @param {number} seed
 */
export function scrambleFrames(memory, layout, seed){
    const table = new Uint32Array(memory.buffer, mmuAt(layout), Tables.MMU_SIZE / 4);
    const count = Math.floor(layout.ramSize / FRAME);
    if (layout.ramBase !== PAGE || count < 2)
    {
        return;
    }
    const order = Array.from({ length: count }, (_, n)=>n);
    let state = seed >>> 0;
    for (let n = count - 1; n > 0; n--)
    {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const k = state % (n + 1);
        [order[n], order[k]] = [order[k], order[n]];
    }
    order.forEach((to, from)=>{
        table[from] = (to - from) * FRAME;
    });
}

/**
 * `length` bytes of guest memory from `address`, read where each lies.
 *
 * @param {Uint8Array} bytes  the whole memory
 * @param {number} ramBase @param {(address: number) => number} place
 * @param {number} address @param {number} length
 */
export function readPlaced(bytes, ramBase, place, address, length){
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++)
    {
        out[i] = bytes[ramBase + place((address + i) >>> 0)];
    }
    return out;
}

/**
 * `data` written into guest memory from `address`, each byte where it lies.
 *
 * @param {Uint8Array} bytes @param {number} ramBase
 * @param {(address: number) => number} place
 * @param {number} address @param {ArrayLike<number>} data
 */
export function writePlaced(bytes, ramBase, place, address, data){
    for (let i = 0; i < data.length; i++)
    {
        bytes[ramBase + place((address + i) >>> 0)] = data[i];
    }
}
