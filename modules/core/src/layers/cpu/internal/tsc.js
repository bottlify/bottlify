/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The time-stamp counter a process's threads read, in Rust (`tsc-rust/lib.rs`): in JavaScript each
 * fraction was a number made on the heap, at every read. Its executors share, in the run's memory,
 * the guest's clock as last moved and the last count told: none is told less than another was. No
 * lock is taken, so an executor gone in the middle of a read holds up no other.
 */

import { placeWords } from '../../../system/placed-words.js';
import { rustModule } from '../../../system/rust-module.js';
import { bufferReaching } from '@bottlify/cellar';
import { TSC_32, TSC_64 } from './tsc.bytes.js';

/** What is shared, in words (`lib.rs`), then where the guest's memory counts the milliseconds
 * (`mirror`): words from its start, 0 none. */
const MIRROR = 8;
const MIRRORS = 2;
const SHARED_WORDS = MIRROR + MIRRORS;
/** An executor's own cells, by doubles (`lib.rs`), and their bytes. */
const LAST = 2, AT = 4, ORIGIN = 5, BASE = 6, TICKS = 7;
/** Where a move of the clock is put for `moved`. */
export const UPTIME = 8, MACHINE = 9;
export const TSC_CELLS_BYTES = 80;

/** The module over each memory, one for all its counters on this thread. @type {WeakMap<object, Counting>} */
const MADE = new WeakMap();
/** @typedef {Record<'due' | 'sample' | 'count' | 'moved', (...args: number[]) => number>} Counting */
/** @param {WebAssembly.Memory} memory @returns {Counting} */
const counting = memory=>{
    let made = MADE.get(memory);
    if (made === undefined)
    {
        made = /** @type {Counting} */ (/** @type {unknown} */ (
            rustModule(memory, TSC_32, TSC_64)));
        MADE.set(memory, made);
    }
    return made;
};

/** Where the milliseconds are counted, as the process said. @param {WebAssembly.Memory} memory
 * @param {Int32Array} words */
const mirrorOf = (memory, words)=>{
    const at = [Atomics.load(words, MIRROR), Atomics.load(words, MIRROR + 1)];
    return { at, words: new Int32Array(bufferReaching(memory, (Math.max(...at) + 1) * 4)) };
};

/** Where a process's counter lies. @typedef {import('../../../system/placed-words.js').PlacedWords}
 *     TscPlace */

/**
 * A counter placed in the run's memory for a process's life; `run.give(place.at)` gives it back.
 *
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer,
 *     place: (bytes: number, options?: { name?: string }) => number }} run
 * @returns {TscPlace}
 */
export const placeTsc = run=>placeWords(run, SHARED_WORDS, 'tsc');

/**
 * The counter as one executor reads it, by the host's milliseconds the caller puts in `cells[AT]`.
 *
 * @param {{ memory: WebAssembly.Memory, at: number, place: TscPlace | null, originMs: number,
 *     baseMs: number, ticksPerMs: number }} of  the run's memory, `TSC_CELLS_BYTES` of it at a
 *     multiple of 8, and what is shared, null for a lone executor; where the host's time counts
 *     from, one for every thread, and where it stood as the counter began
 */
export function openTsc({ memory, at, place, originMs, baseMs, ticksPerMs }){
    const reach = Math.max(at + TSC_CELLS_BYTES, place === null ? 0 : place.at + SHARED_WORDS * 4);
    const buffer = bufferReaching(memory, reach);
    const cells = new Float64Array(buffer, at, TSC_CELLS_BYTES / 8).fill(0);
    cells[ORIGIN] = originMs;
    cells[BASE] = baseMs;
    cells[TICKS] = ticksPerMs;
    const words = place === null ? null : new Int32Array(buffer, place.at, SHARED_WORDS);
    const own = at / 4;
    const shared = place === null ? 0 : place.at / 4;
    const { due, sample, count, moved } = counting(memory);
    return {
        cells,
        /** The last count's halves, to be put elsewhere with no number made of them. */
        halves: new Uint16Array(buffer, at + LAST * 8, 4),
        last: ()=>cells[LAST],
        /** Whether the guest's clock is another millisecond on. */
        due: ()=>due(own) !== 0,
        /** The ticks as of `cells[AT]`. @param {boolean} clock  the executor moves the clock */
        sample: clock=>void sample(own, shared, clock ? 1 : 0),
        /** The next count told, past every one before; its millisecond's low dword. */
        count: ()=>count(own, shared),
        /** The guest's clock moved, as `cells[UPTIME]` and `cells[MACHINE]` say. */
        moved: ()=>void moved(own, shared),
        /**
         * The process says where the guest's memory counts the milliseconds.
         *
         * @param {{ words: Int32Array, at: number[] }} mirror
         */
        mirror(mirror){
            for (let one = 0; one < MIRRORS; one++)
            {
                words && Atomics.store(words, MIRROR + one,
                    mirror.words.byteOffset / 4 + mirror.at[one]);
            }
        },
        /** That place as this thread reaches it; null before it was said. */
        mirrored(){
            // Asked at every read until it is said: nothing is made before.
            return words === null || Atomics.load(words, MIRROR + MIRRORS - 1) === 0 ? null
                : mirrorOf(memory, words);
        },
    };
}

/** Where the host's time is put. */
export { AT };
