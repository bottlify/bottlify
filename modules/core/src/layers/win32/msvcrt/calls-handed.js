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

const CALLS_SAID = 12;

/** @param {[string, number, ...string[]]} one @param {[string, number, ...string[]]} other */
const mostFirst = (one, other)=>other[1] - one[1];
/** @param {[string, { count: number }]} reason @returns {[string, number]} cold: a report's */
const asPair = ([why, { count }])=>[why, count]; // cold: a report's
/** @param {number} sum @param {[string, number]} reason */
const added = (sum, [, count])=>sum + count;
/** @param {[string, number]} reason */
const asText = ([why, count])=>`${why} ${count}`;
/** @param {[string, number, string]} call @returns {[string, string]} cold: a report's */
const asLine = ([name, , line])=>[name, line]; // cold: a report's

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
        /** A line for each of the calls that came most, its reasons by how many: a report keeps no
         * more than a dozen fields of a record. @returns {Record<string, string>} */
        diagnostics(){
            /** @type {[string, number, string][]} */
            const said = []; // cold: a report's
            for (const [name, by] of calls) // cold: a report's
            {
                const reasons = [...by].map(asPair).sort(mostFirst); // cold: a report's
                said.push([name, reasons.reduce(added, 0), // cold: a report's
                    reasons.map(asText).join('; ')]);
            }
            return Object.fromEntries(said.sort(mostFirst).slice(0, CALLS_SAID).map(asLine));
        },
    };
}

/** @typedef {ReturnType<typeof createCallsHanded>} CallsHanded */
