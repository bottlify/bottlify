/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { SLOT_CALLS, pastSlots } from '../d3d10/slot-calls.js';

/** What lies where nothing has been written. */
const UNTOUCHED = 0xabcdabcd;
const ALL_ONES = 0xffffffff;

/**
 * Every call of an interface that takes a run of slots, with runs past them: each comes back
 * though its count is near 2^32, says so, and writes no more places than there are slots.
 *
 * @param {{ names: string[], call: (name: string, args: number[]) => unknown,
 *     place: (dwords: number[]) => number, readU32: (address: number) => number,
 *     divergences: string[] }} seam
 * @returns {Promise<string[]>} the calls gone through
 */
export async function callPastSlots({ names, call, place, readU32, divergences }){
    const met = names.filter(name=>SLOT_CALLS.has(name));
    for (const name of met)
    {
        const runs = /** @type {import('../d3d10/slot-calls.js').Run[]} */ (SLOT_CALLS.get(name));
        for (const { start, count, slots, keeps } of runs)
        {
            const wild = [[0, ALL_ONES], [0, slots + 1], [0, 0x80000000],
                ...start === undefined ? [] : [[ALL_ONES, 1], [slots - 1, 2], [0xfffffff0, 0x20],
                    [slots, 1]]].filter(([, asked])=>!(keeps && asked === ALL_ONES));
            for (const [from, asked] of wild)
            {
                // Every argument that is no start or count is a list with room for the slots.
                const lists = Array.from({ length: 7 }, ()=>place(new Array(slots + 4)
                    .fill(UNTOUCHED)));
                const args = [...lists];
                for (const run of runs)
                {
                    args[run.count] = 0;
                    if (run.start !== undefined)
                    {
                        args[run.start] = 0;
                    }
                }
                args[count] = asked;
                if (start !== undefined)
                {
                    args[start] = from;
                }
                divergences.length = 0;
                await call(name, args);
                const what = `${name}(${from}, ${asked})`;
                assert.ok(divergences.some(line=>line.includes(pastSlots(name))), what);
                const written = name.includes('Get') ? Math.min(asked, slots) : 0;
                const words = Array.from({ length: slots + 4 }, (_, index)=>readU32(
                    lists[count + 1] + index * 4));
                assert.deepEqual(words, words.map((_, index)=>(index < written ? 0 : UNTOUCHED)),
                    what);
                for (const list of lists)
                {
                    assert.equal(readU32(list + Math.max(written, 1) * 4), UNTOUCHED, what);
                }
            }
        }
    }
    return met;
}
