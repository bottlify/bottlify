/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// How many 64 KiB frames a heap maps and gives back while a load's temporaries come and go:
// kernel32's allocator over a machine that maps a frame only where none is backed, as the
// space does, counted by the caller the space's frames line names.

import { createHeapAllocator } from '../../modules/core/src/layers/win32/kernel32/heap.js';
import { isMain } from '../lib/common.mjs';

const FRAME = 0x10000;

/**
 * @param {{ rounds?: number, burst?: number, live?: number, keep?: number }} [options]
 *     `keep`: the frames a heap keeps backed (kernel32's default where not named)
 */
export function heapFrames({ rounds = 2000, burst = 20, live = 2000, keep } = {}){
    /** @type {Set<number>} */
    const backed = new Set();
    /** @type {Record<string, { mapped: number, unmapped: number }>} */
    const byCaller = {};
    let zeroedFrames = 0;
    const tally = (/** @type {string} */ caller, /** @type {'mapped' | 'unmapped'} */ kind)=>{
        (byCaller[caller] ??= { mapped: 0, unmapped: 0 })[kind]++;
    };
    const allocator = createHeapAllocator({ base: FRAME, size: 8192 * FRAME,
        back: (from, to, caller = '')=>{
            for (let frame = Math.floor(from / FRAME); frame < Math.ceil(to / FRAME); frame++)
            {
                if (!backed.has(frame))
                {
                    backed.add(frame);
                    tally(caller, 'mapped');
                }
            }
            return true;
        },
        unback: (from, to, caller = '')=>{
            for (let frame = Math.ceil(from / FRAME); frame < Math.floor(to / FRAME); frame++)
            {
                if (backed.delete(frame))
                {
                    tally(caller, 'unmapped');
                }
            }
        },
        // A block of frames of its own placed on kept frames has them zeroed, as the space
        // zeroes them.
        clean: (address, length)=>{
            zeroedFrames += length / FRAME;
            return true;
        },
        ...keep === undefined ? {} : { keep } });
    // A fixed sequence: seven in ten blocks small, a quarter up to 384 KiB, the rest of
    // frames of their own up to 2.5 MiB.
    let seed = 11;
    const next = (/** @type {number} */ n)=>(seed = (seed * 1103515245 + 12345) >>> 0) % n;
    const size = ()=>{
        const roll = next(100);
        return roll < 70 ? 16 + next(4096) : roll < 95 ? 4096 + next(0x60000)
            : 0x7f000 + next(0x200000);
    };
    const heap = 0x10000;
    const kept = Array.from({ length: live }, ()=>allocator.allocate(size(), { owner: heap }));
    for (const caller of Object.keys(byCaller))
    {
        delete byCaller[caller];
    }
    zeroedFrames = 0;
    const started = process.hrtime.bigint();
    for (let round = 0; round < rounds; round++)
    {
        const made = Array.from({ length: burst }, ()=>allocator.allocate(size(), { owner: heap }));
        // Two outlive the round, as loaded data does; the rest go in another order.
        for (let i = 0; i < 2; i++)
        {
            const at = next(kept.length);
            allocator.free(kept[at]);
            kept[at] = /** @type {number} */ (made.pop());
        }
        while (made.length > 0)
        {
            allocator.free(made.splice(next(made.length), 1)[0]);
        }
    }
    const ns = Number(process.hrtime.bigint() - started) / rounds / burst;
    return { byCaller, zeroedFrames, backedFrames: backed.size,
        keptFrames: allocator.diagnostics().keptFrames, nsPerPair: Math.round(ns) };
}

if (isMain(import.meta.url))
{
    const named = (/** @type {string} */ flag)=>{
        const at = process.argv.indexOf(flag);
        return at < 0 ? undefined : Number(process.argv[at + 1]);
    };
    const options = { rounds: named('--rounds'), burst: named('--burst'), live: named('--live') };
    for (const keep of [0, named('--keep')])
    {
        const result = heapFrames({ ...options, keep });
        console.log(`keep ${keep ?? 'default'}: ${JSON.stringify(result)}`);
    }
}
