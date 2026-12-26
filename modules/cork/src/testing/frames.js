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

import { deltaOf, markSeams } from '@bottlify/cellar';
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
        const entry = view[address >>> Tables.MMU_SHIFT];
        return (address + deltaOf(entry)) >>> 0;
    };
}

/** Where the RAM's first frame lies at its own place: a run's start, or as an address names it.
 * @param {{ runBase?: number }} layout */
export const ramAt = layout=>layout.runBase ?? 0;

/**
 * Puts `layout`'s RAM frames in an order made from `seed`; where the RAM does
 * not lie apart from the state (`ramBase` 0) the first frame stays. Each of
 * `runs` - address ranges, a thread's stack (decisions B13) - stays one run of
 * frames; a frame whose next one lies elsewhere gets SEAM in its entry, as
 * whoever writes the table sets it (`markSeams`, `roadmap/mmu.md`).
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
            table[from] = ramAt(layout) + (to++ - from) * FRAME;
        }
    }
    markSeams(table, 0, count - 1);
}

/**
 * `scrambleFrames` with each frame's bytes moved to where its entry puts it, so a program
 * running across it cannot tell: the scramble a run may meet half way.
 *
 * @param {WebAssembly.Memory} memory
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {number} seed @param {[number, number][]} [runs]
 */
export function scrambleFramesMoving(memory, layout, seed, runs = []){
    const count = Math.floor(layout.ramSize / FRAME);
    const bytes = new Uint8Array(memory.buffer);
    const before = placeFrames(memory, layout);
    const held = Array.from({ length: count }, (_, frame)=>bytes.slice(
        layout.ramBase + before(frame * FRAME), layout.ramBase + before(frame * FRAME) + FRAME));
    scrambleFrames(memory, layout, seed, runs);
    const after = placeFrames(memory, layout);
    held.forEach((frame, at)=>bytes.set(frame, layout.ramBase + after(at * FRAME)));
}

/**
 * The parts of `length` bytes from a guest address that lie each in one frame, whose entry
 * says where all of it lies: looked up a byte, the entry was most of a guest-code gate's time.
 *
 * @param {number} ramBase @param {(address: number) => number} place
 * @param {number} address @param {number} length
 * @param {(at: number, from: number, size: number) => void} part  where it lies in the
 *     memory, how far into the range it is, and its bytes
 */
function eachFrame(ramBase, place, address, length, part){
    for (let from = 0; from < length;)
    {
        const start = (address + from) >>> 0;
        const size = Math.min(length - from, FRAME - start % FRAME);
        part(ramBase + place(start), from, size);
        from += size;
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
    eachFrame(ramBase, place, address, length, (at, from, size)=>{
        out.set(bytes.subarray(at, at + size), from);
    });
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
    eachFrame(ramBase, place, address, data.length, (at, from, size)=>{
        for (let i = 0; i < size; i++)
        {
            bytes[at + i] = data[from + i];
        }
    });
}
