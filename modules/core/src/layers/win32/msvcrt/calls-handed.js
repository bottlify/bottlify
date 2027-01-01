/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Why a call of the C runtime's that its code in the guest answers came to the host all the same:
 * counted by the call and the reason, for a report. A game's own run says so which case to take
 * into the guest next, and a bench seldom does.
 */

/** @param {[string, number]} one @param {[string, number]} other */
const mostFirst = (one, other)=>other[1] - one[1];

export function createCallsHanded(){
    /** @type {Map<string, Map<string, { count: number }>>} */
    const calls = new Map();
    return {
        /** One such call. @param {string} name @param {string} why  one of a few, as each is kept */
        note(name, why){
            let by = calls.get(name);
            if (by === undefined)
            {
                by = new Map(); // cold: once a call's name
                calls.set(name, by);
            }
            const known = by.get(why);
            if (known === undefined)
            {
                by.set(why, { count: 1 }); // cold: once a reason
                return;
            }
            known.count++;
        },
        /** How many by `call: why`, the most first; flat, as a report prints no deeper.
         * @returns {Record<string, number>} */
        diagnostics(){
            /** @type {[string, number][]} */
            const said = []; // cold: a report's
            for (const [name, by] of calls) // cold: a report's
            {
                for (const [why, { count }] of by) // cold: a report's
                {
                    said.push([`${name}: ${why}`, count]); // cold: a report's
                }
            }
            return Object.fromEntries(said.sort(mostFirst));
        },
    };
}

/** @typedef {ReturnType<typeof createCallsHanded>} CallsHanded */
