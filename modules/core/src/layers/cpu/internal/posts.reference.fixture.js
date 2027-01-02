/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ring of posts read in JavaScript, each entry told of: what the scheduler's Rust
 * (`kernel/internal/sched-rust/posts.rs`) is held to, and what a test of the posting reads with.
 */

import { wordsAt } from '../../../system/placed-words.js';
import { ENTRY } from './posts.js';

const [TAIL, HEAD, OUT, ENTRIES, WIDTH] = [0, 1, 2, 256, 4];

/**
 * @param {import('../../../system/placed-words.js').PlacedWords} placed
 * @param {Record<number, (handle: number, amount: number) => void>} handlers  by kind (`posts.rs`)
 */
export function referenceTaker(placed, handlers){
    const view = wordsAt(placed);
    return ()=>{
        let did = 0;
        for (let head = view[HEAD]; head !== Atomics.load(view, TAIL) >> 1; head = view[HEAD])
        {
            const at = ENTRY + (head & ENTRIES - 1) * WIDTH;
            while (Atomics.load(view, at) !== (head & 0x3fffffff) + 1)
            {
                // Claimed: its thread is a few instructions from writing it.
            }
            const [kind, handle, amount] = view.subarray(at + 1, at + WIDTH);
            Atomics.store(view, HEAD, head + 1 << 1 >> 1);
            if (kind !== 0)
            {
                handlers[kind](handle, amount);
                // Semaphores' counts alone are said to be posted.
                kind === 1 && Atomics.sub(view, OUT, amount);
                did++;
            }
        }
        return did;
    };
}
