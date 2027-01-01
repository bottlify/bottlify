/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/**
 * Why a call the guest answers by the kernel's words (`sync-guest.js`) came to the host all the
 * same, by the words as the host finds them: another thread may have changed one since. Counted
 * for a report: what of it a thread has to sleep for, and what a wake in the guest would save.
 */

import { EVENT_SLOTS } from './sync-guest.js';

/** A handle's word, and the bits of each kind's own, as `sync-guest.js` has them. */
const EVENT_TAG = 1;
const MUTEX_TAG = 2;
const EVENT = Object.freeze({ SIGNALLED: 1, HOST: 0x80 });
const MUTEX = Object.freeze({ HOST: 0x80, OWNER_SHIFT: 8 });
const SEMAPHORE = Object.freeze({ HOST: 1, COUNT_SHIFT: 1 });

/** Why, by number: SLEEPS, what is asked for is not there; KEPT, by the host, as while a thread
 * waits for it; RACED, the word says the guest could have, so it lost an exchange, or had no
 * more to say than the host has now. */
const WHY = Object.freeze(['sleeps', 'the host keeps it, or a thread waits', 'raced',
    'not its owner', 'several objects', 'a handle past the table', 'no word of its own']);
const [SLEEPS, KEPT, RACED, NOT_OWNER, SEVERAL, PAST, NO_WORD] = WHY.keys();

/**
 * @param {{ readU32: (address: number) => number, pointerAt: (address: number) => number,
 *     threadId: () => number, typeOf: (handle: number) => string | null }} host
 */
export function createGuestRefusals({ readU32, pointerAt, threadId, typeOf }){
    /** By the call, how many for each reason. @type {Map<string, number[]>} */
    const counts = new Map();
    /** What the handles with no word were of: a timer, a thread, another process's event.
     * @type {Map<string, number>} */
    const wordless = new Map();
    /** @param {boolean} waits @param {number} handle @param {number} table */
    const whyOf = (waits, handle, table)=>{
        if (handle >>> 2 >= EVENT_SLOTS)
        {
            return PAST;
        }
        const word = readU32(table + (handle >>> 2) * 4);
        if (word < 4 || (word & 3) === 0)
        {
            const type = typeOf(handle) ?? 'none';
            wordless.set(type, (wordless.get(type) ?? 0) + 1);
            return NO_WORD;
        }
        const kind = word & 3;
        const state = readU32(word - kind);
        if (kind === EVENT_TAG)
        {
            return waits && (state & EVENT.SIGNALLED) === 0 ? SLEEPS
                : (state & EVENT.HOST) !== 0 ? KEPT : RACED;
        }
        if (kind === MUTEX_TAG)
        {
            const owner = state >>> MUTEX.OWNER_SHIFT;
            return (state & MUTEX.HOST) !== 0 ? KEPT
                : owner === 0 || owner === threadId() ? RACED : waits ? SLEEPS : NOT_OWNER;
        }
        return waits && state >>> SEMAPHORE.COUNT_SHIFT === 0 ? SLEEPS
            : (state & SEMAPHORE.HOST) !== 0 ? KEPT : RACED;
    };
    return {
        /**
         * One such call; a sleep names no handle, and is the host's for its length alone.
         * @param {string} name @param {number[]} args @param {number} table  the handles' words
         */
        note(name, args, table){
            if (name.startsWith('Sleep'))
            {
                return;
            }
            let by = counts.get(name);
            if (by === undefined)
            {
                by = WHY.map(()=>0); // cold: once a call's name
                counts.set(name, by);
            }
            const several = name.startsWith('WaitForMultiple');
            by[several && (args[0] !== 1 || args[1] === 0) ? SEVERAL
                : whyOf(name.startsWith('Wait'), (several ? pointerAt(args[1]) : args[0]) >>> 0,
                    table)]++;
        },
        /** How many by `call: why`; flat, as a report prints no deeper.
         * @returns {Record<string, number>} */
        diagnostics(){
            /** @type {Record<string, number>} */
            const said = {};
            for (const [type, count] of wordless)
            {
                said[`no word: ${type}`] = count;
            }
            for (const [name, by] of counts)
            {
                for (let why = 0; why < by.length; why++)
                {
                    if (by[why] > 0)
                    {
                        said[`${name}: ${WHY[why]}`] = by[why];
                    }
                }
            }
            return said;
        },
    };
}
