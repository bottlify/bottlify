/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run queue as it was: every thread ever made in one list, walked at each question. What
 * `run-queue.js` answers is held to this, by whole schedulers run on both. Of the order it
 * keeps, one thing differs from then: a thread that ended is taken out of the list, where it
 * stood in the way of those coming back to the front (`toFront`). And one is new: whose call
 * the host answered first (`answeredBefore`).
 */

import { KeptList } from '../../../system/kept-list.js';
import { ThreadState, absolutePriority, pinOf } from './thread-state.js';

/** @param {any[]} threads @returns {KeptList<any>} */
const listOf = threads=>{
    const list = new KeptList();
    threads.forEach(thread=>list.push(thread));
    return list;
};

/** @param {(thread: any) => Float64Array} rowOf @param {number} had
 * @returns {import('./run-queue.reference.fixture.js').RunQueue} */
export function createWalkedQueue(rowOf, had){
    /** @type {any[]} */
    const threads = [];
    /** Those the host has not answered, and the others by when it last did. @type {Set<any>} */
    const asking = new Set();
    /** @type {any[]} */
    const answered = [];
    const live = ()=>threads.filter(thread=>thread.state !== ThreadState.TERMINATED);
    /** @param {any} thread */
    const isAway = thread=>thread.awaitingHost === true || thread.suspendCount > 0;
    /** @param {any} thread */
    const isReady = thread=>thread.state === ThreadState.READY && !isAway(thread);
    /** @param {any} thread */
    const takesPart = thread=>(thread.state === ThreadState.RUNNING
        || thread.state === ThreadState.READY) && !isAway(thread);
    /** @param {any} thread @param {number} to */
    const moveTo = (thread, to)=>{
        threads.splice(threads.indexOf(thread), 1);
        threads.splice(to, 0, thread);
    };
    const swept = ()=>{
        for (const thread of threads.filter(one=>one.state === ThreadState.TERMINATED))
        {
            threads.splice(threads.indexOf(thread), 1);
        }
        return threads;
    };
    return {
        taking(){ return listOf(threads.filter(takesPart)); },
        passedOver(){
            return listOf(threads.filter(thread=>thread.resumedSinceRan === true
                && thread.suspendCount > 0 && thread.state === ThreadState.READY));
        },
        join(thread){ threads.push(thread); },
        changed(thread, field, value){
            if (field !== 'awaitingHost' || (value === true) === asking.has(thread))
            {
                return;
            }
            if (value === true)
            {
                asking.add(thread);
                return;
            }
            asking.delete(thread);
            answered.splice(0, answered.length, ...answered.filter(one=>one !== thread), thread);
        },
        resumed(thread, yes){ thread.resumedSinceRan = yes; },
        ready: ()=>threads.filter(isReady).length,
        standing: ()=>threads.filter(thread=>thread.state === ThreadState.READY).length,
        isReady,
        isAway: thread=>thread.state !== ThreadState.TERMINATED && isAway(thread),
        takesPart,
        state: thread=>thread.state,
        isHeld: thread=>thread.state !== ThreadState.TERMINATED && thread.awaitingHost === true,
        answeredBefore: (one, other)=>answered.indexOf(one) < answered.indexOf(other),
        on: (/** @type {any} */ thread)=>thread.outOn ?? 0,
        puts(/** @type {any} */ thread, /** @type {number} */ index){
            thread.outOn = index;
        },
        mask: thread=>(thread.state === ThreadState.TERMINATED ? undefined : thread.affinityMask),
        level: thread=>absolutePriority(thread.priority),
        named: id=>live().find(thread=>thread.id === id) ?? null,
        toBack: thread=>moveTo(thread, swept().length - 1),
        toFront(thread){
            const from = swept().indexOf(thread);
            let at = 0;
            while (at < from && threads[at].rejoined)
            {
                at++;
            }
            moveTo(thread, at);
        },
        hadMore(){},
        hadMost: (thread, level)=>live().filter(other=>other !== thread
            && absolutePriority(other.priority) >= level && rowOf(other)[had] > 0)
            .reduce((most, other)=>(most !== null && rowOf(most)[had] >= rowOf(other)[had]
                ? most : other), /** @type {any} */ (null)),
        continuesLate: ()=>live().some(thread=>thread.hostContinues && thread.awaitingHost),
        naming: index=>live().filter(({ affinityMask: mask })=>mask !== undefined
            && (mask >>> index & 1) === 1).length,
        pinnedTo: index=>live().filter(thread=>pinOf(thread.affinityMask) === index).length,
        dispose(){ threads.length = 0; },
    };
}
