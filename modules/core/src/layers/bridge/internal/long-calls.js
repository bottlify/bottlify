/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every call of the program's that held its thread for `LONG_CALL_MS` or more, when, and by what:
 * one of them in a level is a frame that stands, which no sum of calls shows. A call is held by the
 * engine as it works, by an answer that comes later (a file, the network), and on another executor
 * by the engine's thread being at something else (`cpu/internal/awaited-answers.js`): a report puts
 * the two together (`tools/lib/long-calls.mjs`). What a
 * program waits for by calling - a message, an object, a time, a frame's turn - is none of them.
 * Diagnostics builds alone.
 */

/** From how long on a call is kept: half of a frame at 60 a second. */
export const LONG_CALL_MS = 8;
/** As many as are kept, the last ones. */
const KEPT = 512;

/** Calls that are made to wait, and answer late by what they are. */
export const WAITS = new RegExp('!(GetMessage[AW]|WaitMessage|MsgWaitFor.*|Sleep.*|WaitFor.*'
    + '|SignalObjectAndWait|DialogBox.*|MessageBox.*|GetQueuedCompletionStatus.*'
    + '|CoWaitFor.*|Nt(Wait|Delay|Remove).*|select|WSAWaitFor.*)$');

/**
 * @typedef {{ name: string, at: number, ms: number, engineMs: number }} LongCall
 *     `at`: when it began, by the engine's clock; `engineMs`: of `ms` the engine at work on it, the
 *     rest waited for an answer that came later, the engine free meanwhile
 */

/** @param {number} [kept] */
export function createLongCalls(kept = KEPT){
    /** @type {string[]} */
    const names = new Array(kept).fill('');
    const began = new Float64Array(kept);
    const took = new Float64Array(kept);
    const worked = new Float64Array(kept);
    let count = 0;
    /** @param {string} name @param {number} from @param {number} ms @param {number} engineMs */
    const keep = (name, from, ms, engineMs)=>{
        const at = count++ % kept;
        names[at] = name;
        began[at] = from;
        took[at] = ms;
        worked[at] = engineMs;
    };
    return {
        /** The engine worked on a call from then on. @param {string} name @param {number} from
         * @param {number} ms */
        worked(name, from, ms){
            ms >= LONG_CALL_MS && keep(name, from, ms, ms);
        },
        /** A call's answer came later, its thread with nothing to run. @param {string} name
         * @param {number} from @param {number} ms @param {number} engineMs  of them at work on it */
        waited(name, from, ms, engineMs){
            ms >= LONG_CALL_MS && (engineMs >= LONG_CALL_MS || !WAITS.test(name))
                && keep(name, from, ms, engineMs);
        },
        /** How many there were, those no longer kept among them. */
        count: ()=>count,
        /** The last ones, in no order. cold: a report. @returns {LongCall[]} */
        list(){
            const all = []; // cold: a report
            for (let at = 0; at < Math.min(count, kept); at++)
            {
                all.push({ name: names[at], at: began[at], ms: took[at],
                    engineMs: worked[at] });
            }
            return all;
        },
    };
}
