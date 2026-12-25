/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The longest stretches a program ran with its code not translated, when, and what the
 * translator had done just before: a relink begun, code let go, a chunk out and back. For a run
 * under observation (`timings`).
 */

/** A slice is one of a stretch where one instruction in so many was interpreted: of a game in
 * its level it is one in a thousand or fewer. */
const SHARE = 20;
/** Slices further apart than this, in milliseconds, are two stretches. */
const APART = 50;
/** The stretches told, the least of one, the events kept and those told of before a stretch. */
const TOLD = 8, LEAST_MS = 100, EVENTS = 256, BEFORE_MS = 5000;

/** @typedef {{ at: number, what: string }} Event  at: `performance.now()`
 * @typedef {{ at: number, ms: number, interpreted: number, eip: number, events: string[] }} Stretch
 *     eip: where its longest slice began; events: with the milliseconds from its start */

export function createStretches(){
    /** @type {Event[]} */
    const events = [];
    /** @type {Stretch[]} */
    const longest = [];
    const now = { at: 0, end: -Infinity, interpreted: 0, eip: 0, longestMs: 0 };
    const over = ()=>{
        const ms = now.end - now.at;
        if (ms < LEAST_MS || longest.length === TOLD && longest[TOLD - 1].ms >= ms)
        {
            return;
        }
        longest.push({ at: Math.round(now.at), ms: Math.round(ms), interpreted: now.interpreted,
            eip: now.eip, events: events.filter(({ at })=>at >= now.at - BEFORE_MS && at <= now.end)
                .map(({ at, what })=>`${Math.round(at - now.at)} ${what}`) });
        longest.sort((a, b)=>b.ms - a.ms).length = Math.min(longest.length, TOLD);
    };
    return {
        /** @param {string} what @param {number} [at] */
        event(what, at = performance.now()){
            events.length === EVENTS && events.shift();
            events.push({ at, what });
        },
        /**
         * A slice ran.
         * @param {number} at  when it began @param {number} end
         * @param {number} interpreted  its instructions no translation ran @param {number} ran  all
         * @param {number} eip  where it began
         */
        slice(at, end, interpreted, ran, eip){
            const joins = interpreted * SHARE >= ran && interpreted > 0;
            if (now.end !== -Infinity && (!joins || at - now.end > APART))
            {
                over();
                now.end = -Infinity;
            }
            if (!joins)
            {
                return;
            }
            if (now.end === -Infinity)
            {
                now.at = at;
                now.interpreted = now.longestMs = 0;
            }
            now.end = end;
            now.interpreted += interpreted;
            if (end - at >= now.longestMs)
            {
                now.longestMs = end - at;
                now.eip = eip;
            }
        },
        /** The longest first. @returns {Stretch[]} */
        report(){
            now.end !== -Infinity && over();
            now.end = -Infinity;
            return longest.map(one=>({ ...one }));
        },
    };
}
