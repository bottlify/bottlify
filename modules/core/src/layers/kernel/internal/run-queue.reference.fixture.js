/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The reference of the queue in `sched-rust/lib.rs`, in JavaScript, as the product had it.
 *
 * The threads of a process by what a turn asks of them: who can run, in the queue's order, the
 * most any has had of the processors, and the processors their masks name.
 *
 * A turn costs what the threads that can run cost, however many are blocked or have ended: each
 * list is kept as a thread's record changes (`changed`, from the record's own setters), so a
 * write from outside the scheduler counts too. Every live thread has its place in the order,
 * which one that is suspended keeps; one that has ended is in no list.
 */

import { ThreadState, absolutePriority, pinOf } from './thread-state.js';
import { KeptList } from '../../../system/kept-list.js';

/** Between two places given at the queue's back, for the ones put between them later. */
const STEP = 2 ** 20;

/** The bits an answer's number has, and what it is moved up by to compare two past its end. */
const ANSWERS = 2 ** 30 - 1;
const ANSWERS_UP = 2;

/** Priorities a thread may run at, 0 to 31, and the processors a mask names. */
const LEVELS = 32;
const PROCESSORS = 32;

/**
 * A thread's place: its neighbours in the order, a number that orders any two places, and what
 * its record says, kept so that a turn reads no row of a table for it.
 */
class Place {
    /** @param {any} thread */
    constructor(thread){
        this.thread = thread;
        /** @type {Place | null} */
        this.before = null;
        /** @type {Place | null} */
        this.after = null;
        this.order = 0;
        this.state = thread.state;
        this.held = thread.awaitingHost === true;
        /** Which of the host's answers its last was (`answeredBefore`). */
        this.answered = 0;
        this.suspended = thread.suspendCount > 0;
        this.level = absolutePriority(thread.priority);
        /** @type {number | undefined} */
        this.mask = undefined;
        /** Whether it is in `taking`, in `heldInHost` and in `passedOver`. */
        this.takes = false;
        this.listedHeld = false;
        this.listedPassed = false;
    }
}

/**
 * @param {(thread: any) => Float64Array} rowOf  a thread's times
 * @param {number} had  which of them is the host ms it has had of the processors: compared in
 *     its row, as a fraction a call hands back is a number made at every turn
 */
export function createRunQueue(rowOf, had){
    /** @type {Place | null} */
    let head = null;
    /** @type {Place | null} */
    let tail = null;
    /** Ready or running, and neither suspended nor held in a host call: in order.
     * @type {KeptList<any>} */
    const taking = new KeptList();
    /** Those a host call that has not answered holds. @type {KeptList<any>} */
    const heldInHost = new KeptList();
    /** Resumed and suspended again without a slice between. @type {KeptList<any>} */
    const passedOver = new KeptList();
    /** How many are ready, and how many whose state says so, suspended and held ones too. */
    let ready = 0;
    let standing = 0;
    /** The host's answers so far, in 30 bits. */
    let answers = 0;
    /** @type {Map<number, any>} */
    const byId = new Map();
    /**
     * By priority, the two threads that have had the most: the most any but one thread had.
     * What a thread has had only grows, so two are enough until one of them goes.
     * @type {(any | null)[]}
     */
    const most = new Array(LEVELS).fill(null);
    /** @type {(any | null)[]} */
    const second = new Array(LEVELS).fill(null);
    /** How many live threads' masks name each processor, and how many name it alone. */
    const named = new Int32Array(PROCESSORS);
    const pinned = new Int32Array(PROCESSORS);

    /** @param {Place} place @param {Place | null} next  what it goes before; null, the back */
    const link = (place, next)=>{
        const last = next === null ? tail : next.before;
        place.before = last;
        place.after = next;
        if (last === null)
        {
            head = place;
        }
        else
        {
            last.after = place;
        }
        if (next === null)
        {
            tail = place;
        }
        else
        {
            next.before = place;
        }
        place.order = last === null ? next === null ? 0 : next.order - STEP
            : next === null ? last.order + STEP : last.order + 1;
        if (next !== null && place.order >= next.order)
        {
            // No number left between: all numbered anew, in the order they are in.
            let order = 0;
            for (let at = head; at !== null; at = at.after)
            {
                at.order = order;
                order += STEP;
            }
        }
    };
    /** @param {Place} place */
    const unlink = place=>{
        const { before, after } = place;
        if (before === null)
        {
            head = after;
        }
        else
        {
            before.after = after;
        }
        if (after === null)
        {
            tail = before;
        }
        else
        {
            after.before = before;
        }
    };
    /** Into `taking` at its place. @param {Place} place */
    const enlist = place=>{
        let at = taking.count;
        while (at > 0 && taking.items[at - 1].place.order > place.order)
        {
            at--;
        }
        taking.insert(at, place.thread);
    };
    /** @param {Place} place @param {Place | null} next */
    const move = (place, next)=>{
        unlink(place);
        link(place, next);
        if (place.takes)
        {
            taking.remove(place.thread);
            enlist(place);
        }
    };

    /** @param {any} thread @param {number} level */
    const countHad = (thread, level)=>{
        const first = most[level];
        if (first === thread)
        {
            return;
        }
        const mine = rowOf(thread);
        if (first === null || mine[had] > rowOf(first)[had])
        {
            second[level] = first;
            most[level] = thread;
        }
        else if (second[level] === null || mine[had] > rowOf(second[level])[had])
        {
            second[level] = thread;
        }
    };
    /** One of a priority's two gone, by its end or another priority: looked for anew. @param {any} thread @param {number} level */
    const forgetHad = (thread, level)=>{
        if (most[level] !== thread && second[level] !== thread)
        {
            return;
        }
        most[level] = null;
        second[level] = null;
        for (let at = head; at !== null; at = at.after)
        {
            if (at.level === level && at.thread !== thread)
            {
                countHad(at.thread, level);
            }
        }
    };
    /** @param {number | undefined} mask @param {number} by */
    const countMask = (mask, by)=>{
        if (mask === undefined)
        {
            return;
        }
        for (let index = 0; index < PROCESSORS; index++)
        {
            named[index] += (mask >>> index & 1) * by;
        }
        const pin = pinOf(mask);
        if (pin >= 0)
        {
            pinned[pin] += by;
        }
    };

    /** Its lists, as its record stands now. @param {Place} place */
    const follow = place=>{
        const { thread, state, held, suspended } = place;
        const away = held || suspended;
        const takes = !away && (state === ThreadState.READY || state === ThreadState.RUNNING);
        if (takes !== place.takes)
        {
            place.takes = takes;
            if (takes)
            {
                enlist(place);
            }
            else
            {
                taking.remove(thread);
            }
        }
        if (held !== place.listedHeld)
        {
            place.listedHeld = held;
            if (held)
            {
                heldInHost.push(thread);
            }
            else
            {
                heldInHost.remove(thread);
            }
        }
        const passed = suspended && state === ThreadState.READY && thread.resumedSinceRan === true;
        if (passed !== place.listedPassed)
        {
            place.listedPassed = passed;
            if (passed)
            {
                passedOver.push(thread);
            }
            else
            {
                passedOver.remove(thread);
            }
        }
    };
    /** @param {Place} place @param {number} by */
    const countReady = (place, by)=>{
        if (place.state === ThreadState.READY)
        {
            standing += by;
            ready += place.held || place.suspended ? 0 : by;
        }
    };
    /** @param {any} thread */
    const leave = thread=>{
        const { place } = thread;
        place.held = false;
        place.suspended = false;
        follow(place);
        unlink(place);
        forgetHad(thread, place.level);
        countMask(place.mask, -1);
        byId.delete(thread.id);
        thread.place = null;
    };

    return {
        /** The threads ready or running that no suspension and no host call holds, in order:
         * read in place, and not across a change of any thread. */
        taking: ()=>taking,
        /** Those resumed and suspended again without a slice between.
         */
        passedOver: ()=>passedOver,

        /** Puts a new thread at the back. @param {any} thread */
        join(thread){
            const place = new Place(thread);
            thread.place = place;
            byId.set(thread.id, thread);
            link(place, null);
            countReady(place, 1);
            follow(place);
            countHad(thread, place.level);
            this.changed(thread, 'affinityMask', thread.affinityMask);
        },
        /**
         * A field of a thread's record written; one that joined no queue, or left it, is no
         * matter of it.
         *
         * @param {any} thread @param {string} field @param {any} value
         */
        changed(thread, field, value){
            /** @type {Place | null | undefined} */
            const place = thread.place;
            if (!place)
            {
                return;
            }
            if (field === 'priority')
            {
                const was = place.level;
                place.level = absolutePriority(value);
                if (place.level !== was)
                {
                    forgetHad(thread, was);
                    countHad(thread, place.level);
                }
                return;
            }
            if (field === 'affinityMask')
            {
                countMask(place.mask, -1);
                place.mask = value ?? undefined;
                countMask(place.mask, 1);
                return;
            }
            countReady(place, -1);
            if (field === 'state')
            {
                place.state = value;
            }
            else if (field === 'awaitingHost')
            {
                if (place.held && value !== true)
                {
                    // Kept to what every engine holds without an object.
                    answers = answers + 1 & ANSWERS;
                    place.answered = answers;
                }
                place.held = value === true;
            }
            else
            {
                place.suspended = value > 0;
            }
            if (place.state === ThreadState.TERMINATED)
            {
                leave(thread);
                return;
            }
            countReady(place, 1);
            follow(place);
        },
        /** Whether it was resumed since it last ran, for `passedOver`. @param {any} thread
         * @param {boolean} yes */
        resumed(thread, yes){
            thread.resumedSinceRan = yes;
            if (thread.place)
            {
                follow(thread.place);
            }
        },

        /** How many are ready. */
        ready: ()=>ready,
        /** How many are ready by their state, whatever holds them. */
        standing: ()=>standing,
        /** @param {any} thread */
        isReady: thread=>thread.place !== null && thread.place.takes
            && thread.place.state === ThreadState.READY,
        /** Suspended, or held in a host call. @param {any} thread */
        isAway: thread=>thread.place !== null && (thread.place.held || thread.place.suspended),
        /** Ready or running, and not leaving with the slice it is in. @param {any} thread */
        takesPart: thread=>thread.place !== null && thread.place.takes,
        // What a record says, for a turn: read of the record it is a read of its table's row.
        /** @param {any} thread */
        state: thread=>(thread.place === null ? ThreadState.TERMINATED : thread.place.state),
        /** Whether a host call holds it. @param {any} thread */
        isHeld: thread=>thread.place !== null && thread.place.held,
        /** Whether the host answered `one`'s last call before `other`'s. @param {any} one
         * @param {any} other */
        answeredBefore: (one, other)=>
            one.place.answered - other.place.answered << ANSWERS_UP < 0,
        on: (/** @type {any} */ thread)=>thread.outOn ?? 0,
        puts(/** @type {any} */ thread, /** @type {number} */ index){
            thread.outOn = index;
        },
        /** The processors it may run on; undefined, every one. @param {any} thread
         * @returns {number | undefined} */
        mask: thread=>(thread.place === null ? undefined : thread.place.mask),
        /** The priority it runs at. @param {any} thread */
        level: thread=>thread.place.level,
        /** The live thread of an id, or null. @param {number} id */
        named: id=>byId.get(id) ?? null,

        /** @param {any} thread */
        toBack(thread){
            if (tail !== thread.place)
            {
                move(thread.place, null);
            }
        },
        /** Behind the ones back from a wait at the queue's front, before every other. @param {any} thread */
        toFront(thread){
            let next = /** @type {Place} */ (/** @type {unknown} */ (head));
            while (next !== thread.place && next.thread.rejoined)
            {
                next = /** @type {Place} */ (next.after);
            }
            if (next !== thread.place)
            {
                move(thread.place, next);
            }
        },

        /** What a thread has had has grown. @param {any} thread */
        hadMore(thread){
            if (thread.place)
            {
                countHad(thread, thread.place.level);
            }
        },
        /**
         * The live thread of a priority or above, other than `thread`, that has had the most;
         * null where there is none that had any.
         * @param {any} thread @param {number} level
         */
        hadMost(thread, level){
            let ms = 0;
            let found = null;
            for (let at = level; at < LEVELS; at++)
            {
                const by = most[at] === thread ? second[at] : most[at];
                const its = by === null ? null : rowOf(by);
                if (its !== null && its[had] > ms)
                {
                    ms = its[had];
                    found = by;
                }
            }
            return found;
        },
        /** Whether a thread's host call, still to answer, owes it the processor. */
        continuesLate(){
            for (let at = 0; at < heldInHost.count; at++)
            {
                if (heldInHost.items[at].hostContinues)
                {
                    return true;
                }
            }
            return false;
        },
        /** How many live threads' masks name a processor. @param {number} index */
        naming: index=>named[index],
        /** How many name it and no other. @param {number} index */
        pinnedTo: index=>pinned[index],

        /** Forgets every thread. */
        dispose(){
            for (let at = head; at !== null; at = at.after)
            {
                at.thread.place = null;
            }
            head = null;
            tail = null;
            taking.clear();
            heldInHost.clear();
            passedOver.clear();
            byId.clear();
            most.fill(null);
            second.fill(null);
            named.fill(0);
            pinned.fill(0);
            ready = 0;
            standing = 0;
        },
    };
}

/** @typedef {ReturnType<typeof createRunQueue>} RunQueue */
