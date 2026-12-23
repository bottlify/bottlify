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
 * @typedef {import('@bottlify/cellar').Link} Link
 * @typedef {(error: unknown, ...args: Parameters<Link['idleAsync']>) =>
 *     ReturnType<Link['idleAsync']>} Retry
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
     * error met twice. Await idleAsync directly and enter retryIdle only on rejection:
     * wrapping a successful wait would make a promise for every idle turn.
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
         * @returns {Link & { retryIdle: Retry }} */
        open(link){
            raw = link;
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
                /**
                 * @param {unknown} error @param {number} [timeoutMs]
                 * @param {() => boolean} [ready] @param {readonly Promise<unknown>[]} [wakes]
                 */
                async retryIdle(error, timeoutMs, ready, wakes){
                    for (let last = passed(error, null); ;)
                    {
                        try
                        {
                            return await link.idleAsync(timeoutMs, ready, wakes);
                        }
                        catch (e){
                            last = passed(e, last);
                        }
                    }
                },
            });
        },
    };
}

/**
 * The scheduler already keeps what it is waiting for across the await. Keep the
 * link's arguments there too so a failed pump can be retried with the same wakes.
 * @typedef {{ wakes: Promise<unknown>[], retry?: Retry, limit?: number,
 *     ready?: () => boolean }} Idle
 */

/**
 * @param {Idle} until
 * @param {Pick<Link, 'idleAsync'> & { retryIdle?: Retry }} link
 * @param {number} limit @param {() => boolean} [ready]
 */
export function idleOn(until, link, limit, ready){
    until.retry = link.retryIdle;
    until.limit = limit;
    until.ready = ready;
    return link.idleAsync(limit, ready, until.wakes);
}

/** @param {Idle} until @param {unknown} error */
export function retryWait(until, error){
    if (!until.retry)
    {
        throw error;
    }
    return until.retry(error, until.limit, until.ready, until.wakes);
}
