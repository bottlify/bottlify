/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The table of DirectDraw's objects a test's process has, in a run of its own, one a width. */

import { createMemory } from '@bottlify/cellar';
import { createDirectDraw as create } from './objects.js';
import { DirectDrawTable } from './table.js';

/** @type {Map<4 | 8, DirectDrawTable>} */
const tables = new Map();
const run = await createMemory({ memory: { hot: 256 << 20 }, threads: 2 });

/**
 * A room in the run's memory, grown as it is asked for more.
 *
 * @returns {import('../../cache/scratch.js').Scratch}
 */
export const roomInRun = ()=>{
    let at = 0;
    let held = 0;
    const release = ()=>{
        if (held > 0)
        {
            run.give(at);
            held = 0;
        }
    };
    return {
        bytes(length){
            if (length > held)
            {
                release();
                at = run.place(length);
                held = length;
            }
            return new Uint8Array(run.memory.buffer, at, length);
        },
        release,
        shown: ()=>{},
    };
};

/** @param {4 | 8} [width] */
export function tableOf(width = 4){
    const table = tables.get(width) ?? new DirectDrawTable(run, { pointerSize: width,
        scratches: roomInRun });
    tables.set(width, table);
    return table;
}

/** @param {Partial<import('./objects.js').DirectDrawOptions>} [options] */
export const createDirectDraw = (options = {})=>create({
    table: tableOf(options.wide ? 8 : 4), allocate: addresses(), ...options });

/** Addresses of a program's, each another and none of them memory. */
function addresses(){
    let next = 0x10000;
    return (/** @type {number} */ bytes)=>{
        const at = next;
        next += Math.max(0x1000, (bytes + 0xfff) & ~0xfff);
        return at;
    };
}

/**
 * Two surfaces trade the memory of their pixels, as a flip of a chain of both has them do.
 *
 * @param {import('./surface.js').Surface} one @param {import('./surface.js').Surface} other
 */
export function tradePixels(one, other){
    const { native, head } = one.table;
    const from = one.buffer;
    for (const [surface, at] of /** @type {const} */ ([[one, other.buffer], [other, from]]))
    {
        native.dd_place(head, surface.id, 0, at | 0, Math.floor(at / 2 ** 32) | 0);
    }
}
