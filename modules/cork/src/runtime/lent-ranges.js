/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * lent-ranges - a range of the run's memory more for a batch under way. A worker has no hand in the
 * run's pages: it asks its runtime, and waits for the answer in words of the memory, as a
 * batch stopped and begun again is made twice.
 */

import { PAGE_BYTES } from '@bottlify/cellar';
import { waitFor, wake } from '@bottlify/cellar/advanced';

/** What the words take at the end of a worker's emitter's place, 16 bytes aligned. */
export const LENT_WORDS_BYTES = 16;
/** The turn answered, the page the range begins at, 0 for none, and the waits asleep. */
const TURN = 0, PAGE = 1, SLEEPS = 2;
export const LENT_WORDS = 3;
/** How long a worker waits: past it the runtime's thread is held, and the region goes back for
 * want of room as if there was none. */
const WAIT_MS = 1000;

/**
 * The worker's side. A late answer is of a turn gone by, and its range goes back with the batch.
 * @param {Int32Array} words @param {(ask: { lack: number, turn: number }) => void} send
 * @param {number} [waitMs]
 */
export function rangesFrom(words, send, waitMs = WAIT_MS){
    let turn = Atomics.load(words, TURN);
    // The place may hold what another left there.
    Atomics.store(words, SLEEPS, 0);
    return {
        /** Where a range of `bytes` lies, whole pages, or 0. @param {number} bytes */
        lent(bytes){
            turn = turn + 1 | 0;
            send({ lack: bytes, turn });
            const until = performance.now() + waitMs;
            while (performance.now() < until)
            {
                const seen = Atomics.load(words, TURN);
                if (seen === turn)
                {
                    return (Atomics.load(words, PAGE) >>> 0) * PAGE_BYTES;
                }
                waitFor(words, TURN, seen, SLEEPS, until);
            }
            return 0;
        },
    };
}

/** The runtime's answer: a range, or null for none.
 * @param {Int32Array} words @param {number} turn @param {Uint8Array | null} range */
export function answerLent(words, turn, range){
    Atomics.store(words, PAGE, range === null ? 0 : range.byteOffset / PAGE_BYTES);
    Atomics.store(words, TURN, turn);
    wake(words, TURN, SLEEPS);
}
