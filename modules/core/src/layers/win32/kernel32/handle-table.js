/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { placeCompiled } from '../../../system/guest-code.js';
import {
    EVENT_SLOTS, EVENT_WORD_SLOTS, MUTEX_SLOTS, POSTED_AT, SEMAPHORE_SLOTS,
} from './sync-guest.js';

/**
 * The kernel's table of handle words and its mutexes' and events' own words, which the guest's
 * routines read (`sync-guest.js`, `file-guest.js`): placed once, on the first bind of one.
 *
 * @param {{ guest: any, kernel: any, allocate?: (bytes: number) => number,
 *     handleWords?: boolean }} host
 * @returns {() => number | null} its address; null where there is no memory to place it in, or
 *     it is switched off
 */
export function createHandleTablePlace({ guest, kernel, allocate, handleWords }){
    /** @type {number | null | undefined} */
    let placed;
    return ()=>{
        if (placed !== undefined)
        {
            return placed;
        }
        placed = null;
        if (handleWords === false || !allocate || typeof kernel.placeWords !== 'function')
        {
            return null;
        }
        // And the word past them that says a call is left to be done (`POSTED_AT`).
        const words = allocate(POSTED_AT + 4);
        const mutexes = allocate(MUTEX_SLOTS * 4);
        const events = allocate(EVENT_WORD_SLOTS * 4);
        // A machine out of memory hands none out: the waits stay the host's,
        // as where the table is switched off.
        if (words === 0 || mutexes === 0 || events === 0)
        {
            return null;
        }
        guest.fill(words, 0, POSTED_AT + 4);
        guest.fill(mutexes, 0, MUTEX_SLOTS * 4);
        guest.fill(events, 0, EVENT_WORD_SLOTS * 4);
        // The semaphores' two words each at the table's end (`sync-guest.js`).
        const eventWords = EVENT_WORD_SLOTS - SEMAPHORE_SLOTS * 2;
        kernel.placeWords(words, EVENT_SLOTS, mutexes, MUTEX_SLOTS, events, eventWords,
            events + eventWords * 4, SEMAPHORE_SLOTS);
        placed = words;
        return words;
    };
}

/**
 * Exports whose guest code reads the handles' words, each placed once: its trap alone where the
 * guest has no such words.
 *
 * @param {Record<string, { at: (bits: 32 | 64) => any }>} code  a module's `COMPILED`
 * @param {() => Record<string, any>} table  the exports
 * @param {{ guest: any, pointerSize?: number, allocateCode?: (bytes: number) => number,
 *     handleTable?: () => number | null }} host
 */
export function createCodeOverHandles(code, table, { guest, pointerSize, allocateCode,
    handleTable })
{
    /** @type {Map<string, number>} */
    const placed = new Map();
    return (/** @type {string} */ name)=>({ // cold: once an export
        guestLong: true,
        guest: (/** @type {import('./sync.js').GuestBuilder} */ builder)=>{
            const already = placed.get(name);
            if (already !== undefined)
            {
                return already;
            }
            const trap = builder.register(`KERNEL32.dll!${name}`, // cold: once an export
                { ...table()[name], guest: undefined });
            const words = allocateCode ? handleTable?.() ?? null : null;
            const at = words === null || !allocateCode ? trap : placeCompiled(
                code[name].at(pointerSize === 8 ? 64 : 32), trap, { allocateCode, guest },
                { HANDLE_WORDS: words });
            placed.set(name, at);
            return at;
        },
    });
}
