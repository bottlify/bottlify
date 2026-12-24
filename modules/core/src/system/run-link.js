/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { LinkAnswersNotSent, LinkRecordRefused } from '@bottlify/cellar';
import { errorText } from './error-text.js';

/**
 * Whether `e` is what Cellar met sending a record it gave up, its sender told already:
 * the refusal of a record past the other side's place to gather it, or answers that could
 * not be sent. Preserve unrelated failures even when their messages look alike.
 *
 * @param {unknown} e
 */
const gaveUp = e=>e instanceof LinkRecordRefused || e instanceof LinkAnswersNotSent;

/**
 * @typedef {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'arena'>} PlacingRun
 * @typedef {Record<string, Record<string, (...args: any[]) => any>>} Handlers
 */

/**
 * Cellar encodes records directly and owns their lifetime. Handlers remain
 * live so a worker can install a target after joining.
 *
 * @param {{ handlers: Handlers, lost: (detail: string) => void }} options
 */
export function linkSide({ handlers, lost }){
    /** @type {import('@bottlify/cellar').Link | null} */
    let raw = null;
    /**
     * Passes over what Cellar met sending a record it gave up (`gaveUp`), said as a loss, for
     * the call that met it to be made again; anything else is thrown, and so is the same
     * error met twice. A loop at each call, not one handed a closure: the engine waits here
     * at every idle turn.
     *
     * @param {unknown} e @param {unknown} last  what the call met before @returns {unknown}
     */
    const passed = (e, last)=>{
        if (e === last || !gaveUp(e) || /** @type {any} */ (raw)?.closed())
        {
            throw e;
        }
        lost(`link: ${errorText(e)}`);
        return e;
    };

    return {
        /** What the side answers with: hand it to the opening (`openLink`, `attach`, `joined`). */
        handlers,
        /** @param {import('@bottlify/cellar').Link} link
         * @returns {import('@bottlify/cellar').Link} */
        open(link){
            raw = link;
            // What the run's loop, one wait at a time, last asked `idleAsync`: a failure asks it
            // again. Kept here and not in an async function of each wait, a KB of garbage a
            // sleep of the program.
            /** @type {{ timeoutMs?: number, ready?: () => boolean,
             *     wakes?: readonly Promise<unknown>[], last: unknown }} */
            const asked = { last: null };
            /** @param {unknown} e @returns {ReturnType<typeof link.idleAsync>} */
            const askAgain = e=>{
                asked.last = passed(e, asked.last);
                return link.idleAsync(asked.timeoutMs, asked.ready, asked.wakes)
                    .then(undefined, askAgain);
            };
            return Object.assign(Object.create(link), {
                /** @param {any} [options] */
                pump(options){
                    for (let last = /** @type {unknown} */ (null); ;)
                    {
                        try
                        {
                            return link.pump(options);
                        }
                        catch (e){
                            last = passed(e, last);
                        }
                    }
                },
                async serve(){
                    for (let last = /** @type {unknown} */ (null); ;)
                    {
                        try
                        {
                            return await link.serve();
                        }
                        catch (e){
                            last = passed(e, last);
                        }
                    }
                },
                /** @param {number} timeoutMs @param {() => boolean} [ready] */
                idle(timeoutMs, ready){
                    for (let last = /** @type {unknown} */ (null); ;)
                    {
                        try
                        {
                            return link.idle(timeoutMs, ready);
                        }
                        catch (e){
                            last = passed(e, last);
                        }
                    }
                },
                /** @type {import('@bottlify/cellar').Link['idleAsync']} */
                idleAsync(timeoutMs, ready, wakes){
                    asked.timeoutMs = timeoutMs;
                    asked.ready = ready;
                    asked.wakes = wakes;
                    asked.last = null;
                    return link.idleAsync(timeoutMs, ready, wakes).then(undefined, askAgain);
                },
            });
        },
    };
}
