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
     * Runs `turn` (a pump, a serve, an idle wait) again past what Cellar met sending a
     * record it gave up (`gaveUp`), said as a loss; anything else is thrown.
     *
     * @template T @param {() => T} turn @returns {T}
     */
    const goingOn = turn=>{
        for (let last = /** @type {unknown} */ (null); ;)
        {
            try
            {
                return turn();
            }
            catch (e){
                if (e === last || !gaveUp(e) || /** @type {any} */ (raw)?.closed())
                {
                    throw e;
                }
                last = e;
                lost(`link: ${errorText(e)}`);
            }
        }
    };
    /** @template T @param {() => Promise<T>} turn @returns {Promise<T>} */
    const goingOnAsync = async turn=>{
        for (let last = /** @type {unknown} */ (null); ;)
        {
            try
            {
                return await turn();
            }
            catch (e){
                if (e === last || !gaveUp(e) || /** @type {any} */ (raw)?.closed())
                {
                    throw e;
                }
                last = e;
                lost(`link: ${errorText(e)}`);
            }
        }
    };

    return {
        /** What the side answers with: hand it to the opening (`openLink`, `attach`, `joined`). */
        handlers,
        /** @param {import('@bottlify/cellar').Link} link
         * @returns {import('@bottlify/cellar').Link} */
        open(link){
            raw = link;
            return Object.assign(Object.create(link), {
                /** @param {any} [options] */
                pump: options=>goingOn(()=>link.pump(options)),
                serve: ()=>goingOnAsync(()=>link.serve()),
                /** @param {number} timeoutMs @param {() => boolean} [ready] */
                idle: (timeoutMs, ready)=>goingOn(()=>link.idle(timeoutMs, ready)),
                /** @type {import('@bottlify/cellar').Link['idleAsync']} */
                idleAsync: (timeoutMs, ready, wakes)=>goingOnAsync(()=>
                    link.idleAsync(timeoutMs, ready, wakes)),
            });
        },
    };
}
