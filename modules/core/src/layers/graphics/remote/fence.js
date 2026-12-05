/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory a call reads, lent to the played side where it lies
 * rather than copied into the batch, as a driver reads a source in place and
 * fences it: the recording numbers each lend, the pages it lies on are held
 * from the program's writes (`PageHold`, the memory layer's), and the played
 * side, once the call that reads them has been played, publishes the lend's
 * number in a shared word -- the fence. Every hold up to it is over. A write
 * of the program into a held page waits for the fence first (`wait`), so the
 * played side reads the bytes the call was given and nothing is copied.
 *
 * The fence is two words: the last number played, and the waits asleep on
 * it (Cellar's bell), so the played side notifies only when one sleeps.
 */

import { placeOf } from './lending.js';
import { deadlineOf, wake, waitFor } from '@bottlify/cellar';
import { waitAnswering } from '../../../system/answering-waits.js';

/** The word after the fence: the waits asleep on it. */
const SLEEPS = 1;

/**
 * How long a write waits for the played side to read what it would write
 * over before it is let through, the read lost: a played side that stopped.
 */
export const FENCE_WAIT_MS = 10000;

/**
 * The fewest bytes of whole pages a read must cover to be lent: a smaller
 * one is copied, as are the parts of a read before its first whole page and
 * after its last. The pages a lend holds are the program's own data and
 * nothing beside it -- a heap block's header, the stack -- which it would
 * wait on as often as it writes there.
 */
export const LEND_PAGES_LEAST = 16 << 10;

/** @returns {SharedArrayBuffer} the fence's two words */
export const createFenceBuffer = ()=>new SharedArrayBuffer(8);

/**
 * @typedef {Object} PageHold
 * @property {(address: number, length: number, until: HoldUntil) => boolean} hold
 *     the pages, whole and page-aligned, held from the program's writes until
 *     `until` is settled; false when any of them cannot be (closed, outside the
 *     RAM), and then none is held
 */

/**
 * @typedef {Object} HoldUntil
 * @property {() => boolean} settled  whether the played side has read what is held
 * @property {() => boolean} wait     the held bytes handed to the played side and
 *     waited for until it read them: false when it did not in `FENCE_WAIT_MS`
 */

/**
 * The lending side.
 *
 * @param {Object} options
 * @param {SharedArrayBuffer} options.fence
 * @param {PageHold} options.pages
 * @param {() => void} options.flush  what is recorded handed to the played side now
 * @param {(fence: Int32Array, number: number, deadline: number) => boolean} [options.waitUntil]
 *     waits until the fence reaches `number` or the deadline passes: whether it did.
 *     A test whose played side runs on its own thread plays it here
 * @param {number} [options.least]  `LEND_PAGES_LEAST`
 * @param {(address: number, length: number) => number} [options.placed]  where a span lies
 *     whole in the RAM the played side reads, or -1 (`lending.js` `placeOf`): a span in
 *     frames apart is not lent
 * @returns {Locker}
 *
 * @typedef {Object} Locker
 * @property {(address: number, length: number) => { address: number, length: number,
 *     number: number }[] | null} lend
 *     the whole pages of the range, held and numbered; null when they are fewer than
 *     the least or cannot be held, and the range's bytes go as before. The parts of the
 *     range outside them are the caller's to send
 * @property {() => { lent: number, lentBytes: number, waited: number, waitedMs: number,
 *     timedOut: number }} diagnostics
 */
export function createLocker(options){
    const { fence, pages, flush, waitUntil = waitFence, least = LEND_PAGES_LEAST,
        placed = address=>address } = options;
    const words = new Int32Array(fence);
    let issued = Atomics.load(words, 0);
    const counts = { lent: 0, lentBytes: 0, waited: 0, waitedMs: 0, timedOut: 0 };
    return {
        lend(address, length){
            const first = Math.ceil(address / 4096) * 4096;
            const end = Math.floor((address + length) / 4096) * 4096;
            if (end - first < least || placed(first, end - first) < 0)
            {
                return null;
            }
            const number = issued + 1;
            /** @type {HoldUntil} */
            const until = {
                settled: ()=>Atomics.load(words, 0) - number >= 0,
                wait: ()=>{
                    if (until.settled())
                    {
                        return true;
                    }
                    const started = performance.now();
                    counts.waited++;
                    flush();
                    const done = waitUntil(words, number, deadlineOf(FENCE_WAIT_MS));
                    counts.waitedMs += performance.now() - started;
                    counts.timedOut += done ? 0 : 1;
                    return done;
                },
            };
            if (!pages.hold(first, end - first, until))
            {
                return null;
            }
            issued = number;
            counts.lent++;
            counts.lentBytes += end - first;
            return [{ address: first, length: end - first, number }];
        },
        diagnostics: ()=>({ ...counts }),
    };
}

/**
 * Sleeps on the fence until it reaches the number: the played side, another
 * thread, notifies it. What this thread answers is answered meanwhile: the
 * played side may be waiting on the keeper here before it can go on.
 *
 * @param {Int32Array} words @param {number} number @param {number} deadline
 * @returns {boolean}
 */
const waitFence = (words, number, deadline)=>waitAnswering(until=>{
    for (let now = Atomics.load(words, 0); now - number < 0; now = Atomics.load(words, 0))
    {
        if (waitFor(words, 0, now, SLEEPS, until) === 'timed-out')
        {
            return Atomics.load(words, 0) - number >= 0;
        }
    }
    return true;
}, deadline);

/**
 * The played side's end: the program's memory where it lies, and the fence
 * published once a call has read what it was lent.
 *
 * @param {Object} options
 * @param {SharedArrayBuffer} options.fence
 * @param {Uint8Array | (() => Uint8Array)} options.memory  the guest's RAM, or what
 *     answers it as it is now (a memory that grows)
 * @param {number} [options.frames]  the frame table's place in its buffer (`placeOf`)
 * @returns {{ view: (address: number, length: number) => Uint8Array,
 *     played: (number: number) => void }}
 */
export function createFenceReader({ fence, memory, frames = -1 }){
    const words = new Int32Array(fence);
    const ram = typeof memory === 'function' ? memory : ()=>memory;
    return {
        view(address, length){
            const bytes = ram();
            // Where the lender found it whole (`placeOf`): the frame table holds while lent.
            const at = placeOf(bytes, frames, 0, address, length);
            if (at < 0 || at + length > bytes.length)
            {
                throw new Error(`remote: a lend of ${length} bytes at 0x${address.toString(16)}`
                    + ` past the guest's memory (${bytes.length} bytes)`);
            }
            return bytes.subarray(at, at + length);
        },
        played(number){
            if (number - Atomics.load(words, 0) > 0)
            {
                Atomics.store(words, 0, number);
                wake(words, 0, SLEEPS);
            }
        },
    };
}
