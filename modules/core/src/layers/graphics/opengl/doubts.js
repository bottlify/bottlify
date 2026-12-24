/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The host's side of what the command ring's routines say of errors (`proofs.js`): after a
 * run is played it settles the doubt they raised, and empties their table where an error was
 * found or a call of the host's changed what one hangs on. It counts, for a report, the runs
 * in doubt and by which call, and what programs ask the context and how long they wait.
 */

import { GL_DOUBT } from '../seam/block.js';
import { GL_COMMANDS } from './commands.js';
import { GL } from './constants.js';
import { ASKS, ASKS_BY_ENUM, HARMLESS } from './proofs.js';

/**
 * A context's ring as this needs it. `epoch`: `GL_DOUBT.EPOCH` as last written; `proved`: keys
 * may have been kept under it; `unsure`: a run since the last glGetError was in doubt or
 * raised an error; `wrong`: the block's words may not be the context's (`wordsSettled`).
 *
 * @typedef {{ block: number, reader: { raised: () => number }, epoch: number, wrong: boolean,
 *     proved: boolean, unsure: boolean }} Doubted
 */

/** The calls' names by their records' slot. */
const NAMES = /** @type {string[]} */ ([]);
function nameSlots(){
    for (const name of Object.keys(GL_COMMANDS.COMMANDS))
    {
        NAMES[GL_COMMANDS.commandSlot(name)] = name;
    }
}
nameSlots();

/** The calls whose routines keep words of the block. */
const KEPT = new Set(Object.entries(GL_COMMANDS.COMMANDS)
    .filter(([, entry])=>entry.mirror || entry.proof?.stack).map(([name])=>name));

/** @param {Record<string, number>} counts @param {string} name */
const count = (counts, name)=>{
    counts[name] = (counts[name] ?? 0) + 1;
};

/**
 * @param {{ guest: import('../../../system/port.js').Port,
 *     divergence?: (api: string, detail: string, kind?: 'loss') => void }} services
 */
export function createDoubts({ guest, divergence }){
    const runs = { played: 0, doubtful: 0 };
    /** Runs in doubt by the first call that raised it, tables emptied by the host's call. */
    const by = /** @type {Record<string, number>} */ ({});
    const emptied = /** @type {Record<string, number>} */ ({});
    /** What glGetError was asked with nothing in doubt, and all in all. */
    const errors = { asked: 0, sure: 0 };
    /** @type {Map<string, { count: number, ms: number }>} */
    const asked = new Map();

    /** @param {Doubted} ring @param {string} why */
    const empty = (ring, why)=>{
        if (ring.proved)
        {
            guest.set32(ring.block + GL_DOUBT.EPOCH, ++ring.epoch);
            ring.proved = false;
            count(emptied, why);
        }
    };

    return {
        /**
         * Settles the doubt of the calling thread's ring, played whole just now. A routine that
         * left its call to the host after it kept the arguments raised one with no run.
         *
         * @param {Doubted} ring @param {number} before  the context's error before the run
         * @param {number} after @param {boolean} made  whether the ring held a call
         */
        settle(ring, before, after, made){
            runs.played += made ? 1 : 0;
            const slot = ring.reader.raised();
            if (slot !== 0)
            {
                runs.doubtful++;
                count(by, NAMES[slot] ?? String(slot));
                ring.proved = true;
                ring.unsure = true;
            }
            if (after === GL.NO_ERROR)
            {
                return;
            }
            // A refused call is kept in the block's words, which the context left as they were.
            ring.wrong = true;
            // The first error is kept: with one there, a run's own cannot be told.
            empty(ring, 'an error');
            ring.unsure = true;
            if (slot === 0 && before === GL.NO_ERROR)
            {
                divergence?.('OpenGL', 'a run of the command ring whose routines had seen every'
                    + ` call of it raised the error 0x${after.toString(16)}`);
            }
        },

        /** Empties the table for what else than a call changed. */
        empty,

        /** Whether a call of the host's leaves what is proved. @param {string} name */
        harmless: name=>HARMLESS.has(name) || ASKS.test(name),

        /**
         * What a program asked, and the time to its answer, the ring's play in it.
         *
         * @param {string} name @param {number} first  its first argument @param {number} ms
         */
        asked(name, first, ms){
            const key = ASKS_BY_ENUM.test(name) ? `${name} 0x${(first >>> 0).toString(16)}` : name;
            const had = asked.get(key);
            if (had)
            {
                had.count++;
                had.ms += ms;
            }
            else
            {
                asked.set(key, { count: 1, ms });
            }
        },

        /**
         * Whether a call of the host's leaves the words of `GL_BOUND` as the routines kept
         * them. One that is a routine's left to it does not.
         *
         * @param {string} name
         */
        wordsStand: name=>(HARMLESS.has(name) || ASKS.test(name)) && !KEPT.has(name),

        /** glGetError is asked. @param {Doubted} ring */
        errorAsked(ring){
            errors.asked++;
            if (!ring.unsure)
            {
                errors.sure++;
            }
            ring.unsure = false;
        },

        report: ()=>({
            runs: { ...runs }, by: { ...by }, emptied: { ...emptied }, errors: { ...errors },
            asked: Object.fromEntries([...asked].sort((a, b)=>b[1].ms - a[1].ms)
                .map(([name, { count: times, ms }])=>[name,
                    { count: times, ms: Math.round(ms * 100) / 100 }])),
        }),
    };
}
