/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The second executor of `heap-kernel.itest.js`: the guest's routines (`heapAllocCode`,
 * `heapFreeCode`) as they are, step by step, on a thread of its own - the lock by an exchange,
 * a cell off the cache or onto it, the lock let go - and what they hand to the host asked of the
 * main thread by words. Every cell it is given it marks as its own, and says so where it was
 * another's.
 */

import { workerData } from 'node:worker_threads';
import { bufferReaching } from '@bottlify/cellar';
import { CACHE, CONTROL, RECORD, SLAB_SHIFT } from './guest-heap.js';
import { ARENA_AT, BASE, SIZE, placeOf } from './heap-world.fixture.js';

const { memory, marks, asks, hcb, placement, seed, turns } = workerData;
const { dirBase, directory, classMap } = placement;
const buffer = bufferReaching(memory, ARENA_AT + SIZE);
const words = new Int32Array(buffer);
const halves = new Uint16Array(buffer);
const bytes = new Uint8Array(buffer);
const mark = new Uint8Array(marks);
const ask = new Int32Array(asks);
let state = seed;
/** @param {number} n */
const pick = n=>{
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * n);
};
/** The host's answer. @param {number} what  1 a block, 2 one back, 3 over @param {number} value */
const host = (what, value)=>{
    ask[1] = value;
    Atomics.store(ask, 0, what);
    Atomics.notify(ask, 0);
    while (Atomics.load(ask, 0) === what)
    {
        Atomics.wait(ask, 0, what);
    }
    return ask[2] >>> 0;
};
const LOCK = placeOf(hcb) / 4;
/** Runs `inside` with the lock, or answers 0: it is taken. @param {() => number} inside */
const locked = inside=>{
    if (Atomics.exchange(words, LOCK, 1) !== 0)
    {
        return 0;
    }
    const answer = inside();
    Atomics.and(words, LOCK, 0);
    return answer;
};
/** @param {number} size */
const areaOf = size=>placeOf(hcb + CONTROL.CLASSES
    + (bytes[placeOf(classMap) + (size + 7 >>> 3)] << CONTROL.CLASS_SHIFT)) / 4;
/** The address of a cell's word, by the directory and the slab's record as the routine finds it:
 * another record's once the slab went back and came again. @param {number} at */
const slotOf = at=>{
    const record = words[placeOf(directory + (at - dirBase >>> SLAB_SHIFT) * 4) / 4] >>> 0;
    const field = (/** @type {number} */ offset)=>words[placeOf(record + offset) / 4] >>> 0;
    return record + RECORD.SIZES + (at - field(RECORD.BASE)) / field(RECORD.CELL) * 2;
};
/** @type {{ at: number, size: number }[]} */
const live = [];
function play(){
    for (let turn = 0; turn < turns; turn++)
    {
        if (live.length < 40 || pick(100) < (turn % 4000 < 2000 ? 65 : 35))
        {
            const size = [16, 16, 64, 200, 1000][pick(5)];
            const area = areaOf(size);
            const at = locked(()=>{
                const count = words[area] - 1;
                if (count < 0)
                {
                    return 0;
                }
                words[area] = count;
                const cell = words[area + 2 + count * 2] >>> 0;
                const slot = words[area + 3 + count * 2] >>> 0;
                halves[placeOf(slot) / 2] = size + 1;
                return cell;
            }) || host(1, size);
            if (at === 0 || Atomics.exchange(mark, (at - BASE) / 8, 1) !== 0)
            {
                ask[3] = at === 0 ? 1 : 2;
                break;
            }
            live.push({ at, size });
        }
        else
        {
            const [{ at, size }] = live.splice(pick(live.length), 1);
            Atomics.store(mark, (at - BASE) / 8, 0);
            const area = areaOf(size);
            const slot = slotOf(at);
            const done = locked(()=>{
                const count = words[area];
                if (count >= CACHE)
                {
                    return 0;
                }
                halves[placeOf(slot) / 2] = 0;
                words[area + 2 + count * 2] = at;
                words[area + 3 + count * 2] = slot;
                words[area] = count + 1;
                return 1;
            });
            if (done === 0 && host(2, at) !== 1)
            {
                ask[3] = 3;
                break;
            }
        }
    }
}
play();
host(3, 0);
