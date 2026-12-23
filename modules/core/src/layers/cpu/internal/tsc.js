/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The time-stamp counter every executor of a process shares, in the run's memory: the
 * guest's clock as the process last moved it and when that was (a seqlock: one writer, the
 * process, read whole by every executor), and the last count any of them read, under an owned lock
 * (`lockOwned`), so a count read on one executor is never below one read on another. An
 * executor gone while it holds the lock is repaired by Cellar, not waited on for good.
 */

import {
    bufferReaching, createSeqlockMemory, lockOwned, openSeqlock, seqlockBytes, unlockOwned,
} from '@bottlify/cellar';
import { placeWords, wordsAt } from '../../../system/placed-words.js';

/** The host samples into its clock reading and needs the ordered count there too. */
export const LAST_TSC = 2;
export const TSC_SAMPLE = 3;

/** The lock's line: its word, then the last count read, two words. */
const LOCK = 0;
const LAST_HIGH = 1;
const LAST_LOW = 2;
/** Where the guest's memory counts the milliseconds (`mirror`): dwords from its start, 0 none. */
const MIRROR = 3;
const MIRRORS = 2;
const LINE_WORDS = 16;
// Split at 30 bits so every exact count fits in two immediate integers
// even on V8 with compressed pointers. Only the executors read these pairs.
const BASE = 2 ** 30;
const LOW = BASE - 1;
/** The guest's clock and the host's as it was moved, two words each. */
const CLOCK_WORDS = 4;

/**
 * Where a process's counter lies: the lock's line, then the guest clock's seqlock.
 *
 * @typedef {{ line: import('../../../system/placed-words.js').PlacedWords,
 *     clock: ReturnType<typeof createSeqlockMemory> }} TscPlace
 */

/**
 * A counter placed in the run's memory for a process's life; `run.give(place.line.at)`
 * gives it back.
 *
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer,
 *     place: (bytes: number) => number }} run
 * @returns {TscPlace}
 */
export function placeTsc(run){
    const line = placeWords(run, LINE_WORDS + seqlockBytes({ words: CLOCK_WORDS }) / 4);
    const clock = createSeqlockMemory({ words: CLOCK_WORDS, memory: line.memory,
        at: line.at + LINE_WORDS * 4 });
    return { line: { ...line, count: LINE_WORDS }, clock };
}

/**
 * The counter as one thread uses it, with its identity in the run's memory.
 *
 * @param {TscPlace} place @param {import('@bottlify/cellar').Identity} identity
 */
export function openTsc(place, identity){
    const words = wordsAt(place.line);
    const clock = openSeqlock(place.clock);
    const published = new Int32Array(CLOCK_WORDS);
    return {
        /**
         * The guest's clock and the host's (one origin for every thread) as the process
         * last moved the first, in microseconds, into `moved`; false before it ever did.
         * Sleeps while the process writes them, a few stores.
         *
         * @param {Float64Array} moved
         */
        read(moved){
            if (clock.generation() === 0)
            {
                return false;
            }
            clock.read(published);
            moved[0] = published[0] * BASE + published[1];
            moved[1] = published[2] * BASE + published[3];
            return true;
        },
        /** The process's publication of the same. @param {Float64Array} moved */
        publish(moved){
            for (let at = 0; at < 2; at++)
            {
                const ticks = moved[at];
                published[2 * at] = Math.floor(ticks / BASE);
                published[2 * at + 1] = ticks & LOW;
            }
            clock.write(published);
        },
        /**
         * The process says where the guest's memory counts the milliseconds.
         *
         * @param {{ words: Int32Array, at: number[] }} mirror
         */
        mirror(mirror){
            for (let one = 0; one < MIRRORS; one++)
            {
                Atomics.store(words, MIRROR + one, mirror.words.byteOffset / 4 + mirror.at[one]);
            }
        },
        /** That place as this thread reaches it; null before it was said. */
        mirrored(){
            const at = [Atomics.load(words, MIRROR), Atomics.load(words, MIRROR + 1)];
            if (at[0] === 0 || at[1] === 0)
            {
                return null;
            }
            const { memory } = place.line;
            const end = (Math.max(...at) + 1) * 4;
            return { at, words: new Int32Array(memory instanceof WebAssembly.Memory
                ? bufferReaching(memory, end) : memory) };
        },
        /**
         * Order the sample after every earlier read. Keep both wide counts
         * in the caller's clock words across the lock.
         * @param {Float64Array} moved
         */
        later(moved){
            const ticks = moved[TSC_SAMPLE];
            lockOwned(words, LOCK, identity, null, 'time-stamp counter');
            const seen = words[LAST_HIGH] * BASE + words[LAST_LOW];
            const next = ticks > seen ? ticks : seen + 1;
            words[LAST_HIGH] = Math.floor(next / BASE);
            words[LAST_LOW] = next & LOW;
            unlockOwned(words, LOCK, identity);
            moved[LAST_TSC] = next;
        },
    };
}
