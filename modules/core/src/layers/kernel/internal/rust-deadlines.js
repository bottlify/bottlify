/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Deadlines (`system/deadlines.js`) in the run's memory, kept by the scheduler's Rust
 * (`sched-rust/lib.rs`), which can ask them itself: a scheduler's own, its threads' waits and its
 * timers.
 */

import { bufferReaching } from '@bottlify/cellar';
import { closedKernel, schedKernelOf } from './sched-kernel.js';

/** By word of the place: how many are scheduled, and where the due times begin (`lib.rs`). */
const [SIZE, DUES, WORDS_AN_ID] = [0, 8, 8];
/** An id's place in the heap is below this. */
const SCHEDULED = 0xfffffffd;

/**
 * @param {import('../../../system/slot-rows.js').Run} run
 * @param {number} [capacity]  how many ids there is room for at first
 * @returns {import('../../../system/deadlines.js').Deadlines & { dispose: () => void,
 *     place: () => number }}
 */
export function createRustDeadlines(run, capacity = 8){
    const { memory } = run;
    let kernel = schedKernelOf(memory);
    let room = 0;
    let at = 0;
    /** The place by words and by numbers of 64 bits, and its word in the memory. */
    /** @type {Uint32Array} */
    let words = new Uint32Array(0);
    /** @type {Float64Array} */
    let numbers = new Float64Array(0);
    let of = 0;
    /** A place for `count` ids, with what was in the one before. @param {number} count */
    const open = count=>{
        const before = { at, of, room };
        const length = DUES + WORDS_AN_ID * count;
        at = run.place(length * 4, { name: 'due' });
        const buffer = bufferReaching(memory, at + length * 4);
        words = new Uint32Array(buffer, at, length).fill(0);
        numbers = new Float64Array(buffer, at, length / 2);
        of = at / 4;
        room = count;
        kernel.due_open(of, count);
        if (before.room > 0)
        {
            kernel.due_grown(before.of, of);
            run.give(before.at);
        }
    };
    open(capacity);

    /** @param {number} answer @param {number} id */
    const held = (answer, id)=>{
        if (answer < 0)
        {
            throw new RangeError(`deadline id ${id} is not claimed`);
        }
    };
    /** @param {number} id */
    const has = id=>id >= 0 && id < room && words[DUES + room * 5 + id] < SCHEDULED;
    let visiting = false;
    return {
        /** Where they lie, by word, till there is room for more. */
        place: ()=>of,
        claim(){
            const id = kernel.due_claim(of);
            if (id >= 0)
            {
                return id;
            }
            open(room * 2);
            return kernel.due_claim(of);
        },
        release: id=>held(kernel.due_release(of, id), id),
        add: (due, id)=>held(kernel.due_set(of, id, due, 0), id),
        move: (id, due)=>held(kernel.due_set(of, id, due, 1), id),
        remove: id=>held(kernel.due_remove(of, id), id),
        has,
        due: id=>(has(id) ? numbers[DUES / 2 + id] : Infinity),
        first: ()=>(words[SIZE] > 0 ? words[DUES + room * 4] : -1),
        soonest: ()=>(words[SIZE] > 0 ? numbers[DUES / 2 + words[DUES + room * 4]] : Infinity),
        takeDue(now, visit){
            if (visiting)
            {
                throw new Error('takeDue called from inside its own visit');
            }
            if (words[SIZE] === 0 || numbers[DUES / 2 + words[DUES + room * 4]] > now)
            {
                return;
            }
            const count = kernel.due_taken(of, now);
            visiting = true;
            let next = 0;
            try
            {
                while (next < count)
                {
                    const id = kernel.due_visit(of, next++);
                    if (id >= 0 && visit(id, numbers[DUES / 2 + id]) === true)
                    {
                        break;
                    }
                }
            }
            finally
            {
                visiting = false;
                // What a stop or a throw left unvisited goes back as it was.
                next < count && kernel.due_back(of, next, count);
            }
        },
        size: ()=>words[SIZE],
        dispose(){
            if (room === 0)
            {
                return;
            }
            run.give(at);
            // Who asks late is answered of none, and writes nothing of who has the place now.
            kernel = closedKernel(kernel);
            words = new Uint32Array(DUES); // cold: it ends.
            room = 0;
        },
    };
}
