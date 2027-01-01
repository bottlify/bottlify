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

import { GL_DOUBT, GL_NO_ERROR_KEPT } from '../seam/block.js';
import { GL_COMMANDS } from './commands.js';
import { GL } from './constants.js';
import { ASKS, ASKS_BY_ENUM, HARMLESS, IMAGES } from './proofs.js';

/**
 * A context's ring as this needs it. `epoch`: `GL_DOUBT.EPOCH` as last written; `proved`: keys
 * may have been kept under it; `unsure`: a run since the last glGetError was in doubt or
 * raised an error; `wrong`: the block's words may not be the context's (`wordsSettled`);
 * `failed`: the first error since the program last asked, taken off the context so that a
 * later one is told from it.
 *
 * @typedef {{ block: number, reader: { raised: () => number }, epoch: number, wrong: boolean,
 *     proved: boolean, unsure: boolean, failed: number }} Doubted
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
    .filter(([, { mirror, proof }])=>mirror || proof?.stack || proof?.lock).map(([name])=>name));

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
    /** What glGetError was asked with nothing in doubt, and with the ring left as it was. */
    const errors = { asked: 0, sure: 0, unread: 0 };
    /** The errors by the call that raised them, the program's as Windows would answer them. */
    const failed = /** @type {Record<string, number>} */ ({});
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
         * @param {Doubted} ring @param {number} error  the run's own, taken off the context
         * @param {boolean} made  whether the ring held a call
         * @param {string} cause  the call that raised the error
         */
        settle(ring, error, made, cause){
            runs.played += made ? 1 : 0;
            if (error !== GL.NO_ERROR)
            {
                // Before the doubt is lowered: glGetError in the guest reads both.
                guest.set32(ring.block + GL_NO_ERROR_KEPT, 0);
            }
            const slot = ring.reader.raised();
            if (slot !== 0)
            {
                runs.doubtful++;
                count(by, NAMES[slot] ?? String(slot));
                ring.proved = true;
                ring.unsure = true;
            }
            if (error === GL.NO_ERROR)
            {
                return;
            }
            this.failure(ring, error, cause);
            if (slot === 0)
            {
                divergence?.('OpenGL', 'a run of the command ring whose routines had seen every'
                    + ` call of it raised the error 0x${error.toString(16)}: ${cause}`);
            }
        },

        /**
         * An error of a run or of a call of the host's: the first is the program's to ask for,
         * and what was kept with it is proved no more.
         *
         * @param {Doubted} ring @param {number} error @param {string} what
         */
        failure(ring, error, what){
            count(failed, `${what} 0x${error.toString(16)}`);
            ring.failed ||= error;
            guest.set32(ring.block + GL_NO_ERROR_KEPT, 0);
            // A refused call is kept in the block's words, which the context left as they were.
            ring.wrong = true;
            // Found before its run's doubt is settled, where it was played between turns.
            ring.proved = true;
            empty(ring, 'an error');
            ring.unsure = true;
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

        /** Whether a call of the host's changes images alone (`IMAGES`). @param {string} name */
        images: name=>IMAGES.test(name),

        /**
         * glGetError is asked: the error kept, which is asked for no more.
         *
         * @param {Doubted} ring @param {boolean} unread  whether the ring was left as it was
         * @returns {number}
         */
        errorAsked(ring, unread){
            errors.unread += unread ? 1 : 0;
            errors.asked++;
            if (!ring.unsure)
            {
                errors.sure++;
            }
            ring.unsure = false;
            const error = ring.failed;
            ring.failed = GL.NO_ERROR;
            return error;
        },

        report: ()=>({
            runs: { ...runs }, by: { ...by }, emptied: { ...emptied }, errors: { ...errors },
            failed: { ...failed },
            asked: Object.fromEntries([...asked].sort((a, b)=>b[1].ms - a[1].ms)
                .map(([name, { count: times, ms }])=>[name,
                    { count: times, ms: Math.round(ms * 100) / 100 }])),
        }),
    };
}
