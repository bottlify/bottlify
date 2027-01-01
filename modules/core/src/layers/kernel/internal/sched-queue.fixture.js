/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run queue of `sched-rust` behind the interface of `run-queue.js`, for the gate that holds
 * the one to the other: threads are objects here and places there, and its lists are read out as
 * lists of threads after every change. Nothing of the product's takes it so.
 */

import { ThreadState, absolutePriority } from './thread-state.js';
import { FLAG, HEAD, NEXT, PLACE, schedKernelOf } from './sched-kernel.js';
import { KeptList } from '../../../system/kept-list.js';

const STATES = [ThreadState.READY, ThreadState.RUNNING, ThreadState.BLOCKED,
    ThreadState.TERMINATED];
/** Fields of a thread's own that the queue reads, and their flags. */
const TOLD = { rejoined: FLAG.REJOINED, hostContinues: FLAG.CONTINUES };

/**
 * @param {{ memory: WebAssembly.Memory, place: (bytes: number) => number,
 *     give: (at: number) => void }} run
 * @returns {typeof import('./run-queue.js').createRunQueue}
 */
export const rustQueueOver = run=>(rowOf, had)=>{
    const { memory } = run;
    const kernel = schedKernelOf(memory);
    const words = ()=>new Uint32Array(memory.buffer);
    /** Where the run placed each. @type {Map<number, number>} */
    const given = new Map();
    const placed = (/** @type {number} */ count)=>{
        const at = run.place(count * 4 + 8);
        const word = Math.ceil(at / 8) * 2;
        words().fill(0, word, word + count);
        given.set(word, at);
        return word;
    };
    const head = placed(HEAD.WORDS);
    /** @type {Map<number, any>} */
    const threads = new Map();
    /** @type {Map<number, any>} */
    const byId = new Map();
    const [taking, passedOver] = [new KeptList(), new KeptList()];
    /** @param {KeptList<any>} list @param {number} ends @param {number} next */
    const readOut = (list, ends, next)=>{
        const at = words();
        list.clear();
        for (let place = at[head + ends]; place !== 0; place = at[place + next])
        {
            list.push(threads.get(place));
        }
    };
    const told = ()=>{
        readOut(taking, HEAD.TAKING, NEXT.TAKING);
        readOut(passedOver, HEAD.PASSED, NEXT.PASSED);
    };
    const flags = (/** @type {any} */ thread)=>words()[thread.place + PLACE.FLAGS];
    const stateOf = (/** @type {any} */ thread)=>(thread.place === null ? ThreadState.TERMINATED
        : STATES[words()[thread.place + PLACE.STATE]]);
    const has = (/** @type {any} */ thread, /** @type {number} */ flag)=>thread.place !== null
        && (flags(thread) & flag) !== 0;
    const FIELDS = ['state', 'awaitingHost', 'suspendCount'];
    return /** @type {any} */ ({
        taking, passedOver,
        join(/** @type {any} */ thread){
            const place = placed(PLACE.WORDS);
            const at = words();
            at[place + PLACE.STATE] = STATES.indexOf(thread.state);
            at[place + PLACE.FLAGS] = (thread.awaitingHost === true ? FLAG.HELD : 0)
                | (thread.suspendCount > 0 ? FLAG.SUSPENDED : 0);
            at[place + PLACE.LEVEL] = absolutePriority(thread.priority);
            at[place + PLACE.HAD] = (rowOf(thread).byteOffset + had * 8) / 4;
            threads.set(place, thread);
            byId.set(thread.id, thread);
            thread.place = place;
            kernel.join(head, place);
            const { affinityMask = undefined } = thread;
            kernel.mask(head, place, affinityMask === undefined || affinityMask === null ? 0 : 1,
                affinityMask ?? 0);
            for (const [field, flag] of Object.entries(TOLD))
            {
                let value = thread[field];
                Object.defineProperty(thread, field, { configurable: true, get: ()=>value,
                    set(to){
                        value = to;
                        thread.place === place && kernel.flag(head, place, flag, to ? 1 : 0);
                    } });
                thread[field] = value;
            }
            told();
        },
        changed(/** @type {any} */ thread, /** @type {string} */ field, /** @type {any} */ value){
            const { place } = thread;
            if (!place)
            {
                return;
            }
            if (field === 'priority')
            {
                kernel.level(head, place, absolutePriority(value));
            }
            else if (field === 'affinityMask')
            {
                kernel.mask(head, place, value === undefined || value === null ? 0 : 1, value ?? 0);
            }
            else if (kernel.changed(head, place, FIELDS.indexOf(field), field === 'state'
                ? STATES.indexOf(value) : field === 'awaitingHost' ? Number(value === true)
                    : Number(value > 0)) === 1)
            {
                threads.delete(place);
                byId.delete(thread.id);
                thread.place = null;
                run.give(/** @type {number} */ (given.get(place)));
                given.delete(place);
            }
            told();
        },
        resumed(/** @type {any} */ thread, /** @type {boolean} */ yes){
            thread.place && kernel.flag(head, thread.place, FLAG.RESUMED, yes ? 1 : 0);
            told();
        },
        ready: ()=>words()[head + HEAD.READY],
        standing: ()=>words()[head + HEAD.STANDING],
        isReady: (/** @type {any} */ thread)=>has(thread, FLAG.TAKES)
            && stateOf(thread) === ThreadState.READY,
        isAway: (/** @type {any} */ thread)=>has(thread, FLAG.HELD | FLAG.SUSPENDED),
        takesPart: (/** @type {any} */ thread)=>has(thread, FLAG.TAKES),
        state: stateOf,
        isHeld: (/** @type {any} */ thread)=>has(thread, FLAG.HELD),
        answeredBefore: (/** @type {any} */ one, /** @type {any} */ other)=>
            kernel.answered_before(one.place, other.place) === 1,
        mask: (/** @type {any} */ thread)=>(has(thread, FLAG.MASKED)
            ? words()[thread.place + PLACE.MASK] : undefined),
        level: (/** @type {any} */ thread)=>words()[thread.place + PLACE.LEVEL],
        named: (/** @type {number} */ id)=>byId.get(id) ?? null,
        toBack(/** @type {any} */ thread){
            kernel.to_back(head, thread.place);
            told();
        },
        toFront(/** @type {any} */ thread){
            kernel.to_front(head, thread.place);
            told();
        },
        hadMore: (/** @type {any} */ thread)=>thread.place
            && kernel.had_more(head, thread.place),
        hadMost: (/** @type {any} */ thread, /** @type {number} */ level)=>
            threads.get(kernel.had_most(head, thread.place ?? 0, level)) ?? null,
        continuesLate: ()=>kernel.continues_late(head) === 1,
        naming: (/** @type {number} */ index)=>words()[head + HEAD.NAMED + index],
        pinnedTo: (/** @type {number} */ index)=>words()[head + HEAD.PINNED + index],
        clear(){
            threads.forEach((thread, place)=>{
                thread.place = null;
                run.give(/** @type {number} */ (given.get(place)));
                given.delete(place);
            });
            threads.clear();
            byId.clear();
            words().fill(0, head, head + HEAD.WORDS);
            told();
        },
    });
};
