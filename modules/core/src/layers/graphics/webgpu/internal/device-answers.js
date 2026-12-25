/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a device was asked for and owes: a pipeline, a shader's messages, a buffer mapped. A frame
 * waits for it, and the program's calls are read no further while a full one waits, so an answer
 * that never comes stops the program for good. WebGPU answers all of it when a device is lost; an
 * engine that does not is not waited for.
 */

/** How long the device may owe an answer before that is said. */
export const SAID_AFTER_MS = 5000;
/** A timer later than this was held up with the thread, and the answers may be with it. */
const HELD_UP_MS = 1000;

const unheard = ()=>{};

/** @typedef {{ what: string, since: number, refuse: (why: Error) => void }} Owed */

/**
 * @param {Object} options
 * @param {PromiseLike<{ reason?: string, message?: string } | void>} [options.lost]  the device's
 * @param {(detail: string) => void} [options.say]  told once of an answer owed for long
 * @param {number} [options.after]
 */
export function createDeviceAnswers({ lost, say, after = SAID_AFTER_MS }){
    /** The oldest first. @type {Set<Owed>} */
    const owed = new Set();
    /** Why nothing is waited for any more. */
    let gone = '';
    let timing = !say;
    /** @param {string} what */
    const whyRefused = what=>new Error(`the GPU was lost before ${what} came${gone}`);

    lost?.then(info=>{
        // One the host destroyed is the run ending, and what it owes is nobody's.
        if (info?.reason === 'destroyed')
        {
            return;
        }
        gone = info?.message ? `: ${info.message}` : '.';
        for (const one of owed)
        {
            one.refuse(whyRefused(one.what));
        }
        owed.clear();
    });

    /** @param {number} due */
    const look = due=>{
        timing = false;
        const [oldest] = owed;
        if (!oldest)
        {
            return;
        }
        const now = performance.now();
        const waited = now - oldest.since;
        if (waited < after || now - due > HELD_UP_MS)
        {
            timed(Math.max(after - waited, HELD_UP_MS / 10));
            return;
        }
        timing = true;
        say?.(`the GPU has owed ${oldest.what} for ${Math.round(waited / 1000)} s, and`
            + ` ${owed.size - 1} answers more: what waits for them stands`);
    };
    /** @param {number} ms */
    const timed = ms=>{
        timing = true;
        const due = performance.now() + ms;
        const timer = setTimeout(look, ms, due);
        /** @type {any} */ (timer).unref?.();
    };

    /** @template T @param {Promise<T>} asked @param {string} what @returns {Promise<T>} */
    const awaited = (asked, what)=>new Promise((resolve, reject)=>{
        const one = { what, since: performance.now(), refuse: reject };
        owed.add(one);
        timing || timed(after);
        asked.then(answer=>{
            owed.delete(one);
            resolve(answer);
        }, why=>{
            owed.delete(one);
            reject(why);
        });
    });

    return {
        /**
         * What the device was asked for: its answer, or a refusal once it is lost.
         *
         * @template T
         * @param {Promise<T>} asked @param {string} what  as a sentence names it
         * @returns {Promise<T>}
         */
        of(asked, what){
            if (!gone)
            {
                return awaited(asked, what);
            }
            // It may refuse too, and nobody hears it.
            asked.catch(unheard);
            return Promise.reject(whyRefused(what));
        },
        /** How many it owes. */
        owed: ()=>owed.size,
    };
}
