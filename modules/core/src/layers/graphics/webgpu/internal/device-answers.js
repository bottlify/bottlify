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

import { lossOf } from '../loss.js';

/** How long the device may owe an answer before that is said. */
export const SAID_AFTER_MS = 5000;
/** A timer later than this was held up with the thread, and the answers may be with it. */
const HELD_UP_MS = 1000;

const unheard = ()=>{};

/** @typedef {{ what: string, since: number, refuse: (why: Error) => void }} Owed */
/** @typedef {{ what: string, since: number, owed: number }} Counted */
/** @typedef {{ asked: () => void, answered: () => void }} Asks */

/**
 * @param {Object} options
 * @param {any} options.device
 * @param {(detail: string) => void} [options.say]  told once of an answer owed for long
 * @param {number} [options.after]
 */
export function createDeviceAnswers({ device, say, after = SAID_AFTER_MS }){
    /** The oldest first. @type {Set<Owed>} */
    const owed = new Set();
    /** Why nothing is waited for any more. */
    let gone = '';
    let timing = !say;
    /** What is asked at every frame (`counted`), `owed` of each now: it stays, as one added and
     * deleted at every frame made the set's table again. @type {Counted[]} */
    const counts = [];
    /** @param {string} what */
    const whyRefused = what=>new Error(`the GPU was lost before ${what} came${gone}`);

    const leave = lossOf(device).watch(message=>{
        gone = message ? `: ${message}` : '.';
        for (const one of owed)
        {
            one.refuse(whyRefused(one.what));
        }
        owed.clear();
    });

    /** @param {number} due */
    const look = due=>{
        timing = false;
        let oldest = /** @type {Owed | Counted | undefined} */ (owed.values().next().value);
        let more = owed.size;
        for (const one of counts)
        {
            if (one.owed === 0)
            {
                continue;
            }
            oldest = !oldest || one.since < oldest.since ? one : oldest;
            more += one.owed;
        }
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
            + ` ${more - 1} answers more: what waits for them stands`);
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
        /**
         * What is asked at every frame, by number alone: nothing is made for one, and it is
         * said when owed for long. Whoever counts lets go of its own at the loss.
         *
         * @param {string} what @returns {Asks}
         */
        counted(what){
            /** @type {Counted} */
            const one = { what, since: 0, owed: 0 };
            counts.push(one);
            return {
                asked(){
                    if (one.owed++ === 0)
                    {
                        one.since = performance.now();
                        timing || timed(after);
                    }
                },
                // They come in the order they were asked: the next is owed since now at most.
                answered(){
                    one.since = performance.now();
                    one.owed = Math.max(0, one.owed - 1);
                },
            };
        },
        /** How many it owes. */
        owed: ()=>owed.size,
        /** The device outlives whoever asks, and holds nothing of it from here on. */
        dispose(){
            leave();
            say = undefined;
        },
    };
}
