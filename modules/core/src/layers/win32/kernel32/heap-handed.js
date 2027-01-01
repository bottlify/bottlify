/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Why HeapAlloc, HeapFree and the C runtime's calls over the same blocks came to the host, where
 * the guest answers most of them (`guest-heap.js`), how large the blocks were and the milliseconds
 * each kind took; and, of those, what giving the freed frames back took. For a report: a game's
 * own run says so which of them to cure, and a bench seldom does.
 */

/** By size where the block is none the guest has: the last bound is no bound. */
const SIZES = Object.freeze([1024, 2048, 4096, 16384, 65536, 1 << 20, Infinity]);
const NAMES = Object.freeze(['to 1 KB', 'to 2 KB', 'to 4 KB', 'to 16 KB', 'to 64 KB', 'to 1 MB',
    'over 1 MB']);
/** Of the guest's own sizes, by what `whyHanded` says. */
export const HANDED = Object.freeze(['lock taken', 'cache empty or full', 'flags', 'no such block',
    'raced', 'past its cell']);
const KINDS = NAMES.length + HANDED.length;
const CALLS = Object.freeze(['alloc', 'free', 'frames given back', 'realloc', 'malloc', 'free of C',
    'calloc', 'realloc of C']);
/** A call's place among `CALLS`. */
export const CALL = Object.freeze({ HEAP_ALLOC: 0, HEAP_FREE: 1, GIVEN: 2, HEAP_REALLOC: 3,
    MALLOC: 4, FREE: 5, CALLOC: 6, REALLOC: 7 });

/**
 * A call's handler, counted by why the call came and timed.
 *
 * @template T
 * @param {(args: number[]) => T} handler @param {number} call  of `CALL`
 * @param {(args: number[]) => number} why  its place among `HANDED`, or -1, and its bytes left in
 *     `small`'s `handedBytes` @param {{ handedBytes: () => number }} small
 * @param {HeapHanded} handed
 */
export const countedCall = (handler, call, why, small, handed)=>(/** @type {number[]} */ args)=>{
    const reason = why(args);
    const bytes = small.handedBytes();
    const from = performance.now();
    const answer = handler(args);
    handed.note(call, reason, bytes, performance.now() - from);
    return answer;
};

export function createHeapHanded(){
    /** By the call and the kind: how many, their milliseconds and the longest. */
    const count = new Float64Array(CALLS.length * KINDS);
    const time = new Float64Array(CALLS.length * KINDS);
    const most = new Float64Array(CALLS.length * KINDS);
    /** @param {number} at @param {number} ms @param {number} [many] */
    const add = (at, ms, many = 1)=>{
        count[at] += many;
        time[at] += ms;
        most[at] = Math.max(most[at], ms);
    };
    /** @param {number} bytes */
    const sizeOf = bytes=>{
        let size = 0;
        while (bytes > SIZES[size])
        {
            size++;
        }
        return size;
    };
    return {
        /**
         * One call. @param {number} call  of `CALL` @param {number} why  of `HANDED`,
         or -1 for a block past the guest's sizes @param {number} bytes
         * @param {number} ms
         */
        note(call, why, bytes, ms){
            add(call * KINDS + (why < 0 ? sizeOf(bytes) : NAMES.length + why), ms);
        },
        /** Memory given back within one. @param {number} bytes @param {number} ms */
        given(bytes, ms){
            add(CALL.GIVEN * KINDS + sizeOf(bytes), ms);
        },
        /** A line for each call, its kinds by what they took: a report keeps no more than a few
         * fields of a record. @returns {Record<string, string>} */
        diagnostics(){
            /** @type {Record<string, string>} */
            const said = {};
            for (let row = 0; row < CALLS.length; row++)
            {
                const line = lineOf(row * KINDS, count, time, most);
                if (line !== '')
                {
                    said[CALLS[row]] = line;
                }
            }
            return said;
        },
    };
}

/** A call's kinds, by what they took. @param {number} from  where its own begin
 * @param {Float64Array} count @param {Float64Array} time @param {Float64Array} most */
function lineOf(from, count, time, most){
    // cold: a report's
    return [...NAMES, ...HANDED].map((kind, column)=>({ kind, at: from + column }))
        .filter(({ at })=>count[at] > 0) // cold: a report's
        .sort((a, b)=>time[b.at] - time[a.at]) // cold: a report's
        .map(({ kind, at })=>`${kind} ${count[at]} in ${time[at].toFixed(0)} ms, ${ // cold: so
            most[at].toFixed(1)} at most`).join('; ');
}

/** @typedef {ReturnType<typeof createHeapHanded>} HeapHanded */
