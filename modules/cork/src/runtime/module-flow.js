/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * module-flow - how many wasm modules a runtime began to hold and let go of, half minute by half
 * minute. What is held at an end says nothing of what it cost to come there: an engine compiles
 * each module anew, and one with a bound on its machine code (JavaScriptCore) fills it with what
 * was made and let go in turn.
 */

/** A row's length, and how many are kept: the last two hours. */
export const FLOW_MS = 30_000;
const ROWS = 240;
/** A row's words. */
const MADE = 0, MADE_BYTES = 1, FUNCTIONS = 2, GONE = 3, GONE_BYTES = 4, WORDS = 5;

/** @param {() => number} nowMs */
export function createModuleFlow(nowMs){
    const began = nowMs();
    const words = new Int32Array(ROWS * WORDS);
    let last = 0;
    /** Where the row of now begins, those since the last cleared. */
    const row = ()=>{
        const now = Math.max(last, Math.floor((nowMs() - began) / FLOW_MS));
        for (let k = Math.max(last + 1, now - ROWS + 1); k <= now; k++)
        {
            words.fill(0, k % ROWS * WORDS, (k % ROWS + 1) * WORDS);
        }
        last = now;
        return now % ROWS * WORDS;
    };
    return {
        /** @param {number} bytes @param {number} functions */
        made(bytes, functions){
            const at = row();
            words[at + MADE]++;
            words[at + MADE_BYTES] += bytes;
            words[at + FUNCTIONS] += functions;
        },
        /** @param {number} bytes */
        gone(bytes){
            const at = row();
            words[at + GONE]++;
            words[at + GONE_BYTES] += bytes;
        },
        /**
         * The rows, the oldest first, `held` and `heldBytes` as each ended.
         * @param {number} modules  held now @param {number} bytes  theirs
         */
        report(modules, bytes){
            row();
            const rows = [];
            for (let k = last; k >= Math.max(0, last - ROWS + 1); k--)
            {
                const at = k % ROWS * WORDS;
                rows.push({ fromMs: k * FLOW_MS, made: words[at + MADE],
                    madeBytes: words[at + MADE_BYTES], functions: words[at + FUNCTIONS],
                    gone: words[at + GONE], goneBytes: words[at + GONE_BYTES],
                    held: modules, heldBytes: bytes });
                modules += words[at + GONE] - words[at + MADE];
                bytes += words[at + GONE_BYTES] - words[at + MADE_BYTES];
            }
            return rows.reverse();
        },
    };
}
