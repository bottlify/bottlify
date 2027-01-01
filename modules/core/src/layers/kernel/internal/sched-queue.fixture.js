/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The parts of `sched-rust` behind the interfaces of `run-queue.js`, `turn-choice.js` and
 * `slice-account.js`, for the gate that holds them together: threads are objects here and places
 * there, and the lists are read out as lists of threads after every change. Nothing of the
 * product's takes it so.
 */

import { ThreadState, absolutePriority } from './thread-state.js';
import { CHOICE, FLAG, HEAD, NEXT, PLACE, ROW, schedKernelOf } from './sched-kernel.js';
import assert from 'node:assert/strict';
import { CLEAR, SOLO_CLEAR_MS } from './slice-account.js';
import { UPTIME_MS } from '../../../system/guest-time.js';
import { KeptList } from '../../../system/kept-list.js';

const STATES = [ThreadState.READY, ThreadState.RUNNING, ThreadState.BLOCKED,
    ThreadState.TERMINATED];
/** Fields of a thread that are flags of its place. */
const TOLD = { rejoined: FLAG.REJOINED, hostContinues: FLAG.CONTINUES, away: FLAG.AWAY,
    gaveTurn: FLAG.GAVE_TURN, takesTurn: FLAG.TAKES_TURN, boosted: FLAG.BOOSTED };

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
    /** What the places given back said last, for the report. @type {WeakMap<any, Uint32Array>} */
    const lastOf = new WeakMap();
    /** A word of a thread's place, given back or not. @param {any} thread @param {number} at */
    const said = (thread, at)=>(thread.stood === 0
        ? /** @type {Uint32Array} */ (lastOf.get(thread))[at] : words()[thread.stood + at]);
    /** Those that ended since the last choice. @type {any[]} */
    const ended = [];
    /** A place is read till the choice after its thread's end, and written till its slice's. */
    const release = ()=>{
        for (const thread of ended.splice(0))
        {
            if (said(thread, PLACE.FLAGS) & FLAG.ON_SLICE)
            {
                ended.push(thread);
                continue;
            }
            lastOf.set(thread, words().slice(thread.stood, thread.stood + PLACE.WORDS));
            run.give(/** @type {number} */ (given.get(thread.stood)));
            given.delete(thread.stood);
            threads.delete(thread.stood);
            thread.stood = 0;
        }
    };
    const FIELDS = ['state', 'awaitingHost', 'suspendCount'];
    return /** @type {any} */ ({
        taking, passedOver,
        rust: { kernel, head, words, threads, told, release },
        join(/** @type {any} */ thread){
            const place = placed(PLACE.WORDS);
            const at = words();
            at[place + PLACE.STATE] = STATES.indexOf(thread.state);
            at[place + PLACE.FLAGS] = (thread.awaitingHost === true ? FLAG.HELD : 0)
                | (thread.suspendCount > 0 ? FLAG.SUSPENDED : 0);
            at[place + PLACE.LEVEL] = absolutePriority(thread.priority);
            assert.equal(had, ROW.HAD);
            at[place + PLACE.ROW] = rowOf(thread).byteOffset / 4;
            thread.stood = place;
            threads.set(place, thread);
            byId.set(thread.id, thread);
            thread.place = place;
            kernel.join(head, place);
            const { affinityMask = undefined } = thread;
            kernel.mask(head, place, affinityMask === undefined || affinityMask === null ? 0 : 1,
                affinityMask ?? 0);
            for (const [field, flag] of Object.entries(TOLD))
            {
                const was = thread[field];
                Object.defineProperty(thread, field, {
                    get: ()=>(said(thread, PLACE.FLAGS) & flag) !== 0,
                    set(to){
                        assert.notEqual(thread.stood, 0, 'its place is given back');
                        kernel.flag(head, place, flag, to ? 1 : 0);
                    } });
                thread[field] = was;
            }
            Object.defineProperty(thread, 'boosts', {
                get: ()=>said(thread, PLACE.BOOSTS) });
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
                ended.push(thread);
                byId.delete(thread.id);
                thread.place = null;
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
                thread.stood = 0;
                run.give(/** @type {number} */ (given.get(place)));
                given.delete(place);
            });
            threads.clear();
            ended.length = 0;
            byId.clear();
            words().fill(0, head, head + HEAD.WORDS);
            told();
        },
    });
};

/** The choice over such a queue. @type {typeof import('./turn-choice.js').createTurnChoice} */
export const rustChoice = ({ queue, clock, columns, starvation, quantumMs, leadMs, boostMs })=>{
    const { kernel, head, words, threads, told, release } = /** @type {any} */ (queue).rust;
    assert.deepEqual(columns, { had: ROW.HAD, used: ROW.USED, readySince: ROW.READY_SINCE });
    const numbers = ()=>new Float64Array(words().buffer);
    const settings = { STARVATION: starvation, QUANTUM_MS: quantumMs, LEAD_MS: leadMs,
        BOOST_MS: boostMs };
    for (const [name, value] of Object.entries(settings))
    {
        numbers()[(head + CHOICE[/** @type {keyof typeof settings} */ (name)]) / 2] = value;
    }
    const count = (/** @type {keyof typeof CHOICE} */ name)=>words()[head + CHOICE[name]];
    /** @param {'give_way' | 'begins' | 'rejoin'} entry */
    const of = entry=>(/** @type {any} */ thread)=>{
        kernel[entry](head, thread.stood);
        told();
    };
    return {
        pick(candidates){
            candidates.forEach(thread=>kernel.flag(head, thread.stood, FLAG.OFFERED, 1));
            const next = threads.get(kernel.pick(head, clock[UPTIME_MS]));
            assert.ok(candidates.includes(next));
            candidates.forEach(thread=>kernel.flag(head, thread.stood, FLAG.OFFERED, 0));
            release();
            return next;
        },
        giveWay: of('give_way'), begins: of('begins'), rejoin: of('rejoin'),
        settle(){
            kernel.settle(head);
            told();
        },
        ran: (thread, held)=>kernel.ran(head, thread.stood, held),
        isRaised: thread=>words()[head + HEAD.RAISED] === thread.stood,
        outranked: thread=>kernel.outranked(head, thread.stood, clock[UPTIME_MS]) === 1,
        boosts: ()=>count('BOOSTS'),
        hostTurns: ()=>({ continued: count('CONTINUED'), outranked: count('OUTRANKED'),
            starved: count('STARVED'), late: count('LATE') }),
        raises: ()=>({ ms: numbers()[(head + CHOICE.RAISED_MS) / 2], used: count('USED'),
            waited: count('WAITED'), replaced: count('REPLACED') }),
    };
};

/** The slices of such a queue.
 * @type {typeof import('./slice-account.js').createSliceAccount} */
export const rustSlices = ({ queue, columns, quantum, soloQuantum, turnMs })=>{
    const { kernel, head, words, told } = /** @type {any} */ (queue).rust;
    assert.deepEqual(columns, { used: ROW.USED, sinceWait: ROW.SINCE_WAIT,
        betweenWaits: ROW.BETWEEN_WAITS, rate: ROW.RATE, cpu: ROW.CPU, crossed: ROW.CROSSED,
        retired: ROW.RETIRED, elsewhere: ROW.ELSEWHERE, had: ROW.HAD, lastRan: ROW.LAST_RAN });
    const settings = { QUANTUM: quantum, SOLO_QUANTUM: soloQuantum, TURN_MS: turnMs };
    const numbers = new Float64Array(words().buffer);
    for (const [name, value] of Object.entries(settings))
    {
        numbers[(head + CHOICE[/** @type {keyof typeof settings} */ (name)]) / 2] = value;
    }
    const of = numbers.subarray((head + CHOICE.SLICE) / 2, (head + CHOICE.SLICE) / 2 + 4);
    return {
        of,
        isClear: ()=>of[CLEAR] > SOLO_CLEAR_MS,
        asked: (thread, solo, others)=>
            kernel.asked(head, thread.stood, Number(solo), Number(others)),
        rated: (thread, did, asked)=>kernel.rated(head, thread.stood, did, asked),
        calledIn: (thread, instructions, calls)=>
            kernel.called_in(thread.stood, instructions, calls),
        ended(thread, instructions, away, runs){
            kernel.ended(head, thread.stood, instructions, Number(away), Number(runs));
            told();
        },
    };
};
