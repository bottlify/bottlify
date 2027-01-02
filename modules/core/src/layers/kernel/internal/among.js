/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which of a process's threads goes to which of its executors, decided in Rust
 * (`sched-rust/among.rs`). What that goes by and answers is one block of the run's memory: here is
 * what tells it the executors and reads the answer as threads.
 */

import { AMONG, HOW, ROW } from './sched-kernel.js';
import { UPTIME_MS } from '../../../system/guest-time.js';

/** As many as there are bits for. */
const EXECUTORS = 32;
/** A thread the block named that has given its place up. */
const GONE = 0xffffffff;

/**
 * @typedef {object} Executors  The process's, as the cpu layer has them.
 * @property {() => any[]} open  those open beside this one, by number
 * @property {() => number} processors  how many there can be, this one counted
 * @property {(index: number) => boolean} canOpen  whether one opens, or is opening, once asked for
 * @property {() => number} wall  the host's time as last read: a choice follows a reading
 * @property {boolean} byNeed  whether one is asked for by need (`executor-need.js`)
 * @property {string | null} [placement]  how threads are placed (`createScheduler`)
 */

/**
 * @param {{ executors: Executors, kernel: () => import('./sched-kernel.js').SchedKernel,
 *     placed: (words: number) => Uint32Array, head: number, clock: Float64Array,
 *     numbers: (thread: any) => Float64Array, threadAt: (place: number) => any,
 *     release: () => void }} how  the rest as `createScheduling` has them
 */
export function createAmong(how){
    const { executors, kernel, placed, head, clock, numbers, threadAt, release } = how;
    let words = placed(AMONG.WORDS);
    const block = words.byteOffset / 4;
    let fractions = new Float64Array(words.buffer, words.byteOffset, AMONG.WORDS / 2);
    const beside = executors.placement === 'beside';
    const standing = (executors.placement === 'concentrate' ? HOW.CONCENTRATED : 0)
        | (beside ? HOW.BESIDE : 0) | (executors.byNeed ? HOW.BY_NEED : 0);
    words[AMONG.HOW] = standing;
    words[AMONG.PROCESSORS] = Math.min(executors.processors(), EXECUTORS);
    fractions[AMONG.IDLE_SINCE / 2] = -1;
    for (let index = 0; index < EXECUTORS; index++)
    {
        words[AMONG.PLAYED + index] = index;
    }

    /** @param {any[]} open */
    const tellOpen = open=>{
        let are = 0;
        let free = 0;
        let asleep = 0;
        for (let at = 0; at < open.length; at++)
        {
            const bit = 1 << open[at].index;
            are |= bit;
            free |= open[at].busy() ? 0 : bit;
            asleep |= open[at].asleep?.() === true ? bit : 0;
        }
        words[AMONG.OPEN] = are;
        words[AMONG.FREE] = free;
        words[AMONG.ASLEEP] = asleep;
    };
    /** For a rule asked between choices: where each goes beside, whether one is open has a say. */
    const tellBeside = ()=>{
        if (beside)
        {
            tellOpen(executors.open());
        }
    };
    /** @param {number} place @returns {any | null} */
    const named = place=>(place === 0 || place === GONE ? null : threadAt(place));

    return {
        /**
         * What a choice goes by that changes by the turn. @param {any[]} open
         * @param {boolean} wants  by need, one more is wanted
         */
        tell(open, wants){
            tellOpen(open);
            fractions[AMONG.WALL / 2] = executors.wall();
            words[AMONG.HOW] = standing | (wants ? HOW.WANTS : 0);
            let canOpen = 0;
            for (let index = 1; index < words[AMONG.PROCESSORS]; index++)
            {
                if ((words[AMONG.OPEN] >>> index & 1) === 0 && executors.canOpen(index))
                {
                    canOpen |= 1 << index;
                }
            }
            words[AMONG.CAN_OPEN] = canOpen;
        },
        /** The turn's: the thread for this executor or null; the rest is read below. */
        decide(){
            const here = named(kernel().among(head, block, clock[UPTIME_MS]));
            release();
            return here;
        },
        /** The same while this executor is the only one open. */
        alone(){
            const here = named(kernel().alone(head, block, clock[UPTIME_MS]));
            release();
            return here;
        },
        /** How many `decide` sends, and each: to which executor, and who. */
        sent: ()=>words[AMONG.COUNT],
        /** @param {number} at */
        sentTo: at=>words[AMONG.SENT + at * 2],
        /** @param {number} at */
        sentWho: at=>threadAt(words[AMONG.SENT + at * 2 + 1]),
        /** Whether the others' threads are called back. */
        recalls: ()=>words[AMONG.RECALL] === 1,
        /** Who is let go on past its slice (`GO_ON`). */
        goOn: ()=>words[AMONG.GO_ON],
        /** Whether a ready thread was left for the executor its mask names to open. */
        isAwaiting: ()=>words[AMONG.AWAITING] === 1,
        /** No choice was made yet in this turn. */
        begins(){
            words[AMONG.AWAITING] = 0;
        },
        /** The executors to ask for, a bit each, told once. @param {boolean} pinned  those a
         * mask alone names */
        asks(pinned){
            const at = pinned ? AMONG.ASKS_PINNED : AMONG.ASKS;
            const asked = words[at];
            words[at] = 0;
            return asked;
        },

        /** Whether its mask lets `thread` run on an executor: one that ended has none, and its
         * place may be another's. @param {any} thread @param {number} index */
        allowed(thread, index){
            tellBeside();
            return !thread.seat.live || kernel().may_run(block, thread.seat.place, index) === 1;
        },
        /** Whether `thread` runs on this executor and no other: one that ended could have run on
         * any. @param {any} thread */
        kept(thread){
            if (!thread.seat.live)
            {
                return false;
            }
            tellBeside();
            if (numbers(thread)[ROW.coupled] !== 0)
            {
                fractions[AMONG.WALL / 2] = executors.wall();
            }
            return kernel().stays_here(block, thread.seat.place) === 1;
        },
        /** Whether `thread` waits for `visitor` to leave this executor. @param {any} thread
         * @param {any} visitor */
        waitsHere(thread, visitor){
            tellBeside();
            return kernel().waits_for(block, thread.seat.place, visitor.seat.place) === 1;
        },
        /** Where the turn's words lie, as the turn was told. */
        block: ()=>block,
        /** Who is open is told anew, where that has a say in who stays on this executor. */
        looks: tellBeside,
        /** The one that does, or null. */
        staying: ()=>named(words[AMONG.STAYING]),
        nobodyStays(){
            words[AMONG.STAYING] = 0;
        },
        /** The idle executor one just woken starts on, 0 for none. @param {any} thread */
        startsOn: thread=>kernel().starts_on(head, block, thread.seat.place),
        /** A run of it elsewhere ended. @param {any} thread
         * @param {boolean} turns  this executor and it took turns */
        tookTurns: (thread, turns)=>
            kernel().took_turns(thread.seat.place, turns ? 1 : 0, executors.wall()),

        /** Which processor each plays. @param {number} index */
        playedBy: index=>words[AMONG.PLAYED + index],
        /** @param {number} index @param {number} processor */
        plays(index, processor){
            words[AMONG.PLAYED + index] = processor;
        },
        /** The executor a processor is to be traded with takes nothing new.
         * @param {number} index  -1 for none */
        trades(index){
            words[AMONG.TRADE] = index + 1;
        },
        /** The thread that lives on executor `index`. @param {any | null} thread
         * @param {number} index */
        lives(thread, index){
            words[AMONG.DWELLER] = thread === null ? 0 : thread.seat.place;
            words[AMONG.DWELLS_ON] = index;
        },
        /** Who is out on executor `index`. @param {number} index @param {any | null} thread */
        isOut(index, thread){
            words[AMONG.OUT + index] = thread === null ? 0 : thread.seat.place;
        },
        /** A place is given up: another may have it next. @param {number} place */
        leaves(place){
            for (const at of [AMONG.DWELLER, AMONG.STAYING])
            {
                words[at] = words[at] === place ? GONE : words[at];
            }
        },
        /** The run has the block back: what is asked late is answered of its own. */
        close(){
            words = new Uint32Array(AMONG.WORDS); // cold: it ends.
            fractions = new Float64Array(words.buffer); // cold: with it.
        },
    };
}

/** @typedef {ReturnType<typeof createAmong>} Among */
