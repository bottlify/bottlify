/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How much of the memory it holds a program uses in a time: every frame of it marked, and those
 * still marked told from those read or written since. What a limit on the memory can take away at
 * no cost is the rest. For a look at a run in play: each marked frame's next access is a fault.
 *
 * cold: a look somebody asks for, a minute long.
 */

import { openFrames } from '@bottlify/cellar';

const PAGE = 65536;
/** What the frames not used are told by: so much of the program's addresses together. */
const PART = 16 << 20;
const PARTS_TOLD = 24;

/**
 * @typedef {{ seconds: number, used: number, unused: number, out: number, pinned: number }} Use
 *     bytes: read or written since the mark or come since; on their pages and not; gone to the
 *     disk since; held by the engine or a lend, whose use nothing shows
 * @typedef {{ space: number, held: number, uses: Use[],
 *     unusedAt: { address: number, bytes: number }[] } | { space: number, why: string }} SpaceUse
 * @typedef {{ spaces: SpaceUse[], cache: number, placed: number, notMeasured: string }} MemoryUse
 */

/**
 * The run's spaces of frames looked at `seconds` after one mark, in order: of each its bytes at
 * the mark (`held`), what was used by each time, and where the most lie that were not by the last.
 *
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'pages'>} run
 * @param {number[]} [seconds]
 * @returns {Promise<MemoryUse>}
 */
export async function memoryUse({ pages }, seconds = [10, 30, 60]){
    const held = { cache: 0, placed: 0 };
    /** @type {Set<number>} */
    const numbers = new Set();
    for (let page = pages.first; page < pages.first + pages.count; page++)
    {
        const { by, id } = pages.holderOf(page);
        by === 'frames' && numbers.add(id);
        held.cache += by === 'cache' ? PAGE : 0;
        held.placed += by === 'placed' || by === 'taken' ? PAGE : 0;
    }
    const began = performance.now();
    const marked = [...numbers].sort((a, b)=>a - b).map(space=>{
        const frames = openFrames({ pages, space });
        const mark = frames.markUse();
        return { space, frames, mark, held: mark === 0 ? 0 : tally(frames, mark, 0).held,
            uses: /** @type {Use[]} */ ([]) };
    });
    try
    {
        for (const second of seconds)
        {
            const left = Math.max(0, began + second * 1000 - performance.now());
            await new Promise(resolve=>{
                setTimeout(resolve, left);
            });
            for (const one of marked)
            {
                one.mark !== 0 && one.uses.push(tally(one.frames, one.mark, second).use);
            }
        }
        return { spaces: marked.map(({ space, frames, mark, held: bytes, uses })=>(mark === 0
            ? { space, why: 'the program reads its memory by a constant, past the table'
                + ' (`cork.config.flatSpace: false` has it read the table)' }
            : { space, held: bytes, uses, unusedAt: unusedAt(frames, mark) })),
        ...held, notMeasured: 'what of the cache and of the places is used: no table leads there' };
    }
    finally
    {
        marked.forEach(({ frames })=>frames.close());
    }
}

/** @param {import('@bottlify/cellar').Frames} frames @param {number} mark @param {number} seconds */
function tally(frames, mark, seconds){
    const use = { seconds, used: 0, unused: 0, out: 0, pinned: 0 };
    for (let frame = 0; frame < frames.count; frame++)
    {
        const said = frames.usedSince(frame, mark);
        if (said !== 'none')
        {
            use[said] += PAGE;
        }
    }
    return { use, held: use.used + use.unused + use.pinned };
}

/** Where the frames not used lie, the parts with the most first. @param {import('@bottlify/cellar').Frames} frames @param {number} mark */
function unusedAt(frames, mark){
    /** @type {Map<number, number>} */
    const parts = new Map();
    for (let frame = 0; frame < frames.count; frame++)
    {
        if (frames.usedSince(frame, mark) === 'unused')
        {
            const address = Math.floor(frame * PAGE / PART) * PART;
            parts.set(address, (parts.get(address) ?? 0) + PAGE);
        }
    }
    return [...parts].map(([address, bytes])=>({ address, bytes }))
        .sort((a, b)=>b.bytes - a.bytes).slice(0, PARTS_TOLD);
}
