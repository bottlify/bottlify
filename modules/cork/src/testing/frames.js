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

import { PAGE, Tables, mmuAt, pageFlagsAt } from '../runtime/layout.js';
import { PageFlag } from '../runtime/pages.js';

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
        const entry = view[address >>> Tables.MMU_SHIFT];
        return (address + (entry & ~Tables.MMU_CHECK)) >>> 0;
    };
}

/**
 * Puts `layout`'s RAM frames in an order made from `seed`; where the RAM does
 * not lie apart from the state (`ramBase` 0) the first frame stays. Each of `runs` - address ranges, as a
 * reservation is - stays one run of frames, as the table's contract asks
 * (`roadmap/mmu.md`); the last page of a frame whose next one lies elsewhere
 * gets `PageFlag.SEAM`, as whoever writes the table sets it.
 *
 * @param {WebAssembly.Memory} memory
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {number} seed @param {[number, number][]} [runs]
 */
export function scrambleFrames(memory, layout, seed, runs = []){
    const table = new Uint32Array(memory.buffer, mmuAt(layout), Tables.MMU_SIZE / 4);
    const count = Math.floor(layout.ramSize / FRAME);
    if (count < 2)
    {
        return;
    }
    // Where the RAM does not lie apart from the state (`ramBase` 0, a host's), the
    // first frame holds the state and the engine's low pages: it stays where it is.
    const pinned = layout.ramBase === PAGE ? 0 : 1;
    // The units moved: a run's frames together, any other frame alone.
    /** @type {number[][]} */
    const units = [];
    for (let frame = pinned; frame < count;)
    {
        const run = runs.find(([from, to])=>from >>> Tables.MMU_SHIFT <= frame
            && frame < Math.ceil(to / FRAME));
        const end = run === undefined ? frame + 1 : Math.min(count, Math.ceil(run[1] / FRAME));
        units.push(Array.from({ length: end - frame }, (_, k)=>frame + k));
        frame = end;
    }
    let state = seed >>> 0;
    for (let n = units.length - 1; n > 0; n--)
    {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const k = state % (n + 1);
        [units[n], units[k]] = [units[k], units[n]];
    }
    let to = pinned;
    for (const unit of units)
    {
        for (const from of unit)
        {
            table[from] = (to++ - from) * FRAME;
        }
    }
    const flags = new Uint8Array(memory.buffer, pageFlagsAt(layout));
    const pages = FRAME / 4096;
    for (let frame = 0; frame + 1 < count; frame++)
    {
        if (table[frame + 1] !== table[frame])
        {
            flags[(frame + 1) * pages - 1] |= PageFlag.SEAM;
        }
    }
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
